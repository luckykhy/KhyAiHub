'use strict';

/**
 * Jest coverage for src/skills/index.js branches not exercised by
 * tests/skills-conditional.test.js: findSkill matching, executeSkill
 * gate/handler/prompt paths, getSkillPrompt, cwd-based activation scan,
 * listing truncation, catalog visibility, manifest-directory loading and
 * the project discovery chain with legacy SKILL.md conversion.
 *
 * All fixtures live in OS temp dirs created per file and removed after;
 * the skill cache is injected per test via invalidateCache/getCachedSkills.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const skillModule = require('../../src/skills/index');
const skillState = require('../../src/services/skillStateService');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-skills-idx-'));

function writeFile(rel, content) {
  const full = path.join(TMP_ROOT, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf-8');
  return full;
}

const PROMPT_FILE = writeFile('prompt-skill/prompt.md', 'PROMPT BODY FOR ZZ');
const HANDLER_OBJ = writeFile(
  'handlers/obj.js',
  "module.exports = { execute: async (args) => 'obj:' + args };\n",
);
const HANDLER_FN = writeFile(
  'handlers/fn.js',
  'module.exports = async (args) => \'fn:\' + args;\n',
);
const HANDLER_JSON = writeFile(
  'handlers/json.js',
  'module.exports = { execute: async () => ({ ok: true, n: 42 }) };\n',
);
const HANDLER_FAIL = writeFile(
  'handlers/fail.js',
  "module.exports = { execute: async () => { throw new Error('boom'); } };\n",
);

// A directory used as an unreadable "prompt path" (readFileSync on a dir throws).
const DIR_PROMPT_PATH = path.join(TMP_ROOT, 'prompt-skill');

function makeSkill(name, opts = {}) {
  return {
    name,
    description: opts.description || `Test skill: ${name}`,
    userInvocable: opts.userInvocable !== false,
    trigger: opts.trigger || `/${name}`,
    aliases: opts.aliases || [],
    category: opts.category || 'test',
    tags: opts.tags || [],
    paths: opts.paths === undefined ? null : opts.paths,
    whenToUse: opts.whenToUse || '',
    promptPath: opts.promptPath === undefined ? null : opts.promptPath,
    handlerPath: opts.handlerPath === undefined ? null : opts.handlerPath,
    allowedTools: null,
    disableModelInvocation: false,
    context: 'inline',
    source: 'test',
    dir: path.join(TMP_ROOT, name),
  };
}

function inject(skills) {
  skillModule.invalidateCache();
  const cache = skillModule.getCachedSkills();
  cache.clear();
  for (const s of skills) {
    cache.set(s.name, s);
  }
}

afterAll(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

afterEach(() => {
  jest.restoreAllMocks();
  skillModule.invalidateCache();
});

// ── findSkill ───────────────────────────────────────────────────────────────

describe('findSkill', () => {
  beforeEach(() => {
    inject([
      makeSkill('alpha'),
      makeSkill('git-commit', { trigger: '/commit', aliases: ['/ci', 'rawalias'] }),
    ]);
  });

  test('matches a direct skill name', () => {
    expect(skillModule.findSkill('alpha').name).toBe('alpha');
  });

  test('matches trigger with or without leading slash', () => {
    expect(skillModule.findSkill('/commit').name).toBe('git-commit');
    expect(skillModule.findSkill('commit').name).toBe('git-commit');
  });

  test('matches aliases in normalized and raw forms', () => {
    expect(skillModule.findSkill('/ci').name).toBe('git-commit');
    expect(skillModule.findSkill('ci').name).toBe('git-commit');
    // Aliases are not slash-normalized, so a raw alias is matched as-is too.
    expect(skillModule.findSkill('rawalias').name).toBe('git-commit');
  });

  test('returns null for unknown identifier', () => {
    expect(skillModule.findSkill('does-not-exist')).toBeNull();
  });
});

// ── executeSkill ────────────────────────────────────────────────────────────

describe('executeSkill', () => {
  beforeEach(() => {
    inject([
      makeSkill('zz-prompt', { promptPath: PROMPT_FILE }),
      makeSkill('zz-bare'),
      makeSkill('zz-dir-prompt', { promptPath: DIR_PROMPT_PATH }),
      makeSkill('zz-handler-obj', { handlerPath: HANDLER_OBJ }),
      makeSkill('zz-handler-fn', { handlerPath: HANDLER_FN }),
      makeSkill('zz-handler-json', { handlerPath: HANDLER_JSON }),
      makeSkill('zz-handler-fail', { handlerPath: HANDLER_FAIL }),
    ]);
  });

  test('throws not-found error for unknown skill', async () => {
    await expect(skillModule.executeSkill('nope')).rejects.toThrow(/not found/);
  });

  test('refuses execution when the state ledger reports the skill disabled', async () => {
    jest.spyOn(skillState, 'isEnabled').mockReturnValue(false);
    await expect(skillModule.executeSkill('zz-prompt')).rejects.toThrow(/is disabled/);
  });

  test('fails open to execution when the ledger itself errors', async () => {
    jest.spyOn(skillState, 'isEnabled').mockImplementation(() => {
      throw new Error('ledger down');
    });
    const result = await skillModule.executeSkill('zz-prompt', 'arg');
    expect(result.type).toBe('prompt');
    expect(result.content).toBe('PROMPT BODY FOR ZZ');
  });

  test('returns the prompt template with args for a prompt-only skill', async () => {
    const result = await skillModule.executeSkill('zz-prompt', 'my args');
    expect(result).toMatchObject({
      type: 'prompt',
      content: 'PROMPT BODY FOR ZZ',
      skill: 'zz-prompt',
      args: 'my args',
    });
  });

  test('throws when skill has neither prompt.md nor handler.js', async () => {
    await expect(skillModule.executeSkill('zz-bare')).rejects.toThrow(
      /no prompt\.md and no handler\.js/,
    );
  });

  test('executes an object handler with execute() and wraps the string result', async () => {
    const result = await skillModule.executeSkill('zz-handler-obj', 'hello');
    expect(result).toEqual({
      type: 'handler-result',
      content: 'obj:hello',
      skill: 'zz-handler-obj',
    });
  });

  test('executes a module-function handler', async () => {
    const result = await skillModule.executeSkill('zz-handler-fn', 'world');
    expect(result.content).toBe('fn:world');
    expect(result.type).toBe('handler-result');
  });

  test('JSON-stringifies non-string handler results', async () => {
    const result = await skillModule.executeSkill('zz-handler-json');
    expect(result.type).toBe('handler-result');
    expect(JSON.parse(result.content)).toEqual({ ok: true, n: 42 });
  });

  test('wraps handler failures with the skill name', async () => {
    await expect(skillModule.executeSkill('zz-handler-fail')).rejects.toThrow(
      /handler failed: boom/,
    );
  });
});

// ── getSkillPrompt ──────────────────────────────────────────────────────────

describe('getSkillPrompt', () => {
  beforeEach(() => {
    inject([
      makeSkill('zz-prompt', { promptPath: PROMPT_FILE }),
      makeSkill('zz-bare'),
      makeSkill('zz-dir-prompt', { promptPath: DIR_PROMPT_PATH }),
    ]);
  });

  test('reads prompt file content', () => {
    expect(skillModule.getSkillPrompt('zz-prompt')).toBe('PROMPT BODY FOR ZZ');
  });

  test('returns null for unknown skill', () => {
    expect(skillModule.getSkillPrompt('missing')).toBeNull();
  });

  test('returns null when promptPath is absent', () => {
    expect(skillModule.getSkillPrompt('zz-bare')).toBeNull();
  });

  test('returns null when the prompt path cannot be read', () => {
    // A directory exists but readFileSync throws EISDIR/EPERM; the helper
    // treats any read failure as "no prompt".
    expect(skillModule.getSkillPrompt('zz-dir-prompt')).toBeNull();
  });
});

// ── cwd-based activation scan (_scanCwdFiles/_scanDir) ──────────────────────

describe('getActiveSkills cwd scanning', () => {
  const cwdRoot = path.join(TMP_ROOT, 'cwd-proj');

  beforeAll(() => {
    fs.mkdirSync(path.join(cwdRoot, 'src'), { recursive: true });
    fs.writeFileSync(path.join(cwdRoot, 'src', 'App.vue'), '<template></template>');
    // node_modules and dot-directories are skipped by the scanner.
    fs.mkdirSync(path.join(cwdRoot, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(cwdRoot, 'node_modules', 'pkg', 'index.vue'), '');
    fs.mkdirSync(path.join(cwdRoot, '.hidden'), { recursive: true });
    fs.writeFileSync(path.join(cwdRoot, '.hidden', 'secret.vue'), '');
  });

  beforeEach(() => {
    inject([
      makeSkill('vue-skill', { paths: ['**/*.vue'] }),
      makeSkill('nm-skill', { paths: ['node_modules/**/*.vue'] }),
      makeSkill('always-skill', { paths: null }),
    ]);
  });

  test('activates via files scanned from cwd and skips node_modules/hidden dirs', () => {
    const active = skillModule.getActiveSkills({ cwd: cwdRoot });
    const names = active.map((s) => s.name);
    expect(names).toContain('vue-skill');
    expect(names).toContain('always-skill');
    // The scanner never descends into node_modules, so this pattern cannot match.
    expect(names).not.toContain('nm-skill');
  });

  test('nonexistent cwd does not throw and yields no path matches', () => {
    const missing = path.join(TMP_ROOT, 'does-not-exist');
    const active = skillModule.getActiveSkills({ cwd: missing });
    const names = active.map((s) => s.name);
    expect(names).toEqual(['always-skill']);
  });
});

// ── Glob guard via matchAndActivateByPath ───────────────────────────────────

describe('matchAndActivateByPath guard', () => {
  beforeEach(() => {
    inject([makeSkill('vue-skill', { paths: ['**/*.vue'] })]);
  });

  test('empty filePath matches nothing instead of throwing', () => {
    expect(skillModule.matchAndActivateByPath('').size).toBe(0);
  });
});

// ── formatSkillListing / getSkillCommands ───────────────────────────────────

describe('catalog listing', () => {
  test('empty catalog formats to an empty string', () => {
    skillModule.invalidateCache();
    const cache = skillModule.getCachedSkills();
    cache.clear();
    expect(skillModule.formatSkillListing(8000)).toBe('');
  });

  test('truncates long descriptions and hints to fit a small budget', () => {
    const longDesc = 'd'.repeat(200);
    const longHint = 'h'.repeat(150);
    inject([
      makeSkill('long-one', { description: longDesc, whenToUse: longHint }),
      makeSkill('long-two', { description: longDesc, whenToUse: longHint }),
      makeSkill('long-three', { description: longDesc }),
    ]);
    const out = skillModule.formatSkillListing(120);
    expect(out).toContain('/long-one');
    expect(out).toContain('…');
    expect(out).toContain('(use when: ');
    // Hint is capped at 120 chars (119 + ellipsis); the full 150-char run leaks.
    expect(out).not.toContain('h'.repeat(120));
    expect(out).toContain('h'.repeat(119) + '…');
    // A skill without whenToUse renders no hint block.
    const threeLine = out.split('\n').find((l) => l.includes('/long-three'));
    expect(threeLine).toBeDefined();
    expect(threeLine).not.toContain('(use when:');
  });

  test('getSkillCommands excludes non-user-invocable skills', () => {
    inject([
      makeSkill('internal-only', { userInvocable: false }),
      makeSkill('public-skill'),
    ]);
    const commands = skillModule.getSkillCommands();
    const names = commands.map((c) => c.name);
    expect(names).toContain('public-skill');
    expect(names).not.toContain('internal-only');
  });

  test('getSkillCommands fails open when the ledger throws', () => {
    jest.spyOn(skillState, 'isEnabled').mockImplementation((name) => {
      if (name === 'flaky-skill') throw new Error('ledger broken');
      return true;
    });
    inject([makeSkill('flaky-skill'), makeSkill('ok-skill')]);
    const names = skillModule.getSkillCommands().map((c) => c.name);
    expect(names).toContain('flaky-skill');
    expect(names).toContain('ok-skill');
  });
});

// ── loadSkillsFromDir ───────────────────────────────────────────────────────

describe('loadSkillsFromDir', () => {
  test('missing directory and file-as-directory both yield an empty map', () => {
    expect(skillModule.loadSkillsFromDir(path.join(TMP_ROOT, 'nope-dir')).size).toBe(0);
    const aFile = writeFile('plain-file.txt', 'x');
    // existsSync is true for a file, but readdirSync on it throws and is caught.
    expect(skillModule.loadSkillsFromDir(aFile).size).toBe(0);
  });

  test('skips junk entries and loads valid manifests with normalization', () => {
    const root = path.join(TMP_ROOT, 'manifest-root');
    fs.mkdirSync(root, { recursive: true });

    // A regular file at the top level is ignored.
    fs.writeFileSync(path.join(root, 'loose.txt'), 'ignore me');

    // Subdir without manifest.json is skipped.
    fs.mkdirSync(path.join(root, 'no-manifest'), { recursive: true });

    // Broken JSON manifest is logged and skipped.
    const brokenDir = path.join(root, 'broken-json');
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.writeFileSync(path.join(brokenDir, 'manifest.json'), '{ not valid json');

    // Valid JSON but missing name -> _buildSkill returns null -> skipped.
    const noNameDir = path.join(root, 'no-name');
    fs.mkdirSync(noNameDir, { recursive: true });
    fs.writeFileSync(
      path.join(noNameDir, 'manifest.json'),
      JSON.stringify({ description: 'nameless' }),
    );

    // Full manifest exercising every normalization branch.
    const fullDir = path.join(root, 'full-skill');
    fs.mkdirSync(fullDir, { recursive: true });
    fs.writeFileSync(path.join(fullDir, 'prompt.md'), 'prompt');
    fs.writeFileSync(path.join(fullDir, 'handler.js'), 'module.exports = {};');
    fs.writeFileSync(
      path.join(fullDir, 'manifest.json'),
      JSON.stringify({
        name: 'full-skill',
        description: 'full manifest skill',
        trigger: 'do-it',
        user_invocable: false,
        aliases: ['f', 'fs'],
        tags: ['a', 'b'],
        platforms: ['cosh'],
        paths: '**/*.vue', // non-array -> null (always active)
        when_to_use: 'for testing',
        'allowed-tools': ['Read', ' Write ', ''],
        'disable-model-invocation': true,
        context: 'fork',
        model: 'test-model',
      }),
    );

    // String-form tools and string-form boolean flag.
    const strDir = path.join(root, 'str-skill');
    fs.mkdirSync(strDir, { recursive: true });
    fs.writeFileSync(
      path.join(strDir, 'manifest.json'),
      JSON.stringify({
        name: 'str-skill',
        allowed_tools: 'Read, Write , Bash',
        disable_model_invocation: 'yes',
        paths: ['*.ts'],
      }),
    );

    // Minimal manifest -> defaults.
    const minDir = path.join(root, 'minimal-skill');
    fs.mkdirSync(minDir, { recursive: true });
    fs.writeFileSync(
      path.join(minDir, 'manifest.json'),
      JSON.stringify({ name: 'minimal-skill' }),
    );

    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const skills = skillModule.loadSkillsFromDir(root, 'user');

    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to load skill'),
    );
    expect([...skills.keys()].sort()).toEqual(['full-skill', 'minimal-skill', 'str-skill']);

    const full = skills.get('full-skill');
    expect(full.trigger).toBe('/do-it');
    expect(full.userInvocable).toBe(false);
    expect(full.aliases).toEqual(['f', 'fs']);
    expect(full.tags).toEqual(['a', 'b']);
    expect(full.platforms).toEqual(['cosh']);
    expect(full.paths).toBeNull();
    expect(full.whenToUse).toBe('for testing');
    expect(full.allowedTools).toEqual(['Read', 'Write']);
    expect(full.disableModelInvocation).toBe(true);
    expect(full.context).toBe('fork');
    expect(full.model).toBe('test-model');
    expect(full.promptPath).toBe(path.join(fullDir, 'prompt.md'));
    expect(full.handlerPath).toBe(path.join(fullDir, 'handler.js'));
    expect(full.source).toBe('user');

    const str = skills.get('str-skill');
    expect(str.allowedTools).toEqual(['Read', 'Write', 'Bash']);
    expect(str.disableModelInvocation).toBe(true);
    expect(str.paths).toEqual(['*.ts']);

    const min = skills.get('minimal-skill');
    expect(min.trigger).toBe('/minimal-skill');
    expect(min.userInvocable).toBe(true);
    expect(min.aliases).toEqual([]);
    expect(min.category).toBe('others');
    expect(min.paths).toBeNull();
    expect(min.whenToUse).toBe('');
    expect(min.allowedTools).toBeNull();
    expect(min.disableModelInvocation).toBe(false);
    expect(min.context).toBe('inline');
    expect(min.model).toBeNull();
    expect(min.promptPath).toBeNull();
    expect(min.handlerPath).toBeNull();
  });
});

// ── discoverAllSkills project chain + legacy conversion ─────────────────────

describe('discoverAllSkills project chain', () => {
  test('loads project manifest skills and converts nested legacy SKILL.md', () => {
    const proj = path.join(TMP_ROOT, 'proj');

    // New-format project manifest skill (canonical works/data path).
    const manifestSkillDir = path.join(proj, 'works', 'data', 'khy', 'skills', 'zz-proj-manifest');
    fs.mkdirSync(manifestSkillDir, { recursive: true });
    fs.writeFileSync(path.join(manifestSkillDir, 'prompt.md'), 'proj prompt');
    fs.writeFileSync(
      path.join(manifestSkillDir, 'manifest.json'),
      JSON.stringify({ name: 'zz-proj-manifest', description: 'proj manifest' }),
    );

    // Legacy project path manifest skill.
    const legacyManifestDir = path.join(proj, '.khyquant', 'skills', 'zz-legacy-manifest');
    fs.mkdirSync(legacyManifestDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyManifestDir, 'manifest.json'),
      JSON.stringify({ name: 'zz-legacy-manifest', description: 'legacy proj manifest' }),
    );

    // Nested category/skill/SKILL.md discovered by the deep legacy loader.
    const oldSkillDir = path.join(
      proj,
      'works',
      'data',
      'khy',
      'skills',
      'category',
      'zz-old-skill',
    );
    fs.mkdirSync(oldSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(oldSkillDir, 'SKILL.md'),
      '---\nname: zz-old-skill\ndescription: nested legacy\n---\n\nold skill body\n',
    );

    try {
      const all = skillModule.discoverAllSkills(proj);

      const projManifest = all.get('zz-proj-manifest');
      expect(projManifest).toBeDefined();
      expect(projManifest.source).toBe('project');
      expect(projManifest.promptPath).toBe(path.join(manifestSkillDir, 'prompt.md'));

      const legacyManifest = all.get('zz-legacy-manifest');
      expect(legacyManifest).toBeDefined();
      expect(legacyManifest.source).toBe('project');

      const converted = all.get('zz-old-skill');
      expect(converted).toBeDefined();
      expect(converted.trigger).toBe('/zz-old-skill');
      expect(converted.userInvocable).toBe(true);
      expect(converted.source).toBe('project');
      expect(converted.promptPath).toBe(path.join(oldSkillDir, 'SKILL.md'));
      expect(converted._legacyBody).toContain('old skill body');
      expect(converted.paths).toBeNull();
      expect(converted.context).toBe('inline');
    } finally {
      skillModule.invalidateCache();
    }
  });
});
