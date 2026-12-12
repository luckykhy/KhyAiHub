"use strict";
async function applyVisionRouting(ctx) {
  // 首选/领先通道原生收图(如 codex direct 模式 → Responses API;实测 mindflow
  // gpt-5.3-codex-review 可真视觉读图)→ 不把图剥成 OCR,保留图让该通道真识别。
  // 单一真源 adapterVisionCapability.adapterHandlesImagesNatively(只此一处判定)。
  // 安全:若该通道实际拒图(404 / model_not_found / bad_request),下游 post-failure
  // OCR 网(shouldOcrRescue → extractImageOcrDetails → cascade)会兜底救回,不会毒会话。
  // 门控关 / 叶子不可用 → _nativeVisionAdapter=false → 走下方既有视觉路由,逐字节回退。
  const _leadAdapterKey = ctx.preferredAdapter && ctx.preferredAdapter !== 'auto' ? ctx.preferredAdapter : ctx.orderedAdapters[0] && ctx.orderedAdapters[0].key || '';
  let _nativeVisionAdapter = false;
  try {
    const _leadAdapterEntry = ctx.orderedAdapters.find(entry => entry && entry.key === _leadAdapterKey);
    _nativeVisionAdapter = require('./adapterVisionCapability').adapterHandlesImagesNatively(_leadAdapterKey, process.env, {
      adapter: _leadAdapterEntry && _leadAdapterEntry.adapter,
      options: ctx.options
    });
  } catch {
    /* 叶子不可用 → 保持既有视觉路由 */
  }

  // Probe the concrete route before trusting adapter-level native support. A
  // native image transport only proves that the payload can be sent; the
  // selected endpoint/model may still reject or ignore image input.
  let _visionMeasured = null;
  try {
    const _visionProbe = require('./visionCapabilityProbe');
    const _visionStore = require('./visionCapabilityStore');
    if (_visionProbe.isEnabled(process.env) && ctx.options.model) {
      const _route = {
        adapter: _leadAdapterKey,
        pool: ctx.options.apiPoolProvider || ctx.options.provider || '',
        endpoint: ctx.options.apiEndpoint || '',
        apiFormat: ctx.options.apiFormat || '',
        model: ctx.options.model,
        apiKey: ctx.options.apiKey || ''
      };
      _visionMeasured = _visionStore.getVerdict(_route, process.env);
      if (_visionMeasured === null) {
        const _probeResult = await ctx.self.verifyVisionCapability(_route);
        _visionMeasured = _probeResult.verdict === 'supported' || _probeResult.verdict === 'unsupported' ? _probeResult.verdict : null;
        if (ctx._isVerbose && _probeResult.reason) {
          ctx.emitStatus(`视觉能力实测：${_leadAdapterKey}/${ctx.options.model} → ${_probeResult.verdict}（${_probeResult.reason}）`);
        }
      }
    }
  } catch {
    /* fail-soft: static capability prior remains authoritative for this request */
  }

  // An explicit runtime rejection overrides the adapter's static native flag.
  if (_visionMeasured === 'unsupported') {
    _nativeVisionAdapter = false;
  }
  if (_nativeVisionAdapter) {
    ctx.emitStatus(`识图方法: 原生视觉 — 首选通道 ${_leadAdapterKey} 直接读图`);
  } else {
    try {
      const {
        decideVisionRouting
      } = require('./visionRouting');
      const siblings = ctx.collectProviderSiblingModels(ctx.options.model);
      // 默认视觉兜底 = GLM-4.6V-Flash(用户诉求「先以 GLM-4.6V-Flash」)。仅在:门开
      // (KHY_GLM_VISION_MODEL)+ 用户未自定义 KHY_VISION_FALLBACK_MODEL + GLM key 确实
      // 可用 时,才把该 pin 注入到 decideVisionRouting 的 env。诚实:无 GLM key 绝不路由
      // 到它(避免打到无凭据的模型),回退既有链(env-pin → sibling → OCR)。门关/异常 →
      // 不注入 → 逐字节回退。pin 带 glm/ 前缀 → poolHint='glm' → 定向 GLM 端点。
      let _routingEnv = process.env;
      // GLM 视觉就绪状态:同时供 ① 下面的 GLM pin 注入 ② 更下方 ocr-fallback 分支的
      // 「配 GLM 视觉 key」邀约 两处读取(单点求值,避免重复触 IO)。
      let _glmVisionOn = false;
      let _glmKeyReady = false;
      try {
        const glmVision = require('./glmVisionModel');
        _glmVisionOn = glmVision.glmVisionEnabled(process.env);
        if (_glmVisionOn) {
          try {
            _glmKeyReady = require('../apiKeyPool').hasAvailableKeys('glm');
          } catch {
            /* ignore */
          }
          if (!String(process.env.KHY_VISION_FALLBACK_MODEL || '').trim()) {
            const _pin = glmVision.glmVisionFallbackPin(process.env);
            if (_glmKeyReady && _pin) {
              _routingEnv = {
                ...process.env,
                KHY_VISION_FALLBACK_MODEL: _pin
              };
            }
          }
        }
      } catch {
        /* fail-soft: 叶子/池不可用 → 用 process.env,逐字节回退 */
      }
      // 用户显式配置的视觉端点(vision_endpoint.json):与上方 GLM 默认兜底同一注入
      // 形态,让 visionRouting 的钉选分支零改动吃到 '<pool>/<model>'(语义 eyes-only:
      // 视觉模型只描述图片,描述回传当前文本模型作答)。两道注入缺一不可——只给 pin 的
      // 话,isVisionCapableModel 对带前缀 id 做精确集判定、名字启发式覆盖不了任意
      // model id,钉选会被静默跳过并退回 OCR;详见 visionRoutingEnvPatch 的注释。
      // 位置在 GLM 块之后:GLM 那个 if 判 process.env 而非 _routingEnv,放前面会被
      // 覆盖;放这里也顺带得到正确优先级(用户显式配置 > GLM 默认兜底)。用户手设
      // KHY_VISION_FALLBACK_MODEL / 池无可用 key / 叶不可用 → 原样返回,逐字节回退。
      // apiKeyPool 显式传入而非 store 自己 require:store 被本文件引用,而本文件在
      // 196 成员强连通分量里、apiKeyPool 也在环中,store 静态依赖它就会被拉进环。
      try {
        _routingEnv = require('../visionEndpointStore').applyVisionRoutingEnv(_routingEnv, require('../apiKeyPool'));
      } catch {
        /* fail-soft: 叶不可用 → 用 GLM/既有 env,逐字节回退 */
      }
      const decision = decideVisionRouting({
        hasImage: true,
        currentModel: ctx.options.model,
        candidateModels: siblings,
        env: _routingEnv,
        measured: _visionMeasured
      });
      if (decision.action === 'switch-model' && decision.model) {
        // 视觉候选已定。两种执行方式(门控 KHY_VISION_DESCRIBE_RETURN,默认开):
        //   ① describe-and-return(门开):视觉模型**只描述**图片 → 描述文本注入 prompt →
        //      **原文本模型**据此作答(用户选定的强模型始终是回答者;视觉模型仅当「眼睛」)。
        //   ② switch-model 替换(门关 / 描述失败 / 叶子不可用):视觉模型直接接管整轮作答
        //      (逐字节回退到既有行为)。
        // 复用既有 poolHint→apiPoolProvider 覆盖逻辑(pinned 跨 pool 视觉兜底须定向端点)。
        const pinnedPool = decision.reason === 'switched_to_pinned_vision_model' ? ctx._normalizeApiPoolProvider(decision.poolHint) : null;
        let _describeReturnOn = false;
        try {
          _describeReturnOn = require('./visionDescribeReturn').isVisionDescribeReturnEnabled(process.env);
        } catch {
          /* 叶子不可用 → 当门关处理,走下方 switch 替换,逐字节回退 */
        }
        let _describeDone = false;
        let _describeAttempted = false;
        if (_describeReturnOn) {
          // describe-and-return:嵌套调视觉模型识图(precedent:RecognizeImage 亦经
          // gateway.generate 识图)。_visionDescribePass 短路本视觉块防二次进入;嵌套模型
          // 本就视觉可用故 decideVisionRouting 也判 keep,无限递归双保险。绝不外抛:任何
          // 失败/空描述 → 试下一备用视觉候选;全部失败 → 诚实说明 + OCR 兜底(见下),
          // 不违反「非视觉模型永不收到裸图」不变量(始终由视觉模型收图,失败则剥图)。

          // 用户可见中间消息门控(KHY_VISION_INTERMEDIATE_MESSAGE)——单次求值,供每个候选复用。
          let _intermediateEnabled = false;
          try {
            const flagReg = require('../flagRegistry');
            _intermediateEnabled = flagReg.isFlagEnabled('KHY_VISION_INTERMEDIATE_MESSAGE', process.env);
          } catch {
            /* 叶子不可用 → 当门关 */
          }

          // 有序描述尝试列表:主视觉模型 +(门开 KHY_VISION_FALLBACK_CASCADE)有 key 的备用视觉
          // 模型(GLM 优先,排除主模型)。门关 → 只含主模型 = 逐字节回退单次尝试。
          const _attempts = [{
            model: decision.model,
            poolHint: pinnedPool || undefined
          }];
          try {
            const flagReg = require('../flagRegistry');
            if (flagReg.isFlagEnabled('KHY_VISION_FALLBACK_CASCADE', process.env)) {
              const {
                collectVisionFallbackCandidates
              } = require('./visionFallbackCandidates');
              const _cands = collectVisionFallbackCandidates({
                failedModel: decision.model,
                env: process.env
              });
              for (const c of Array.isArray(_cands) ? _cands : []) {
                if (c && c.model) {
                  _attempts.push({
                    model: c.model,
                    poolHint: ctx._normalizeApiPoolProvider(c.poolHint) || undefined
                  });
                }
              }
            }
          } catch {
            /* 叶子不可用 → 只试主模型,逐字节回退 */
          }
          const _primaryModel = decision.model;
          const vdr = require('./visionDescribeReturn');
          let _lastRawError = null;
          // v2: 始终告知用户当前识图方法（不依赖 verbose）
          ctx.emitStatus(`识图方法: 视觉模型代理 — 调用 ${_primaryModel} 识图，结果回传当前模型作答`);
          // OPS-MAN-145:级联候选索引 + 前一候选模型名,供 visionCascadeAttemptNotice 把候选 2..N 的
          // 冗余首句「我无法直接识别图片内容。」折成「<prev> 不可用，正在改用 <model> 继续识别...」。
          let _attIdx = 0;
          let _prevAttemptModel = null;
          // v2 阶段通知：进入视觉代理（describe-and-return）前发带 phase 的 status chunk，
          // TUI 回合阶段链显示「视觉模型识图中」。status 通道是静默旁路（非 assistant 消息），
          // 不受 KHY_VISION_INTERMEDIATE_MESSAGE 门控；fail-soft，emitStatus 自带去重与吞错。
          ctx.emitStatus(`当前模型不支持图片，已切换视觉模型 ${_primaryModel} 识别图片，识别结果将回传给当前模型作答`, 'vision');
          let _successModel = null;
          for (const _att of _attempts) {
            _describeAttempted = true;
            if (_intermediateEnabled && _attIdx === 0) {
              // A vision turn exposes one start message. Candidate failover remains
              // internal progress and is summarized once when recognition completes.
              try {
                // OPS-MAN-150:仅在**显示边界**去 provider 路由前缀(glm/glm-4.6v-flash → glm-4.6v-flash,
                // 保大小写)。首候选 = 被切换钉住的视觉模型带路由前缀,其余候选是裸 id → 不归一则 prose
                // 前后不一致泄漏内部路由。门关/叶不可用 → 原样(逐字节回退,含前缀)。内部 _att.model /
                // _prevAttemptModel 路由态完全不动(poolHint 解析仍靠原始带前缀 id)。
                let _dispModel = _att.model;
                let _dispPrev = _prevAttemptModel;
                try {
                  const _vmdn = require('./visionModelDisplayName');
                  _dispModel = _vmdn.toDisplayModelName(_att.model, process.env);
                  _dispPrev = _prevAttemptModel == null ? _prevAttemptModel : _vmdn.toDisplayModelName(_prevAttemptModel, process.env);
                } catch {
                  /* 叶不可用 → 原样带前缀,逐字节回退 */
                }
                const _note = require('./visionCascadeAttemptNotice').buildCascadeAttemptNotice({
                  index: _attIdx,
                  model: _dispModel,
                  prevModel: _dispPrev,
                  env: process.env
                });
                if (_note) {
                  ctx.emitAssistantMessage(_note);
                }
              } catch {
                const visionModel = _att.model || '视觉模型';
                ctx.emitAssistantMessage(`我无法直接识别图片内容。正在调用 ${visionModel} 进行识别，请稍候...`);
              }
            }
            try {
              // ⚠️ 关键:poolHint(如 'glm')只在 `api` 适配器内部被读取
              // (_resolveApiPoolProviderForRequest → 仅 entry.key==='api' 时消费)。
              // 若不同时把 preferredAdapter 钉到 'api',这个嵌套 generate() 会从头跑
              // 完整适配器级联(kiro→cursor→trae→…→api),排在 api 前面的 OpenAI 兼容
              // 通道会先接住请求、拿到裸视觉模型名(glm-4.6v-flash)打到自己的上游 →
              // 那里没有此模型 → `OpenAI: 404 model_not_found`,识图永远失败(实测根因)。
              // 故:有 poolHint → 强制钉 api 适配器 + strictPreferred(失败不擅自级联到
              // 别的通道,而是返回失败结果,由本 _attempts 循环去试下一个 GLM 视觉候选)。
              // 无 poolHint(裸候选,默认同池)→ 保持原样让级联自然解析(逐字节回退)。
              const _pinApiAdapter = ctx.self._shouldPinApiAdapterForVisionDescribe(_att.poolHint);
              // 默认值走 samplingDefaults 叶（懒加载 + fail-soft，理由见叶头注）。
              let _sd;
              try {
                _sd = require('./samplingDefaults').getDefaults('precise', 'visionDescribe');
              } catch {
                _sd = null;
              }
              const _r = await ctx.self.generate(vdr.buildDescribePrompt(), {
                model: _att.model,
                images: ctx.options.images,
                maxTokens: _sd ? _sd.maxTokens : 2048,
                temperature: _sd ? _sd.temperature : 0.2,
                apiPoolProvider: _att.poolHint || undefined,
                provider: undefined,
                preferredAdapter: _pinApiAdapter ? 'api' : 'auto',
                strictPreferred: _pinApiAdapter ? true : false,
                _visionDescribePass: true
              });
              if (_r && _r.success && _r.content) {
                const _injection = vdr.buildDescriptionInjection([String(_r.content)], {
                  model: _att.model
                });
                if (_injection) {
                  _successModel = _att.model || _primaryModel;
                  ctx.prompt = `${ctx.prompt || ''}\n\n${_injection}`;
                  // 复用 _ocrFallbackApplied 防重入 + _ocrFallbackText 供 finishResult 网络
                  // 中断时用已识别文本诚实兜底(等同 OCR 兜底的落盘语义)。剥图:原文本模型
                  // 是纯文本,只据描述作答。
                  ctx.options = {
                    ...ctx.options,
                    images: undefined,
                    _ocrFallbackApplied: true,
                    _ocrFallbackText: _injection
                  };
                  ctx.hasImageInput = false;
                  _describeDone = true;
                  if (_intermediateEnabled) {
                    // Keep failover context and completion in one terminal notice so a
                    // vision turn has one start message and one result closure.
                    const _failoverNote = _att.model !== _primaryModel ? `主视觉模型 ${_primaryModel} 不可用，已自动改用 ${_att.model} 完成识别，` : '';
                    ctx.emitAssistantMessage(`${_failoverNote}视觉识别完成，正在根据识别结果为您作答。`);
                  }
                  if (ctx._isVerbose) {
                    ctx.emitStatus(`检测到图片输入：已用视觉模型 ${_att.model} 描述图片并回传给当前文本模型作答`);
                  }
                  break;
                }
              } else {
                // 失败结果(非抛错):记录真因供后续诚实说明(脱敏在 buildVisionFailureMessage 内)。
                _lastRawError = _r && (_r.content || _r.error) || _lastRawError;
              }
            } catch (descErr) {
              _lastRawError = descErr && descErr.message || _lastRawError;
              /* 描述失败 → 试下一备用候选 / 落下方诚实兜底,绝不外抛保图 */
            }
            // OPS-145:本候选已失败(成功分支在上方 break),记下模型名供下一候选提示「<prev> 不可用」。
            _prevAttemptModel = _att.model || _prevAttemptModel;
            _attIdx += 1;
          }

          // v2 阶段通知：视觉代理阶段收口（成功/失败都发，tracker 的 vision 阶段不悬挂）。
          if (_describeAttempted) {
            ctx.emitStatus(_describeDone ? `视觉模型 ${_successModel || _primaryModel} 识图完成，结果已回传当前模型继续作答` : '视觉模型识图未成功，转入兜底路径（OCR / 模型替换）继续处理图片', 'vision-done');
          }
          if (!_describeDone && _describeAttempted) {
            // 全部视觉候选失败。两件事必须**解耦**:
            //   ① 人可见失败说明(门 KHY_VISION_FAILURE_SUMMARY = _summaryOn,纯装饰);
            //   ② 剥图 + OCR 兜底 + 「图片确实收到但读不出」诚实底线(**安全不变量**)。
            // 历史缺陷(2026-07-12 用户实测「Khy 无法正确读图 / 没有附带图片」):底线代码被错误地
            // 嵌在 `if (_summaryOn)` 内 —— 当失败说明门关时,底线被一并跳过,控制流落到下方 switch
            // 替换,把读不出的图**留着**改投**刚刚 404 的视觉模型**,最终文本模型在**毫无「图片存在」
            // 说明**下作答 → 如实却荒谬地回「消息里没有附带图片」。故用独立 default-on 门
            // KHY_VISION_DESCRIBE_FAIL_OCR_FLOOR(_floorOn)把底线与失败说明拆开:底线门开(默认)→
            // 无论是否展示失败说明,都剥图 + OCR + 底线;门关 → 逐字节回退旧行为(底线仅 _summaryOn
            // 触发,再落下方 switch 替换)。
            let _summaryOn = false;
            try {
              _summaryOn = require('./visionFailureSummary').isVisionFailureSummaryEnabled(process.env);
            } catch {
              /* 叶子不可用 → 当门关 */
            }
            let _floorOn = false;
            try {
              _floorOn = require('./visionOcrFallback').isDescribeFailFloorEnabled(process.env);
            } catch {
              /* 叶子不可用 → 当门关,逐字节回退到仅 _summaryOn 触发底线 */
            }
            // OPS-MAN-142(承 OPS-140「减少显示的心灵噪音」):失败墙(含「粘贴 API Key」)原本在
            // 此处 OCR 兜底**之前**无条件发射。当图是含字图、随后本地 OCR **成功读出**时,那块吓人
            // 失败墙已先甩给用户,与紧接着的「已用 OCR 成功识别」自相矛盾 = 最响噪音。门
            // KHY_VISION_FAILURE_SUMMARY_OCR_SUPPRESS default-on → 把失败墙**推迟**到 OCR 结果已知
            // 之后:OCR 成功 → 抑制(_deferredFailureMsg 永不发);OCR 读空 → 照发。门关 → 逐字节
            // 回退(墙在 OCR 之前无条件发射)。
            let _ocrSuppressOn = false;
            try {
              _ocrSuppressOn = require('./visionFailureSummary').isFailureSummaryOcrSuppressEnabled(process.env);
            } catch {
              /* 叶子不可用 → 当门关,墙照旧于 OCR 前发射 */
            }
            let _deferredFailureMsg = null;
            if (_summaryOn) {
              try {
                const _msg = require('./visionFailureSummary').buildVisionFailureMessage({
                  rawError: _lastRawError,
                  model: _primaryModel,
                  env: process.env
                });
                if (_msg) {
                  if (_ocrSuppressOn) {
                    _deferredFailureMsg = _msg;
                  } // 推迟到 OCR 结果已知后再决定
                  else {
                    ctx.emitAssistantMessage(_msg);
                  } // 门关 → 逐字节回退:OCR 前无条件发射
                }
              } catch {
                /* fail-soft:说明失败不阻断兜底 */
              }
            }
            if (_summaryOn || _floorOn) {
              // 剥图 + OCR 兜底 + 保留原文本模型(与 ocr-fallback 分支同款不变量处理)。
              let _ocrTexts = [];
              let _ocrDetails = [];
              try {
                _ocrDetails = ctx.extractImageOcrDetails(ctx.options.images, {
                  maxImages: 3,
                  maxChars: 1200
                });
                _ocrTexts = _ocrDetails.map(d => d.text);
              } catch {
                _ocrDetails = [];
                _ocrTexts = [];
              }
              if (_ocrTexts.length > 0) {
                const _ocrBlock = _ocrTexts.map((t, i) => `【图片${i + 1} OCR 文本】\n${t}`).join('\n\n');
                ctx.prompt = `${ctx.prompt || ''}\n\n[视觉模型不可用，以下为图片 OCR 识别文本，请据此作答]\n${_ocrBlock}`;
                ctx.prompt = ctx._appendOcrLowConfidenceCaveat(ctx.prompt, _ocrDetails);
                ctx.prompt = ctx._appendOcrCoverageNotice(ctx.prompt, {
                  totalImages: ctx.mediaCap ? ctx.mediaCap.total : Array.isArray(ctx.options.images) ? ctx.options.images.length : 0,
                  ocrTextCount: _ocrTexts.length,
                  maxImages: ctx.mediaCap ? ctx.mediaCap.maxImages : 3
                });
                ctx.prompt = ctx._appendOcrTruncationNotice(ctx.prompt, _ocrDetails);
                ctx.prompt = ctx._appendOcrLanguageNotice(ctx.prompt, _ocrDetails);
                ctx.prompt = ctx._appendOcrOrientationNotice(ctx.prompt, _ocrDetails);
                ctx.prompt = ctx._appendOcrResolutionNotice(ctx.prompt, _ocrDetails);
                // OCR 成功路径「使用 OCR 透明告知」(无条件):上面六条告诫都是条件型,干净成功时全静默,
                // 模型据 OCR 文本作答却从不告诉用户用了 OCR。本条要求模型无感但明显地向用户披露。门关回退。
                ctx.prompt = ctx._appendOcrUsageDisclosure(ctx.prompt, {
                  count: _ocrTexts.length
                });
                ctx.prompt = ctx._appendVisionKeyOffer(ctx.prompt, _glmVisionOn, _glmKeyReady);
                ctx.options = {
                  ...ctx.options,
                  images: undefined,
                  _ocrFallbackApplied: true,
                  _ocrFallbackText: _ocrBlock,
                  _ocrImageTextRead: true,
                  _ocrImageTextCount: _ocrTexts.length
                };
                // OPS-MAN-132(承 OPS-127):把「已降级到 OCR」无条件实时状态从 Site3 扩到 prep 期 Site1。
                // 下方 1618 的 emitStatus 仅 _isVerbose 时发 → 非 verbose 用户在 prep 期 OCR 降级时实时进度层
                // 沉默。此处仅 !_isVerbose 时补一条(verbose 用户已有既有状态,避免重复)。门 KHY_OCR_RESCUE_STATUS_PREP
                // 关 / 叶不可用 → 返 null 不 emit,逐字节回退历史「非 verbose prep 期静默」。
                // OPS-MAN-148(承 OPS-132+OPS-144「减少心灵噪音」):下方 OPS-144 闭合(1675)在本 Site1 路径上
                // 也会发一条同义「已改用本地 OCR 成功识别…据此作答」的 assistant_message,且 prep-status 含「成功」
                // 被 emitRuntimeStatus 误分类为永久「模型已连接」行 → 两条永久行叠同一公告 = 冗余噪音。故:闭合确将
                // 发射时(_intermediateEnabled && 闭合门开)抑制这条冗余 prep-status,只留更清晰的闭合。门
                // KHY_OCR_RESCUE_PREP_CLOSURE_DEDUP 关 / 叶不可用 → 不抑制 = 逐字节回退(prep+闭合并存)。仅 Site1;
                // Site2(ocr-fallback 无级联无闭合,~1796)不调用本守卫,始终保留 prep-status。fail-soft。
                if (!ctx._isVerbose) {
                  try {
                    const _ors = require('./ocrRescueStatusNotice');
                    let _closureWillFire = false;
                    try {
                      _closureWillFire = _intermediateEnabled && require('./visionOcrSuccessClosure').isVisionOcrSuccessClosureEnabled(process.env);
                    } catch {
                      _closureWillFire = false;
                    }
                    const _suppressPrep = _ors.shouldSuppressPrepForClosure({
                      intermediateEnabled: _intermediateEnabled === true,
                      closureEnabled: _closureWillFire === true,
                      env: process.env
                    });
                    if (!_suppressPrep) {
                      const _prep = _ors.buildOcrRescuePrepStatus({
                        count: _ocrTexts.length,
                        modelName: _primaryModel,
                        env: process.env
                      });
                      if (_prep) {
                        ctx.emitStatus(_prep);
                      }
                    }
                  } catch {
                    /* fail-soft:叶不可用则按历史静默 */
                  }
                }
                // OPS-MAN-144:describe-fail → OCR-成功的用户可见闭合。上面每个候选视觉模型识别前
                // 都发过「正在调用 <模型>,请稍候...」(KHY_VISION_INTERMEDIATE_MESSAGE),但视觉全失败后
                // 走 OCR 成功兜底时,那 N 条「请稍候」承诺无人闭合(describe-成功在 line 1554 有闭合,此处没有)。
                // 补一条「视觉模型均不可用,已改用本地 OCR 成功识别<N 张>图片,正在据此作答」:闭合悬空承诺 +
                // 中间消息层无感明显告知已降级到 OCR。共享 _intermediateEnabled 前提(中间消息门关则整体不发);
                // 独立门 KHY_VISION_OCR_SUCCESS_CLOSURE 关 → 叶返 null → 逐字节回退(不发闭合)。fail-soft。
                if (_intermediateEnabled) {
                  try {
                    const _closure = require('./visionOcrSuccessClosure').buildOcrSuccessClosure({
                      count: _ocrTexts.length,
                      env: process.env
                    });
                    if (_closure) {
                      ctx.emitAssistantMessage(_closure);
                    }
                  } catch {
                    /* fail-soft:叶不可用则不发闭合 */
                  }
                }
              } else {
                // OPS-MAN-142:OCR 读空 = 真失败 → 补发被推迟的失败墙(门开时才有 _deferredFailureMsg;
                // 门关时墙已在 OCR 前发过,此处 _deferredFailureMsg 恒 null 不重发 = 逐字节等价)。
                if (_deferredFailureMsg) {
                  try {
                    ctx.emitAssistantMessage(_deferredFailureMsg);
                  } catch {
                    /* fail-soft */
                  }
                }
                const _imgCount = Array.isArray(ctx.options.images) ? ctx.options.images.length : 0;
                let _unreadableNote = null;
                try {
                  _unreadableNote = require('./visionOcrFallback').buildVisionUnreadableNote({
                    count: _imgCount
                  });
                } catch {
                  /* 叶子不可用 → 保持后续清图 */
                }
                // OPS-120(承 OPS-118「安全不变量绝不该由装饰门决定去留」):下面剥图是**无条件**的,
                // 但上面的「收到图但读不出」说明 buildVisionUnreadableNote 受 KHY_VISION_OCR_FALLBACK
                // (OCR **功能门**)约束——用户关掉 OCR 兜底功能时它返 null → 说明缺席、图却照样被剥 →
                // 文本模型收到无图无说明的裸 prompt → 谎称「消息里没有附带图片」(2026-07-12 用户实测)。
                // 故:说明缺席时退回**不提 OCR 的最小诚实底线**(独立 default-on 门 KHY_VISION_STRIP_IMAGE_FLOOR,
                // 与 OCR 功能门正交),保住「剥图 ⟹ 必留『图收到但读不出』痕迹」不变量。门关/叶子不可用 →
                // 底线返 null → 逐字节回退历史行为(剥图无痕)。
                if (!_unreadableNote) {
                  try {
                    _unreadableNote = require('./visionOcrFallback').buildStrippedImageFloorNote({
                      count: _imgCount,
                      env: process.env
                    });
                  } catch {
                    /* 叶子不可用 → 门关等价,逐字节回退(剥图无痕) */
                  }
                }
                if (_unreadableNote) {
                  ctx.prompt = `${ctx.prompt || ''}\n\n${_unreadableNote}`;
                  ctx.prompt = ctx._appendVisionKeyOffer(ctx.prompt, _glmVisionOn, _glmKeyReady);
                }
                ctx.options = {
                  ...ctx.options,
                  images: undefined,
                  _ocrFallbackApplied: true
                };
              }
              ctx.hasImageInput = false;
              _describeDone = true; // 已优雅兜底,勿再落下方 switch 替换
              if (ctx._isVerbose) {
                ctx.emitStatus(`检测到图片输入：视觉模型 ${_primaryModel} 及全部备用候选均失败，已诚实说明并剥图/OCR 兜底,由原文本模型作答`);
              }
            }
          }
        }
        if (!_describeDone) {
          // 门关(describe-return / failure-summary)/ 叶子不可用 → 既有 switch-model 替换(逐字节回退)。
          const prevModel = ctx.options.model;
          ctx.options = {
            ...ctx.options,
            model: decision.model
          };
          ctx.emitStatus(`识图方法: 模型替换 — 改选视觉模型 ${decision.model} 直接作答`);
          if (decision.reason === 'switched_to_pinned_vision_model') {
            // 跨 pool 视觉兜底(KHY_VISION_FALLBACK_MODEL):钉选模型可能不在当前 pool
            // (如当前 SenseNova、兜底 relay/gpt-4o-mini)。_resolveApiPoolProviderForRequest
            // 优先用 options.apiPoolProvider/provider,会把请求钉回旧 pool 端点 → 404。
            // 故用钉选模型自带的 provider 前缀(decision.poolHint,纯叶子解析)覆盖 scope;
            // 无前缀(裸名,默认同 pool)→ 清空 scope,交下游按模型名/默认解析,绝不钉回旧 pool。
            ctx.options = {
              ...ctx.options,
              apiPoolProvider: pinnedPool || undefined,
              provider: undefined
            };
          }
          if (ctx._isVerbose) {
            ctx.emitStatus(`检测到图片输入：当前模型不支持视觉，已自动改选视觉模型 ${decision.model}（原 ${prevModel || '默认'}）`);
          }
        }
      } else if (decision.action === 'mcp-vision') {
        // MCP 视觉工具：通过 deepseek-eyes 等 MCP 服务器识图，将描述注入 prompt
        // 由当前纯文本模型作答。失败则退到同 provider 视觉兄弟模型，再失败才 OCR。
        const mcpServerName = decision.mcpServer || process.env.KHY_MCP_VISION_SERVER;
        let mcpVisionText = '';
        ctx.emitStatus(`识图方法: MCP 视觉工具 — ${mcpServerName} 识图中…`);
        try {
          const mcpResult = await ctx._callMcpVisionTool(mcpServerName, ctx.options.images);
          const _mcpErrors = Array.isArray(mcpResult.errors) ? mcpResult.errors : [];
          if (mcpResult.text && mcpResult.text.trim()) {
            mcpVisionText = mcpResult.text.trim();
            const _mcpImageCount = Array.isArray(ctx.options.images) ? ctx.options.images.length : 0;
            let _mcpSuccessNote = '';
            try {
              const _visionFallback = require('./visionOcrFallback');
              ctx.prompt = _visionFallback.stripConsumedImageBridgeText(ctx.prompt || '');
              if (Array.isArray(ctx.options.messages)) {
                ctx.options = {
                  ...ctx.options,
                  messages: _visionFallback.stripConsumedImageBridgeMessages(ctx.options.messages)
                };
              }
              _mcpSuccessNote = _visionFallback.buildMcpVisionSuccessNote({
                count: _mcpImageCount
              });
            } catch {
              /* helper unavailable: retain the summary-only behavior */
            }
            ctx.prompt = `${ctx.prompt || ''}\n\n${_mcpSuccessNote || '[图片已完成视觉识别] 请依据以下描述直接回答，不要再次读取历史图片路径。'}\n${mcpVisionText}`;
            ctx.options = {
              ...ctx.options,
              images: undefined,
              _ocrFallbackApplied: true,
              _mcpVisionApplied: true,
              _imageTransportConsumed: true,
              _mcpVisionText: mcpVisionText
            };
            ctx.hasImageInput = false;
            ctx.emitStatus(`识图方法: MCP ${mcpServerName} 识别完成 ✓`);
          } else if (_mcpErrors.length) {
            const errSummary = _mcpErrors.join('；');
            ctx.emitStatus(`[MCP] ${mcpServerName} 识别失败：${errSummary}。将尝试其他视觉模型或 OCR 兜底。`);
            // MCP 失败属于转场状态，不单独插入助手消息；后续视觉候选或 OCR
            // 路径会发出唯一的结果闭合，避免用户看到断裂的双重进度块。
          }
        } catch (mcpErr) {
          ctx.emitStatus(`[MCP] ${mcpServerName} 识别失败(${mcpErr.message})，尝试同 provider 视觉模型…`);
        }
        // MCP 无结果：先在同 provider 兄弟里找视觉模型；auto 模式下还会扫描
        // 所有 provider 找跨 provider 视觉模型（如 step-3.7-flash）。
        if (!mcpVisionText) {
          const {
            pickVisionCandidate,
            _candidateModelId,
            isVisionCapableModel
          } = require('./visionCapability');
          let visionModel = null;
          let poolHint = null;

          // 1) 同 provider 兄弟
          const others = (Array.isArray(siblings) ? siblings : []).filter(c => {
            const id = String(_candidateModelId(c) || '').trim().toLowerCase();
            return id && id !== String(ctx.options.model || '').trim().toLowerCase();
          });
          const picked = pickVisionCandidate(others, {
            env: process.env
          });
          if (picked) {
            visionModel = String(_candidateModelId(picked) || '').trim();
          }

          // 2) 同 provider 没有 → 看 KHY_VISION_FALLBACK_MODEL
          //    - 具体模型名（如 step-3.7-flash）：直接用
          //    - 'auto'：扫描所有 provider 的模型池，找第一个支持视觉的
          if (!visionModel) {
            const fallback = String(process.env.KHY_VISION_FALLBACK_MODEL || '').trim().toLowerCase();
            if (fallback === 'auto') {
              // 扫描所有 provider 的模型池，排除当前模型
              const currentLower = String(ctx.options.model || '').trim().toLowerCase();
              try {
                const registry = require('../customProviderRegistry');
                const allProviders = registry.listProviders();
                for (const provider of allProviders) {
                  const models = Array.isArray(provider.models) ? provider.models : [];
                  for (const m of models) {
                    const mLower = String(m || '').trim().toLowerCase();
                    if (!mLower || mLower === currentLower) {
                      continue;
                    }
                    if (isVisionCapableModel(m, {
                      env: process.env
                    })) {
                      visionModel = String(m).trim();
                      poolHint = String(provider.poolKey || '').trim() || null;
                      break;
                    }
                  }
                  if (visionModel) {
                    break;
                  }
                }
              } catch {
                /* 叶子不可用 → 跳过 auto 扫描 */
              }
            } else if (fallback) {
              const fallbackLower = fallback.toLowerCase();
              if (fallbackLower !== String(ctx.options.model || '').trim().toLowerCase()) {
                visionModel = fallback;
                poolHint = require('./visionRouting')._modelProviderPrefix(fallback);
              }
            }
          }
          if (visionModel) {
            const _pinnedPool = poolHint ? ctx._normalizeApiPoolProvider(poolHint) : null;
            let _describeReturnOn = false;
            try {
              _describeReturnOn = require('./visionDescribeReturn').isVisionDescribeReturnEnabled(process.env);
            } catch {
              /* 门关 */
            }
            let _describeDone = false;
            if (_describeReturnOn) {
              const vdr = require('./visionDescribeReturn');
              const _pinApiAdapter = typeof ctx.self._shouldPinApiAdapterForVisionDescribe === 'function' ? ctx.self._shouldPinApiAdapterForVisionDescribe(_pinnedPool) : false;
              const _r = await ctx.self.generate(vdr.buildDescribePrompt(), {
                model: visionModel,
                images: ctx.options.images,
                maxTokens: 2048,
                apiPoolProvider: _pinnedPool || undefined,
                provider: undefined,
                preferredAdapter: _pinApiAdapter ? 'api' : 'auto',
                strictPreferred: _pinApiAdapter ? true : false,
                _visionDescribePass: true
              });
              if (_r && _r.success && _r.content) {
                const _injection = vdr.buildDescriptionInjection([String(_r.content)], {
                  model: visionModel
                });
                if (_injection) {
                  ctx.prompt = `${ctx.prompt || ''}\n\n${_injection}`;
                  ctx.options = {
                    ...ctx.options,
                    images: undefined,
                    _ocrFallbackApplied: true,
                    _visionDescribePass: true
                  };
                  ctx.hasImageInput = false;
                  _describeDone = true;
                  ctx.emitStatus(`视觉模型 ${visionModel} 描述图片完成（MCP 不可用回退）`);
                }
              }
            }
            if (!_describeDone) {
              ctx.options = {
                ...ctx.options,
                model: visionModel
              };
              if (_pinnedPool) {
                ctx.options = {
                  ...ctx.options,
                  apiPoolProvider: _pinnedPool,
                  provider: undefined
                };
              }
              const source = poolHint ? '跨 provider' : '同 provider';
              ctx.emitStatus(`已改选视觉模型 ${visionModel}（MCP 不可用，${source}切换）`);
            }
          }
          // 同 provider 和跨 provider 都找不到 → 自然落到下方 OCR fallback
        }
      } else if (decision.action === 'ocr-fallback') {
        // OCR 提取**绝不能**把异常抛到本块外层 catch(visionErr) —— 那条 catch 会「保持
        // 当前通道」即把原图**留下**,于是无视觉能力的模型收到读不懂的图,如实却荒谬地回
        // 「我没有收到图片」(用户实测)。此处 decideVisionRouting 已判定当前 provider 无
        // 任何视觉模型,故无论 OCR 成败,图都**必须**被剥离:成功 → 注入 OCR 文本;失败/抛错
        // /无文本 → 注入诚实「收到图但读不出」说明并清图。把提取包进本地 try,抛错等价于「无
        // 文本」,保证「非视觉模型永不收到裸图」这一不变量。
        ctx.emitStatus('识图方法: 本地 OCR — 无可用视觉模型，提取图片文字后由当前模型作答');
        let ocrTexts = [];
        let ocrDetails = [];
        try {
          ocrDetails = ctx.extractImageOcrDetails(ctx.options.images, {
            maxImages: 3,
            maxChars: 1200
          });
          ocrTexts = ocrDetails.map(d => d.text);
        } catch {
          ocrDetails = [];
          ocrTexts = []; /* 抛错 → 当作无文本,落下方诚实清图路径,绝不外抛保图 */
        }
        if (ocrTexts.length > 0) {
          const ocrBlock = ocrTexts.map((t, i) => `【图片${i + 1} OCR 文本】\n${t}`).join('\n\n');
          ctx.prompt = `${ctx.prompt || ''}\n\n[当前模型不支持视觉，以下为图片 OCR 识别文本，请据此作答]\n${ocrBlock}`;
          // 若 OCR 引擎自评置信偏低,追加诚实告诫(别把误识文字当铁定事实)。门关/无低置信 →
          // 逐字节回退。必须在 _appendVisionKeyOffer 之前:告诫紧随 OCR 文本块,邀约收尾。
          ctx.prompt = ctx._appendOcrLowConfidenceCaveat(ctx.prompt, ocrDetails);
          // 覆盖率诚实:上述文本可能没覆盖全部图片(超上限被丢 / 部分读不出)→ 追加告诫,别让
          // 模型默认已看到所有图片。与置信度告诫正交。无缺口/门关 → 逐字节回退。
          ctx.prompt = ctx._appendOcrCoverageNotice(ctx.prompt, {
            totalImages: Array.isArray(ctx.options.images) ? ctx.options.images.length : 0,
            ocrTextCount: ocrTexts.length,
            maxImages: 3
          });
          // 单图内文本完整性诚实:某张稠密图 OCR 全文超上限被截断 → 追加告诫,别把残缺文本当
          // 完整依据。与置信度、覆盖率两条正交。无截断/门关 → 逐字节回退。
          ctx.prompt = ctx._appendOcrTruncationNotice(ctx.prompt, ocrDetails);
          // 语言包可用性诚实:请求的 OCR 语言被本机缺包窄化 → 被丢弃语言的文字未能识别,追加告诫。
          // 与置信度、覆盖率、截断三条正交。无丢弃/门关 → 逐字节回退。
          ctx.prompt = ctx._appendOcrLanguageNotice(ctx.prompt, ocrDetails);
          // 方向自动校正诚实(纠正型轴):侧拍/旋转图经 docHelper 旋正后才识别成功,告知模型文本
          // 取自旋正后的图。门 KHY_OCR_AUTO_ORIENT 关 → docHelper 不旋转 → 无数据 → 逐字节回退。
          ctx.prompt = ctx._appendOcrOrientationNotice(ctx.prompt, ocrDetails);
          // 低分辨率自动放大诚实(第二条纠正型轴):过小/低分辨率图经 docHelper 放大后才识别成功,
          // 告知模型文本取自放大后的图。门 KHY_OCR_UPSCALE 关 → docHelper 不放大 → 无数据 → 回退。
          ctx.prompt = ctx._appendOcrResolutionNotice(ctx.prompt, ocrDetails);
          // OCR 成功路径「使用 OCR 透明告知」(无条件):上面六条告诫都是条件型,干净成功时全静默,模型
          // 据 OCR 文本作答却从不告诉用户用了 OCR。本条要求模型无感但明显地向用户披露。门关回退。
          ctx.prompt = ctx._appendOcrUsageDisclosure(ctx.prompt, {
            count: ocrTexts.length
          });
          // 顺带:若 GLM 视觉门控开、但用户尚未配置 GLM key(_glmVisionOn && !_glmKeyReady),
          // 追加一句面向模型的邀约,让模型在末尾主动问「要不要配 GLM 视觉 key 让我直接看图」——
          // 统一「透明视觉降级」三种出路。门控关/无缺失 → 叶子返 null,不注入,逐字节回退。
          ctx.prompt = ctx._appendVisionKeyOffer(ctx.prompt, _glmVisionOn, _glmKeyReady);
          // 同时记下已识别文本:若随后调远端模型遇网络中断,finishResult 会用它给诚实降级
          // 兜底,而不是把离线已能识别的文字丢掉(KHY_OCR_TEXT_ON_NETFAIL)。
          ctx.options = {
            ...ctx.options,
            images: undefined,
            _ocrFallbackApplied: true,
            _ocrFallbackText: ocrBlock,
            _ocrImageTextRead: true,
            _ocrImageTextCount: ocrTexts.length
          };
          ctx.hasImageInput = false;
          // OPS-MAN-132(承 OPS-127):把「已降级到 OCR」无条件实时状态从 Site3 扩到 prep 期 Site2。
          // 下方 emitStatus 仅 _isVerbose 时发 → 非 verbose 用户在 prep 期 OCR 降级时实时进度层沉默。
          // 此处仅 !_isVerbose 时补一条(verbose 用户已有既有状态,避免重复)。门 KHY_OCR_RESCUE_STATUS_PREP
          // 关 / 叶不可用 → 返 null 不 emit,逐字节回退历史「非 verbose prep 期静默」。
          if (!ctx._isVerbose) {
            try {
              const _prep = require('./ocrRescueStatusNotice').buildOcrRescuePrepStatus({
                count: ocrTexts.length,
                env: process.env
              });
              if (_prep) {
                ctx.emitStatus(_prep);
              }
            } catch {
              /* fail-soft:叶不可用则按历史静默 */
            }
          }
          if (ctx._isVerbose) {
            ctx.emitStatus(`检测到图片输入：无可用视觉模型，已用 OCR 提取 ${ocrTexts.length} 张图片文本兜底`);
          }
        } else {
          // OCR 也取不到文字(常见:非文字类图像如照片/场景,或缺对应语言字库)。
          // 原先这里静默保留无法识别的图、什么都不告诉模型 → 模型收到一条没有图也没有
          // 任何说明的纯文本消息,于是如实却荒谬地回「我没有收到可识别的图片」。改为如实
          // 注入提示(单一真源 visionOcrFallback.buildVisionUnreadableNote)让模型大方承认
          // 「收到图但读不出」并给方案,并清掉无法消费的图。此处 decideVisionRouting 已判定
          // 当前 provider 无任何视觉模型,故清图不会误伤下游视觉适配器。门控关 → note 为 null
          // → 走下方原 verbose 分支,行为字节回退。
          const _imgCount = Array.isArray(ctx.options.images) ? ctx.options.images.length : 0;
          let _unreadableNote = null;
          try {
            _unreadableNote = require('./visionOcrFallback').buildVisionUnreadableNote({
              count: _imgCount
            });
          } catch {
            /* 叶子不可用则保持原行为 */
          }
          if (_unreadableNote) {
            ctx.prompt = `${ctx.prompt || ''}\n\n${_unreadableNote}`;
            ctx.prompt = ctx._appendVisionKeyOffer(ctx.prompt, _glmVisionOn, _glmKeyReady);
            ctx.options = {
              ...ctx.options,
              images: undefined,
              _ocrFallbackApplied: true
            };
            ctx.hasImageInput = false;
            if (ctx._isVerbose) {
              ctx.emitStatus('检测到图片输入：无可用视觉模型且 OCR 未提取到文本，已如实告知模型并清除无法识别的图片');
            }
          } else {
            // 主底线(buildVisionUnreadableNote)因功能门关闭或叶子不可用而返回 null,
            // 图片仍无条件剥离——但用 buildStrippedImageFloorNote 作为独立门控的兜底底线,
            // 保住「剥图 ⟹ 必留痕」安全不变量。只有 KHY_VISION_STRIP_IMAGE_FLOOR 也关闭
            // 时才逐字节回退(图留着但不注入任何痕迹)。
            let _floorNote = null;
            try {
              _floorNote = require('./visionOcrFallback').buildStrippedImageFloorNote({
                count: _imgCount
              });
            } catch {
              /* 叶子不可用 → 逐字节回退 */
            }
            if (_floorNote) {
              ctx.prompt = `${ctx.prompt || ''}\n\n${_floorNote}`;
              ctx.prompt = ctx._appendVisionKeyOffer(ctx.prompt, _glmVisionOn, _glmKeyReady);
              ctx.options = {
                ...ctx.options,
                images: undefined,
                _ocrFallbackApplied: true
              };
              ctx.hasImageInput = false;
              if (ctx._isVerbose) {
                ctx.emitStatus('检测到图片输入：无可用视觉模型且 OCR 未提取到文本，已用最低底线告知模型并清除无法识别的图片');
              }
            } else if (ctx._isVerbose) {
              ctx.emitStatus('检测到图片输入：无可用视觉模型且 OCR 未提取到文本，保持当前通道');
            }
          }
        }
      } else if (ctx._isVerbose) {
        ctx.emitStatus('检测到图片输入：当前模型支持视觉，保持当前通道');
      }
    } catch (visionErr) {
      if (ctx._isVerbose) {
        ctx.emitStatus(`检测到图片输入：视觉路由判定失败（${visionErr.message}），保持当前通道并按适配器兜底`);
      }
    }
  }
}

module.exports = { applyVisionRouting };
