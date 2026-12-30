'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { extractToolArtifacts, shellTarget } = require('../../src/services/toolArtifacts');

test('write/edit/delete artifacts are extracted from input, result and diff', () => {
  const write = extractToolArtifacts(
    'Write',
    { file_path: '/tmp/note.md', content: 'a\nb\nc' },
    { success: true, path: '/tmp/note.md' }
  );
  assert.equal(write.artifacts.length, 1);
  assert.deepEqual(write.artifacts[0], {
    kind: 'file',
    action: 'write',
    path: '/tmp/note.md',
    lines: 3,
  });

  const edit = extractToolArtifacts(
    'Edit',
    { file_path: '/tmp/note.md', old_string: 'a', new_string: 'b' },
    '已修改',
    { filePath: '/tmp/note.md', rows: [{ kind: 'del', text: 'a' }, { kind: 'add', text: 'b' }] }
  );
  assert.equal(edit.artifacts[0].action, 'edit');
  assert.equal(edit.artifacts[0].path, '/tmp/note.md');
  assert.equal(edit.artifacts[0].added, 1);
  assert.equal(edit.artifacts[0].removed, 1);
  assert.equal(edit.diff.added, 1);
  assert.equal(edit.diff.removed, 1);

  const del = extractToolArtifacts('Bash', { command: 'rm -f /tmp/note.md' }, { success: true, deleted: true });
  assert.equal(del.artifacts[0].action, 'delete');
  assert.equal(del.artifacts[0].path, '/tmp/note.md');
});

test('result file lists and artifacts arrays become artifact entries', () => {
  const res = extractToolArtifacts(
    'Edit',
    {},
    {
      modifiedFiles: ['/a.js', '/b.js'],
      deletedFiles: ['/old.js'],
      artifacts: [{ path: '/out.json', action: 'create', lines: 5 }],
    }
  );
  const paths = res.artifacts.map((a) => `${a.action}:${a.path}`);
  assert.ok(paths.includes('edit:/a.js'));
  assert.ok(paths.includes('edit:/b.js'));
  assert.ok(paths.includes('delete:/old.js'));
  assert.ok(paths.includes('create:/out.json'));
});

test('search/fetch tools do not create fake file artifacts; shellTarget picks the target', () => {
  const search = extractToolArtifacts('web_search', { query: '408' }, { results: [{ url: 'https://x' }] });
  assert.deepEqual(search.artifacts, []);
  assert.equal(search.diff, null);
  assert.equal(shellTarget('rm -f /tmp/note.md'), '/tmp/note.md');
  assert.equal(shellTarget('Remove-Item "C:\\tmp\\a.txt" -Force'), 'C:\\tmp\\a.txt');
  assert.equal(shellTarget('sed -i s/a/b/ /tmp/note.md'), '/tmp/note.md');
});
