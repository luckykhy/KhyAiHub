'use strict';

const pm = require('../../src/permissions/patternMatcher');
const { resolveNumeric } = require('../../src/services/flagRegistry');

describe('patternMatcher.extractCommandPrefix', () => {
  test.each([
    ['null', null],
    ['undefined', undefined],
    ['number', 123],
    ['object', { command: 'ls' }],
  ])('returns null for non-string input %s', (_label, input) => {
    expect(pm.extractCommandPrefix(input)).toBeNull();
  });

  test.each([
    ['empty string', ''],
    ['whitespace only', '   \t  '],
  ])('returns null for %s', (_label, input) => {
    expect(pm.extractCommandPrefix(input)).toBeNull();
  });

  test.each([
    ['and-and', 'ls && rm -rf /'],
    ['or-or', 'ls || rm -rf /'],
    ['semicolon', 'ls; rm -rf /'],
    ['pipe', 'ls | grep x'],
    ['redirect out', 'ls > out.txt'],
    ['redirect in', 'wc < file.txt'],
    ['backtick', 'ls `whoami`'],
    ['background ampersand', 'sleep 10 &'],
    ['newline', 'ls\nrm -rf /'],
    ['carriage return', 'ls\r\nrm'],
    ['command substitution', 'ls $(whoami)'],
  ])('refuses compound structure: %s', (_label, command) => {
    expect(pm.extractCommandPrefix(command)).toBeNull();
  });

  test('returns the normalized simple command for a plain invocation', () => {
    expect(pm.extractCommandPrefix('npm run test')).toBe('npm run test');
    expect(pm.extractCommandPrefix('  npm   run   test  ')).toBe('npm run test');
  });

  test('skips leading environment assignments', () => {
    expect(pm.extractCommandPrefix('FOO=1 npm test')).toBe('npm test');
    expect(pm.extractCommandPrefix('A=1 B=2 npm run build')).toBe('npm run build');
    expect(pm.extractCommandPrefix('_A=1 B2=2 cmd')).toBe('cmd');
  });

  test('returns null when the text is only environment assignments', () => {
    expect(pm.extractCommandPrefix('FOO=1 BAR=2')).toBeNull();
  });
});

describe('patternMatcher.matchPatternRule — rule/tool validation', () => {
  test.each([
    ['null rule', null],
    ['string rule', 'not-an-object'],
    ['number rule', 42],
  ])('returns false for invalid rule: %s', (_label, rule) => {
    expect(pm.matchPatternRule(rule, 'bash', {})).toBe(false);
  });

  test('returns false when tool names differ', () => {
    const rule = { toolName: 'bash', pattern: null };
    expect(pm.matchPatternRule(rule, 'read', {})).toBe(false);
  });

  test('a rule with an empty toolName never matches, even for empty toolName', () => {
    expect(pm.matchPatternRule({}, undefined, {})).toBe(false);
  });

  test('fail-closed: an unexpected error while reading the rule returns false', () => {
    const throwingRule = {};
    Object.defineProperty(throwingRule, 'toolName', {
      get() {
        throw new Error('boom');
      },
    });
    expect(pm.matchPatternRule(throwingRule, 'bash', {})).toBe(false);
  });
});

describe('patternMatcher.matchPatternRule — form (a) tool-only rule', () => {
  test.each([null, undefined, '', '   '])('matches when pattern is %j', (pattern) => {
    const rule = { toolName: 'bash', pattern };
    expect(pm.matchPatternRule(rule, 'bash', { command: 'anything' })).toBe(true);
  });

  test('does not match a different tool', () => {
    const rule = { toolName: 'bash', pattern: null };
    expect(pm.matchPatternRule(rule, 'write', {})).toBe(false);
  });
});

describe('patternMatcher.matchPatternRule — form (b) command prefix globs', () => {
  const rule = { toolName: 'bash', pattern: 'npm run *' };

  test('matches a matching command prefix', () => {
    expect(pm.matchPatternRule(rule, 'bash', { command: 'npm run test' })).toBe(true);
  });

  test('supports the cmd alias', () => {
    expect(pm.matchPatternRule(rule, 'bash', { cmd: 'npm run build' })).toBe(true);
  });

  test('does not match a different command', () => {
    expect(pm.matchPatternRule(rule, 'bash', { command: 'yarn add x' })).toBe(false);
  });

  test('glob is anchored: extra trailing characters fail an exact pattern', () => {
    const exact = { toolName: 'bash', pattern: 'npm test' };
    expect(pm.matchPatternRule(exact, 'bash', { command: 'npm test' })).toBe(true);
    expect(pm.matchPatternRule(exact, 'bash', { command: 'npm test extra' })).toBe(false);
  });

  test('matching is case-sensitive', () => {
    expect(pm.matchPatternRule(rule, 'bash', { command: 'NPM RUN test' })).toBe(false);
  });

  test('fail-closed: compound commands never match even if prefix looks right', () => {
    expect(
      pm.matchPatternRule(rule, 'bash', { command: 'npm run test && rm -rf /' })
    ).toBe(false);
    expect(
      pm.matchPatternRule(rule, 'bash', { command: 'npm run build | tee log' })
    ).toBe(false);
    expect(
      pm.matchPatternRule(rule, 'bash', { command: 'npm run build > out.log' })
    ).toBe(false);
  });

  test('env assignments are stripped before glob matching', () => {
    const broad = { toolName: 'bash', pattern: 'npm *' };
    expect(pm.matchPatternRule(broad, 'bash', { command: 'FOO=1 npm test' })).toBe(true);
  });
});

describe('patternMatcher.matchPatternRule — form (c) non-command param globs', () => {
  test('matches file_path glob', () => {
    const rule = { toolName: 'read', pattern: '*.txt' };
    expect(pm.matchPatternRule(rule, 'read', { file_path: 'notes.txt' })).toBe(true);
    expect(pm.matchPatternRule(rule, 'read', { file_path: 'notes.md' })).toBe(false);
  });

  test('matches path fallback param', () => {
    const rule = { toolName: 'write', pattern: '*.json' };
    expect(pm.matchPatternRule(rule, 'write', { path: 'config.json' })).toBe(true);
  });

  test('double-star glob matches files in any directory', () => {
    const rule = { toolName: 'read', pattern: '**/id_rsa' };
    expect(pm.matchPatternRule(rule, 'read', { file_path: '/home/u/.ssh/id_rsa' })).toBe(
      true
    );
    // Anchored double-star must not match a name that merely ends with id_rsa.
    expect(pm.matchPatternRule(rule, 'read', { file_path: '/data/backup_id_rsa' })).toBe(
      false
    );
  });

  test('JSON fallback serialization is glob-matched', () => {
    const rule = { toolName: 'custom', pattern: '*bar*' };
    expect(pm.matchPatternRule(rule, 'custom', { foo: 'bar' })).toBe(true);
  });

  test('a patterned rule with no serialized params does not match', () => {
    const rule = { toolName: 'read', pattern: '*.txt' };
    expect(pm.matchPatternRule(rule, 'read', null)).toBe(false);
    expect(pm.matchPatternRule(rule, 'read', undefined)).toBe(false);
  });

  test('tool-only rule still matches null params (form a takes precedence)', () => {
    const rule = { toolName: 'read', pattern: null };
    expect(pm.matchPatternRule(rule, 'read', null)).toBe(true);
  });
});

describe('patternMatcher._serializeParams priority', () => {
  test('command wins over every other field', () => {
    const serialized = pm._serializeParams({
      command: 'c',
      cmd: 'd',
      file_path: 'f',
      path: 'p',
    });
    expect(serialized).toBe('c');
  });

  test('cmd wins when command is absent', () => {
    expect(pm._serializeParams({ cmd: 'd', file_path: 'f' })).toBe('d');
  });

  test('file_path wins over path', () => {
    expect(pm._serializeParams({ file_path: 'f', path: 'p' })).toBe('f');
  });

  test('path is used when no higher-priority field exists', () => {
    expect(pm._serializeParams({ path: 'p' })).toBe('p');
  });

  test('falls back to JSON for unknown object shapes', () => {
    expect(pm._serializeParams({ a: 1 })).toBe('{"a":1}');
  });

  test.each([null, undefined, 'str', 123])('returns empty string for %j', (value) => {
    expect(pm._serializeParams(value)).toBe('');
  });

  test('returns empty string when JSON.stringify throws on a circular reference', () => {
    const circular = {};
    circular.self = circular;
    expect(pm._serializeParams(circular)).toBe('');
  });
});

describe('patternMatcher compiled-regex cache', () => {
  beforeEach(() => {
    pm._regexCache.clear();
  });
  afterEach(() => {
    pm._regexCache.clear();
  });

  test('reuses the compiled RegExp for the same pattern', () => {
    const first = pm._compilePattern('npm run *');
    const second = pm._compilePattern('npm run *');
    expect(first).toBeInstanceOf(RegExp);
    expect(first).toBe(second);
  });

  test('compiles distinct patterns to distinct regexes', () => {
    expect(pm._compilePattern('one *')).not.toBe(pm._compilePattern('two *'));
  });

  test('evicts the oldest entry when the bounded cache is full', () => {
    let cap = 256;
    try {
      const resolved = resolveNumeric('KHY_PERMISSION_PATTERN_CACHE_CAP');
      if (resolved > 0) cap = resolved;
    } catch {
      // flagRegistry unavailable — module falls back to 256.
    }

    for (let i = 0; i < cap + 2; i++) {
      pm._compilePattern(`evict-pattern-${i}`);
    }

    expect(pm._regexCache.size).toBe(cap);
    expect(pm._regexCache.has('evict-pattern-0')).toBe(false);
    expect(pm._regexCache.has('evict-pattern-1')).toBe(false);
    expect(pm._regexCache.has(`evict-pattern-${cap + 1}`)).toBe(true);
  });
});
