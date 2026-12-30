import request from '@/api/request';

// Login capability discovery. Called once per session by the login surface; the
// result is cached because the server does not expose per-user information here.
//
// The fallback is deliberately the *least* permissive shape: if the backend is
// old or unreachable, the login page hides optional login methods and shows no
// recovery link, rather than rendering a button that 404s. That is the whole
// point of this endpoint — the frontend must never guess.
const FALLBACK_CAPABILITIES = {
  passwordLogin: true,
  registration: false,
  oauthProviders: [],
  qrLogin: { enabled: false, ttlSeconds: 0 },
  cliTokenLogin: false,
  webauthn: false,
  changePassword: false,
  securityQuestion: false,
  defaultAdminAvailable: false,
  passwordReset: { mode: 'none' },
  setupRequired: false,
};

let capabilitiesPromise = null;

// Pure on purpose: the envelope unwrap and the fail-soft default are the two
// things that would silently hide a missing login method, so they get their own
// unit tests instead of being buried inside the axios call.
export function resolveCapabilities(envelope) {
  const payload = envelope && typeof envelope.data === 'object' && envelope.data ? envelope.data : envelope;
  return { ...FALLBACK_CAPABILITIES, ...payload };
}

export function getAuthCapabilities() {
  if (!capabilitiesPromise) {
    capabilitiesPromise = request
      .get('/api/auth/capabilities', { silent: true })
      .then(({ data }) => resolveCapabilities(data))
      .catch(() => ({ ...FALLBACK_CAPABILITIES }));
  }
  return capabilitiesPromise;
}

// Recover the cache after a logout-driven config reload; login methods are a
// server property, not a user property, so this is normally never needed.
export function resetAuthCapabilities() {
  capabilitiesPromise = null;
}

// The reset endpoints build a Sequelize `where` from whichever of `username`
// and `email` is present, preferring the username clause. Sending an address as
// `username` would look up a user literally named "a@b.com" and miss.
export function splitAccount(raw) {
  const account = String(raw || '').trim();
  if (!account) return {};
  return account.includes('@') ? { email: account } : { username: account };
}

// Map a rejected login promise to a user-facing sentence.
//
// Every answer follows the repo's error contract (AGENTS.md rule 2.2), quoted
// verbatim: 「{问题一句话}：{识别码}，{用户能做的具体动作}」. A bare "登录失败" forces the user
// to guess, which is how "我明明注册过" turns into a support round-trip.
//
// Two shapes arrive here and both must be read, or real information is dropped:
//   · Khy envelope (apiResponse.fail) → `{ success:false, error:{ code, message, … } }`
//   · errorHandler fallback / ai-backend → `{ success:false, message, hint }` (flat)
// The old implementation read only the flat `message`, so on the Khy envelope
// `serverMsg` was always empty and the server's specific answer never reached the
// user. That is why "账号不存在" used to render as "用户名或密码错误".
//
// Ordering is load-bearing: the AUTH_USER_NOT_FOUND branch MUST precede the
// generic 401 branch, because the backend now returns two different truths under
// the same status code (see the safety-tradeoff comment in routes/auth.js).
export function mapLoginError(err) {
  const status = err?.response?.status;
  const data = err?.response?.data;
  const env = data?.error && typeof data.error === 'object' ? data.error : null;
  const code = String(env?.code || data?.code || '').trim();
  const serverMsg = String(env?.message || data?.message || '').trim();
  const localMsg = String(err?.message || '').trim();

  if (status === 429) {
    return '限流 (429)：登录请求过多，请稍后重试或稍等 1 分钟';
  }
  if (code === 'AUTH_USER_NOT_FOUND') {
    return '账号不存在（AUTH_USER_NOT_FOUND）：请检查用户名/邮箱拼写，或先注册账号';
  }
  if (status === 401 || code === 'AUTH_INVALID' || /invalid username or password/i.test(serverMsg)) {
    return '认证失败 (401)：用户名或密码错误，请核对后重试；默认管理员初始密码见本机凭据文件';
  }
  if (status === 403) {
    return '账户不可用 (403)：账号可能已被禁用或未激活，请联系管理员';
  }
  if (status === 400) {
    return `输入不合法 (400)：${serverMsg || '请确认用户名和密码都已填写'}`;
  }
  if (/jwt_secret|not configured/i.test(serverMsg + localMsg)) {
    return '认证配置缺失 (JWT_SECRET)：请检查 .env 后重启后端服务';
  }
  if (/network error|econnrefused|failed to fetch|网络连接异常/i.test(serverMsg + localMsg)) {
    return '网络连接失败：后端服务不可达，请确认服务已启动后刷新页面';
  }
  return serverMsg || localMsg || '登录失败：请重试，或运行 khy doctor 检查后端';
}
