'use strict';

// F-06 通知镜像 UI/接线源码契约（纯源码扫描，不依赖 React 测试库）：
//   - DeviceNotificationMirrorSettings 组件挂载到 SettingsPage（导航 + 渲染分支 + 图标）
//   - preload 暴露 deviceLinkNotifications/Read/Dismiss，通道与主进程 ipcHandleOnce 一致
//   - 主进程模块走 device-link-runtime token + 127.0.0.1 loopback admin，不走 REST/JWT
//   - 组件对未授权/关闭/空 显式文案，无远程回复 UI
//   - 两个新测试文件已登记进 package.json 显式列表

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const projectRoot = path.join(__dirname, '..');
const read = (...segments) => fs.readFileSync(path.join(projectRoot, ...segments), 'utf8');
const stripComments = (src) => src.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');

const settingsPageSrc = read('src', 'renderer', 'components', 'settings', 'SettingsPage.tsx');
const navIconSrc = read('src', 'renderer', 'components', 'settings', 'SettingsNavIcon.tsx');
const componentSrc = read('src', 'renderer', 'components', 'settings', 'DeviceNotificationMirrorSettings.tsx');
const preloadSrc = read('src', 'preload', 'index.ts');
const mainSrc = read('src', 'main', 'index.ts');
const mainModuleSrc = read('src', 'main', 'deviceLinkNotifications.ts');
const packageJson = JSON.parse(read('package.json'));

test('组件挂载：SettingsPage 导航项 + PAGE_META + 渲染分支 + 图标 id', () => {
  assert.match(
    settingsPageSrc,
    /import\s*\{\s*DeviceNotificationMirrorSettings\s*\}\s*from\s*['"]\.\/DeviceNotificationMirrorSettings['"]/,
    'SettingsPage 应 import DeviceNotificationMirrorSettings',
  );
  assert.match(settingsPageSrc, /\{\s*id:\s*'notificationMirror',\s*label:\s*'通知镜像'\s*\}/, '导航应有通知镜像项');
  assert.match(settingsPageSrc, /notificationMirror:\s*\{\s*title:\s*'通知镜像'/, 'PAGE_META 应有标题/副标题');
  assert.match(
    settingsPageSrc,
    /activePage === 'notificationMirror' && <DeviceNotificationMirrorSettings\s*\/>/,
    'SettingsPage 应渲染 <DeviceNotificationMirrorSettings />',
  );
  assert.match(navIconSrc, /\|\s*'notificationMirror'/, 'SettingsNavIconId 应包含 notificationMirror');
  assert.match(navIconSrc, /notificationMirror:\s*\(/, 'SettingsNavIcon 应有 notificationMirror 字形');
});

test('组件行为契约：经 __KHYOS__ 调三方法、未授权显式、无远程回复输入', () => {
  assert.match(componentSrc, /export function DeviceNotificationMirrorSettings\(/, '应导出组件');
  assert.match(componentSrc, /__KHYOS__/, '组件应经 preload 注入的 __KHYOS__ 取 API');
  assert.match(componentSrc, /deviceLinkNotifications\(\s*\{\s*limit:\s*200\s*\}\s*\)/, '组件应拉取 /notifications');
  assert.match(componentSrc, /deviceLinkRead\(/, '组件应调用标记已读');
  assert.match(componentSrc, /deviceLinkDismiss\(/, '组件应调用清除');
  // 未授权显式文案（不能把未授权渲染成「没有通知」）。
  assert.ok(componentSrc.includes('未授权'), '组件应包含显式「未授权」文案');
  assert.match(componentSrc, /通知使用权/, '组件应指出去手机系统「通知使用权」授权');
  assert.match(componentSrc, /status === 'unauthorized'[\s\S]{0,120}未授权/, '未授权分支应显式说明');
  // 其他状态机文案存在，避免把空说成未上报/未授权。
  for (const status of ['disabled', 'listener_disconnected', 'empty', 'unknown', 'replaying', 'feature_disabled']) {
    assert.ok(componentSrc.includes(`'${status}'`), `组件应识别状态 ${status}`);
  }
  assert.match(componentSrc, /延迟可能>1s/, '补发状态应诚实标注延迟可能>1s');
  // 无远程回复 UI：没有 textarea、没有发送回复动作、没有回复 API。
  const code = stripComments(componentSrc);
  assert.equal(/<textarea\b/i.test(code), false, '本轮不做远程回复：组件不应有文本输入框');
  assert.equal(/deviceLinkReply|sendReply|回复通知/.test(code), false, '本轮不做远程回复：不应有回复动作');
});

test('preload 暴露与主进程通道一致（deviceLink:notifications/read/dismiss）', () => {
  const channels = ['deviceLink:notifications', 'deviceLink:read', 'deviceLink:dismiss'];
  for (const channel of channels) {
    assert.ok(
      preloadSrc.includes(`ipcRenderer.invoke('${channel}'`),
      `preload 应 invoke '${channel}'`,
    );
    assert.ok(
      mainSrc.includes(`ipcHandleOnce('${channel}'`),
      `主进程应 ipcHandleOnce('${channel}')`,
    );
  }
  for (const method of ['deviceLinkNotifications', 'deviceLinkRead', 'deviceLinkDismiss']) {
    assert.ok(preloadSrc.includes(`${method}:`), `preload 应暴露 ${method}`);
    assert.ok(mainSrc.includes(`${method}(`), `主进程应引用 ${method}`);
  }
  // 通道命名符合 namespace:action。
  for (const channel of channels) {
    assert.match(channel, /^[a-z][a-zA-Z-]*:[a-z][a-zA-Z-]*$/, `通道命名应规范：${channel}`);
  }
});

test('主进程模块只走 loopback admin（runtime token），不走 auth REST / JWT', () => {
  const code = stripComments(mainModuleSrc);
  assert.match(code, /deviceLinkRuntime\.js/, '应读 device-link-runtime.json 的单一 helper');
  assert.match(code, /readAdminConnection|readDeviceLinkRuntime/, '应从 runtime 取 adminPort/adminToken');
  assert.match(code, /x-khy-admin-token/, '应携带 adminToken 头');
  assert.match(mainModuleSrc, /http:\/\/127\.0\.0\.1:\$\{adminPort\}/, '只允许 loopback 127.0.0.1 admin');
  assert.match(code, /\/notifications\/read/, '应打 /notifications/read');
  assert.match(code, /\/notifications\/dismiss/, '应打 /notifications/dismiss');
  assert.match(code, /\/notifications\$\{/, '应打 /notifications');
  assert.equal(code.includes('Authorization'), false, '通知镜像不得使用 JWT Authorization 头');
  assert.equal(code.includes('authMiddleware'), false, '通知镜像不得走 REST authMiddleware');
  assert.equal(code.includes('/api/'), false, '通知镜像不得打 REST /api 路径');
  assert.equal(/Bearer\s/.test(code), false, '通知镜像不得发 Bearer token');
  // 失败日志与错误文案不插值/输出 token（只出现 method/pathname/status 等字段）。
  assert.match(code, /opts\.logger\?\.\(`\[notifications\]/);
  assert.equal(/\$\{adminToken\}/.test(code), false, '日志/错误不得插值 adminToken');
  assert.equal(/\+\s*adminToken\b/.test(code), false, '日志/错误不得拼接 adminToken');
});

test('package.json 测试显式列表已登记两个新测试文件', () => {
  const script = String(packageJson.scripts && packageJson.scripts.test || '');
  assert.ok(
    script.includes('tests/deviceNotificationMirrorMain.test.mjs'),
    'package.json test 第一组应登记 tests/deviceNotificationMirrorMain.test.mjs',
  );
  assert.ok(
    script.includes('tests/deviceNotificationMirrorUiContract.test.cjs'),
    'package.json test 第二组应登记 tests/deviceNotificationMirrorUiContract.test.cjs',
  );
  // 两个文件必须真实存在：node --test 对缺失路径静默跳过。
  assert.equal(fs.existsSync(path.join(projectRoot, 'tests', 'deviceNotificationMirrorMain.test.mjs')), true);
  assert.equal(fs.existsSync(path.join(projectRoot, 'tests', 'deviceNotificationMirrorUiContract.test.cjs')), true);
});
