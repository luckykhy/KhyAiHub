'use strict';

/**
 * Isolated-registry coverage for the user-level discovery chain in
 * src/skills/index.js that depends on machine state:
 *   - LEGACY_USER_DIR (~/.khyquant/skills) loading (index.js:126-129)
 *   - the dataHome-backed user dir (~/.khy/skills) loading (index.js:130-133)
 *   - the _userSkillsDir() fallback when dataHome is unavailable (index.js:30-37)
 *
 * os.homedir is mocked to a temp home and the dataHome module is mocked to
 * throw, all inside an isolated module registry so the top-level index module
 * and its real home paths are untouched.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

function writeManifestSkill(root, name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({ name, description: `isolated ${name}` }),
    'utf-8',
  );
}

test('user chain: legacy and canonical user skills load; dataHome failure falls back to homedir', () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-iso-home-'));
  try {
    // Legacy user root: <home>/.khyquant/skills
    writeManifestSkill(path.join(tempHome, '.khyquant', 'skills'), 'zz-iso-legacy');
    // Fallback canonical root: <home>/.khy/skills (used because dataHome throws).
    writeManifestSkill(path.join(tempHome, '.khy', 'skills'), 'zz-iso-canon');

    jest.isolateModules(() => {
      jest.doMock('os', () => {
        const actual = jest.requireActual('os');
        return { ...actual, homedir: () => tempHome };
      });
      // Resolved from this test file to src/utils/dataHome, the same absolute
      // module index.js and skillLoader.js require lazily.
      jest.doMock('../../src/utils/dataHome', () => ({
        getDataHome: () => {
          throw new Error('dataHome unavailable in isolated test');
        },
      }));

      const isolatedIndex = require('../../src/skills/index');
      const skills = isolatedIndex.discoverAllSkills();

      const legacy = skills.get('zz-iso-legacy');
      const canon = skills.get('zz-iso-canon');
      expect(legacy).toBeDefined();
      expect(canon).toBeDefined();
      expect(legacy.source).toBe('user');
      expect(canon.source).toBe('user');
      // The fallback path is the homedir-derived .khy/skills directory.
      expect(canon.dir).toBe(path.join(tempHome, '.khy', 'skills', 'zz-iso-canon'));

      isolatedIndex.invalidateCache();
    });
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});
