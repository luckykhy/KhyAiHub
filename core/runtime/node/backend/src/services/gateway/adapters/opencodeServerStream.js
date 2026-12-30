'use strict';

const { emitReasoningChunk } = require('./_reasoningExtract');

/**
 * opencodeServerStream.js — 真·逐 token 的本地 opencode 通道(IO 壳)。
 *
 * 病灶(会话 467b14db 复现):
 *   `opencode run --format json` 只在**文本段结束时**发 `session.text.ended`,不转发
 *   `session.text.delta`。于是 khy 的本地直连通道(zen 免费模型按出口 IP/指纹必须走本机
 *   opencode,见 zenLocalRoute.js)整轮拿不到任何增量 —— 用户看到的是「静默十几秒后突然
 *   冒出一大段,没有任何流式输出」。
 *
 * 证据(opencode v2.4.1,packages/cli/src/run/noninteractive.ts:512-530):
 *   渲染器只处理 `session.text.started/ended`;`session.text.delta` 事件被忽略。
 *   而 opencode 的**服务端**确实发布 delta —— 直接订阅 `/api/event` 就能拿到逐 token 文本。
 *
 * 方案:每个 generation 起一个私有 `opencode serve --hostname 127.0.0.1 --port 0`
 *   (与 `opencode run` 内部起的私有 server 同构,同一份启动成本),用它的 HTTP API:
 *     POST /api/session                       建会话(可带 model)
 *     GET  /api/event                         订阅 SSE
 *     POST /api/session/{id}/prompt           发送提示词
 *     POST /api/session/{id}/permission/{rid}/reply   非交互授权:拒绝(镜像 run 默认)
 *     POST /api/session/{id}/interrupt        取消
 *   把 `session.text.delta` 转成 `onChunk({type:'text'})`,进程结束时拼回完整 content。
 *
 * 安全边界:server 只绑 127.0.0.1;每次生成随机密码(`OPENCODE_PASSWORD`),HTTP Basic
 *   鉴权;生成结束 SIGTERM 回收。非交互驱动无法向用户询问权限 → 与 `opencode run`
 *   默认行为一致地**拒绝**需要授权的操作,而不是静默放行。
 *
 * 门控 KHY_OPENCODE_SERVER_STREAM(默认开;0/false/off/no 关 → 逐字节回退到
 *   `opencode run --format json` 的按段流式)。任何失败都抛出;调用方仅在「尚未输出任何
 *   文本」时回退,避免同一段答复被渲染两次。
 *
 * @module services/gateway/adapters/opencodeServerStream
 */

const { spawn } = require('child_process');
const crypto = require('crypto');

const { safeKill } = require('../../../tools/platformUtils');

const _OFF = new Set(['0', 'false', 'off', 'no']);

/** 门控:默认开,仅显式 0/false/off/no 关。 */
function isEnabled(env = process.env) {
  const v = (env || process.env || {}).KHY_OPENCODE_SERVER_STREAM;
  return !(v !== undefined && _OFF.has(String(v).trim().toLowerCase()));
}

const START_TIMEOUT_MS = 60000;
const DEFAULT_IDLE_MS = 300000;
const MAX_TEXT = 10 * 1024 * 1024;
// 与 opencode run 非交互模式的拒绝文案同义:让模型知道这次操作没被允许、继续别的路径。
const PERMISSION_REJECTED_FEEDBACK =
  'khy 以非交互方式驱动 opencode,无法向你询问权限,因此该请求被拒绝。请在不执行该操作的前提下继续。';
const FORM_CANCELLED_FEEDBACK = 'khy 以非交互方式驱动 opencode,无法回答该表单,已取消。';

/** Basic 凭据(opencode 服务端用户名不参与校验,密码才是密钥)。 */
function _basic(password) {
  return 'Basic ' + Buffer.from('opencode:' + String(password || ''), 'utf8').toString('base64');
}

/** 解析 `provider/model`(model 本身可含 `/`)。非该形状 → null(用 opencode 默认模型)。 */
function parseModel(model) {
  const s = String(model == null ? '' : model).trim();
  if (!s) {
    return null;
  }
  const i = s.indexOf('/');
  if (i <= 0 || i >= s.length - 1) {
    return null;
  }
  return { providerID: s.slice(0, i), id: s.slice(i + 1) };
}

/**
 * Windows shim 解析:与 cliToolAdapter._spawnTarget 同款 —— Node 的 spawn 不能直接执行
 * `.cmd`/`.bat`,经 cmd.exe 让 PATHEXT 解析。绝对路径/带扩展名的命令原样透传。
 */
function _spawnTarget(cmd, args) {
  if (process.platform !== 'win32' || !cmd) {
    return { cmd, args };
  }
  if (/[\\/]/.test(cmd) || /\.[a-z0-9]+$/i.test(cmd)) {
    return { cmd, args };
  }
  return {
    cmd: process.env.COMSPEC || 'cmd.exe',
    args: ['/d', '/s', '/c', cmd, ...args],
  };
}

/** 一次 JSON HTTP 请求;非 2xx 抛错(带 status 与上游 message)。 */
async function _json(url, password, method, path, body, signal) {
  const res = await fetch(url + path, {
    method,
    headers: {
      Authorization: _basic(password),
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  if (!res.ok) {
    const reason = (json && (json.message || json._tag)) || String(text).slice(0, 300);
    const err = new Error(`opencode server ${method} ${path} -> ${res.status}: ${reason}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

/** 起一个私有 opencode server,等它在 stdout 打印监听地址。 */
function _startServer({ cwd, env, bin }) {
  return new Promise((resolve, reject) => {
    const password = crypto.randomBytes(24).toString('base64url');
    const st = _spawnTarget(bin || 'opencode', [
      'serve',
      '--hostname',
      '127.0.0.1',
      '--port',
      '0',
      '--log-level',
      'error',
    ]);
    const child = spawn(st.cmd, st.args, {
      cwd: cwd || process.cwd(),
      env: { ...process.env, ...(env && typeof env === 'object' ? env : {}), OPENCODE_PASSWORD: password },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.removeListener('data', onOut);
    };
    const finish = (error, value) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (error) {
        try {
          safeKill(child, 'SIGKILL', 0);
        } catch {
          /* ignore */
        }
        error.stderr = err;
        reject(error);
        return;
      }
      resolve(value);
    };
    const onOut = (chunk) => {
      out += chunk.toString('utf8');
      const m = out.match(/https?:\/\/127\.0\.0\.1:\d+/);
      if (m) {
        finish(null, { child, url: m[0], password, stderr: () => err });
      }
    };
    const timer = setTimeout(
      () =>
        finish(
          new Error(
            `opencode server 启动超时(${START_TIMEOUT_MS}ms)${err ? ':' + err.slice(-300) : ''}`
          )
        ),
      START_TIMEOUT_MS
    );
    timer.unref?.();
    child.stdout.on('data', onOut);
    child.stderr.on('data', (chunk) => {
      err = (err + chunk.toString('utf8')).slice(-4096);
    });
    child.once('error', (e) => finish(e));
    child.once('exit', (code) =>
      finish(
        new Error(
          `opencode server 提前退出(code ${code})${err ? ':' + err.slice(-300) : ''}`
        )
      )
    );
  });
}

/**
 * 逐块解析 SSE,把每个 `data: {...}` 事件交给 onEvent。
 * 接受 ReadableStream(Web fetch body),兼容 \r\n 行尾。
 */
async function pumpSse(body, onEvent) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buf += decoder.decode(value, { stream: true }).replace(/\r/g, '');
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of block.split('\n')) {
          if (!line.startsWith('data:')) {
            continue;
          }
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') {
            continue;
          }
          let evt = null;
          try {
            evt = JSON.parse(payload);
          } catch {
            evt = null;
          }
          if (evt) {
            onEvent(evt);
          }
        }
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

/**
 * 跑一次提示词,流式转发文本增量,返回完整答复。
 *
 * @param {string} prompt
 * @param {object} [options]
 * @param {string} [options.model]        `provider/model`(为空则用默认模型)
 * @param {string} [options.bin]          opencode 可执行文件(由调用方解析,默认裸 `opencode`)
 * @param {string} [options.cwd]          server 工作目录(默认 process.cwd())
 * @param {object} [options.env]          额外 env(默认 process.env)
 * @param {number} [options.timeoutMs]    无任何事件的空闲上限(默认 300s)
 * @param {AbortSignal} [options.abortSignal]
 * @param {(chunk:object)=>void} [options.onChunk]
 * @returns {Promise<string>} 完整答复(已 trim)
 */
async function run(prompt, options = {}) {
  const env = options.env && typeof options.env === 'object' ? options.env : process.env;
  const cwd = options.cwd || process.cwd();
  const idleMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_IDLE_MS;

  const server = await _startServer({ cwd, env, bin: options.bin });
  const { child, url, password } = server;

  let sid = '';
  let content = '';
  let finished = false;
  let idleTimer = null;
  const ac = new AbortController();
  const cleanups = [];

  const emit = (chunk) => {
    try {
      if (typeof options.onChunk === 'function') {
        options.onChunk(chunk);
      }
    } catch {
      /* consumer error — never break the stream */
    }
  };

  let resolveDone;
  let rejectDone;
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const finish = (error, value) => {
    if (finished) {
      return;
    }
    finished = true;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    try {
      ac.abort();
    } catch {
      /* ignore */
    }
    if (error) {
      // 调用方据此决定能否回退到 run 路径:已经吐过文本再回退会重复渲染。
      try {
        error.emitted = content.length > 0;
      } catch {
        /* frozen error */
      }
      rejectDone(error);
      return;
    }
    resolveDone(value);
  };

  const touch = () => {
    if (finished) {
      return;
    }
    if (idleTimer) {
      clearTimeout(idleTimer);
    }
    idleTimer = setTimeout(
      () =>
        finish(
          new Error(`opencode 服务端 ${Math.round(idleMs / 1000)}s 无任何事件(空闲超时)`)
        ),
      idleMs
    );
    idleTimer.unref?.();
  };

  const onAbort = () => {
    const err = new Error('opencode server request aborted');
    err.name = 'AbortError';
    if (sid) {
      _json(url, password, 'POST', `/api/session/${sid}/interrupt`, undefined, undefined).catch(
        () => {}
      );
    }
    finish(err);
  };
  if (options.abortSignal) {
    if (options.abortSignal.aborted) {
      onAbort();
    } else {
      options.abortSignal.addEventListener('abort', onAbort, { once: true });
      cleanups.push(() => options.abortSignal.removeEventListener('abort', onAbort));
    }
  }
  const onExit = () => {
    try {
      safeKill(child, 'SIGKILL', 0);
    } catch {
      /* ignore */
    }
  };
  process.once('exit', onExit);
  cleanups.push(() => process.removeListener('exit', onExit));

  try {
    touch();
    const model = parseModel(options.model);
    const created = await _json(
      url,
      password,
      'POST',
      '/api/session',
      model ? { model } : {},
      ac.signal
    );
    sid = created && created.data && created.data.id;
    if (!sid) {
      throw new Error('opencode server: 会话创建失败(无 sessionID)');
    }

    // 先订阅事件再发提示词,避免错过首段 delta。
    const sse = await fetch(url + '/api/event', {
      headers: { Authorization: _basic(password), Accept: 'text/event-stream' },
      signal: ac.signal,
    });
    if (!sse.ok || !sse.body) {
      throw new Error(`opencode server: 事件流不可用(${sse.status})`);
    }
    const pumping = pumpSse(sse.body, (evt) => {
      touch();
      const data = evt && evt.data;
      if (!data || (data.sessionID && data.sessionID !== sid)) {
        return;
      }
      switch (evt.type) {
        case 'session.text.delta': {
          const delta = typeof data.delta === 'string' ? data.delta : '';
          if (!delta) {
            return;
          }
          if (content.length < MAX_TEXT) {
            content += delta;
            emit({ type: 'text', text: delta });
          }
          return;
        }
        case 'session.reasoning.delta': {
          const delta = typeof data.delta === 'string' ? data.delta : '';
          if (delta) {
            emitReasoningChunk(emit, delta);
          }
          return;
        }
        case 'permission.asked': {
          // 非交互:与 opencode run 默认一致,拒绝并让模型继续。
          const reqId = data.id;
          if (reqId) {
            _json(
              url,
              password,
              'POST',
              `/api/session/${sid}/permission/${encodeURIComponent(reqId)}/reply`,
              { decision: 'reject', message: PERMISSION_REJECTED_FEEDBACK },
              undefined
            ).catch(() => {});
          }
          return;
        }
        case 'form.created': {
          // `opencode run` 对非交互驱动同样取消表单(question 表单只取消、不判失败),
          // 见 cli/src/run/noninteractive.ts cancelForm。不取消会一直等到空闲超时。
          const form = (data.form && typeof data.form === 'object' && data.form) || {};
          if (form.sessionID && form.sessionID !== sid) {
            return;
          }
          const formId = form.id;
          if (!formId) {
            return;
          }
          const isQuestion = !!(form.metadata && form.metadata.kind === 'question');
          const query = isQuestion ? '' : '?message=' + encodeURIComponent(FORM_CANCELLED_FEEDBACK);
          _json(
            url,
            password,
            'DELETE',
            `/api/session/${sid}/form/${encodeURIComponent(formId)}${query}`,
            undefined,
            undefined
          ).catch(() => {});
          return;
        }
        case 'session.execution.failed': {
          const msg =
            (data.error && (data.error.message || data.error.type)) || 'opencode 执行失败';
          finish(new Error(String(msg)));
          return;
        }
        case 'session.execution.interrupted': {
          const err = new Error(`opencode 执行被中断(${data.reason || 'interrupted'})`);
          err.name = 'AbortError';
          finish(err);
          return;
        }
        case 'session.execution.succeeded': {
          const text = content.trim();
          if (!text) {
            // 服务端没发任何 delta(例如未来的 opencode 改了事件面):当作本通道未产出,
            // 让调用方回退到 `opencode run --format json`,而不是返回一个空答复。
            finish(new Error('opencode 服务端未产出任何文本'));
            return;
          }
          finish(null, text);
          return;
        }
        default:
          return;
      }
    });
    pumping.then(
      () => {
        // 与 opencode run 的非交互消费者同义:事件流在终态前断开 = 本次执行失败。
        if (!finished) {
          finish(new Error('opencode 事件流在收到执行终态前断开'));
        }
      },
      (e) => {
        if (!finished) {
          finish(e);
        }
      }
    );

    await _json(url, password, 'POST', `/api/session/${sid}/prompt`, { text: String(prompt || '') }, ac.signal);
    return await done;
  } catch (e) {
    finish(e);
    return await done;
  } finally {
    for (const fn of cleanups) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
    try {
      ac.abort();
    } catch {
      /* ignore */
    }
    try {
      safeKill(child, 'SIGTERM', 1500);
    } catch {
      /* ignore */
    }
  }
}

module.exports = {
  isEnabled,
  parseModel,
  pumpSse,
  run,
  _spawnTarget,
  PERMISSION_REJECTED_FEEDBACK,
};
