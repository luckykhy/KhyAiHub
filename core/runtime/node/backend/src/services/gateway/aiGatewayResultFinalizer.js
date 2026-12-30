'use strict';

function createResultFinalizer({
  host,
  getOptions,
  getPrompt,
  getHasImageInput,
  getLanguageTracker,
  clearLanguageChunkGate,
  getUcbPick,
  startTime,
  traceAudit,
  endTraceOnce,
  completeGenerationOnce,
  isNewRequest,
  dedupFp,
  failureExplainer,
  defaultModelForApiPoolProvider,
  mergeAntiHallucinationNote,
  stopGatewayIdleWatchdog,
}) {
function finishResult(result, { response = null, error = null } = {}) {
      const options = getOptions();
      const prompt = getPrompt();
      const hasImageInput = getHasImageInput();
      const languageTracker = getLanguageTracker();
      const ucbPick = getUcbPick();
      stopGatewayIdleWatchdog();
      clearLanguageChunkGate();
      // 路由事实快照(单一真源,2026-09-17「页脚 agnes / 报错 windsurf」事故的根治)。
      // 全部出口(成功+20 余处失败 return)都汇聚于 finishResult,故此处是唯一不需要
      // 逐点埋线的挂载点。只在成功/失败对象上**追加** routeFact 字段,既有
      // attempts / actualAdapter / errorType 语义逐字节不变(大量测试依赖它们)。
      // fail-soft:构造异常绝不改变 result 本身。
      if (result && typeof result === 'object') {
        try {
          const _routeFact = require('./routeFact');
          // strict 硬钉导致首选通道不可用时,结果里会带 errorType:'unavailable'
          // 且首选通道从未被真正尝试成功——据此标注 pinnedUnavailable,让页脚能把
          // 「意图 ≠ 实际」这件事显性化,而不是静默显示成两个不相干的通道名。
          const _pinnedUnavailable =
            _routeFact.isPinnedAdapter(process.env.GATEWAY_PREFERRED_ADAPTER) &&
            !result.success &&
            String(result.errorType || '').toLowerCase() === 'unavailable';
          result.routeFact = _routeFact.buildRouteFact(result, {
            env: process.env,
            pinnedUnavailable: _pinnedUnavailable,
            bandit: ucbPick,
          });
        } catch {
          /* 诊断字段是best-effort,绝不影响请求成败 */
        }
      }
      const durationMs = Date.now() - startTime;
      const languageConsistency = languageTracker ? languageTracker.finalize(result) : null;
      if (traceAudit) {
        try {
          traceAudit.logEvent(
            'llm.response',
            {
              requestId: options.requestId,
              success: !!result?.success,
              model: result?.model || response?.model || options.model || 'unknown',
              provider: result?.provider || response?.provider || 'unknown',
              adapter:
                result?.adapter || result?.actualAdapter || options?.preferredAdapter || null,
              errorType: result?.errorType || null,
              error: result?.error || error || null,
              contentPreview: result?.content || response?.content || null,
              attempts: Array.isArray(result?.attempts) ? result.attempts : [],
              tokenUsage: result?.tokenUsage || response?.tokens || null,
              durationMs,
              languageConsistency,
            },
            {
              sessionId: options.sessionId || null,
              traceId: options._diagTraceId || null,
              requestId: options.requestId || null,
              source: 'ai-gateway',
              visibility: 'internal',
            }
          );
        } catch {
          /* non-critical */
        }
      }
      if (response) {
        endTraceOnce(response, { tokens: response.tokens || response.tokenUsage || null });
      } else if (error) {
        endTraceOnce(null, { error });
      } else {
        endTraceOnce(null, { error: 'Gateway finished without response' });
      }
      completeGenerationOnce();
      // Cache model context window on successful response
      if (result && result.success) {
        const usedModel = result.model || response?.model || options.model;
        if (usedModel && !host._contextWindowCache.has(usedModel)) {
          host._resolveContextWindowAsync(usedModel);
        }
        // 被动学习(仅正向晋升):真实回复带 native tool_calls 即确证该模型支持原生工具,
        // 写入实测缓存(toolCapabilityStore),供决策层 measured 入参覆盖按名字的启发。
        // 零额外成本、绝不抛;只晋升不降级(纯文本回复不代表不支持,降级只靠主动探测)。
        try {
          const _tub = result.toolUseBlocks;
          if (usedModel && Array.isArray(_tub) && _tub.length > 0) {
            require('./toolCapabilityStore').recordVerdict(usedModel, 'native', {
              source: 'passive',
              // 来源(P4):native 是正面证据、全局共享,这个字段**不参与**判定 —— 记它只为
              // 可观测(probe-tools list 能看出这条确证是从哪条适配器观察到的)。
              adapter: result.actualAdapter || result.adapter || null,
            });
          }
        } catch {
          /* passive learning is best-effort */
        }
        // Persist the last VERIFIED (model, adapter) pair so the next startup
        // prefers a channel proven to complete a generation over the blind
        // first-available default (see lastVerifiedModelStore). Fail-soft.
        //
        // [DESIGN-ARCH-228] 记**真正应答的那个模型**，不是 `result.model`。
        // `result.model` 是 `requestedModel || provider.model`（multiFreeService:1266），
        // 即「请求的那一个」；而 `result.actualAdapter` 是「应答的通道」。池级级联换过池时
        // 这两半来自不同的池——实测存下来的是 {step-5-preview, api}，而 step-5-preview
        // 在那个池上 400。下次启动 `_getLastVerifiedActiveAdapter()` 只校验 adapter 可用、
        // 不校验 model，就照这个从未工作过的组合启动 ⇒ 「成功全靠猜」。
        // 成功 attempt 上带的 model 才是事实（multiFreeService 在成功分支已留）。
        try {
          const _answered = (Array.isArray(result.attempts) ? result.attempts : []).find(
            (a) => a && a.success === true && a.model
          );
          require('./lastVerifiedModelStore').recordLastVerifiedModel({
            model: (_answered && _answered.model) || usedModel || null,
            adapter: result.actualAdapter || result.adapter || null,
          });
        } catch {
          /* best-effort persistence — never affects the result */
        }
      }
      // Cache successful result for dedup (skipped for image requests: dedupFp is null)
      if (result && result.success && isNewRequest && dedupFp) {
        host._dedup
          .storeResponse(dedupFp, {
            success: result.success,
            content: result.content,
            thinking: result.thinking || null,
            ...require('./adapters/_reasoningExtract').reasoningResultFields(result),
            provider: result.provider,
            adapter: result.adapter,
          })
          .catch(() => {});
      }
      // 确定性失败解释器:对有唯一确定答案的失败(模型能力错配/模型不存在/404)
      // 前置一段「诊断(确定性)」,直接给出确定原因与纠正动作,而非让模型「猜」。
      // 无法确定→不改动;门控 KHY_FAILURE_EXPLAINER(默认开)。fail-soft:绝不让
      // 解释器自身异常打断失败返回路径。
      if (result && result.success === false) {
        try {
          // [T-056] 取「最后一条真实失败」的归因三件套(模型串/池/端点)——诊断要点名
          // 具体是哪个池/端点的哪个模型撞了 404,而不是拿请求侧的模型串说「该通道」
          // (用户实测:请求串是三段式路由 id,照着它查完全被引偏,裸名直探 200)。
          // attempts 老形态不带这些字段 → 全部回落 undefined,诊断文案逐字节回退今日。
          const _failedAttempts = Array.isArray(result.attempts)
            ? result.attempts.filter((a) => a && a.success === false && !a.virtualSkip)
            : [];
          const _lastFailed = _failedAttempts[_failedAttempts.length - 1] || null;
          const _diagModel =
            (_lastFailed && String(_lastFailed.model || '').trim()) ||
            result.model ||
            options.model ||
            '';
          const _diagPool = _lastFailed ? String(_lastFailed.poolProvider || '').trim() : '';
          const _diagEndpoint = _lastFailed ? String(_lastFailed.endpoint || '').trim() : '';
          // 「可换」候选判据单一真源:信封与路由共用 cliFailureEnvelope.poolModelSuggestions
          // (enumerateUsableApiPools + 同一个 defaultModelForApiPoolProvider 解析器)。
          let _diagAlternatives = [];
          try {
            const _env = require('./cliFailureEnvelope');
            if (typeof _env.poolModelSuggestions === 'function') {
              _diagAlternatives = _env.poolModelSuggestions({
                excludePool: _diagPool,
                defaultModelFor: defaultModelForApiPoolProvider,
              });
            }
          } catch {
            /* 信封叶不可用 → 无可换行(降级不编造) */
          }
          const explanation = failureExplainer.buildFailureExplanation({
            model: _diagModel,
            attempts: Array.isArray(result.attempts) ? result.attempts : [],
            hasImage: hasImageInput,
            env: process.env,
            pool: _diagPool,
            endpoint: _diagEndpoint,
            alternatives: _diagAlternatives,
          });
          if (explanation && !/诊断（确定性）/.test(String(result.content || ''))) {
            const body = String(result.content || '').trim();
            result.content = body ? `${explanation}\n\n${body}` : explanation;
          }
        } catch {
          /* fail-soft */
        }
      }
      // 大方承认未知/不支持格式的附件:本次带附件、失败属「载荷级」(上游读不了该附件
      // 内容)、且未被图像 OCR 救回(_ocrFallbackApplied 为假)时,前置一段诚实的「我读
      // 不了这种格式 + 确定性解决方案」。绝不静默 400、绝不伪造文件内容。判据与文案同源
      // 于纯叶子 attachmentFailurePolicy(门控 KHY_ATTACHMENT_FAILURE_POLICY 关→null→不
      // 改动)。与上面的失败解释器并列、各自去重(UNREADABLE_MARKER)。fail-soft。
      if (result && result.success === false && !options._ocrFallbackApplied) {
        try {
          const afp = require('./attachmentFailurePolicy');
          const hasDocs = Array.isArray(options.documents) && options.documents.length > 0;
          if (
            (hasImageInput || hasDocs) &&
            afp.isPayloadScopedFailure({
              hasAttachment: true,
              errorType: result.errorType,
              error: result.error,
              statusCode: result.statusCode,
            })
          ) {
            const kinds = [];
            if (hasImageInput) {
              kinds.push('image');
            }
            if (hasDocs) {
              kinds.push('document');
            }
            const exts = [];
            const _collectExts = (arr) => {
              for (const it of Array.isArray(arr) ? arr : []) {
                const nm =
                  it && (it.filename || it.name || it.path || it.mimeType || it.mime || it.type);
                const m = String(nm || '').match(/\.([a-z0-9]{1,8})(?:$|[?#])/i);
                if (m) {
                  exts.push(m[1]);
                }
              }
            };
            _collectExts(options.documents);
            _collectExts(options.images);
            const notice = afp.buildUnreadableAttachmentMessage({ kinds, exts });
            if (notice && !String(result.content || '').includes(afp.UNREADABLE_MARKER)) {
              const body = String(result.content || '').trim();
              result.content = body ? `${notice}\n\n${body}` : notice;
            }
          }
        } catch {
          /* fail-soft */
        }
      }
      // 网络中断不吞掉已识别的图片文字:prep 期非视觉模型已用本地 OCR 把图片文字提取到
      // _ocrFallbackText、塞进 prompt,但随后调远端模型作答时若遇网络/超时失败,原先只回
      // 「网络连接出现问题」——离线明明已识别的文字白丢了。这里在网络/超时失败时把已识别
      // 文字作为诚实降级内容前置,做到「有无视觉模型、甚至断网都能给出图片文字」。判据与
      // 文案同源于纯叶子 imageOcrFallbackPolicy(门控 KHY_OCR_TEXT_ON_NETFAIL 关→null→不
      // 改动)。OCR_NETFAIL_MARKER 去重。fail-soft。
      if (
        result &&
        result.success === false &&
        options._ocrFallbackApplied &&
        options._ocrFallbackText
      ) {
        try {
          const _iofp = require('./imageOcrFallbackPolicy');
          if (
            _iofp.shouldApplyOcrTextOnNetFail({
              ocrApplied: true,
              errorType: result.errorType,
              hasText: !!options._ocrFallbackText,
              env: process.env,
            })
          ) {
            const note = _iofp.buildOcrTextOnNetFailNote({
              text: options._ocrFallbackText,
              env: process.env,
            });
            if (note && !String(result.content || '').includes(_iofp.OCR_NETFAIL_MARKER)) {
              const body = String(result.content || '').trim();
              result.content = body ? `${note}\n\n${body}` : note;
            }
          }
        } catch {
          /* fail-soft */
        }
      }
      // 不轻信模型自报(KHY_ANSWER_VERIFIER 默认开):纯聊天答复无工具上下文,只做算式
      // 真值复核(actions:false,此处无 toolCallLog)。防幻觉两叶(T-016~019/022)的
      // findings 由 mergeAntiHallucinationNote 并入同一条 VERIFY_MARKER 注记(单锚,
      // 不双开同头注记段)。APPEND + VERIFY_MARKER 去重;各门控关→对应段为空,全关→
      // result.content 逐字节不变。fail-soft。(agentic 答复的复核在 toolUseLoop 收尾处。)
      // T-021 复核拦截化:硬确定性失败(数学散文代入不成立 / groundTruth 算式与
      // deterministicFacts 单位换算矛盾 / factualClaimChecker DEFINITE 档)时,警告块
      // 由 answerVerifier.buildInterceptWarning 产出并**前置到正文最前**(用户第一眼
      // 即见警告),末尾注记原样保留作审计痕迹(只前置、不改写正文)。门控
      // KHY_VERIFY_INTERCEPT 默认开;关 → _warn 为 null → 本块逐字节回退上方今日
      // APPEND 行为。软信号(confidenceSpotCheck)不升级,仍只进末尾注记。
      if (result && result.success === true) {
        try {
          const _av = require('../answerVerifier');
          if (!String(result.content || '').includes(_av.VERIFY_MARKER)) {
            const _vd = _av.isEnabled(process.env)
              ? _av.verifyAnswer({ answer: result.content, actions: false, env: process.env })
              : null;
            const _merged = mergeAntiHallucinationNote(
              _av,
              _vd && _vd.note,
              result.content,
              null,
              process.env
            );
            const _note = _merged && _merged.note;
            const _warn = _av.buildInterceptWarning({
              answer: result.content,
              arithmetic: _vd && _vd.arithmetic,
              math: _vd && _vd.math,
              factualDefinite: _merged && _merged.definite,
              env: process.env,
            });
            if (_warn) {
              result.content = `${_warn}\n\n${String(result.content || '')}${_note || ''}`;
            } else if (_note) {
              result.content = `${String(result.content || '')}${_note}`;
            }
          }
        } catch {
          /* fail-soft */
        }
      }
      // 模型身份不可伪装(B 层, goal 2026-07-04):用户这句在问身份(你是什么模型/谁做的/供应
      // 商是谁),且模型答复伪装(自称冲突厂商)或隐瞒(避谈真实来源)时,用网关**实际路由**的
      // adapter/model 追加一段确定性真值脚注。真值(渠道+模型)全缺 → 降级不追加(零编造)。
      // IDENTITY_MARKER 去重。门控 KHY_MODEL_IDENTITY_TRUTH 关 → buildTruthFooter 返 null →
      // result.content 逐字节不变。fail-soft:绝不因此打断返回路径。
      if (result && result.success === true) {
        try {
          const _mit = require('../modelIdentityTruth');
          if (
            _mit.isEnabled(process.env) &&
            !String(result.content || '').includes(_mit.IDENTITY_MARKER)
          ) {
            const _userText = _mit.pickUserText(prompt, options);
            if (_mit.isIdentityQuestion(_userText)) {
              const _truth = _mit.resolveTruth({
                adapter: result.adapter || result.actualAdapter || options.preferredAdapter,
                provider: result.provider,
                model: result.model,
                requestedModel: options.model,
              });
              const _verdict = _mit.detectDisguise(result.content, _truth);
              if (_verdict && _verdict.disguised) {
                const _footer = _mit.buildTruthFooter(_truth, {
                  locale: _mit.pickLocale(_userText),
                  env: process.env,
                });
                if (_footer) {
                  result.content = `${String(result.content || '')}${_footer}`;
                }
              }
            }
          }
        } catch {
          /* fail-soft */
        }
      }
      // 缓存命中率如实上报(B 层, goal 2026-07-04, 截图):用户这句在问缓存命中率(你的命中率
      // 是多少 / ai 模型的命中率),且模型答复搪塞(不确定 / 没有监控工具 / 取决于…)或通篇没给
      // 真实数字时,用网关**实际遥测**追加确定性真值脚注——本轮 usage 的即时命中率 + cacheEconomyStore
      // 各渠道累计命中率。无任何遥测 → 降级不追加(零编造)。METRICS_MARKER 去重。门控
      // KHY_CACHE_METRICS_TRUTH 关 → buildMetricsFooter 返 null → result.content 逐字节不变。fail-soft。
      if (result && result.success === true) {
        try {
          const _cmt = require('../cacheMetricsTruth');
          if (
            _cmt.isEnabled(process.env) &&
            !String(result.content || '').includes(_cmt.METRICS_MARKER)
          ) {
            const _userText = _cmt.pickUserText(prompt, options);
            if (_cmt.isCacheMetricsQuestion(_userText)) {
              let _report = null;
              try {
                _report = require('./cacheEconomyStore').getReport();
              } catch {
                /* 探针不可用 → 只用本轮 usage */
              }
              const _metrics = _cmt.resolveMetrics({
                turnUsage: result.tokenUsage,
                report: _report,
                activeAdapter: result.adapter || result.actualAdapter || options.preferredAdapter,
              });
              const _verdict = _cmt.detectDeflection(result.content, _metrics);
              if (_verdict && _verdict.deflected) {
                const _footer = _cmt.buildMetricsFooter(_metrics, {
                  locale: _cmt.pickLocale(_userText),
                  env: process.env,
                });
                if (_footer) {
                  result.content = `${String(result.content || '')}${_footer}`;
                }
              }
            }
          }
        } catch {
          /* fail-soft */
        }
      }
      // OCR「使用 OCR」确定性脚注(ocrUsageFootnote;OPS-MAN-126,承 OPS-124):本轮确有 OCR 文本被
      // 读出并注入(_ocrImageTextRead,仅 OCR-文本三站点置真,视觉描述/无文本剥图路径均不置)、模型
      // 也成功作答时,OPS-124 只在 prompt 里给了模型一条**披露 OCR**的指令——模型可能忽略 → 正文对
      // OCR 只字不提 → 「明显告知用户」失守。这里做确定性兜底:正文若**尚未**提到 OCR
      // (answerAlreadyDisclosesOcr 未命中 = 模型忽略了指令),在末尾确定性追加一句用户可见脚注;
      // 正文已提 OCR(模型合规)→ 不追加,保持无感、绝不重复披露。与 answerVerifier/modelIdentityTruth
      // 等成功侧确定性脚注同族。FOOTNOTE_MARKER 去重。门控 KHY_OCR_USAGE_FOOTNOTE 关 →
      // buildOcrUsageFootnote 返 null → result.content 逐字节不变。fail-soft。
      if (result && result.success === true && options._ocrImageTextRead) {
        try {
          // OPS-MAN-140(承 OPS-138):OCR 成功读出文本、模型正文**却仍否认收到图**这一格,普通「用了 OCR」
          // 脚注措辞「以上关于这张图片的内容」不成立且不纠正否认。此时改用 visionDenialCorrection 的 OCR-成功
          // 变体,做一句**否认感知**的确定性纠正取代普通脚注(不叠加、避免心灵噪音)。门
          // KHY_VISION_DENIAL_CORRECTION_OCR_READ 关 → _appended 恒 false → 落回下方普通 ocrUsageFootnote,
          // 逐字节回退历史行为;模型未否认(detectImageDenial 未命中)→ 同样落回普通脚注。fail-soft。
          let _appended = false;
          const _vdc = require('./visionDenialCorrection');
          if (
            _vdc.isOcrReadDenialEnabled(process.env) &&
            !String(result.content || '').includes(_vdc.DENIAL_CORRECTION_OCR_READ_MARKER) &&
            _vdc.detectImageDenial(result.content)
          ) {
            const _imgN = Array.isArray(options.images)
              ? options.images.length
              : options._ocrImageTextCount;
            const _footer = _vdc.buildDenialCorrectionNote({
              count: _imgN,
              env: process.env,
              ocrTextRead: true,
            });
            if (_footer) {
              result.content = `${String(result.content || '')}${_footer}`;
              _appended = true;
            }
          }
          if (!_appended) {
            const _ouf = require('./ocrUsageFootnote');
            if (
              _ouf.isFootnoteEnabled(process.env) &&
              !String(result.content || '').includes(_ouf.OCR_USAGE_FOOTNOTE_MARKER) &&
              !_ouf.answerAlreadyDisclosesOcr(result.content)
            ) {
              const _footer = _ouf.buildOcrUsageFootnote({
                count: options._ocrImageTextCount,
                env: process.env,
              });
              if (_footer) {
                result.content = `${String(result.content || '')}${_footer}`;
              }
            }
          }
        } catch {
          /* fail-soft */
        }
      }
      // 空 OCR 剥图路径「模型仍谎称没收到图」的确定性纠正(visionDenialCorrection;OPS-MAN-138,承 OPS-118/
      // 120/122「剥图必留痕」+ OPS-126 确定性脚注哲学):本轮确实带图并被剥离(_ocrFallbackApplied)、但**未**
      // 走 OCR-文本注入(!_ocrImageTextRead,即空 OCR / 读不出路径)、模型却在正文里**否认收到图**
      // (detectImageDenial 命中「消息里没有附带图片 / 当前对话中没有任何图片附件」等)时,prep/救援网三处注入
      // 的诚实底线只是 prompt 指令、被模型无视了 → 这里做**答复侧最后一道确定性纠正**:在末尾追加一句用户可见
      // 脚注,把「你确实上传了图、只是当前通道读不了」这一真相无条件送达。模型正文已诚实承认「收到图但读不出」
      // (detectImageDenial 未命中)→ 不追加,保持无感。与 ocrUsageFootnote 正交(那条判据 _ocrImageTextRead=true)。
      // DENIAL_CORRECTION_MARKER 去重。门控 KHY_VISION_DENIAL_CORRECTION 关 → buildDenialCorrectionNote 返 null
      // → result.content 逐字节不变。fail-soft。
      if (
        result &&
        result.success === true &&
        options._ocrFallbackApplied &&
        !options._ocrImageTextRead
      ) {
        try {
          const _vdc = require('./visionDenialCorrection');
          if (
            _vdc.isEnabled(process.env) &&
            !String(result.content || '').includes(_vdc.DENIAL_CORRECTION_MARKER) &&
            _vdc.detectImageDenial(result.content)
          ) {
            const _imgN = Array.isArray(options.images)
              ? options.images.length
              : options._ocrImageTextCount;
            const _footer = _vdc.buildDenialCorrectionNote({ count: _imgN, env: process.env });
            if (_footer) {
              result.content = `${String(result.content || '')}${_footer}`;
            }
          }
        } catch {
          /* fail-soft */
        }
      }
      // 视觉能力路由透明(B 层, 自审 #6):用户这句在问视觉能力(哪些模型支持图像识别/你能看图吗/
      // 你是多模态吗)时,用 visionCapability SSOT 过滤真实注册表,确定性列出具备视觉能力的真实模型,
      // 并回显本轮**实际路由**的模型能否收图。注册表空 + 实际模型未知 → 降级不追加(零编造)。
      // VISION_MARKER 去重。门控 KHY_VISION_ROUTING_TRUTH 关 → buildVisionFooter 返 null →
      // result.content 逐字节不变。fail-soft。
      if (result && result.success === true) {
        try {
          const _vrt = require('../visionRoutingTruth');
          if (
            _vrt.isEnabled(process.env) &&
            !String(result.content || '').includes(_vrt.VISION_MARKER)
          ) {
            const _userText = _vrt.pickUserText(prompt, options);
            if (_vrt.isVisionQuestion(_userText)) {
              let _candidates = [];
              try {
                const _mfs = require('../multiFreeService');
                if (typeof _mfs.enumerateKnownModels === 'function') {
                  _candidates = _mfs
                    .enumerateKnownModels()
                    .map((m) => ({ id: m.id, provider: m.provider }));
                }
              } catch {
                /* 注册表不可用 → 只回显实际模型 */
              }
              const _activeModel = result.model || result.servedModel || options.model || '';
              let _activeVision = false;
              try {
                const _vc = require('./visionCapability');
                _activeVision = !!(
                  _activeModel && _vc.isVisionCapableModel(_activeModel, { env: process.env })
                );
              } catch {
                _activeVision = false;
              }
              const _footer = _vrt.buildVisionFooter(
                {
                  candidates: _candidates,
                  activeModel: _activeModel,
                  activeSupportsVision: _activeVision,
                },
                { locale: _vrt.pickLocale(_userText), env: process.env }
              );
              if (_footer) {
                result.content = `${String(result.content || '')}${_footer}`;
              }
            }
          }
        } catch {
          /* fail-soft */
        }
      }
      // 缓存前缀击穿归因(承 constants/promptPrefixShape 叶子——此前零消费者):对本轮
      // 实际发往 wire 的 system+tools 拍「影响 provider 前缀缓存复用的部分」快照,挂到
      // result.prefixShape 上,供 REPL 在命中率跌破阈值时把「为什么没命中」从一个数字变成
      // 可定位(系统提示/工具集/工具顺序变了)。纯确定性哈希、零 IO、绝不抛;门控
      // KHY_CACHE_PREFIX_SHAPE 关 → captureShape 返 null → 不挂字段(逐字节回退)。
      // display-only:只是给返回对象加一个诊断字段,绝不影响生成/重试/内容。
      if (result && result.success === true && result.prefixShape == null) {
        try {
          const _pps = require('../../constants/promptPrefixShape');
          const _shape = _pps.captureShape(
            {
              system: options.system || '',
              tools: Array.isArray(options.tools) ? options.tools : [],
            },
            process.env
          );
          if (_shape) {
            result.prefixShape = _shape;
          }
        } catch {
          /* fail-soft:归因是装饰性,绝不打断返回 */
        }
      }
      return languageConsistency ? { ...result, languageConsistency } : result;
    };

  return finishResult;
}

module.exports = { createResultFinalizer };
