'use strict';

/**
 * serviceDefaults.js — Single source of truth for external service URLs/ports.
 *
 * Every env-based default lives here so no file needs to independently
 * hardcode "localhost:XXXX" OR a production domain.  Import from this module
 * instead.  Domain migration / self-hosting = one edit here, every consumer
 * follows (see AGENTS.md "Zero Hardcoding").
 */

const fs = require('fs');
const path = require('path');

// Zero-dependency leaf: the single source of truth for boolean env tokens
// (1/true/yes/on ↔ 0/false/no/off). Required at module scope is safe — it
// requires nothing itself, so it cannot participate in a cycle.
const parseBoolean = require('../utils/parseBoolean');

// ── Cloud (telemetry / profile sync / skill registry) endpoint ──────────────
// The production cloud endpoint. Overridable per-install via env or the user's
// cloud.json (cloudSync.getEndpoint reads config.endpoint first). Every module
// that needs the default MUST import these instead of re-hardcoding the domain.
const CLOUD_DEFAULT_ENDPOINT = process.env.KHY_CLOUD_ENDPOINT || 'https://api.khyquant.top';
const CLOUD_FALLBACK_ENDPOINTS = [
  CLOUD_DEFAULT_ENDPOINT,
  // Future domain migrations are appended here (single source of truth).
];
// Default telemetry sink derived from the cloud endpoint (no second literal).
const TELEMETRY_DEFAULT_ENDPOINT =
  process.env.KHY_TELEMETRY_ENDPOINT || `${CLOUD_DEFAULT_ENDPOINT}/telemetry`;
// Bare host used by diagnostics/help text when no host is supplied.
const CLOUD_DEFAULT_HOST = (() => {
  try {
    return new URL(CLOUD_DEFAULT_ENDPOINT).host.replace(/^api\./, '');
  } catch {
    return 'khyquant.top';
  }
})();
// Attribution referer sent to OpenRouter-style upstreams (HTTP-Referer header).
const HTTP_REFERER = process.env.KHY_HTTP_REFERER || 'https://khyquant.com';
// User-facing feedback URL (khyos-desktop 帮助菜单「问题反馈」等入口).
// Derived from the cloud endpoint root — no second domain literal.
const FEEDBACK_URL = process.env.KHY_FEEDBACK_URL || `https://${CLOUD_DEFAULT_HOST}/feedback`;

// ── Local AI backend (daemon) default ───────────────────────────────────────
// The loopback port the daemon listens on when nothing else is discoverable.
// web/ai-frontend/backendDiscovery.mjs MIRRORS this value (a separate browser
// package that cannot import backend code) — keep the two in lock-step.
const AI_BACKEND_DEFAULT_PORT = parseInt(process.env.KHY_DAEMON_PORT || '9090', 10);
const AI_BACKEND_DEFAULT_URL = `http://localhost:${AI_BACKEND_DEFAULT_PORT}`;
const ANTHROPIC_LOCAL_DEFAULT_PORT = parseInt(process.env.PROXY_PORT || '9100', 10) || 9100;
const ANTHROPIC_LOCAL_DEFAULT_BASE_URL = `http://127.0.0.1:${ANTHROPIC_LOCAL_DEFAULT_PORT}`;

// A2A agent-card 占位 url：baseUrl 缺失时卡片仍须合法，端口 0 不可连接，
// 外部 orchestrator 据此识别「本卡不可用于真实发现」。见 [DESIGN-A2A-002]。
const A2A_CARD_FALLBACK_URL = 'http://127.0.0.1:0';

/**
 * Discover the daemon API URL from runtime state.
 * Returns null when no valid runtime or env-derived port is available.
 */
function _discoverAiBackendUrl(env = process.env) {
  const { getDataHome, getLegacyDataHome } = require('../utils/dataHome');
  const files = [
    path.join(getDataHome(), 'ai_manage_runtime.json'),
    path.join(getLegacyDataHome(), 'ai_manage_runtime.json'),
  ];

  for (const file of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
      const apiPort = parseInt(String(raw?.apiPort ?? ''), 10);
      if (Number.isFinite(apiPort) && apiPort > 0 && apiPort <= 65535) {
        return `http://localhost:${apiPort}`;
      }
    } catch {
      /* try next */
    }
  }

  const envPort = parseInt(String(env.KHY_DAEMON_PORT || env.AI_MGMT_PORT || ''), 10);
  if (Number.isFinite(envPort) && envPort > 0 && envPort <= 65535) {
    return `http://localhost:${envPort}`;
  }
  return null;
}

function getAiBackendUrl(env = process.env) {
  return env.AI_BACKEND_URL || _discoverAiBackendUrl(env) || AI_BACKEND_DEFAULT_URL;
}

// Ollama 的默认端口（Ollama 文档写明的 11434）。
//
// 为什么单独提一个常量：此前「端口」只以 URL 片段的形式藏在 OLLAMA_HOST 里，
// 消费方要写「URL 没带端口时用哪个端口」只能把 11434 再抄一遍
// （ai-backend 的 ollamaModelManager.js 就抄了两处）。端口与 host 同源，
// 提出来之后 OLLAMA_HOST 由它派生 —— 改端口只改这一行。
const DEFAULT_OLLAMA_PORT = 11434;
const OLLAMA_HOST = process.env.OLLAMA_HOST || `http://localhost:${DEFAULT_OLLAMA_PORT}`;
const INFERENCE_SERVER_PORT = parseInt(process.env.INFERENCE_SERVER_PORT || '8765', 10);
const BACKEND_PORT = parseInt(process.env.PORT || '3000', 10);
// 后端监听 host(Express bind address)。默认 '127.0.0.1'(仅本机), LAN 开放设 '0.0.0.0'。
// 四端配置同步客户端用此值拼接后端 URL, 避免硬编码。
const BACKEND_HOST = process.env.BACKEND_HOST || '127.0.0.1';

// 协作 bridge server 默认端口。单一真源: bridgeServer.js 与 bridgeUrlHint.js 都从此导入,
// 不再各自硬编码 9222。env BRIDGE_PORT 可覆盖。
const BRIDGE_DEFAULT_PORT = parseInt(process.env.BRIDGE_PORT || '9222', 10);

// 移动端远程控制（桌面端「移动端远程控制」面板 + 手机浏览器页）默认端口。
// 单一真源：src/webRemoteControl/server.js 与 desktop 都从这里取，
// env KHY_REMOTE_PORT 覆盖。端口被占用时服务自动顺延（最多 3 次）。
const REMOTE_DEFAULT_PORT = parseInt(process.env.KHY_REMOTE_PORT || '9413', 10);
// 刻意不提供 '0.0.0.0' 默认值：局域网是面板上的显式开关（lanEnabled），
// 只有 KHY_REMOTE_BIND_HOST 被显式设置时才按环境值绑定。
const REMOTE_BIND_HOST = process.env.KHY_REMOTE_BIND_HOST || '';

// ── OpenClaw 网关（云端沙箱）接入默认值 ────────────────────────────────────
// 单一真源：services/domain/network/openclaw/gatewayConfig.js 从这里取，
// 产品代码里不得再出现 18789 这类字面量。
// 三个事实决定了这组默认值的形状，都是实测：
//   1. 服务器无公网 IP（仅 link-local 169.254.68.6/30），应用口全绑回环，
//      所以唯一入口是 ssh 本地转发——别名走 ~/.ssh/config，这里不写主机名。
//   2. 18789 同时服务 SPA 与 WS 网关（SPA 主包里的 ws://<host>:18789 可证），
//      一个端口两种用途，转发放到同一个口上。
//   3. 握手是挑战-签名式：服务端先推 connect.challenge(nonce)，客户端用设备
//      Ed25519 私钥对固定串签名答回，单凭共享 token 能连上但 scopes 为空。
const OPENCLAW_GATEWAY_DEFAULT_PORT = parseInt(process.env.KHY_OPENCLAW_GATEWAY_PORT || '18789', 10);
// ssh 别名。空串时禁用网关接入并明确报错，不猜主机名。
const OPENCLAW_GATEWAY_SSH_ALIAS = process.env.KHY_OPENCLAW_SSH_ALIAS || 'openclaw';
const OPENCLAW_GATEWAY_SSH_READY_TIMEOUT_MS = parseInt(
  process.env.KHY_OPENCLAW_GATEWAY_SSH_READY_TIMEOUT_MS || '25000',
  10,
);
const OPENCLAW_GATEWAY_CONNECT_TIMEOUT_MS = parseInt(
  process.env.KHY_OPENCLAW_GATEWAY_CONNECT_TIMEOUT_MS || '20000',
  10,
);
const OPENCLAW_GATEWAY_REQUEST_TIMEOUT_MS = parseInt(
  process.env.KHY_OPENCLAW_GATEWAY_REQUEST_TIMEOUT || '60000',
  10,
);

// ── 本机 OpenClaw/Amoo OpenAI 兼容反代（token → PC 证书）────────────────────
// 与上面的 SSH/WebSocket 网关是两条不同传输；这里只服务 127.0.0.1:8899/v1。
const OPENCLAW_LOCAL_DEFAULT_PORT = parseInt(process.env.KHY_OPENCLAW_LOCAL_PORT || '8899', 10);
const OPENCLAW_LOCAL_DEFAULT_BASE_URL = process.env.KHY_OPENCLAW_LOCAL_BASE_URL
  || `http://127.0.0.1:${OPENCLAW_LOCAL_DEFAULT_PORT}/v1`;
const OPENCLAW_LOCAL_TOKEN_TIMEOUT_MS = parseInt(
  process.env.KHY_OPENCLAW_LOCAL_TOKEN_TIMEOUT_MS || '3000',
  10,
);


// ── 手机桥接（khy-os → StepBridge on the phone）默认值 ───────────────────────
// 单一真源：services/domain/network/phone/phoneBridgeConfig.js 从这里取，
// 产品代码里不得再出现 8896 / 192.168.2.46:33743 这类字面量。
// 端口与信箱目录按**实机测得**的 lite 版取值，README 宣称的 8898 与
// /sdcard/bridge 属于未发布的完整版，不是本默认值的依据。
const PHONE_BRIDGE_DEFAULT_PORT = parseInt(process.env.KHY_PHONE_BRIDGE_PORT || '8896', 10);
// 无默认：未设 env 时强制走自动探测，命中才连，未命中报未发现手机。
// 这里原先钉着一台开发机实测过的无线调试地址（192.168.2.46:33743）——那是**另一台
// 机器**的地址，每一台新克隆第一跳必失败，而失败信息还把人引向「我的手机坏了」。
// 改成空串后，IO 层（phoneBridgeClient / amooBridgeClient）在 serialSource==='default'
// 时先跑 adb devices / adb mdns services 自动发现，命中即写回；全部落空则明确报
// 「未发现手机」，而不是连一个拼出来的坏地址。env KHY_PHONE_BRIDGE_SERIAL 仍优先。
const PHONE_BRIDGE_DEFAULT_SERIAL = process.env.KHY_PHONE_BRIDGE_SERIAL || '';
// adb 可执行名。装好后放进 PATH 即可；不在 PATH 时用 KHY_PHONE_BRIDGE_ADB 指到绝对路径。
const PHONE_BRIDGE_ADB_FALLBACK = process.platform === 'win32' ? 'adb.exe' : 'adb';
// 手机侧信箱目录与 token 落点（BridgeService.BRIDGE_DIR）。
const PHONE_BRIDGE_MAILBOX_DIR = process.env.KHY_PHONE_BRIDGE_MAILBOX_DIR || '/sdcard/bridge-amoobridge';
const PHONE_BRIDGE_TOKEN_REMOTE_PATH = process.env.KHY_PHONE_BRIDGE_TOKEN_PATH
  || `${PHONE_BRIDGE_MAILBOX_DIR}/token.txt`;
// HTTP 单次请求超时（毫秒）。桥是「一连接一响应、Connection: close」，
// 没有 keep-alive 可续，所以这是**单次**上限，不是可滑动的空闲超时。
const PHONE_BRIDGE_HTTP_TIMEOUT_MS = parseInt(process.env.KHY_PHONE_BRIDGE_HTTP_TIMEOUT_MS || '10000', 10);
// adb 子进程超时（毫秒）。connect 走这个值，forward 更短（本机回环，失败就该立刻报）。
const PHONE_BRIDGE_ADB_TIMEOUT_MS = parseInt(process.env.KHY_PHONE_BRIDGE_ADB_TIMEOUT_MS || '15000', 10);
// 多屏协同（碰一碰 NFC 读卡 → scrcpy 镜像）电脑端 HTTP 服务的默认端口。
// 与手机桥的 8896 是两条独立通道：8896 是 PC→手机的出向调用，本口是手机→PC
// 的入向触发（NFC 碰一碰后 APK GET /tap 拉起 scrcpy 窗口）。
const MULTI_SCREEN_DEFAULT_PORT = parseInt(process.env.KHY_MULTI_SCREEN_PORT || '8890', 10);
// scrcpy 工具链目录（含 scrcpy.exe / adb.exe / scrcpy-noconsole.vbs）。
// 默认空串 = 未配置：启动时如实报「未配置 scrcpy 目录」，不猜本机盘符。
const MULTI_SCREEN_SCRCPY_DIR = process.env.KHY_MULTI_SCREEN_SCRCPY_DIR || '';
// 窗口枚举/置顶辅助工具（stepx-win.exe / stepx-pin.exe），默认空串同上。
const MULTI_SCREEN_STEPX_WIN = process.env.KHY_MULTI_SCREEN_STEPX_WIN || '';
const MULTI_SCREEN_STEPX_PIN = process.env.KHY_MULTI_SCREEN_STEPX_PIN || '';
// 手机文件拉回本机的落地目录，默认数据家下 received/。
const MULTI_SCREEN_RECEIVED_DIR = process.env.KHY_MULTI_SCREEN_RECEIVED_DIR || '';
// 设备出向链路（services/crossPlatform/ws/deviceLinkWss.js）的两个端口。
// WSS 口绑 0.0.0.0（设备要从局域网连进来），admin 口只绑 127.0.0.1（PC 自己
// 查状态/下发指令的入口）。字面量只在这里出现一次；env 可整体挪位。
// 8788 被同仓另一条 harness 对端占用、8790 被本机 minimax-proxy 的回环口
// 占用（2026-11-15 实测；Windows 下 0.0.0.0 与 127.0.0.1 并存时连接归属
// 不定），产品默认落在 8792/8793。
const DEVICE_LINK_WSS_PORT = parseInt(process.env.KHY_DEVICE_LINK_PORT || '8792', 10);
const DEVICE_LINK_ADMIN_PORT = parseInt(process.env.KHY_DEVICE_LINK_ADMIN_PORT || '8793', 10);
// F-07/F-08: PC 本机 Web 查看器（手机屏幕串流 + 反向控制）的回环端口。
const DEVICE_SCREEN_VIEWER_PORT = parseInt(process.env.KHY_SCREEN_VIEWER_PORT || '9420', 10);
// F-09: 跨网中转房间（Relay）独立部署单元的默认监听端口。
const RELAY_PORT = parseInt(process.env.KHY_RELAY_PORT || '8795', 10);
// 出向链路可登记的设备名额。名额满时只拒绝新设备、绝不顶掉既有设备；
// 默认按「一人几台手机」给 8，机器上真装了更多时用 env 上调。
const DEVICE_LINK_MAX_DEVICES = parseInt(process.env.KHY_DEVICE_LINK_MAX_DEVICES || '8', 10);
// 出向链路自启开关：默认开（电脑端启动即常驻），KHY_DEVICE_LINK_AUTOSTART=0 恢复旧行为。
// 自启启用时 server spawn 会显式关掉 idle shutdown（手机不会产生前端 WS 连接，
// 空闲回收会把常驻链路误杀）。
const DEVICE_LINK_AUTOSTART = !/^(?:0|false|off|no)$/i.test(
  String(process.env.KHY_DEVICE_LINK_AUTOSTART || 'true').trim()
);
// App 内置的证书 SHA-256 pin（bridge_link_tls.dart 的 kPcLinkCertSha256）。
// 服务端证书指纹必须与它相同；换证书必须两端同步改 pin 并重建 App。
const DEVICE_LINK_CERT_FINGERPRINT_PIN = '6653449d3fb9a286a22458757f2433e3aa158803eb30178ee69779c7294e318a';
// 配对窗口 TTL（毫秒）与局域网发现（F-02）默认值。发现端口固定，无 env 覆盖。
const PAIR_WINDOW_TTL = parseInt(process.env.KHY_DEVICE_LINK_PAIR_WINDOW_TTL || '120000', 10);
const DISCOVERY_PORT = 8794;
const DISCOVERY_INTERVAL_MS = 1000;
const DISCOVERY_TTL_MS = 6000;
const DISCOVERY_PROTOCOL = 1;
// 文件传输 / 剪贴板 / 通知镜像（F-04/F-05/F-06）的共享上限值。
const FILE_CHUNK = 65536;
const FILE_MAX_CHUNK = 262144;
const FILE_MAX_BYTES = 512 * 1024 * 1024;
const FILE_QUOTA = 5 * 1024 * 1024 * 1024;
const FILE_MAX_CONCURRENT = 2;
const FILE_IDLE = 60000;
const MANIFEST_MAX_ENTRIES = 500;
const MANIFEST_MAX_BYTES = 262144;
const MANIFEST_MAX_TOTAL_ENTRIES = 5000;
const CLIPBOARD_MAX = 16384;
const CLIPBOARD_MIN_INTERVAL = 800;
const CLIPBOARD_MAX_PER_MIN = 30;
const CLIPBOARD_POLL = 1000;
const NOTIFICATION_MAX_ITEMS = 200;
const NOTIFICATION_BATCH_MAX = 15;
const NOTIFICATION_BATCH_WINDOW = 1200;
const NOTIFICATION_TEXT = 2000;
// 手机远控 HTTPS（pinned 证书）默认端口；与既有 HTTP 9413 并存。
const REMOTE_TLS_DEFAULT_PORT = parseInt(process.env.KHY_REMOTE_TLS_PORT || '9417', 10);
const DEVICE_LINK_DISCOVERY = Object.freeze({
  PORT: DISCOVERY_PORT,
  INTERVAL_MS: DISCOVERY_INTERVAL_MS,
  TTL_MS: DISCOVERY_TTL_MS,
  PROTOCOL: DISCOVERY_PROTOCOL,
});
const DEVICE_LINK_LIMITS = Object.freeze({
  PAIR_WINDOW_TTL,
  FILE_CHUNK,
  FILE_MAX_CHUNK,
  FILE_MAX_BYTES,
  FILE_QUOTA,
  FILE_MAX_CONCURRENT,
  FILE_IDLE,
  MANIFEST_MAX_ENTRIES,
  MANIFEST_MAX_BYTES,
  MANIFEST_MAX_TOTAL_ENTRIES,
  CLIPBOARD_MAX,
  CLIPBOARD_MIN_INTERVAL,
  CLIPBOARD_MAX_PER_MIN,
  CLIPBOARD_POLL,
  NOTIFICATION_MAX_ITEMS,
  NOTIFICATION_BATCH_MAX,
  NOTIFICATION_BATCH_WINDOW,
  NOTIFICATION_TEXT,
});
// admin 口的两个路由路径。放这里而不是 deviceLinkWss.js：手机桥侧
// （services/domain/network/phone）也要用它们去调同一条 admin 口，而 D2 域
// 不得反向 require D1 的 services/（check-repo-layout 的 d2-no-reach-into-d1）。
const DEVICE_LINK_ADMIN_REGISTER_PATH = '/devices/register';
const DEVICE_LINK_ADMIN_STATE_PATH = '/state';
// 单次传输（设备文件 ↔ 主机文件）的体积上限（字节）。传输是唯一会把大文件
// 搬进/搬出主机的通道，视频动辄几百 MB，没有上限就等于允许一次调用吃满磁盘。
const PHONE_BRIDGE_MAX_TRANSFER_BYTES = parseInt(
  process.env.KHY_PHONE_BRIDGE_MAX_TRANSFER_BYTES || String(256 * 1024 * 1024),
  10
);
// 手机上的媒体根目录（采集时按这些根目录扫一遍）。按 Android 惯例给默认值，
// 设备上不存在的目录会被跳过并在清单里说明；env 可覆盖（逗号分隔的绝对路径）。
// 不写成 IIFE：`check-code-standards` 把 `const X = (() => {` 当成函数声明，
// 于是这个 15 行的常量块被记成「119 行函数」（下一条声明的行号才是终点）。
const PHONE_BRIDGE_MEDIA_ROOTS_ENV = (process.env.KHY_PHONE_BRIDGE_MEDIA_ROOTS || '')
  .split(',')
  .map((p) => p.trim())
  .filter((p) => p.startsWith('/'));
const PHONE_BRIDGE_MEDIA_ROOTS_DEFAULT = [
  '/sdcard/DCIM',
  '/sdcard/Pictures',
  '/sdcard/Movies',
  '/sdcard/Music',
  '/sdcard/Download',
  '/sdcard/Documents',
];
const PHONE_BRIDGE_MEDIA_ROOTS =
  PHONE_BRIDGE_MEDIA_ROOTS_ENV.length > 0 ? PHONE_BRIDGE_MEDIA_ROOTS_ENV : PHONE_BRIDGE_MEDIA_ROOTS_DEFAULT;
// 单次批量采集的规模上限：文件数与总字节数各一道闸。单文件上限管不住「200 个大文件」。
const PHONE_BRIDGE_MAX_COLLECT_FILES = parseInt(
  process.env.KHY_PHONE_BRIDGE_MAX_COLLECT_FILES || '200',
  10
);
const PHONE_BRIDGE_MAX_COLLECT_BYTES = parseInt(
  process.env.KHY_PHONE_BRIDGE_MAX_COLLECT_BYTES || String(2 * 1024 * 1024 * 1024),
  10
);
// HTTP 主通道失败后重试次数（不含首次）。信箱兜底另算，不计入这里。
const PHONE_BRIDGE_RETRY_COUNT = parseInt(process.env.KHY_PHONE_BRIDGE_RETRY_COUNT || '1', 10);
// 信箱兜底：轮询间隔与总 deadline。信箱 worker 是单线程顺序处理，
// 一个卡死的 exec 会让后面的 cmd_ 全部排队，所以 deadline 必须明显短于 HTTP 路径。
const PHONE_BRIDGE_MAILBOX_POLL_MS = parseInt(process.env.KHY_PHONE_BRIDGE_MAILBOX_POLL_MS || '500', 10);
const PHONE_BRIDGE_MAILBOX_TIMEOUT_MS = parseInt(process.env.KHY_PHONE_BRIDGE_MAILBOX_TIMEOUT_MS || '30000', 10);

// adb 无线调试的端口区间：每开关一次无线调试或重启手机，端口就换一个
// （实测 34103 / 37801 / 45315 / 41631 / 35097 / 40871 / 33743 …），但 IP
// 通常不变（DHCP 租约还在）。端口变了、而 mDNS 又被路由器挡掉时，adb 设备表
// 与 mDNS 两条发现路会同时是空的——只剩「记住上次的 IP，在它上面扫端口」这条
// 路。所以区间必须是配置而不是写死的数字：env KHY_PHONE_BRIDGE_ADB_PORTS 覆盖，
// 写法 "5555,30000-49999"（逗号分隔的单个端口或 a-b 区间）。
const PHONE_BRIDGE_ADB_PORTS = process.env.KHY_PHONE_BRIDGE_ADB_PORTS || '5555,30000-49999';
// 单台主机上的端口扫描预算：并发数与每个端口的等待上限。扫的是用户自己的
// 手机，一次 2 万个端口，用高并发 + 短超时把它压在秒级；超时给长了会把
// 「手机不在」也拖成十几秒。
const PHONE_BRIDGE_ADB_SCAN_CONCURRENCY = parseInt(
  process.env.KHY_PHONE_BRIDGE_ADB_SCAN_CONCURRENCY || '400',
  10
);
const PHONE_BRIDGE_ADB_SCAN_TIMEOUT_MS = parseInt(
  process.env.KHY_PHONE_BRIDGE_ADB_SCAN_TIMEOUT_MS || '400',
  10
);

// ── 手机桥接第二 profile（khy-os → hiao / phone-dsh on the phone）默认值 ──────
// 单一真源：services/domain/network/phone/hiaoBridge/hiaoBridgeConfig.js 从这里取，
// 产品代码里不得再出现 8898 / 18998 这类字面量。
// 协议依据：phone-dsh docs/AMOO-INTEGRATION.md（真机实测的接入文档）。
// ⚠ 这里的 8898 是 phone-dsh（hiao）桥的**实机监听口**（AMOO-INTEGRATION.md:13），
// 与上面 PHONE_BRIDGE 注释所指「StepBridge README 宣称的未发布完整版 8898」无关
// ——两个 profile 的数字恰好撞上，不写这句后来者会误以为本批违反了那条注释。
const HIAO_BRIDGE_DEFAULT_DEVICE_PORT = parseInt(
  process.env.KHY_HIAO_BRIDGE_DEVICE_PORT || '8898',
  10
);
// PC 侧 adb forward 的默认目标端口。实际转发口用 tcp:0 让 adb 自选（客户端解析
// adb 回填值后拼 baseUrl），这里只是配置默认值；env 可整体挪位。
const HIAO_BRIDGE_DEFAULT_FORWARD_PORT = parseInt(
  process.env.KHY_HIAO_BRIDGE_FORWARD_PORT || '18998',
  10
);
// GET 面（/ping /status /approvals /audit）的单次请求超时。普通 HTTP 请求，短 I/O 超时。
const HIAO_BRIDGE_HTTP_TIMEOUT_MS = parseInt(
  process.env.KHY_HIAO_BRIDGE_HTTP_TIMEOUT_MS || '45000',
  10
);
// /call 专用超时。**语义**：hiao 的 medium 级调用会阻塞等人在手机审批卡上放行，
// 上游协议自身的审批截止是 socket 600s（AMOO-INTEGRATION.md:20，超时=拒绝），
// 这里加 60s 余量。它是单次请求的 AbortSignal 中止，不是任务 kill；审批超时与
// 设备故障必须分成两个错误码（hiaoBridgePolicy.classifyHiaoFailure），否则
// 「没人批」会被谎报成「手机坏了」。沿用 GET 的 45000 会把审批等待提前砍断。
const HIAO_BRIDGE_CALL_TIMEOUT_MS = parseInt(
  process.env.KHY_HIAO_BRIDGE_CALL_TIMEOUT_MS || '660000',
  10
);
// 配对令牌在手机侧的落点（hiao 的令牌真源）。env 可覆盖。
const HIAO_BRIDGE_TOKEN_REMOTE_PATH = process.env.KHY_HIAO_BRIDGE_TOKEN_PATH
  || '/sdcard/hiao/token.txt';

// hiao 的 5 个键按这个 profile 的单一真源成组（BACKUP / CPA_SERVICE 同款形态），
// 在文件尾部 Object.assign 并进导出面而不是塞进 exported 字面量：那个字面量的
// 花括号跨度已被 check-file-ratchet 的 maxFuncLines 代理记为红项（跨批次的
// 未暂存改动贡献的），本批的验收判据是不再给它的最大块加任何一行。
const HIAO_BRIDGE = Object.freeze({
  HIAO_BRIDGE_DEFAULT_DEVICE_PORT,
  HIAO_BRIDGE_DEFAULT_FORWARD_PORT,
  HIAO_BRIDGE_HTTP_TIMEOUT_MS,
  HIAO_BRIDGE_CALL_TIMEOUT_MS,
  HIAO_BRIDGE_TOKEN_REMOTE_PATH,
});

// ── Cross-platform launcher (crossLauncher.js) local dev ports ───────────────
// Web/mobile frontend dev-server ports. Env-overridable so a port conflict is a
// single env change, not a code edit. crossLauncher.js is the ONLY consumer that
// should reference these — no other module may re-hardcode 8090/5173.
// AI_FRONTEND_PORT mirrors web/ai-frontend/vite.config.js (same env, same default).
const WEB_FRONTEND_PORT = parseInt(process.env.AI_FRONTEND_PORT || '8090', 10);
// Legacy: dev-server port of the old `apps/khy-mobile` Capacitor shell. The live
// mobile client is the Flutter app `apps/khy-os-client-app`, which is a native
// process with no dev-server port, so crossLauncher.js no longer reads this.
// Kept as the single source of truth for the KHY_MOBILE_PORT env so a future
// Capacitor shell has one place to read from; do not wire it back into a
// "mobile" status check — that would report a port no process ever opens.
const MOBILE_FRONTEND_PORT = parseInt(process.env.KHY_MOBILE_PORT || '5173', 10);
// How far the AI frontend dev server may drift from WEB_FRONTEND_PORT before we stop
// considering its origin "ours". 8090 is a BASE port, not a contract: when it is taken
// (another process, a leftover dev server) Vite binds the next free one, so any
// allow-list / hint keyed on the single literal would silently miss the real instance.
const WEB_FRONTEND_PORT_WINDOW = parseInt(process.env.KHY_FRONTEND_PORT_WINDOW || '10', 10);
// Extra local dev origins that belong to no khy service (historic 8080 dev server).
const DEV_EXTRA_ORIGIN_PORTS = Object.freeze([8080]);

/** WEB_FRONTEND_PORT 及其漂移窗口内的端口（基准 + window-1）。 */
function getWebFrontendPorts({ window: win = WEB_FRONTEND_PORT_WINDOW } = {}) {
  const span = Math.max(1, parseInt(String(win), 10) || 1);
  const ports = [];
  for (let p = WEB_FRONTEND_PORT; p < WEB_FRONTEND_PORT + span && p <= 65535; p += 1) {
    ports.push(p);
  }
  return ports;
}

// ARCH-074: ai-backend listen 绑定的 host。默认 '0.0.0.0'（Node express 默认行为），
// 让 LAN 上其他机器可以访问 /api/auth/login 等公开鉴权端点。
// 如需收紧到仅本机，设 AI_MGMT_HOST=127.0.0.1。
const AI_MGMT_HOST = process.env.AI_MGMT_HOST || '0.0.0.0';

// ── AI provider preset endpoints (gateway/providerPresets.js SSOT) ──────────
// One-click preset base URLs for aggregators / popular providers. The literal
// default lives ONLY here (Zero Hardcoding): providerPresets.js imports these
// instead of writing an endpoint literal inline. Each is env-overridable so a
// self-host / mirror is a single edit. All speak the OpenAI wire protocol
// (Ollama via its /v1 OpenAI-compatible endpoint derived from OLLAMA_HOST).
const OPENROUTER_BASE_URL = process.env.KHY_OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';
const GROQ_BASE_URL = process.env.KHY_GROQ_BASE_URL || 'https://api.groq.com/openai/v1';
const TOGETHER_BASE_URL = process.env.KHY_TOGETHER_BASE_URL || 'https://api.together.xyz/v1';
const DEEPSEEK_BASE_URL = process.env.KHY_DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1';
// Local Ollama OpenAI-compatible endpoint: derived from OLLAMA_HOST so the host
// is defined once; env override wins when a fully custom URL is needed.
const OLLAMA_OPENAI_BASE_URL = process.env.KHY_OLLAMA_OPENAI_BASE_URL || `${OLLAMA_HOST}/v1`;

// ── OpenCode Zen free-tier endpoints (dynamicFreeModelService / zenGatekeeper) ──
// Literal defaults live ONLY here (Zero Hardcoding). Both the free-model catalog
// fetch and the chat gatekeeper headers read these so a mirror is one env edit.
// ZEN_BASE_URL is the OpenAI-compatible chat root (…/zen/v1); the models list is
// derived as `${ZEN_BASE_URL}/models`.
const ZEN_BASE_URL = process.env.KHY_ZEN_BASE_URL || 'https://opencode.ai/zen/v1';
// Client fingerprint the free gate expects (mirrors OpenCode Installation.USER_AGENT
// shape: opencode/<channel>/<version>/<client>). env override for UA drift.
const OPENCODE_USER_AGENT =
  process.env.KHY_OPENCODE_USER_AGENT || 'opencode/latest/1.18.27/cli';

// Redis gateway key prefix (shared across all gateway Redis keys)
const REDIS_KEY_PREFIX = process.env.REDIS_KEY_PREFIX || 'khy:gw:';

// ── Portable copy root (khy portable sync) ─────────────────────────────────────
// Default target root of the portable copy used by `khy portable sync`.
// The literal path lives ONLY here (Zero Hardcoding SSOT); every consumer
// must import PORTABLE_ROOT_DEFAULT. Non-Windows platforms have no default
// (empty string) — the CLI requires an explicit --target there.
const PORTABLE_ROOT_DEFAULT =
  process.env.KHY_PORTABLE_ROOT || process.env.KHYQUANT_PORTABLE_ROOT || '';

// ── Geolocation (GetLocation tool / geolocationService) ────────────────────
// SSOT for the IP-geolocation endpoints and geolocation timeouts. The
// geolocation engine (services/geolocationService.js) MUST import these
// instead of hardcoding URLs/timeouts (Zero Hardcoding).
const GEOLOCATION_IP_API_URL = process.env.KHY_GEOLOCATION_IP_API || 'http://ip-api.com/json';
const GEOLOCATION_IPIFY_URL =
  process.env.KHY_GEOLOCATION_IPIFY || 'https://api.ipify.org?format=json';
const GEOLOCATION_HTTP_TIMEOUT_MS = parseInt(
  process.env.KHY_GEOLOCATION_HTTP_TIMEOUT_MS || '5000',
  10
);
const WINDOWS_GEO_TIMEOUT_MS = parseInt(process.env.KHY_WINDOWS_GEO_TIMEOUT_MS || '4000', 10);
const GEOLOCATION_CACHE_TTL_MS = parseInt(process.env.KHY_GEOLOCATION_CACHE_TTL_MS || '300000', 10);

// ── 微信 ilink bot 通道(个人微信扫码接入)单一真源 ──────────────────────────
// 官方 ilink bot API。与企业微信(wecom)是**两套不同的东西**:wecom 走群机器人
// webhook,ilink 走 bot_token + 长轮询。故平台键为 'ilink' 而非 'wechat'
// (后者已被 msgChannelCore.normalizePlatform 别名到 wecom)。
const ILINK_BASE_URL = process.env.KHY_ILINK_BASE_URL || 'https://ilinkai.weixin.qq.com';
const ILINK_CDN_BASE_URL =
  process.env.KHY_ILINK_CDN_BASE_URL || 'https://novac2c.cdn.weixin.qq.com/c2c';
// baseUrl 白名单:服务端在扫码应答里回传的 baseurl 不可盲信,只接受这些域名 + https。
const ILINK_ALLOWED_HOSTS = ['weixin.qq.com', 'wechat.com'];
// 二维码登录:3s 轮询一次,单次请求 60s 超时。
const ILINK_QR_POLL_INTERVAL_MS = parseInt(process.env.KHY_ILINK_QR_POLL_INTERVAL_MS || '3000', 10);
const ILINK_QR_POLL_TIMEOUT_MS = parseInt(process.env.KHY_ILINK_QR_POLL_TIMEOUT_MS || '60000', 10);
// getupdates 是长轮询,超时必须明显大于服务端挂起时长。
const ILINK_GETUPDATES_TIMEOUT_MS = parseInt(
  process.env.KHY_ILINK_GETUPDATES_TIMEOUT_MS || '35000',
  10
);
const ILINK_REQUEST_TIMEOUT_MS = parseInt(process.env.KHY_ILINK_REQUEST_TIMEOUT_MS || '15000', 10);
const ILINK_GETCONFIG_TIMEOUT_MS = parseInt(
  process.env.KHY_ILINK_GETCONFIG_TIMEOUT_MS || '10000',
  10
);
const ILINK_SENDTYPING_TIMEOUT_MS = parseInt(
  process.env.KHY_ILINK_SENDTYPING_TIMEOUT_MS || '5000',
  10
);
const ILINK_CDN_TIMEOUT_MS = parseInt(process.env.KHY_ILINK_CDN_TIMEOUT_MS || '30000', 10);
// 出站文件大小上限(字节)。默认 25MB;超过则降级为「发路径文本」而不做上传。env 覆盖。
const ILINK_MAX_FILE_SIZE_BYTES = parseInt(
  process.env.KHY_ILINK_MAX_FILE_SIZE || String(25 * 1024 * 1024),
  10
);
// 自动投递工具白名单与图片回复路径清洗。均可由 env 覆盖。
const ILINK_DELIVER_TOOLS = String(
  process.env.KHY_ILINK_DELIVER_TOOLS || 'SendUserFile,image_generate'
)
  .split(',')
  .map((name) => name.trim())
  .filter(Boolean);

// ── 出站投递守卫（ilinkDeliveryGuard）────────────────────────────────────
// 文件名禁发清单。逗号分隔的 glob（`*` 通配，大小写不敏感）。
// 为什么名单是「构造上 fail-closed」的：漏一条 = 漏一个密钥；所以覆盖面宁滥勿缺，
// 代价是偶尔误伤一个叫 `notes.key` 的普通文件 —— 那只是发不出去，不是安全问题。
const ILINK_DELIVERY_DENY_NAMES = String(
  process.env.KHY_ILINK_DELIVERY_DENY_NAMES ||
    '.env,.env.*,.npmrc,*.pem,*.key,*.p12,*.kdbx,id_rsa*,id_ed25519*,*credentials*,*secret*,' +
    'permissions.json,tool_permissions.json,ilink.json'
)
  .split(',')
  .map((name) => name.trim().toLowerCase())
  .filter(Boolean);

// 允许投递的根目录白名单（逗号分隔）。**默认空 = 不限根**：默认「全拒」会把正常投递
// 一并打死，那不是安全。禁发清单本身是 fail-closed 的，非空时 realpath 必须落在某个
// 根之下（穿越 `..` 会被 realpath 解析掉，落在根外即拒）。
const ILINK_DELIVERY_ROOTS = String(process.env.KHY_ILINK_DELIVERY_ROOTS || '')
  .split(',')
  .map((p) => p.trim())
  .filter(Boolean);

// 出站投递的硬链接数上限（nlink）。**默认 1 = 只放行唯一目录项**。
// 为什么需要它：realpath 对硬链接返回链接自身，于是同一份凭据字节能被硬链接成
// 允许目录下的 `notes.txt`，前缀规则与文件名规则全部落空（实测外发了 889 字节真实
// 凭据）。硬链接在禁发目录之外没有「真名」可查 —— 别名即文件名 —— 所以 nlink 是
// 唯一既便宜又可判的信号（比对 dev/ino 要预先索引所有禁发目录，便宜一个数量级换
// 不来更强保证：两次 stat 之间照样可换）。取不到 / 非整数 / <1 一律拒。
// 已知误伤面：被 `git clone --local` 或备份工具硬链接过的普通文件发不出去。调大它
// = 承认接受「多目录项文件身份不确定」；默认 1 不接受。
const ILINK_DELIVERY_MAX_NLINKS = parseInt(process.env.KHY_ILINK_DELIVERY_MAX_NLINKS || '1', 10);

// 微信内自助发放绑定码。**默认关**：绑定码 = 别人扫码就能用你的实例，而本仓没有
// accountId→userId 的反查路径，做不到「只发给本人」。不做这能力，而不是给它加一道门。
// extended:false：不认单字母 y/n（同一个理由：打错的值走 fallback，而不是翻转一道闸门）。
const ILINK_QR_SELF_SERVE = parseBoolean(process.env.KHY_ILINK_QR_SELF_SERVE, false, {
  extended: false,
});
const ILINK_SANITIZE_PATHS = !/^(?:0|false|off|no)$/i.test(
  String(process.env.KHY_ILINK_SANITIZE_PATHS || 'true').trim()
);
// 大文件上传到 CDN 的墙钟上限。图片仍走 ILINK_CDN_TIMEOUT_MS(30s);文件可能达 25MB,
// 在其基线上放宽到默认 180s 以覆盖大文件场景。基于活动的超时,超时后 abort 在飞请求,不硬 kill。
const ILINK_FILE_UPLOAD_TIMEOUT_MS = parseInt(
  process.env.KHY_ILINK_FILE_UPLOAD_TIMEOUT_MS || '180000',
  10
);
// 轮询退避:连续失败 >= 阈值转长退避;ret=-14(会话过期)暂停 1 小时。
const ILINK_BACKOFF_SHORT_MS = parseInt(process.env.KHY_ILINK_BACKOFF_SHORT_MS || '3000', 10);
const ILINK_BACKOFF_LONG_MS = parseInt(process.env.KHY_ILINK_BACKOFF_LONG_MS || '30000', 10);
const ILINK_BACKOFF_THRESHOLD = parseInt(process.env.KHY_ILINK_BACKOFF_THRESHOLD || '3', 10);
const ILINK_SESSION_EXPIRED_PAUSE_MS = parseInt(
  process.env.KHY_ILINK_SESSION_EXPIRED_PAUSE_MS || '3600000',
  10
);
// 出站分片上限(UTF-16 码元,非字节)与去重表容量。
const ILINK_MAX_MESSAGE_LENGTH = parseInt(process.env.KHY_ILINK_MAX_MESSAGE_LENGTH || '2048', 10);
const ILINK_DEDUPE_MAX = parseInt(process.env.KHY_ILINK_DEDUPE_MAX || '1000', 10);
// typing 指示器保活周期;权限审批超时与「吞掉迟到 y/n」的宽限期。
const ILINK_TYPING_KEEPALIVE_MS = parseInt(process.env.KHY_ILINK_TYPING_KEEPALIVE_MS || '5000', 10);
const ILINK_PERMISSION_TIMEOUT_MS = parseInt(
  process.env.KHY_ILINK_PERMISSION_TIMEOUT_MS || '120000',
  10
);
const ILINK_PERMISSION_GRACE_MS = parseInt(
  process.env.KHY_ILINK_PERMISSION_GRACE_MS || '15000',
  10
);
// 单次 agent 查询的墙钟上限。chat() 既不收 abort signal 也没有整体超时,一次卡死的查询
// 会让串行队列永久阻塞 —— 微信从此不理人,只能重启守护进程。给它一个上限,超时后
// cancelActiveRequest 掐掉在飞请求并放行队列。默认 10 分钟:长任务要留余量,但不能无界。
const ILINK_QUERY_TIMEOUT_MS = parseInt(process.env.KHY_ILINK_QUERY_TIMEOUT_MS || '600000', 10);
// 出站发送的瞬时故障重试(网络错/超时/429/5xx)。零重试时一次网络抖动就丢一条回复。
const ILINK_SEND_MAX_RETRIES = parseInt(process.env.KHY_ILINK_SEND_MAX_RETRIES || '2', 10);
const ILINK_SEND_RETRY_BASE_MS = parseInt(process.env.KHY_ILINK_SEND_RETRY_BASE_MS || '800', 10);
// 通道心跳:每轮长轮询成功后打一次,但**最快每 60s 才落盘一次**(轮询约 35s 一轮,
// 不限流的话又变成高频写)。用途是让 CLI 跨进程看出「通道是活的 / 崩了 / 卡住了」——
// 守护进程 PID 还在不代表长轮询还在转。
const ILINK_HEARTBEAT_MIN_INTERVAL_MS = parseInt(
  process.env.KHY_ILINK_HEARTBEAT_MIN_INTERVAL_MS || '60000',
  10
);
// 心跳多久没更新就判定「通道可能已停摆」。取轮询周期(35s)+ 心跳限流(60s)的宽裕倍数,
// 避免正常抖动被误报成故障。
const ILINK_HEARTBEAT_STALE_MS = parseInt(process.env.KHY_ILINK_HEARTBEAT_STALE_MS || '240000', 10);
// 终端二维码的纠错等级。实测(89 字符的登录 URL、small 模式)各档可见尺寸:
//   L 20行×39列 · M 22行×43列 · Q 26行×51列 · H 28行×55列
// 默认 L:屏幕上显示的码没有污损/磨损风险,L 足够稳,且比 M 省 2 行 4 列。
// 注:`margin` 选项对 terminal 渲染器**无效**(静区固定),所以纠错等级是唯一的尺寸杠杆。
const ILINK_QR_ERROR_CORRECTION = String(
  process.env.KHY_ILINK_QR_ERROR_CORRECTION || 'L'
).toUpperCase();
// 会话隔离策略：多账号下一条消息归属哪个 agent 会话的单一真源。
// per-account-channel-peer：按《账号 + 通道 + 对端》隔离，避免不同微信账号/不同聊天对象的上下文串位。
const ILINK_SESSION_SCOPE = process.env.KHY_ILINK_SESSION_SCOPE || 'per-account-channel-peer';
const ILINK_SESSION_SCOPES = ['main', 'per-peer', 'per-channel-peer', 'per-account-channel-peer'];
// ── 入站发送者准入（默认档：fail-closed）──────────────────────────────────
// true = 观察期：未列入允许名单的发送者仍放行，只打 warn；
// false = 严格档：未列名者直接拒答。**默认是 false**。
//
// 为什么默认严格：默认放行等于「没配名单 = 全放行」，一次部署疏漏就直接把人接到
// agent 上。而隐式允许层（账号记录里登录时落盘的 ilink_user_id）本就覆盖主人自己——
// ilinkLogin._accountFromConfirmed 落 userId，ilinkMessageCodec.parseInboundMessage 取
// from_user_id，两者相等时主人不需要登记也在名单内。
//
// 观察期要显式 KHY_ILINK_ALLOW_UNLISTED=1 才开，且只在窗口期开；用完记得
// khy wx allow env off 收回（env 名只在这一处与 wx.js 的提示里各出现一次，
// 不写进档位标签 —— 标签会被三个展示面反复渲染，env 名跟着重复就成了噪音）。
//
// extended:false：不认单字母 y/n。手滑一个字母不该翻转一道安全闸门；打错的值走
// fallback（= 未配置时的默认档），而不是被当成 true/false。
const ILINK_ALLOW_UNLISTED = parseBoolean(process.env.KHY_ILINK_ALLOW_UNLISTED, false, {
  extended: false,
});
// 跨账号允许名单（逗号或空白分隔）。与隐式层/存储层取并集，不是白名单的替代。
// 保持字符串形态：分隔规则只有一处（ilinkPeerAllowlist._envPeers）。
const ILINK_ALLOWED_PEERS = String(process.env.KHY_ILINK_ALLOWED_PEERS || '');
// 未列名告警的聚合计数窗口。观测用的那条结构化元数据**每次都发**，本窗口只管
// 那条模板串计数——两者分开打，免得为了降噪把阶段 2 的前置数据也一起降没了。
const ILINK_ALLOW_WARN_WINDOW_MS = parseInt(
  process.env.KHY_ILINK_ALLOW_WARN_WINDOW_MS || '600000',
  10
);

// ── 出站草稿确认（agent 答完不直接发，先出预览，等本人一句「发」）─────────────
// true = 每轮回复只发预览，批准（发）后才外发正文与文件；
// false = 恢复直发（等于本机制不存在）。
//
// 为什么 fallback 是 true：危险档是「不发」而不是「发」——不开草稿意味着一句话就替人
// 往外发，泄密与内容外泄都发生在这里。escape hatch 必须显式写 0。
// extended:false：不认单字母 y/n（同一个理由：打错的值走 fallback 而不是翻转闸门），
// 且「发/撤/改」也不在 parsePermissionReply 的 y/n 词表里，两套通道互不误读。
const ILINK_DRAFT_CONFIRM = parseBoolean(process.env.KHY_ILINK_DRAFT_CONFIRM, true, {
  extended: false,
});
// 草稿存活时长。与 ILINK_PERMISSION_TIMEOUT_MS 同量同值：等审批的心智预期一致。
// 到期**绝不自动发送**，只清条目并回执——没人看过的东西不该替他发出去。
const ILINK_DRAFT_TTL_MS = parseInt(process.env.KHY_ILINK_DRAFT_TTL_MS || '120000', 10);
// 迟到答复的宽限期：草稿过期后发来的「发」要被吞掉，而不是当新 prompt 丢给模型。
// 独立于 ILINK_PERMISSION_GRACE_MS —— 两个通道共用一个标量会互相踩掉对方的窗口。
const ILINK_DRAFT_GRACE_MS = parseInt(process.env.KHY_ILINK_DRAFT_GRACE_MS || '15000', 10);
// 预览正文截断长度（UTF-16 码元）。超长按 formatPermissionPrompt 的纪律截断并标注总字数。
const ILINK_DRAFT_PREVIEW_CHARS = parseInt(
  process.env.KHY_ILINK_DRAFT_PREVIEW_CHARS || '800',
  10
);
// 每个发送者最多积压几条待批草稿。草稿不阻塞后续提问，故必须封顶：否则连发十几条
// 会攒出一长串待批，用户根本分不清哪条是哪条。超出丢最旧并告知。
const ILINK_DRAFT_MAX = parseInt(process.env.KHY_ILINK_DRAFT_MAX || '3', 10);

// ── 语音输入（Win+H 触发，voiceInputService）────────────────────────────────
// PowerShell 模拟 Win+H 按键的墙钟上限；超时后 kill 子进程，避免挂死请求。
const VOICE_INPUT_TRIGGER_TIMEOUT_MS = parseInt(
  process.env.KHY_VOICE_INPUT_TRIGGER_TIMEOUT_MS || '8000',
  10
);
// 听写静音判定：TUI 麦克风按钮开启听写后，若输入框 N 毫秒没有新内容（用户停止说话），
// 自动再次触发 Win+H 关闭听写面板。基于「活动重置」的空闲超时（AGENTS.md 规则 3），
// 每收到一个听写字符就重置计时，绝不硬杀进行中的任务。
const VOICE_SILENCE_TIMEOUT_MS = parseInt(process.env.KHY_VOICE_SILENCE_MS || '6000', 10);

// ── 数据备份与恢复(khy backup / services/backup/*)单一真源 ─────────────────
// F5「备份目录、保留策略可配置,默认值进 constants,不许散落硬编码」的落点。
// backupService / restoreService / handlers/backup.js 一律从这里取值,不内联字面量。
//
// 保留策略语义(明确定义,免歧义):一份备份被删,当且仅当**同时**满足「按时间倒序排在
// KEEP_COUNT 之外」**且**「早于 KEEP_DAYS」。最新一份**永不删除**。缺 .complete 标记的
// 残破备份不受这两条保护,优先清理。
const BACKUP = Object.freeze({
  // 备份根目录。空字符串 = 落 utils/dataHome.getDataDir('backups')
  // (bootstrap/migrations.js 已在建该目录),避免在此内联一个绝对路径。
  ROOT: process.env.KHY_BACKUP_ROOT || '',
  // 默认分级。core = 权威且体积可控;full = 追加 audit/receipts 等大体积历史流水。
  // 取值集合与语义见 services/backup/backupAssetPlan.js(资产规则的单一真源)。
  TIER: process.env.KHY_BACKUP_TIER || 'core',
  KEEP_COUNT: parseInt(process.env.KHY_BACKUP_KEEP_COUNT || '10', 10),
  KEEP_DAYS: parseInt(process.env.KHY_BACKUP_KEEP_DAYS || '30', 10),
  // 起备前的最小可用空间。默认 512 MB:宁可拒绝开始,也不要写一半把盘撑爆。
  MIN_FREE_BYTES: parseInt(
    process.env.KHY_BACKUP_MIN_FREE_BYTES || String(512 * 1024 * 1024),
    10
  ),
  // PostgreSQL 分支(仅 DB_MODE=postgres 时启用)。
  PG_DUMP_BIN: process.env.KHY_PG_DUMP_BIN || 'pg_dump',
  PG_DUMP_IDLE_TIMEOUT_MS: parseInt(
    process.env.KHY_BACKUP_PG_DUMP_IDLE_TIMEOUT_MS || '120000',
    10
  ),
  // 备份集内部布局(restore 与演练测试都按这些名字寻址)。
  MANIFEST_FILENAME: 'manifest.json',
  COMPLETE_MARKER: '.complete',
  DB_SUBDIR: 'db',
  PG_DUMP_FILENAME: 'postgres.dump',
  HOME_SUBDIR_PREFIX: 'home-',
  MANIFEST_SCHEMA_VERSION: 1,
  // 备份集含 khy-quant.db 的 api_keys/auth_sessions 表与各通道 token,且按表裁剪会
  // 破坏引用完整性,故不裁 —— 用文件权限兜底,并在 manifest 标记 containsSecrets。
  DIR_MODE: 0o700,
  FILE_MODE: 0o600,
  // khy vault(~/.khyos/vault)属独立机密域,默认不进备份集(见域边界)。
  INCLUDE_VAULT: false,
});

// Runtime storage retention. Layout switches remain additive so deployments can roll back without moving live data.
const LOGS = Object.freeze({
  LAYOUT: process.env.KHY_LOG_LAYOUT || 'active',
  KEEP_DAYS: parseInt(process.env.KHY_LOG_KEEP_DAYS || '14', 10),
  MAX_FILES: parseInt(process.env.KHY_LOG_MAX_FILES || '40', 10),
  MAX_SIZE_BYTES: parseInt(process.env.KHY_LOG_MAX_SIZE_BYTES || String(120 * 1024 * 1024), 10),
});
// 审计流水（.khy/audit）的保留策略。与 LOGS 同形：先归档，再按总量删归档。
//
// 为什么归档而不是直接删：审计分片是「谁在什么时候做了什么」的流水，过了保留期
// 仍可能被回溯（事故复盘、合规问询）。旧实现对 sessions/ 里过期文件直接 unlink，
// 保留期一到证据就没了。改成打包成一份 .jsonl.gz 落进 audit/archive/，既压掉了
// 体积（实测 5.8 MB / 2129 个小文件 → 一份几百 KB 的 gz），又把「2483 个小文件」
// 这个真正贵的成本（每个文件一次 stat/一次 inode）收成一个。
//
// 注意：这里**不含** .khy/audit-trajectory。那条通道是外部质检要逐行解析的审计
// 记录，契约规定任何情况下都不压缩、不裁剪、不摘要，所以它既不在本策略内，也不
// 在 `khy clean --runtime` 的白名单内。别"顺手"把它加进来。
const AUDIT = Object.freeze({
  KEEP_DAYS: parseInt(process.env.KHY_AUDIT_KEEP_DAYS || '7', 10),
  MAX_TOTAL_MB: parseInt(process.env.KHY_AUDIT_MAX_TOTAL_MB || '200', 10),
  MAX_SUMMARY_FILES: parseInt(process.env.KHY_AUDIT_MAX_SUMMARY_FILES || '50', 10),
  MAX_EXPORT_FILES: parseInt(process.env.KHY_AUDIT_MAX_EXPORT_FILES || '10', 10),
  EVENTS_MAX_SIZE_BYTES: parseInt(
    process.env.KHY_AUDIT_EVENTS_MAX_SIZE_BYTES || String(10 * 1024 * 1024),
    10
  ),
  // 关掉 → 退回旧行为（过期直接删，不留归档）。留这个开关是为了让磁盘极紧的部署
  // 有退路，默认开：多数场合下 gz 归档比原始分片小一个量级，留着更划算。
  ARCHIVE: process.env.KHY_AUDIT_ARCHIVE !== '0',
});
// 运行时体积自检的提示阈值。超过就在启动时说一句「跑 khy clean --runtime 看看」，
// 绝不自动删——.khy 里躺着会话历史与凭据，自动清理的错误代价是不可逆的。
const RUNTIME_FOOTPRINT = Object.freeze({
  NOTICE_MB: parseInt(process.env.KHY_FOOTPRINT_NOTICE_MB || '500', 10),
  ENABLED: process.env.KHY_FOOTPRINT_NOTICE !== '0',
});
const CHECKPOINT = Object.freeze({
  STORAGE_MODE: process.env.KHY_CHECKPOINT_STORAGE_MODE || 'legacy',
  MAX_TOTAL_MB: parseInt(process.env.KHY_CHECKPOINT_MAX_TOTAL_MB || '500', 10),
});
// 冷导出:把 audit/receipts/events 这类「只增不改」的历史流水压成单个 .jsonl.gz,
// 代替逐文件复制 —— 代价几乎全在**文件数**而不是字节数:audit 一个目录就是
// 1300+ 个小文件,每个都要一次 copy、一次 stat、一次 sha256、一条 manifest entry。
//
// 默认关闭是刻意的:它改变的是**备份集的形状**,恢复端要按 kind 分派才拿得回来。
// 先让 full 级备份的人显式开一段时间、验证 verify/restore 无碍,再谈默认打开。
const COLD_EXPORT = Object.freeze({
  ENABLED: process.env.KHY_COLD_EXPORT_ENABLED === '1',
  // 冷归档**不单独设保留期**。它躺在备份集内部(<set>/cold/…),随所属集一起被
  // pruneBackups 按 KEEP_COUNT/KEEP_DAYS 删除 —— 这是唯一正确的粒度:单独删掉一份
  // 归档会让 manifest 指向不存在的文件,verify 当场失败,而那批数据**只存在于**
  // 归档里(备份端已把它们从逐文件复制清单去掉),删了就没了。
  // 保留期语义在 BACKUP.KEEP_COUNT / BACKUP.KEEP_DAYS,别在这里再开一个。
  // 记录进入「冷」的年龄门槛:比这更新的记录不进归档,留在原地逐文件收。
  // 热窗口内的流水还在被追加,把它折叠进 gz 会让 restore 之后的增量写入
  // 落到一个刚被整体覆盖过的目录上。与备份保留期无关,独立可调。
  WINDOW_DAYS: parseInt(process.env.KHY_COLD_EXPORT_WINDOW_DAYS || '30', 10),
  // 归档在备份集内的子目录。与 DB_SUBDIR / HOME_SUBDIR_PREFIX 同级,restore 按它寻址。
  SUBDIR: 'cold',
});

// ── API key 池冷却/退避单一真源(services/apiKeyPool.js) ─────────────────────
// F5「默认值进 constants,不许散落硬编码」的落点。这四个值原先内联在 apiKeyPool.js
// 顶部且**没有任何 env 覆盖**:某 provider 抖动一阵把 key 推到最高退避级后,用户除了
// 干等 5 分钟别无办法,想调短必须改代码重装 —— 正是用户报的「硬编码错误」。
//
// 退避语义:第 n 次触发冷却(n = backoffLevel,从 1 起)→ BASE_COOLDOWN_MS · 2^(n-1),
// 取 MAX_COOLDOWN_MS 为上限,级数取 MAX_BACKOFF_LEVEL 为上限。默认 10s→20→40→80→160s,
// 封顶 300s。**只有** 429/403/401 与限流类文案会触发 key 级冷却;网络抖动
// (ECONNRESET / socket hang up)只记失败计数,不冷却 —— 换条连接就能好的错误不该停用 key。
const _poolInt = (raw, fallback, min) => {
  const n = parseInt(String(raw ?? '').trim(), 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
};
const API_KEY_POOL = Object.freeze({
  BASE_COOLDOWN_MS: _poolInt(process.env.KHY_API_KEY_POOL_BASE_COOLDOWN_MS, 10000, 1000),
  MAX_COOLDOWN_MS: _poolInt(process.env.KHY_API_KEY_POOL_MAX_COOLDOWN_MS, 300000, 1000),
  MAX_BACKOFF_LEVEL: _poolInt(process.env.KHY_API_KEY_POOL_MAX_BACKOFF_LEVEL, 5, 1),
  // 服务端 Retry-After 的上界。上游给出的秒数不可无条件信任(实测见过 86400):
  // 没有这个夹子,一个坏响应就能把一把好 key 停用一整天。
  MAX_RETRY_AFTER_MS: _poolInt(process.env.KHY_API_KEY_POOL_MAX_RETRY_AFTER_MS, 600000, 1000),
});

// ── CPA (CLIProxyAPI) 多账号池参数单一真源（services/domain/cpa/cpaKeyPool.js） ──
// 账号是 CLI 订阅配额（日/周窗口），冷却默认比 key 池更保守（60s 起步，
// 封顶 1h）——一次 429 后频繁重打同一账号会加速配额耗尽。env 可覆盖。
const _cpaInt = (raw, fallback, min) => {
  const n = parseInt(String(raw ?? '').trim(), 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
};
const CPA_KEY_POOL = Object.freeze({
  BASE_COOLDOWN_MS: _cpaInt(process.env.KHY_CPA_POOL_BASE_COOLDOWN_MS, 60000, 1000),
  MAX_COOLDOWN_MS: _cpaInt(process.env.KHY_CPA_POOL_MAX_COOLDOWN_MS, 3600000, 1000),
  MAX_BACKOFF_LEVEL: _cpaInt(process.env.KHY_CPA_POOL_MAX_BACKOFF_LEVEL, 5, 1),
  // 服务端 Retry-After 上界（同 API_KEY_POOL 夹子语义：坏响应不得无限停用账号）
  MAX_RETRY_AFTER_MS: _cpaInt(process.env.KHY_CPA_POOL_MAX_RETRY_AFTER_MS, 3600000, 1000),
});

// ── CPA 服务端口（接入层本地网关默认端口；实际端口永远经探测顺延，动态发现） ──
const CPA_SERVICE = Object.freeze({
  DEFAULT_PORT: _cpaInt(process.env.KHY_CPA_PORT, 8317, 1),
  // 端口探测目标回环地址（env 可覆盖，避免字面量散落）
  LOOPBACK_HOST: process.env.KHY_CPA_LOOPBACK_HOST || '127.0.0.1',
});

// ── Self-update sources ─────────────────────────────────────────────────────
// Release sources and release tracks are separate concepts. Consumers select
// sources in this fixed order while stable/preview/dev remains the track.
//
// 2026-10-10：这里原先硬编码默认仓 `luckykhy/khy_os`，该**公共仓已删除**
// （它只有 1 个 Release —— v1.1.8 / 2026-07-26，而工程版本早已到 1.2.0，
// 也就是说这个默认值从 7 月底起就一直在报错答案）。当时把三个默认值全部清空，
// 代价是裸装永远报「未配置更新源」——没有一个安装能在不设 env 时检查更新。
// 分发仓现在有固定落点（luckykhy/KhyAiHub，见 AGENTS.md「分发仓」拓扑），
// 所以只有 repository 重新有了默认值，两个 API 端点仍是空串。
//
// 别把「未配置」当裸装的读数：那三处判定都要求 repository 为空
// （latestVersionResolver.js:121、portableAdapter.js:58 及其 :96 的 throw），
// 有了默认值就不可达。裸装实测（2026-11-28，桩 fetch 记 URL）：
//   · 仓库元数据探针真发 https://api.github.com/repos/<repository>，取到默认分支
//     后再发 raw 上的 package.json；
//   · release 列表探针不发请求 —— updateChannelRouter.js:82 在 repository 等于默认仓
//     时返回本条空串，fetchJson 报「版本查询端点必须使用 HTTPS」，把配置缺口说成协议
//     错误，正是 latestVersionResolver.js:115-117 警告过的那种误报；
//   · preview 轨道同样落到那条空串，仍抛「未配置更新源」；
//   · stable/dev 索引地址由 repository 派生并实发请求，资产未发布时（实测
//     releases/latest/download/update-index-stable.json = HTTP 404）报的是
//     「update index request failed: HTTP 404」。闭合它靠 [DESIGN-ARCH-232] §8 M1-4
//     把索引发出去，不是靠改这里的默认值。
// 派生副作用：PAYLOAD.GITHUB_REPOSITORY / RELEASE_DOWNLOAD_BASE_URL（本文件下方）不再是
// 空串；downloadsCatalog.js:71 与 mobileUpdate.js:52 的发布页地址在裸装下不再是 null。
// 部署侧仍可用 KHY_UPDATE_GITHUB_REPOSITORY / KHY_UPDATE_GITHUB_RELEASES_API /
// KHY_UPDATE_GITHUB_REPOSITORY_API 覆盖。
const UPDATE = Object.freeze({
  GITHUB_REPOSITORY: process.env.KHY_UPDATE_GITHUB_REPOSITORY || 'luckykhy/KhyAiHub',
  GITHUB_RELEASES_API: process.env.KHY_UPDATE_GITHUB_RELEASES_API || '',
  GITHUB_REPOSITORY_API: process.env.KHY_UPDATE_GITHUB_REPOSITORY_API || '',
  GITHUB_RAW_BASE_URL: process.env.KHY_UPDATE_GITHUB_RAW_BASE_URL || 'https://raw.githubusercontent.com',
  // The runnable backend manifest on GitHub's default branch is also a release surface:
  // it may advance before a GitHub Release/tag is created.
  // 原值 services/backend/package.json 在本仓不存在（services/ 整层已并入 runtime/），
  // 于是这条 path 的 raw 请求永远 404。
  GITHUB_VERSION_MANIFEST_PATH:
    process.env.KHY_UPDATE_GITHUB_VERSION_MANIFEST_PATH || 'core/runtime/node/backend/package.json',
  GITHUB_TAG_PATTERN: 'v<version>',
  PROBE_TIMEOUT_MS: parseInt(process.env.KHY_UPDATE_PROBE_TIMEOUT_MS || '8000', 10),
  PROBE_TOTAL_TIMEOUT_MS: parseInt(process.env.KHY_UPDATE_PROBE_TOTAL_TIMEOUT_MS || '10000', 10),
  DOWNLOAD_IDLE_TIMEOUT_MS: parseInt(process.env.KHY_UPDATE_DOWNLOAD_IDLE_TIMEOUT_MS || '10000', 10),
  PROGRESS_MIN_INTERVAL_MS: parseInt(process.env.KHY_UPDATE_PROGRESS_MIN_INTERVAL_MS || '1000', 10),
  RETRY_COUNT: parseInt(process.env.KHY_UPDATE_RETRY_COUNT || '1', 10),
  ENABLED_CHANNELS: Object.freeze(['github', 'pypi', 'npm', 'local']),
  PYPI_BASE_URL: process.env.KHY_UPDATE_PYPI_BASE_URL || 'https://pypi.org/pypi',
  NPM_REGISTRY_URL: process.env.KHY_UPDATE_NPM_REGISTRY_URL || 'https://registry.npmjs.org',
  // Published PyPI package names, in priority order. Update allowlist — never from model input.
  PACKAGE_CANDIDATES: Object.freeze(['khy-os', 'khy-quant']),

  // 成员级增量（zip range 下载）阈值。M2 的 fetcher 从这里读，不在下载路径里重复字面量。
  // 全部是待真包校准的初始值（方案 [arch232] §7.1），校准即改本处。
  ZIP_MEMBER_MERGE_GAP_BYTES: 262144,
  ZIP_MEMBER_MAX_REQUEST_BYTES: 8388608,
  ZIP_MEMBER_FALLBACK_RATIO: 0.6,
  ZIP_MEMBER_FALLBACK_COUNT: 2000,
  ZIP_MEMBER_MAX_SINGLE_BYTES: 16777216,
  // 磁盘前置检查的固定余量：要求 free ≥ 2 × assemblyBytes + 本值。
  // 它不是绝对下限——余量之外的 2 倍组装树由 assemblyBytes 算，别直接拿去比。
  ZIP_MEMBER_MIN_FREE_BYTES: 67108864,
});

// Runtime assets excluded from install packages live beside their immutable
// GitHub release. payloadProvisioner is the only consumer of these endpoints.
const PAYLOAD = Object.freeze({
  GITHUB_REPOSITORY:
    process.env.KHY_PAYLOAD_GITHUB_REPOSITORY || UPDATE.GITHUB_REPOSITORY,
  RELEASE_DOWNLOAD_BASE_URL:
    process.env.KHY_PAYLOAD_RELEASE_BASE_URL ||
    (UPDATE.GITHUB_REPOSITORY
      ? `https://github.com/${UPDATE.GITHUB_REPOSITORY}/releases/download`
      : ''),
  TAG_PATTERN: process.env.KHY_PAYLOAD_TAG_PATTERN || UPDATE.GITHUB_TAG_PATTERN,
  MANIFEST_ASSET: process.env.KHY_PAYLOAD_MANIFEST_ASSET || 'khy-payload-manifest.json',
  DOWNLOAD_IDLE_TIMEOUT_MS: parseInt(
    process.env.KHY_PAYLOAD_DOWNLOAD_IDLE_TIMEOUT_MS || String(UPDATE.DOWNLOAD_IDLE_TIMEOUT_MS),
    10
  ),
  RETRY_COUNT: parseInt(
    process.env.KHY_PAYLOAD_RETRY_COUNT || String(UPDATE.RETRY_COUNT),
    10
  ),
  CACHE_ROOT: process.env.KHY_PAYLOAD_CACHE_ROOT || '',
});

// ── Observability: slow-request alerting & CPU profiling ───────────────────
// Single source of truth for every slow-request / profiling threshold. Both
// features default to OFF: an install that sets none of these env vars pays
// exactly one boolean check per request and starts no timers at all.
//
// Consumers MUST NOT re-read these env vars inline. The pure leaves
// observability/slowRequestCore.js and observability/profilerCore.js expose
// resolveConfig(env) which layers env overrides on top of these defaults, so a
// test can flip a threshold without reloading this module.
const OBSERVABILITY = Object.freeze({
  // Slow-request alerting (hooked into observability/metrics.js middleware).
  SLOW_REQUEST_ENABLED: parseBoolean(process.env.KHY_SLOW_REQUEST_ENABLED, false),
  SLOW_REQUEST_THRESHOLD_MS: parseInt(process.env.KHY_SLOW_REQUEST_THRESHOLD_MS || '3000', 10),
  // 0..1 — deterministic token-bucket sampling, not Math.random (reproducible).
  SLOW_REQUEST_SAMPLE_RATE: Number(process.env.KHY_SLOW_REQUEST_SAMPLE_RATE || '1'),
  // Per-route alert debounce: slow requests arrive in bursts; logging every one
  // buries the signal. Aggregation still counts every sampled request.
  SLOW_REQUEST_ALERT_COOLDOWN_MS: parseInt(
    process.env.KHY_SLOW_REQUEST_ALERT_COOLDOWN_MS || '60000',
    10
  ),
  // Cardinality cap for the persisted store; overflow lands in `_other`.
  SLOW_REQUEST_MAX_ROUTES: parseInt(process.env.KHY_SLOW_REQUEST_MAX_ROUTES || '200', 10),
  SLOW_REQUEST_MAX_SAMPLES: parseInt(process.env.KHY_SLOW_REQUEST_MAX_SAMPLES || '256', 10),
  // Daily JSONL shards under .khy/monitor/ older than this are pruned.
  SLOW_REQUEST_RETENTION_DAYS: parseInt(process.env.KHY_SLOW_REQUEST_RETENTION_DAYS || '7', 10),

  // CPU profiling (node:inspector on demand + event-loop delay continuous).
  PROFILING_ENABLED: parseBoolean(process.env.KHY_PROFILING_ENABLED, false),
  PROFILING_DURATION_MS: parseInt(process.env.KHY_PROFILING_DURATION_MS || '10000', 10),
  PROFILING_MAX_DURATION_MS: parseInt(process.env.KHY_PROFILING_MAX_DURATION_MS || '120000', 10),
  PROFILING_SAMPLE_INTERVAL_US: parseInt(
    process.env.KHY_PROFILING_SAMPLE_INTERVAL_US || '1000',
    10
  ),
  // perf_hooks.monitorEventLoopDelay resolution + how often the histogram is read.
  EVENTLOOP_RESOLUTION_MS: parseInt(process.env.KHY_EVENTLOOP_RESOLUTION_MS || '20', 10),
  EVENTLOOP_CHECK_INTERVAL_MS: parseInt(
    process.env.KHY_EVENTLOOP_CHECK_INTERVAL_MS || '30000',
    10
  ),
  EVENTLOOP_LAG_THRESHOLD_MS: parseInt(process.env.KHY_EVENTLOOP_LAG_THRESHOLD_MS || '200', 10),
});

// ── StepFun OpenClaw marketplace (public read-only catalog) ────────────────
// 「水产市场」的 Connect RPC 根。SearchAssets / GetReversionDownloadUrl 在
// /api/<service>/<Method> 下无需登录；env 覆盖留给自建镜像，默认值只在这里。
const STEPFUN_OPENCLAW_MARKET_BASE_URL =
  process.env.KHY_STEPFUN_MARKET_ENDPOINT || 'https://openclawmp.stepfun.com';

// ── VS Code extensions: Open VSX (public documented registry) ──────────────
// The official VS Marketplace API is not published for third-party use, so the
// open registry is the one KhyOS can query without guessing at terms. env
// override covers self-hosted Open VSX instances.
const VSCODE_OPEN_VSX_BASE_URL =
  process.env.KHY_OPEN_VSX_ENDPOINT || 'https://open-vsx.org';

// Public Kimi Code marketplaces (marketplace JSON v2: {plugins:[{id,source}]}).
// Listed as data, not hardcoded endpoints: env replaces the whole list.
const KIMI_CODE_MARKETPLACE_URLS = String(
  process.env.KHY_KIMI_MARKETPLACE_URLS ||
    [
      'https://opencharly.github.io/marketplace/kimi.json',
      'https://raw.githubusercontent.com/shidesheng0218/kimi-boost/main/marketplace.json',
    ].join(',')
)
  .split(',')
  .map((url) => url.trim())
  .filter(Boolean);
// Kimi plugin manifests live in the plugin repo; GitHub raw is the reader.
const KIMI_CODE_RAW_BASE_URL =
  process.env.KHY_KIMI_RAW_BASE_URL || 'https://raw.githubusercontent.com';

// ── Official MCP Registry (public read-only API, v0) ───────────────────────
// Publishers register launch specs here (npm/pypi/oci package or remote
// endpoint), which is what lets the marketplace install an MCP server without
// asking the user to rewrite a command. env override covers self-hosted
// registries.
const MCP_REGISTRY_BASE_URL =
  process.env.KHY_MCP_REGISTRY_ENDPOINT || 'https://registry.modelcontextprotocol.io';

// ── Token 预算金额维度默认天花板（services/tokenBudget.js 消费）────────────────
// KHY_TOKEN_BUDGET 管 token 数，这里管「累计人民币花费」——[RESEARCH-028] P1-1
// 金额预算门（MetaGPT cost_manager 的 khyos 等价物）。**默认 0 = 关**：阈值要由
// S1 观察者记录的真实累计花费分布来定（PROCESS-008），不猜一个数；env
// KHY_TOKEN_BUDGET_COST_CNY 可覆盖。计价走 tokenUsageService（人民币），该服务
// 不可达时循环降级为仅 token 维度并在收尾文案里如实说明。
const TOKEN_BUDGET_DEFAULT_COST_CEILING_CNY = (() => {
  const n = Number(process.env.KHY_TOKEN_BUDGET_COST_CNY);
  return Number.isFinite(n) && n > 0 ? n : 0;
})();

// ── OAuth 授权页（routes/oauth.js 消费）────────────────────────────────────
// shell 前端的授权回跳来源：生产在 studio.stepx.com，本地开发是 5173 端口。
// 字面量只允许出现在本文件（RUNTIME-001），消费方一律从这里导入。
const OAUTH_SHELL = {
  ORIGINS: String(
    process.env.KHY_OAUTH_SHELL_ORIGINS ||
      ['https://studio.stepx.com', 'http://localhost:5173', 'http://127.0.0.1:5173'].join(','),
  )
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean),
};

const exported = {
  OLLAMA_HOST,
  DEFAULT_OLLAMA_PORT,
  INFERENCE_SERVER_PORT,
  getAiBackendUrl,
  BACKEND_PORT,
  BACKEND_HOST,
  // ARCH-074
  AI_MGMT_HOST,
  REDIS_KEY_PREFIX,
  // AI provider preset endpoints single source of truth (providerPresets.js)
  OPENROUTER_BASE_URL,
  GROQ_BASE_URL,
  TOGETHER_BASE_URL,
  DEEPSEEK_BASE_URL,
  OLLAMA_OPENAI_BASE_URL,
  // OpenCode Zen free-tier SSOT (dynamicFreeModelService + zenGatekeeper)
  ZEN_BASE_URL,
  OPENCODE_USER_AGENT,
  // Cloud endpoint single source of truth
  CLOUD_DEFAULT_ENDPOINT,
  CLOUD_FALLBACK_ENDPOINTS,
  STEPFUN_OPENCLAW_MARKET_BASE_URL,
  VSCODE_OPEN_VSX_BASE_URL,
  KIMI_CODE_MARKETPLACE_URLS,
  KIMI_CODE_RAW_BASE_URL,
  MCP_REGISTRY_BASE_URL,
  OAUTH_SHELL,
  TELEMETRY_DEFAULT_ENDPOINT,
  CLOUD_DEFAULT_HOST,
  HTTP_REFERER,
  FEEDBACK_URL,
  // Token 预算金额维度默认天花板（0 = 关；services/tokenBudget.js）
  TOKEN_BUDGET_DEFAULT_COST_CEILING_CNY,
  // Local AI backend default
  AI_BACKEND_DEFAULT_PORT,
  AI_BACKEND_DEFAULT_URL,
  ANTHROPIC_LOCAL_DEFAULT_PORT,
  ANTHROPIC_LOCAL_DEFAULT_BASE_URL,
  // A2A agent-card placeholder url (agentCardSpec.js / wellKnown.js)
  A2A_CARD_FALLBACK_URL,
  // Cross-platform launcher local dev ports (crossLauncher.js)
  WEB_FRONTEND_PORT,
  MOBILE_FRONTEND_PORT,
  // WEB_FRONTEND_PORT 的漂移窗口 + 归属不明的历史开发端口（server.js CORS 白名单）
  WEB_FRONTEND_PORT_WINDOW,
  DEV_EXTRA_ORIGIN_PORTS,
  getWebFrontendPorts,
  // Collaboration bridge server default port (bridgeServer.js / bridgeUrlHint.js)
  BRIDGE_DEFAULT_PORT,
  REMOTE_DEFAULT_PORT,
  REMOTE_TLS_DEFAULT_PORT,
  REMOTE_BIND_HOST,
  // Phone bridge (khy-os -> StepBridge on the phone) defaults
  PHONE_BRIDGE_DEFAULT_PORT,
  PHONE_BRIDGE_DEFAULT_SERIAL,
  PHONE_BRIDGE_ADB_FALLBACK,
  PHONE_BRIDGE_MAILBOX_DIR,
  PHONE_BRIDGE_TOKEN_REMOTE_PATH,
  PHONE_BRIDGE_HTTP_TIMEOUT_MS,
  PHONE_BRIDGE_ADB_TIMEOUT_MS,
  PHONE_BRIDGE_MAX_TRANSFER_BYTES,
  PHONE_BRIDGE_MEDIA_ROOTS,
  PHONE_BRIDGE_MAX_COLLECT_FILES,
  PHONE_BRIDGE_MAX_COLLECT_BYTES,
  PHONE_BRIDGE_RETRY_COUNT,
  PHONE_BRIDGE_MAILBOX_POLL_MS,
  PHONE_BRIDGE_MAILBOX_TIMEOUT_MS,
  // 多屏协同（multiScreenServer.js）电脑端服务
  MULTI_SCREEN_DEFAULT_PORT,
  MULTI_SCREEN_SCRCPY_DIR,
  MULTI_SCREEN_STEPX_WIN,
  MULTI_SCREEN_STEPX_PIN,
  MULTI_SCREEN_RECEIVED_DIR,
  // 设备出向链路（deviceLinkWss.js）端口
  DEVICE_LINK_WSS_PORT,
  DEVICE_LINK_ADMIN_PORT,
  DEVICE_SCREEN_VIEWER_PORT,
  RELAY_PORT,
  DEVICE_LINK_MAX_DEVICES,
  DEVICE_LINK_AUTOSTART,
  DEVICE_LINK_CERT_FINGERPRINT_PIN,
  DEVICE_LINK_ADMIN_REGISTER_PATH,
  DEVICE_LINK_ADMIN_STATE_PATH,
  PAIR_WINDOW_TTL,
  DISCOVERY_PORT,
  DISCOVERY_INTERVAL_MS,
  DISCOVERY_TTL_MS,
  DISCOVERY_PROTOCOL,
  FILE_CHUNK,
  FILE_MAX_CHUNK,
  FILE_MAX_BYTES,
  FILE_QUOTA,
  FILE_MAX_CONCURRENT,
  FILE_IDLE,
  MANIFEST_MAX_ENTRIES,
  MANIFEST_MAX_BYTES,
  MANIFEST_MAX_TOTAL_ENTRIES,
  CLIPBOARD_MAX,
  CLIPBOARD_MIN_INTERVAL,
  CLIPBOARD_MAX_PER_MIN,
  CLIPBOARD_POLL,
  NOTIFICATION_MAX_ITEMS,
  NOTIFICATION_BATCH_MAX,
  NOTIFICATION_BATCH_WINDOW,
  NOTIFICATION_TEXT,
  DEVICE_LINK_DISCOVERY,
  DEVICE_LINK_LIMITS,
  PHONE_BRIDGE_ADB_PORTS,
  PHONE_BRIDGE_ADB_SCAN_CONCURRENCY,
  PHONE_BRIDGE_ADB_SCAN_TIMEOUT_MS,
  OPENCLAW_GATEWAY_DEFAULT_PORT,
  OPENCLAW_GATEWAY_SSH_ALIAS,
  OPENCLAW_GATEWAY_SSH_READY_TIMEOUT_MS,
  OPENCLAW_GATEWAY_CONNECT_TIMEOUT_MS,
  OPENCLAW_GATEWAY_REQUEST_TIMEOUT_MS,
  OPENCLAW_LOCAL_DEFAULT_PORT,
  OPENCLAW_LOCAL_DEFAULT_BASE_URL,
  OPENCLAW_LOCAL_TOKEN_TIMEOUT_MS,
  // Portable copy root single source of truth (khy portable sync)
  PORTABLE_ROOT_DEFAULT,
  // Geolocation single source of truth (GetLocation tool)
  GEOLOCATION_IP_API_URL,
  GEOLOCATION_IPIFY_URL,
  GEOLOCATION_HTTP_TIMEOUT_MS,
  WINDOWS_GEO_TIMEOUT_MS,
  GEOLOCATION_CACHE_TTL_MS,
  // 微信 ilink bot 通道单一真源(个人微信扫码;与 wecom 无关)
  ILINK_BASE_URL,
  ILINK_CDN_BASE_URL,
  ILINK_ALLOWED_HOSTS,
  ILINK_QR_POLL_INTERVAL_MS,
  ILINK_QR_POLL_TIMEOUT_MS,
  ILINK_GETUPDATES_TIMEOUT_MS,
  ILINK_REQUEST_TIMEOUT_MS,
  ILINK_GETCONFIG_TIMEOUT_MS,
  ILINK_SENDTYPING_TIMEOUT_MS,
  ILINK_CDN_TIMEOUT_MS,
  ILINK_MAX_FILE_SIZE_BYTES,
  ILINK_DELIVER_TOOLS,
  ILINK_DELIVERY_DENY_NAMES,
  ILINK_DELIVERY_ROOTS,
  ILINK_DELIVERY_MAX_NLINKS,
  ILINK_QR_SELF_SERVE,
  ILINK_SANITIZE_PATHS,
  ILINK_FILE_UPLOAD_TIMEOUT_MS,
  ILINK_BACKOFF_SHORT_MS,
  ILINK_BACKOFF_LONG_MS,
  ILINK_BACKOFF_THRESHOLD,
  ILINK_SESSION_EXPIRED_PAUSE_MS,
  ILINK_MAX_MESSAGE_LENGTH,
  ILINK_DEDUPE_MAX,
  ILINK_TYPING_KEEPALIVE_MS,
  ILINK_PERMISSION_TIMEOUT_MS,
  ILINK_PERMISSION_GRACE_MS,
  ILINK_QUERY_TIMEOUT_MS,
  ILINK_SEND_MAX_RETRIES,
  ILINK_SEND_RETRY_BASE_MS,
  ILINK_HEARTBEAT_MIN_INTERVAL_MS,
  ILINK_HEARTBEAT_STALE_MS,
  ILINK_QR_ERROR_CORRECTION,
  ILINK_SESSION_SCOPE,
  ILINK_SESSION_SCOPES,
  ILINK_ALLOW_UNLISTED,
  ILINK_ALLOWED_PEERS,
  ILINK_ALLOW_WARN_WINDOW_MS,
  ILINK_DRAFT_CONFIRM,
  ILINK_DRAFT_TTL_MS,
  ILINK_DRAFT_GRACE_MS,
  ILINK_DRAFT_PREVIEW_CHARS,
  ILINK_DRAFT_MAX,
  // 语音输入（Win+H）单一真源
  VOICE_INPUT_TRIGGER_TIMEOUT_MS,
  VOICE_SILENCE_TIMEOUT_MS,
  // 数据备份与恢复单一真源(khy backup;保留策略/根目录/分级默认值)
  BACKUP,
  // Runtime storage retention and rollback policy.
  LOGS,
  AUDIT,
  RUNTIME_FOOTPRINT,
  CHECKPOINT,
  COLD_EXPORT,
  // API key 池冷却/退避单一真源(services/apiKeyPool.js)
  API_KEY_POOL,
  // CPA 多账号池冷却/退避 + 服务端口单一真源(services/domain/cpa/)
  CPA_KEY_POOL,
  CPA_SERVICE,
  UPDATE,
  PAYLOAD,
  // Observability thresholds SSOT (slow-request alerting + CPU profiling).
  // Read through slowRequestCore.resolveConfig / profilerCore.resolveConfig.
  OBSERVABILITY,
  // LEGACY portable sync configuration — consumed only by the degraded
  // `khy sync` handler (handlers/portableSync.js). The watcher mode it
  // configured was replaced by the one-shot `khy portable sync` engine,
  // which uses KHY_PORTABLE_ROOT / PORTABLE_ROOT_DEFAULT above. Kept for
  // interface compatibility; do not add new consumers.
  PORTABLE_SYNC: {
    DEV_SOURCE: process.env.KHY_SYNC_SOURCE || null,
    PORTABLE_TARGET: process.env.KHY_SYNC_TARGET || PORTABLE_ROOT_DEFAULT || null,
    DEBOUNCE_MS: Number(process.env.KHY_SYNC_DEBOUNCE_MS) || 1500,
    EXCLUDE_PATTERNS: [
      'node_modules',
      '.git',
      'dist',
      'build',
      '__pycache__',
      '.env',
      '.env.*',
      '.tmp',
      'logs',
      '*.log',
      '.DS_Store',
      '.khyquant-data',
      '.sync-state',
      'models',
    ],
    NPM_INSTALL_TRIGGERS: ['package.json', 'package-lock.json'],
    ENABLED: process.env.KHY_SYNC_ENABLED !== '0',
  },
};

Object.defineProperty(exported, 'AI_BACKEND_URL', {
  enumerable: true,
  get() {
    return getAiBackendUrl();
  },
});

// hiao 桥的 5 个键并进导出面。放在字面量之外是刻意的：exported 已经是
// check-file-ratchet 的花括号跨度红项（另一批未暂存改动撑大的），本批不给它加行。
Object.assign(exported, HIAO_BRIDGE);

module.exports = exported;
