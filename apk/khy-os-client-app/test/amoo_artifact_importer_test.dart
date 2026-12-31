import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/agent/amoo_artifact_importer.dart';

void main() {
  late Directory root;
  late Directory artifacts;
  late Directory workspace;
  late AmooArtifactImporter importer;

  setUp(() async {
    root = await Directory.systemTemp.createTemp('amoo-artifact-test-');
    artifacts = await Directory('${root.path}/artifacts')
        .create(recursive: true);
    workspace = await Directory('${root.path}/workspace')
        .create(recursive: true);
    importer = AmooArtifactImporter(
      artifactRoot: artifacts,
      workspaceRoot: workspace,
    );
  });

  tearDown(() async {
    if (await root.exists()) await root.delete(recursive: true);
  });

  test('导入后回读校验 size 与 SHA-256', () async {
    final bytes = utf8.encode('<html>贪吃蛇</html>');
    await File('${artifacts.path}/game.html').writeAsBytes(bytes);
    final result = await importer.importOne({
      'path': 'game.html',
      'size': bytes.length,
      'sha256': sha256.convert(bytes).toString(),
    });
    expect(result.verified, isTrue);
    expect(result.size, bytes.length);
    expect(await File(result.absolutePath).readAsBytes(), bytes);
  });

  test('同 hash 重复导入幂等', () async {
    final bytes = utf8.encode('same');
    await File('${artifacts.path}/same.txt').writeAsBytes(bytes);
    final artifact = {
      'path': 'same.txt',
      'size': bytes.length,
      'sha256': sha256.convert(bytes).toString(),
    };
    final first = await importer.importOne(artifact);
    final second = await importer.importOne(artifact);
    expect(first.verified, isTrue);
    expect(second.verified, isTrue);
    expect(second.absolutePath, first.absolutePath);
    expect(second.conflict, isFalse);
  });

  test('异 hash 同名文件不覆盖', () async {
    await File('${artifacts.path}/same.txt').writeAsString('new');
    await File('${workspace.path}/same.txt').writeAsString('old');
    final result = await importer.importOne({
      'path': 'same.txt',
      'size': 3,
      'sha256': sha256.convert(utf8.encode('new')).toString(),
    });
    expect(result.verified, isTrue);
    expect(result.conflict, isTrue);
    expect(result.absolutePath, isNot('${workspace.path}/same.txt'));
    expect(await File('${workspace.path}/same.txt').readAsString(), 'old');
  });

  test('PNG 导入写 manifest 且 MIME/哈希一致', () async {
    final bytes = base64Decode(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nKsAAAAASUVORK5CYII=',
    );
    await File('${artifacts.path}/pixel.png').writeAsBytes(bytes);
    final batch = await importer.importAll([
      {
        'path': 'pixel.png',
        'size': bytes.length,
        'sha256': sha256.convert(bytes).toString(),
      },
    ]);
    expect(batch.ok, isTrue);
    expect(batch.items.single.mime, 'image/png');
    final manifest = jsonDecode(
      await File('${workspace.path}/manifest.json').readAsString(),
    ) as Map<String, dynamic>;
    final entry = (manifest['artifacts'] as List).single as Map<String, dynamic>;
    expect(entry['path'], 'pixel.png');
    expect(entry['mime'], 'image/png');
    expect(entry['sha256'], sha256.convert(bytes).toString());
  });

  test('非法工件不静默跳过，批次 ok=false', () async {
    final batch = await importer.importAll(['not-a-map']);
    expect(batch.ok, isFalse);
    expect(batch.failures.single.error, 'invalid_artifact');
  });

  test('路径穿越被拒绝', () async {
    final result = await importer.importOne({
      'path': '../secret.txt',
      'size': 1,
      'sha256': sha256.convert(utf8.encode('x')).toString(),
    });
    expect(result.verified, isFalse);
    expect(result.error, 'invalid_relative_path');
  });
}
