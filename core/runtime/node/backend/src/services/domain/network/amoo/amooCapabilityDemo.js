'use strict';

/**
 * amooCapabilityDemo.js — pure data builder + self-contained clickable demo page.
 *
 * The user requirement (2026-12-29): every natural-language operation in the
 * guide's §11 quick-reference table must be clickable inside the capability list
 * and complete a demonstration. This module turns the real capability catalog,
 * the real delegation planner (amooCapabilityPlan) and the real invoke contract
 * (amooInvokeContract) into one embedded dataset, then renders a single-file
 * HTML page (no CDN, no network, no secrets, no device IO).
 *
 * Honesty boundary: the demo runs the REAL catalog/plan/contract logic and walks
 * the authorization/confirmation gates, but it does NOT claim real-device
 * execution. The final step states plainly that real execution requires a
 * connected device / the capability invoke endpoint; high-risk capabilities only
 * demonstrate the confirmation gate and never place orders or pay.
 *
 * @module services/domain/network/amoo/amooCapabilityDemo
 */

const catalog = require('./amooCapabilityCatalog');
const planner = require('./amooCapabilityPlan');
const contract = require('./amooInvokeContract');
const scenarios = require('./amooCapabilityScenarios');

const LAYERS = Object.freeze(['device', 'cloud', 'doc', 'service', 'skill', 'automation', 'creative']);

const LAYER_LABEL = Object.freeze({
  device: '设备',
  cloud: '云端',
  doc: '文档',
  service: '外部服务',
  skill: '技能',
  automation: '自动化',
  creative: '创作',
});

const ACCESS_LABEL = Object.freeze({
  builtin: '内置',
  A: '形态 A · 零配置',
  B: '形态 B · 一次授权',
  C: '形态 C · 本机应用',
  D: '形态 D · 凭证绑定',
});

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function channelLabel(cap) {
  if (cap.layer === 'service') {
    if (cap.accessForm === 'A') return 'Amoo 外部服务通道（形态 A：零配置直连）';
    if (cap.accessForm === 'B') return 'Amoo 外部服务通道（形态 B：首次需在手机上授权一次）';
    if (cap.accessForm === 'C') return 'Amoo 拉起本机应用（形态 C：需已安装并登录，操作在应用内完成）';
    if (cap.accessForm === 'D') return 'Amoo 外部技能（形态 D：需绑定自己的凭证）';
    return 'Amoo 外部服务通道';
  }
  if (cap.layer === 'device') return 'Amoo 设备端结构化能力（设备腿）';
  if (cap.layer === 'cloud') return 'Amoo 云端基础能力';
  if (cap.layer === 'doc') return 'Amoo 文档与内容生产';
  if (cap.layer === 'skill') return 'Amoo 技能扩展（仅官方技能市场来源）';
  if (cap.layer === 'automation') return 'Amoo 定时调度';
  if (cap.layer === 'creative') return 'Amoo 创作能力（必要时拉起本机 App）';
  return 'Amoo 能力通道';
}

function verifyHint(cap) {
  if (cap.layer === 'doc') return '产物文件 + 字节数 + SHA-256 校验（artifact manifest）';
  if (cap.layer === 'creative') return '产物文件 + 字节数 + SHA-256 校验；签名/私钥只能本地';
  if (cap.layer === 'device' || cap.layer === 'device-geo') return '设备状态回读 / 返回结构校验';
  if (cap.layer === 'service') {
    return cap.risk === 'high'
      ? '仅验证确认/授权闸门，不真实下单或支付；服务返回卡片/结构'
      : '服务返回卡片/结构 + 真实结果';
  }
  if (cap.layer === 'automation') return '任务列表回读（auto.schedule.list）';
  if (cap.layer === 'skill') return '技能市场返回条目（不自动安装）';
  return '返回结构校验 / 产物校验';
}

function readyFor(cap) {
  if (cap.accessForm && cap.accessForm !== 'builtin') {
    return { [cap.accessForm]: true };
  }
  return undefined;
}

function buildDemoFor(cap, text) {
  const ready = readyFor(cap);
  const initial = planner.planDelegation({ request: text, capabilityId: cap.capability });
  const authorized = cap.accessForm !== 'builtin'
    ? planner.planDelegation({ request: text, capabilityId: cap.capability, ready })
    : null;
  const confirmed = planner.planDelegation({
    request: text,
    capabilityId: cap.capability,
    ready,
    confirmed: true,
  });
  const req = contract.buildInvokeRequest({
    id: `demo-${cap.capability}`,
    capability: cap.capability,
    params: {},
    options: {
      require_confirm: cap.requiresConfirm === true,
      confirmed: cap.requiresConfirm === true,
    },
  });
  const matches = catalog.matchCapabilities(text, { limit: 3 }).map((m) => ({
    capability: m.capability,
    name: m.name,
    score: m.score,
    matched: m.matched,
  }));
  const delegated = confirmed.decision === 'delegate'
    ? confirmed
    : (authorized && authorized.decision === 'delegate' ? authorized : null);
  return {
    text,
    capability: planner.capSummary(cap),
    matches,
    initial,
    authorized,
    confirmed,
    instruction: delegated && delegated.instruction ? delegated.instruction : '',
    contract: {
      id: req.id,
      capability: req.capability,
      params: { ...req.params },
      context: { ...req.context },
      options: { ...req.options },
    },
    paramsHash: contract.paramsHash({}),
    ticket: cap.requiresConfirm === true
      ? {
        kind: 'HMAC-SHA256',
        ttlSeconds: 120,
        boundTo: ['requestId', 'capability', 'paramsHash', 'expiresAt', 'tokenId'],
        oneTime: true,
      }
      : null,
    channel: channelLabel(cap),
    verify: verifyHint(cap),
    accessLabel: ACCESS_LABEL[cap.accessForm] || cap.accessForm,
  };
}

/**
 * Build the embedded dataset for the demo page.
 * @returns {object}
 */
function buildDemoData() {
  const raw = catalog.getCatalog();
  const scenarioList = scenarios.listScenarios().map((sc) => {
    const cap = catalog.getCapability(sc.capability);
    return {
      ...sc,
      layer: cap ? cap.layer : '',
      demo: buildDemoFor(cap, sc.text),
    };
  });
  const capabilityList = raw.capabilities.map((cap) => ({
    id: cap.capability,
    name: cap.name,
    layer: cap.layer,
    layerLabel: LAYER_LABEL[cap.layer] || cap.layer,
    accessForm: cap.accessForm,
    accessLabel: ACCESS_LABEL[cap.accessForm] || cap.accessForm,
    description: cap.description,
    risk: cap.risk,
    requiresConfirm: cap.requiresConfirm === true,
    constraints: Array.isArray(cap.constraints) ? cap.constraints.slice() : [],
    triggers: cap.triggers.slice(),
    fallback: { ...cap.fallback },
    demo: buildDemoFor(cap, cap.description),
  }));
  const layers = {};
  for (const cap of capabilityList) layers[cap.layer] = (layers[cap.layer] || 0) + 1;
  return {
    source: raw.source,
    catalogVersion: raw.catalog_version,
    layers,
    layerOrder: LAYERS.slice(),
    layerLabel: { ...LAYER_LABEL },
    accessLabel: { ...ACCESS_LABEL },
    counts: {
      capabilities: capabilityList.length,
      scenarios: scenarioList.length,
    },
    scenarios: scenarioList,
    capabilities: capabilityList,
  };
}

function escapeHtml(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(data) {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

const PAGE_CSS = `
:root{--bg:#0f172a;--panel:#111c33;--card:#16233d;--line:#24324f;--txt:#e6edf7;--muted:#93a4c0;--accent:#4f8cff;--ok:#2ecc71;--warn:#f5a524;--bad:#ef5350;--purple:#9b7bff}
*{box-sizing:border-box}
body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--txt)}
header.top{display:flex;justify-content:space-between;gap:16px;align-items:flex-end;padding:18px 24px;border-bottom:1px solid var(--line);background:linear-gradient(180deg,#14213b,#0f172a)}
header h1{margin:0 0 6px;font-size:20px;letter-spacing:.3px}
header .sub{margin:0;color:var(--muted);font-size:12px}
.legend{display:flex;gap:8px;flex-wrap:wrap;font-size:11px;color:var(--muted)}
.pill{display:inline-block;padding:2px 8px;border-radius:999px;border:1px solid var(--line);background:#0e1930;white-space:nowrap}
.pill.ok{color:#9fe3b8;border-color:#245c3e;background:#0f2a1d}
.pill.warn{color:#ffd48a;border-color:#6b4a12;background:#2a1f0d}
.pill.bad{color:#ffb3ae;border-color:#6b2522;background:#2a1210}
.pill.info{color:#b8d3ff;border-color:#2c4b7d;background:#10203a}
main{display:grid;grid-template-columns:minmax(330px,410px) 1fr;gap:0;min-height:calc(100vh - 76px)}
aside.side{border-right:1px solid var(--line);padding:16px 14px 40px;overflow:auto;max-height:calc(100vh - 76px);background:#0d172b}
aside h2{font-size:13px;color:var(--muted);text-transform:uppercase;letter-spacing:.8px;margin:14px 4px 8px}
aside .hint{font-size:12px;color:var(--muted);margin:0 4px 10px;line-height:1.5}
.scenario-list{display:flex;flex-direction:column;gap:6px}
.sc-item{text-align:left;border:1px solid var(--line);background:var(--card);color:var(--txt);border-radius:10px;padding:9px 10px;cursor:pointer;display:flex;flex-direction:column;gap:3px}
.sc-item:hover{border-color:var(--accent)}
.sc-item.active{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent) inset}
.sc-item .t{font-size:13px;font-weight:600}
.sc-item .m{font-size:11px;color:var(--muted);display:flex;justify-content:space-between;gap:8px}
.sc-item .u{font-size:12px;color:#c7d6ee}
#cap-search{width:100%;margin:0 0 8px;padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:#0b1529;color:var(--txt);font-size:13px}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 8px}
.chip{border:1px solid var(--line);background:#0b1529;color:var(--muted);border-radius:999px;padding:3px 9px;font-size:11px;cursor:pointer}
.chip.active{color:#fff;border-color:var(--accent);background:#1a2c4f}
.cap-list{display:flex;flex-direction:column;gap:4px}
.cap-item{text-align:left;border:1px solid transparent;background:transparent;color:var(--txt);border-radius:8px;padding:6px 8px;cursor:pointer;display:flex;justify-content:space-between;gap:8px;align-items:center}
.cap-item:hover{background:var(--card);border-color:var(--line)}
.cap-item .l{font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cap-item .r{font-size:10px;color:var(--muted);white-space:nowrap}
section.stage{padding:20px 24px 60px;overflow:auto;max-height:calc(100vh - 76px)}
.empty{color:var(--muted);border:1px dashed var(--line);border-radius:12px;padding:40px;text-align:center}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin-bottom:12px}
.card h3{margin:0 0 8px;font-size:14px}
.card .meta{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 8px}
.kv{font-size:12px;color:var(--muted);line-height:1.6}
.kv b{color:var(--txt)}
.step-title{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600;margin-bottom:8px}
.step-num{width:20px;height:20px;border-radius:50%;background:#1c2c4b;border:1px solid var(--line);display:inline-flex;align-items:center;justify-content:center;font-size:11px;color:var(--muted)}
.step.done .step-num{background:#123622;border-color:#2a6b48;color:#9fe3b8}
pre.code{background:#0a1427;border:1px solid var(--line);border-radius:8px;padding:10px;font-size:12px;line-height:1.55;white-space:pre-wrap;word-break:break-word;color:#cfe0fb;margin:8px 0 0}
.btn{border:1px solid var(--accent);background:#1d3a6e;color:#fff;border-radius:8px;padding:7px 12px;font-size:12px;cursor:pointer;margin-right:8px}
.btn.ghost{background:transparent;border-color:var(--line);color:var(--muted)}
.btn:hover{filter:brightness(1.1)}
.banner{border-radius:10px;padding:10px 12px;font-size:13px;margin-bottom:12px;border:1px solid var(--line)}
.banner.ok{background:#0f2a1d;border-color:#245c3e;color:#b9f0cf}
.banner.warn{background:#2a1f0d;border-color:#6b4a12;color:#ffd9a0}
.banner.bad{background:#2a1210;border-color:#6b2522;color:#ffb9b4}
.banner.info{background:#10203a;border-color:#2c4b7d;color:#c3daff}
.matches{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
.match{font-size:11px;border:1px solid var(--line);border-radius:6px;padding:2px 6px;color:var(--muted)}
.match.hit{border-color:#2c4b7d;color:#b8d3ff}
.stage-head{display:flex;justify-content:space-between;gap:12px;align-items:flex-start;margin-bottom:12px}
.stage-head h2{margin:0 0 4px;font-size:17px}
.stage-head .id{font-size:12px;color:var(--muted);font-family:ui-monospace,Consolas,monospace}
.utter{font-size:13px;color:#d9e6fb;background:#0b1529;border-left:3px solid var(--accent);padding:8px 10px;border-radius:6px;margin:6px 0 0}
.note{font-size:11px;color:var(--muted);line-height:1.6;margin-top:8px}
@media (max-width: 900px){main{grid-template-columns:1fr}aside.side{max-height:none;border-right:0;border-bottom:1px solid var(--line)}section.stage{max-height:none}}
`;

const PAGE_SCRIPT = `
(function () {
  var DATA = JSON.parse(document.getElementById('demo-data').textContent);
  var activeLayer = 'all';
  var current = null; // { item, demo, kind }

  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function riskPill(risk) {
    var cls = risk === 'high' ? 'bad' : (risk === 'medium' ? 'warn' : 'ok');
    return '<span class="pill ' + cls + '">' + esc(risk) + '</span>';
  }
  function layerLabel(layer) { return DATA.layerLabel[layer] || layer; }
  function accessLabel(form) { return DATA.accessLabel[form] || form; }

  function renderHeaderCounts() {
    el('src').textContent = DATA.source;
    el('cnt-cap').textContent = DATA.counts.capabilities;
    el('cnt-sc').textContent = DATA.counts.scenarios;
  }

  function renderScenarios() {
    var box = el('scenario-list');
    box.innerHTML = '';
    DATA.scenarios.forEach(function (sc) {
      var b = document.createElement('button');
      b.className = 'sc-item' + (current && current.kind === 'scenario' && current.item.id === sc.id ? ' active' : '');
      b.innerHTML = '<span class="t">' + esc(sc.title) + '</span>'
        + '<span class="u">「' + esc(sc.text) + '」</span>'
        + '<span class="m"><span>' + esc(sc.group) + '</span><span>' + esc(sc.capability) + '</span></span>';
      b.onclick = function () { openDemo(sc, sc.demo, 'scenario'); };
      box.appendChild(b);
    });
  }

  function renderLayerChips() {
    var box = el('layer-chips');
    box.innerHTML = '';
    var all = ['all'].concat(DATA.layerOrder);
    all.forEach(function (layer) {
      var b = document.createElement('button');
      b.className = 'chip' + (activeLayer === layer ? ' active' : '');
      b.textContent = layer === 'all' ? '全部 ' + DATA.counts.capabilities : layerLabel(layer) + ' ' + (DATA.layers[layer] || 0);
      b.onclick = function () { activeLayer = layer; renderLayerChips(); renderCapList(); };
      box.appendChild(b);
    });
  }

  function renderCapList() {
    var q = (el('cap-search').value || '').trim().toLowerCase();
    var box = el('cap-list');
    box.innerHTML = '';
    var rows = DATA.capabilities.filter(function (cap) {
      if (activeLayer !== 'all' && cap.layer !== activeLayer) return false;
      if (!q) return true;
      var hay = (cap.id + ' ' + cap.name + ' ' + cap.description + ' ' + cap.triggers.join(' ')).toLowerCase();
      return hay.indexOf(q) >= 0;
    });
    if (!rows.length) {
      box.innerHTML = '<div class="hint">没有匹配的能力</div>';
      return;
    }
    rows.forEach(function (cap) {
      var b = document.createElement('button');
      b.className = 'cap-item';
      b.innerHTML = '<span class="l">' + esc(cap.name) + ' <span style="color:#93a4c0">· ' + esc(cap.id) + '</span></span>'
        + '<span class="r">' + esc(layerLabel(cap.layer)) + ' · ' + esc(cap.risk) + '</span>';
      b.onclick = function () { openDemo(cap, cap.demo, 'capability'); };
      box.appendChild(b);
    });
  }

  function matchPills(matches) {
    if (!matches || !matches.length) return '';
    return '<div class="matches">' + matches.map(function (m, i) {
      return '<span class="match' + (i === 0 ? ' hit' : '') + '">' + esc(m.capability) + ' · ' + esc(m.name) + ' · ' + m.score + '</span>';
    }).join('') + '</div>';
  }

  function openDemo(item, demo, kind) {
    current = { item: item, demo: demo, kind: kind, phase: 'start', cancelled: false };
    renderScenarios();
    renderStage();
    var stage = el('stage');
    if (stage && stage.scrollTo) stage.scrollTo(0, 0);
  }

  function renderStage() {
    var empty = el('stage-empty');
    var body = el('stage-body');
    if (!current) { empty.hidden = false; body.hidden = true; return; }
    empty.hidden = true;
    body.hidden = false;
    var d = current.demo;
    var cap = d.capability;
    var plan = d.initial;
    var state = current.phase;
    if (state === 'authorized' && d.authorized) plan = d.authorized;
    if (state === 'confirmed') plan = d.confirmed;

    var html = '';
    html += '<div class="stage-head"><div>'
      + '<h2>' + esc(cap.name) + '</h2>'
      + '<div class="id">' + esc(cap.capability) + ' · ' + esc(cap.layer) + '</div>'
      + '<div class="utter">「' + esc(d.text) + '」</div>'
      + '</div><div class="meta">'
      + '<span class="pill info">' + esc(layerLabel(cap.layer)) + '</span>'
      + '<span class="pill">' + esc(accessLabel(cap.accessForm)) + '</span>'
      + riskPill(cap.risk)
      + (cap.requiresConfirm ? '<span class="pill warn">需确认</span>' : '<span class="pill">无需确认</span>')
      + '</div></div>';

    // Step 1: capability match
    html += '<div class="card step done"><div class="step-title"><span class="step-num">1</span>识别能力</div>'
      + '<div class="kv"><b>说明：</b>' + esc(cap.description) + '</div>'
      + (cap.constraints.length ? '<div class="kv"><b>限制：</b>' + esc(cap.constraints.join('；')) + '</div>' : '')
      + '<div class="kv"><b>匹配结果：</b></div>' + matchPills(d.matches)
      + '</div>';

    // Step 2: gates
    html += '<div class="card step"><div class="step-title"><span class="step-num">2</span>授权 / 确认门</div>';
    if (current.cancelled) {
      html += '<div class="banner warn">演示已取消：未生成委托指令，也不会产生任何副作用。</div>';
    } else if (plan.decision === 'refuse') {
      html += '<div class="banner bad"><b>拒绝（' + esc(plan.code) + '）</b><br>' + esc(plan.message) + '</div>';
    } else if (plan.decision === 'authorize') {
      html += '<div class="banner warn"><b>需要授权（' + esc(plan.code) + '）</b><br>' + esc(plan.authorizeHint || plan.message) + '</div>'
        + '<button class="btn" id="btn-authorize">演示：已完成授权，继续</button>';
    } else if (plan.decision === 'confirm') {
      html += '<div class="banner warn"><b>需要确认（' + esc(plan.code) + '）</b><br>' + esc(plan.message) + '</div>'
        + '<button class="btn" id="btn-confirm">确认并继续演示</button>'
        + '<button class="btn ghost" id="btn-cancel">取消</button>';
    } else if (plan.decision === 'delegate') {
      html += '<div class="banner ok">无需额外授权/确认：能力已就绪，进入委托指令生成。</div>';
    } else if (plan.decision === 'unsupported') {
      html += '<div class="banner bad"><b>暂不支持（' + esc(plan.code) + '）</b><br>' + esc(plan.message) + '</div>';
    } else {
      html += '<div class="banner info">' + esc(plan.message || '') + '</div>';
    }
    html += '</div>';

    if (plan.decision === 'delegate' && !current.cancelled) {
      // Step 3: instruction + contract
      html += '<div class="card step done"><div class="step-title"><span class="step-num">3</span>生成 Amoo 委托指令与调用契约</div>'
        + '<div class="kv"><b>发送渠道：</b>' + esc(d.channel) + '</div>'
        + '<pre class="code">' + esc(d.instruction) + '</pre>'
        + '<div class="kv" style="margin-top:8px"><b>统一请求契约（示例）：</b></div>'
        + '<pre class="code">' + esc(JSON.stringify(d.contract, null, 2)) + '</pre>'
        + (d.ticket ? '<div class="kv" style="margin-top:8px"><b>审批票据：</b>' + esc(d.ticket.kind)
          + ' · 有效期 ' + d.ticket.ttlSeconds + 's · 一次性 · 绑定 ' + esc(d.ticket.boundTo.join(' + ')) + '</div>' : '')
        + '</div>';

      // Step 4: completion
      html += '<div class="card step done"><div class="step-title"><span class="step-num">4</span>演示完成</div>'
        + '<div class="banner ok"><b>演示完成 ✓</b> 已按真实能力目录、授权/确认门与统一契约走完整条流程。</div>'
        + '<div class="kv"><b>降级链：</b>' + esc((plan.fallbackChain || []).join(' → ')) + '</div>'
        + '<div class="kv"><b>验收方式：</b>' + esc(d.verify) + '</div>'
        + '<div class="note">说明：本页是只读能力清单与委托决策的真实逻辑演示，未调用手机、未发起真实下单/支付/发送。'
        + '真机执行需连接设备后通过 /api/capabilities/invoke 走统一契约，并以设备回读或产物 SHA-256 作为证据。'
        + (cap.risk === 'high' ? ' 高风险动作仅演示确认门，不会真实执行。' : '') + '</div>'
        + '</div>';
    }
    body.innerHTML = html;

    var btnA = el('btn-authorize');
    if (btnA) btnA.onclick = function () { current.phase = 'authorized'; renderStage(); };
    var btnC = el('btn-confirm');
    if (btnC) btnC.onclick = function () { current.phase = 'confirmed'; renderStage(); };
    var btnX = el('btn-cancel');
    if (btnX) btnX.onclick = function () { current.cancelled = true; renderStage(); };
  }

  renderHeaderCounts();
  renderScenarios();
  renderLayerChips();
  renderCapList();
  el('cap-search').addEventListener('input', renderCapList);

  // deep link: ?scenario=ride
  try {
    var params = new URLSearchParams(window.location.search);
    var sid = params.get('scenario');
    if (sid) {
      for (var i = 0; i < DATA.scenarios.length; i++) {
        if (DATA.scenarios[i].id === sid) { openDemo(DATA.scenarios[i], DATA.scenarios[i].demo, 'scenario'); break; }
      }
    }
  } catch (e) { /* noop */ }
})();
`;

/**
 * Render the self-contained demo page HTML.
 * @returns {string}
 */
function renderDemoHtml() {
  const data = buildDemoData();
  const json = safeJsonForScript(data);
  const title = 'Amoo 能力清单 · 可点击演示';
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${PAGE_CSS}</style>`,
    '</head>',
    '<body>',
    '<header class="top">',
    '  <div>',
    `    <h1>${escapeHtml(title)}</h1>`,
    '    <p class="sub">来源：<span id="src"></span> · 能力目录 <span id="cnt-cap"></span> 项 · 场景速查 <span id="cnt-sc"></span> 项 · 与指南 §11 对齐</p>',
    '  </div>',
    '  <div class="legend">',
    '    <span class="pill info">真实目录/决策逻辑</span>',
    '    <span class="pill">点击场景即演示</span>',
    '    <span class="pill warn">高风险仅演示确认门</span>',
    '  </div>',
    '</header>',
    '<main>',
    '  <aside class="side">',
    '    <section>',
    '      <h2>场景速查（指南 §11）</h2>',
    '      <p class="hint">点击任一自然语言实操，按真实能力目录与委托决策走完演示。</p>',
    '      <div id="scenario-list" class="scenario-list"></div>',
    '    </section>',
    '    <section>',
    '      <h2>全部能力目录</h2>',
    '      <input id="cap-search" placeholder="搜索能力 / 触发词…">',
    '      <div id="layer-chips" class="chips"></div>',
    '      <div id="cap-list" class="cap-list"></div>',
    '    </section>',
    '  </aside>',
    '  <section class="stage" id="stage">',
    '    <div class="empty" id="stage-empty">← 点击左侧任一场景或能力，开始演示</div>',
    '    <div id="stage-body" hidden></div>',
    '  </section>',
    '</main>',
    `<script id="demo-data" type="application/json">${json}</script>`,
    `<script>${PAGE_SCRIPT}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

module.exports = {
  LAYERS,
  LAYER_LABEL,
  ACCESS_LABEL,
  channelLabel,
  verifyHint,
  buildDemoFor,
  buildDemoData,
  renderDemoHtml,
};
