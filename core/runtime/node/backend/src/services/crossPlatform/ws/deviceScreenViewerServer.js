'use strict';

/**
 * deviceScreenViewerServer.js — F-07/F-08 PC 本机 Web 查看器。
 *
 * 只绑 127.0.0.1（不监听局域网，也不需要 token 进 URL——那正是 StepLink 的
 * 安全短板）；页面与 WebSocket 同源，upgrade 时校验 Origin，拒绝跨站页面
 * 借用户浏览器连本机端口。屏幕帧直接转发 KHYB 二进制（不 base64），H.264
 * 走浏览器 WebCodecs 解码，MJPEG 走 Blob URL；反向控制必须由用户显式点击
 * 「申请控制权限」进入 operator 会话，且最终由 deviceRemoteControlService
 * 与手机端开关双重授权。
 */

const http = require('http');
const { WebSocketServer } = require('ws');
const {
  DEVICE_SCREEN_VIEWER_PORT,
} = require('../../../constants/serviceDefaults');

const VIEWER_PAGE = [
  '<!doctype html>',
  '<html lang="zh-CN"><head><meta charset="utf-8" />',
  '<meta name="viewport" content="width=device-width, initial-scale=1" />',
  '<title>khy 手机屏幕镜像 · 反向控制</title>',
  '<style>',
  'body{margin:0;background:#0d1114;color:#e6edf3;font:14px/1.5 system-ui,"Segoe UI",sans-serif;display:flex;flex-direction:column;height:100vh}',
  'header{display:flex;gap:8px;align-items:center;padding:8px 12px;background:#11181d;border-bottom:1px solid #22303a;flex-wrap:wrap}',
  'select,button,input{background:#172129;color:#e6edf3;border:1px solid #2d3e4a;border-radius:6px;padding:5px 8px}',
  'button{cursor:pointer}button:disabled{opacity:.45;cursor:not-allowed}',
  'main{flex:1;display:flex;min-height:0}',
  '#stage{flex:1;display:flex;align-items:center;justify-content:center;background:#05080a;overflow:hidden;min-width:0}',
  '#screen{max-width:100%;max-height:100%;object-fit:contain;cursor:crosshair;touch-action:none;display:none}',
  '#canvas{max-width:100%;max-height:100%;object-fit:contain;display:none;background:#000}',
  '#empty{color:#7d8b96;padding:24px;text-align:center}',
  'aside{width:260px;padding:10px 12px;border-left:1px solid #22303a;display:flex;flex-direction:column;gap:8px;overflow:auto}',
  '.row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}',
  '.hint{color:#8a99a5;font-size:12px}',
  '#status{font-size:12px;color:#9fb1bd;white-space:pre-wrap;word-break:break-word}',
  '#error{color:#ff9b9b;font-size:12px;white-space:pre-wrap}',
  'label.ck{display:flex;gap:6px;align-items:center;color:#c7d3dc}',
  '</style></head><body>',
  '<header>',
  '<strong>手机屏幕镜像</strong>',
  '<select id="device"></select>',
  '<select id="format"><option value="mjpeg">MJPEG（兼容）</option><option value="h264">H.264</option></select>',
  '<button id="startBtn">开始查看手机屏幕</button>',
  '<button id="stopBtn" disabled>停止查看</button>',
  '<span id="stat" class="hint"></span>',
  '</header>',
  '<main><div id="stage"><div id="empty">尚未查看手机屏幕：点击「开始查看手机屏幕」。</div><img id="screen" alt="phone screen" /><canvas id="canvas"></canvas></div>',
  '<aside>',
  '<div class="row"><label class="ck"><input type="checkbox" id="operatorCk" /> operator 操作权限</label></div>',
  '<div class="row"><button id="ctlStart" disabled>申请控制权限</button><button id="ctlStop" disabled>结束控制</button></div>',
  '<div class="hint">点击画面发送轻点；按住拖动发送滑动；右键发送长按；滚轮发送滚动。</div>',
  '<div class="row"><input id="textInput" placeholder="要输入的文本" style="flex:1" /><button id="sendText" disabled>发送文本</button></div>',
  '<div class="row"><button id="keyBack" disabled>返回</button><button id="keyHome" disabled>主页</button><button id="keyRecents" disabled>最近任务</button></div>',
  '<div id="status">状态：空闲</div>',
  '<div id="error"></div>',
  '</aside></main>',
  '<script>',
  '(function(){',
  'var ws=null,seq=0,curSession=null,ctlSession=null,streamFormat="mjpeg",imgUrl=null;',
  'var frameTimes=[],decoder=null,decodeQueue=[],lastKeyConfig=null;',
  'var screenEl=document.getElementById("screen"),canvas=document.getElementById("canvas"),ctx=canvas.getContext("2d");',
  'var emptyEl=document.getElementById("empty"),statusEl=document.getElementById("status"),errorEl=document.getElementById("error"),statEl=document.getElementById("stat");',
  'function setStatus(t){statusEl.textContent="状态："+t;}',
  'function setError(t){errorEl.textContent=t||"";}',
  'function setControls(on){document.getElementById("ctlStart").disabled=!on||!document.getElementById("operatorCk").checked;document.getElementById("ctlStop").disabled=!ctlSession;',
  '  var can=on&&!!ctlSession;["sendText","keyBack","keyHome","keyRecents"].forEach(function(id){document.getElementById(id).disabled=!can;});}',
  'function connect(){fetch("/api/devices").then(function(r){return r.json();}).then(function(m){if(m&&m.ok)renderDevices(m.devices||[]);}).catch(function(){});var proto=location.protocol==="https:"?"wss://":"ws://";ws=new WebSocket(proto+location.host+"/ws");',
  '  ws.binaryType="arraybuffer";',
  '  ws.onopen=function(){ws.send(JSON.stringify({type:"ping"}));setStatus("已连接本机查看器");};',
  '  ws.onclose=function(){setStatus("连接已断开");setControls(false);document.getElementById("stopBtn").disabled=true;};',
  '  ws.onerror=function(){setError("查看器连接失败：请确认电脑端 khy 服务仍在本机运行，然后刷新页面重试");};',
  '  ws.onmessage=function(ev){if(typeof ev.data==="string"){onJson(ev.data);}else{onBinary(new Uint8Array(ev.data));}};',
  '}',
  'function onJson(raw){var m;try{m=JSON.parse(raw);}catch(e){return;}',
  '  if(m.type==="view:state"){',
  '    if(m.ok===false){setError((m.code||"ERROR")+"："+(m.message||"查看失败"));setStatus("查看失败");return;}',
  '    curSession=m.sessionId||curSession;streamFormat=m.format||streamFormat;',
  '    setStatus("查看中 · "+streamFormat+" · "+(m.width||"?")+"x"+(m.height||"?")+" · "+(m.fps||"?")+"fps · "+m.state);',
  '    document.getElementById("startBtn").disabled=false;document.getElementById("stopBtn").disabled=false;setError("");setControls(true);',
  '  }else if(m.type==="control:state"){',
  '    if(m.ok===false){setError((m.code||"CONTROL_ERROR")+"："+(m.message||"申请控制权限失败"));setStatus("控制未开启");setControls(false);return;}',
  '    if(m.state==="stopped"){ctlSession=null;setControls(false);setStatus("控制已结束");}else{ctlSession=m.sessionId||ctlSession;setControls(true);setStatus("控制已授权（operator），可点击/滑动/输入");setError("");}',
  '  }else if(m.type==="input:ack"){',
  '    if(m.ok===false)setError((m.code||"INPUT_ERROR")+"："+(m.message||"控制指令失败"));',
  '  }else if(m.type==="error"){',
  '    setError((m.code||"ERROR")+"："+(m.message||"请求失败"));',
  '  }else if(m.type==="devices"){renderDevices(m.devices||[]);}',
  '}',
  'function renderDevices(list){var sel=document.getElementById("device");var cur=sel.value;sel.innerHTML="";',
  '  if(!list.length){var o=document.createElement("option");o.value="";o.textContent="（没有在线手机）";sel.appendChild(o);return;}',
  '  list.forEach(function(d){var o=document.createElement("option");o.value=d.deviceId;o.textContent=(d.deviceName||d.platform||"手机")+" · "+d.deviceId.slice(0,8);sel.appendChild(o);});',
  '  if(cur)sel.value=cur;',
  '}',
  'function onBinary(bytes){if(bytes.length<16)return;',
  '  var dv=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);',
  '  if(bytes[0]!==0x4b||bytes[1]!==0x48||bytes[2]!==0x59||bytes[3]!==0x42)return;',
  '  var kind=dv.getUint8(5),fseq=dv.getUint32(8),payload=bytes.subarray(16);',
  '  frameTimes.push(Date.now());while(frameTimes.length>30)frameTimes.shift();',
  '  var fps=0;if(frameTimes.length>1){fps=((frameTimes.length-1)*1000/(frameTimes[frameTimes.length-1]-frameTimes[0])).toFixed(1);}',
  '  statEl.textContent="帧 seq="+fseq+" · "+payload.length+"B · "+fps+"fps";',
  '  if(kind===1){showJpeg(payload);}else if(kind===2||kind===3){showH264(payload,kind===2);}',
  '}',
  'function showJpeg(payload){var blob=new Blob([payload],{type:"image/jpeg"});var u=URL.createObjectURL(blob);',
  '  if(imgUrl)URL.revokeObjectURL(imgUrl);imgUrl=u;screenEl.src=u;screenEl.style.display="block";canvas.style.display="none";emptyEl.style.display="none";',
  '}',
  'function ensureDecoder(){if(decoder)return;if(typeof VideoDecoder==="undefined"){setError("当前浏览器不支持 WebCodecs H.264 解码：请在地址栏改用 MJPEG 格式查看");return;}',
  '  decoder=new VideoDecoder({output:function(frame){canvas.width=frame.displayWidth;canvas.height=frame.displayHeight;ctx.drawImage(frame,0,0);canvas.style.display="block";screenEl.style.display="none";emptyEl.style.display="none";frame.close();},error:function(e){setError("H.264 解码失败："+e.message+"：请切换到 MJPEG 格式重试");}});',
  '  decoder.configure({codec:"avc1.42E01E",optimizeForLatency:true,avc:{format:"annexb"}});',
  '}',
  'function showH264(payload,key){ensureDecoder();if(!decoder||decoder.state!=="configured")return;',
  '  try{decoder.decode(new EncodedVideoChunk({type:key?"key":"delta",timestamp:performance.now()*1000,data:payload}));}catch(e){setError("H.264 送解码失败："+e.message+"：请切换 MJPEG 重试");}',
  '}',
  'function send(obj){if(ws&&ws.readyState===1){ws.send(JSON.stringify(obj));}else{setError("查看器未连接到本机服务：请刷新页面重试");}}',
  'function normCoords(ev){var r=screenEl.getBoundingClientRect();var iw=screenEl.naturalWidth||r.width,ih=screenEl.naturalHeight||r.height;',
  '  var scale=Math.min(r.width/iw,r.height/ih);var dw=iw*scale,dh=ih*scale;var ox=r.left+(r.width-dw)/2,oy=r.top+(r.height-dh)/2;',
  '  var x=(ev.clientX-ox)/dw,y=(ev.clientY-oy)/dh;return {x:Math.max(0,Math.min(1,x)),y:Math.max(0,Math.min(1,y))};}',
  'var dragStart=null;',
  'screenEl.addEventListener("mousedown",function(ev){dragStart=normCoords(ev);});',
  'screenEl.addEventListener("mouseup",function(ev){if(!dragStart)return;var end=normCoords(ev);var dx=end.x-dragStart.x,dy=end.y-dragStart.y;',
  '  if(Math.abs(dx)<0.02&&Math.abs(dy)<0.02){send({type:"input",kind:ev.button===2?"longpress":"tap",x:dragStart.x,y:dragStart.y,duration_ms:600});}',
  '  else{send({type:"input",kind:"swipe",x:dragStart.x,y:dragStart.y,x2:end.x,y2:end.y,duration_ms:250});}dragStart=null;});',
  'screenEl.addEventListener("contextmenu",function(ev){ev.preventDefault();});',
  'screenEl.addEventListener("wheel",function(ev){ev.preventDefault();var p=normCoords(ev);send({type:"input",kind:"scroll",x:p.x,y:p.y,delta_y:ev.deltaY>0?-1:1});},{passive:false});',
  'document.getElementById("sendText").onclick=function(){var t=document.getElementById("textInput").value;if(!t)return;send({type:"input",kind:"text",text:t});};',
  'document.getElementById("keyBack").onclick=function(){send({type:"input",kind:"back"});};',
  'document.getElementById("keyHome").onclick=function(){send({type:"input",kind:"home"});};',
  'document.getElementById("keyRecents").onclick=function(){send({type:"input",kind:"recents"});};',
  'document.getElementById("startBtn").onclick=function(){setError("");var format=document.getElementById("format").value;',
  '  send({type:"view:start",deviceId:document.getElementById("device").value,format:format,fps:10,quality:70});setStatus("正在请求手机屏幕串流…");};',
  'document.getElementById("stopBtn").onclick=function(){send({type:"view:stop"});curSession=null;setStatus("已停止查看");document.getElementById("stopBtn").disabled=true;setControls(false);screenEl.style.display="none";canvas.style.display="none";emptyEl.style.display="block";emptyEl.textContent="查看已停止。";};',
  'document.getElementById("operatorCk").onchange=function(){setControls(!!curSession);};',
  'document.getElementById("ctlStart").onclick=function(){if(!document.getElementById("operatorCk").checked){setError("请先勾选 operator 操作权限确认后再申请控制");return;}send({type:"control:start"});setStatus("正在请求控制授权…");};',
  'document.getElementById("ctlStop").onclick=function(){send({type:"control:stop"});};',
  'connect();',
  '})();',
  '</script></body></html>',
].join('\n');

function createDeviceScreenViewerServer(opts = {}) {
  const port = opts.port === 0 ? 0 : (Number(opts.port) > 0 ? Number(opts.port) : DEVICE_SCREEN_VIEWER_PORT);
  const host = String(opts.host || '127.0.0.1');
  let actualPort = port;
  const screenService = opts.screenService;
  const controlService = opts.controlService;
  const getDevices = typeof opts.getDevices === 'function' ? opts.getDevices : () => [];
  const note = typeof opts.note === 'function' ? opts.note : () => {};

  if (!screenService || !controlService) {
    throw new Error('createDeviceScreenViewerServer requires screenService and controlService');
  }

  let connSeq = 0;
  const connections = new Map(); // viewerId -> conn
  let closed = false;

  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(VIEWER_PAGE);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/devices') {
        const devices = getDevices() || [];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, devices }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, service: 'device-screen-viewer' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    } catch {
      try { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'internal_error' })); } catch { /* gone */ }
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });

  function _sendJson(conn, obj) {
    try { if (conn.ws.readyState === 1) conn.ws.send(JSON.stringify(obj)); } catch { /* viewer gone */ }
  }

  function _sendError(conn, code, message, kind) {
    _sendJson(conn, { type: 'error', kind: kind || 'error', ok: false, code, message });
  }

  function _allowedOrigin(origin) {
    if (!origin) return true;
    const o = String(origin).toLowerCase();
    return o === `http://127.0.0.1:${actualPort}` || o === `http://localhost:${actualPort}`;
  }

  server.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch { socket.destroy(); return; }
    if (url.pathname !== '/ws') { socket.destroy(); return; }
    const origin = req.headers.origin;
    if (!_allowedOrigin(origin)) {
      try { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); } catch { /* gone */ }
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws._viewerOrigin = origin;
      wss.emit('connection', ws, req);
    });
  });

  const unsubscribeScreen = screenService.subscribe((event) => {
    if (!event || !event.sessionId) return;
    if (event.type === 'state') {
      for (const conn of connections.values()) {
        if (conn.sessionId !== event.sessionId && conn.deviceId !== event.deviceId) continue;
        _sendJson(conn, {
          type: 'view:state',
          ok: true,
          sessionId: event.session_id || event.sessionId,
          state: event.state,
          format: event.format,
          width: event.width,
          height: event.height,
          fps: event.fps,
          code: event.code,
          message: event.message,
        });
      }
      return;
    }
    if (event.type === 'frame' && event.binary) {
      for (const conn of connections.values()) {
        if (conn.sessionId !== event.sessionId) continue;
        try {
          if (conn.ws.readyState === 1) conn.ws.send(event.binary, { binary: true });
        } catch { /* viewer gone */ }
      }
    }
  });

  wss.on('connection', (ws) => {
    const viewerId = `viewer-${++connSeq}`;
    const conn = {
      viewerId,
      ws,
      deviceId: null,
      sessionId: null,
      controlSessionId: null,
      alive: true,
    };
    connections.set(viewerId, conn);
    ws.on('pong', () => { conn.alive = true; });
    ws.on('close', () => {
      connections.delete(viewerId);
      if (conn.sessionId) {
        try { screenService.removeViewer({ sessionId: conn.sessionId, viewerId }); } catch { /* ignored */ }
      }
      if (conn.controlSessionId) {
        try {
          controlService.stopControl({ deviceId: conn.deviceId, sessionId: conn.controlSessionId, reason: 'viewer_closed' });
        } catch { /* ignored */ }
      }
      note('viewer-close', { viewerId, deviceId: conn.deviceId });
    });
    ws.on('error', () => { /* close handler cleans up */ });
    ws.on('message', (buf) => {
      let msg;
      try { msg = JSON.parse(String(buf)); } catch {
        _sendError(conn, 'VALIDATION_ERROR', '请求不是合法 JSON：请刷新查看器页面重试');
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;
      try {
        if (msg.type === 'ping') {
          _sendJson(conn, { type: 'pong', timestamp: Date.now() });
          return;
        }
        if (msg.type === 'view:start') {
          const devices = getDevices() || [];
          let deviceId = String(msg.deviceId || '').trim();
          if (!deviceId && devices.length > 0) deviceId = String(devices[0].deviceId || '');
          if (!deviceId) {
            _sendError(conn, 'DEVICE_NOT_CONNECTED', '没有在线手机：请先在手机上完成配对并连上设备链路，然后重试');
            return;
          }
          if (conn.sessionId) {
            try { screenService.removeViewer({ sessionId: conn.sessionId, viewerId }); } catch { /* ignored */ }
            conn.sessionId = null;
          }
          const format = String(msg.format || 'mjpeg').toLowerCase() === 'h264' ? 'h264' : 'mjpeg';
          const res = screenService.startSession({
            deviceId,
            format,
            fps: msg.fps,
            quality: msg.quality,
            width: msg.width,
            height: msg.height,
            max_long_side: msg.max_long_side,
            viewerId,
          });
          if (!res || res.ok !== true) {
            _sendError(conn, (res && res.code) || 'SCREEN_UNAVAILABLE', (res && res.message) || '无法开始屏幕串流：请确认手机在线后重试');
            return;
          }
          const session = res.session;
          conn.deviceId = deviceId;
          conn.sessionId = session.sessionId;
          _sendJson(conn, {
            type: 'view:state', ok: true, sessionId: session.sessionId, state: session.state,
            format: session.format, width: session.width, height: session.height, fps: session.fps,
          });
          note('viewer-start', { viewerId, deviceId, sessionId: session.sessionId, format: session.format });
          return;
        }
        if (msg.type === 'view:stop') {
          if (conn.sessionId) {
            screenService.stopSession({ deviceId: conn.deviceId, sessionId: conn.sessionId, reason: 'viewer_stopped' });
            screenService.removeViewer({ sessionId: conn.sessionId, viewerId });
          }
          conn.sessionId = null;
          _sendJson(conn, { type: 'view:state', ok: true, sessionId: null, state: 'stopped' });
          return;
        }
        if (msg.type === 'control:start') {
          if (!conn.sessionId || !conn.deviceId) {
            _sendError(conn, 'INVALID_STATE', '请先开始查看手机屏幕，再申请控制权限');
            return;
          }
          const res = controlService.startControl({ deviceId: conn.deviceId, role: 'operator' });
          if (!res || res.ok !== true) {
            _sendError(conn, (res && res.code) || 'CONTROL_FORBIDDEN', (res && res.message) || '申请控制权限失败');
            return;
          }
          conn.controlSessionId = res.session.sessionId;
          _sendJson(conn, {
            type: 'control:state', ok: true, sessionId: res.session.sessionId, state: res.session.state, role: 'operator',
          });
          return;
        }
        if (msg.type === 'control:stop') {
          if (conn.controlSessionId) {
            controlService.stopControl({ deviceId: conn.deviceId, sessionId: conn.controlSessionId, reason: 'viewer_stopped' });
            conn.controlSessionId = null;
          }
          _sendJson(conn, { type: 'control:state', ok: true, sessionId: null, state: 'stopped' });
          return;
        }
        if (msg.type === 'input') {
          if (!conn.controlSessionId) {
            _sendError(conn, 'CONTROL_FORBIDDEN', '尚未获得控制权限：请先勾选 operator 并点击「申请控制权限」');
            return;
          }
          const payload = { ...msg, deviceId: conn.deviceId, sessionId: conn.controlSessionId, role: 'operator' };
          delete payload.type;
          const res = controlService.submitInput(payload);
          _sendJson(conn, {
            type: 'input:ack',
            ok: !!(res && res.ok),
            seq: res && res.seq !== undefined ? res.seq : null,
            code: res && res.code ? res.code : undefined,
            message: res && res.message ? res.message : undefined,
          });
          return;
        }
        _sendError(conn, 'VALIDATION_ERROR', `查看器不支持的请求类型：${msg.type}`);
      } catch (err) {
        _sendError(conn, 'INTERNAL', `查看器请求处理失败：${(err && err.message) || err}`);
      }
    });
  });

  const sweeper = setInterval(() => {
    for (const conn of connections.values()) {
      if (conn.alive === false) { try { conn.ws.terminate(); } catch { /* gone */ } continue; }
      conn.alive = false;
      try { conn.ws.ping(); } catch { /* gone */ }
    }
  }, 30000);
  if (typeof sweeper.unref === 'function') sweeper.unref();

  const ready = new Promise((resolve) => {
    server.once('error', (err) => {
      closed = true;
      note('viewer-listen-failed', { code: err && err.code, message: err && err.message });
      resolve({ ok: false, code: (err && err.code) || 'viewer_listen_failed', message: `本机屏幕查看器监听 ${host}:${port} 失败：${(err && err.message) || err}` });
    });
    server.listen(port, host, () => {
      try {
        const addr = server.address();
        if (addr && typeof addr === 'object') actualPort = addr.port;
      } catch { /* keep requested port */ }
      note('viewer-listen', { host, port: actualPort });
      resolve({ ok: true, port: actualPort, url: `http://${host}:${actualPort}/` });
    });
  });

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(sweeper);
    try { unsubscribeScreen(); } catch { /* noop */ }
    for (const conn of connections.values()) {
      try { conn.ws.close(1001, 'viewer closing'); } catch { /* gone */ }
    }
    connections.clear();
    for (const ws of wss.clients) { try { ws.terminate(); } catch { /* gone */ } }
    try { wss.close(); } catch { /* noop */ }
    try { server.close(); } catch { /* noop */ }
    try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch { /* noop */ }
  }

  return {
    ready,
    port: () => actualPort,
    url: () => `http://${host}:${actualPort}/`,
    host,
    getSummary: () => ({ enabled: !closed, port: actualPort, viewers: connections.size }),
    close,
    _server: server,
  };
}

module.exports = {
  VIEWER_PAGE,
  createDeviceScreenViewerServer,
};
