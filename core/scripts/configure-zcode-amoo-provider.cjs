'use strict';

/** Register the 8899 Amoo/OpenClaw provider in ZCode's desktop model picker. */
const path = require('path');
const {
  upsertAmooProvider,
  readAmooProvider,
} = require(path.join(__dirname, '../core/runtime/node/backend/src/services/domain/network/phone/zcodeAmooProvider'));

const env = process.env;
let token = String(env.KHY_AMOO_API_TOKEN || '').trim();
if (!token) {
  const existing = readAmooProvider(env);
  if (existing.ok) token = existing.token;
}
if (!token) {
  console.error('未找到 Amoo token。请先设置 KHY_AMOO_API_TOKEN，再运行 npm run zcode:amoo-provider。');
  process.exit(2);
}

const models = String(env.KHY_AMOO_MODELS || '')
  .split(',').map((value) => value.trim()).filter(Boolean);
const result = upsertAmooProvider(env, { token, models });
if (!result.ok) {
  console.error(JSON.stringify(result, null, 2));
  process.exit(1);
}
console.log(JSON.stringify({
  ok: true,
  providerId: result.providerId,
  providerName: result.providerName,
  baseUrl: result.baseUrl,
  models: result.models,
  config: result.file,
  backup: result.backup,
  note: '重启 ZCode 后模型选择器会出现 Amoo API；token 已写入 ZCode 私有配置，但不会回显。',
}, null, 2));
