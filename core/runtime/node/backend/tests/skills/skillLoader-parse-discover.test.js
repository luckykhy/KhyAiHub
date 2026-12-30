'use strict';

/**
 * Jest coverage for src/skills/skillLoader.js branches not hit by the
 * existing shard suite: the lenient YAML/frontmatter parser edge cases,
 * the pure platform/category/validation helpers, the non-recursive
 * discoverSkills() priority chain, and recursive deep scanning including
 * first-match-wins deduplication.
 *
 * Fixtures are real SKILL.md/manifest files in OS temp dirs, removed after.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const loader = require('../../src/skills/skillLoader');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-skills-loader-'));

afterAll(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function writeSkill(root, name, body) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md');
  fs.writeFileSync(file, body, 'utf-8');
  return { dir, file };
}

function frontmatter(name, description, extra = '') {
  return `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n# ${name}\n\nbody of ${name}.\n`;
}

// ── parseSkillContent / parseSkillFile ──────────────────────────────────────

describe('parseSkillContent', () => {
  test('content without frontmatter falls back to directory-derived name', () => {
    const source = path.join('x', 'y', 'my-skill', 'SKILL.md');
    const parsed = loader.parseSkillContent('# Just a body\nno frontmatter here', source);
    expect(parsed.meta.name).toBe('my-skill');
    expect(parsed.body).toContain('Just a body');
    expect(parsed.source).toBe(source);
  });

  test('parses scalars, arrays, block lists, booleans and numbers with edge lines', () => {
    const yaml = [
      'name: test-skill',
      '# a full-line comment is ignored',
      'stray text without a colon is ignored',
      '- a stray top-level list item is ignored',
      'description: "quoted description"',
      "tags: [a, b, 'c']",
      'enabled: true',
      'disabled: false',
      'version: 1.2',
      'platforms:',
      '  - cosh',
      '  - claude-code',
      '',
      '  # comment inside the block list',
      '  - khy',
      'empty_list:',
      'after_empty: done',
    ].join('\n');
    const content = `---\n${yaml}\n---\n\n# Title\n\nbody text\n`;

    const parsed = loader.parseSkillContent(content, 'SKILL.md');
    const meta = parsed.meta;

    expect(meta.name).toBe('test-skill');
    expect(meta.description).toBe('quoted description');
    expect(meta.tags).toEqual(['a', 'b', 'c']);
    expect(meta.enabled).toBe(true);
    expect(meta.disabled).toBe(false);
    expect(meta.version).toBe(1.2);
    // Block list collects items across blank/comment lines and stops at next key.
    expect(meta.platforms).toEqual(['cosh', 'claude-code', 'khy']);
    // A key with no list items becomes an empty string, and parsing continues.
    expect(meta.empty_list).toBe('');
    expect(meta.after_empty).toBe('done');
    expect(parsed.body).toBe('# Title\n\nbody text');
  });

  test('parseSkillFile reads and parses a SKILL.md from disk', () => {
    const dir = path.join(TMP_ROOT, 'parse-file-skill');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'SKILL.md');
    fs.writeFileSync(file, frontmatter('from-file', 'disk read'), 'utf-8');

    const parsed = loader.parseSkillFile(file);
    expect(parsed.meta.name).toBe('from-file');
    expect(parsed.meta.description).toBe('disk read');
    expect(parsed.source).toBe(file);
  });
});

// ── Pure helpers ────────────────────────────────────────────────────────────

describe('filterByPlatform', () => {
  function skillWith(platforms) {
    return { meta: { platforms } };
  }

  test('universal skills (no platforms) are kept for every target', () => {
    const skills = new Map([
      ['universal', skillWith([])],
      ['explicit', skillWith(['cosh'])],
    ]);
    const result = loader.filterByPlatform(skills, 'claude-code');
    expect([...result.keys()]).toEqual(['universal']);
  });

  test('matching platform is included, non-matching excluded', () => {
    const skills = new Map([
      ['a', skillWith(['cosh', 'khy-quant'])],
      ['b', skillWith(['claude-code'])],
    ]);
    const result = loader.filterByPlatform(skills, 'khy-quant');
    expect([...result.keys()]).toEqual(['a']);
  });

  test('skill without a platforms field is treated as universal', () => {
    const skills = new Map([['no-meta-platforms', { meta: {} }]]);
    const result = loader.filterByPlatform(skills, 'any-platform');
    expect([...result.keys()]).toEqual(['no-meta-platforms']);
  });
});

describe('groupByCategory', () => {
  test('groups by category, falling back to layer then others', () => {
    const skills = new Map([
      ['a', { meta: { category: 'devops' } }],
      ['b', { meta: { layer: 'system' } }],
      ['c', { meta: {} }],
      ['d', { meta: { category: 'devops' } }],
    ]);
    const grouped = loader.groupByCategory(skills);
    expect(grouped.devops.map((s) => s.meta && true)).toHaveLength(2);
    expect(grouped.system).toHaveLength(1);
    expect(grouped.others).toHaveLength(1);
  });
});

describe('groupByLayer', () => {
  test('groups by layer with application as the default', () => {
    const skills = new Map([
      ['a', { meta: { layer: 'system' } }],
      ['b', { meta: {} }],
    ]);
    const grouped = loader.groupByLayer(skills);
    expect(grouped.system).toHaveLength(1);
    expect(grouped.application).toHaveLength(1);
  });
});

describe('validateSkill', () => {
  test('complete metadata is valid with no warnings', () => {
    const result = loader.validateSkill({
      meta: {
        name: 'x',
        version: '1.0.0',
        description: 'd',
        layer: 'system',
        tags: ['t'],
        platforms: ['cosh'],
      },
    });
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  test('missing fields produce warnings and invalid result', () => {
    const result = loader.validateSkill({ meta: {} });
    expect(result.valid).toBe(false);
    const joined = result.warnings.join('\n');
    expect(joined).toContain('missing name');
    expect(joined).toContain('missing version');
    expect(joined).toContain('missing description');
    expect(joined).toContain('missing layer');
    expect(joined).toContain('missing tags');
    expect(joined).toContain('missing platforms');
  });

  test('null skill meta is treated as empty', () => {
    const result = loader.validateSkill({});
    expect(result.valid).toBe(false);
    expect(result.warnings.length).toBeGreaterThan(0);
  });
});

// ── discoverSkills (non-recursive priority chain) ───────────────────────────

describe('discoverSkills', () => {
  test('scans project then user roots, first match wins, and tolerates junk', () => {
    const proj = path.join(TMP_ROOT, 'disc-proj');
    const home = path.join(TMP_ROOT, 'disc-home');

    // Project canonical + legacy roots.
    writeSkill(
      path.join(proj, 'works', 'data', 'khy', 'skills'),
      'proj-skill',
      frontmatter('proj-skill', 'project version'),
    );
    writeSkill(
      path.join(proj, 'works', 'data', 'khy', 'skills'),
      'dup-skill',
      frontmatter('dup-skill', 'project dup'),
    );
    writeSkill(
      path.join(proj, '.khyquant', 'skills'),
      'legacy-proj',
      frontmatter('legacy-proj', 'legacy project'),
    );

    // A directory without SKILL.md and a plain file are ignored.
    fs.mkdirSync(path.join(proj, 'works', 'data', 'khy', 'skills', 'empty-skill-dir'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(proj, 'works', 'data', 'khy', 'skills', 'loose.txt'),
      'not a skill',
    );

    // User roots. The user copy of dup-skill must lose to the project copy.
    writeSkill(
      path.join(home, '.khy', 'skills'),
      'user-skill',
      frontmatter('user-skill', 'user version'),
    );
    writeSkill(
      path.join(home, '.khy', 'skills'),
      'dup-skill',
      frontmatter('dup-skill', 'user dup'),
    );
    writeSkill(
      path.join(home, '.khyquant', 'skills'),
      'legacy-user',
      frontmatter('legacy-user', 'legacy user'),
    );

    // A directory named SKILL.md makes readFileSync throw; it is logged and skipped.
    const brokenRoot = path.join(home, '.khyquant', 'skills', 'broken-skill');
    fs.mkdirSync(path.join(brokenRoot, 'SKILL.md'), { recursive: true });

    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const skills = loader.discoverSkills(proj, { homedir: home });

    expect(skills.get('proj-skill').priority).toBe('project');
    expect(skills.get('legacy-proj').priority).toBe('project');
    expect(skills.get('user-skill').priority).toBe('user');
    expect(skills.get('legacy-user').priority).toBe('user');

    // First match wins: project root is scanned before user roots.
    expect(skills.get('dup-skill').meta.description).toBe('project dup');

    expect(skills.has('broken-skill')).toBe(false);
    expect(errorSpy).toHaveBeenCalled();

    errorSpy.mockRestore();
  });

  test('works without a project directory (user roots only)', () => {
    const home = path.join(TMP_ROOT, 'disc-home-noproj');
    writeSkill(
      path.join(home, '.khy', 'skills'),
      'home-only',
      frontmatter('home-only', 'home only'),
    );
    const skills = loader.discoverSkills(undefined, { homedir: home });
    expect(skills.has('home-only')).toBe(true);
    expect(skills.get('home-only').priority).toBe('user');
  });
});

// ── discoverSkillsDeep recursive scanning ──────────────────────────────────

describe('discoverSkillsDeep', () => {
  test('recurses into category directories and dedupes repeated skill ids', () => {
    const proj = path.join(TMP_ROOT, 'deep-proj');
    const home = path.join(TMP_ROOT, 'deep-home');
    const skillsRoot = path.join(proj, 'works', 'data', 'khy', 'skills');

    // Nested category/skill/SKILL.md layout. The deep scanner keys skills by
    // the directory holding SKILL.md, so the id here is "network-tools".
    writeSkill(
      path.join(skillsRoot, 'system-admin'),
      'network-tools',
      frontmatter('network-tools', 'nested deep skill'),
    );

    // Same skill id in two category branches: first scanned wins, the
    // second hits the skills.has() continue inside _scanDirectory.
    writeSkill(
      path.join(skillsRoot, 'cat-a'),
      'dup-deep',
      frontmatter('dup-deep', 'version a'),
    );
    writeSkill(
      path.join(skillsRoot, 'cat-b'),
      'dup-deep',
      frontmatter('dup-deep', 'version b'),
    );

    const skills = loader.discoverSkillsDeep(proj, { homedir: home });

    expect(skills.has('network-tools')).toBe(true);
    expect(skills.get('network-tools').priority).toBe('project');
    expect(skills.get('network-tools').meta.description).toBe('nested deep skill');

    expect(skills.has('dup-deep')).toBe(true);
    // Exactly one winner regardless of readdir order.
    expect(['version a', 'version b']).toContain(skills.get('dup-deep').meta.description);
  });
});
