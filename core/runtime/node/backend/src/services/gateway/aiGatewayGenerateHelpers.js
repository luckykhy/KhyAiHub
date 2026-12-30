'use strict';

const { isFlagEnabled: _isFlagEnabled } = require('../flagRegistry');

// ── Race abort 臂门控(root cause C 修复)──────────────────────────────────────
// 门 KHY_GATEWAY_ABORT_RACE_ARM 默认 on。开 → 给两处 `Promise.race([adapter, idleTimeout])`
// 补第三条「attemptAbort.signal abort 时立即 reject」的臂,让 UI 的 Esc/Ctrl-C 能真正打断卡在
// 不响应 abort 的适配器上的请求。关 → 上游不挂臂,逐字节回退今日两臂行为。父门 KHY_GATEWAY_HARD_TIMEOUT
// 关时本子门也关(取消基础设施成对关闭,语义对齐)。绝不抛。
function _isAbortRaceArmEnabled() {
  try {
    const flagRegistry = require('../flagRegistry');
    if (!flagRegistry.isFlagEnabled('KHY_GATEWAY_HARD_TIMEOUT', process.env)) {
      return false;
    }
    return flagRegistry.isFlagEnabled('KHY_GATEWAY_ABORT_RACE_ARM', process.env);
  } catch {
    const raw = process.env && process.env.KHY_GATEWAY_ABORT_RACE_ARM;
    if (raw === undefined || raw === null) {
      return true;
    }
    const v = String(raw).trim().toLowerCase();
    return !(v === 'off' || v === 'false' || v === '0' || v === 'no');
  }
}

// 按门控构造 race 臂集合:门开 → [adapterPromise, timeoutPromise, abortArm.promise] + cleanup;
// 门关 → [adapterPromise, timeoutPromise] + no-op cleanup(逐字节等价今日行为)。绝不抛。
//
// 第四个可选参数 firstBytePromise（2026-11-26 首包看门狗）：传了才挂，且挂在
// abortArm **之后**——首包超时与 idle 超时是两个正交机制（前者不被活动重置、后者被
// 重置），谁先到谁 reject，不改彼此的优先级。传 null / 不传 → 不挂这条臂，
// 今日三臂/两臂行为逐字节不变。
function _buildAdapterRaceArms(adapterPromise, timeoutPromise, attemptSignal, firstBytePromise) {
  const base = firstBytePromise
    ? [adapterPromise, timeoutPromise, firstBytePromise]
    : [adapterPromise, timeoutPromise];
  if (!_isAbortRaceArmEnabled()) {
    return { arms: base, cleanup: () => {} };
  }
  let abortArm = null;
  try {
    const { createAbortRejectionArm } = require('./abortRaceArm');
    abortArm = createAbortRejectionArm(attemptSignal, 'gateway request aborted');
  } catch {
    return { arms: base, cleanup: () => {} };
  }
  return {
    arms: [...base, abortArm.promise],
    cleanup: () => {
      try {
        abortArm.cleanup();
      } catch {
        /* ignore */
      }
    },
  };
}

// ── Idle 看门狗「仅真实推进重置」门控(root cause D 修复)──────────────────────
// 门 KHY_GATEWAY_IDLE_PROGRESS_ONLY 默认 on。区分「真实推进」(适配器模型 token / 真正
// assistant 内容)与「网关自造心跳」(状态行 / 脉冲计时 / idle 预警)。开 → 仅真实推进
// 重置 idle,网关自言自语不再续命,卡死能在 gatewayIdleMs 内被兜底 abort。关 → 任何心跳
// 都重置(逐字节回退修复前行为:看门狗仍被自身输出续命)。判定委托纯叶子,绝不抛。
function _shouldResetIdleForProgress(isRealProgress) {
  try {
    const { shouldResetIdle } = require('./gatewayIdleProgressPolicy');
    return shouldResetIdle(isRealProgress, process.env);
  } catch {
    // 保守:异常 → 回退今日行为(重置 idle),绝不因本修复引入新的卡死。
    return true;
  }
}

// ── [T-049] 池级级联候选(治「auto 级联断在池一级」)────────────────────────────
// 病灶:api 条目的池候选此前只有「单主池 + 手工 env GATEWAY_API_POOL_FALLBACK」,而
// cc-switch / OpenCode-Zen 等通道本身就是 api 适配器**内部的 key 池**(apiKeyPool 命名
// 空间)——适配器级 19 项候选表物理上永远到不了它们;免费池额度(按出口 IP)耗尽后请求
// 直接失败,错误信封却列着「你已配置且当前可用的通道」,提示与路由两张嘴(T-049 根因1/3)。
//
// 本函数把池候选从「单主池 + 手工 fallback」扩为「按池健康枚举的可用池有序清单」:
// 判据**单一真源**是 cliFailureEnvelope.enumerateUsableApiPools(getProviders +
// hasAvailableKeys + 全 key lastError 落额度词族整池剔除 + proven 排前),路由与信封
// 共用同一函数、同一输入同一输出——信封说可用的池,级联一定够得着。
//
// 门控 KHY_API_POOL_CASCADE **默认开**(undefined → 开;显式 0/false/off/no → 关)。
// 关 → 返回空数组 → 候选清单逐字节回退今日「单主池 + env fallback」行为(金帧对比见
// 测试)。strict/userPinned 请求由调用方根本不进本函数(T-005 fail-fast 不让步)。
// 只换「哪个池 + 该池默认模型」,不改写用户显式指定的模型;fail-soft:任何异常 → 空
// 数组(今日单池行为),绝不抛。
//
// @param {object}  opts
// @param {object}  opts.pool            已 init 的 apiKeyPool 模块(活实例)
// @param {string[]} opts.exclude        已在候选清单里的池名(主池 + env fallback),去重
// @param {(poolKey:string)=>string|null} opts.defaultModelFor 池默认模型解析器
// @param {boolean}  [opts.allowCascade] false → 直接返回空(strict/userPinned 不让步)
// @param {object}   [opts.env]          默认 process.env
// @returns {string[]} 追加的池名有序清单(proven 排前;无默认模型的池跳过——
//   没有默认模型就构造不出合法的 api:<pool>:<model> 串,硬塞只会 404)
function _collectApiPoolCascadeCandidates({
  pool,
  exclude,
  defaultModelFor,
  allowCascade,
  env,
}) {
  if (allowCascade === false || !pool) {
    return [];
  }
  try {
    if (!_isFlagEnabled('KHY_API_POOL_CASCADE', env || process.env)) {
      return [];
    }
    const envelope = require('./cliFailureEnvelope');
    if (!envelope || typeof envelope.enumerateUsableApiPools !== 'function') {
      return [];
    }
    const seen = new Set(
      (Array.isArray(exclude) ? exclude : [])
        .map((s) => String(s || '').trim().toLowerCase())
        .filter(Boolean)
    );
    const out = [];
    for (const cand of envelope.enumerateUsableApiPools({ pool })) {
      const key = String((cand && cand.key) || '').trim();
      if (!key) continue;
      const lk = key.toLowerCase();
      if (seen.has(lk)) continue;
      if (typeof defaultModelFor !== 'function' || !defaultModelFor(key)) continue;
      seen.add(lk);
      out.push(key);
    }
    return out;
  } catch {
    /* 判据叶不可用 → 今日单池行为 */
    return [];
  }
}

// ── [T-056] 换池时的模型重切(治「模型串漏上游」)─────────────────────────────
// 病灶(2026-11-23 用户实测 + 直探定论):.env 钉 api:stepfun-step-plan:step-5-preview,
// 主池失败后级联/换池时,若新池取不到默认模型(cc-switch 等池 gateway status 显示「—」),
// 旧代码**不重切模型串** —— 旧 composite 原样复用到新池端点,其模型段属于上一个池,
// 发过去就是「把不是这个池的模型发给这个池」→ 上游 404 model_not_found,而诊断却拿
// 旧 composite 说「该通道不存在」,把用户引向错误的方向(模型完全可用,裸名直探 200)。
//
// 修法(硬标准):任何池只收**它自己拥有的**模型。重切判据全部来自池登记数据,零编造:
//   ① 池默认模型(env GATEWAY_API_POOL_DEFAULT_MODEL_MAP > 登记 defaultModel > 静态表);
//   ② 当前裸模型已登记在该池 models 清单里 → 沿用(用户选的模型这个池也有,最理想);
//   ③ 池登记 models 清单首个(登记顺序即用户声明顺序,确定性);
//   ④ 都没有 → null:调用方**跳过该池**(没有已知模型的池不配承接任意模型)并如实播报,
//      绝不静默复用旧模型(静默复用正是本案病因)。
function _bareModelFromRoutingId(modelStr) {
  // 与 adapters/apiAdapter.parseProviderModel / aiGateway._resolveApiPoolProviderForRequest
  // / capabilityModelKey 同源约定:三段式 `api:<pool>:<model>` 取第三段;非复合串原样返回。
  // 仅用于换池重切判定,绝不用于上线(上线裸名由 apiAdapter 解析,单一真源)。
  const s = String(modelStr == null ? '' : modelStr).trim();
  if (!s) {
    return '';
  }
  const m = s.match(/^api[:/][a-z0-9_-]+[:/](.+)$/i);
  return m ? m[1].trim() : s;
}

function _pickModelForCascadePool(poolProvider, currentBareModel) {
  const pool = String(poolProvider || '').trim();
  if (!pool) {
    return null;
  }
  let registered = [];
  try {
    const registry = require('../customProviderRegistry');
    const entry =
      registry && typeof registry.getProvider === 'function' ? registry.getProvider(pool) : null;
    const models = Array.isArray(entry && entry.models) ? entry.models : [];
    registered = models
      .map((mm) => String((mm && typeof mm === 'object' ? mm.id : mm) || '').trim())
      .filter(Boolean);
  } catch {
    // 登记不可用 → 不猜(调用方跳过该池),绝不用别池的模型顶替。
    return null;
  }
  const bare = String(currentBareModel || '').trim();
  if (bare && registered.some((mm) => mm.toLowerCase() === bare.toLowerCase())) {
    return bare;
  }
  return registered[0] || null;
}

// ── [T-058] 池「无可用 key」跳过的留痕与播报（只增可观测，跳过决策零变化）────────
// 病灶（2026-11-23 批34 破案附带发现）：池级循环里 `!pool.hasAvailableKeys(poolProvider)
// → continue` 是**零尝试零留痕零播报**的静默跳过——relay_api 等池无 key 时，信封与
// attempts 里该池「从来没出现过」，故障诊断呈现「通道从来没被试过」的谜网（今日
// 「钉选 0 尝试」11 例假红的放大器）。本函数只做两件事：往 allAttempts 记一条
// virtualSkip 留痕（adapterKey/poolProvider/errorType 'no_available_key'），以及该池
// 被跳过时播一条状态行（"跳过密钥池 X: 无可用 key"，与 T-056 换池播报同口径）。
// **跳过决策本身不许变**：调用方的 continue/break 原地保留，行为零变化，只增可观测。
// virtualSkip 是全仓公认的「非真实尝试」标记：健康计数 incrFailure 与熔断判定均
// .filter(!virtualSkip)（failureReasonRanking），_pickPrimaryCause 把 virtualSkip
// 排在实失败之后，不毒化诊断与熔断。
// 门控 KHY_POOL_SKIP_TRACE 默认开；显式 0/false/off/no 关 → 逐字节回退今日静默。
// 去重：同一 (adapterKey, poolProvider) 一轮只记一条（键循环里可能二次触达无 key）。
// fail-soft：任何异常 → 静默返回，绝不影响跳过决策。
//
// @param {string} poolProvider 被跳过的密钥池名
// @param {object} [ctx]
// @param {string} [ctx.adapterKey]        适配器 key（attempts 归因用）
// @param {string} [ctx.adapterDisplayName] 适配器展示名（attempts.provider 用）
// @param {Array}  [ctx.allAttempts]       本轮 attempts 数组（留痕落点）
// @param {Function} [ctx.emitStatus]      状态行播报回调
function _tracePoolNoKeySkip(poolProvider, ctx = {}) {
  try {
    if (!_isFlagEnabled('KHY_POOL_SKIP_TRACE', process.env)) {
      return;
    }
    const pool = String(poolProvider || '').trim();
    if (!pool) {
      return;
    }
    const adapterKey = String(ctx.adapterKey || '').trim();
    const allAttempts = Array.isArray(ctx.allAttempts) ? ctx.allAttempts : null;
    let why = '无可用 key';
    try {
      const poolMod = require('../apiKeyPool');
      const statuses =
        typeof poolMod.getPoolStatus === 'function' ? poolMod.getPoolStatus(pool) : [];
      if (Array.isArray(statuses) && statuses.length > 0) {
        const cooling = statuses.filter((s) => s && s.status === 'cooldown');
        if (cooling.length === statuses.length) {
          const secs = Math.max(
            ...cooling.map((s) => Math.ceil(Number(s.cooldownRemaining) || 0))
          );
          const last = String((cooling[0] && cooling[0].lastError) || '').trim();
          const eta = secs > 0 ? `约 ${secs} 秒后恢复` : '即将恢复';
          why = `无可用 key（全部 ${statuses.length} 个 key 冷却中，${eta}${last ? `；上次错误：${last.slice(0, 160)}` : ''}）`;
        }
      }
    } catch {
      /* 状态不可读 → 沿用旧文案 */
    }
    if (allAttempts) {
      const already = allAttempts.some(
        (a) =>
          a &&
          a.adapterKey === adapterKey &&
          a.poolProvider === pool &&
          a.errorType === 'no_available_key'
      );
      if (!already) {
        allAttempts.push({
          provider: ctx.adapterDisplayName || adapterKey,
          adapterKey,
          poolProvider: pool,
          success: false,
          error: `密钥池 ${pool} ${why}，本轮跳过（未发起任何请求）`,
          statusCode: 0,
          errorType: 'no_available_key',
          virtualSkip: true,
        });
      }
    }
    if (typeof ctx.emitStatus === 'function') {
      ctx.emitStatus(`跳过密钥池 ${pool}: ${why}`);
    }
  } catch {
    /* 留痕 best-effort：异常绝不影响跳过决策 */
  }
}

/**
 * 调用 MCP 视觉工具（如 deepseek-eyes）识别图片，返回文字描述。
 * 将内存中的图片写入临时文件后传给支持文件路径的 MCP 工具。
 *
 * @param {string} mcpServerName - MCP 服务器名（.khy/mcp.json 中配置）
 * @param {Array<{base64: string, mimeType: string}>} images - 图片数组
 * @returns {Promise<string>} 拼接后的视觉描述文本
 */
async function _callMcpVisionTool(mcpServerName, images) {
  if (!mcpServerName || !Array.isArray(images) || images.length === 0) {
    return { text: '', errors: [] };
  }
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const tmpDir = os.tmpdir();
  const tempFiles = [];
  const descriptions = [];
  const _errors = [];
  const _UPSTREAM_ERROR_RE =
    /(?:authentication\s+fail|invalid\s+(?:api\s+)?(?:key|token)|401|403|forbidden|unauthorized|not\s+set|get\s+free\s+key|modelscope.*token|noneType.*subscriptable)/i;

  // ModelScope API 只认 JPEG，不认 PNG/WEBP/GIF。
  // 复用已有 _imageTranscode 的 ffmpeg 转码：任意格式 → JPEG。
  // 无 ffmpeg 时退化为直接写原格式（可能有兼容风险）。
  let _xcode;
  try {
    _xcode = require('./adapters/_imageTranscode');
  } catch {
    /* no ffmpeg */
  }
  const _ffmpeg =
    _xcode && typeof _xcode._resolveFfmpeg === 'function' ? _xcode._resolveFfmpeg() : null;

  try {
    // The CLI handler exports only handleMcp; callTool lives in the domain module.
    const mcp = require('../domain/messaging/mcp');
    for (let i = 0; i < images.length; i++) {
      const img = images[i];
      if (!img || !img.base64) {
        continue;
      }

      // 转 JPEG（对已经是 JPEG 的格式 _transcodeOne 会直接透传）
      let jpegBase64 = null;
      if (_ffmpeg && _xcode && typeof _xcode._transcodeOne === 'function') {
        try {
          const converted = await _xcode._transcodeOne(img, _ffmpeg);
          if (converted && converted.base64) {
            jpegBase64 = converted.base64;
          }
        } catch {
          /* transcode failed, fall through to raw write */
        }
      }

      // 写临时文件（统一 .jpg 扩展名，确保 deepseek-eyes 检测为 JPEG）
      const tmpPath = path.join(tmpDir, `khy-mcp-vision-${Date.now()}-${i}.jpg`);
      fs.writeFileSync(tmpPath, Buffer.from(jpegBase64 || img.base64, 'base64'));
      tempFiles.push(tmpPath);

      // 仅用 analyze_image（按当前图片磁盘路径识别）。
      // 不再回退 analyze_clipboard：剪贴板内容与本次请求的图片无关，
      // 旧截图会导致返回与当前图片无关的固定结果且不报错。
      let result = '';
      let _analyzeImageErr = null;
      try {
        result = await mcp.callTool(mcpServerName, 'analyze_image', { image_path: tmpPath });
      } catch (imgErr) {
        _analyzeImageErr = imgErr;
        const _reason = imgErr && imgErr.message ? imgErr.message : String(imgErr);
        _errors.push(
          `图片${i + 1}: deepseek-eyes analyze_image 识图失败（当前图片路径）- ${_reason}`
        );
      }
      if (result) {
        const raw =
          typeof result === 'string'
            ? result
            : result.content && result.content[0] && result.content[0].text;
        const text = (raw || '').trim();
        if (text) {
          // 检测文本是否实际是上游服务的错误（如认证失败、key 过期）→ 不视为识别结果
          if (_UPSTREAM_ERROR_RE.test(text)) {
            _errors.push(`图片${i + 1}: ${text}`);
          } else {
            descriptions.push(`【图片${i + 1} 视觉识别】\n${text}`);
          }
        }
      } else if (_analyzeImageErr) {
        _errors.push(
          `图片${i + 1}: analyze_image 无结果 (${_analyzeImageErr && _analyzeImageErr.message ? _analyzeImageErr.message : String(_analyzeImageErr)})`
        );
      }
    }
  } catch (outerErr) {
    _errors.push(
      `MCP 视觉整体异常: ${outerErr && outerErr.message ? outerErr.message : String(outerErr)}`
    );
  } finally {
    // 清理临时文件
    for (const f of tempFiles) {
      try {
        fs.unlinkSync(f);
      } catch {
        /* ignore */
      }
    }
  }

  // 如果全部失败，返回错误摘要供外层日志
  if (!descriptions.length && _errors.length) {
    const _verbose =
      String(process.env.KHY_STATUS_VERBOSITY || 'auto')
        .trim()
        .toLowerCase() === 'detailed';
    if (_verbose) {
      console.warn(`[MCP-Vision] ${mcpServerName} 全部图片识别失败: ${_errors.join('; ')}`);
    }
  }

  return { text: descriptions.join('\n\n'), errors: _errors };
}

module.exports = {
  _isAbortRaceArmEnabled,
  _buildAdapterRaceArms,
  _shouldResetIdleForProgress,
  _collectApiPoolCascadeCandidates,
  _bareModelFromRoutingId,
  _pickModelForCascadePool,
  _tracePoolNoKeySkip,
  _callMcpVisionTool,
};
