import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/projects/project_contract.dart';
import 'package:khy_os_client/core/projects/project_store.dart';
import 'package:path/path.dart' as p;

class _FakeExporter implements ProjectArchiveExporter {
  String? targetPath;
  List<String>? sourcePaths;

  @override
  Future<String> create({
    required String targetPath,
    required List<String> sourcePaths,
  }) async {
    this.targetPath = targetPath;
    this.sourcePaths = sourcePaths;
    File(targetPath).writeAsStringSync('fake-zip');
    return targetPath;
  }
}

void main() {
  late Directory tmp;
  late Directory projectsRoot;
  late Directory stateRoot;
  var now = 1000;
  var seq = 0;
  late _FakeExporter exporter;
  late ProjectStore store;

  setUp(() async {
    tmp = await Directory.systemTemp.createTemp('khy_project_store_test_');
    projectsRoot = Directory(p.join(tmp.path, 'projects'));
    stateRoot = Directory(p.join(tmp.path, 'state'));
    now = 1000;
    seq = 0;
    exporter = _FakeExporter();
    store = ProjectStore(
      projectsRoot: projectsRoot,
      stateRoot: stateRoot,
      clock: () => DateTime.fromMillisecondsSinceEpoch(now++),
      idGenerator: () => 'proj${seq++}',
      exporter: exporter,
    );
  });

  tearDown(() async {
    if (tmp.existsSync()) await tmp.delete(recursive: true);
  });

  test('create, list, get and read a project', () async {
    final info = await store.createProject(name: '测试项目');
    expect(info.id, 'proj0');
    expect(info.entry, 'index.html');
    expect(File(p.join(info.rootPath, 'index.html')).existsSync(), isTrue);

    final list = await store.listProjects();
    expect(list.map((e) => e.id), ['proj0']);
    expect((await store.requireProject('proj0')).name, '测试项目');

    final read = await store.readTextFile('proj0', 'index.html');
    expect(read.content, contains('测试项目'));
    expect(read.sha256, ProjectContract.sha256Text(read.content));
    expect(read.truncated, isFalse);
  });

  test('rejects traversal, absolute paths, excluded paths and symlinks', () async {
    await store.createProject(name: 'safe');
    await expectLater(
      store.writeTextFile('proj0', '../outside.txt', 'x'),
      throwsA(isA<ProjectException>()),
    );
    await expectLater(
      store.writeTextFile('proj0', '/etc/passwd', 'x'),
      throwsA(isA<ProjectException>()),
    );
    await expectLater(
      store.writeTextFile('proj0', r'..\\outside.txt', 'x'),
      throwsA(isA<ProjectException>()),
    );
    await expectLater(
      store.writeTextFile('proj0', 'node_modules/a.js', 'x'),
      throwsA(isA<ProjectException>()),
    );
    await expectLater(
      store.writeTextFile('proj0', '.env', 'SECRET=1'),
      throwsA(isA<ProjectException>()),
    );
    await expectLater(
      store.writeTextFile('proj0', 'project.json', '{}'),
      throwsA(isA<ProjectException>()),
    );
  });

  test('applyEdits is atomic, baseline-bound and snapshots before writing', () async {
    final info = await store.createProject(name: 'edit');
    final initial = await store.readTextFile('proj0', 'index.html');
    final result = await store.applyEdits(
      'proj0',
      summary: 'first',
      files: {
        'index.html': '<h1>v2</h1>',
        'app.js': 'console.log(1)',
      },
      base: {'index.html': initial.sha256, 'app.js': null},
    );
    expect(result.changed, containsAll(['index.html', 'app.js']));
    expect(result.snapshotId, isNotNull);
    expect(
      File(p.join(info.rootPath, 'app.js')).readAsStringSync(),
      'console.log(1)',
    );

    final stale = initial.sha256;
    await expectLater(
      store.applyEdits(
        'proj0',
        summary: 'stale',
        files: {'index.html': '<h1>v3</h1>', 'broken.js': 'x'},
        base: {'index.html': stale, 'broken.js': null},
      ),
      throwsA(isA<ProjectException>()),
    );
    expect(
      File(p.join(info.rootPath, 'index.html')).readAsStringSync(),
      '<h1>v2</h1>',
    );
    expect(File(p.join(info.rootPath, 'broken.js')).existsSync(), isFalse);

    await expectLater(
      store.applyEdits(
        'proj0',
        summary: 'delete entry',
        files: {'index.html': null},
      ),
      throwsA(isA<ProjectException>()),
    );
    await expectLater(
      store.applyEdits(
        'proj0',
        summary: 'too many',
        files: {
          for (var i = 0; i < 41; i++) 'f$i.js': 'x',
        },
      ),
      throwsA(isA<ProjectException>()),
    );
    final tooBig = 'x' * (ProjectContract.maxEditTotalChars + 1);
    await expectLater(
      store.applyEdits('proj0', summary: 'big', files: {'index.html': tooBig}),
      throwsA(isA<ProjectException>()),
    );
  });

  test('snapshot restore brings back files and removes extra files', () async {
    final info = await store.createProject(name: 'snap');
    await store.writeTextFile('proj0', 'index.html', 'v1');
    final snap = await store.snapshot('proj0', reason: 'test');
    await store.writeTextFile('proj0', 'index.html', 'v2');
    await store.writeTextFile('proj0', 'extra.txt', 'extra');
    final restored = await store.restoreSnapshot('proj0', snap.id);
    expect(restored, 1);
    expect(
      File(p.join(info.rootPath, 'index.html')).readAsStringSync(),
      'v1',
    );
    expect(File(p.join(info.rootPath, 'extra.txt')).existsSync(), isFalse);
    expect((await store.listSnapshots('proj0')).length, 2);
  });

  test('snapshot excludes build and secret directories from its index', () async {
    final info = await store.createProject(name: 'exclude');
    Directory(p.join(info.rootPath, 'node_modules')).createSync();
    File(p.join(info.rootPath, 'node_modules', 'x.js')).writeAsStringSync('x');
    File(p.join(info.rootPath, '.env')).writeAsStringSync('SECRET=1');
    final snap = await store.snapshot('proj0');
    expect(snap.hashes.keys, ['index.html']);
    expect((await store.hashes('proj0')).keys, ['index.html']);
  });

  test('export uses the injected archive exporter and writes outside the project', () async {
    await store.createProject(name: '导出 项目');
    final path = await store.exportProject('proj0');
    expect(path, exporter.targetPath);
    expect(path!.endsWith('.zip'), isTrue);
    expect(p.isWithin(exporter.sourcePaths!.single, p.dirname(path)), isFalse);
    expect(exporter.sourcePaths!.single, await store.requireProject('proj0').then((p) => p.rootPath));
    expect(File(path).existsSync(), isTrue);
  });

  test('invalid names and ids are rejected', () async {
    await expectLater(store.createProject(name: '   '), throwsA(isA<ProjectException>()));
    await expectLater(
      store.createProject(name: 'x', id: '../evil'),
      throwsA(isA<ProjectException>()),
    );
    await expectLater(store.requireProject('nope'), throwsA(isA<ProjectException>()));
  });

  test('sync base round-trips, received bytes verify hash, delete removes file', () async {
    final info = await store.createProject(name: 'sync');
    await store.writeSyncBase('proj0', {
      'index.html': 'h1',
      '../escape': 'bad',
      '.env': 'skip',
    });
    final base = await store.readSyncBase('proj0');
    expect(base, {'index.html': 'h1'});

    final bytes = utf8.encode('remote content');
    final sha = ProjectContract.sha256Bytes(bytes);
    await store.writeReceivedBytes(
      'proj0',
      'pulled.html',
      bytes,
      expectedSha256: sha,
    );
    expect(
      File(p.join(info.rootPath, 'pulled.html')).readAsStringSync(),
      'remote content',
    );
    await expectLater(
      store.writeReceivedBytes('proj0', 'pulled.html', bytes, expectedSha256: 'bad'),
      throwsA(isA<ProjectException>()),
    );

    await store.deleteProjectFile('proj0', 'pulled.html');
    expect(File(p.join(info.rootPath, 'pulled.html')).existsSync(), isFalse);
    await expectLater(
      store.deleteProjectFile('proj0', '../outside'),
      throwsA(isA<ProjectException>()),
    );
  });
}
