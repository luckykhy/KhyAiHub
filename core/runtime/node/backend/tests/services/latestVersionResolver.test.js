'use strict';
/**
 * latestVersionResolver.test.js — 回归「最新已发布版本」跨仓库判定�? *
 * 覆盖:三源取最高版本、取胜源标注、单源失败仍出结论、全源失败诚�?indeterminate�? * 渠道门控跳过探测、GitHub 草稿/预发布不算已发布、tag 里的 `v` 前缀归一�? * 全部走注入的 probes / fetch,零真实网络�? */
const resolver = require('../../src/services/latestVersionResolver');
const { UPDATE } = require('../../src/constants/serviceDefaults');
const assert = require('node:assert');
describe('latestVersionResolver', () => {
  test('every source failing is indeterminate, never a false "up to date"', async () => {
    const r = await resolver.resolveLatestVersion({
      env: {},
      probes: {
        github: async () => { throw new Error('offline'); },
        pypi: async () => { throw new Error('offline'); },
        npm: async () => { throw new Error('offline'); },
      },
    });
    expect(r.latest).toBe(null);
    expect(r.source).toBe(null);
    expect(r.indeterminate).toBe(true);
  });
});

describe('Latest Version Resolver', () => {
  test('highest version across GitHub / PyPI / npm wins and names its source', async () => {
        const r = await resolver.resolveLatestVersion({
          env: {},
          probes: {
            github: async () => ({ version: '1.1.10', raw: 'v1.1.10' }),
            pypi: async () => ({ version: '0.1.29', package: 'khy-os' }),
            npm: async () => ({ version: '1.1.9', package: '@khy-os/khy-os' }),
          },
        });
        expect(r.latest).toBe('1.1.10');
        expect(r.source).toBe('github');
        expect(r.sourceLabel).toBe('GitHub Releases');
        expect(r.indeterminate).toBe(false);
        assert.deepEqual(
          r.sources.map((s) => [s.channel, s.version]),
          [['github', '1.1.10'], ['pypi', '0.1.29'], ['npm', '1.1.9']]
        );
        expect(r.text).toMatch(/GitHub Releases v1\.1\.10 · PyPI v0\.1\.29 · npm v1\.1\.9/);
  });

  test('npm ahead of pip is reported as the latest (the pip-only display bug)', async () => {
        const r = await resolver.resolveLatestVersion({
          env: {},
          probes: {
            github: async () => ({ version: null, error: '仓库没有已发布 Release' }),
            pypi: async () => ({ version: '0.1.29' }),
            npm: async () => ({ version: '0.1.31' }),
          },
        });
        expect(r.latest).toBe('0.1.31');
        expect(r.source).toBe('npm');
  });

  test('one failing source never blocks a verdict from the others', async () => {
        const r = await resolver.resolveLatestVersion({
          env: {},
          probes: {
            github: async () => { throw new Error('offline'); },
            pypi: async () => ({ version: '0.1.29' }),
            npm: async () => ({ version: null, error: 'HTTP 404' }),
          },
        });
        expect(r.latest).toBe('0.1.29');
        expect(r.source).toBe('pypi');
        expect(r.sources[0].error).toBe('offline');
        expect(r.text).toMatch(/GitHub Releases offline/);
  });

  test('disabled channels are skipped without probing', async () => {
        let probed = 0;
        const count = async () => { probed += 1; return { version: '9.9.9' }; };
        const r = await resolver.resolveLatestVersion({
          env: { KHY_UPDATE_ENABLE_GITHUB: '0', KHY_UPDATE_ENABLE_NPM: '0' },
          probes: { github: count, npm: count, pypi: async () => ({ version: '0.1.29' }) },
        });
        expect(probed).toBe(0);
        expect(r.latest).toBe('0.1.29');
        assert.deepEqual(r.sources.map((s) => s.enabled), [false, true, false]);
  });

  test('self-update gate off disables every source', async () => {
        const r = await resolver.resolveLatestVersion({
          env: { KHY_SELF_UPDATE: '0' },
          probes: { github: async () => ({ version: '9.9.9' }) },
        });
        expect(r.latest).toBe(null);
        expect(r.indeterminate).toBe(true);
        assert.deepEqual(r.sources.map((s) => s.enabled), [false, false, false]);
  });

  test('GitHub probe ignores drafts and prereleases and strips the tag prefix', async () => {
        const releases = [
          { tag_name: 'v2.0.0-rc1', prerelease: true },
          { tag_name: 'v9.9.9', draft: true },
          { tag_name: 'v1.1.10' },
          { tag_name: 'v1.0.9' },
        ];
        const fetch = async () => ({ ok: true, status: 200, async json() { return releases; } });
        const probed = await resolver._probeGithub({ env: { KHY_UPDATE_GITHUB_REPOSITORY: 'luckykhy/khy_os' }, fetch });
        expect(probed.version).toBe('1.1.10');
        expect(probed.raw).toBe('v1.1.10');
  });

  test('GitHub branch manifest wins when it is ahead of the latest formal Release', async () => {
        // 2026-10-10：原默认仓 luckykhy/khy_os 已删除，默认值改为空串。
        // 这里显式配置仓库，不再依赖任何硬编码默认值。
        const env = { KHY_UPDATE_GITHUB_REPOSITORY: 'luckykhy/khy_os' };
        const fetch = async (url) => {
          if (url.endsWith('/releases')) {
            return { ok: true, status: 200, async json() { return [{ tag_name: 'v1.1.8' }]; } };
          }
          if (url === 'https://api.github.com/repos/luckykhy/khy_os') {
            return { ok: true, status: 200, async json() { return { default_branch: 'main' }; } };
          }
          if (url.endsWith(`/luckykhy/khy_os/main/${UPDATE.GITHUB_VERSION_MANIFEST_PATH}`)) {
            return { ok: true, status: 200, async json() { return { version: '1.1.10' }; } };
          }
          throw new Error(`unexpected URL: ${url}`);
        };
        const probed = await resolver._probeGithub({ env, fetch });
        expect(probed.releaseVersion).toBe('1.1.8');
        expect(probed.branchVersion).toBe('1.1.10');
        expect(probed.version).toBe('1.1.10');
        expect(probed.raw).toBe('1.1.10');
  });

  test('GitHub probe reports an empty release list instead of guessing', async () => {
        const fetch = async () => ({ ok: true, status: 200, async json() { return []; } });
        const probed = await resolver._probeGithub({ env: { KHY_UPDATE_GITHUB_REPOSITORY: 'luckykhy/khy_os' }, fetch });
        expect(probed.version).toBe(null);
        expect(probed.error).toMatch(/没有已发布\s*Release/);
  });

  test('bare install uses the default distribution repository instead of a malformed URL', async () => {
        // 方案 §2.5 #1：裸装必须能拿到更新源，所以默认仓不再是空串（默认分发仓
        // luckykhy/KhyAiHub）。仍锁住不拼坏地址：默认分支清单这一路能给出结论，
        // 且请求里不出现 repos// 或 github.com// 这类空段。
        // releases API 端点没有默认值，release 列表这条探针在裸装下仍会失败，
        // 属另一处缺口，本用例只断言默认分支这一路。
        const requested = [];
        const fetch = async (url) => {
          requested.push(url);
          if (url === `https://api.github.com/repos/${UPDATE.GITHUB_REPOSITORY}`) {
            return { ok: true, status: 200, async json() { return { default_branch: 'main' }; } };
          }
          return { ok: true, status: 200, async json() { return { version: '1.3.0' }; } };
        };
        const probed = await resolver._probeGithub({ env: {}, fetch });
        expect(requested).toContain(
          `https://raw.githubusercontent.com/${UPDATE.GITHUB_REPOSITORY}/main/${UPDATE.GITHUB_VERSION_MANIFEST_PATH}`);
        expect(requested.some((url) => url.includes('repos//') || url.includes('github.com//'))).toBe(false);
        expect(probed.repository).toBe(UPDATE.GITHUB_REPOSITORY);
        expect(probed.version).toBe('1.3.0');
  });

  test('npm probe reads the latest dist-tag of the scoped package', async () => {
        let requested = '';
        const fetch = async (url) => {
          requested = url;
          return { ok: true, status: 200, async json() { return { version: '0.1.31' }; } };
        };
        const probed = await resolver._probeNpm({ env: { KHY_UPDATE_GITHUB_REPOSITORY: 'luckykhy/khy_os' }, fetch });
        expect(probed.version).toBe('0.1.31');
        expect(probed.package).toBe('@khy-os/khy-os');
        expect(requested).toMatch(/registry\.npmjs\.org\/%40khy-os%2Fkhy-os\/latest$/);
  });

  test('PyPI probe walks the package allowlist in order', async () => {
        const urls = [];
        const fetch = async (url) => {
          urls.push(url);
          if (/khy-os/.test(url)) throw new Error('HTTP 404');
          return { ok: true, status: 200, async json() { return { info: { version: '1.8.0' } }; } };
        };
        const probed = await resolver._probePypi({ env: { KHY_UPDATE_GITHUB_REPOSITORY: 'luckykhy/khy_os' }, fetch });
        expect(probed.version).toBe('1.8.0');
        expect(probed.package).toBe('khy-quant');
        expect(urls.length).toBe(2);
  });

  test('numeric core extraction tolerates tag and prerelease decoration', async () => {
        expect(resolver._numericVersion('v1.2.3')).toBe('1.2.3');
        expect(resolver._numericVersion('1.0.0rc1')).toBe('1.0.0');
        expect(resolver._numericVersion('release-2.4')).toBe('2.4');
        expect(resolver._numericVersion('nightly')).toBe(null);
        expect(resolver._numericVersion(null)).toBe(null);
  });

});

