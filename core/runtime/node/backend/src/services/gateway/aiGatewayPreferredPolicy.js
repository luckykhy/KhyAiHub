'use strict';

function applyPreferredPolicy(ctx) {
    if (ctx.preferredAdapter === 'auto') {
      const autoResult = ctx.self.autoSelectModel(ctx.options.taskType || 'conversation', ctx.options);
      if (autoResult.adapter !== 'relay') {
        ctx.options = { ...ctx.options, model: autoResult.model || ctx.options.model };
        ctx.protocolHintLockedAdapter = autoResult.adapter || '';
        // Reorder to try auto-selected first
        ctx.orderedAdapters = [
          ...ctx.orderedAdapters.filter((a) => a.key === autoResult.adapter),
          ...ctx.orderedAdapters.filter((a) => a.key !== autoResult.adapter),
        ];
      }
      // [DESIGN-ARCH-162] S1 观察者档:不改实际路由,并行算「全局模型粒度 rank 会选谁」,
      // 分歧样本落 works/data/khy/ruleguard/auto-route.jsonl,升 S3 的判据(≥200 样本、误报率)
      // 由人按 PROCESS-008 裁决。门控关 / 任何异常 → 无观测,路由与今日逐字节一致。
      try {
        const autoModelRouting = require('./autoModelRouting');
        if (autoModelRouting.isEnabled()) {
          // turnId 是本轮三类样本(select/failure/outcome)的 join 锚 [DESIGN-ARCH-185] §3.5。
          // 必须在 rank 之前开轮:失败可能发生在 rank 之前的路径上,晚开就漏掉那一类。
          const turnId = autoModelRouting.beginTurn({ sessionId: ctx.options.sessionId });
          ctx.options = { ...ctx.options, __khyTurnId: turnId };

          // 四档模式轴 + 四道 pass。S1 阶段**只记录不改道** —— 解出来的 tier 只进样本。
          //
          // §5.6 两种失败必须分开处理，它们的落点相反：
          //   运维显式关闸 → 模式轴缺席（回今日行为），**不算软失败**；
          //   路由器自己坏了 → 落 fallbackMode（中间档）并点名，**绝不静默、绝不落最便宜档**。
          // 改之前这里是单个 catch 把两者一起吞掉，表现为「模式轴没生效」——
          // 那会让 route-replay 的 softFail 计数恒为 0（假绿），也会让 A4 判据不可执行。
          let mode = null;
          let demand = null;
          let softFail = null;
          try {
            const routingMode = require('./routingMode');
            const envForMode = ctx.options.env || process.env;
            if (routingMode.isEnabled(envForMode)) {
              const want = routingMode.currentModeName(envForMode);
              // 请求级 routeMode：先 options.routeMode（主案形态），未命中经 requestId 查 side-channel
              // （备选设计 B）。归一在此，对卡校验交 resolveMode——未知值走 unrecognized 点名，绝不静默剥值。
              const _wantReq =
                ctx.routeModeOf(ctx.options.routeMode) || ctx.routeModeChannel.peek(ctx.options.requestId);
              // 并回 options：观测行门控 explicitlyExpressed 只认它——不回写则侧载选档用户（web 档位下拉）在默认 env 下唯一的可见出口被自己的门控关死。
              if (_wantReq) { ctx.options = { ...ctx.options, routeMode: _wantReq }; }
              mode = routingMode.resolveMode(_wantReq || want, { env: envForMode });
              if (!mode) {
                // 档位卡坏 / 档名不认识且默认档也解析不出来
                const fb = routingMode.fallbackModeName(envForMode);
                softFail = `档位卡解析失败(请求档=${_wantReq || want})，落 ${fb || '无可用兜底档'}`;
                mode = fb ? routingMode.resolveMode(fb, { env: envForMode }) : null;
              } else {
                const routeDemand = require('./routeDemand');
                // §15-2 / §16.4n R2：执行状态输入此前**没有任何生产方**，四道 pass 因此
                // 事实上是 query-only。这里从真实 `options.messages` + 窗口取；
                // 调用方已显式给值时仍以调用方为准（内层循环比外层更知道自己）。
                const _sig = require('./routeContextSignals').derive(ctx.options.messages, {
                  contextWindow: ctx.options.contextWindow,
                  userPrompt: ctx.prompt,
                });
                const _hasNum = (v) => v !== undefined && v !== null && Number.isFinite(Number(v));
                const _routeHasImage = (o, localImages) => {
                  if (localImages || o.hasImage === true || o.hasImageInput === true) return true;
                  if (typeof o.hasImage === 'boolean') return o.hasImage;
                  return typeof o.hasImageInput === 'boolean' ? o.hasImageInput : undefined;
                };
                demand = routeDemand.decide(ctx.prompt, {
                  card: mode._card,
                  mode,
                  taskType: ctx.options.taskType,
                  taskScale: ctx.options.taskScale,
                  turnIndex: _hasNum(ctx.options.turnIndex)
                    ? ctx.options.turnIndex
                    : (Array.isArray(ctx.options.messages) ? ctx.options.messages.length : undefined),
                  ctxRatio: _hasNum(ctx.options.ctxRatio) ? ctx.options.ctxRatio : _sig.ctxRatio,
                  estCtxTokens: _hasNum(ctx.options.estCtxTokens) ? ctx.options.estCtxTokens : _sig.estCtxTokens,
                  toolFails: _hasNum(ctx.options.toolFails) ? ctx.options.toolFails : _sig.toolFails,
                  irreversible: ctx.options.irreversible,
                  // 带图判定是**三态**的，不是布尔：
                  //   真 —— 本次 options.images 非空（本地入口归一化后那个 hasImageInput）
                  //         或调用方显式说有图；
                  //   假 —— 只有调用方明确表过态（给了布尔 false）才敢写；
                  //   未知 —— 其余情况留 undefined。
                  // 上一版把「images 为空」直接写成 false，等于替调用方编了一句「本轮无图」：
                  // 图可能藏在 messages 的内容块里，网关这一层看不见，而 false 会让
                  // routeDemand 不再要求 vision ⇒ §8-⑦ 的能力门槛被一个假事实整条关掉。
                  hasImage: _routeHasImage(ctx.options, ctx.hasImageInput),
                });
                if (!demand) {
                  const fb = routingMode.fallbackModeName(envForMode);
                  softFail = `四道 pass 返回空(档=${mode.used})，落 ${fb || '无可用兜底档'}`;
                  if (fb) mode = routingMode.resolveMode(fb, { env: envForMode });
                }
              }
            }
          } catch (e) {
            try {
              const routingMode = require('./routingMode');
              const envForMode = ctx.options.env || process.env;
              const fb = routingMode.fallbackModeName(envForMode);
              softFail = `模式轴抛错(${(e && e.message) || 'unknown'})，落 ${fb || '无可用兜底档'}`;
              mode = fb ? routingMode.resolveMode(fb, { env: envForMode }) : null;
            } catch {
              /* 连兜底档都拿不到：模式轴整体缺席，仍不影响既有路由 */
              mode = null;
              softFail = softFail || '模式轴不可用';
            }
          }
          ctx.modeAxisStatus.emitSoftFail(ctx.emitStatus, softFail);
          // 档名拼错/不认识：路由**照旧按默认档走**，但必须点名。
          // §5.6 要的「绝不静默」不等于「不认识就落中间档」—— 那会把一次拼写错误
          // 变成一次静默降档（与本文件上方档位卡注释里同一条判断相反）。
          // 这条状态行本来就是 resolveMode 文档里承诺过的，此前没人读那个字段。
          ctx.modeAxisStatus.emitUnrecognized(ctx.emitStatus, mode);
          // ── auto 现场定档：demand 已解出且当前档是 auto 时按 demand.tier 挑具体档
          // （T3/T2→经济、T1→性能、T0→极致）；总闸 KHY_ROUTE_DEMAND 在 pickTier 内判定。
          if (demand && mode && mode.used === 'auto') {
            const _envHere = ctx.options.env || process.env;
            const _tier = ctx.autoTierRouter.pickTier({ autoModeCard: mode._card, demand, options: ctx.options, env: _envHere });
            const _tierMode = _tier && _tier.tierKey
              ? require('./routingMode').resolveMode(_tier.tierKey, { env: _envHere })
              : null;
            if (_tierMode) {
              mode = _tierMode;
              // 定档理由前置进 demand.reasons：observeSelection 样本投影按它落盘且只取前
              // 4 条（投影白名单不在本批文件清单内），地板抬升来源键随样本可归因，pass-A 原因排后不丢。
              demand = { ...demand, reasons: [...(_tier.reasons || []), ...(demand.reasons || [])] };
            }
          }
          ctx.options = { ...ctx.options, __khyRoutingMode: mode ? mode.used : null };

          const vRanked = autoModelRouting.rank(this, ctx.options.taskType || 'conversation', {
            taskScale: ctx.options.taskScale,
            mode,
            budgetRatio: ctx.options.budgetRatio,
            // §8-⑦：pass A 算出的能力要求必须喂回筛选，否则它只是样本里一个没人读的字段。
            capabilityRequired: demand ? demand.capabilityRequired : null,
            // §5.5 升档入参：只有拿到 mode 才给，否则 rank 走与今日同一条路径
            escalate: mode
              ? {
                  margin: undefined, // margin 要等 rank 出来才有；§16.4l 记录：rank 会补自己算的那个
                  demand: demand ? demand.demand : undefined,
                  verifyFailed: !!ctx.options.verifyFailed,
                  irreversible: !!ctx.options.irreversible,
                }
              : null,
          });
          // §8-⑦ 的「点名」半边：能力被挡时必须说出来。「不许改道」那一半不在这里——
          // 它由 rank 被挡时清空候选（winner=null）保证，见 autoModelRouting 的那道锁。
          // 尾句只写「保持原通道」：紧接着网关自己会发「识图方法: 本地 OCR …」，
          // 这里再写「不降级硬答」就成了同一件事说两遍，而且和后面那行的口径互相打脸。
          if (vRanked && vRanked.capability && vRanked.capability.blocked) {
            try {
              const cb = vRanked.capability;
              ctx.emitStatus(
                `路由未按能力改道: 本请求需要「${cb.blocked}」能力，` +
                `候选中 ${cb.dropped} 个已知不具备${cb.unknown > 0 ? `、${cb.unknown} 个能力未知` : ''} ⇒ 保持原通道`
              );
            } catch {
              /* 状态行失败不影响路由 */
            }
          }
          if (vRanked) {
            autoModelRouting.observeSelection({
              turnId,
              mode: mode ? mode.used : null,
              // §5.4 的标定输入：档卡把 `strongShare` 定成**目标占比**（约多少轮次落在 T0/T1），
              // 而 §16.4n 实测它此前零消费方。现在让目标跟着观测一起落盘，
              // `route-replay` 就能印「实测占比 / 目标占比」的差 —— 那是 λ 反解的输入，
              // 也是「目标定得不合理就回去改目标而不是硬调 λ」这句话唯一可核对的形式。
              strongTarget: mode && Number.isFinite(mode.strongShare) ? mode.strongShare : null,
              demand,
              margin: vRanked.margin,
              cost: vRanked.cost,
              escalatedFrom: vRanked.escalatedFrom,
              escalateReason: vRanked.escalateReason,
              abstained: vRanked.abstained,
              capability: vRanked.capability,
              // §5.2 的 β 载体读数（见 §16.4z）：档位声明了思考档，而唯一消费者
              // （循环里的 auto-reasoning 段）只在 `reasoning_effort === 'auto'` 的请求上运行。
              // 全仓没有任何生产方把 effort 设成 'auto'（实测：EFFORT_PRESETS 只有 max/high/medium/low，
              // CLI/TUI 不透传 effort），所以这一栏在真实流量上恒为 carried=false ——
              // 「极致档多花思考」这句话目前只在 API 透传路径上成立。只记录，不改发出去的参数：
              // 把 effort 由档默认改写是 §14-D12（有账单后果，归人）。
              beta: mode
                ? {
                  declared: String(mode.thinking || 'auto'),
                  carried: String(
                    ctx.options.reasoningEffort || ctx.options.reasoning_effort || ''
                  ).trim().toLowerCase() === 'auto',
                }
                : null,
              softFail,
              legacy: {
                adapter: autoResult.adapter,
                model: ctx.options.model || autoResult.model || null,
              },
              taskType: ctx.options.taskType || 'conversation',
              ranked: vRanked.ranked,
              skipped: vRanked.skipped,
            });
          }
          // 判据 A1 要求的是「状态行含 档名 + 选中 tier + 原因」，而下面那条完整状态行
          // 长在 **S3 改道分支里面** —— 阶段没到 S3 时用户什么都看不到，A1 就不成立。
          // 观测档的意义恰恰是让人在「不改道」阶段看见它本来会选谁，所以这里补一条
          // 同格式、明确标「未改道」的行。只在**显式配过档**时发：没配的人不该为
          // 一个他没启用的功能每轮多一行噪声。
          if (
            vRanked &&
            mode &&
            vRanked.winner &&
            // 这里**不能**写 routingMode.isApplyEnabled：本作用域里没有那个常量
            //（两处 `const routingMode` 都在更内的 try 里）。写成那样会抛 ReferenceError，
            // 被最外层 catch 吞掉，连带把下面的 S3 改道分支一起跳过 ——
            // 表现为「改道功能静默失效」，而不报任何错。与下方同一条 require 保持一致。
            !require('./routingMode').isApplyEnabled(ctx.options.env || process.env) &&
            // 只在显式表态时发（GATEWAY_ROUTING_MODE / KHY_ROUTE_DEMAND / routeMode 三者之一），
            // 判定在 modeAxisStatus——没表态的人不该为一个他没启用的功能每轮多一行噪声。
            ctx.modeAxisStatus.explicitlyExpressed(ctx.options.env || process.env, ctx.options)
          ) {
            ctx.modeAxisStatus.emitObserve(ctx.emitStatus, mode, vRanked);
          }
          // S3 才改道：KHY_ROUTE_APPLY 开 且 阶段到 S3（两层都不放行就不生效）。
          // 到这里仍不改 options.model 是**设计要求的默认状态**，不是没写完。
          if (
            vRanked &&
            vRanked.winner &&
            // §8-⑦ 的「不识图不许改道」只有一道锁，在 rank 里：被挡时 outRanked 清空 ⇒
            // winner 为 null ⇒ 上面这个 `vRanked.winner` 就把它挡住了。
            // 这里曾另加过一条 `!capability.blocked` 判据，M17-d/M17-f 证明它在契约成立时
            // 永不可达（去掉后测试毫无反应），留着只会烂掉，故删。
            require('./routingMode').isApplyEnabled(ctx.options.env || process.env)
          ) {
            const w = vRanked.winner;
            ctx.options = { ...ctx.options, model: w.model || ctx.options.model };
            ctx.orderedAdapters = [
              ...ctx.orderedAdapters.filter((a) => a.key === w.adapter),
              ...ctx.orderedAdapters.filter((a) => a.key !== w.adapter),
            ];
            ctx.protocolHintLockedAdapter = w.adapter || ctx.protocolHintLockedAdapter;
            try {
              // 走本文件既有的 emitStatus 通道（尊重 abort 与 onChunk），不是裸 stdout。
              // RUNTIME-002：动作 + 目标 + 进度 + 原因，且必须说明成本项有没有参与。
              const why = demand && Array.isArray(demand.reasons) && demand.reasons.length
                ? demand.reasons.join(' · ')
                : `贴合度排序 margin=${vRanked.margin === null ? 'n/a' : vRanked.margin}`;
              const costNote =
                vRanked.cost && vRanked.cost.participated
                  ? `成本项 λ=${vRanked.cost.lambda}`
                  : '成本项未参与(价格不可知或 λ 未标定)';
              ctx.emitStatus(
                `路由: ${mode ? `${mode.label}档 ` : ''}${w.adapter}/${w.model} (${w.tier})｜${why}｜${costNote}`
              );
            } catch {
              /* 状态行失败不影响路由 */
            }
          }
        }
      } catch {
        /* 观测失败绝不影响路由 */
      }
    } else if (ctx.preferredAdapter) {
      // ── T-044:env/调用方钉选有效性校验(Tier1 准入闸,KHY_ENV_PIN_VALIDATION 默认开)──
      // env 继承钉选是机器写的默认值,本就可被租约自动解钉:无效 → 本请求解钉降级到
      // Tier2 last_verified(其自带「adapter 仍在用」校验)+ 每进程每死钉选一次明确通知;
      // 调用方显式钉选受「重试绝不擅自级联到用户未选渠道」契约保护:无效 → 首轮快速失败
      // +精确诊断(通道/模型/请 /model 重选),不再跑完 12 次级联才甩免费池额度错误。
      // 门控关 / 校验器异常 → _pinVerdict=null → 下方既有钉选分支逐字节回退。
      let _pinVerdict = null;
      if (!ctx._glmVisionPinned) {
        // 未注册的钉选值不进校验分流:保持上方 2136 起的既有裁决 —— unknown 值必须
        // 可见,strict 下走「not registered」快速失败墙,不静默吞掉拼写错误。T-044 的
        // 校验降级针对的是**已注册但死**的通道(未启用 / registry available=false /
        // detect false;codex 未安装正是此形态)。
        const _pinEntry = ctx.self._adapters.find((a) => a && a.key === ctx.preferredAdapter);
        if (_pinEntry) {
          try {
            const _envPinValidator = require('./envPinValidator');
            if (_envPinValidator.isEnabled(process.env)) {
              _pinVerdict = _envPinValidator.validateEnvPin({
                adapter: ctx.preferredAdapter,
                model: ctx.preferredModel,
                pinSource: ctx._pinSourceNow,
                // 判准与级联准入一致:未启用/registry available=false 即死;
                // 失败冷却不算死(瞬态,那是租约的领域),与 pinnedRequestTriesFirst 同口径。
                isAdapterAvailable: () => {
                  if (!_pinEntry.enabled) {
                    return false;
                  }
                  if (_pinEntry.available === false) {
                    return false;
                  }
                  return true;
                },
                resolveModel:
                  ctx.self._envPinModelResolver ||
                  (ctx.self._envPinModelResolver = _envPinValidator.buildDefaultModelResolver()),
              });
            }
          } catch {
            _pinVerdict = null; // 校验器异常 → 既有钉选分支照旧
          }
        }
      }
      let _envPinDegraded = false;
      if (_pinVerdict && !_pinVerdict.valid) {
        const _isEnvInheritedPin = ctx._pinSourceNow === 'env' && !ctx.userPinnedAdapter;
        if (!_isEnvInheritedPin) {
          // 调用方显式钉选无效:首轮快速失败(结构化 env_pin_invalid),不级联不替换。
          const _pinFailParts = [];
          if (!_pinVerdict.adapterOk) {
            _pinFailParts.push(`钉选通道 ${ctx.preferredAdapter} 未注册/未启用或当前不可用`);
          }
          if (ctx.preferredModel && !_pinVerdict.modelOk) {
            _pinFailParts.push(`钉选模型 ${ctx.preferredModel} 未在路由表/通道清单注册`);
          }
          const _pinFailMsg =
            _pinFailParts.join('，且') || `钉选通道 ${ctx.preferredAdapter} 不可用`;
          const _content = [
            `钉选无效: ${_pinFailMsg}。`,
            '',
            '本次未执行级联（显式钉选不擅自换道）。请运行 /model 重选可用模型，或 khy gateway status 查看通道状态。',
          ].join('\n');
          return { handled: true, result: ctx.finishResult(
            {
              success: false,
              content: _content,
              provider: 'none',
              adapter: 'none',
              preferredAdapter: ctx.preferredAdapter,
              actualAdapter: null,
              attempts: [],
              fallbackReason: _pinFailMsg,
              errorType: 'env_pin_invalid',
              pinInvalid: {
                adapter: ctx.preferredAdapter,
                model: ctx.preferredModel || '',
                pinSource: ctx._pinSourceNow,
                adapterOk: _pinVerdict.adapterOk,
                modelOk: _pinVerdict.modelOk,
                reason: _pinVerdict.reason,
              },
            },
            { error: _pinFailMsg }
          ) };
        }
        // env 继承钉选无效 → 本请求解钉降级(不再是 Tier1)。
        _envPinDegraded = true;
        ctx.strictPreferredOnly = false;
        // ① 通道已死 → 从候选中移除死通道,请求不再撞它(移除后级联循环看不到它,
        //    _maybeRelaxEnvPinnedUnavailable 不会双计;租约计数挪到 _noteEnvPinInvalid)。
        if (!_pinVerdict.adapterOk) {
          ctx.orderedAdapters = ctx.orderedAdapters.filter((a) => a && a.key !== ctx.preferredAdapter);
        }
        // ② Tier2 last_verified:有 → 提头直走,无显式模型时挂它的模型(即"直接走
        //    step-5-preview"的请求侧落地);无 → 默认级联(Tier3)。
        let _lvTarget = '';
        try {
          const _lv = ctx.self._getLastVerifiedActiveAdapter();
          if (_lv && _lv.key && _lv.key !== ctx.preferredAdapter) {
            const _lvEntry = ctx.orderedAdapters.find((a) => a && a.key === _lv.key);
            if (_lvEntry) {
              ctx.orderedAdapters = [
                _lvEntry,
                ...ctx.orderedAdapters.filter((a) => a && a.key !== _lv.key),
              ];
              if (!ctx.options.model && _lv.activeModel) {
                ctx.options = { ...ctx.options, model: _lv.activeModel };
              }
              _lvTarget = String(_lv.activeModel || _lv.key);
            }
          }
        } catch {
          /* Tier2 读不到 → 默认级联 */
        }
        // ③ 每进程每死钉选一次通知 + 租约计数(仅通道维度计,模型维度不动租约)。
        ctx.self._noteEnvPinInvalid({
          emitStatus: ctx.emitStatus,
          adapter: ctx.preferredAdapter,
          model: ctx.preferredModel,
          verdict: _pinVerdict,
          fallbackTarget: _lvTarget,
        });
        // ④ 本请求彻底解钉:清空 preferredAdapter,级联循环按**非钉选**语义走 ——
        //    cascadeModelScope 不再把 Tier2 模型名当「首选通道专属模型」丢弃(否则
        //    step-5-preview 挂不到 api 上,降级白降);循环内租约也不会双计(验证时已计)。
        //    aiChatCore 若把 env 钉选模型快照进了 options.model(同值),一并丢弃,
        //    让 Tier2 模型接管,否则死模型名会被递给新通道。
        if (ctx.options.model && String(ctx.options.model) === String(ctx.preferredModel)) {
          ctx.options = { ...ctx.options, model: '' };
        }
        ctx.preferredAdapter = '';
        // env 死钉选分支到此为止:不做 pin 重排、不挂 env 模型、不发 pinnedBypass 提示。
      }
      if (!_envPinDegraded) {
        const preferredModelForAdapter = ctx.resolvePreferredModelForAdapter(
          ctx.preferredAdapter,
          ctx.preferredModel
        );
        if (!ctx.options.model && preferredModelForAdapter) {
          ctx.options = { ...ctx.options, model: preferredModelForAdapter };
        }
        ctx.protocolHintLockedAdapter = ctx.preferredAdapter;
        ctx.orderedAdapters = [
          ...ctx.orderedAdapters.filter((a) => a.key === ctx.preferredAdapter),
          ...ctx.orderedAdapters.filter((a) => a.key !== ctx.preferredAdapter),
        ];
        // R1：钉了渠道 ⇒ 上面整个 auto 分支（模式轴、四道 pass、样本、路由状态行）都不执行。
        // 这在此前是**零说明**的：用户只能从 /model 画面的置灰猜。只发状态，不改路由、不产生样本，
        // 也就不污染 §5.6 的软失败计数（实测钉选时 observeSelection 根本没被调用）。
        try {
          const _rm = require('./routingMode');
          const _envForPin = ctx.options.env || process.env;
          if (_rm.isEnabled(_envForPin) && _rm.pinnedBypass(_envForPin)) {
            ctx.emitStatus(
              `模式轴未参与：已钉选渠道/模型（${ctx.preferredModel || ctx.preferredAdapter}）` +
              '｜改档无效，需在 /model 选 Auto 才按档路由'
            );
          }
        } catch {
          /* 状态行失败不影响路由 */
        }
      }
    } else {
      // Habit-based preference: if no env override, use learned preference
      let habitPreferred = null;
      try {
        const { getPreferredModel } = require('../usageHabitService');
        habitPreferred = getPreferredModel('conversation');
      } catch {
        /* best effort */
      }

      if (habitPreferred && habitPreferred.adapter) {
        const habitEntry = ctx.self._adapters.find(
          (a) => a.key === habitPreferred.adapter && a.enabled
        );
        const habitAssessment = ctx.self._assessDefaultRouteCandidate(habitEntry, ctx.defaultRouteOptions);
        if (habitAssessment && habitAssessment.healthyDefault) {
          ctx.orderedAdapters = [
            ...ctx.orderedAdapters.filter((a) => a.key === habitPreferred.adapter),
            ...ctx.orderedAdapters.filter((a) => a.key !== habitPreferred.adapter),
          ];
          if (habitPreferred.model && !ctx.options.model) {
            ctx.options = { ...ctx.options, model: habitPreferred.model };
          }
        }
      }
    }
    return { handled: false };
}

/**
 * 计算本轮是否「只留在钉选通道内」。
 *
 * 2026-12-15 修复：旧代码 `options.strictPreferred === false ? false : strictPreferredByEnv`
 * 只在调用方**显式关闭**时生效；调用方显式要求 strictPreferred:true 时，仍会被 env 的
 * GATEWAY_PREFERRED_STRICT=false 盖掉，于是 proxyServer / 子代理钉的模型一旦失败就会
 * 级联到别的供应商（实测：钉 vectide 失败后继续打 claude/kiro/trae，最后报一条与本请求
 * 无关的错误）。契约：用户显式钉选绝不擅自换道；只有未表态时才由 env 决定。
 *
 * @param {object} options 请求选项
 * @param {boolean} strictPreferredByEnv env 默认值
 * @returns {boolean}
 */
function resolveStrictPreferredOnly(options = {}, strictPreferredByEnv = false) {
  if (options && options.strictPreferred === true) {
    return true;
  }
  if (options && options.strictPreferred === false) {
    return false;
  }
  return !!strictPreferredByEnv;
}

module.exports = { applyPreferredPolicy, resolveStrictPreferredOnly };
