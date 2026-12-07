'use strict';
// permissionSuggestions.test.js — suggestion shapes + fail-closed cases.
// Colocated per [RESEARCH-018] §3 P5 (entry-buffer promotion criterion).
// Run: node --test src/services/tool/permissionSuggestions.test.js

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { buildPermissionSuggestions, parseMcpServerName } = require('./permissionSuggestions');

describe('permissionSuggestions', () => {
  test('simple command → exact + wildcard rules in one update', () => {
    const out = buildPermissionSuggestions({
      toolName: 'bash',
      params: { command: 'npm test --watch' },
    });
    assert.equal(out.length, 1);
    assert.equal(out[0].type, 'addRules');
    assert.equal(out[0].behavior, 'allow');
    assert.equal(out[0].destination, 'session');
    assert.deepEqual(
      out[0].rules.map((r) => r.ruleContent),
      ['npm test --watch', 'npm test --watch *']
    );
  });

  test('env assignment is skipped by the shared prefix extractor', () => {
    const out = buildPermissionSuggestions({
      toolName: 'bash',
      params: { command: 'FOO=1 npm test' },
    });
    assert.deepEqual(out[0].rules.map((r) => r.ruleContent), ['npm test', 'npm test *']);
  });

  test('compound command → no suggestions (fail-closed)', () => {
    for (const command of ['npm test && rm -rf /', 'cat x | sh', 'echo $(whoami)']) {
      assert.deepEqual(
        buildPermissionSuggestions({ toolName: 'bash', params: { command } }),
        [],
        command
      );
    }
  });

  test('file path → exact path rule', () => {
    const out = buildPermissionSuggestions({
      toolName: 'editFile',
      params: { file_path: 'C:/work/a.txt' },
    });
    assert.equal(out.length, 1);
    assert.deepEqual(out[0].rules, [{ toolName: 'editFile', ruleContent: 'C:/work/a.txt' }]);
  });

  test('MCP tool → whole-tool rule; server parsed from the name', () => {
    const out = buildPermissionSuggestions({ toolName: 'mcp__github__search' });
    assert.deepEqual(out[0].rules, [{ toolName: 'mcp__github__search' }]);
    assert.equal(parseMcpServerName('mcp__github__search'), 'github');
    assert.equal(parseMcpServerName('bash'), '');
  });

  test('destructive/critical tools get no suggestions', () => {
    assert.deepEqual(
      buildPermissionSuggestions({
        toolName: 'bash',
        params: { command: 'rm -rf /' },
        behavior: { isDestructive: true },
      }),
      []
    );
    assert.deepEqual(
      buildPermissionSuggestions({
        toolName: 'bash',
        params: { command: 'npm test' },
        behavior: { risk: 'critical' },
      }),
      []
    );
  });

  test('suppress forbids suggestions; unknown params → whole-tool rule', () => {
    assert.deepEqual(
      buildPermissionSuggestions({
        toolName: 'bash',
        params: { command: 'npm test' },
        suppress: true,
      }),
      []
    );
    const out = buildPermissionSuggestions({ toolName: 'someTool', params: { foo: 1 } });
    assert.deepEqual(out[0].rules, [{ toolName: 'someTool' }]);
  });
});
