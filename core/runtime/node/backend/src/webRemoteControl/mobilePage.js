'use strict';

/**
 * mobilePage.js — 手机侧单页（由本服务直出，免安装、无外部资源）。
 *
 * 文案真源：desktop/zcode-analysis/i18n-zh.json 的 webRemoteControl.*
 * （ZCode 1:1 复刻件），凡原案缺「目标 + 进度」的（规则 2）在本页补齐。
 * 渲染一律走 textContent —— 模型输出与工具结果是不可信文本，不拼 innerHTML。
 */

const COPY = {
  title: '移动端远程控制',
  connecting: '正在连接桌面端 · {url}（第 {attempt}/{max} 次）',
  pairPending: '等待桌面端确认配对 · 设备 {name}（10 分钟内有效）',
  waiting: '等待手机连接 · 请用手机扫码或打开链接',
  active: '手机已连接 · 角色 {role}，已接收 {count} 条事件',
  tasks: '任务列表',
  tasksLoading: '正在读取任务列表（第 {attempt} 次）',
  noTasks: '当前桌面窗口没有可展示的任务',
  backToTasks: '返回任务列表',
  inputPlaceholder: '发消息给桌面端…',
  send: '发送',
  sendDisabledHint: '当前是 viewer 角色，只能查看；需要发消息请在桌面端设备列表改为 operator',
  sending: '已发送 · 等待模型回复',
  toolCall: '工具 {name} 执行中',
  toolResultOk: '工具 {name} 完成（{ms}）',
  toolResultFail: '工具 {name} 失败（{ms}）',
  toolResultNoMs: '工具 {name} 完成',
  toolResultFailNoMs: '工具 {name} 失败',
  reconnecting: '正在自动重连… 第 {attempt}/{max} 次',
  stopped: '桌面端已断开，远程控制结束。',
  approve: '同意',
  deny: '拒绝',
  controlTitle: '桌面端请求批准工具调用',
  offline: '桌面端不可达：{url} 无响应（已重试 {attempt}/{max} 次）。请确认电脑端已开启远控并与手机处于同一局域网，再重新扫码连接。',
  expired: '配对会话已失效：桌面端重启或刷新二维码后旧 token 作废。请回到桌面端重新生成二维码并重新扫码。',
  unauthorized: '缺少配对凭据：链接里既没有有效 token 也没有配对码。请回到桌面端重新打开链接或扫码。',
  kicked: '连接已被桌面端结束：配对码被刷新、设备被撤销或远程控制已关闭。请回到桌面端重新生成二维码后扫码。',
  conflict: '这个链接已被另一个页面占用：同一时间只允许一台手机连接。请关闭旧页面后重新扫码。',
  genericError: '桌面端返回错误（{code}）：请求未被接受。请刷新二维码后重新扫码，或在桌面端查看状态。',
  terminalTab: '终端',
  terminalBack: '返回任务',
  terminalTitle: '会话终端',
  terminalSessionLabel: '会话',
  terminalRefresh: '刷新会话',
  terminalNoSession: '还没有可订阅的会话：请先回到任务列表打开一个任务，再回终端视图订阅。',
  terminalChooseSession: '请先选择会话：在下拉框选一个会话，或回任务列表打开会话后再进终端视图。',
  terminalSubscribing: '正在订阅会话 {id}（首次读取最近输出）…',
  terminalSubscribed: '已订阅会话 {id}（{mode}，已有 {count} 条输出）',
  terminalUnsubscribed: '已取消订阅会话 {id}',
  terminalReadonly: '只读',
  terminalWritable: '可写',
  terminalViewerHint: '当前是 viewer 角色，只能查看终端输出：输入与中断需要 operator 角色并在电脑端开启终端写入授权（allowWrite）。请在电脑端设备列表改为 operator 并开启授权后重试。',
  terminalNoGrantHint: '终端写入未授权：当前 operator 角色尚未获得桌面端终端写入授权（allowWrite）。请操作者在电脑端「远程控制」面板开启「允许终端输入/中断」后重试。',
  terminalUnsupportedHint: '桌面端未提供终端流能力（UNSUPPORTED_ACTION）：当前电脑端版本没有开放会话终端订阅。请把电脑端与手机端更新到同一版本后重试。',
  terminalNotReadyHint: '终端尚未就绪：请先选择并订阅一个会话，出现「已订阅」后再输入或中断。',
  terminalEndedHint: '会话已退出：不能再输入或中断。请回到任务列表重新打开一个会话后再订阅终端。',
  terminalUnknownState: '终端状态未知（{state}）：桌面端返回了未识别的状态，无法判断当前会话能否输入。请刷新页面或把电脑端更新到同一版本后重试。',
  terminalNoOutput: '（暂无终端输出）',
  terminalOutputTruncated: '（该段输出超过 8000 字符已截断，完整内容请到电脑端查看）',
  terminalInputPlaceholder: '输入要发到会话的命令…',
  terminalSend: '发送',
  terminalInterrupt: '中断',
  terminalInputEmpty: '终端输入为空：没有可发送的命令。请先输入内容再点发送。',
  terminalInputTooLong: '终端输入过长：最多 {max} 字符，当前 {len} 字符。请把命令拆成多段后重试。',
  terminalSendOffline: '连接未就绪：当前 WebSocket 不在连接状态，命令没有发出。请等待自动重连完成（状态栏显示已连接）后重试。',
  terminalSendFailed: '终端输入未被接受（{code}）：{message}',
  terminalInterruptSent: '已发送中断请求 · 会话 {id}',
  terminalEventUnknown: '终端事件（{kind}）：桌面端返回了未识别的事件，已忽略；如持续出现请刷新页面。',
};

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function renderMobilePage(opts = {}) {
  const heartbeatMs = Number(opts.heartbeatIntervalMs) > 0 ? Number(opts.heartbeatIntervalMs) : 10000;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark light">
<title>${esc(COPY.title)}</title>
<style>
:root{--bg:#181818;--fg:#e6e6e6;--mut:#8a8a8a;--line:#2c2c2c;--brand:#4c8dff;--card:#202020}
@media(prefers-color-scheme:light){:root{--bg:#fff;--fg:#1a1a1a;--mut:#6b6b6b;--line:#e5e5e5;--card:#f6f6f6}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
header{position:sticky;top:0;background:var(--bg);border-bottom:1px solid var(--line);padding:10px 14px;display:flex;gap:8px;align-items:center;z-index:5}
header b{font-size:15px}
#status{margin-left:auto;font-size:12px;color:var(--mut);text-align:right;max-width:60%}
main{padding:12px 14px 96px}
.row{padding:11px 12px;border:1px solid var(--line);border-radius:10px;background:var(--card);margin-bottom:8px}
.row small{display:block;color:var(--mut);font-size:12px;margin-top:3px}
button{font:inherit;border:1px solid var(--line);background:var(--card);color:var(--fg);border-radius:8px;padding:7px 12px}
button.primary{background:var(--brand);border-color:var(--brand);color:#fff}
footer{position:fixed;bottom:0;left:0;right:0;background:var(--bg);border-top:1px solid var(--line);padding:10px 14px;display:flex;gap:8px}
footer input{flex:1;min-width:0;background:var(--card);border:1px solid var(--line);color:var(--fg);border-radius:8px;padding:10px}
.msg{white-space:pre-wrap;word-break:break-word;padding:9px 11px;border-left:2px solid var(--line);margin:0 0 8px}
.msg.user{border-left-color:var(--brand)}
.msg.tool{color:var(--mut);font-size:13px}
/* 工具失败：与 .err 同一支红，但保持 msg 的左边界形态（它仍是对话流里的一行）。 */
.msg.tool.fail{color:#ff7b72;border-left-color:#ff7b72}
.msg.tool small{display:block;color:var(--mut);font-size:12px;margin-top:3px;white-space:pre-wrap;word-break:break-word}
.err{color:#ff7b72;font-size:13px;padding:9px 11px;border-left:2px solid #ff7b72}
.hide{display:none}
#termTab{padding:4px 9px;font-size:13px;margin-left:8px}
.term-head{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px}
.term-head select{flex:1;min-width:0;background:var(--card);border:1px solid var(--line);color:var(--fg);border-radius:8px;padding:7px 8px}
.term-state{font-size:12px;color:var(--mut)}
.term-out{margin:0 0 8px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--fg);font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word;height:46vh;overflow-y:auto}
.term-hint{font-size:12px;color:var(--mut);margin:0 0 8px;white-space:pre-wrap;word-break:break-word}
.term-input-row{display:flex;gap:8px;align-items:center}
.term-input-row input{flex:1;min-width:0;background:var(--card);border:1px solid var(--line);color:var(--fg);border-radius:8px;padding:9px}
.term-input-row button:disabled,.term-head select:disabled{opacity:.45}
.term-err{margin-bottom:8px}
</style>
</head>
<body>
<header><b id="hdr">${esc(COPY.title)}</b><button id="termTab" class="hide">${esc(COPY.terminalTab)}</button><span id="status">${esc(COPY.waiting)}</span></header>
<main>
  <div id="view"></div>
  <section id="terminal" class="hide">
    <div class="term-head">
      <span class="term-state">${esc(COPY.terminalTitle)}</span>
      <select id="termSession" aria-label="${esc(COPY.terminalSessionLabel)}"></select>
      <span class="term-state" id="termState">${esc(COPY.terminalNoSession)}</span>
      <button id="termRefresh">${esc(COPY.terminalRefresh)}</button>
    </div>
    <pre id="termOutput" class="term-out" aria-live="polite"></pre>
    <div id="termHint" class="term-hint"></div>
    <div id="termErr" class="err term-err hide"></div>
    <div class="term-input-row">
      <input id="termInput" placeholder="${esc(COPY.terminalInputPlaceholder)}" autocomplete="off" disabled>
      <button class="primary" id="termSend" disabled>${esc(COPY.terminalSend)}</button>
      <button id="termInterrupt" disabled>${esc(COPY.terminalInterrupt)}</button>
    </div>
  </section>
</main>
<footer class="hide" id="bar">
  <input id="box" placeholder="${esc(COPY.inputPlaceholder)}" autocomplete="off">
  <button class="primary" id="send">${esc(COPY.send)}</button>
</footer>
<script>
(function(){
var COPY=${JSON.stringify(COPY)};
var HB=${heartbeatMs};
// 原生 WebView 注入的 JS 接口（PcRemoteWebViewFactory 的 KhyRemote / khyosRemote /
// KhyRemoteBridge 及兼容别名）；浏览器页没有它，所有调用必须判空。
var BRIDGE_NAMES=['KhyRemote','khyosRemote','KhyRemoteBridge','khyosPcRemote','khyPcRemote','khyPcRemoteBridge','KhyPcRemote','KhyosPcRemote','__khyPcRemote','__khyosPcRemote','khyosPcRemoteBridge'];
var ws=null,token='',role=null,seq=0,events=0,paired=false,fatal=false;
var attempt=0,MAX_ATTEMPT=20;
var view=document.getElementById('view'),bar=document.getElementById('bar'),box=document.getElementById('box');
var statusEl=document.getElementById('status');
function byId(id){try{return document.getElementById(id)}catch(e){return null}}
var termTabEl=byId('termTab'),termPanelEl=byId('terminal'),termSelectEl=byId('termSession');
var termStateEl=byId('termState'),termRefreshEl=byId('termRefresh'),termOutputEl=byId('termOutput');
var termHintEl=byId('termHint'),termErrEl=byId('termErr'),termInputEl=byId('termInput');
var termSendEl=byId('termSend'),termInterruptEl=byId('termInterrupt');
// F-10 终端面板状态：available/writeGranted 只来自桌面端 bootstrap 与 terminal:state，
// 页面自己绝不推断写入授权。
var termSt={known:false,available:false,writeGranted:false,open:false,subscribed:'',sessions:[],chunks:[],stateText:'',lastError:'',maxInputChars:4096,ended:false,unknownState:''};
function st(t){statusEl.textContent=t}
function el(tag,cls,txt){var n=document.createElement(tag);if(cls)n.className=cls;if(txt!=null)n.textContent=txt;return n}
function esc(s){return String(s==null?'':s)}
function clear(){while(view.firstChild)view.removeChild(view.firstChild)}
function setHidden(node,hidden){
  if(!node)return;
  try{
    if(node.style)node.style.display=hidden?'none':'';
    if(node.classList){
      if(hidden)node.classList.add('hide');else node.classList.remove('hide');
    }else{
      var c=String(node.className||'');
      c=hidden?(c+' hide').trim():c.replace(/(^|\\s)hide(?=\\s|$)/g,'').trim();
      node.className=c;
    }
  }catch(e){}
}
function setDisabled(node,disabled){if(!node)return;try{node.disabled=Boolean(disabled)}catch(e){}}
function setText(node,text){if(!node)return;try{node.textContent=String(text==null?'':text)}catch(e){}}
function clearChildren(node){
  if(!node)return;
  try{while(node.firstChild)node.removeChild(node.firstChild)}catch(e){try{node.textContent=''}catch(x){}}
}
function replaceAll(text, map){var out=String(text==null?'':text);for(var k in map){out=out.split('{'+k+'}').join(String(map[k]))}return out}
function bridgeObj(){
  try{
    for(var i=0;i<BRIDGE_NAMES.length;i++){
      var b=window[BRIDGE_NAMES[i]];
      if(b&&(typeof b==='object'||typeof b==='function'))return b;
    }
  }catch(e){}
  return null;
}
function bridgeCall(method,arg){
  // 桥对象可缺、方法可缺、调用可抛（旧版注入/浏览器）：一律判空，绝不因桥异常打断页面。
  try{
    var b=bridgeObj();
    if(!b)return undefined;
    var fn=b[method];
    if(typeof fn!=='function')return undefined;
    return arg===undefined?fn.call(b):fn.call(b,arg);
  }catch(e){return undefined}
}
function reportState(phase,extra){
  // 上送不含 token、不含配对码；只带 origin+pathname 供原生侧核对来源。
  var payload={state:phase,role:role||null,tokenPresent:Boolean(token),url:(location.origin||'')+(location.pathname||'')};
  if(paired||termSt.known){
    payload.terminalKnown=Boolean(termSt.known);
    payload.terminalAvailable=Boolean(termSt.available);
    payload.terminalWriteGranted=Boolean(termSt.writeGranted);
    payload.terminalOpen=Boolean(termSt.open);
    if(termSt.subscribed)payload.terminalSessionId=termSt.subscribed;
  }
  if(extra){for(var k in extra){if(Object.prototype.hasOwnProperty.call(extra,k))payload[k]=extra[k]}}
  bridgeCall('reportState',JSON.stringify(payload));
}
function readStoredToken(){
  if(bridgeObj()){
    var t=bridgeCall('getStoredToken');
    return typeof t==='string'?t.trim():'';
  }
  try{return sessionStorage.getItem('khywr.token')||''}catch(e){return ''}
}
function persistToken(t, roleValue){
  if(!t)return;
  token=String(t);
  // Kotlin JsBridge.storeToken(String) 接受单个 JSON 串（token/role/savedAtMs），
  // 这样 composite role 不会退成 viewer；旧桥只认真实 token 时也兼容解析失败回落。
  var payload=JSON.stringify({token:token,role:roleValue||'viewer',savedAtMs:Date.now()});
  bridgeCall('storeToken',payload);
  try{sessionStorage.setItem('khywr.token',token)}catch(e){}
}
function dropToken(){
  token='';
  bridgeCall('clearToken');
  try{sessionStorage.removeItem('khywr.token')}catch(e){}
}
function pairCode(){var m=/[?&]p=([A-Za-z0-9]+)/.exec(location.hash.slice(1)||location.hash);if(m)return m[1].toUpperCase();var h=location.hash.replace(/^#/,'');var q=/p=([A-Za-z0-9]+)/.exec(h);return q?q[1].toUpperCase():''}
function deviceName(){var ua=navigator.userAgent;var m=/((?:iPhone|iPad|Android|HarmonyOS|Macintosh|Windows)[^;)]*)/i.exec(ua);return (m?m[1]:'手机').slice(0,48)}
function send(o){if(ws&&ws.readyState===1){o.requestId=o.requestId||('r'+(++seq));ws.send(JSON.stringify(o));return true}return false}
function showError(msg,keepView){
  if(!keepView)clear();
  view.appendChild(el('div','err',msg));
}
function connect(){
  if(fatal)return;
  var proto=location.protocol==='https:'?'wss:':'ws:';
  var pc=pairCode();
  if(!token&&!pc){
    fatal=true;
    st(COPY.stopped);
    showError(COPY.unauthorized);
    reportState('unauthorized',{code:'UNAUTHORIZED',message:COPY.unauthorized,needsRescan:true});
    return;
  }
  var text=COPY.connecting.replace('{url}',location.host).replace('{attempt}',attempt+1).replace('{max}',MAX_ATTEMPT);
  st(text);
  reportState(attempt>0?'reconnecting':'connecting',{attempt:attempt+1,max:MAX_ATTEMPT,detail:text});
  ws=new WebSocket(proto+'//'+location.host+'/r/ws');
  ws.onopen=function(){
    attempt=0;
    var p={khy_type:'khy_bootstrap_request',theme:matchMedia('(prefers-color-scheme: light)').matches?'light':'dark',deviceInfo:{name:deviceName(),ua:navigator.userAgent.slice(0,160)}};
    // 优先已存 token；没有 token 才用链接里的 #p= 配对码。
    if(token){p.token=token}
    else{
      p.pairCode=pc;
      var pend=COPY.pairPending.replace('{name}',deviceName());
      reportState('pair_pending',{message:pend});
    }
    send(p);
  };
  ws.onmessage=function(e){var m;try{m=JSON.parse(e.data)}catch(x){return};handle(m)};
  ws.onclose=function(){
    if(fatal)return;
    if(attempt++>=MAX_ATTEMPT){
      var msg=COPY.offline.replace('{url}',location.host).replace('{attempt}',MAX_ATTEMPT).replace('{max}',MAX_ATTEMPT);
      st(COPY.stopped);
      showError(msg);
      reportState('offline',{code:'OFFLINE',message:msg,needsRescan:true});
      return;
    }
    var rtext=COPY.reconnecting.replace('{attempt}',attempt).replace('{max}',MAX_ATTEMPT);
    st(rtext);
    reportState('reconnecting',{attempt:attempt,max:MAX_ATTEMPT,detail:rtext});
    setTimeout(connect,Math.min(1000*attempt,8000));
  };
}
setInterval(function(){send({khy_type:'khy_heartbeat',client_ts:Date.now()})},HB);
function handle(m){
  if(m.type==='khy_error'){
    var code=m.code||'ERROR';
    var msg=m.message||COPY.genericError.replace('{code}',code);
    var authFailed=(code==='SESSION_EXPIRED'||code==='SESSION_NOT_FOUND'||code==='UNAUTHORIZED');
    if(authFailed||code==='KICKED'){
      fatal=true;
      dropToken();
      st(COPY.stopped);
      showError(msg);
      reportState(authFailed?(code==='UNAUTHORIZED'?'unauthorized':'expired'):'expired',{code:code,message:msg,needsRescan:true});
      try{if(ws)ws.close()}catch(e){}
      return;
    }
    if(code==='SESSION_CONFLICT'){
      fatal=true;
      st(COPY.stopped);
      showError(msg||COPY.conflict);
      reportState('error',{code:code,message:msg||COPY.conflict,needsRescan:true});
      return;
    }
    // 动作级错误（viewer 发消息 FORBIDDEN 等）保持连接，把「为什么不能操作」留在页面上。
    showError(msg,true);
    if(termSt.open)showTermError(msg);
    if(paired){
      if(code==='FORBIDDEN'){
        if(role!=='operator'){box.disabled=true;box.placeholder=COPY.sendDisabledHint;setDisabled(document.getElementById('send'),true)}
        if(/终端/.test(String(msg||''))){termSt.writeGranted=false;applyTerminalPolicy()}
      }
      reportState('active',{code:code,message:msg,role:role});
    }else{
      reportState('error',{code:code,message:msg});
    }
    return;
  }
  if(m.type==='khy_pair_pending'){
    var pt=COPY.pairPending.replace('{name}',deviceName());
    st(pt);
    reportState('pair_pending',{message:pt});
    return;
  }
  if(m.type==='khy_bootstrap_response'){
    if(!m.ok)return;
    paired=true;
    role=m.result&&m.result.role;
    // 终端能力与写入授权只认桌面端下发；字段缺失按「不支持」明确提示，不假装可用。
    var tr=m.result&&m.result.terminal;
    if(tr&&typeof tr==='object'){
      termSt.known=true;
      termSt.available=Boolean(tr.available);
      termSt.writeGranted=(typeof tr.writeGranted==='boolean')?tr.writeGranted:(m.result.allowWrite===true);
      if(typeof tr.maxInputChars==='number'&&tr.maxInputChars>0)termSt.maxInputChars=Math.floor(tr.maxInputChars);
    }else{
      termSt.known=false;
      termSt.available=false;
      termSt.writeGranted=(m.result&&m.result.allowWrite===true);
    }
    var issued=m.result&&m.result.token;
    if(issued)persistToken(issued,role);
    setHidden(termTabEl,false);
    renderTermSessions();
    applyTerminalPolicy();
    var activeText=COPY.active.replace('{role}',role||'-').replace('{count}',events);
    st(activeText);
    bar.classList.remove('hide');
    if(role!=='operator'){box.disabled=true;box.placeholder=COPY.sendDisabledHint;setDisabled(document.getElementById('send'),true)}
    reportState('active',{detail:activeText,role:role||null});
    // bootstrap 只带工作区，任务列表另发一帧（与桌面端同一 RPC，避免两条真源）。
    send({khy_type:'khy_task_list_request'});return;
  }
  if(m.type==='khy_task_list_response'){showTasks(m.result);return}
  if(m.type==='khy_session_messages_response'){showSession(m.result);return}
  if(m.type==='khy_stream'){onStream(m.event);return}
  if(m.type==='khy_control_request'){onControl(m);return}
  if(m.type==='khy_terminal_state'){onTerminalState(m);return}
  if(m.type==='khy_terminal_output'){onTerminalOutput(m);return}
  if(m.type==='khy_terminal_event'){onTerminalEvent(m);return}
  if(m.type==='khy_session_event'){onSessionEvent(m);return}
}
function showTasks(list){
  termSt.sessions=Array.isArray(list)?list:[];
  renderTermSessions();
  clear();var head=el('div','row');head.appendChild(el('b',null,COPY.tasks));
  var back=el('button',null,COPY.backToTasks);back.style.marginLeft='8px';back.onclick=function(){send({khy_type:'khy_task_list_request'})};
  head.appendChild(back);view.appendChild(head);
  if(!list||!list.length){
    view.appendChild(el('div','row',COPY.noTasks));
    if(termSt.open)autoSubscribeTerminal();
    return;
  }
  list.forEach(function(t){
    var r=el('div','row');
    // 会话真源的 title 常是 '(untitled)'，人话在 firstUserMessage —— 与桌面侧栏同一回退顺序。
    var label=(t.title&&t.title!=='(untitled)')?t.title:(t.firstUserMessage||t.sessionId||'未命名任务');
    var b=el('button','primary',String(label).slice(0,60));
    b.onclick=function(){window.__sid=t.sessionId;send({khy_type:'khy_session_messages_request',sessionId:t.sessionId})};
    r.appendChild(b);r.appendChild(el('small',null,(t.updatedAt?new Date(t.updatedAt).toLocaleString():'')+' · '+(t.sessionId||'')));
    view.appendChild(r);
  });
  if(termSt.open)autoSubscribeTerminal();
}
function showSession(s){
  clear();if(!s)return;
  (s.messages||[]).forEach(function(msg){
    var txt=typeof msg.content==='string'?msg.content:(msg.content&&msg.content.text)||JSON.stringify(msg.content||'');
    view.appendChild(el('div','msg '+(msg.role==='user'?'user':''),(msg.role==='user'?'我：':'AI：')+txt));
  });
  var live=el('div','msg');live.id='live';view.appendChild(live);
}
function onStream(ev){
  events++;var live=document.getElementById('live');
  if(!live){clear();live=el('div','msg');live.id='live';view.appendChild(live)}
  if(ev.kind==='chunk'){live.textContent+=ev.text||''}
  else if(ev.kind==='tool_call'){view.appendChild(el('div','msg tool',COPY.toolCall.replace('{name}',ev.tool||'?')));view.appendChild(live)}
  else if(ev.kind==='tool_result'){
    // ok 一直就在帧里，只是从没被消费 —— 失败与成功在手机上长得一模一样。
    // elapsed / preview 是桌面端后补的（[DESIGN-ARCH-225] G6），缺省时静默降级，
    // 不许因为字段不在就把整行渲染崩掉。
    var ok=ev.ok!==false;
    var ms=(typeof ev.elapsed==='number'&&ev.elapsed>=0)?(' '+Math.round(ev.elapsed)+'ms'):'';
    var line=ok
      ?(ms?COPY.toolResultOk:COPY.toolResultNoMs).replace('{name}',esc(ev.tool||'?')).replace('{ms}',ms.trim())
      :(ms?COPY.toolResultFail:COPY.toolResultFailNoMs).replace('{name}',esc(ev.tool||'?')).replace('{ms}',ms.trim());
    var row=el('div','msg tool'+(ok?'':' fail'),line);
    if(ev.preview){var p=el('small',null,esc(ev.preview));row.appendChild(p)}
    view.appendChild(row);view.appendChild(live)
  }
  else if(ev.kind==='end'){
    // 新任务的第一轮由桌面 host 铸会话 id：认领它，下一条消息才续在同一会话上。
    if(ev.sessionId)window.__sid=ev.sessionId;
    document.getElementById('status').textContent=COPY.active.replace('{role}',role||'-').replace('{count}',events)
  }
}
function onControl(m){
  var r=el('div','row');r.appendChild(el('b',null,COPY.controlTitle));
  r.appendChild(el('small',null,(m.request&&(m.request.tool_name||m.request.toolName)||'工具')+' · '+JSON.stringify((m.request&&m.request.input)||{}).slice(0,180)));
  var ok=el('button','primary',COPY.approve),no=el('button',null,COPY.deny);
  ok.onclick=function(){send({khy_type:'khy_control_response',requestId:m.requestId,response:{behavior:'allow'}});r.remove()};
  no.onclick=function(){send({khy_type:'khy_control_response',requestId:m.requestId,response:{behavior:'deny'}});r.remove()};
  r.appendChild(ok);r.appendChild(no);view.appendChild(r);
}

// ── F-10 终端/会话流面板 ─────────────────────────────────────────
function showTermError(msg){
  termSt.lastError=String(msg==null?'':msg);
  setText(termErrEl,termSt.lastError);
  setHidden(termErrEl,false);
}
function clearTermError(){
  termSt.lastError='';
  setText(termErrEl,'');
  setHidden(termErrEl,true);
}
function termCanWrite(){
  return Boolean(paired&&role==='operator'&&termSt.available&&termSt.writeGranted&&termSt.subscribed&&!termSt.ended&&!termSt.unknownState);
}
function termPolicyHint(){
  if(!paired)return COPY.waiting;
  if(!termSt.known||!termSt.available)return COPY.terminalUnsupportedHint;
  if(termSt.unknownState)return replaceAll(COPY.terminalUnknownState,{state:termSt.unknownState});
  if(termSt.ended)return COPY.terminalEndedHint;
  if(role!=='operator')return COPY.terminalViewerHint;
  if(!termSt.writeGranted)return COPY.terminalNoGrantHint;
  if(!termSt.subscribed)return COPY.terminalNotReadyHint;
  return '';
}
function applyTerminalPolicy(){
  var can=termCanWrite();
  setDisabled(termInputEl,!can);
  setDisabled(termSendEl,!can);
  setDisabled(termInterruptEl,!can);
  var hint=termPolicyHint();
  setText(termHintEl,hint||termSt.stateText||'');
}
function sessionTitle(t){
  if(!t)return '未命名任务';
  var label=(t.title&&t.title!=='(untitled)')?t.title:(t.firstUserMessage||t.sessionId||'未命名任务');
  return String(label).slice(0,60);
}
function renderTermSessions(){
  if(!termSelectEl)return;
  clearChildren(termSelectEl);
  var list=Array.isArray(termSt.sessions)?termSt.sessions:[];
  if(!list.length){
    var o=document.createElement('option');
    o.value='';o.textContent=COPY.terminalNoSession;
    termSelectEl.appendChild(o);
    return;
  }
  list.forEach(function(t){
    if(!t||!t.sessionId)return;
    var opt=document.createElement('option');
    opt.value=String(t.sessionId);
    opt.textContent=sessionTitle(t)+' · '+String(t.sessionId);
    termSelectEl.appendChild(opt);
  });
  var preferred=termSt.subscribed||window.__sid||'';
  var found=preferred&&list.some(function(t){return t&&String(t.sessionId)===String(preferred)});
  if(found){try{termSelectEl.value=String(preferred)}catch(e){}}
  else if(list[0]){try{termSelectEl.value=String(list[0].sessionId)}catch(e){}}
}
function currentTermSession(){
  var v='';
  try{if(termSelectEl&&termSelectEl.value)v=String(termSelectEl.value)}catch(e){}
  if(!v&&window.__sid)v=String(window.__sid);
  if(!v&&termSt.sessions&&termSt.sessions[0]&&termSt.sessions[0].sessionId)v=String(termSt.sessions[0].sessionId);
  if(v===COPY.terminalNoSession)v='';
  return v;
}
function subscribeTerminal(sessionId){
  var sid=String(sessionId||'').trim();
  if(!sid){showTermError(COPY.terminalChooseSession);return}
  if(termSt.known&&!termSt.available){showTermError(COPY.terminalUnsupportedHint);applyTerminalPolicy();return}
  if(termSt.subscribed&&termSt.subscribed!==sid)unsubscribeTerminal(termSt.subscribed);
  termSt.subscribed=sid;
  termSt.ended=false;
  termSt.unknownState='';
  termSt.chunks=[];
  setText(termOutputEl,'');
  clearTermError();
  termSt.stateText=replaceAll(COPY.terminalSubscribing,{id:sid});
  setText(termStateEl,termSt.stateText);
  applyTerminalPolicy();
  if(!send({khy_type:'khy_terminal_subscribe_request',sessionId:sid})){
    termSt.subscribed='';
    showTermError(COPY.terminalSendOffline);
    applyTerminalPolicy();
    return;
  }
  if(paired)reportState('active',{role:role||null});
}
function unsubscribeTerminal(sessionId){
  var sid=String(sessionId||'').trim();
  if(!sid)return;
  if(termSt.subscribed===sid)termSt.subscribed='';
  termSt.chunks=[];
  setText(termOutputEl,'');
  send({khy_type:'khy_terminal_unsubscribe_request',sessionId:sid});
  termSt.stateText=replaceAll(COPY.terminalUnsubscribed,{id:sid});
  setText(termStateEl,termSt.stateText);
  applyTerminalPolicy();
  if(paired)reportState('active',{role:role||null});
}
function autoSubscribeTerminal(){
  if(!termSt.open||termSt.subscribed||termSt.ended)return;
  var sid=currentTermSession();
  if(sid)subscribeTerminal(sid);
  else showTermError(COPY.terminalChooseSession);
}
function toggleTerminal(forceOpen){
  var next=(typeof forceOpen==='boolean')?forceOpen:!termSt.open;
  termSt.open=next;
  setHidden(view,next);
  setHidden(termPanelEl,!next);
  setHidden(bar,next||!paired);
  setText(termTabEl,next?COPY.terminalBack:COPY.terminalTab);
  if(next){
    if(!termSt.sessions.length)send({khy_type:'khy_task_list_request'});
    renderTermSessions();
    autoSubscribeTerminal();
  }else if(termSt.subscribed){
    unsubscribeTerminal(termSt.subscribed);
  }
  applyTerminalPolicy();
  if(paired)reportState('active',{role:role||null});
}
function appendTermOutput(text){
  var chunk=String(text==null?'':text);
  termSt.chunks.push(chunk);
  if(termSt.chunks.length>500)termSt.chunks.shift();
  var joined=termSt.chunks.join('');
  if(joined.length>200000)joined=joined.slice(-200000);
  setText(termOutputEl,joined);
  try{termOutputEl.scrollTop=termOutputEl.scrollHeight}catch(e){}
}
function onTerminalOutput(m){
  if(!m)return;
  var sid=m.sessionId?String(m.sessionId):'';
  // 服务端多路复用订阅：只渲染当前选中会话，其他会话输出丢弃不串台。
  if(sid&&termSt.subscribed&&sid!==termSt.subscribed)return;
  if(!termSt.subscribed)return;
  var text=String(m.text==null?'':m.text);
  if(m.truncated)text+=String.fromCharCode(10)+COPY.terminalOutputTruncated;
  appendTermOutput(text);
}
function onTerminalState(m){
  if(!m)return;
  var sid=m.sessionId?String(m.sessionId):'';
  var incoming=null;
  if(typeof m.writeGranted==='boolean')incoming=m.writeGranted;
  else if(typeof m.allowWrite==='boolean')incoming=m.allowWrite;
  if(incoming!==null&&(!sid||!termSt.subscribed||sid===termSt.subscribed))termSt.writeGranted=incoming;
  var state=String(m.state||'').trim();
  if(!state){
    showTermError(replaceAll(COPY.terminalUnknownState,{state:'（空）'}));
    applyTerminalPolicy();
    return;
  }
  if(state==='grant'){
    if(sid&&termSt.subscribed&&sid!==termSt.subscribed){applyTerminalPolicy();return}
    termSt.unknownState='';
    if(termSt.writeGranted&&termSt.lastError&&termSt.lastError.indexOf('FORBIDDEN')>=0)clearTermError();
    var gsid=termSt.subscribed||sid||'-';
    termSt.stateText=replaceAll(COPY.terminalSubscribed,{id:gsid,mode:termSt.writeGranted?COPY.terminalWritable:COPY.terminalReadonly,count:termSt.chunks.length});
    setText(termStateEl,termSt.stateText);
    applyTerminalPolicy();
    if(paired)reportState('active',{role:role||null});
    return;
  }
  if(state==='subscribed'){
    termSt.known=true;
    termSt.available=true;
    if(sid)termSt.subscribed=sid;
    termSt.ended=false;
    termSt.unknownState='';
    var modeLabel=(role==='operator'&&termSt.writeGranted)?COPY.terminalWritable:COPY.terminalReadonly;
    termSt.stateText=replaceAll(COPY.terminalSubscribed,{id:termSt.subscribed||sid||'-',mode:modeLabel,count:termSt.chunks.length});
    setText(termStateEl,termSt.stateText);
    clearTermError();
    applyTerminalPolicy();
    if(paired)reportState('active',{role:role||null});
    return;
  }
  if(state==='unsubscribed'){
    termSt.unknownState='';
    if(sid&&termSt.subscribed===sid){termSt.subscribed='';termSt.chunks=[];setText(termOutputEl,'')}
    termSt.stateText=replaceAll(COPY.terminalUnsubscribed,{id:sid||'-'});
    setText(termStateEl,termSt.stateText);
    clearTermError();
    applyTerminalPolicy();
    if(paired)reportState('active',{role:role||null});
    return;
  }
  if(state==='running'||state==='exited'||state==='closed'){
    termSt.unknownState='';
    termSt.ended=(state==='exited'||state==='closed');
    termSt.stateText='会话状态：'+state+(termSt.ended?' · 已结束':'');
    setText(termStateEl,termSt.stateText);
    clearTermError();
    applyTerminalPolicy();
    if(paired)reportState('active',{role:role||null});
    return;
  }
  // 未识别的状态必须显式说出「不知道它是什么、当前不能据此判断输入权限」，不静默假装可用。
  termSt.unknownState=state;
  var detail=m.message?(' · '+String(m.message)):'';
  if(m.code)detail=' · '+String(m.code)+detail;
  showTermError(replaceAll(COPY.terminalUnknownState,{state:state})+detail);
  termSt.stateText='状态：'+state;
  setText(termStateEl,termSt.stateText);
  applyTerminalPolicy();
  if(paired)reportState('active',{role:role||null});
}
function onTerminalEvent(m){
  if(!m)return;
  if(m.ok===false){
    var code=m.code||'ERROR';
    showTermError(replaceAll(COPY.terminalSendFailed,{code:code,message:m.message||'桌面端未接受本次终端操作'}));
    return;
  }
  var kind=String(m.kind||'');
  if(kind==='input_ack'){
    clearTermError();
    termSt.stateText='输入已送达 · 会话 '+(m.sessionId||termSt.subscribed||'-')+'（等待终端回显）';
    setText(termStateEl,termSt.stateText);
    applyTerminalPolicy();
    return;
  }
  if(kind==='interrupt_ack'){
    clearTermError();
    termSt.stateText=replaceAll(COPY.terminalInterruptSent,{id:m.sessionId||termSt.subscribed||'-'});
    setText(termStateEl,termSt.stateText);
    applyTerminalPolicy();
    return;
  }
  showTermError(replaceAll(COPY.terminalEventUnknown,{kind:kind||'unknown'}));
}
function onSessionEvent(m){
  if(!m||!m.event)return;
  var sid=m.sessionId?String(m.sessionId):'';
  if(sid&&termSt.subscribed&&sid!==termSt.subscribed)return;
  var ev=m.event;
  var kind=String(ev.kind||'');
  if(kind==='terminal_output'||kind==='terminal:output'){
    onTerminalOutput({sessionId:sid,text:ev.text,stream:ev.stream,timestamp:ev.timestamp,truncated:ev.truncated});
    return;
  }
  if(kind==='terminal_state'||kind==='terminal:state'){
    onTerminalState({sessionId:sid||ev.sessionId,state:ev.state,mode:ev.mode,seq:ev.seq,code:ev.code,message:ev.message,writeGranted:ev.writeGranted,allowWrite:ev.allowWrite});
    return;
  }
  if(!termSt.open)return;
  showTermError(replaceAll(COPY.terminalEventUnknown,{kind:kind||'unknown'}));
}
function submitTermInput(){
  if(!termCanWrite()){
    showTermError(termPolicyHint()||COPY.terminalNotReadyHint);
    applyTerminalPolicy();
    return;
  }
  var sid=termSt.subscribed||currentTermSession();
  if(!sid){showTermError(COPY.terminalChooseSession);return}
  var raw=termInputEl?String(termInputEl.value||''):'';
  if(!raw){showTermError(COPY.terminalInputEmpty);return}
  var max=Number(termSt.maxInputChars)>0?Number(termSt.maxInputChars):4096;
  if(raw.length>max){showTermError(replaceAll(COPY.terminalInputTooLong,{max:max,len:raw.length}));return}
  if(!send({khy_type:'khy_terminal_input_request',sessionId:sid,text:raw})){
    showTermError(COPY.terminalSendOffline);
    return;
  }
  try{if(termInputEl)termInputEl.value=''}catch(e){}
  clearTermError();
  termSt.stateText='已发送输入 · 等待终端回显（会话 '+sid+'）';
  setText(termStateEl,termSt.stateText);
  applyTerminalPolicy();
}
function sendTermInterrupt(){
  if(!termCanWrite()){
    showTermError(termPolicyHint()||COPY.terminalNotReadyHint);
    applyTerminalPolicy();
    return;
  }
  var sid=termSt.subscribed;
  if(!sid){showTermError(COPY.terminalChooseSession);return}
  if(!send({khy_type:'khy_terminal_interrupt_request',sessionId:sid})){
    showTermError(COPY.terminalSendOffline);
    return;
  }
  clearTermError();
  termSt.stateText=replaceAll(COPY.terminalInterruptSent,{id:sid});
  setText(termStateEl,termSt.stateText);
  applyTerminalPolicy();
}
if(termTabEl)termTabEl.onclick=function(){toggleTerminal()};
if(termRefreshEl)termRefreshEl.onclick=function(){if(paired)send({khy_type:'khy_task_list_request'})};
if(termSelectEl)termSelectEl.onchange=function(){var sid=currentTermSession();if(sid)subscribeTerminal(sid)};
if(termSendEl)termSendEl.onclick=submitTermInput;
if(termInterruptEl)termInterruptEl.onclick=sendTermInterrupt;
if(termInputEl)termInputEl.onkeydown=function(e){if(e.key==='Enter'){e.preventDefault();submitTermInput()}};
applyTerminalPolicy();

document.getElementById('send').onclick=function(){
  var v=box.value.trim();if(!v)return;
  box.value='';
  view.appendChild(el('div','msg user','我：'+v));
  st(COPY.sending);
  send({khy_type:'khy_session_send_request',sessionId:(window.__sid||undefined),text:v});
};
box.onkeydown=function(e){if(e.key==='Enter'){e.preventDefault();document.getElementById('send').click()}};
// 首屏：优先原生安全存储里的 token；没有才读 #p=（不把已消费配对码写进本地存储）。
token=readStoredToken()||'';
connect();
})();
</script>
</body>
</html>`;
}

module.exports = { renderMobilePage, COPY };
