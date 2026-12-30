'use strict';

function createRefreshFooter(getContext) {
  let ctx;
  return () => {
    if (!ctx) ctx = getContext();
    
    try {
      const aiMod = require('../../ai');
      const gateway = require('../../../../../core/runtime/node/backend/src/services/gateway/aiGateway');
      // 启动横幅的「N 个适配器就绪」：横幅那一项原是字面量 9（全仓无调用方覆写），
      // 这里顺手把真实计数暖进缓存。放在 refreshFooter 里是因为它本来就在 require
      // aiGateway（命中 require 缓存，零额外 IO），且由 effect / 事件驱动而非渲染路径
      // （tui/AGENTS.md §0.2 禁止渲染路径 IO）。渲染侧只读
      // readyAdapterCount() 的内存缓存。门关 → warm 直接返回，横幅逐字节不变。
      try {
        void require('../utils/bannerAdapterCount').warmBannerAdapterCount();
      } catch {
        /* 叶子不可用 → 横幅回落字面量 9，不影响页脚 */
      }
      const active = gateway.getActiveAdapter ? gateway.getActiveAdapter() : null;
      // T-054 项①：Auto 意图 × getActiveAdapter 的解析结果抽成模块级唯一实现
      // （_resolveFooterFromActive），选择通知（resolveModelPicker 的 notice）经
      // _footerModelFromLive 走同一个函数——「通知说的模型」与「页脚显示的模型」
      // 从此是同一份代码，不许静默分叉。语义注释见该函数头。
      // 解析失败（gateway/ai 未就绪）→ 与旧行为一致：本次 refresh 整体不落 footer。
      const footerLive = ctx._resolveFooterFromActive(active);
      if (!footerLive) {
        return;
      }
      // Auto 是用户的**选择**，getActiveAdapter 返回的具体通道只是「现在能用的通道」：
      // 直接取 activeModel 会让页脚把 Auto 显示成上一次成功的模型，用户会以为偏好
      // 被改掉了（偏好仍是 auto）。
      const autoIntent = footerLive.autoIntent;
      const activeModel = footerLive.model;
      // 钉选通道被跳过（2026-09-17「页脚 agnes / 报错 windsurf」事故）：
      // getActiveAdapter() 在 Tier1 不可用时静默回落到可用通道，页脚因此显示
      // agnes-3.0-flash，而请求会被 GATEWAY_PREFERRED_STRICT 硬钉在 windsurf 上
      // 直接失败 —— 上下矛盾。pinnedSkipped 标记让这个隐性事实显性化：
      // strict 时它就是「下一次请求必然失败」的预告，必须让用户看见。
      const pinnedSkip =
        active && active.pinnedSkipped && active.pinnedSkipped.active
          ? active.pinnedSkipped
          : null;
      // Get real model status from backend: check if the model is actually usable
      let modelStatus = null;
      if (pinnedSkip && pinnedSkip.strict) {
        modelStatus = {
          status: 'error',
          reason: `钉选通道 ${pinnedSkip.adapter} 不可用（strict 禁止回退）`,
          cooldownMs: 0,
        };
      }
      try {
        const adapterEntry = active?.key ? gateway.getAdapter?.(active.key) : null;
        const adapterStatus = adapterEntry?.adapter?.getStatus?.() || active;
        if (adapterStatus && !modelStatus) {
          const hasError = adapterStatus.lastError && adapterStatus.lastError.trim();
          const isAvailable = adapterStatus.available !== false;
          const isCoolingDown = adapterStatus.cooldownUntilMs && adapterStatus.cooldownUntilMs > Date.now();
          if (hasError || !isAvailable || isCoolingDown) {
            modelStatus = {
              status: 'error',
              reason: hasError ? adapterStatus.lastError : (!isAvailable ? '通道不可用' : '冷却中'),
              cooldownMs: adapterStatus.cooldownUntilMs || 0,
            };
          } else {
            modelStatus = { status: 'ok' };
          }
        }
      } catch {
        /* model status check is best-effort */
      }
      ctx.setFooter((f) => {
        const next = {
          ...f,
          model: activeModel,
          // 上一回合的路由事实：级联把钉选模型换成池默认模型时，页脚据此显示
          // 「本轮实际打 X，非 Y」——否则页脚只投影偏好链，用户选的模型与实际
          // 打的模型可以不一致而无人告知（2026-11-25 实测挂了四小时）。
          // 取不到 / 无 mismatch → null（该段不渲，逐字节回退今日页脚）。
          routeMismatch: ctx._footerRouteMismatch(activeModel),
          // 这个模型**从哪来**：'env'（用户显式钉选）/ 'lastVerified'（上次会话记忆）/
          // 'adapterDefault'（适配器默认）。用户问「不再出现成功全靠猜」——
          // 光把模型名显示出来不够，得让人看出它不是自己选的那一个。
          // 取不到 → null（页脚不加标记，逐字节回退今日形态）。
          modelSource: active && active.modelSource ? String(active.modelSource) : null,
          // 实际优先、声明兜底（原实现反了：env 优先会让页脚把「声明」当「实际」显示）。
          // active.key 是网关真正解析出的通道；env 只在拿不到 active 时才作为退化信息。
          // Auto 例外：由 autoIntent 保持「auto」而不是解析出的具体通道 —— 成对显示，
          // 否则 model=Auto / adapter=claude 看起来像「选了 Auto 又被改到 claude」。
          adapter: autoIntent
            ? 'auto'
            : active?.key || process.env.GATEWAY_PREFERRED_ADAPTER || f.adapter || 'auto',
          // 意图 ≠ 实际时，把被跳过的钉选通道一并带上，页脚据此渲染「windsurf→api」这类
          // 双段标签，而不是二选一（二选一正是事故的成因）。
          pinnedSkip,
          effort: aiMod.getActiveEffort
            ? aiMod.getActiveEffort()
            : aiMod.getEffort
              ? aiMod.getEffort()
              : f.effort || 'medium',
          // Pass the active model so the REAL context window resolves; without the
          // hint getContextLimit() guesses and falls back to 128k.
          contextLimit: aiMod.getContextLimit
            ? aiMod.getContextLimit(activeModel)
            : f.contextLimit || ctx.UNKNOWN_MODEL_CONTEXT_WINDOW,
          contextPct: f.contextPct || 0,
          modelStatus,
        };
        // Equality guard: if every identity field is unchanged, return the SAME
        // ref so React skips the re-render (mirrors the contextPct guard at the
        // G-A effect). Without this, refreshFooter forced a render on every call.
        return ctx.footersEqual(f, next) ? f : next;
      });
    } catch {
      /* gateway/ai not ready yet — a later refresh will fill it in */
    }
  
  };
}

function createHandleFlag(getContext) {
  let ctx;
  return (flag) => {
    if (!ctx) ctx = getContext();
    
      const ai = () => require('../../ai');
      // 设置项变更通知防推:连续 1.5s 内的多条设置变更合并为一条摘要 notice，
      // 避免每条切换都留下独立行污染 transcript。
      const SETTING_NOTICE_DEBOUNCE_MS = 1500;
      const bufferedNotice = (content) => {
        ctx._settingNoticeBuffer.current.push(content);
        if (ctx._settingNoticeTimer.current) {
          clearTimeout(ctx._settingNoticeTimer.current);
        }
        ctx._settingNoticeTimer.current = setTimeout(() => {
          const buf = ctx._settingNoticeBuffer.current;
          ctx._settingNoticeBuffer.current = [];
          ctx._settingNoticeTimer.current = null;
          if (buf.length === 0) {
            return;
          }
          if (buf.length === 1) {
            ctx.query.setMessages((m) => [
              ...m,
              { role: 'notice', content: buf[0], timestamp: Date.now() },
            ]);
          } else {
            const merged = buf.map((s, i) => `${i + 1}. ${s}`).join('\n');
            ctx.query.setMessages((m) => [
              ...m,
              { role: 'notice', content: merged, timestamp: Date.now() },
            ]);
          }
        }, SETTING_NOTICE_DEBOUNCE_MS);
      };

      switch (flag) {
        case 'thinking': {
          const next = !ai().isThinkingEnabled();
          ai().setThinkingEnabled(next);
          bufferedNotice(
            next
              ? '扩展思考已开启 — 模型产出推理（DeepSeek 切 R1），实时显示后折叠'
              : '扩展思考已关闭 — 跳过推理请求（DeepSeek 用 V3），省时延与 token'
          );
          return true;
        }
        case 'effort-max':
        case 'effort-high':
        case 'effort-medium':
        case 'effort-low': {
          const level = flag.slice('effort-'.length);
          ai().setEffort(level);
          ctx.refreshFooter(); // reflect the new effort in the status bar immediately
          bufferedNotice(`精度模式已切换为 ${level}`);
          return true;
        }
        case 'vim': {
          ctx.setVimEnabled((v) => {
            const next = !v;
            if (!next) {
              ctx.setVimMode('INSERT');
            }
            bufferedNotice(
              next
                ? 'Vim 模式已开启（INSERT 起步 · Esc 进 NORMAL · i/a/o 回 INSERT）'
                : 'Vim 模式已关闭'
            );
            return next;
          });
          return true;
        }
        case 'plan': {
          // Enter plan mode: read-only profile + flag the mode. The plan
          // generation/approval flow is driven on the next submit (stage 3).
          ctx.setPermissionMode('plan');
          ctx.applyPermissionMode('plan');
          bufferedNotice('已进入计划模式（只读）：输入需求以生成执行计划，Shift+Tab 可切回');
          return true;
        }
        case 'local': {
          ctx.setLocalMode((v) => {
            const next = !v;
            bufferedNotice(
              next
                ? '本地模式已开启 — 所有请求将使用本地能力处理（跳过 AI 模型）'
                : '本地模式已关闭 — 恢复 AI 模型调用'
            );
            return next;
          });
          return true;
        }
        case 'fast': {
          ctx.setFastMode((on) => {
            const next = !on;
            if (next) {
              // Capture current settings, then apply the quick-response preset.
              ctx.fastSavedRef.current = {
                thinking: ai().isThinkingEnabled(),
                effort: ai().getEffort(),
              };
              ai().setThinkingEnabled(false);
              ai().setEffort('low');
              bufferedNotice('快速模式已开启 — 已关闭扩展思考并切换到低精度（更快响应）');
            } else {
              const saved = ctx.fastSavedRef.current || { thinking: false, effort: 'medium' };
              ai().setThinkingEnabled(saved.thinking);
              ai().setEffort(saved.effort);
              ctx.fastSavedRef.current = null;
              bufferedNotice('快速模式已关闭 — 已恢复之前的思考与精度设置');
            }
            ctx.refreshFooter();
            return next;
          });
          return true;
        }
        case 'voice': {
          try {
            const voiceService = require('../../../../../core/runtime/node/backend/src/services/voiceService');
            const settings = voiceService.getVoiceSettings();
            if (settings.enabled) {
              voiceService.setVoiceEnabled(false);
              voiceService.stopSpeaking();
              ctx.setVoiceMode(false);
              bufferedNotice('语音模式已关闭');
            } else {
              const caps = voiceService.getCapabilities();
              voiceService.setVoiceEnabled(true);
              ctx.setVoiceMode(true);
              bufferedNotice(
                `语音模式已开启 — TTS: ${caps.tts || 'none'} | STT: ${caps.stt || 'none'}`
              );
            }
            return true;
          } catch {
            return false;
          }
        }
        case 'autoRedPass': {
          ctx.setAutoRedPass((v) => {
            const next = !v;
            bufferedNotice(next ? '自动破甲已开启 — 模型拒绝时自动切换 RedPass' : '自动破甲已关闭');
            return next;
          });
          return true;
        }
        default:
          return false;
      }
    
  };
}

function createRunMemory(getContext) {
  let ctx;
  return async (text) => {
    if (!ctx) ctx = getContext();
    
      const raw = text.replace(/^#+\s*/, '').trim();
      if (!raw) {
        return;
      }

      // `#g <note>` / `#global <note>` targets the user-global instruction file.
      let scope = 'project';
      let note = raw;
      const gm = raw.match(/^(g|global)\s+(.*)$/i);
      if (gm) {
        scope = 'global';
        note = gm[2].trim();
      }
      if (!note) {
        return;
      }

      let instr;
      try {
        instr = require('../../../../../core/runtime/node/backend/src/services/instructionFileService');
      } catch {
        instr = null;
      }
      if (!instr || typeof instr.appendQuickMemory !== 'function') {
        ctx.query.setMessages((m) => [
          ...m,
          { role: 'error', content: '记忆设施不可用', timestamp: Date.now() },
        ]);
        return;
      }

      try {
        const res = instr.appendQuickMemory(note, { scope });
        if (res && res.success) {
          const where = scope === 'global' ? '全局' : '项目';
          const warn = res.warning ? `\n⚠ ${res.warning}` : '';
          ctx.query.setMessages((m) => [
            ...m,
            {
              role: 'notice',
              content: `已记入指令文件（${where}）：${res.file}${res.created ? ' (新建)' : ''}${warn}`,
              timestamp: Date.now(),
            },
          ]);
        } else {
          ctx.query.setMessages((m) => [
            ...m,
            {
              role: 'error',
              content: '写入记忆失败：' + ((res && res.error) || '未知错误'),
              timestamp: Date.now(),
            },
          ]);
        }
      } catch (err) {
        ctx.query.setMessages((m) => [
          ...m,
          { role: 'error', content: '写入记忆失败：' + err.message, timestamp: Date.now() },
        ]);
      }
    
  };
}

function createHandleSubmit(getContext) {
  let ctx;
  return (text) => {
    if (!ctx) ctx = getContext();
    
      // Plan-mode approval grammar consumes every submit while reviewing.
      if (ctx.planPhase === 'reviewing') {
        ctx.handlePlanCommand(text);
        return;
      }
      // Generation/execution are busy phases: ignore stray submits.
      if (ctx.planPhase === 'generating' || ctx.planPhase === 'executing') {
        return;
      }
      if (!text || !text.trim()) {
        // Allow an image-only turn: Enter with attachments but no text sends the
        // images with a default prompt.
        if (ctx.pendingImages.length > 0) {
          const imgs = ctx.pendingImageAttachments.toPayload(ctx.pendingImages);
          const attached = ctx.pendingImageAttachments.toDisplay(ctx.pendingImages);
          ctx.setPendingImages([]);
          ctx.query.submit('请描述这张图片', { permissionMode: ctx.permissionMode, images: imgs, _attachments: attached });
        }
        return;
      }
      const trimmed = text.trim();
      // `!`-prefixed input is the bash mode surface (Claude Code behaviour): run
      // the remainder as a shell command instead of routing or sending to the AI.
      if (trimmed.startsWith('!')) {
        ctx.runBash(trimmed);
        return;
      }
      // `#`-prefixed input is the memory mode surface: persist a memory note.
      if (trimmed.startsWith('#')) {
        ctx.runMemory(trimmed);
        return;
      }
      // Slash input is the command surface; everything else goes to the model.
      if (trimmed.startsWith('/')) {
        ctx.runRouted(text);
        return;
      }
      // Bare alias surface (classic-REPL parity): an explicit command shortcut as
      // the first token — e.g. `khyguanli`/`guanli`/`管理页` → gateway manage — is
      // dispatched through the router instead of being sent to the model. Only
      // ALIAS_MAP keys trigger this; plain prose still falls through to the AI
      // below, and runRouted forwards to the AI if route() ultimately declines.
      {
        const firstToken = trimmed.split(/\s+/)[0];
        let aliasHit = false;
        try {
          aliasHit = !!ctx._submitModules.aliases?.resolveAlias(firstToken);
        } catch {
          /* ignore */
        }
        if (aliasHit) {
          ctx.runRouted(trimmed);
          return;
        }
      }
      // Natural-language model switch (classic-REPL parity): a plain prose line like
      // 「切换模型到 deepseek」/「switch model to deepseek」 is intercepted BEFORE it
      // reaches the model — it opens the SAME /model picker filtered to that vendor
      // (each provider/official = a distinct choice), or applies directly when the
      // named model uniquely matches. Via the pure leaf nlModelSwitchResolver (zero
      // IO, deterministic, three-gate zero-false-positive). Never throws; gated
      // KHY_NL_MODEL_SWITCH (default on) → off / non-match / require-fail falls
      // through to the model byte-for-byte.
      try {
        const nl = ctx._submitModules.nlModelSwitchResolver;
        if (nl) {
          const hit = nl.resolve(trimmed, process.env);
          if (hit) {
            ctx.openModelPickerForVendor(hit.vendor, hit.model);
            return;
          }
        }
      } catch {
        /* best-effort; fall through to the model */
      }
      // Plan mode: a plain request generates an execution plan instead of a turn.
      if (ctx.permissionMode === 'plan') {
        // CC 对齐(KHY_PLAN_CC_RESEARCH):门开→计划提交走真·工具循环,先用只读工具调研、实时渲染
        // 工具调用(不弹「◴ 正在生成执行计划」大方框),模型调 ExitPlanMode(plan) 后经 onExitPlanMode
        // 进 reviewing。门关/异常→逐字节回退旧单次 startPlan(enterPlanMode)。submit 自身会入用户
        // 消息(bridge:1167),故此处不手动 setMessages。只读闸由 bridge 的 setTurnReadOnly 每轮把控。
        let _ccPlan = false;
        try {
          _ccPlan = ctx._submitModules.planModeDirective?.isPlanResearchEnabled(process.env);
        } catch {
          _ccPlan = false;
        }
        if (_ccPlan) {
          ctx.query.submit(trimmed, { permissionMode: 'plan', forceLocal: ctx.localMode });
          return;
        }
        ctx.startPlan(trimmed);
        return;
      }
      let submitText = text;
      // /btw drain (classic-REPL parity, repl.js merge-into-next-turn): queued
      // non-interrupting hints (enqueued via router `/btw` → handlers/btw.js into the
      // shared process-level store conversation/btwNoteQueue) are merged into THIS
      // real turn's input via the SAME single source the REPL uses
      // (conversation/btwNote.mergeHints). Without this the TUI never drains the queue
      // and `/btw` notes would be silently lost. Never throws; gated KHY_BTW (default
      // on) → off leaves the queue untouched (router handler also no-ops when off).
      try {
        const btw = ctx._submitModules.btwNote;
        const btwQueue = ctx._submitModules.btwNoteQueue;
        if (btw && btwQueue && btw.isEnabled(process.env) && btwQueue.count() > 0) {
          submitText = btw.mergeHints(submitText, btwQueue.drainAll());
        }
      } catch {
        /* best-effort; fall through to plain text */
      }
      // @path file/dir mention → content injection (classic-REPL parity, repl.js:4940-5001):
      // `@file` expands to a `[File: …]` content block, `@dir` to a `[Directory: …]` tree,
      // and sensitive files (.env/id_rsa/*.key) are blocked — via the SAME single source the
      // classic REPL now delegates to (cli/atMentionInject). Without this the TUI's `@` only
      // autocompletes a path and the model sees the literal `@path`. Never throws; surfaces
      // blocked/read notices into the transcript. Gated KHY_AT_MENTION_INJECT (default on).
      try {
        const { resolveAtMentions } = ctx._submitModules.atMentionInject || {};
        if (resolveAtMentions) {
          const at = resolveAtMentions(submitText);
          if (at.blocked && at.blocked.length > 0) {
            const notices = at.blocked.map((b) => ({
              role: 'notice',
              content: `安全：已拦截通过 @ 引用敏感文件 ${String(b).toLowerCase()}`,
              timestamp: Date.now(),
            }));
            ctx.query.setMessages((m) => [...m, ...notices]);
          }
          submitText = at.text;
        }
      } catch {
        /* best-effort; fall through to plain text */
      }
      // Inline image path → attachment (classic-REPL parity, repl.js:5003-5022):
      // a typed/pasted local image path (file:///…png, C:\…\shot.png, /path/img.jpg)
      // is extracted into an image attachment via the SAME single source the REPL
      // and the web channel use, so the model gets the pixels instead of the path as
      // plain text. Reuses cli/repl/imageIntent + imageService; never throws (failure
      // → original text, no image). Gated KHY_TUI_INLINE_IMAGE_PATH (default on).
      let inlineImages = [];
      let inlineDisplay = [];
      try {
        const r = ctx._submitModules.inlineImageSubmit?.resolveInlineImageSubmit(submitText);
        if (r) {
          submitText = r.text;
          inlineImages = r.images || [];
          inlineDisplay = r.display || [];
        }
      } catch {
        /* best-effort; fall through to plain text */
      }
      // Normal AI turn — attach staged clipboard images + any inline-path image and
      // clear the buffer. The clipboard (pendingImages) and inline-path images merge
      // so a path typed alongside a pasted screenshot keeps both.
      const stagedImages = ctx.pendingImageAttachments.toPayload(ctx.pendingImages);
      const mergedImages = stagedImages.concat(inlineImages);
      if (mergedImages.length > 0) {
        // 显示面描述与载荷同源但分开构造：`_attachments` 只喂 chip 行/回显，
        // 不参与网关载荷（与 `_echoed` 同一条 UI-only 约定）。
        const attached = ctx.pendingImageAttachments.toDisplay(ctx.pendingImages).concat(inlineDisplay);
        if (stagedImages.length > 0) {
          ctx.setPendingImages([]);
        }
        ctx.query.submit(submitText, {
          permissionMode: ctx.permissionMode,
          images: mergedImages,
          forceLocal: ctx.localMode,
          _attachments: attached,
        });
        return;
      }
      // Bare image-recognition intent with NO attached image (e.g. 裸「图片识别」): give it a
      // deterministic handling instead of falling into the agentic loop and globbing the disk.
      // clipboard-image → auto-use the clipboard image (Q1); no-image-reply → local notice, no
      // model call (Q2). Gated KHY_IMAGE_INTENT_GUARD (default on); off → byte fallback. Never throws.
      try {
        const { resolveImageRecognitionAssist } = ctx._submitModules.imageRecognitionIntent || {};
        if (resolveImageRecognitionAssist) {
          const assist = resolveImageRecognitionAssist(submitText, { hasImages: false });
          if (assist && assist.handled) {
            if (assist.action === 'clipboard-image') {
              ctx.query.submit(assist.text, {
                permissionMode: ctx.permissionMode,
                images: assist.images,
                forceLocal: ctx.localMode,
                _attachments: ctx.pendingImageAttachments.toDisplay(assist.images),
              });
              return;
            }
            if (assist.action === 'no-image-reply') {
              ctx.query.setMessages((m) => [
                ...m,
                { role: 'notice', content: assist.reply, timestamp: Date.now() },
              ]);
              return;
            }
          }
        }
      } catch {
        /* best-effort; fall through to plain submit */
      }
      ctx.query.submit(submitText, { permissionMode: ctx.permissionMode, forceLocal: ctx.localMode });
    
  };
}

module.exports = {
    createHandleSubmit,
    createHandleFlag,
    createRunMemory,
    createRefreshFooter,
};
