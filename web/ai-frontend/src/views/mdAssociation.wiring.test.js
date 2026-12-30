/**
 * mdAssociation.wiring.test.js — 网页端 .md 文件关联卡的源码级接线契约。
 *
 * 同 interaction.wiring.test.js 的思路：views 里的 .vue 引了 Vue 与 `@/` 别名，
 * mount 不可用，故钉源码。钉的是四件事：
 *   1. Settings.vue 真有 markdown tab，且 tab 记忆白名单认它（否则刷新后弹回通用）；
 *   2. 卡里两个动作按钮分别调 handleMdRegister / handleMdUnregister，
 *      且都受 busy.md 与 mdActionable 约束（不可用时置灰而非 fail-open 乱按）；
 *   3. reloadAll 挂上 loadMdStatus（进页面/刷新能拿到状态）；
 *   4. api 模块三个方法打在 /api/md-editor 上，与后端挂载点一致。
 *
 * Run: npx vitest run src/views/mdAssociation.wiring.test.js
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, '..');

const settingsSrc = readFileSync(join(srcRoot, 'views/admin/Settings.vue'), 'utf8');
const apiSrc = readFileSync(join(srcRoot, 'api/mdAssociation.js'), 'utf8');

describe('Settings.vue: Markdown 文件关联 tab', () => {
  it('markdown tab-pane 存在且进了 VALID_TABS（刷新后不弹回通用 tab）', () => {
    expect(settingsSrc).toMatch(/<el-tab-pane name="markdown">/);
    expect(settingsSrc).toMatch(/VALID_TABS = \[[^\]]*'markdown'/);
  });

  it('状态 tag 绑定 mdTag（已注册/未注册/不可用三态）', () => {
    expect(settingsSrc).toMatch(/:type="mdTag\.type"[\s\S]*\{\{\s*mdTag\.text\s*\}\}/);
    expect(settingsSrc).toMatch(/const mdTag = computed\(/);
  });

  it('注册/注销按钮分别调对应 handler，并受 busy + mdActionable 约束', () => {
    expect(settingsSrc).toMatch(/@click="handleMdRegister"/);
    expect(settingsSrc).toMatch(/@click="handleMdUnregister"/);
    expect(settingsSrc).toMatch(/:loading="busy\.md"/);
    // 两个按钮都要在「平台不支持/拓展缺失」时置灰，而不是让用户按出一个 409
    const disabledCount = (settingsSrc.match(/:disabled="!mdActionable"/g) || []).length;
    expect(disabledCount).toBeGreaterThanOrEqual(2);
    expect(settingsSrc).toMatch(/const mdActionable = computed\(\(\) => !!md\.value\?\.supported && !!md\.value\?\.toolsDir\)/);
  });

  it('reloadAll 挂 loadMdStatus，且它自身绝不 reject（不连坐其它取数）', () => {
    expect(settingsSrc).toMatch(/Promise\.all\(\[[\s\S]*loadMdStatus\(\),/);
    // catch 分支把失败折成 reason 对象，而不是把 promise 抛给 Promise.all
    expect(settingsSrc).toMatch(/md\.value = \{ supported: false, reason:/);
  });

  it('node 缺失时给可见警示与出路（注册成功但双击打不开曾是静默失败）', () => {
    expect(settingsSrc).toMatch(/v-else-if="md\?\.registered && md\?\.nodeReady === false"/);
    expect(settingsSrc).toMatch(/khy md 文件名/);
  });
});

describe('api/mdAssociation.js: 三个方法打在同一基座上', () => {
  it('BASE 与后端挂载点一致', () => {
    expect(apiSrc).toMatch(/const BASE = '\/api\/md-editor'/);
  });

  it('status / register / unregister 三方法齐全，status 走 silent 自渲染降级', () => {
    expect(apiSrc).toMatch(/status\(\)\s*\{\s*return request\.get\(`\$\{BASE\}\/status`, \{ silent: true \}\)/);
    expect(apiSrc).toMatch(/register\(\)\s*\{\s*return request\.post\(`\$\{BASE\}\/register`/);
    expect(apiSrc).toMatch(/unregister\(\)\s*\{\s*return request\.post\(`\$\{BASE\}\/unregister`/);
  });

  it('Settings.vue 从该模块 import', () => {
    expect(settingsSrc).toMatch(/import \{ mdAssociationApi \} from '@\/api\/mdAssociation'/);
  });
});
