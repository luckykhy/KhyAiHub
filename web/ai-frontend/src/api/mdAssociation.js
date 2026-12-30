import request from '@/api/request';

/**
 * Markdown 文件关联 API 客户端（/api/md-editor）。
 *
 * 后端落在 core/runtime/node/backend（web 后端），dev 代理走 '/api' 默认 catch-all，
 * 不需要进 vite.config.js 的 DAEMON_ONLY_NAMESPACES。
 * 信封约定同其他 api 模块：resolve 出 `{ success, data, metadata }`，调用方读 `res.data`。
 *
 * 这一页改的是**本机**「打开方式」注册表（HKCU），不是用户数据——所以读也要 admin
 * （后端 authMiddleware + adminMiddleware 自门禁）。失败消息由后端按「问题 + 修复」
 * 组织（规则 2.2），前端只透传，不在这里二次判定能不能注册。
 */

const BASE = '/api/md-editor';

export const mdAssociationApi = {
  /** 权威状态：注册表实读（platform / supported / registered / defaultFor / nodeReady / reason）。 */
  status() {
    return request.get(`${BASE}/status`, { silent: true }).then((r) => r.data);
  },

  /** 注册 → 200 { result, status }；失败 409 { message, data.reason }。 */
  register() {
    return request.post(`${BASE}/register`, {}).then((r) => r.data);
  },

  /** 注销 → 200 { result, status }；失败 409。 */
  unregister() {
    return request.post(`${BASE}/unregister`, {}).then((r) => r.data);
  },
};

export default mdAssociationApi;
