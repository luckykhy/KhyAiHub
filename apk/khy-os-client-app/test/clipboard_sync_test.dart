// F-05 mobile clipboard sync tests.
//
// The engine is driven entirely through injected side effects so every wire
// rule (default off, normalization, echo suppression, rate limiting, pending
// notification flow, pc_disabled) is exercised without a socket or Android
// runtime. A settings widget test proves the switch defaults off and talks to
// `link_bg`; the policy vectors are shared with the Android JVM test.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/clipboard_sync.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';
import 'package:khy_os_client/core/services/link_events.dart';
import 'package:khy_os_client/ui/screens/settings_screen_new.dart';
import 'package:khy_os_client/ui/theme/app_theme.dart';

Map<String, dynamic> _copyFrame(Map<String, dynamic> frame) =>
    jsonDecode(jsonEncode(frame)) as Map<String, dynamic>;

class _Harness {
  _Harness({
    this.foreground = true,
    this.writeOk = true,
    this.online = true,
    this.nowMs = 1700000000000,
  }) {
    engine = ClipboardSyncEngine(
      sendFrame: (frame) => sent.add(_copyFrame(frame)),
      writeClipboard: (text) async {
        written.add(text);
        return writeOk;
      },
      showPendingNotification: () async {
        notificationsShown++;
        return notifyOk;
      },
      cancelPendingNotification: () async {
        notificationsCanceled++;
      },
      isForeground: () => foreground,
      isOnline: () => online,
      clock: () => DateTime.fromMillisecondsSinceEpoch(nowMs),
    );
  }

  bool foreground;
  bool writeOk;
  bool online;
  bool notifyOk = true;
  int nowMs;
  late final ClipboardSyncEngine engine;

  final List<Map<String, dynamic>> sent = <Map<String, dynamic>>[];
  final List<String> written = <String>[];
  int notificationsShown = 0;
  int notificationsCanceled = 0;

  List<Map<String, dynamic>> get updates =>
      sent.where((f) => f['type'] == ClipboardSyncFrames.update).toList();
  List<Map<String, dynamic>> get acks =>
      sent.where((f) => f['type'] == ClipboardSyncFrames.ack).toList();

  Map<String, dynamic> localEvent(
    String text, {
    String? digest,
    String source = 'phone',
    String origin = 'local',
    String trigger = 'listener',
    bool accepted = true,
    String? reason,
  }) {
    final normalized = DeviceLinkProtocol.normalizeClipboardText(text);
    return <String, dynamic>{
      'type': 'clipboardLocalChange',
      'source': source,
      'origin': origin,
      'trigger': trigger,
      'accepted': accepted,
      if (reason != null) 'reason': reason,
      'text': text,
      'digest': digest ?? DeviceLinkProtocol.sha256Hex(normalized),
      'chars': normalized.length,
      'ts': nowMs,
    };
  }

  Map<String, dynamic> pcUpdate(
    String text, {
    String? digest,
    String source = 'pc',
    String? origin,
    String msgId = 'pc-1',
    String? direction = DeviceLinkDirections.pcToPhone,
  }) {
    final normalized = DeviceLinkProtocol.normalizeClipboardText(text);
    return <String, dynamic>{
      'type': ClipboardSyncFrames.update,
      'protocol': 2,
      'msg_id': msgId,
      'source': source,
      if (origin != null) 'origin': origin,
      if (direction != null) 'direction': direction,
      'text': text,
      'digest': digest ?? DeviceLinkProtocol.sha256Hex(normalized),
      'ts': nowMs,
    };
  }
}

void main() {
  final fixtureFile = File(
    'android/app/src/test/resources/clipboard_normalize_vectors.json',
  );
  final contractFile = File(
    '../../../../core/runtime/substrate/platform/packages/core/src/contracts/device-link.js',
  );
  var nodeAvailable = false;
  try {
    nodeAvailable = Process.runSync('node', <String>['--version']).exitCode == 0;
  } catch (_) {
    nodeAvailable = false;
  }

  group('default off', () {
    test('produces no frames and writes nothing while disabled', () async {
      final h = _Harness();
      expect(h.engine.enabled, isFalse);
      expect(h.engine.pending, isFalse);

      await h.engine.handleLocalChange(h.localEvent('hello'));
      await h.engine.handleInboundFrame(h.pcUpdate('from pc', msgId: 'pc-off'));
      final applied = await h.engine.applyPending();

      expect(h.sent, isEmpty);
      expect(h.written, isEmpty);
      expect(h.notificationsShown, 0);
      expect(applied, isFalse);
      expect(h.engine.pending, isFalse);
    });

    test('background clipboard copy stays silent while disabled', () async {
      final h = _Harness(foreground: false);
      await h.engine.handleLocalChange(h.localEvent('background copy', trigger: 'resume'));
      expect(h.sent, isEmpty);
      expect(h.written, isEmpty);
    });
  });

  group('phone copy to PC', () {
    test('normalizes CRLF/trailing LF and sends update with digest', () async {
      final h = _Harness();
      h.engine.setEnabled(true);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeEnabled);

      final raw = '第一行\r\n第二行\r\n';
      const normalized = '第一行\n第二行';
      final expectedDigest = DeviceLinkProtocol.sha256Hex(normalized);
      await h.engine.handleLocalChange(h.localEvent(raw));

      expect(h.updates, hasLength(1));
      final frame = h.updates.single;
      expect(frame['type'], 'clipboard:update');
      expect(frame['protocol'], 2);
      expect(frame['source'], 'phone');
      expect(frame['origin'], 'phone');
      expect(frame['direction'], DeviceLinkDirections.phoneToPc);
      expect(frame['text'], normalized);
      expect(frame['digest'], expectedDigest);
      expect(frame['chars'], normalized.length);
      expect(frame['ts'], h.nowMs);
      expect(frame['msg_id'], isNotEmpty);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeSent);
      expect(h.engine.notice?.message, contains('已同步手机剪贴板到电脑'));
      expect(h.engine.notice?.message, contains('${normalized.length} 字符'));
    });

    test('URL text is accepted and kept verbatim after normalization', () async {
      final h = _Harness();
      h.engine.setEnabled(true);
      await h.engine.handleLocalChange(
        h.localEvent('https://example.com/a?b=c\r\n'),
      );
      expect(h.updates, hasLength(1));
      expect(h.updates.single['text'], 'https://example.com/a?b=c');
      expect(
        h.updates.single['digest'],
        'e0512f29180d11adcc238f3bae1af95f6c157cb8973a904ef73d628c684aba58',
      );
    });

    test('onResume local change emits an update', () async {
      final h = _Harness();
      h.engine.setEnabled(true);
      await h.engine.handleLocalChange(
        h.localEvent('copied in another app', trigger: 'resume'),
      );
      expect(h.updates, hasLength(1));
      expect(h.updates.single['text'], 'copied in another app');
    });

    test('foreground poll repeated digest is deduped to one update', () async {
      final h = _Harness();
      h.engine.setEnabled(true);
      await h.engine.handleLocalChange(h.localEvent('same text', trigger: 'listener'));
      await h.engine.handleLocalChange(h.localEvent('same text', trigger: 'poll'));
      await h.engine.handleLocalChange(h.localEvent('same text', trigger: 'resume'));
      expect(h.updates, hasLength(1));
    });

    test('non-text local event reports visible reason and sends nothing', () async {
      final h = _Harness();
      h.engine.setEnabled(true);
      await h.engine.handleLocalChange(
        h.localEvent('', accepted: false, reason: 'non_text'),
      );
      expect(h.updates, isEmpty);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeNonText);
      expect(h.engine.notice?.message, contains('非文本'));
      expect(h.engine.notice?.message, contains('仅支持文本/URL'));
    });

    test('length cap accepts 16384 and rejects 16385 with visible reason', () async {
      final h = _Harness();
      h.engine.setEnabled(true);
      final okText = 'a' * DeviceLinkLimits.clipboardMaxChars;
      await h.engine.handleLocalChange(h.localEvent(okText));
      expect(h.updates, hasLength(1));
      expect(h.updates.single['text'], hasLength(16384));

      final h2 = _Harness();
      h2.engine.setEnabled(true);
      final tooLong = 'a' * (DeviceLinkLimits.clipboardMaxChars + 1);
      await h2.engine.handleLocalChange(h2.localEvent(tooLong));
      expect(h2.updates, isEmpty);
      expect(h2.engine.notice?.code, ClipboardSyncFrames.codeTextTooLong);
      expect(h2.engine.notice?.message, contains('16385'));
      expect(h2.engine.notice?.message, contains('16384'));
    });

    test('empty text and digest mismatch are rejected visibly', () async {
      final h = _Harness();
      h.engine.setEnabled(true);
      await h.engine.handleLocalChange(h.localEvent(''));
      expect(h.updates, isEmpty);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeEmpty);
      expect(h.engine.notice?.message, contains('empty'));

      final h2 = _Harness();
      h2.engine.setEnabled(true);
      await h2.engine.handleLocalChange(
        h2.localEvent('abc', digest: '0' * 64),
      );
      expect(h2.updates, isEmpty);
      expect(h2.engine.notice?.code, ClipboardSyncFrames.codeDigestMismatch);
      expect(h2.engine.notice?.message, contains('digest_mismatch'));
    });

    test('wrong source/origin on local event is rejected visibly', () async {
      final h = _Harness();
      h.engine.setEnabled(true);
      await h.engine.handleLocalChange(h.localEvent('abc', source: 'pc'));
      expect(h.updates, isEmpty);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeBadOrigin);

      final h2 = _Harness();
      h2.engine.setEnabled(true);
      await h2.engine.handleLocalChange(h2.localEvent('abc', origin: 'pc'));
      expect(h2.updates, isEmpty);
      expect(h2.engine.notice?.code, ClipboardSyncFrames.codeBadOrigin);
    });

    test('offline link records notice and retries once online', () async {
      final h = _Harness(online: false);
      h.engine.setEnabled(true);
      await h.engine.handleLocalChange(h.localEvent('offline text'));
      expect(h.updates, isEmpty);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeOffline);

      h.online = true;
      await h.engine.handleLocalChange(h.localEvent('offline text'));
      expect(h.updates, hasLength(1));
    });
  });

  group('PC copy to phone', () {
    test('foreground applies normalized text, acks applied, suppresses echo', () async {
      final h = _Harness();
      h.engine.setEnabled(true);
      const raw = '你好\r\n世界\r\n';
      const normalized = '你好\n世界';
      final digest = DeviceLinkProtocol.sha256Hex(normalized);

      await h.engine.handleInboundFrame(h.pcUpdate(raw, msgId: 'pc-1'));

      expect(h.written, <String>[normalized]);
      expect(h.acks, hasLength(1));
      final ack = h.acks.single;
      expect(ack['type'], 'clipboard:ack');
      expect(ack['status'], 'applied');
      expect(ack['applied'], isTrue);
      expect(ack['reply_to'], 'pc-1');
      expect(ack['digest'], digest);
      expect(h.engine.pending, isFalse);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeApplied);
      expect(h.engine.notice?.message, contains('已应用电脑剪贴板到手机'));

      // Native watcher will emit the clipboard change caused by setClipboard.
      final before = h.sent.length;
      await h.engine.handleLocalChange(h.localEvent(normalized, trigger: 'listener'));
      expect(h.sent.length, before, reason: 'echo must not bounce back to PC');
    });

    test('background keeps pending, sends generic notification, ack after tap', () async {
      final h = _Harness(foreground: false);
      h.engine.setEnabled(true);
      const text = 'background pc text';
      final digest = DeviceLinkProtocol.sha256Hex(text);

      await h.engine.handleInboundFrame(h.pcUpdate(text, msgId: 'pc-2'));

      expect(h.written, isEmpty);
      expect(h.notificationsShown, 1);
      expect(h.engine.pending, isTrue);
      expect(h.sent, isEmpty, reason: 'no ack until the pending item is applied');
      expect(h.engine.notice?.code, ClipboardSyncFrames.codePending);
      expect(h.engine.notice?.message, contains('待应用'));

      final applied = await h.engine.applyPending();
      expect(applied, isTrue);
      expect(h.written, <String>[text]);
      expect(h.notificationsCanceled, 1);
      expect(h.engine.pending, isFalse);
      expect(h.acks, hasLength(1));
      final ack = h.acks.single;
      expect(ack['status'], 'applied');
      expect(ack['applied'], isTrue);
      expect(ack['reply_to'], 'pc-2');
      expect(ack['digest'], digest);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeApplied);

      // Applying again (no pending) and echo from native are both no-ops.
      expect(await h.engine.applyPending(), isFalse);
      await h.engine.handleLocalChange(h.localEvent(text));
      expect(h.updates, isEmpty);
    });

    test('pending apply write failure keeps item and acks rejected', () async {
      final h = _Harness(foreground: false, writeOk: false);
      h.engine.setEnabled(true);
      await h.engine.handleInboundFrame(h.pcUpdate('pc-fail', msgId: 'pc-3'));
      expect(h.engine.pending, isTrue);

      final applied = await h.engine.applyPending();
      expect(applied, isFalse);
      expect(h.engine.pending, isTrue, reason: 'retryable write failure keeps pending');
      expect(h.notificationsCanceled, 0);
      expect(h.acks, hasLength(1));
      expect(h.acks.single['status'], 'rejected');
      expect(h.acks.single['code'], ClipboardSyncFrames.codeWriteFailed);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeWriteFailed);
      expect(h.engine.notice?.message, contains('clipboard_write_failed'));

      h.writeOk = true;
      expect(await h.engine.applyPending(), isTrue);
      expect(h.acks.last['status'], 'applied');
    });

    test('foreground write failure acks rejected and does not remember echo', () async {
      final h = _Harness(writeOk: false);
      h.engine.setEnabled(true);
      await h.engine.handleInboundFrame(h.pcUpdate('pc-fail-fg', msgId: 'pc-4'));
      expect(h.written, <String>['pc-fail-fg']);
      expect(h.acks.single['status'], 'rejected');
      expect(h.acks.single['code'], ClipboardSyncFrames.codeWriteFailed);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeWriteFailed);

      await h.engine.handleLocalChange(h.localEvent('pc-fail-fg'));
      expect(h.updates, hasLength(1), reason: 'failed write must not poison echo LRU');
    });

    test('remote validation rejects origin, digest, empty, too long visibly', () async {
      final h = _Harness();
      h.engine.setEnabled(true);

      await h.engine.handleInboundFrame(h.pcUpdate('abc', source: 'evil', msgId: 'b1'));
      expect(h.written, isEmpty);
      expect(h.acks.last['status'], 'rejected');
      expect(h.acks.last['code'], ClipboardSyncFrames.codeBadOrigin);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeBadOrigin);

      await h.engine.handleInboundFrame(h.pcUpdate('abc', digest: 'f' * 64, msgId: 'b2'));
      expect(h.written, isEmpty);
      expect(h.acks.last['code'], ClipboardSyncFrames.codeDigestMismatch);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeDigestMismatch);
      expect(h.engine.notice?.message, contains('digest_mismatch'));

      await h.engine.handleInboundFrame(h.pcUpdate('abc', digest: '', msgId: 'b3'));
      expect(h.written, isEmpty);
      expect(h.acks.last['code'], ClipboardSyncFrames.codeDigestMismatch);

      await h.engine.handleInboundFrame(
        h.pcUpdate('', digest: DeviceLinkProtocol.sha256Hex(''), msgId: 'b4'),
      );
      expect(h.written, isEmpty);
      expect(h.acks.last['code'], ClipboardSyncFrames.codeEmpty);

      final huge = 'x' * (DeviceLinkLimits.clipboardMaxChars + 1);
      await h.engine.handleInboundFrame(h.pcUpdate(huge, msgId: 'b5'));
      expect(h.written, isEmpty);
      expect(h.acks.last['code'], ClipboardSyncFrames.codeTextTooLong);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeTextTooLong);
      expect(h.engine.notice?.message, contains('16385'));
    });

    test('echo duplicate from PC is not applied and is acked duplicate', () async {
      final h = _Harness();
      h.engine.setEnabled(true);
      await h.engine.handleLocalChange(h.localEvent('phone-origin'));
      final phoneDigest = h.updates.single['digest'] as String;

      await h.engine.handleInboundFrame(
        h.pcUpdate('phone-origin', digest: phoneDigest, msgId: 'pc-echo'),
      );
      expect(h.written, isEmpty);
      expect(h.acks, hasLength(1));
      expect(h.acks.single['status'], 'duplicate');
      expect(h.acks.single['applied'], isFalse);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeDuplicate);

      // A frame claiming to be from the phone is ignored without applying.
      final before = h.acks.length;
      await h.engine.handleInboundFrame(
        h.pcUpdate('phone-origin', source: 'phone', msgId: 'pc-echo-2'),
      );
      expect(h.written, isEmpty);
      expect(h.acks.length, before);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeDuplicate);
    });

    test('five rounds of mutual copy emit one update per round and never loop', () async {
      final h = _Harness();
      h.engine.setEnabled(true);
      for (var i = 0; i < 5; i++) {
        h.nowMs += 1000;
        final pcText = 'pc-$i\r\nline-$i\n';
        final normalizedPc = DeviceLinkProtocol.normalizeClipboardText(pcText);
        await h.engine.handleInboundFrame(h.pcUpdate(pcText, msgId: 'pc-$i'));
        expect(h.written.last, normalizedPc);
        expect(h.acks.last['status'], 'applied');
        expect(h.acks.last['reply_to'], 'pc-$i');
        // Native watcher reports the clipboard write as a local change.
        await h.engine.handleLocalChange(h.localEvent(normalizedPc));
        expect(h.updates, hasLength(i), reason: 'applied PC text must not echo');

        h.nowMs += 1000;
        final phoneText = 'phone-$i\r\nbody\r\n';
        await h.engine.handleLocalChange(h.localEvent(phoneText));
        expect(h.updates, hasLength(i + 1));
        final sentUpdate = h.updates.last;
        // PC echoes the phone update back: must be deduped, not applied/written.
        final writesBefore = h.written.length;
        await h.engine.handleInboundFrame(h.pcUpdate(
          sentUpdate['text'] as String,
          digest: sentUpdate['digest'] as String,
          msgId: 'pc-echo-$i',
        ));
        expect(h.written.length, writesBefore);
        expect(h.acks.last['status'], 'duplicate');
      }
      expect(h.updates, hasLength(5));
      expect(
        h.acks.where((a) => a['status'] == 'applied'),
        hasLength(5),
      );
    });
  });

  group('rate limit and pc_disabled', () {
    test('800ms minimum interval limits rapid local copies', () async {
      final h = _Harness(nowMs: 1000000);
      h.engine.setEnabled(true);
      await h.engine.handleLocalChange(h.localEvent('first'));
      expect(h.updates, hasLength(1));

      await h.engine.handleLocalChange(h.localEvent('second'));
      expect(h.updates, hasLength(1));
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeRateLimited);
      expect(h.engine.notice?.message, contains('800ms'));
      expect(h.engine.notice?.message, contains('rate_limited'));

      h.nowMs += 799;
      await h.engine.handleLocalChange(h.localEvent('third'));
      expect(h.updates, hasLength(1));

      h.nowMs += 1;
      await h.engine.handleLocalChange(h.localEvent('fourth'));
      expect(h.updates, hasLength(2));
    });

    test('30 per minute limit recovers after the window slides', () async {
      final base = 2000000;
      final h = _Harness(nowMs: base);
      h.engine.setEnabled(true);
      for (var i = 0; i < 30; i++) {
        h.nowMs = base + i * 801;
        await h.engine.handleLocalChange(h.localEvent('burst-$i'));
        expect(h.updates, hasLength(i + 1));
      }
      h.nowMs = base + 30 * 801;
      await h.engine.handleLocalChange(h.localEvent('burst-30'));
      expect(h.updates, hasLength(30));
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeRateLimited);
      expect(h.engine.notice?.message, contains('30'));

      h.nowMs = base + 60001;
      await h.engine.handleLocalChange(h.localEvent('burst-31'));
      expect(h.updates, hasLength(31));
    });

    test('pc_disabled ack surfaces copy, stops sending, config re-enables', () async {
      final h = _Harness();
      h.engine.setEnabled(true);
      await h.engine.handleLocalChange(h.localEvent('first'));
      expect(h.updates, hasLength(1));
      final msgId = h.updates.single['msg_id'] as String;

      await h.engine.handleInboundFrame(<String, dynamic>{
        'type': ClipboardSyncFrames.ack,
        'reply_to': msgId,
        'status': 'rejected',
        'applied': false,
        'code': 'pc_disabled',
        'message': 'PC clipboard sync is off',
      });
      expect(h.engine.pcDisabled, isTrue);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codePcDisabled);
      expect(h.engine.notice?.message, contains('电脑端剪贴板同步未开启'));
      expect(h.engine.notice?.message, contains('pc_disabled'));
      expect(h.engine.notice?.nextStep, contains('电脑端'));

      await h.engine.handleLocalChange(h.localEvent('second'));
      expect(h.updates, hasLength(1), reason: 'PC disabled suppresses further updates');
      expect(h.engine.notice?.code, ClipboardSyncFrames.codePcDisabled);

      await h.engine.handleInboundFrame(<String, dynamic>{
        'type': ClipboardSyncFrames.config,
        'enabled': true,
      });
      expect(h.engine.pcDisabled, isFalse);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeEnabled);

      h.nowMs += 1000;
      await h.engine.handleLocalChange(h.localEvent('third'));
      expect(h.updates, hasLength(2));
    });

    test('unified error frame handles pc_disabled and rate_limited', () async {
      final h = _Harness();
      h.engine.setEnabled(true);
      await h.engine.handleLocalChange(h.localEvent('first'));
      final msgId = h.updates.single['msg_id'] as String;

      await h.engine.handleInboundFrame(<String, dynamic>{
        'type': 'error',
        'code': 'pc_disabled',
        'message': 'disabled on PC',
        'reply_to': msgId,
      });
      expect(h.engine.pcDisabled, isTrue);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codePcDisabled);
      expect(h.engine.notice?.message, contains('pc_disabled'));

      // Reconnect clears the cached PC-disabled flag once.
      h.engine.handleLinkState(online: false);
      h.engine.handleLinkState(online: true);
      expect(h.engine.pcDisabled, isFalse);

      await h.engine.handleInboundFrame(<String, dynamic>{
        'type': 'error',
        'code': 'rate_limited',
        'message': 'slow down',
        'reply_to': msgId,
      });
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeRateLimited);
      expect(h.engine.notice?.message, contains('rate_limited'));
    });

    test('config disabled sets pc_disabled notice', () async {
      final h = _Harness();
      h.engine.setEnabled(true);
      await h.engine.handleInboundFrame(<String, dynamic>{
        'type': ClipboardSyncFrames.config,
        'enabled': false,
        'code': 'pc_disabled',
      });
      expect(h.engine.pcDisabled, isTrue);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codePcDisabled);
      await h.engine.handleLocalChange(h.localEvent('blocked'));
      expect(h.updates, isEmpty);
    });
  });

  group('disable stops immediately', () {
    test('disabling clears pending, cancels notification, ignores frames', () async {
      final h = _Harness(foreground: false);
      h.engine.setEnabled(true);
      await h.engine.handleInboundFrame(h.pcUpdate('pending', msgId: 'pc-p'));
      expect(h.engine.pending, isTrue);
      expect(h.notificationsShown, 1);

      h.engine.setEnabled(false);
      expect(h.engine.enabled, isFalse);
      expect(h.engine.pending, isFalse);
      expect(h.notificationsCanceled, 1);
      expect(h.engine.notice?.code, ClipboardSyncFrames.codeDisabled);

      await h.engine.handleInboundFrame(h.pcUpdate('ignored', msgId: 'pc-q'));
      await h.engine.handleLocalChange(h.localEvent('ignored local'));
      expect(await h.engine.applyPending(), isFalse);
      expect(h.written, isEmpty);
      expect(h.sent, isEmpty);
      expect(h.notificationsShown, 1);
    });

    test('disabling after a send stops further updates', () async {
      final h = _Harness();
      h.engine.setEnabled(true);
      await h.engine.handleLocalChange(h.localEvent('one'));
      expect(h.updates, hasLength(1));
      h.engine.setEnabled(false);
      await h.engine.handleLocalChange(h.localEvent('two'));
      expect(h.updates, hasLength(1));
    });
  });

  group('normalization vectors', () {
    test('shared fixture matches Dart normalize and digest', () {
      final fixture =
          jsonDecode(fixtureFile.readAsStringSync()) as Map<String, dynamic>;
      final vectors = fixture['vectors'] as List<dynamic>;
      expect(vectors.length, greaterThanOrEqualTo(6));
      for (final raw in vectors) {
        final row = raw as Map<String, dynamic>;
        final input = row['input'] as String;
        final normalized = row['normalized'] as String;
        final digest = row['digest'] as String;
        expect(
          DeviceLinkProtocol.normalizeClipboardText(input),
          normalized,
          reason: 'normalize ${row['name']}',
        );
        expect(
          DeviceLinkProtocol.sha256Hex(normalized),
          digest,
          reason: 'digest ${row['name']}',
        );
        expect(
          DeviceLinkProtocol.clipboardDigest(input),
          digest,
          reason: 'clipboardDigest ${row['name']}',
        );
      }
      final limits = fixture['limits'] as Map<String, dynamic>;
      expect(limits['maxChars'], DeviceLinkLimits.clipboardMaxChars);
      expect(limits['minIntervalMs'], DeviceLinkLimits.clipboardMinIntervalMs);
      expect(limits['maxPerMin'], DeviceLinkLimits.clipboardMaxPerMin);
      expect(limits['pollMs'], DeviceLinkLimits.clipboardPollMs);
    });

    test('Dart normalize matches the JS contract function', () {
      final fixture =
          jsonDecode(fixtureFile.readAsStringSync()) as Map<String, dynamic>;
      final inputs = (fixture['vectors'] as List<dynamic>)
          .map((row) => (row as Map<String, dynamic>)['input'] as String)
          .toList();
      final script = '''
const c = require(process.argv[1]);
const inputs = JSON.parse(process.argv[2]);
const out = inputs.map((s) => {
  const n = c.normalizeClipboardText(s);
  return [n, c.sha256Hex(n)];
});
console.log(JSON.stringify(out));
''';
      final result = Process.runSync(
        'node',
        <String>['-e', script, contractFile.path, jsonEncode(inputs)],
        stdoutEncoding: utf8,
        stderrEncoding: utf8,
      );
      expect(result.exitCode, 0, reason: 'node failed: ${result.stderr}');
      final jsRows = jsonDecode(result.stdout.toString()) as List<dynamic>;
      expect(jsRows.length, inputs.length);
      for (var i = 0; i < inputs.length; i++) {
        final jsRow = jsRows[i] as List<dynamic>;
        expect(
          DeviceLinkProtocol.normalizeClipboardText(inputs[i]),
          jsRow[0],
          reason: 'JS/dart normalize mismatch at vector $i',
        );
        expect(
          DeviceLinkProtocol.clipboardDigest(inputs[i]),
          jsRow[1],
          reason: 'JS/dart digest mismatch at vector $i',
        );
      }
    }, skip: !fixtureFile.existsSync() ||
        !contractFile.existsSync() ||
        !nodeAvailable);
  });

  group('settings screen clipboard switch', () {
    const deviceChannel = MethodChannel('com.khyos.khy_os_client/device');
    const linkBgChannel = MethodChannel('com.khyos.khy_os_client/link_bg');

    Future<void> reveal(WidgetTester tester, Finder f) async {
      for (var i = 0; i < 40 && !tester.any(f); i++) {
        await tester.drag(find.byType(Scrollable).first, const Offset(0, -350));
        await tester.pumpAndSettle();
      }
      expect(tester.any(f), isTrue, reason: 'did not find $f after scrolling');
      await tester.ensureVisible(f);
      await tester.pumpAndSettle();
    }

    testWidgets('defaults off with explanation and toggles through link_bg',
        (tester) async {
      final calls = <Map<String, dynamic>>[];
      var enabled = false;
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(deviceChannel, (call) async {
        if (call.method == 'bridgeStatus') {
          return <String, Object?>{
            'online': true,
            'port': 8787,
            'toolCount': 44,
            'overlayRunning': false,
            'overlayGranted': true,
            'allFiles': true,
            'uiReady': true,
          };
        }
        return <String, Object?>{};
      });
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(linkBgChannel, (call) async {
        calls.add(<String, dynamic>{
          'method': call.method,
          'args': call.arguments,
        });
        if (call.method == 'clipboardGetState') {
          return <String, Object?>{
            'ok': true,
            'enabled': enabled,
            'foreground': true,
            'pending': false,
            'pcDisabled': false,
            'lastStatus': '',
            'lastCode': '',
            'lastMessage': '',
            'updatedAt': 0,
          };
        }
        if (call.method == 'clipboardSetEnabled') {
          final args = call.arguments as Map<Object?, Object?>;
          enabled = args['enabled'] == true;
          return <String, Object?>{
            'ok': true,
            'enabled': enabled,
            'foreground': true,
            'pending': false,
            'pcDisabled': false,
            'lastStatus':
                enabled ? '剪贴板同步已开启：仅同步文本与 URL' : '剪贴板同步已关闭',
            'lastCode': enabled ? 'enabled' : 'disabled',
            'lastMessage': '',
            'updatedAt': 1,
          };
        }
        return <String, Object?>{};
      });
      addTearDown(() {
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
            .setMockMethodCallHandler(deviceChannel, null);
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
            .setMockMethodCallHandler(linkBgChannel, null);
        unawaited(LinkEvents.resetForTest());
      });

      await tester.pumpWidget(
        MaterialApp(theme: AppTheme.dark(), home: const SettingsScreenNew()),
      );
      await tester.pumpAndSettle();

      final switchFinder = find.byKey(const Key('clipboard-sync-switch'));
      await reveal(tester, switchFinder);
      expect(tester.widget<Switch>(switchFinder).value, isFalse);
      expect(find.textContaining('关（默认）'), findsOneWidget);
      expect(
        calls.where((c) => c['method'] == 'clipboardSetEnabled'),
        isEmpty,
        reason: 'initial state read must not toggle the switch',
      );

      await tester.tap(switchFinder);
      await tester.pumpAndSettle();
      expect(tester.widget<Switch>(switchFinder).value, isTrue);
      final setCalls =
          calls.where((c) => c['method'] == 'clipboardSetEnabled').toList();
      expect(setCalls, hasLength(1));
      expect((setCalls.single['args'] as Map)['enabled'], isTrue);
      expect(find.text('剪贴板同步已开启：仅同步文本与 URL'), findsOneWidget);

      await tester.tap(switchFinder);
      await tester.pumpAndSettle();
      expect(tester.widget<Switch>(switchFinder).value, isFalse);
      expect(
        calls.where((c) => c['method'] == 'clipboardSetEnabled').length,
        2,
      );
      expect(
        (calls.last['args'] as Map)['enabled'],
        isFalse,
      );
    });
  });
}
