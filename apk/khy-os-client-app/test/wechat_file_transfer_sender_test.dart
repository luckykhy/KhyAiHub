import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/wechat_display_session.dart';
import 'package:khy_os_client/core/services/wechat_ui_gateway.dart';
import 'package:khy_os_client/core/wechat/wechat_file_transfer_sender.dart';
import 'package:khy_os_client/core/wechat/wechat_visual_fallback.dart';

Map<String, Object?> node(
  String id,
  String label, {
  bool clickable = false,
  bool editable = false,
  int left = 0,
  int top = 0,
  int right = 200,
  int bottom = 80,
  bool enabled = true,
  bool visible = true,
}) => {
  'nodeId': id,
  'parentNodeId': 'root',
  'text': label,
  'contentDescription': '',
  'viewIdResourceName': '',
  'className': 'TextView',
  'bounds': {'left': left, 'top': top, 'right': right, 'bottom': bottom},
  'editable': editable,
  'clickable': clickable,
  'enabled': enabled,
  'visibleToUser': visible,
  'focused': false,
  'fingerprint': 'fp-$id',
};

WechatUiSnapshot makeSnapshot(
  List<Map<String, Object?>> nodes, {
  String package = 'com.tencent.mm',
  int generation = 1,
  bool active = true,
  bool focused = true,
  int displayId = 42,
}) => WechatUiSnapshot.fromMap({
  'success': true,
  'code': 'ok',
  'packageName': package,
  'windowId': 11,
  'generation': generation,
  'capturedAtMs': 1,
  'windowActive': active,
  'windowFocused': focused,
  'nodes': nodes,
  'screenWidth': 1080,
  'screenHeight': 1920,
  'displayId': displayId,
});

WechatUiSnapshot home() => makeSnapshot([
  node('row', '文件传输助手', clickable: true, top: 200, bottom: 280),
]);

WechatUiSnapshot chat({
  String draft = '',
  bool withBubble = false,
  String bubble = '',
}) => makeSnapshot([
  node('title', '文件传输助手', top: 20, bottom: 70),
  if (withBubble)
    node('old-bubble', bubble, left: 500, top: 100, bottom: 160, right: 1000),
  node('composer', draft, editable: true, left: 20, top: 1600, bottom: 1700),
  node(
    'send',
    '发送',
    clickable: true,
    left: 700,
    top: 1600,
    bottom: 1700,
    right: 1000,
  ),
]);

Map<String, Object?> _nodeMap(WechatUiNode n) => {
  'nodeId': n.nodeId,
  'parentNodeId': n.parentNodeId,
  'text': n.text,
  'contentDescription': n.contentDescription,
  'viewIdResourceName': n.viewIdResourceName,
  'className': n.className,
  'bounds': {
    'left': n.bounds.left,
    'top': n.bounds.top,
    'right': n.bounds.right,
    'bottom': n.bounds.bottom,
  },
  'editable': n.editable,
  'clickable': n.clickable,
  'enabled': n.enabled,
  'visibleToUser': n.visibleToUser,
  'focused': n.focused,
  'fingerprint': n.fingerprint,
};

class FakeGateway implements WechatUiGateway {
  FakeGateway({this.alreadyInChat = false});

  bool alreadyInChat;
  bool sent = false;
  bool changeComposerOnFocus = false;
  bool keepComposer = false;
  bool keepOldBubbleOnly = false;
  bool postDispatchThrow = false;
  bool malformed = false;
  bool inputReadbackMismatch = false;
  bool nativeVerified = true;
  int displayId = -1;
  final List<int?> displayCalls = [];
  bool displayLostAfterDispatch = false;
  String? packageOverride;
  bool? activeOverride;
  bool? focusedOverride;
  List<Map<String, Object?>> extraRecipients = [];
  bool titleMismatch = false;
  bool omitSend = false;
  bool ambiguousSend = false;
  int sendClicks = 0;
  int composerClicks = 0;
  int recipientClicks = 0;
  int snapshotCalls = 0;
  int textCalls = 0;
  String? inputText;
  Completer<void>? inputGate;
  Completer<void>? inputStarted;

  @override
  Future<WechatUiSnapshot> snapshot() async {
    snapshotCalls++;
    displayCalls.add(displayId);
    if (displayLostAfterDispatch && sent) {
      return WechatUiSnapshot.fromMap({
        'success': false,
        'code': 'display_lost',
        'message': '后台显示已丢失',
        'displayId': displayId,
      });
    }
    if (malformed) {
      return WechatUiSnapshot.fromMap({'success': true, 'nodes': 'invalid'});
    }
    if (postDispatchThrow && sent) throw StateError('window disappeared');
    final current = alreadyInChat ? chat(draft: _draft) : home();
    final nodes = <Map<String, Object?>>[
      ...current.nodes.map(_nodeMap),
      ...extraRecipients,
    ];
    if (titleMismatch && alreadyInChat) {
      final title = nodes.firstWhere((n) => n['nodeId'] == 'title');
      title['text'] = '别的会话';
    }
    if (omitSend && alreadyInChat) {
      nodes.removeWhere((n) => n['nodeId'] == 'send');
    }
    if (ambiguousSend && alreadyInChat) {
      nodes.add(
        node(
          'send-2',
          '发送',
          clickable: true,
          left: 710,
          top: 1600,
          bottom: 1700,
          right: 1000,
        ),
      );
    }
    if (keepOldBubbleOnly && alreadyInChat && sent) {
      nodes.add(
        node(
          'old-bubble',
          _draft,
          left: 500,
          top: 100,
          bottom: 160,
          right: 1000,
        ),
      );
    }
    if (alreadyInChat && sent && !keepOldBubbleOnly) {
      nodes.add(
        node(
          'new-bubble',
          _draft.isEmpty ? inputText ?? '' : _draft,
          left: 500,
          top: 100,
          bottom: 160,
          right: 1000,
        ),
      );
    }
    return makeSnapshot(
      nodes,
      package: packageOverride ?? 'com.tencent.mm',
      active: activeOverride ?? true,
      focused: focusedOverride ?? true,
      generation: changeComposerOnFocus && composerClicks > 0 ? 2 : 1,
    );
  }

  String _draft = '';

  @override
  Future<WechatUiResult> setTextAndReadback({
    required int generation,
    required int windowId,
    required String packageName,
    required String nodeId,
    required String fingerprint,
    required String text,
    required int timeoutMs,
  }) async {
    displayCalls.add(displayId);
    textCalls++;
    inputText = text;
    if (inputGate != null) {
      inputStarted?.complete();
      await inputGate!.future;
    }
    _draft = inputReadbackMismatch ? '$text!' : text;
    return WechatUiResult.fromMap({
      'success': nativeVerified,
      'code': 'ok',
      'accepted': true,
      'verified': nativeVerified && !inputReadbackMismatch,
      'observedText': _draft,
      'dispatchMayHaveOccurred': false,
    });
  }

  @override
  Future<WechatUiResult> clickNode({
    required int generation,
    required int windowId,
    required String packageName,
    required String nodeId,
    required String fingerprint,
  }) async {
    displayCalls.add(displayId);
    if (nodeId == 'row') {
      recipientClicks++;
      alreadyInChat = true;
    }
    if (nodeId == 'composer') composerClicks++;
    if (nodeId == 'send') {
      sendClicks++;
      sent = true;
      if (!keepComposer) _draft = '';
    }
    return WechatUiResult.fromMap({
      'success': true,
      'code': 'ok',
      'accepted': true,
      'dispatchMayHaveOccurred': nodeId == 'send',
    });
  }
}

class FakeClock {
  FakeClock();
  DateTime now = DateTime(2026, 12, 1);
  DateTime call() => now;
  Future<void> sleep(Duration duration) async {
    now = now.add(duration);
    await Future<void>.value();
  }
}

class FakeDisplaySession implements WechatDisplaySession {
  int acquireCalls = 0;
  int releaseCalls = 0;
  bool failAcquire = false;
  bool failRelease = false;
  void Function()? onAcquire;

  static const handle = WechatDisplayHandle(
    token: 'lease-token',
    displayId: 42,
    width: 1080,
    height: 1920,
    dpi: 420,
  );

  @override
  Future<WechatDisplayHandle> acquire(
    String packageName, {
    String? component,
  }) async {
    acquireCalls++;
    onAcquire?.call();
    if (failAcquire) {
      throw const WechatDisplayException('display_unavailable', '没有后台显示');
    }
    return handle;
  }

  @override
  Future<void> release(WechatDisplayHandle handle) async {
    releaseCalls++;
    if (failRelease) throw StateError('release reply lost');
  }

  @override
  Future<List<Map<String, dynamic>>> status() async => const [];
}

WechatFileTransferSender makeSender(
  FakeGateway gateway,
  FakeClock clock, {
  FakeDisplaySession? displaySession,
  WechatVisualFallback? visualFallback,
  void Function(String)? onStage,
  WechatBridgeSend? bridgeSend,
  int attempts = 3,
}) => WechatFileTransferSender(
  displaySession: displaySession ?? FakeDisplaySession(),
  gatewayFactory: (display) {
    gateway.displayId = display.displayId;
    return gateway;
  },
  visualFallbackFactory: (display) =>
      visualFallback ?? WechatVisualFallback(displayId: display.displayId),
  onStage: onStage,
  bridgeSend: bridgeSend,
  clock: clock.call,
  sleep: clock.sleep,
  actionTimeoutMs: 1000,
  verificationAttempts: attempts,
  verificationIntervalMs: 10,
);

void main() {
  late FakeGateway gateway;
  late FakeClock clock;

  setUp(() {
    gateway = FakeGateway();
    clock = FakeClock();
  });

  test(
    'happy path opens, selects recipient, reads back, sends and verifies once',
    () async {
      final receipt = await makeSender(gateway, clock).send(' 你好\n ');
      expect(
        receipt.state,
        WechatSendState.verified,
        reason: '${receipt.code}: ${receipt.message}',
      );
      expect(receipt.success, isTrue);
      expect(receipt.dispatch, isTrue);
      expect(receipt.mayHaveOccurred, isTrue);
      expect(receipt.retryable, isFalse);
      expect(receipt.verification.newBubble, isTrue);
      expect(gateway.recipientClicks, 1);
      expect(gateway.composerClicks, 1);
      expect(gateway.textCalls, 1);
      expect(gateway.inputText, ' 你好\n ');
      expect(gateway.sendClicks, 1);
    },
  );

  test('already in correct conversation skips recipient click', () async {
    gateway.alreadyInChat = true;
    final receipt = await makeSender(gateway, clock).send('hi');
    expect(receipt.success, isTrue);
    expect(gateway.recipientClicks, 0);
  });

  test('focus changes node and fresh snapshot uses new generation', () async {
    gateway.alreadyInChat = true;
    gateway.changeComposerOnFocus = true;
    final receipt = await makeSender(gateway, clock).send('hi');
    expect(receipt.success, isTrue);
  });

  test('wrong and unknown package fail before mutation', () async {
    gateway.packageOverride = 'com.other';
    var receipt = await makeSender(gateway, clock).send('hi');
    expect(receipt.code, 'wrong_package');
    gateway.packageOverride = '';
    receipt = await makeSender(gateway, clock).send('hi');
    expect(receipt.state, WechatSendState.failed);
    expect(gateway.sendClicks, 0);
  });

  test('inactive or unfocused window times out without clicking', () async {
    gateway.activeOverride = false;
    var receipt = await makeSender(gateway, clock).send('hi');
    expect(receipt.code, 'foreground_timeout');
    gateway.activeOverride = true;
    gateway.focusedOverride = false;
    receipt = await makeSender(gateway, clock).send('hi');
    expect(receipt.code, 'foreground_timeout');
    expect(gateway.recipientClicks, 0);
  });

  test('recipient missing, substring and ambiguous are refused', () async {
    gateway.extraRecipients = [];
    gateway.malformed = false;
    gateway.packageOverride = 'com.tencent.mm';
    // Hide the real row by using an empty recipient list in a custom snapshot.
    final missing = _MissingRecipientGateway();
    var receipt = await makeSender(missing, clock).send('hi');
    expect(receipt.code, 'recipient_not_found');
    gateway.extraRecipients = [node('row-2', '文件传输助手', clickable: true)];
    receipt = await makeSender(gateway, clock).send('hi');
    expect(receipt.code, 'recipient_ambiguous');
    expect(gateway.recipientClicks, 0);
  });

  test('title mismatch after recipient click fails', () async {
    final mismatch = _TitleMismatchAfterRowGateway();
    final receipt = await makeSender(mismatch, clock).send('hi');
    expect(receipt.code, 'title_mismatch');
    expect(mismatch.sendClicks, 0);
  });

  test('non-empty draft is never overwritten', () async {
    gateway.alreadyInChat = true;
    final draftGateway = _DraftGateway('保留的草稿');
    final receipt = await makeSender(draftGateway, clock).send('new');
    expect(receipt.code, 'draft_not_empty');
    expect(draftGateway.textCalls, 0);
    expect(draftGateway.sendClicks, 0);
  });

  test('readback mismatch never clicks send', () async {
    gateway.alreadyInChat = true;
    gateway.inputReadbackMismatch = true;
    final receipt = await makeSender(gateway, clock).send('hi');
    expect(receipt.code, 'readback_mismatch');
    expect(gateway.textCalls, 1);
    expect(gateway.sendClicks, 0);
  });

  test('send control missing or ambiguous is refused', () async {
    gateway.alreadyInChat = true;
    gateway.omitSend = true;
    var receipt = await makeSender(gateway, clock).send('hi');
    expect(receipt.code, 'send_not_found');
    gateway.omitSend = false;
    final ambiguousGateway = FakeGateway(alreadyInChat: true)
      ..ambiguousSend = true;
    receipt = await makeSender(ambiguousGateway, clock).send('hi');
    expect(receipt.code, 'send_ambiguous');
    expect(ambiguousGateway.sendClicks, 0);
  });

  test('old identical bubble and non-cleared composer cannot verify', () async {
    gateway.alreadyInChat = true;
    gateway.keepComposer = true;
    final receipt = await makeSender(gateway, clock).send('hi');
    expect(receipt.state, WechatSendState.unknown);
    expect(receipt.code, 'verification_timeout');
    expect(receipt.retryable, isFalse);
    expect(gateway.sendClicks, 1);
  });

  test('old identical bubble alone is not a new delivery', () async {
    final old = _OldBubbleGateway();
    final receipt = await makeSender(old, clock).send('hi');
    expect(
      receipt.state,
      WechatSendState.unknown,
      reason: '${receipt.code}: ${receipt.message}',
    );
    expect(old.sendClicks, 1);
  });

  test(
    'post-dispatch exception and lost window are unknown and duplicate blocked',
    () async {
      gateway.alreadyInChat = true;
      gateway.postDispatchThrow = true;
      final sender = makeSender(gateway, clock);
      var receipt = await sender.send('hi');
      expect(receipt.state, WechatSendState.unknown);
      expect(receipt.mayHaveOccurred, isTrue);
      final calls = gateway.snapshotCalls;
      receipt = await sender.send('hi');
      expect(receipt.code, 'duplicate_blocked');
      expect(gateway.snapshotCalls, calls);
    },
  );

  test('post-dispatch timeout is unknown and never retried', () async {
    gateway.alreadyInChat = true;
    gateway.keepComposer = true;
    final sender = makeSender(gateway, clock);
    final receipt = await sender.send('hi');
    expect(receipt.state, WechatSendState.unknown);
    expect(gateway.sendClicks, 1);
    expect((await sender.send('hi')).code, 'duplicate_blocked');
    expect(gateway.sendClicks, 1);
  });

  test('single-flight blocks a second sender across instances', () async {
    gateway.alreadyInChat = true;
    gateway.inputGate = Completer<void>();
    gateway.inputStarted = Completer<void>();
    final first = makeSender(gateway, clock);
    final second = makeSender(gateway, clock);
    final pending = first.send('one');
    await gateway.inputStarted!.future;
    final busy = await second.send('two');
    try {
      expect(busy.code, 'task_busy');
    } finally {
      gateway.inputGate!.complete();
    }
    expect((await pending).success, isTrue);
  });

  test('explicit beginTask and endTask expose the same gate', () async {
    final first = makeSender(gateway, clock);
    expect(first.beginTask(), isTrue);
    expect(first.beginTask(), isFalse);
    first.endTask();
    expect(first.beginTask(), isTrue);
    first.endTask();
  });

  test('invalid body and malformed snapshot fail without sending', () async {
    final sender = makeSender(gateway, clock);
    expect((await sender.send('')).code, 'invalid_body');
    expect((await sender.send('x' * 2001)).code, 'invalid_body');
    gateway.malformed = true;
    expect((await sender.send('hi')).state, WechatSendState.failed);
    expect(gateway.sendClicks, 0);
  });

  test(
    'native accepted but unverified still uses exact Dart readback',
    () async {
      gateway.alreadyInChat = true;
      gateway.nativeVerified = false;
      final receipt = await makeSender(gateway, clock).send('hi');
      expect(receipt.success, isTrue);
      expect(gateway.sendClicks, 1);
    },
  );

  test(
    'explicit task owns gate and duplicate resets only for next task',
    () async {
      gateway.alreadyInChat = true;
      final sender = makeSender(gateway, clock);
      expect(sender.beginTask(), isTrue);
      expect((await sender.send('hi')).success, isTrue);
      expect((await sender.send('hi')).code, 'duplicate_blocked');
      expect(gateway.sendClicks, 1);
      sender.endTask();
      gateway.sent = false;
      expect(sender.beginTask(), isTrue);
      expect(sender.currentReceipt, isNull);
      expect((await sender.send('hi')).success, isTrue);
      expect(gateway.sendClicks, 2);
      sender.endTask();
    },
  );

  test(
    'launch transition away from WeChat is polled, not failed immediately',
    () async {
      final transition = _TransitionGateway();
      final receipt = await makeSender(transition, clock).send('hi');
      expect(receipt.success, isTrue);
      expect(transition.awaySnapshots, greaterThan(0));
    },
  );

  test('clickable ancestor resolves recipient and send labels', () async {
    final ancestors = _AncestorGateway();
    final receipt = await makeSender(ancestors, clock).send('hi');
    expect(receipt.success, isTrue);
    expect(ancestors.recipientClicks, 1);
    expect(ancestors.sendClicks, 1);
  });

  test('incoming left bubble cannot verify an outgoing send', () async {
    final incoming = _IncomingBubbleGateway();
    final receipt = await makeSender(incoming, clock).send('hi');
    expect(receipt.state, WechatSendState.unknown);
    expect(incoming.sendClicks, 1);
  });

  test(
    'empty accessibility tree uses the display-bound visual fallback',
    () async {
      final visual = _FakeVisualFallback(displayId: 42);
      final displaySession = FakeDisplaySession();
      final sender = WechatFileTransferSender(
        displaySession: displaySession,
        gatewayFactory: (_) => _MissingRecipientGateway(),
        visualFallbackFactory: (display) {
          expect(display.displayId, 42);
          return visual;
        },
        sleep: (_) async {},
      );
      final receipt = await sender.send('hello');
      expect(receipt.state, WechatSendState.verified);
      expect(receipt.code, 'visual_verified');
      expect(visual.calls, 1);
      expect(visual.displayId, 42);
      expect(displaySession.releaseCalls, 1);
    },
  );

  test('bridge atomic tool success bypasses the legacy display path', () async {
    final displaySession = FakeDisplaySession();
    final receipt = await makeSender(
      gateway,
      clock,
      displaySession: displaySession,
      bridgeSend: (_) async {
        return {
          'result': {'ok': true, 'code': 'send_verified'},
        };
      },
    ).send('hi');
    expect(receipt.success, isTrue);
    expect(receipt.code, 'send_verified');
    expect(displaySession.acquireCalls, 0);
    expect(gateway.snapshotCalls, 0);
  });

  test('bridge pre-dispatch failure falls back to the display path', () async {
    gateway.alreadyInChat = true;
    final displaySession = FakeDisplaySession();
    final receipt = await makeSender(
      gateway,
      clock,
      displaySession: displaySession,
      bridgeSend: (_) async {
        return {
          'result': {
            'ok': false,
            'stage': 'search',
            'code': 'no_search_entry',
            'hint': 'no search entry',
          },
        };
      },
    ).send('hi');
    expect(receipt.success, isTrue);
    expect(displaySession.acquireCalls, 1);
  });

  test('bridge post-dispatch failure never falls back or retries', () async {
    final displaySession = FakeDisplaySession();
    final receipt = await makeSender(
      gateway,
      clock,
      displaySession: displaySession,
      bridgeSend: (_) async {
        return {
          'result': {
            'ok': false,
            'stage': 'verify',
            'code': 'send_not_confirmed',
            'hint': 'not confirmed',
          },
        };
      },
    ).send('hi');
    expect(receipt.state, WechatSendState.unknown);
    expect(receipt.code, 'send_not_confirmed');
    expect(receipt.retryable, isFalse);
    expect(displaySession.acquireCalls, 0);
    expect(gateway.sendClicks, 0);
  });

  test(
    'display acquire failure falls back to the foreground path',
    () async {
      TestWidgetsFlutterBinding.ensureInitialized();
      const channel = MethodChannel('com.khyos.khy_os_client/device');
      final methods = <String>[];
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            methods.add(call.method);
            if (call.method == 'openApp') return {'success': true};
            throw StateError('unexpected channel call: ${call.method}');
          });
      addTearDown(() {
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
            .setMockMethodCallHandler(channel, null);
      });
      final foregroundGateway = _ForegroundMissingGateway();
      final visual = _FakeVisualFallback(displayId: 0);
      final displaySession = FakeDisplaySession()..failAcquire = true;
      final receipt = await makeSender(
        foregroundGateway,
        clock,
        displaySession: displaySession,
        visualFallback: visual,
      ).send('hi');
      expect(receipt.success, isTrue);
      expect(receipt.code, 'visual_verified');
      expect(receipt.dispatch, isTrue);
      expect(visual.calls, 1);
      expect(methods, ['openApp']);
      expect(displaySession.releaseCalls, 0);
    },
  );

  test(
    'acquire precedes every UI call and release happens exactly once',
    () async {
      gateway.alreadyInChat = true;
      final displaySession = FakeDisplaySession();
      final stages = <String>[];
      displaySession.onAcquire = () {
        expect(gateway.snapshotCalls, 0);
        stages.add('acquire');
      };
      final receipt = await makeSender(
        gateway,
        clock,
        displaySession: displaySession,
        onStage: stages.add,
      ).send('hi');
      expect(receipt.success, isTrue);
      expect(stages, [
        'acquiring_display',
        'acquire',
        'releasing_display',
        'released_display',
      ]);
      expect(displaySession.acquireCalls, 1);
      expect(displaySession.releaseCalls, 1);
      expect(gateway.displayCalls, isNotEmpty);
      expect(gateway.displayCalls, everyElement(42));
    },
  );

  test('release failure cannot overwrite a verified receipt', () async {
    gateway.alreadyInChat = true;
    final displaySession = FakeDisplaySession()..failRelease = true;
    final receipt = await makeSender(
      gateway,
      clock,
      displaySession: displaySession,
    ).send('hi');
    expect(receipt.success, isTrue);
    expect(receipt.code, 'verified');
    expect(displaySession.releaseCalls, 1);
  });

  test('display loss after dispatch is unknown and never replayed', () async {
    gateway.alreadyInChat = true;
    gateway.displayLostAfterDispatch = true;
    final displaySession = FakeDisplaySession();
    final sender = makeSender(gateway, clock, displaySession: displaySession);
    final receipt = await sender.send('hi');
    expect(receipt.state, WechatSendState.unknown);
    expect(receipt.mayHaveOccurred, isTrue);
    expect(receipt.retryable, isFalse);
    expect((await sender.send('hi')).code, 'duplicate_blocked');
    expect(gateway.sendClicks, 1);
    expect(displaySession.releaseCalls, 1);
  });

  test('production display path never invokes physical openApp', () async {
    TestWidgetsFlutterBinding.ensureInitialized();
    const channel = MethodChannel('com.khyos.khy_os_client/device');
    final methods = <String>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          methods.add(call.method);
          switch (call.method) {
            case 'taskDisplayStatus':
              return {'success': true, 'leases': []};
            case 'taskDisplayAcquire':
              return {
                'success': true,
                'token': 'lease-token',
                'displayId': 42,
                'width': 1080,
                'height': 1920,
                'dpi': 420,
                'ownFocus': true,
              };
            case 'taskDisplayRelease':
              return {'success': true};
            default:
              throw StateError(
                'unexpected physical/UI channel call: ${call.method}',
              );
          }
        });
    addTearDown(() {
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, null);
    });
    gateway.alreadyInChat = true;
    final sender = WechatFileTransferSender(
      displaySession: DeviceWechatDisplaySession(),
      gatewayFactory: (_) => gateway,
      visualFallbackFactory: (_) => WechatVisualFallback(displayId: 42),
      sleep: (_) async {},
    );
    final receipt = await sender.send('hi');
    expect(receipt.success, isTrue);
    expect(methods, [
      'taskDisplayStatus',
      'taskDisplayAcquire',
      'taskDisplayRelease',
    ]);
    expect(methods, isNot(contains('openApp')));
  });
}

class _FakeVisualFallback extends WechatVisualFallback {
  _FakeVisualFallback({required super.displayId});

  int calls = 0;

  @override
  Future<WechatVisualResult> send(String body) async {
    calls++;
    return const WechatVisualResult(
      state: WechatVisualState.verified,
      code: 'visual_verified',
      message: 'visual sent',
      dispatched: true,
    );
  }
}

class _MissingRecipientGateway extends FakeGateway {
  @override
  Future<WechatUiSnapshot> snapshot() async => makeSnapshot([]);
}

class _ForegroundMissingGateway extends FakeGateway {
  @override
  Future<WechatUiSnapshot> snapshot() async => makeSnapshot([], displayId: 0);
}

class _DraftGateway extends FakeGateway {
  _DraftGateway(this.draft);
  final String draft;

  @override
  Future<WechatUiSnapshot> snapshot() async => makeSnapshot([
    node('title', '文件传输助手', top: 20, bottom: 70),
    node('composer', draft, editable: true, left: 20, top: 1600, bottom: 1700),
    node(
      'send',
      '发送',
      clickable: true,
      left: 700,
      top: 1600,
      bottom: 1700,
      right: 1000,
    ),
  ]);

  @override
  Future<WechatUiResult> clickNode({
    required int generation,
    required int windowId,
    required String packageName,
    required String nodeId,
    required String fingerprint,
  }) async =>
      WechatUiResult.fromMap({'success': true, 'accepted': true, 'code': 'ok'});
}

class _TitleMismatchAfterRowGateway extends FakeGateway {
  @override
  Future<WechatUiResult> clickNode({
    required int generation,
    required int windowId,
    required String packageName,
    required String nodeId,
    required String fingerprint,
  }) async {
    if (nodeId == 'row') alreadyInChat = true;
    return super.clickNode(
      generation: generation,
      windowId: windowId,
      packageName: packageName,
      nodeId: nodeId,
      fingerprint: fingerprint,
    );
  }

  @override
  Future<WechatUiSnapshot> snapshot() async {
    if (!alreadyInChat) return super.snapshot();
    return makeSnapshot([
      node('title', '别的会话', top: 20, bottom: 70),
      node(
        'composer',
        _draft,
        editable: true,
        left: 20,
        top: 1600,
        bottom: 1700,
      ),
      node(
        'send',
        '发送',
        clickable: true,
        left: 700,
        top: 1600,
        bottom: 1700,
        right: 1000,
      ),
    ]);
  }
}

class _TransitionGateway extends FakeGateway {
  int awaySnapshots = 0;

  @override
  Future<WechatUiSnapshot> snapshot() async {
    if (awaySnapshots == 0) {
      awaySnapshots++;
      return makeSnapshot([], package: 'com.khyos.khy_os_client');
    }
    return super.snapshot();
  }
}

class _AncestorGateway extends FakeGateway {
  @override
  Future<WechatUiSnapshot> snapshot() async {
    if (!alreadyInChat) {
      return makeSnapshot([
        node('row-parent', '', clickable: true, top: 200, bottom: 280),
        node('row-child', '文件传输助手', top: 200, bottom: 280)
          ..['parentNodeId'] = 'row-parent',
      ]);
    }
    return makeSnapshot([
      node('title', '文件传输助手', top: 20, bottom: 70),
      node(
        'composer',
        _draft,
        editable: true,
        left: 20,
        top: 1600,
        bottom: 1700,
      ),
      node(
        'send-parent',
        '',
        clickable: true,
        left: 700,
        top: 1600,
        bottom: 1700,
        right: 1000,
      ),
      node('send-child', '发送', left: 700, top: 1600, bottom: 1700, right: 1000)
        ..['parentNodeId'] = 'send-parent',
      if (sent)
        node(
          'bubble',
          inputText ?? '',
          left: 500,
          top: 100,
          bottom: 160,
          right: 1000,
        ),
    ]);
  }

  @override
  Future<WechatUiResult> clickNode({
    required int generation,
    required int windowId,
    required String packageName,
    required String nodeId,
    required String fingerprint,
  }) async {
    if (nodeId == 'row-parent') {
      recipientClicks++;
      alreadyInChat = true;
    }
    if (nodeId == 'send-parent') {
      sendClicks++;
      sent = true;
      _draft = '';
    }
    return super.clickNode(
      generation: generation,
      windowId: windowId,
      packageName: packageName,
      nodeId: nodeId,
      fingerprint: fingerprint,
    );
  }
}

class _IncomingBubbleGateway extends FakeGateway {
  _IncomingBubbleGateway() {
    alreadyInChat = true;
  }

  @override
  Future<WechatUiSnapshot> snapshot() async => makeSnapshot([
    node('title', '文件传输助手', top: 20, bottom: 70),
    node(
      'composer',
      sent ? '' : _draft,
      editable: true,
      left: 20,
      top: 1600,
      bottom: 1700,
    ),
    node('incoming', _draft, left: 20, top: 100, bottom: 160, right: 500),
    node(
      'send',
      '发送',
      clickable: true,
      left: 700,
      top: 1600,
      bottom: 1700,
      right: 1000,
    ),
  ]);
}

class _OldBubbleGateway extends FakeGateway {
  _OldBubbleGateway() {
    alreadyInChat = true;
  }

  @override
  Future<WechatUiSnapshot> snapshot() async => makeSnapshot([
    node('title', '文件传输助手', top: 20, bottom: 70),
    node(
      'composer',
      sent ? '' : (inputText ?? ''),
      editable: true,
      left: 20,
      top: 1600,
      bottom: 1700,
    ),
    node('old-bubble', 'hi', left: 500, top: 100, bottom: 160, right: 1000),
    node(
      'send',
      '发送',
      clickable: true,
      left: 700,
      top: 1600,
      bottom: 1700,
      right: 1000,
    ),
  ]);
}
