import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/agent/agent_prompt.dart';
import 'package:khy_os_client/core/floating/floating_status_controller.dart';
import 'package:khy_os_client/core/floating/overlay_receipt_store.dart';

const _png = <int>[
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  0x00,
  0x00,
  0x00,
  0x0d,
];

void main() {
  late Directory docs;
  late Directory root;

  setUp(() async {
    docs = await Directory.systemTemp.createTemp('agent-prompt-test');
    root = Directory('${docs.path}/floating/attachments');
    await root.create(recursive: true);
  });

  tearDown(() {
    if (docs.existsSync()) docs.deleteSync(recursive: true);
  });

  Map<String, dynamic> imageManifest(File file, {String name = 'screen.png'}) =>
      {
        'text': '看看这张图',
        'attachmentVersion': 1,
        'attachments': [
          {
            'id': 'a1',
            'name': name,
            'mimeType': 'image/png',
            'size': file.lengthSync(),
            'kind': 'image',
            'path': file.path,
            'sha256': sha256.convert(file.readAsBytesSync()).toString(),
          },
        ],
      };

  Future<File> writeImage() async {
    final file = File('${root.path}/screen.png');
    await file.writeAsBytes(_png);
    return file;
  }

  test('legacy text-only prompt and user content stay plain strings', () async {
    final prompt = AgentPrompt.fromInbox({
      'text': '  hello  ',
    }, attachmentsRoot: root);
    expect(prompt.text, 'hello');
    expect(prompt.images, isEmpty);
    expect(prompt.documents, isEmpty);
    expect(await prompt.userContent(), 'hello');
  });

  test(
    'image validation checks bytes and emits shared image_url data URI',
    () async {
      final file = await writeImage();
      final prompt = await AgentPrompt.fromInbox(
        imageManifest(file),
        attachmentsRoot: root,
      ).validateFiles();
      expect(prompt.hasImages, isTrue);
      final content = await prompt.userContent() as List;
      expect(content.first, {'type': 'text', 'text': '看看这张图'});
      expect(content[1]['type'], 'image_url');
      expect(
        content[1]['image_url']['url'],
        'data:image/png;base64,${base64Encode(_png)}',
      );
    },
  );

  test('hash mismatch and image bytes/type mismatch fail closed', () async {
    final file = await writeImage();
    final badHash = imageManifest(file);
    badHash['attachments'][0]['sha256'] = '0' * 64;
    await expectLater(
      AgentPrompt.fromInbox(badHash, attachmentsRoot: root).validateFiles(),
      throwsA(isA<FormatException>()),
    );
    final badType = imageManifest(file);
    badType['attachments'][0]['mimeType'] = 'image/jpeg';
    await expectLater(
      AgentPrompt.fromInbox(badType, attachmentsRoot: root).validateFiles(),
      throwsA(isA<FormatException>()),
    );
  });

  test(
    'foreign paths, oversize declarations and too many images are rejected',
    () async {
      final file = await writeImage();
      final foreign = imageManifest(file);
      foreign['attachments'][0]['path'] = '${docs.path}/outside.png';
      expect(
        () => AgentPrompt.fromInbox(foreign, attachmentsRoot: root),
        throwsFormatException,
      );
      final oversized = imageManifest(file);
      oversized['attachments'][0]['size'] = 2 * 1024 * 1024 + 1;
      expect(
        () => AgentPrompt.fromInbox(oversized, attachmentsRoot: root),
        throwsFormatException,
      );
      final many = imageManifest(file);
      many['attachments'] = List.generate(
        5,
        (i) => {...imageManifest(file)['attachments'][0] as Map, 'id': 'a$i'},
      );
      expect(
        () => AgentPrompt.fromInbox(many, attachmentsRoot: root),
        throwsFormatException,
      );
    },
  );

  test(
    'document sidecar text and truncation notice join the text block',
    () async {
      final doc = File('${root.path}/notes.txt');
      await doc.writeAsString('第一行\n第二行');
      final sidecar = File('${root.path}/notes.txt.text');
      await sidecar.writeAsString('第一行\n第二行');
      final prompt = await AgentPrompt.fromInbox({
        'text': '总结附件',
        'attachmentVersion': 1,
        'attachments': [
          {
            'id': 'd1',
            'name': 'notes.txt',
            'mimeType': 'text/plain',
            'size': doc.lengthSync(),
            'kind': 'document',
            'path': doc.path,
            'sha256': sha256.convert(doc.readAsBytesSync()).toString(),
            'textPath': sidecar.path,
            'textChars': 7,
            'textTruncated': true,
          },
        ],
      }, attachmentsRoot: root).validateFiles();
      final content = await prompt.userContent() as String;
      expect(content, contains('总结附件'));
      expect(content, contains('文档「notes.txt」文本（已截断）'));
      expect(content, contains('第一行\n第二行'));
      expect(content, isNot(contains('data:')));
    },
  );

  test(
    'missing document sidecar produces honest filename/path/manifest note',
    () async {
      final doc = File('${root.path}/manual.pdf');
      await doc.writeAsBytes([1, 2, 3]);
      final prompt = await AgentPrompt.fromInbox({
        'text': '阅读附件',
        'attachmentVersion': 1,
        'attachments': [
          {
            'id': 'd1',
            'name': 'manual.pdf',
            'mimeType': 'application/pdf',
            'size': 3,
            'kind': 'document',
            'path': doc.path,
            'sha256': sha256.convert([1, 2, 3]).toString(),
          },
        ],
      }, attachmentsRoot: root).validateFiles();
      final content = await prompt.userContent() as String;
      expect(content, contains('未能读取文本'));
      expect(content, contains(doc.path));
      expect(content, contains('manual.pdf'));
      expect(content, contains('application/pdf'));
    },
  );

  test(
    'receipt store appends bounded metadata without prompt or attachment text',
    () async {
      final store = OverlayReceiptStore.inDocs(docs.path);
      expect(store.file.path, '${docs.path}/floating/receipts.jsonl');
      await Future.wait([
        store.append(eventId: 'e1', status: 'accepted', attachmentCount: 1),
        store.append(eventId: 'e2', status: 'rejected', reason: 'x' * 1000),
      ]);
      final lines = await store.file.readAsLines();
      expect(lines, hasLength(2));
      final accepted = jsonDecode(lines[0]) as Map;
      expect(accepted['eventId'], 'e1');
      expect(accepted['status'], 'accepted');
      expect(accepted['attachmentCount'], 1);
      expect(lines.join(), isNot(contains('x' * 301)));
    },
  );

  test('watcher defaults to floating/attachments beside inbox', () async {
    final inbox = File('${docs.path}/floating/inbox.jsonl');
    final watcher = FloatingInboxWatcher(
      inbox,
      interval: const Duration(milliseconds: 10),
    );
    final events = <FloatingInboxEvent>[];
    final sub = watcher.events.listen(events.add);
    watcher.start();
    await inbox.writeAsString(
      '${jsonEncode(imageManifest(await writeImage()))}\n',
      flush: true,
    );
    await Future<void>.delayed(const Duration(milliseconds: 150));
    final text = events.whereType<FloatingInboxText>().single;
    expect(text.parseError, isNull);
    expect(text.prompt, isNotNull);
    expect(text.prompt!.hasImages, isTrue);
    await sub.cancel();
    await watcher.dispose();
  });

  test(
    'watcher rejects malformed attachment manifest and dedupes eventId',
    () async {
      final inbox = File('${docs.path}/floating/inbox.jsonl');
      final watcher = FloatingInboxWatcher(
        inbox,
        attachmentsRoot: root,
        interval: const Duration(milliseconds: 10),
      );
      final events = <FloatingInboxEvent>[];
      final sub = watcher.events.listen(events.add);
      watcher.start();
      final line = jsonEncode({
        'eventId': 'same-event',
        'text': 'secret prompt',
        'attachmentVersion': 2,
        'attachments': [],
      });
      await inbox.writeAsString('$line\n$line\n', flush: true);
      await Future<void>.delayed(const Duration(milliseconds: 150));
      final texts = events.whereType<FloatingInboxText>().toList();
      expect(
        texts,
        hasLength(1),
        reason: 'same eventId must dispatch only once',
      );
      expect(texts.single.parseError, isNotNull);
      expect(texts.single.prompt, isNull);
      await sub.cancel();
      await watcher.dispose();
    },
  );
}
