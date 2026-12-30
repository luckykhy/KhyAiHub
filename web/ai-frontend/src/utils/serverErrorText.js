// serverErrorText — read the server's own sentence out of any failure object.
//
// Why a separate file: the backend emits three mutually incompatible error
// envelopes, while the frontend has N places each reading
// `err?.response?.data?.message || err?.response?.data?.error`. For the most
// common shape one of those fields is absent and the other is an object, so
// concatenating yields "[object Object]" — the server's Chinese sentence never
// reaches the user.
//
// The three shapes (all measured in this repo):
//   · Khy envelope   { success:false, error:{ code, message, hint, … } }   apiResponse.fail
//   · string error   { success:false, error:'用户名或密码错误' }          routes/wx.js etc.
//   · flat fallback  { success:false, message:'…' }                        errorHandler / ai-backend
//
// Zero-dependency pure functions: no axios, no store import, so a node:test /
// vitest can feed plain objects; it is also the single reader shared by the
// request.js interceptor and the views.

/** The server's own sentence, common to all three envelope shapes. '' when absent. */
export function serverMessageOf(data) {
  if (!data || typeof data !== 'object') return '';
  const env = data.error;
  if (env && typeof env === 'object') {
    if (typeof env.message === 'string' && env.message.trim()) return env.message.trim();
    return '';
  }
  if (typeof env === 'string' && env.trim()) return env.trim();
  if (typeof data.message === 'string' && data.message.trim()) return data.message.trim();
  return '';
}

/** The server's own error code (Khy envelope only). '' when absent. */
export function serverCodeOf(data) {
  if (!data || typeof data !== 'object') return '';
  const env = data.error;
  const code = env && typeof env === 'object' ? env.code : data.code;
  return typeof code === 'string' ? code.trim() : '';
}

/**
 * One-stop reader for views: server sentence → axios local message → caller
 * fallback. Never concatenates the error object itself (that is exactly where
 * "[object Object]" comes from).
 */
export function errorText(err, fallback = '') {
  const fromServer = serverMessageOf(err?.response?.data);
  if (fromServer) return fromServer;
  const local = err?.message;
  if (typeof local === 'string' && local.trim()) return local.trim();
  return fallback;
}

export default errorText;
