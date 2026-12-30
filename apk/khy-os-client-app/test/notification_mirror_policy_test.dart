// F-06 mobile notification mirror policy tests.
//
// Drives NotificationMirrorEngine entirely through injected side effects:
// default off, unauthorized wording, whitelist empty semantics, immediate
// first send (no 1200ms wait), batch cap 15 / window 1200ms with 250ms fallback,
// seq/ack queue clearing, reconnect replay with honest >1s notice, control ack
// (read/dismiss -> cancelNotification + notification:ack) and no remote reply.
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';
import 'package:khy_os_client/core/services/notification_mirror.dart';

Map<String, dynamic> _copyFrame(Map<String, dynamic> frame) =>
    jsonDecode(jsonEncode(frame)) as Map<String, dynamic>;

class _Harness {
  _Harness() {
    engine = NotificationMirrorEngine(
      sendFrame: (frame) => sent.add(_copyFrame(frame)),
      ackPending: (ids, seq, clearAll) async {
        nativeAcks.add(<String, dynamic>{
          'ids': ids,
          'seq': seq,
          'clearAll': clearAll,
        });
        return <String, dynamic>{'ok': true, 'removed': ids.length};
      },
      cancelNotifications: (keys, all) async {
        nativeCancels.add(<String, dynamic>{'keys': keys, 'all': all});
        return cancelResult;
      },
      reportState: (state) async {
        reports.add(Map<String, dynamic>.from(state));
      },
      onControlResult: (event) {
        controlResults.add(Map<String, dynamic>.from(event));
      },
      nowMs: () => nowMs,
    );
  }

  int nowMs = 1700000000000;
  late final NotificationMirrorEngine engine;
  final List<Map<String, dynamic>> sent = <Map<String, dynamic>>[];
  final List<Map<String, dynamic>> nativeAcks = <Map<String, dynamic>>[];
  final List<Map<String, dynamic>> nativeCancels = <Map<String, dynamic>>[];
  final List<Map<String, dynamic>> reports = <Map<String, dynamic>>[];
  final List<Map<String, dynamic>> controlResults = <Map<String, dynamic>>[];
  Map<String, dynamic> cancelResult = <String, dynamic>{
    'ok': true,
    'canceled': 1,
    'failed': 0,
  };

  List<Map<String, dynamic>> get lists => sent
      .where((f) =>
          f['type'] == NotificationMirrorFrames.list && f['items'] is List)
      .toList(growable: false);
  List<Map<String, dynamic>> get states => sent
      .where((f) =>
          f['type'] == NotificationMirrorFrames.list &&
          f['state_only'] == true &&
          f['items'] is! List)
      .toList(growable: false);
  List<Map<String, dynamic>> get acks => sent
      .where((f) => f['type'] == NotificationMirrorFrames.ack)
      .toList(growable: false);

  Map<String, dynamic> item(String id, {String pkg = 'com.example.chat'}) =>
      <String, dynamic>{
        'id': id,
        'key': id,
        'packageName': pkg,
        'package_name': pkg,
        'appName': 'Example',
        'title': '消息 $id',
        'body': '正文 $id',
        'text': '正文 $id',
        'timestamp': nowMs,
      };

  void enableReady({
    List<String> whitelist = const <String>[],
    bool listenerConnected = true,
  }) {
    engine.updateEnvironment(
      enabled: true,
      authorized: true,
      listenerConnected: listenerConnected,
      whitelist: whitelist,
      online: true,
    );
  }
}

void main() {
  group('default off / authorization', () {
    test('default is off and sends nothing while disabled', () async {
      final h = _Harness();
      expect(h.engine.enabled, isFalse);
      expect(h.engine.state.enabled, isFalse);
      expect(h.engine.state.noticeText, contains('默认关闭'));

      await h.engine.handlePending(<Map<String, Object?>>[h.item('k-off')]);

      expect(h.lists, isEmpty);
      expect(h.acks, isEmpty);
      expect(h.engine.pendingCount, 0);
    });

    test('unauthorized state is explicit and non-empty and sends nothing', () async {
      final h = _Harness();
      h.engine.updateEnvironment(
        enabled: true,
        authorized: false,
        listenerConnected: false,
        online: true,
      );
      final notice = h.engine.state.noticeText;
      expect(notice, isNotEmpty);
      expect(notice, contains('未授权'));
      expect(h.engine.state.authorized, isFalse);

      await h.engine.handlePending(<Map<String, Object?>>[h.item('k-unauth')]);
      expect(h.lists, isEmpty);
      expect(notice, isNot(contains('没有通知')));
    });
  });

  group('whitelist', () {
    test('empty whitelist means all apps; non-empty restricts to listed packages', () async {
      expect(NotificationMirrorPolicy.isPackageAllowed(const <String>[], 'com.foo'), isTrue);
      expect(
        NotificationMirrorPolicy.isPackageAllowed(const <String>['com.allowed'], 'com.allowed'),
        isTrue,
      );
      expect(
        NotificationMirrorPolicy.isPackageAllowed(const <String>['com.allowed'], 'com.blocked'),
        isFalse,
      );

      final h = _Harness();
      h.enableReady(whitelist: <String>['com.allowed']);
      expect(h.engine.state.whitelistCount, 1);
      await h.engine.handlePending(<Map<String, Object?>>[
        h.item('k-blocked', pkg: 'com.blocked'),
        h.item('k-allowed', pkg: 'com.allowed'),
      ]);
      expect(h.lists, hasLength(1));
      final items = h.lists.single['items'] as List;
      expect(items, hasLength(1));
      expect((items.single as Map)['packageName'], 'com.allowed');
    });

    test('empty whitelist mirrors all packages once enabled', () async {
      final h = _Harness();
      h.enableReady();
      expect(h.engine.state.whitelistCount, 0);
      await h.engine.handlePending(<Map<String, Object?>>[
        h.item('k-any', pkg: 'com.anything'),
      ]);
      expect(h.lists, hasLength(1));
      expect(((h.lists.single['items'] as List).single as Map)['packageName'], 'com.anything');
    });
  });

  group('send timing and batching', () {
    test('first item sends immediately without waiting 1200ms window', () async {
      final h = _Harness();
      h.enableReady();

      await h.engine.handlePending(<Map<String, Object?>>[h.item('k-first')]);

      expect(h.lists, hasLength(1));
      final frame = h.lists.single;
      expect(frame['type'], 'notification:list');
      expect(frame['protocol'], 2);
      expect(frame['direction'], DeviceLinkDirections.phoneToPc);
      expect(frame['source'], 'phone');
      expect(frame['seq'], 1);
      expect(frame['msg_id'], isNotEmpty);
      final items = frame['items'] as List;
      expect(items, hasLength(1));
      expect((items.single as Map)['id'], 'k-first');
      expect((items.single as Map)['packageName'], 'com.example.chat');
      expect((items.single as Map)['body'], '正文 k-first');
      // State frame accompanies the send and carries the required fields.
      expect(h.states, isNotEmpty);
      final state = h.states.last;
      expect(state['enabled'], isTrue);
      expect(state['authorized'], isTrue);
      expect(state['listener_connected'], isTrue);
      expect(state['whitelist_count'], 0);
      expect(state['block_sensitive'], isTrue);
      expect(state['blocked_count'], 0);
      expect(state['seq'], 1);
    });

    test('subsequent items batch <=15 per 1200ms window with 250ms fallback flush', () async {
      final h = _Harness();
      h.enableReady();
      final base = h.nowMs;

      await h.engine.handlePending(<Map<String, Object?>>[h.item('k1')]);
      expect(h.lists, hasLength(1));

      h.nowMs = base + 100;
      await h.engine.handlePending(<Map<String, Object?>>[
        for (var i = 2; i <= 20; i++) h.item('k$i'),
      ]);
      // Follow-ups wait for the batch window: still only the immediate batch.
      expect(h.lists, hasLength(1));

      // 250ms fallback tick before the 1200ms window must not flush early.
      h.nowMs = base + 250;
      await h.engine.flushDue();
      expect(h.lists, hasLength(1));

      h.nowMs = base + 1200;
      await h.engine.flushDue();
      expect(h.lists, hasLength(2));
      expect((h.lists[1]['items'] as List), hasLength(15));
      expect(h.lists[1]['seq'], 2);

      h.nowMs = base + 2400;
      await h.engine.flushDue();
      expect(h.lists, hasLength(3));
      expect((h.lists[2]['items'] as List), hasLength(4));
      expect(h.lists[2]['seq'], 3);
    });

    test('item text is capped at 2000 chars', () async {
      final h = _Harness();
      h.enableReady();
      final long = 'x' * 2500;
      await h.engine.handlePending(<Map<String, Object?>>[
        <String, Object?>{
          'id': 'k-long',
          'packageName': 'com.example.chat',
          'title': long,
          'body': long,
          'timestamp': h.nowMs,
        },
      ]);
      final item = (h.lists.single['items'] as List).single as Map;
      expect((item['title'] as String).length, 2000);
      expect((item['body'] as String).length, 2000);
    });
  });

  group('seq / ack / reconnect replay', () {
    test('ack clears queue and native ack receives ids + seq', () async {
      final h = _Harness();
      h.enableReady();
      await h.engine.handlePending(<Map<String, Object?>>[h.item('k1')]);
      final sent = h.lists.single;
      expect(sent['seq'], 1);
      expect(h.engine.pendingCount, 1);

      // PC ack shape from deviceNotificationMirrorService._ackFrame:
      // same `notification:list` type + ack:true + ack_for/reply_to + ack_seq.
      await h.engine.handleInboundFrame(<String, dynamic>{
        'type': NotificationMirrorFrames.list,
        'ack': true,
        'accepted': true,
        'reply_to': sent['msg_id'],
        'ack_for': sent['msg_id'],
        'seq': 1,
        'ack_seq': 1,
        'timestamp': h.nowMs,
      });

      expect(h.engine.pendingCount, 0);
      expect(h.nativeAcks, hasLength(1));
      expect(h.nativeAcks.single['ids'], <String>['k1']);
      expect(h.nativeAcks.single['seq'], 1);
      expect(h.engine.state.noticeText, contains('已确认'));
      expect(h.engine.state.noticeText, contains('清除 1 条'));
    });

    test('reconnect replay keeps unacked items and marks replay + >1s notice', () async {
      final h = _Harness();
      h.enableReady();
      await h.engine.handlePending(<Map<String, Object?>>[h.item('k1')]);
      expect(h.lists.single['seq'], 1);

      await h.engine.handleLinkState(online: false);
      expect(h.engine.state.noticeText, contains('未连接'));
      expect(h.engine.pendingCount, 1);

      await h.engine.handleLinkState(online: true);
      expect(h.lists, hasLength(2));
      final replay = h.lists.last;
      expect(replay['replay'], isTrue);
      expect(replay['seq'], 2);
      expect((replay['items'] as List).single['id'], 'k1');
      final notice = h.engine.state.noticeText;
      expect(notice, contains('补发中'));
      expect(notice, contains('延迟可能>1s'));

      await h.engine.handleInboundFrame(<String, dynamic>{
        'type': NotificationMirrorFrames.list,
        'ack': true,
        'reply_to': replay['msg_id'],
        'ack_for': replay['msg_id'],
        'seq': 2,
        'ack_seq': 2,
      });
      expect(h.engine.pendingCount, 0);
      expect(h.nativeAcks.last['ids'], <String>['k1']);
      // A PC ack for a state-only frame must never clobber the queue notice.
      final stateMsgId = h.states.last['msg_id'] as String;
      final before = h.engine.state.lastMessage;
      await h.engine.handleInboundFrame(<String, dynamic>{
        'type': NotificationMirrorFrames.list,
        'ack': true,
        'accepted': true,
        'reply_to': stateMsgId,
        'ack_for': stateMsgId,
      });
      expect(h.engine.state.lastMessage, before);
    });
  });

  group('control ack (read / dismiss)', () {
    test('read control cancels keys and replies notification:ack with reply_to', () async {
      final h = _Harness();
      h.enableReady();
      await h.engine.handlePending(<Map<String, Object?>>[h.item('k1'), h.item('k2')]);

      await h.engine.handleInboundFrame(<String, dynamic>{
        'type': NotificationMirrorFrames.read,
        'msg_id': 'pc-read-1',
        'keys': <String>['k1'],
        'timestamp': h.nowMs,
      });

      expect(h.nativeCancels, hasLength(1));
      expect(h.nativeCancels.single['keys'], <String>['k1']);
      expect(h.nativeCancels.single['all'], isFalse);

      final ack = h.acks.single;
      expect(ack['type'], 'notification:ack');
      expect(ack['reply_to'], 'pc-read-1');
      expect(ack['action'], 'read');
      expect(ack['status'], 'ok');
      expect(ack['canceled'], 1);
      expect(h.engine.pendingCount, 1);
      expect(h.engine.state.noticeText, contains('已处理电脑端已读请求'));

      expect(h.controlResults, hasLength(1));
      expect(h.controlResults.single['type'], 'notificationControlResult');
      expect(h.controlResults.single['ok'], isTrue);

      // Remote reply is explicitly out of scope this round.
      expect(
        h.sent.where((f) => f['type']?.toString().contains('reply') == true),
        isEmpty,
      );
    });

    test('dismiss control reports failed listener honestly', () async {
      final h = _Harness();
      h.cancelResult = <String, dynamic>{
        'ok': false,
        'code': 'listener_disconnected',
        'canceled': 0,
        'message': '通知监听未连接',
      };
      h.enableReady();
      await h.engine.handleInboundFrame(<String, dynamic>{
        'type': NotificationMirrorFrames.dismiss,
        'msg_id': 'pc-dismiss-1',
        'all': true,
      });
      final ack = h.acks.single;
      expect(ack['action'], 'dismiss');
      expect(ack['status'], 'failed');
      expect(ack['code'], 'listener_disconnected');
      expect(h.nativeCancels.single['all'], isTrue);
      expect(h.engine.state.noticeText, contains('listener_disconnected'));
    });

    test('generic notification:control carries action', () async {
      final h = _Harness();
      h.enableReady();
      await h.engine.handleInboundFrame(<String, dynamic>{
        'type': NotificationMirrorFrames.control,
        'action': 'dismiss',
        'msg_id': 'pc-ctrl-1',
        'ids': <String>['k1'],
      });
      final ack = h.acks.single;
      expect(ack['action'], 'dismiss');
      expect(ack['reply_to'], 'pc-ctrl-1');
    });
  });

  group('disable stops and reports enabled=false', () {
    test('turning off stops sending, clears queue and sends state enabled=false', () async {
      final h = _Harness();
      h.enableReady();
      await h.engine.handlePending(<Map<String, Object?>>[h.item('k1')]);
      expect(h.lists, hasLength(1));

      h.engine.updateEnvironment(enabled: false);
      final state = h.states.last;
      expect(state['enabled'], isFalse);
      expect(h.engine.state.enabled, isFalse);
      expect(h.engine.state.noticeText, contains('已关闭'));

      await h.engine.handlePending(<Map<String, Object?>>[h.item('k2')]);
      expect(h.lists, hasLength(1));
      expect(h.engine.pendingCount, 0);
      expect(h.nativeAcks.any((ack) => ack['clearAll'] == true), isTrue);
    });
  });
}
