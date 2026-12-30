// F-04 mobile file/directory transfer engine tests.
//
// Loopback pairs two direction-neutral engines in-process (real temp files,
// real checkpoints, real `.khy-part` files) and drives both contract
// directions without a socket. The WSS transport and 100 MB on-device
// measurements are outside a unit test; every wire rule the phone owns is
// exercised here.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'package:khy_os_client/core/services/device_file_transfer.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';
import 'package:khy_os_client/core/services/file_transfer_link.dart';

Map<String, dynamic> copyFrame(Map<String, dynamic> frame) =>
    jsonDecode(jsonEncode(frame)) as Map<String, dynamic>;

Directory makeTempDir() {
  final dir = Directory.systemTemp.createTempSync('khy-f04-');
  addTearDown(() {
    try {
      if (dir.existsSync()) dir.deleteSync(recursive: true);
    } catch (_) {}
  });
  return dir;
}

String shaOfBytes(List<int> bytes) => sha256.convert(bytes).toString();

class LoopbackLink {
  final StreamController<Map<String, dynamic>> _toSender =
      StreamController<Map<String, dynamic>>();
  final StreamController<Map<String, dynamic>> _toReceiver =
      StreamController<Map<String, dynamic>>();

  final List<Map<String, dynamic>> senderSent = <Map<String, dynamic>>[];
  final List<Map<String, dynamic>> receiverSent = <Map<String, dynamic>>[];
  final List<({String side, Map<String, dynamic> frame})> timeline =
      <({String side, Map<String, dynamic> frame})>[];

  bool dropAll = false;
  bool dropSenderToReceiver = false;
  bool dropReceiverToSender = false;
  Duration senderDelay = Duration.zero;
  Duration receiverDelay = Duration.zero;
  Map<String, dynamic>? Function(Map<String, dynamic> frame)?
      fromSenderTransform;
  Map<String, dynamic>? Function(Map<String, dynamic> frame)?
      fromReceiverTransform;

  Stream<Map<String, dynamic>> get senderStream => _toSender.stream;
  Stream<Map<String, dynamic>> get receiverStream => _toReceiver.stream;

  void sendFromSender(Map<String, dynamic> frame) {
    final copy = copyFrame(frame);
    senderSent.add(copy);
    timeline.add((side: 'sender', frame: copy));
    if (dropAll || dropSenderToReceiver) return;
    var next = copyFrame(copy);
    final transformer = fromSenderTransform;
    if (transformer != null) {
      final transformed = transformer(copyFrame(copy));
      if (transformed == null) return;
      next = transformed;
    }
    _deliver(_toReceiver, next, senderDelay);
  }

  void sendFromReceiver(Map<String, dynamic> frame) {
    final copy = copyFrame(frame);
    receiverSent.add(copy);
    timeline.add((side: 'receiver', frame: copy));
    if (dropAll || dropReceiverToSender) return;
    var next = copyFrame(copy);
    final transformer = fromReceiverTransform;
    if (transformer != null) {
      final transformed = transformer(copyFrame(copy));
      if (transformed == null) return;
      next = transformed;
    }
    _deliver(_toSender, next, receiverDelay);
  }

  void _deliver(
    StreamController<Map<String, dynamic>> controller,
    Map<String, dynamic> frame,
    Duration delay,
  ) {
    void add() {
      if (dropAll || controller.isClosed) return;
      controller.add(copyFrame(frame));
    }

    if (delay == Duration.zero) {
      scheduleMicrotask(add);
    } else {
      Timer(delay, add);
    }
  }

  Future<void> close() async {
    dropAll = true;
    await _toSender.close();
    await _toReceiver.close();
  }
}

class TransferPair {
  TransferPair({
    required FileTransferRole senderRole,
    required FileTransferRole receiverRole,
    String deviceId = 'phone-1',
    String? senderDeviceId,
    String? receiverDeviceId,
    int chunkSize = DeviceLinkLimits.fileChunk,
    int senderIdleTimeoutMs = DeviceLinkLimits.fileIdleMs,
    int receiverIdleTimeoutMs = DeviceLinkLimits.fileIdleMs,
    int senderQuotaBytes = DeviceLinkLimits.fileQuota,
    int receiverQuotaBytes = DeviceLinkLimits.fileQuota,
    int receiverMaxConcurrent = DeviceLinkLimits.fileMaxConcurrent,
    bool receiverAllowReceive = true,
    FileTransferStore? sharedStore,
    Directory? tempRoot,
  }) {
    this.tempRoot = tempRoot ?? makeTempDir();
    if (sharedStore != null) {
      senderStore = sharedStore;
      receiverStore = sharedStore;
      store = sharedStore;
    } else {
      // Sender and receiver model two machines: each side keeps its own
      // private checkpoint root even though both share the phone's deviceId.
      senderStore = FileTransferStore(
        privateRoot: Directory(p.join(this.tempRoot.path, 'sender-private')),
        receivedBase: Directory(p.join(this.tempRoot.path, 'sender-received')),
      );
      receiverStore = FileTransferStore(
        privateRoot: Directory(p.join(this.tempRoot.path, 'receiver-private')),
        receivedBase: Directory(p.join(this.tempRoot.path, 'received')),
      );
      store = receiverStore;
    }
    link = LoopbackLink();
    this.senderIdleTimeoutMs = senderIdleTimeoutMs;
    sender = DeviceFileTransferEngine(
      deviceId: senderDeviceId ?? deviceId,
      role: senderRole,
      store: senderStore,
      incoming: link.senderStream,
      sendFrame: link.sendFromSender,
      onProgress: (Map<String, dynamic> event) => senderEvents.add(event),
      chunkSize: chunkSize,
      idleTimeoutMs: senderIdleTimeoutMs,
      quotaBytes: senderQuotaBytes,
    );
    receiver = DeviceFileTransferEngine(
      deviceId: receiverDeviceId ?? deviceId,
      role: receiverRole,
      store: receiverStore,
      incoming: link.receiverStream,
      sendFrame: link.sendFromReceiver,
      onProgress: (Map<String, dynamic> event) => receiverEvents.add(event),
      chunkSize: chunkSize,
      idleTimeoutMs: receiverIdleTimeoutMs,
      quotaBytes: receiverQuotaBytes,
      maxConcurrent: receiverMaxConcurrent,
      allowReceive: receiverAllowReceive,
    );
    sender.start();
    receiver.start();
    addTearDown(() async {
      await sender.dispose();
      await receiver.dispose();
      await link.close();
    });
  }

  late final Directory tempRoot;
  late final FileTransferStore senderStore;
  late final FileTransferStore receiverStore;
  late final FileTransferStore store;
  late final LoopbackLink link;
  late final DeviceFileTransferEngine sender;
  late final DeviceFileTransferEngine receiver;
  late final int senderIdleTimeoutMs;
  final List<Map<String, dynamic>> senderEvents = <Map<String, dynamic>>[];
  final List<Map<String, dynamic>> receiverEvents = <Map<String, dynamic>>[];

  Directory get receivedRoot => receiverStore.receivedRootFor(receiver.deviceId);
}

class ReceiverHarness {
  ReceiverHarness({
    required this.deviceId,
    required this.role,
    FileTransferStore? store,
    Directory? tempRoot,
    int idleTimeoutMs = DeviceLinkLimits.fileIdleMs,
    int quotaBytes = DeviceLinkLimits.fileQuota,
    int maxConcurrent = DeviceLinkLimits.fileMaxConcurrent,
    bool allowReceive = true,
    int maxManifestPageBytes = DeviceLinkLimits.manifestMaxBytes,
  }) {
    this.tempRoot = tempRoot ?? makeTempDir();
    this.store = store ??
        FileTransferStore(
          privateRoot: Directory(p.join(this.tempRoot.path, 'private')),
          receivedBase: Directory(p.join(this.tempRoot.path, 'received')),
        );
    _inbox = StreamController<Map<String, dynamic>>();
    engine = DeviceFileTransferEngine(
      deviceId: deviceId,
      role: role,
      store: this.store,
      incoming: _inbox.stream,
      sendFrame: (Map<String, dynamic> frame) => sent.add(copyFrame(frame)),
      onProgress: (Map<String, dynamic> event) => events.add(copyFrame(event)),
      idleTimeoutMs: idleTimeoutMs,
      quotaBytes: quotaBytes,
      maxConcurrent: maxConcurrent,
      allowReceive: allowReceive,
      maxManifestPageBytes: maxManifestPageBytes,
    );
    engine.start();
    addTearDown(() async {
      await engine.dispose();
      await _inbox.close();
    });
  }

  late final Directory tempRoot;
  late final FileTransferStore store;
  late final DeviceFileTransferEngine engine;
  late final StreamController<Map<String, dynamic>> _inbox;
  final List<Map<String, dynamic>> sent = <Map<String, dynamic>>[];
  final List<Map<String, dynamic>> events = <Map<String, dynamic>>[];
  late final String deviceId;
  late final FileTransferRole role;

  Directory get receivedRoot => store.receivedRootFor(deviceId);

  void send(Map<String, dynamic> frame) {
    _inbox.add(copyFrame(frame));
  }

  List<Map<String, dynamic>> repliesTo(String msgId, {String? type}) {
    return sent
        .where((frame) =>
            frame['reply_to']?.toString() == msgId &&
            (type == null || frame['type']?.toString() == type))
        .toList();
  }

  Future<Map<String, dynamic>> waitReply(
    String msgId, {
    String? type,
    Duration timeout = const Duration(seconds: 4),
  }) async {
    final deadline = DateTime.now().add(timeout);
    while (DateTime.now().isBefore(deadline)) {
      final matches = repliesTo(msgId, type: type);
      if (matches.isNotEmpty) return matches.first;
      await Future<void>.delayed(const Duration(milliseconds: 4));
    }
    fail('timeout waiting reply for $msgId type=$type; sent=$sent');
  }

  Future<Map<String, dynamic>> waitEvent(
    bool Function(Map<String, dynamic>) predicate, {
    Duration timeout = const Duration(seconds: 4),
    String label = 'receiver progress',
  }) async {
    final deadline = DateTime.now().add(timeout);
    while (DateTime.now().isBefore(deadline)) {
      for (final event in events) {
        if (predicate(event)) return event;
      }
      await Future<void>.delayed(const Duration(milliseconds: 4));
    }
    fail('timeout waiting $label; events=$events');
  }
}

Map<String, dynamic> manifestFrame({
  required String manifestId,
  required String direction,
  int page = 1,
  int pageCount = 1,
  int? totalEntries,
  int? totalBytes,
  required List<Map<String, dynamic>> entries,
  bool? finalPage,
  String? msgId,
  String? deviceId,
}) {
  final totals = FileTransferManifestPlanner.totalsOf(entries);
  return <String, dynamic>{
    'type': DeviceLinkFrames.fileManifest,
    'direction': direction,
    'manifest_id': manifestId,
    'page': page,
    'page_count': pageCount,
    'total_entries': totalEntries ?? totals.$1,
    'total_bytes': totalBytes ?? totals.$2,
    'entries': entries,
    'final': finalPage ?? (page == pageCount),
    'msg_id': msgId ?? 'manifest-$manifestId-$page-${DateTime.now().microsecondsSinceEpoch}',
    if (deviceId != null) 'deviceId': deviceId,
  };
}

Map<String, dynamic> entryMap(String path, int size, {bool isDir = false}) =>
    <String, dynamic>{'path': path, 'size': size, 'is_dir': isDir};

Map<String, dynamic> offerFrame({
  required String manifestId,
  required String path,
  required int size,
  String direction = DeviceLinkDirections.phoneToPc,
  int chunkSize = DeviceLinkLimits.fileChunk,
  String sha256Hex =
      '0000000000000000000000000000000000000000000000000000000000000000',
  String? msgId,
}) {
  return <String, dynamic>{
    'type': DeviceLinkFrames.fileOffer,
    'direction': direction,
    'manifest_id': manifestId,
    'path': path,
    'size': size,
    'sha256': sha256Hex,
    'chunk_size': chunkSize,
    'msg_id': msgId ?? 'offer-${DateTime.now().microsecondsSinceEpoch}',
  };
}

Map<String, dynamic> chunkFrame({
  required String manifestId,
  required String path,
  required int offset,
  required List<int> bytes,
  String direction = DeviceLinkDirections.phoneToPc,
  String? msgId,
}) {
  return <String, dynamic>{
    'type': DeviceLinkFrames.fileChunk,
    'direction': direction,
    'manifest_id': manifestId,
    'path': path,
    'offset': offset,
    'data_b64': base64Encode(bytes),
    'msg_id': msgId ?? 'chunk-${DateTime.now().microsecondsSinceEpoch}',
  };
}

Map<String, dynamic> completeFrame({
  required String manifestId,
  required String path,
  required int size,
  required String sha256Hex,
  String direction = DeviceLinkDirections.phoneToPc,
  String? msgId,
}) {
  return <String, dynamic>{
    'type': DeviceLinkFrames.fileComplete,
    'direction': direction,
    'manifest_id': manifestId,
    'path': path,
    'size': size,
    'sha256': sha256Hex,
    'msg_id': msgId ?? 'complete-${DateTime.now().microsecondsSinceEpoch}',
  };
}

Future<Map<String, dynamic>> waitProgress(
  List<Map<String, dynamic>> events,
  bool Function(Map<String, dynamic>) predicate, {
  Duration timeout = const Duration(seconds: 5),
  String label = 'progress',
}) async {
  final deadline = DateTime.now().add(timeout);
  while (DateTime.now().isBefore(deadline)) {
    for (final event in events) {
      if (predicate(event)) return event;
    }
    await Future<void>.delayed(const Duration(milliseconds: 5));
  }
  fail('timeout waiting $label; events=$events');
}

void main() {
  group('contract vectors and direction-neutral roles', () {
    test('both directions emit the frozen manifest/chunk vectors and role frames', () async {
      for (final vector in kFileFlowVectors.entries) {
        final direction = vector.key;
        final phoneToPc = direction == DeviceLinkDirections.phoneToPc;
        final expected = vector.value;
        final pair = TransferPair(
          senderRole: phoneToPc ? FileTransferRole.phone : FileTransferRole.pc,
          receiverRole: phoneToPc ? FileTransferRole.pc : FileTransferRole.phone,
        );
        final src = Directory(p.join(pair.tempRoot.path, 'src-$direction'))
          ..createSync(recursive: true);
        final file = File(p.join(src.path, phoneToPc ? 'hello.txt' : 'note.txt'))
          ..writeAsBytesSync(utf8.encode('hello'));
        final result = await pair.sender.sendPaths(
          <String>[file.path],
          transferId: phoneToPc ? 'm1' : 'm2',
        );
        expect(result.status, 'done', reason: '$direction events=${pair.senderEvents}');
        expect(result.errorCode, isEmpty);
        expect(result.bytesDone, 5);
        expect(result.totalBytes, 5);
        expect(result.filesDone, 1);
        expect(result.totalFiles, 1);

        final manifests = pair.link.senderSent
            .where((frame) => frame['type'] == DeviceLinkFrames.fileManifest)
            .toList();
        final chunks = pair.link.senderSent
            .where((frame) => frame['type'] == DeviceLinkFrames.fileChunk)
            .toList();
        expect(manifests, hasLength(1));
        expect(chunks, hasLength(1));
        final manifest = manifests.single;
        final chunk = chunks.single;
        final expectedManifest = expected['manifest'] as Map<String, dynamic>;
        final expectedChunk = expected['chunk'] as Map<String, dynamic>;
        for (final key in <String>[
          'type',
          'direction',
          'manifest_id',
          'page',
          'page_count',
          'total_entries',
          'total_bytes',
          'entries',
        ]) {
          expect(manifest[key], expectedManifest[key], reason: '$direction manifest $key');
        }
        expect(manifest['final'], true);
        expect((manifest['msg_id'] as String).isNotEmpty, isTrue);
        for (final key in <String>[
          'type',
          'direction',
          'manifest_id',
          'path',
          'offset',
          'data_b64',
        ]) {
          expect(chunk[key], expectedChunk[key], reason: '$direction chunk $key');
        }
        expect((chunk['msg_id'] as String).isNotEmpty, isTrue);

        final senderTypes =
            pair.link.senderSent.map((f) => f['type'] as String).toSet();
        final receiverTypes =
            pair.link.receiverSent.map((f) => f['type'] as String).toSet();
        for (final type in senderTypes) {
          expect(kFileFrameRoles[type], 'sender', reason: '$direction sender frame $type');
        }
        for (final type in receiverTypes) {
          expect(kFileFrameRoles[type], 'receiver', reason: '$direction receiver frame $type');
        }
        expect(senderTypes, contains(DeviceLinkFrames.fileManifest));
        expect(senderTypes, contains(DeviceLinkFrames.fileOffer));
        expect(senderTypes, contains(DeviceLinkFrames.fileChunk));
        expect(senderTypes, contains(DeviceLinkFrames.fileComplete));
        expect(receiverTypes, containsAll(<String>[
          DeviceLinkFrames.fileManifestAck,
          DeviceLinkFrames.fileAccept,
          DeviceLinkFrames.fileAck,
          DeviceLinkFrames.fileDone,
        ]));

        final expectedSha = shaOfBytes(utf8.encode('hello'));
        final offers = pair.link.senderSent
            .where((frame) => frame['type'] == DeviceLinkFrames.fileOffer)
            .toList();
        final completes = pair.link.senderSent
            .where((frame) => frame['type'] == DeviceLinkFrames.fileComplete)
            .toList();
        expect(offers, hasLength(1));
        expect(offers.single['sha256'], expectedSha);
        expect(completes, hasLength(1));
        expect(completes.single['sha256'], expectedSha);
        final fileDone = pair.link.receiverSent
            .firstWhere((frame) => frame['type'] == DeviceLinkFrames.fileDone);
        expect(
          fileDone['saved_path'],
          phoneToPc ? 'hello.txt' : 'note.txt',
        );
        expect(fileDone.containsKey('saved_as'), isFalse);

        final target = File(p.join(
          pair.receivedRoot.path,
          phoneToPc ? 'hello.txt' : 'note.txt',
        ));
        expect(target.existsSync(), isTrue, reason: '$direction received file');
        expect(target.readAsBytesSync(), utf8.encode('hello'));
        expect(shaOfBytes(target.readAsBytesSync()), shaOfBytes(utf8.encode('hello')));
        expect(
          pair.receiverEvents.any((e) => e['status'] == 'done'),
          isTrue,
          reason: '$direction receiver done event',
        );
      }
    });
  });

  group('manifest paging and limits', () {
    test('501 entries are split into 2 pages and sent strictly after each ack', () async {
      final pair = TransferPair(
        senderRole: FileTransferRole.phone,
        receiverRole: FileTransferRole.pc,
      );
      final bundle = Directory(p.join(pair.tempRoot.path, 'bundle'))
        ..createSync(recursive: true);
      for (var i = 0; i < 500; i++) {
        File(p.join(bundle.path, 'f${i.toString().padLeft(3, '0')}.txt'))
            .writeAsStringSync('x');
      }
      final result = await pair.sender.sendPaths(<String>[bundle.path], transferId: 'm-501');
      expect(result.status, 'done', reason: 'events=${pair.senderEvents}');
      expect(result.totalFiles, 500);

      final manifestFrames = pair.link.senderSent
          .where((f) => f['type'] == DeviceLinkFrames.fileManifest)
          .toList();
      expect(manifestFrames, hasLength(2));
      expect(manifestFrames[0]['page'], 1);
      expect(manifestFrames[0]['page_count'], 2);
      expect(manifestFrames[0]['final'], false);
      expect((manifestFrames[0]['entries'] as List), hasLength(500));
      expect(manifestFrames[1]['page'], 2);
      expect(manifestFrames[1]['page_count'], 2);
      expect(manifestFrames[1]['final'], true);
      expect((manifestFrames[1]['entries'] as List), hasLength(1));
      for (final frame in manifestFrames) {
        expect(FileTransferManifestPlanner.frameBytes(frame), lessThanOrEqualTo(262144));
        expect(frame['total_entries'], 501);
      }

      final p1 = manifestFrames[0]['msg_id'] as String;
      final p2 = manifestFrames[1]['msg_id'] as String;
      final p1Ack = pair.link.receiverSent.firstWhere(
        (f) => f['type'] == DeviceLinkFrames.fileManifestAck && f['reply_to'] == p1,
      );
      final p2Ack = pair.link.receiverSent.firstWhere(
        (f) => f['type'] == DeviceLinkFrames.fileManifestAck && f['reply_to'] == p2,
      );
      expect(p1Ack['page'], 1);
      expect(p2Ack['page'], 2);
      final timelineTypes = pair.link.timeline
          .map((item) => '${item.side}:${item.frame['type']}:${item.frame['page'] ?? ''}')
          .toList();
      final iPage1 = timelineTypes.indexOf('sender:file:manifest:1');
      final iAck1 = timelineTypes.indexOf('receiver:file:manifest:ack:1');
      final iPage2 = timelineTypes.indexOf('sender:file:manifest:2');
      final iAck2 = timelineTypes.indexOf('receiver:file:manifest:ack:2');
      expect(iPage1, lessThan(iAck1));
      expect(iAck1, lessThan(iPage2));
      expect(iPage2, lessThan(iAck2));

      final receivedDir = Directory(p.join(pair.receivedRoot.path, 'bundle'));
      expect(receivedDir.existsSync(), isTrue);
      final receivedFiles = receivedDir
          .listSync(recursive: true)
          .whereType<File>()
          .toList();
      expect(receivedFiles, hasLength(500));
    });

    test('page packing splits by serialized 256 KB budget as well as 500 entries', () {
      final entries = <Map<String, dynamic>>[];
      final longPrefix = 'd' * 840;
      for (var i = 0; i < 450; i++) {
        entries.add(entryMap('$longPrefix/f${i.toString().padLeft(3, '0')}.txt', 1));
      }
      final pages = FileTransferManifestPlanner.buildPages(
        entries: entries,
        direction: DeviceLinkDirections.phoneToPc,
        manifestId: 'm-big',
        maxPageEntries: DeviceLinkLimits.manifestMaxEntries,
        maxPageBytes: DeviceLinkLimits.manifestMaxBytes,
      );
      expect(pages.length, greaterThan(1));
      expect(pages.fold<int>(0, (sum, page) => sum + page.length), 450);
      for (var i = 0; i < pages.length; i++) {
        expect(pages[i].length, lessThanOrEqualTo(500));
        final frame = FileTransferManifestPlanner.pageFrame(
          direction: DeviceLinkDirections.phoneToPc,
          manifestId: 'm-big',
          page: i + 1,
          pageCount: pages.length,
          totalEntries: 450,
          totalBytes: 450,
          entries: pages[i],
          finalPage: i == pages.length - 1,
          msgId: 'manifest-0000000000000000-0000000000000000',
        );
        expect(
          FileTransferManifestPlanner.frameBytes(frame),
          lessThanOrEqualTo(DeviceLinkLimits.manifestMaxBytes),
          reason: 'page ${i + 1}',
        );
      }
    });

    test('total caps reject with MANIFEST_TOO_LARGE on both ends', () async {
      expect(
        () => FileTransferManifestPlanner.validateTotals(
          totalEntries: 5001,
          totalBytes: 1,
          maxTotalEntries: DeviceLinkLimits.manifestMaxTotalEntries,
          maxTotalBytes: DeviceLinkLimits.fileQuota,
        ),
        throwsA(
          isA<TransferException>()
              .having((e) => e.code, 'code', DeviceLinkErrorCodes.manifestTooLarge)
              .having((e) => e.nextStep, 'nextStep', isNotEmpty),
        ),
      );
      expect(
        () => FileTransferManifestPlanner.validateTotals(
          totalEntries: 1,
          totalBytes: DeviceLinkLimits.fileQuota + 1,
          maxTotalEntries: DeviceLinkLimits.manifestMaxTotalEntries,
          maxTotalBytes: DeviceLinkLimits.fileQuota,
        ),
        throwsA(isA<TransferException>()
            .having((e) => e.code, 'code', DeviceLinkErrorCodes.manifestTooLarge)),
      );

      final harness = ReceiverHarness(
        deviceId: 'pc-1',
        role: FileTransferRole.pc,
      );
      final overTotalMsg = 'm-over-total';
      harness.send(manifestFrame(
        manifestId: 'too-many',
        direction: DeviceLinkDirections.phoneToPc,
        totalEntries: 5001,
        totalBytes: 0,
        entries: const <Map<String, dynamic>>[],
        msgId: overTotalMsg,
      ));
      final overTotalReply = await harness.waitReply(overTotalMsg, type: DeviceLinkFrames.error);
      expect(overTotalReply['code'], DeviceLinkErrorCodes.manifestTooLarge);

      final tooManyEntriesMsg = 'm-501-in-one-page';
      final manyEntries = List<Map<String, dynamic>>.generate(
        501,
        (i) => entryMap('f$i.txt', 0),
      );
      harness.send(manifestFrame(
        manifestId: 'too-many-page',
        direction: DeviceLinkDirections.phoneToPc,
        entries: manyEntries,
        msgId: tooManyEntriesMsg,
      ));
      final tooManyReply = await harness.waitReply(tooManyEntriesMsg, type: DeviceLinkFrames.error);
      expect(tooManyReply['code'], DeviceLinkErrorCodes.manifestTooLarge);

      final tooBigPageMsg = 'm-256k-page';
      final longEntries = List<Map<String, dynamic>>.generate(
        300,
        (i) => entryMap('${'d' * 840}/f${i.toString().padLeft(3, '0')}.txt', 1),
      );
      harness.send(manifestFrame(
        manifestId: 'too-big-page',
        direction: DeviceLinkDirections.phoneToPc,
        entries: longEntries,
        totalBytes: 300,
        msgId: tooBigPageMsg,
      ));
      final tooBigReply = await harness.waitReply(tooBigPageMsg, type: DeviceLinkFrames.error);
      expect(tooBigReply['code'], DeviceLinkErrorCodes.manifestTooLarge);
      expect(
        (tooBigReply['details'] as Map)['reason'],
        'page_bytes_exceeded',
      );

      // Sender local pre-check rejects a directory with 5001 entries before any frame.
      final pair = TransferPair(
        senderRole: FileTransferRole.phone,
        receiverRole: FileTransferRole.pc,
      );
      final huge = Directory(p.join(pair.tempRoot.path, 'huge'))..createSync();
      for (var i = 0; i < 5001; i++) {
        File(p.join(huge.path, 'e$i')).writeAsStringSync('');
      }
      final result = await pair.sender.sendPaths(<String>[huge.path], transferId: 'm-5001');
      expect(result.status, 'failed');
      expect(result.errorCode, DeviceLinkErrorCodes.manifestTooLarge);
      expect(result.nextStep, isNotEmpty);
      expect(pair.link.senderSent, isEmpty);
    });

    test('page order, replay idempotency and manifest state validation', () async {
      final harness = ReceiverHarness(deviceId: 'pc-1', role: FileTransferRole.pc);
      const direction = DeviceLinkDirections.phoneToPc;
      const manifestId = 'm-order';
      final page1 = manifestFrame(
        manifestId: manifestId,
        direction: direction,
        page: 1,
        pageCount: 2,
        totalEntries: 2,
        totalBytes: 2,
        entries: <Map<String, dynamic>>[entryMap('a.txt', 1)],
        finalPage: false,
        msgId: 'p1',
      );
      final page2 = manifestFrame(
        manifestId: manifestId,
        direction: direction,
        page: 2,
        pageCount: 2,
        totalEntries: 2,
        totalBytes: 2,
        entries: <Map<String, dynamic>>[entryMap('b.txt', 1)],
        finalPage: true,
        msgId: 'p2',
      );

      // Out-of-order first page.
      harness.send(page2);
      final outOfOrder = await harness.waitReply('p2', type: DeviceLinkFrames.error);
      expect(outOfOrder['code'], DeviceLinkErrorCodes.fileManifestPageInvalid);

      harness.send(page1);
      final ack1 = await harness.waitReply('p1', type: DeviceLinkFrames.fileManifestAck);
      expect(ack1['page'], 1);

      // Replay the exact same msg_id: cached ack, no duplicate entries.
      harness.send(page1);
      final deadline = DateTime.now().add(const Duration(seconds: 2));
      while (harness.repliesTo('p1', type: DeviceLinkFrames.fileManifestAck).length < 2 &&
          DateTime.now().isBefore(deadline)) {
        await Future<void>.delayed(const Duration(milliseconds: 5));
      }
      expect(harness.repliesTo('p1', type: DeviceLinkFrames.fileManifestAck), hasLength(2));

      // Replay with a fresh msg_id: idempotent re-ack addressed to the new id.
      final replay = copyFrame(page1)..['msg_id'] = 'p1-new';
      harness.send(replay);
      final ack1New = await harness.waitReply('p1-new', type: DeviceLinkFrames.fileManifestAck);
      expect(ack1New['page'], 1);

      // Sending page 2 (fresh id) completes the manifest once.
      final page2Fresh = copyFrame(page2)..['msg_id'] = 'p2-fresh';
      harness.send(page2Fresh);
      final ack2 = await harness.waitReply('p2-fresh', type: DeviceLinkFrames.fileManifestAck);
      expect(ack2['page'], 2);

      // Offer for a.txt is accepted once; the manifest did not double a.txt.
      harness.send(offerFrame(
        manifestId: manifestId,
        path: 'a.txt',
        size: 1,
        msgId: 'o-a',
      ));
      final accept = await harness.waitReply('o-a', type: DeviceLinkFrames.fileAccept);
      expect(accept['offset'], 0);
      expect(accept['path'], 'a.txt');
    });
  });

  group('path safety and transfer refusals', () {
    test('invalid relative paths are rejected by the validator and never written', () {
      const badPaths = <String>[
        '',
        '../evil.txt',
        '/abs/evil.txt',
        r'\abs\evil.txt',
        r'C:\evil.txt',
        r'a\b.txt',
        'a//b.txt',
        'a/./b.txt',
        'a/../b.txt',
        'CON',
        'dir/trailing.',
        'dir/with space ',
        'a:stream',
      ];
      for (final bad in badPaths) {
        expect(FileTransferPathSafety.invalidReason(bad), isNotNull, reason: bad);
      }
      for (final good in <String>['file.txt', 'dir/sub/file.txt', '中文/文件 名.txt', 'a.b/c']) {
        expect(FileTransferPathSafety.invalidReason(good), isNull, reason: good);
      }
    });

    test('receiver refuses unsafe manifest/offer paths with TRANSFER_FORBIDDEN', () async {
      final harness = ReceiverHarness(deviceId: 'pc-1', role: FileTransferRole.pc);
      const direction = DeviceLinkDirections.phoneToPc;

      harness.send(manifestFrame(
        manifestId: 'm-bad-path',
        direction: direction,
        entries: <Map<String, dynamic>>[entryMap('../escape.txt', 5)],
        msgId: 'm-path',
      ));
      final manifestError = await harness.waitReply('m-path', type: DeviceLinkFrames.error);
      expect(manifestError['code'], DeviceLinkErrorCodes.transferForbidden);
      expect((manifestError['details'] as Map)['reason'], 'path_unsafe');

      final manifestId = 'm-ok';
      final goodManifest = manifestFrame(
        manifestId: manifestId,
        direction: direction,
        entries: <Map<String, dynamic>>[entryMap('ok.txt', 5)],
        msgId: 'm-ok-msg',
      );
      harness.send(goodManifest);
      await harness.waitReply('m-ok-msg', type: DeviceLinkFrames.fileManifestAck);

      for (final badPath in <String>['../evil.txt', '/tmp/evil.txt', 'a/../b.txt', 'a\\b.txt']) {
        final msgId = 'o-bad-${badPath.hashCode}';
        harness.send(offerFrame(
          manifestId: manifestId,
          path: badPath,
          size: 5,
          msgId: msgId,
        ));
        final reject = await harness.waitReply(msgId, type: DeviceLinkFrames.fileReject);
        expect(reject['code'], DeviceLinkErrorCodes.transferForbidden, reason: badPath);
        expect((reject['details'] as Map)['reason'], 'path_unsafe', reason: badPath);
      }
      expect(File(p.join(harness.tempRoot.path, 'evil.txt')).existsSync(), isFalse);
      expect(File(p.join(harness.tempRoot.path, 'received', 'evil.txt')).existsSync(), isFalse);
      expect(harness.engine.activeIncomingCount, 0);
    });

    test('TRANSFER_FORBIDDEN covers receive disabled and deviceId mismatch', () async {
      final disabled = ReceiverHarness(
        deviceId: 'pc-1',
        role: FileTransferRole.pc,
        allowReceive: false,
      );
      disabled.send(manifestFrame(
        manifestId: 'm-disabled',
        direction: DeviceLinkDirections.phoneToPc,
        entries: <Map<String, dynamic>>[entryMap('a.txt', 1)],
        msgId: 'm-disabled-msg',
      ));
      final disabledError =
          await disabled.waitReply('m-disabled-msg', type: DeviceLinkFrames.error);
      expect(disabledError['code'], DeviceLinkErrorCodes.transferForbidden);
      expect((disabledError['details'] as Map)['reason'], 'receive_disabled');

      final harness = ReceiverHarness(deviceId: 'pc-1', role: FileTransferRole.pc);
      harness.send(manifestFrame(
        manifestId: 'm-other-device',
        direction: DeviceLinkDirections.phoneToPc,
        entries: <Map<String, dynamic>>[entryMap('a.txt', 1)],
        msgId: 'm-other-msg',
        deviceId: 'other-phone',
      ));
      final mismatch = await harness.waitReply('m-other-msg', type: DeviceLinkFrames.error);
      expect(mismatch['code'], DeviceLinkErrorCodes.transferForbidden);
      expect((mismatch['details'] as Map)['reason'], 'device_mismatch');

      harness.send(manifestFrame(
        manifestId: 'm-wrong-direction',
        direction: DeviceLinkDirections.pcToPhone,
        entries: <Map<String, dynamic>>[entryMap('a.txt', 1)],
        msgId: 'm-dir-msg',
      ));
      final directionError =
          await harness.waitReply('m-dir-msg', type: DeviceLinkFrames.error);
      expect(directionError['code'], DeviceLinkErrorCodes.validationError);
    });
  });

  group('offset / ack / reply_to and resume', () {
    test('every receiver reply has reply_to and ack offset is the confirmed end offset', () async {
      final pair = TransferPair(
        senderRole: FileTransferRole.phone,
        receiverRole: FileTransferRole.pc,
        chunkSize: 65536,
      );
      final src = File(p.join(pair.tempRoot.path, 'big.dat'))
        ..writeAsBytesSync(List<int>.generate(200 * 1024, (i) => i & 0xff));
      final result = await pair.sender.sendPaths(<String>[src.path], transferId: 'm-ack');
      expect(result.status, 'done', reason: 'events=${pair.senderEvents}');

      final sentById = <String, Map<String, dynamic>>{};
      for (final frame in pair.link.senderSent) {
        sentById[frame['msg_id'] as String] = frame;
      }
      const expectedRequestType = <String, String>{
        DeviceLinkFrames.fileManifestAck: DeviceLinkFrames.fileManifest,
        DeviceLinkFrames.fileAccept: DeviceLinkFrames.fileOffer,
        DeviceLinkFrames.fileAck: DeviceLinkFrames.fileChunk,
        DeviceLinkFrames.fileDone: DeviceLinkFrames.fileComplete,
      };
      for (final reply in pair.link.receiverSent) {
        final type = reply['type'] as String;
        final replyTo = reply['reply_to']?.toString() ?? '';
        expect(replyTo, isNotEmpty, reason: 'reply $type must carry reply_to');
        final request = sentById[replyTo];
        expect(request, isNotNull, reason: 'reply $type reply_to=$replyTo');
        expect(request!['type'], expectedRequestType[type], reason: 'reply $type');
        if (type == DeviceLinkFrames.fileAck) {
          final bytes = base64Decode(request['data_b64'] as String);
          final chunkEnd = (request['offset'] as int) + bytes.length;
          expect(reply['offset'], chunkEnd);
          expect(reply['received'], chunkEnd);
          expect(reply['size'], 200 * 1024);
        }
        if (type == DeviceLinkFrames.fileManifestAck) {
          expect(reply['page'], request['page']);
        }
      }
      final chunks = pair.link.senderSent
          .where((f) => f['type'] == DeviceLinkFrames.fileChunk)
          .toList();
      expect(chunks, hasLength(4));
      for (var i = 0; i < chunks.length; i++) {
        expect(chunks[i]['offset'], i * 65536);
        final expectedLength = (200 * 1024 - i * 65536).clamp(0, 65536);
        expect(base64Decode(chunks[i]['data_b64'] as String), hasLength(expectedLength));
      }
      final received = File(p.join(pair.receivedRoot.path, 'big.dat'));
      expect(shaOfBytes(received.readAsBytesSync()), shaOfBytes(src.readAsBytesSync()));
    });

    test('accept.offset resumes from an existing .khy-part and never re-sends early chunks', () async {
      final pair = TransferPair(
        senderRole: FileTransferRole.phone,
        receiverRole: FileTransferRole.pc,
        chunkSize: 50,
      );
      final sourceBytes = List<int>.generate(300, (i) => (i * 7 + 3) & 0xff);
      final src = File(p.join(pair.tempRoot.path, 'resume.bin'))
        ..writeAsBytesSync(sourceBytes);
      // Seed a crashed receiver's half-written part with the first 100 bytes.
      final receivedRoot = pair.receivedRoot..createSync(recursive: true);
      final seededPart = File(p.join(receivedRoot.path, 'resume.bin.khy-part'))
        ..writeAsBytesSync(sourceBytes.sublist(0, 100));

      final result = await pair.sender.sendPaths(<String>[src.path], transferId: 'm-resume-seed');
      expect(result.status, 'done', reason: 'events=${pair.senderEvents}');
      final accept = pair.link.receiverSent
          .firstWhere((f) => f['type'] == DeviceLinkFrames.fileAccept);
      expect(accept['offset'], 100);
      final chunks = pair.link.senderSent
          .where((f) => f['type'] == DeviceLinkFrames.fileChunk)
          .toList();
      expect((chunks.first['offset'] as int), 100);
      for (final chunk in chunks) {
        expect((chunk['offset'] as int), greaterThanOrEqualTo(100));
      }
      final finalFile = File(p.join(receivedRoot.path, 'resume.bin'));
      expect(finalFile.existsSync(), isTrue);
      expect(shaOfBytes(finalFile.readAsBytesSync()), shaOfBytes(sourceBytes));
      expect(seededPart.existsSync(), isFalse);
    });

    test('link drop pauses, reconnect re-offers and resumes without resending completed chunks', () async {
      late TransferPair pair;
      var paused = false;
      pair = TransferPair(
        senderRole: FileTransferRole.phone,
        receiverRole: FileTransferRole.pc,
        chunkSize: 64 * 1024,
      );
      final bytes = List<int>.generate(512 * 1024, (i) => (i * 13 + 9) & 0xff);
      final src = File(p.join(pair.tempRoot.path, 'reconnect.bin'))
        ..writeAsBytesSync(bytes);

      // The pair's sender was constructed with a fixed callback; drop the link
      // after the second ack is observed by transforming receiver frames.
      var ackCount = 0;
      final link = pair.link;
      pair.link.fromReceiverTransform = (frame) {
        if (frame['type'] == DeviceLinkFrames.fileAck) {
          ackCount += 1;
          if (ackCount == 2 && !paused) {
            paused = true;
            link.dropAll = true;
            pair.sender.handleLinkClosed();
          }
        }
        return frame;
      };

      final sendFuture = pair.sender.sendPaths(<String>[src.path], transferId: 'm-reconnect');
      final pausedEvent = await waitProgress(
        pair.senderEvents,
        (e) => e['status'] == 'paused',
        label: 'paused event',
      );
      expect(pausedEvent['transferId'], 'm-reconnect');
      expect(pausedEvent['phase'], 'paused');

      final senderChunksBefore = pair.link.senderSent
          .where((f) => f['type'] == DeviceLinkFrames.fileChunk)
          .length;
      expect(senderChunksBefore, greaterThanOrEqualTo(2));
      final receivedRoot = pair.receivedRoot;
      final partFile = File(p.join(receivedRoot.path, 'reconnect.bin.khy-part'));
      expect(partFile.existsSync(), isTrue);
      final partLengthBeforeResume = partFile.lengthSync();
      expect(partLengthBeforeResume, greaterThanOrEqualTo(2 * 64 * 1024));

      // Reconnect: receiver keeps .part + checkpoint, sender re-offers.
      link.dropAll = false;
      final chunkCountBefore = pair.link.senderSent
          .where((f) => f['type'] == DeviceLinkFrames.fileChunk)
          .length;
      final resumeFuture = pair.sender.resumePending();
      final result = await sendFuture.timeout(const Duration(seconds: 8));
      await resumeFuture;
      expect(result.status, 'done', reason: 'events=${pair.senderEvents}');
      expect(result.errorCode, isEmpty);

      final acceptsAfter = pair.link.receiverSent
          .where((f) => f['type'] == DeviceLinkFrames.fileAccept)
          .toList();
      expect(acceptsAfter.length, greaterThanOrEqualTo(2));
      final resumeAccept = acceptsAfter.last;
      expect(resumeAccept['offset'], partLengthBeforeResume);
      final chunksAfter = pair.link.senderSent
          .where((f) => f['type'] == DeviceLinkFrames.fileChunk)
          .skip(chunkCountBefore)
          .toList();
      expect(chunksAfter, isNotEmpty);
      for (final chunk in chunksAfter) {
        expect((chunk['offset'] as int), greaterThanOrEqualTo(partLengthBeforeResume));
      }
      final finalFile = File(p.join(receivedRoot.path, 'reconnect.bin'));
      expect(finalFile.existsSync(), isTrue);
      expect(shaOfBytes(finalFile.readAsBytesSync()), shaOfBytes(bytes));
      expect(partFile.existsSync(), isFalse);
      final manifestPagesAfterReconnect = pair.link.senderSent
          .where((f) => f['type'] == DeviceLinkFrames.fileManifest)
          .length;
      expect(manifestPagesAfterReconnect, greaterThanOrEqualTo(2));
    });
  });

  group('idempotency and recovery', () {
    test('duplicate manifest/offer/chunk/complete msg_id re-acks without side effects', () async {
      final harness = ReceiverHarness(deviceId: 'pc-1', role: FileTransferRole.pc);
      const direction = DeviceLinkDirections.phoneToPc;
      const manifestId = 'm-idem';
      final payload = utf8.encode('hello');
      harness.send(manifestFrame(
        manifestId: manifestId,
        direction: direction,
        entries: <Map<String, dynamic>>[entryMap('idem.txt', payload.length)],
        msgId: 'm-idem-page',
      ));
      await harness.waitReply('m-idem-page', type: DeviceLinkFrames.fileManifestAck);

      final offer = offerFrame(
        manifestId: manifestId,
        path: 'idem.txt',
        size: payload.length,
        sha256Hex: shaOfBytes(payload),
        msgId: 'o-idem',
      );
      harness.send(offer);
      await harness.waitReply('o-idem', type: DeviceLinkFrames.fileAccept);
      harness.send(offer);
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(harness.repliesTo('o-idem', type: DeviceLinkFrames.fileAccept), hasLength(2));
      expect(harness.engine.activeIncomingCount, 1);

      final chunk = chunkFrame(
        manifestId: manifestId,
        path: 'idem.txt',
        offset: 0,
        bytes: payload,
        msgId: 'c-idem',
      );
      harness.send(chunk);
      await harness.waitReply('c-idem', type: DeviceLinkFrames.fileAck);
      harness.send(chunk);
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(harness.repliesTo('c-idem', type: DeviceLinkFrames.fileAck), hasLength(2));

      final complete = completeFrame(
        manifestId: manifestId,
        path: 'idem.txt',
        size: payload.length,
        sha256Hex: shaOfBytes(payload),
        msgId: 'done-idem',
      );
      harness.send(complete);
      await harness.waitReply('done-idem', type: DeviceLinkFrames.fileDone);
      harness.send(complete);
      await Future<void>.delayed(const Duration(milliseconds: 30));
      final doneReplies = harness.repliesTo('done-idem', type: DeviceLinkFrames.fileDone);
      expect(doneReplies, hasLength(2));
      final finalFile = File(p.join(harness.receivedRoot.path, 'idem.txt'));
      expect(finalFile.readAsBytesSync(), payload);
      expect(
        harness.receivedRoot.listSync().where((e) => e.path.endsWith('.khy-part')),
        isEmpty,
      );
      // No duplicate final file (no "idem (1).txt").
      expect(File(p.join(harness.receivedRoot.path, 'idem (1).txt')).existsSync(), isFalse);
    });

    test('OFFSET_MISMATCH is reported and the sender recovers by re-offering', () async {
      final pair = TransferPair(
        senderRole: FileTransferRole.phone,
        receiverRole: FileTransferRole.pc,
        chunkSize: 4,
      );
      final bytes = List<int>.generate(24, (i) => i + 1);
      final src = File(p.join(pair.tempRoot.path, 'offset.bin'))
        ..writeAsBytesSync(bytes);
      var corrupted = false;
      pair.link.fromSenderTransform = (frame) {
        if (frame['type'] == DeviceLinkFrames.fileChunk &&
            frame['offset'] == 0 &&
            !corrupted) {
          corrupted = true;
          frame['offset'] = 1;
          return frame;
        }
        return frame;
      };
      final result = await pair.sender.sendPaths(<String>[src.path], transferId: 'm-offset');
      expect(result.status, 'done', reason: 'events=${pair.senderEvents}');
      final errors = pair.link.receiverSent
          .where((f) =>
              f['type'] == DeviceLinkFrames.error &&
              f['code'] == DeviceLinkErrorCodes.offsetMismatch)
          .toList();
      expect(errors, isNotEmpty);
      expect((errors.first['details'] as Map)['expected_offset'], 0);
      final accepts = pair.link.receiverSent
          .where((f) => f['type'] == DeviceLinkFrames.fileAccept)
          .toList();
      expect(accepts.length, 2);
      expect(accepts.last['offset'], 0);
      final finalFile = File(p.join(pair.receivedRoot.path, 'offset.bin'));
      expect(shaOfBytes(finalFile.readAsBytesSync()), shaOfBytes(bytes));
    });

    test('HASH_MISMATCH fails the transfer, removes the bad part and keeps no final file', () async {
      final pair = TransferPair(
        senderRole: FileTransferRole.phone,
        receiverRole: FileTransferRole.pc,
        chunkSize: 16,
      );
      final bytes = List<int>.generate(40, (i) => (i * 5 + 1) & 0xff);
      final src = File(p.join(pair.tempRoot.path, 'hash.bin'))
        ..writeAsBytesSync(bytes);
      var corrupted = false;
      pair.link.fromSenderTransform = (frame) {
        if (frame['type'] == DeviceLinkFrames.fileChunk &&
            frame['offset'] == 0 &&
            !corrupted) {
          corrupted = true;
          final data = base64Decode(frame['data_b64'] as String);
          data[0] = data[0] ^ 0xff;
          frame['data_b64'] = base64Encode(data);
          return frame;
        }
        return frame;
      };
      final result = await pair.sender.sendPaths(<String>[src.path], transferId: 'm-hash');
      expect(result.status, 'failed', reason: 'events=${pair.senderEvents}');
      expect(result.errorCode, DeviceLinkErrorCodes.hashMismatch);
      expect(result.nextStep, isNotEmpty);
      final errors = pair.link.receiverSent
          .where((f) =>
              f['type'] == DeviceLinkFrames.error &&
              f['code'] == DeviceLinkErrorCodes.hashMismatch)
          .toList();
      expect(errors, hasLength(1));
      expect(File(p.join(pair.receivedRoot.path, 'hash.bin')).existsSync(), isFalse);
      expect(
        pair.receivedRoot.listSync().where((e) => e.path.endsWith('.khy-part')),
        isEmpty,
      );
    });

    test('offer requires a 64-hex sha256 and HASH_MISMATCH covers declared/offered mismatch', () async {
      final harness = ReceiverHarness(deviceId: 'pc-1', role: FileTransferRole.pc);
      const direction = DeviceLinkDirections.phoneToPc;
      const manifestId = 'm-sha-offer';
      final payload = utf8.encode('hello');
      harness.send(manifestFrame(
        manifestId: manifestId,
        direction: direction,
        entries: <Map<String, dynamic>>[entryMap('sha.txt', payload.length)],
        msgId: 'm-sha-page',
      ));
      await harness.waitReply('m-sha-page', type: DeviceLinkFrames.fileManifestAck);

      final missingShaOffer = offerFrame(
        manifestId: manifestId,
        path: 'sha.txt',
        size: payload.length,
        msgId: 'o-no-sha',
      )..remove('sha256');
      harness.send(missingShaOffer);
      final missingReject =
          await harness.waitReply('o-no-sha', type: DeviceLinkFrames.fileReject);
      expect(missingReject['code'], DeviceLinkErrorCodes.validationError);
      expect(missingReject['message'], contains('sha256'));

      final offerSha = shaOfBytes(payload);
      harness.send(offerFrame(
        manifestId: manifestId,
        path: 'sha.txt',
        size: payload.length,
        sha256Hex: offerSha,
        msgId: 'o-with-sha',
      ));
      await harness.waitReply('o-with-sha', type: DeviceLinkFrames.fileAccept);
      harness.send(chunkFrame(
        manifestId: manifestId,
        path: 'sha.txt',
        offset: 0,
        bytes: payload,
        msgId: 'ch-sha',
      ));
      final ack = await harness.waitReply('ch-sha', type: DeviceLinkFrames.fileAck);
      expect(ack['offset'], payload.length);
      expect(ack['received'], payload.length);
      expect(ack['reply_to'], 'ch-sha');

      harness.send(completeFrame(
        manifestId: manifestId,
        path: 'sha.txt',
        size: payload.length,
        sha256Hex: shaOfBytes(utf8.encode('other')),
        msgId: 'done-wrong-sha',
      ));
      final hashError =
          await harness.waitReply('done-wrong-sha', type: DeviceLinkFrames.error);
      expect(hashError['code'], DeviceLinkErrorCodes.hashMismatch);
      expect(File(p.join(harness.receivedRoot.path, 'sha.txt')).existsSync(), isFalse);
      expect(
        harness.receivedRoot.listSync().where((e) => e.path.endsWith('.khy-part')),
        isEmpty,
      );
    });
  });

  group('same-name, quota, concurrency', () {
    test('same-name collision renames atomically and reports saved_path', () async {
      final pair = TransferPair(
        senderRole: FileTransferRole.phone,
        receiverRole: FileTransferRole.pc,
      );
      final src = File(p.join(pair.tempRoot.path, 'hello.txt'))
        ..writeAsStringSync('hello');
      pair.receivedRoot.createSync(recursive: true);
      final existing = File(p.join(pair.receivedRoot.path, 'hello.txt'))
        ..writeAsStringSync('old');
      final result = await pair.sender.sendPaths(<String>[src.path], transferId: 'm-same');
      expect(result.status, 'done', reason: 'events=${pair.senderEvents}');
      expect(result.savedAs, 'hello (1).txt');
      expect(existing.readAsStringSync(), 'old');
      final renamed = File(p.join(pair.receivedRoot.path, 'hello (1).txt'));
      expect(renamed.existsSync(), isTrue);
      expect(renamed.readAsStringSync(), 'hello');
      final done = pair.link.receiverSent
          .firstWhere((f) => f['type'] == DeviceLinkFrames.fileDone);
      expect(done['saved_path'], 'hello (1).txt');
      expect(done.containsKey('saved_as'), isFalse);
    });

    test('quota refusal rejects with TRANSFER_FORBIDDEN and manifest total overflow is MANIFEST_TOO_LARGE', () async {
      final pair = TransferPair(
        senderRole: FileTransferRole.phone,
        receiverRole: FileTransferRole.pc,
        receiverQuotaBytes: 10,
      );
      pair.receivedRoot.createSync(recursive: true);
      File(p.join(pair.receivedRoot.path, 'existing.bin')).writeAsBytesSync(<int>[1, 2, 3, 4, 5, 6]);
      final src = File(p.join(pair.tempRoot.path, 'incoming.bin'))
        ..writeAsBytesSync(<int>[1, 2, 3, 4, 5]);
      final result = await pair.sender.sendPaths(<String>[src.path], transferId: 'm-quota');
      expect(result.status, 'failed');
      expect(result.errorCode, DeviceLinkErrorCodes.transferForbidden);
      expect(result.message, contains('配额'));
      expect(result.nextStep, isNotEmpty);
      final reject = pair.link.receiverSent
          .firstWhere((f) => f['type'] == DeviceLinkFrames.fileReject);
      expect(reject['code'], DeviceLinkErrorCodes.transferForbidden);
      expect((reject['details'] as Map)['reason'], 'quota_exceeded');
      expect(File(p.join(pair.receivedRoot.path, 'incoming.bin')).existsSync(), isFalse);

      // Manifest total_bytes above quota is rejected before any offer.
      final harness = ReceiverHarness(
        deviceId: 'pc-1',
        role: FileTransferRole.pc,
        quotaBytes: 10,
      );
      harness.send(manifestFrame(
        manifestId: 'm-over-quota',
        direction: DeviceLinkDirections.phoneToPc,
        entries: <Map<String, dynamic>>[entryMap('big.bin', 11)],
        totalBytes: 11,
        msgId: 'm-over-quota-msg',
      ));
      final overQuota = await harness.waitReply('m-over-quota-msg', type: DeviceLinkFrames.error);
      expect(overQuota['code'], DeviceLinkErrorCodes.manifestTooLarge);
    });

    test('receiver enforces max 2 concurrent active files and cancel cleans parts', () async {
      final harness = ReceiverHarness(deviceId: 'pc-1', role: FileTransferRole.pc);
      const direction = DeviceLinkDirections.phoneToPc;
      const manifestId = 'm-conc';
      harness.send(manifestFrame(
        manifestId: manifestId,
        direction: direction,
        entries: <Map<String, dynamic>>[
          entryMap('a.txt', 1),
          entryMap('b.txt', 1),
          entryMap('c.txt', 1),
        ],
        msgId: 'm-conc-page',
      ));
      await harness.waitReply('m-conc-page', type: DeviceLinkFrames.fileManifestAck);

      harness.send(offerFrame(manifestId: manifestId, path: 'a.txt', size: 1, msgId: 'o-a'));
      final acceptA = await harness.waitReply('o-a', type: DeviceLinkFrames.fileAccept);
      expect(acceptA['offset'], 0);
      harness.send(offerFrame(manifestId: manifestId, path: 'b.txt', size: 1, msgId: 'o-b'));
      await harness.waitReply('o-b', type: DeviceLinkFrames.fileAccept);
      expect(harness.engine.activeIncomingCount, 2);

      harness.send(offerFrame(manifestId: manifestId, path: 'c.txt', size: 1, msgId: 'o-c'));
      final rejectC = await harness.waitReply('o-c', type: DeviceLinkFrames.fileReject);
      expect(rejectC['code'], DeviceLinkErrorCodes.transferForbidden);
      expect((rejectC['details'] as Map)['reason'], 'too_many_concurrent');
      expect(harness.engine.activeIncomingCount, 2);

      // file:chunk for an accepted file and then cancel cleans .part + checkpoint.
      harness.send(chunkFrame(
        manifestId: manifestId,
        path: 'a.txt',
        offset: 0,
        bytes: <int>[42],
        msgId: 'ch-a',
      ));
      await harness.waitReply('ch-a', type: DeviceLinkFrames.fileAck);
      final partA = File(p.join(harness.receivedRoot.path, 'a.txt.khy-part'));
      expect(partA.existsSync(), isTrue);
      harness.send(<String, dynamic>{
        'type': DeviceLinkFrames.fileCancel,
        'direction': direction,
        'manifest_id': manifestId,
        'reason': 'user_canceled',
        'msg_id': 'cancel-1',
      });
      await Future<void>.delayed(const Duration(milliseconds: 60));
      expect(harness.engine.activeIncomingCount, 0);
      expect(partA.existsSync(), isFalse);
      expect(
        Directory(p.join(harness.store.checkpointRootFor('pc-1').path, manifestId)).existsSync(),
        isFalse,
      );
      expect(
        harness.events.any((e) => e['status'] == 'canceled'),
        isTrue,
      );
    });
  });

  group('idle timeout', () {
    test('sender idle timeout is activity-aware and reports IDLE_TIMEOUT after stall', () async {
      final stalled = TransferPair(
        senderRole: FileTransferRole.phone,
        receiverRole: FileTransferRole.pc,
        senderIdleTimeoutMs: 120,
      );
      final src = File(p.join(stalled.tempRoot.path, 'stall.bin'))
        ..writeAsBytesSync(<int>[1, 2, 3, 4]);
      stalled.link.dropSenderToReceiver = true;
      final watch = Stopwatch()..start();
      final result = await stalled.sender
          .sendPaths(<String>[src.path], transferId: 'm-stall')
          .timeout(const Duration(seconds: 4));
      watch.stop();
      expect(result.status, 'failed');
      expect(result.errorCode, DeviceLinkErrorCodes.idleTimeout);
      expect(result.message, contains('空闲超时'));
      expect(result.nextStep, isNotEmpty);
      expect(watch.elapsedMilliseconds, greaterThanOrEqualTo(100));
    });

    test('progress resets the idle timer even when the whole transfer outlives it', () async {
      final pair = TransferPair(
        senderRole: FileTransferRole.phone,
        receiverRole: FileTransferRole.pc,
        chunkSize: 8,
        senderIdleTimeoutMs: 150,
      );
      pair.link.receiverDelay = const Duration(milliseconds: 40);
      final src = File(p.join(pair.tempRoot.path, 'slow.bin'))
        ..writeAsBytesSync(<int>[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24]);
      final watch = Stopwatch()..start();
      final result = await pair.sender
          .sendPaths(<String>[src.path], transferId: 'm-slow')
          .timeout(const Duration(seconds: 6));
      watch.stop();
      expect(result.status, 'done', reason: 'events=${pair.senderEvents}');
      expect(watch.elapsedMilliseconds, greaterThan(150));
    });

    test('receiver idle timeout clears .part/checkpoint and reports IDLE_TIMEOUT', () async {
      final harness = ReceiverHarness(
        deviceId: 'pc-1',
        role: FileTransferRole.pc,
        idleTimeoutMs: 120,
      );
      const direction = DeviceLinkDirections.phoneToPc;
      const manifestId = 'm-recv-idle';
      harness.send(manifestFrame(
        manifestId: manifestId,
        direction: direction,
        entries: <Map<String, dynamic>>[entryMap('idle.bin', 8)],
        msgId: 'm-recv-idle-page',
      ));
      await harness.waitReply('m-recv-idle-page', type: DeviceLinkFrames.fileManifestAck);
      harness.send(offerFrame(
        manifestId: manifestId,
        path: 'idle.bin',
        size: 8,
        msgId: 'o-recv-idle',
      ));
      await harness.waitReply('o-recv-idle', type: DeviceLinkFrames.fileAccept);
      harness.send(chunkFrame(
        manifestId: manifestId,
        path: 'idle.bin',
        offset: 0,
        bytes: <int>[1, 2, 3, 4],
        msgId: 'ch-recv-idle',
      ));
      await harness.waitReply('ch-recv-idle', type: DeviceLinkFrames.fileAck);
      final part = File(p.join(harness.receivedRoot.path, 'idle.bin.khy-part'));
      expect(part.existsSync(), isTrue);
      final failed = await harness.waitEvent(
        (e) => e['status'] == 'failed' && e['errorCode'] == DeviceLinkErrorCodes.idleTimeout,
        label: 'receiver idle timeout event',
      );
      expect(failed['nextStep'], isNotEmpty);
      expect(harness.engine.activeIncomingCount, 0);
      expect(part.existsSync(), isFalse);
      expect(
        harness.store.checkpointFileFor('pc-1', manifestId, 'idle.bin').existsSync(),
        isFalse,
      );
      // The UI status text carries action + target + progress (rule 2).
      expect(failed['label'], contains('接收失败'));
      expect(failed['label'], contains('idle.bin'));
    });
  });

  group('device partition and real directory transfer', () {
    test('two device namespaces cannot read each other checkpoints or parts', () async {
      final tempRoot = makeTempDir();
      final store = FileTransferStore(
        privateRoot: Directory(p.join(tempRoot.path, 'private')),
        receivedBase: Directory(p.join(tempRoot.path, 'received')),
      );
      final deviceA = ReceiverHarness(
        deviceId: 'device-a',
        role: FileTransferRole.pc,
        store: store,
        tempRoot: tempRoot,
      );
      final deviceB = ReceiverHarness(
        deviceId: 'device-b',
        role: FileTransferRole.pc,
        store: store,
        tempRoot: tempRoot,
      );
      const direction = DeviceLinkDirections.phoneToPc;
      final bytes = <int>[1, 2, 3, 4, 5, 6, 7, 8];

      Future<Map<String, dynamic>> acceptOffset(
        ReceiverHarness harness,
        String manifestId,
        String offerMsg,
      ) async {
        final pageMsg = '$manifestId-page';
        harness.send(manifestFrame(
          manifestId: manifestId,
          direction: direction,
          entries: <Map<String, dynamic>>[entryMap('shared.bin', bytes.length)],
          msgId: pageMsg,
        ));
        await harness.waitReply(pageMsg, type: DeviceLinkFrames.fileManifestAck);
        harness.send(offerFrame(
          manifestId: manifestId,
          path: 'shared.bin',
          size: bytes.length,
          msgId: offerMsg,
        ));
        return harness.waitReply(offerMsg, type: DeviceLinkFrames.fileAccept);
      }

      final acceptA = await acceptOffset(deviceA, 'm-dev-a', 'o-dev-a');
      expect(acceptA['offset'], 0);
      deviceA.send(chunkFrame(
        manifestId: 'm-dev-a',
        path: 'shared.bin',
        offset: 0,
        bytes: bytes.sublist(0, 4),
        msgId: 'ch-dev-a',
      ));
      await deviceA.waitReply('ch-dev-a', type: DeviceLinkFrames.fileAck);

      // Device B starts from 0 even though device A already has a part.
      final acceptB = await acceptOffset(deviceB, 'm-dev-b', 'o-dev-b');
      expect(acceptB['offset'], 0);
      deviceB.send(chunkFrame(
        manifestId: 'm-dev-b',
        path: 'shared.bin',
        offset: 0,
        bytes: bytes.sublist(0, 4),
        msgId: 'ch-dev-b',
      ));
      await deviceB.waitReply('ch-dev-b', type: DeviceLinkFrames.fileAck);
      // Device A re-offers and resumes from its own part length.
      deviceA.send(offerFrame(
        manifestId: 'm-dev-a',
        path: 'shared.bin',
        size: bytes.length,
        msgId: 'o-dev-a-2',
      ));
      final acceptA2 = await deviceA.waitReply('o-dev-a-2', type: DeviceLinkFrames.fileAccept);
      expect(acceptA2['offset'], 4);

      expect(store.receivedRootFor('device-a').path,
          isNot(store.receivedRootFor('device-b').path));
      expect(
        File(p.join(store.receivedRootFor('device-a').path, 'shared.bin.khy-part')).existsSync(),
        isTrue,
      );
      expect(
        File(p.join(store.receivedRootFor('device-b').path, 'shared.bin.khy-part')).existsSync(),
        isTrue,
      );
      expect(
        store.checkpointFileFor('device-a', 'm-dev-a', 'shared.bin').existsSync(),
        isTrue,
      );
      expect(
        store.checkpointFileFor('device-b', 'm-dev-b', 'shared.bin').existsSync(),
        isTrue,
      );
      expect(
        store.checkpointFileFor('device-b', 'm-dev-a', 'shared.bin').existsSync(),
        isFalse,
      );
      // Cross-device frame refused by identity check.
      deviceB.send(manifestFrame(
        manifestId: 'm-cross',
        direction: direction,
        entries: <Map<String, dynamic>>[entryMap('x.bin', 1)],
        msgId: 'm-cross-msg',
        deviceId: 'device-a',
      ));
      final cross = await deviceB.waitReply('m-cross-msg', type: DeviceLinkFrames.error);
      expect(cross['code'], DeviceLinkErrorCodes.transferForbidden);
      expect((cross['details'] as Map)['reason'], 'device_mismatch');
    });

    test('real directory tree phone -> pc keeps nested files, empty dir and sha256', () async {
      final pair = TransferPair(
        senderRole: FileTransferRole.phone,
        receiverRole: FileTransferRole.pc,
        chunkSize: 1024,
      );
      final docs = Directory(p.join(pair.tempRoot.path, 'docs'))..createSync(recursive: true);
      Directory(p.join(docs.path, 'empty')).createSync();
      Directory(p.join(docs.path, 'sub')).createSync();
      final aBytes = utf8.encode('alpha file content\n');
      final bBytes = List<int>.generate(3000, (i) => (i * 31 + 7) & 0xff);
      File(p.join(docs.path, 'a.txt')).writeAsBytesSync(aBytes);
      File(p.join(docs.path, 'sub', 'b.bin')).writeAsBytesSync(bBytes);
      final result = await pair.sender.sendPaths(<String>[docs.path], transferId: 'm-dir');
      expect(result.status, 'done', reason: 'events=${pair.senderEvents}');
      expect(result.totalFiles, 2);
      final root = Directory(p.join(pair.receivedRoot.path, 'docs'));
      expect(File(p.join(root.path, 'a.txt')).readAsBytesSync(), aBytes);
      expect(File(p.join(root.path, 'sub', 'b.bin')).readAsBytesSync(), bBytes);
      expect(Directory(p.join(root.path, 'empty')).existsSync(), isTrue);
    });

    test('real directory tree pc -> phone through directory paging', () async {
      final pair = TransferPair(
        senderRole: FileTransferRole.pc,
        receiverRole: FileTransferRole.phone,
        chunkSize: 2048,
      );
      final docs = Directory(p.join(pair.tempRoot.path, 'inbox'))..createSync(recursive: true);
      final bytes = List<int>.generate(5000, (i) => (i * 17 + 3) & 0xff);
      File(p.join(docs.path, 'photo.bin')).writeAsBytesSync(bytes);
      final result = await pair.sender.sendPaths(<String>[docs.path], transferId: 'm-p2c');
      expect(result.status, 'done', reason: 'events=${pair.senderEvents}');
      final target = File(p.join(pair.receivedRoot.path, 'inbox', 'photo.bin'));
      expect(target.existsSync(), isTrue);
      expect(shaOfBytes(target.readAsBytesSync()), shaOfBytes(bytes));
      final manifest = pair.link.senderSent
          .firstWhere((f) => f['type'] == DeviceLinkFrames.fileManifest);
      expect(manifest['direction'], DeviceLinkDirections.pcToPhone);
      final manifestEntries = manifest['entries'] as List;
      expect(
        manifestEntries.any((item) =>
            item is Map &&
            item['path'] == 'inbox' &&
            item['size'] == 0 &&
            item['is_dir'] == true),
        isTrue,
      );
    });

    test('partial directory success reports partial with failed entry details', () async {
      final pair = TransferPair(
        senderRole: FileTransferRole.phone,
        receiverRole: FileTransferRole.pc,
      );
      final dir = Directory(p.join(pair.tempRoot.path, 'partial'))..createSync();
      File(p.join(dir.path, 'bad.txt')).writeAsStringSync('bad');
      File(p.join(dir.path, 'good.txt')).writeAsStringSync('good');
      var corrupted = false;
      pair.link.fromSenderTransform = (frame) {
        if (!corrupted &&
            frame['type'] == DeviceLinkFrames.fileOffer &&
            frame['path'] == 'partial/bad.txt') {
          corrupted = true;
          frame['path'] = 'partial/missing.txt';
          return frame;
        }
        return frame;
      };
      final result = await pair.sender.sendPaths(<String>[dir.path], transferId: 'm-partial');
      expect(result.status, 'partial', reason: 'events=${pair.senderEvents}');
      expect(result.filesDone, 1);
      expect(result.totalFiles, 2);
      expect(result.errorCode, isNotEmpty);
      expect(File(p.join(pair.receivedRoot.path, 'partial', 'good.txt')).readAsStringSync(), 'good');
      expect(File(p.join(pair.receivedRoot.path, 'partial', 'bad.txt')).existsSync(), isFalse);
    });

    test('sender cancel sends file:cancel and receiver deletes half-written part', () async {
      final pair = TransferPair(
        senderRole: FileTransferRole.phone,
        receiverRole: FileTransferRole.pc,
        chunkSize: 16,
      );
      pair.link.receiverDelay = const Duration(milliseconds: 15);
      final src = File(p.join(pair.tempRoot.path, 'cancel.bin'))
        ..writeAsBytesSync(List<int>.generate(64, (i) => i));
      final future = pair.sender.sendPaths(<String>[src.path], transferId: 'm-cancel');
      final firstTransfer = await waitProgress(
        pair.senderEvents,
        (e) =>
            e['transferId'] == 'm-cancel' &&
            e['phase'] == 'transfer' &&
            e['status'] == 'running' &&
            (e['bytesDone'] as int) > 0,
        label: 'first chunk progress',
      );
      expect(firstTransfer['label'], contains('发送'));
      await pair.sender.cancelSender('m-cancel');
      final result = await future.timeout(const Duration(seconds: 4));
      expect(result.status, 'canceled');
      expect(result.phase, 'canceled');
      expect(result.nextStep, isNotEmpty);
      final cancelFrames = pair.link.senderSent
          .where((f) => f['type'] == DeviceLinkFrames.fileCancel)
          .toList();
      expect(cancelFrames, isNotEmpty);
      expect(cancelFrames.first['manifest_id'], 'm-cancel');
      await Future<void>.delayed(const Duration(milliseconds: 150));
      final receivedRoot = pair.receivedRoot;
      if (receivedRoot.existsSync()) {
        expect(
          receivedRoot.listSync().where((e) => e.path.endsWith('.khy-part')),
          isEmpty,
        );
      }
      expect(File(p.join(receivedRoot.path, 'cancel.bin')).existsSync(), isFalse);
    });
  });

  group('UI progress model and link_bg client', () {
    test('parses fileProgress events and formats failure code + next step', () {
      final event = <String, dynamic>{
        'type': 'fileProgress',
        'transferId': 'tx-1',
        'direction': DeviceLinkDirections.pcToPhone,
        'phase': 'transfer',
        'status': 'running',
        'path': 'photos/a.jpg',
        'label': '接收 photos/a.jpg 512/1024 字节 (50%)',
        'bytesDone': 512,
        'totalBytes': 1024,
        'filesDone': 0,
        'totalFiles': 1,
      };
      final item = FileTransferUiItem.fromEvent(event);
      expect(item, isNotNull);
      expect(item!.receiving, isTrue);
      expect(item.inProgress, isTrue);
      expect(item.progress, closeTo(0.5, 0.001));
      expect(item.label, contains('接收'));
      expect(item.label, contains('512/1024'));

      final wrapped = FileTransferUiItem.fromEvent(<String, dynamic>{
        'type': 'other',
        'progress': event,
      });
      expect(wrapped?.transferId, 'tx-1');

      final failed = FileTransferUiItem.fromMap(<String, dynamic>{
        'transferId': 'tx-2',
        'direction': DeviceLinkDirections.phoneToPc,
        'phase': 'failed',
        'status': 'failed',
        'path': 'big.bin',
        'message': '发送失败：电脑端未连接',
        'nextStep': '请等待链路恢复后重试',
        'errorCode': 'DEVICE_NOT_CONNECTED',
        'bytesDone': 0,
        'totalBytes': 100,
      });
      expect(failed.receiving, isFalse);
      expect(failed.failed, isTrue);
      expect(failed.retryable, isTrue);
      expect(failed.failureText, contains('DEVICE_NOT_CONNECTED'));
      expect(failed.failureText, contains('下一步：请等待链路恢复后重试'));
    });

    test('link_bg RPC returns ok/failure envelopes without throwing', () async {
      TestWidgetsFlutterBinding.ensureInitialized();
      const channel = MethodChannel('khy-test/link_bg');
      final client = FileTransferLinkClient(channel: channel);
      Map<Object?, Object?>? lastCall;
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (MethodCall call) async {
        lastCall = call.arguments is Map
            ? Map<Object?, Object?>.from(call.arguments as Map)
            : <Object?, Object?>{};
        if (call.method == 'fileSend') {
          return <String, Object?>{
            'ok': true,
            'transferId': lastCall!['transferId'],
          };
        }
        if (call.method == 'fileCancel') {
          return <String, Object?>{'ok': true};
        }
        return null;
      });
      addTearDown(() {
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
            .setMockMethodCallHandler(channel, null);
      });

      final ok = await client.sendPaths(<String>['/tmp/a.txt', ' '], transferId: 'tx-rpc');
      expect(ok.ok, isTrue);
      expect(ok.transferId, 'tx-rpc');
      expect(lastCall!['paths'], <String>['/tmp/a.txt']);

      final cancelOk = await client.cancel('tx-rpc');
      expect(cancelOk.ok, isTrue);

      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (MethodCall call) async {
        return <String, Object?>{
          'ok': false,
          'code': DeviceLinkErrorCodes.deviceNotConnected,
          'message': '发送失败：电脑端未连接',
          'nextStep': '请等待链路恢复后重试',
        };
      });
      final rejected = await client.sendPaths(<String>['/tmp/a.txt']);
      expect(rejected.ok, isFalse);
      expect(rejected.code, DeviceLinkErrorCodes.deviceNotConnected);
      expect(rejected.nextStep, isNotEmpty);

      final empty = await client.sendPaths(const <String>[' ']);
      expect(empty.ok, isFalse);
      expect(empty.code, DeviceLinkErrorCodes.validationError);
      expect(empty.nextStep, isNotEmpty);
    });
  });
}
