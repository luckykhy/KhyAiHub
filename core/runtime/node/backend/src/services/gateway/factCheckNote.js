/**
 * factCheckNote.js — 防幻觉两叶收尾合并（事实性声称/引用核对 + 「自称已验证」抽查）
 *
 * 2026-11-25 从 cli 同级的 services/gateway/aiGatewayGenerateMethod.js 原样搬出
 * （P0-B 拆巨石：该文件 7,801 行，是 R2b 存量巨石）。
 *
 * **只搬移，不改逻辑**：以下函数体与搬前逐字节等价（含注释与文案）。
 * 原文件改为 `const { _mergeAntiHallucinationNote } = require("./factCheckNote")`，
 * 原有调用点（aiGatewayGenerateMethod.js 内两处）一个字都没改。
 *
 * 簇内自含：fs / path / 两个上限常量 / 惰性版本集缓存。
 * 两个判定叶子（factualClaimChecker / confidenceSpotCheck）是懒 require，
 * 与本文件同为 services/gateway/ 同级，不构成反向边。
 *
 * @module services/gateway/factCheckNote
 */
'use strict';// ── 防幻觉两叶收尾合并(台账 T-016/017/018/019/022 接线)─────────────────────────
// factualClaimChecker(事实性声称/引用/引文复核)与 confidenceSpotCheck(「自称已验证」
// 抽查)是上一批建成的纯叶子,本批接进 answerVerifier 收尾接缝:findings 并入既有
// VERIFY_MARKER 注记的同一块(单锚,不双开同头注记段)。接线处只做 IO(只读 fs + 既有
// 版本登记表),判定全在叶子(weakModelGuidance GUARD_SITES['wiring'] 契约);异常
// fail-soft 原样返回 baseNote,绝不阻断交付。热路径 IO 护栏:一轮至多核对
// _FACT_CHECK_MAX_READS 处文件读取,超限本轮不注入读取器、全部按叶子契约标「未经核对」
// 并注明(宁少核,不编造核对结果);单文件超长同样不读内容——拿空内容会把成对引文
// 误判成「与文件不符」。versionCatalog 用仓库根 CHANGELOG.md 的既有版本段(首次惰性
// 读入缓存),只答「版本号在不在登记表」,不断言行为。
const fs = require('fs');
const path = require('path');
const _FACT_CHECK_MAX_READS = 16;
const _FACT_CHECK_MAX_FILE_BYTES = 4 * 1024 * 1024;
let _factCheckVersionSet = null;

// 答复中仓内相对路径的解析基准:先 cwd(会话所谈的项目),再本仓根(pyproject.toml 所在)。
function _factCheckPathRoots() {
  const roots = [];
  try {
    if (process.cwd()) {
      roots.push(process.cwd());
    }
  } catch {
    /* ignore */
  }
  try {
    let dir = __dirname;
    for (let i = 0; i < 8; i += 1) {
      if (fs.existsSync(path.join(dir, 'pyproject.toml'))) {
        roots.push(dir);
        break;
      }
      const up = path.dirname(dir);
      if (up === dir) {
        break;
      }
      dir = up;
    }
  } catch {
    /* ignore */
  }
  return roots;
}

function _factCheckVersionCatalog(ver) {
  try {
    if (_factCheckVersionSet === null) {
      const set = new Set();
      for (const root of _factCheckPathRoots()) {
        try {
          let m;
          const re = /^##\s*(\d{1,3}\.\d{1,3}\.\d{1,3})\s*$/gm;
          const raw = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
          while ((m = re.exec(raw)) !== null) {
            set.add(m[1]);
          }
          break;
        } catch {
          /* try next root */
        }
      }
      _factCheckVersionSet = set;
    }
    const t = String(ver == null ? '' : ver).trim().toLowerCase().replace(/^v/, '');
    return _factCheckVersionSet.has(t) ? { known: true } : null;
  } catch {
    return null;
  }
}

function _factCheckMakeFileReader(skipped) {
  const roots = _factCheckPathRoots();
  return (p) => {
    if (skipped.n >= _FACT_CHECK_MAX_READS) {
      skipped.n += 1;
      return null;
    }
    const rel = String(p == null ? '' : p).replace(/\\/g, '/');
    for (const root of roots) {
      try {
        const abs = path.resolve(root, rel);
        const st = fs.statSync(abs);
        if (!st.isFile()) {
          continue;
        }
        if (st.size > _FACT_CHECK_MAX_FILE_BYTES) {
          skipped.n += 1;
          return null;
        }
        return { exists: true, content: fs.readFileSync(abs, 'utf8') };
      } catch {
        /* next root */
      }
    }
    return { exists: false, content: null };
  };
}

// 取叶子注记锚头行之后的正文段(单节场景直接用叶子全文,多节场景拼 body 共用一锚)。
function _factCheckNoteBody(note, marker) {
  try {
    const s = String(note || '');
    const i = s.indexOf(marker);
    if (i < 0) {
      return null;
    }
    const nl = s.indexOf('\n', i);
    if (nl < 0) {
      return null;
    }
    const body = s.slice(nl + 1);
    return body.trim() ? body : null;
  } catch {
    return null;
  }
}

// 组两叶 findings;返回 {note, definite}:note=应追加的完整注记(无则原样返回
// baseNote);definite=factualClaimChecker DEFINITE 档 findings(T-021 拦截用,由接缝交给
// answerVerifier.buildInterceptWarning 组装前置警告块;confidenceSpotCheck 软信号不进)。
// 纯聊天缝 toolCallLog 传 null:置信度自称按叶子自身契约视为零工具轮次对账(正是 T-022
// 的盲区,提醒不判假)。
function _mergeAntiHallucinationNote(_av, baseNote, answer, toolCallLog, env) {
  try {
    const marker = _av && _av.VERIFY_MARKER;
    const raw = String(answer == null ? '' : answer);
    const sections = [];
    let definite = [];
    // ① 事实性声称/引用/引文(KHY_FACTUAL_CLAIM_CHECK 默认开)。
    const _fc = require('../factualClaimChecker');
    if (_fc.isEnabled(env)) {
      const claims = _fc.recognizeFactualClaims(raw, { env }) || [];
      let pathN = 0;
      let citeN = 0;
      for (const c of claims) {
        if (c && c.kind === 'path-claim') {
          pathN += 1;
        } else if (c && c.kind === 'citation') {
          citeN += 1;
        }
      }
      const skipped = { n: 0 };
      const deps = { versionCatalog: _factCheckVersionCatalog };
      const readerCalls = pathN + Math.min(citeN, _fc.MAX_CITATIONS_DEFAULT);
      if (readerCalls <= _FACT_CHECK_MAX_READS) {
        deps.fileReader = _factCheckMakeFileReader(skipped);
      }
      const findings = _fc.verifyFactualClaims(raw, deps, { env });
      if (readerCalls > _FACT_CHECK_MAX_READS) {
        findings.push({
          kind: 'citation',
          status: 'unverified',
          claim: '(核对上限)',
          target: `共 ${readerCalls} 处路径/引用声称未核对`,
          detail: `超出本轮文件核对上限 ${_FACT_CHECK_MAX_READS} 处,未读取文件、未核对存在性(查不到≠假,仅如实标注)`,
        });
      } else if (skipped.n > 0) {
        findings.push({
          kind: 'citation',
          status: 'unverified',
          claim: '(读取上限)',
          target: `共 ${skipped.n} 处未核对`,
          detail: '部分文件超长或超读取上限,未核对内容与存在性(查不到≠假,仅如实标注)',
        });
      }
      definite = findings.filter((f) => f && f.definite === true);
      const full = _fc.buildFactCheckNote(findings, env);
      const body = _factCheckNoteBody(full, marker);
      if (full && body) {
        sections.push({ label: '事实性声称与引用', body, full });
      }
    }
    // ② 「自称已验证」抽查(KHY_CONFIDENCE_SPOT_CHECK 默认开);agentic 缝传 toolCallLog。
    const _cc = require('../confidenceSpotCheck');
    if (_cc.isEnabled(env)) {
      const deps = Array.isArray(toolCallLog) ? { toolCallLog } : {};
      const full = _cc.buildSpotCheckNote(_cc.scanConfidenceClaims(raw, deps, { env }), env);
      const body = _factCheckNoteBody(full, marker);
      if (full && body) {
        sections.push({ label: '「自称已验证」类自称', body, full });
      }
    }
    if (!sections.length) {
      return { note: baseNote || null, definite };
    }
    if (baseNote && String(baseNote).includes(marker)) {
      // 既有 verifyAnswer 注记已带锚:只拼正文行,不再开第二个同头锚。
      return { note: `${baseNote}\n${sections.map((s) => s.body).join('\n')}`, definite };
    }
    if (sections.length === 1) {
      // 单节:整段沿用叶子自己的注记(与叶子独立输出逐字节一致)。
      const alone = sections[0].full;
      return { note: baseNote ? `${baseNote}${alone}` : alone, definite };
    }
    const standalone = `\n\n${marker} 我不轻信模型自报,已对本次答复中的${sections
      .map((s) => s.label)
      .join('、以及')}做确定性核对,以下各处请自行留意:\n${sections.map((s) => s.body).join('\n')}`;
    return { note: baseNote ? `${baseNote}${standalone}` : standalone, definite };
  } catch {
    return { note: baseNote || null, definite: [] };
  }
}

// 原文件的 module.exports 在簇之外，故此处补一份。
// 只导出接缝真正要用的那一个；其余四个是簇内私有，导出仅为测试/复算可见。
module.exports = {
  _mergeAntiHallucinationNote,
  _factCheckPathRoots,
  _factCheckVersionCatalog,
  _factCheckMakeFileReader,
  _factCheckNoteBody,
};
