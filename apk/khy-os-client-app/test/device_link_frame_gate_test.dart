// Pre-auth gate tests for the device-link handshake (F-01).
//
// Covers: no `enroll:error` frame type; before auth only the whitelist is
// accepted; an enrollment failure matched by `reply_to` clears the ticket,
// stops the link and NEVER releases `auth`; only `enroll:ok` releases auth.
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';

Map<String, dynamic> _frame(String type, [Map<String, dynamic> extra = const {}]) => {
      'type': type,
      'protocol': 2,
      ...extra,
    };

void main() {
  group('pre-auth whitelist', () {
    test('unauthenticated command/session/file frames are ignored', () {
      final gate = DeviceLinkHandshake();
      gate.resetForConnection();
      for (final type in <String>[
        DeviceLinkFrames.command,
        DeviceLinkFrames.sessionJoin,
        DeviceLinkFrames.fileManifest,
        DeviceLinkFrames.fileChunk,
        DeviceLinkFrames.auth, // we never accept our own frame as inbound
        DeviceLinkFrames.ping,
      ]) {
        expect(
          gate.inspect(_frame(type)).action,
          HandshakeAction.ignore,
          reason: '$type 不应在未鉴权时被处理',
        );
        expect(gate.authed, isFalse);
      }
    });

    test('allow-listed frames are processed before auth', () {
      final gate = DeviceLinkHandshake();
      expect(gate.inspect(_frame(DeviceLinkFrames.pong)).action, HandshakeAction.pong);
      expect(gate.inspect(_frame(DeviceLinkFrames.authError, {'code': 'payload_mismatch'})).action,
          HandshakeAction.authError);
      expect(gate.authed, isFalse);
      expect(gate.inspect(_frame(DeviceLinkFrames.authOk)).action, HandshakeAction.authOk);
      expect(gate.authed, isTrue);
    });
  });

  group('no enroll:error and failure never sends auth', () {
    test('enroll:error is not a frame type and is ignored even mid-enroll', () {
      expect(DeviceLinkFrames.all, isNot(contains('enroll:error')));
      expect(DeviceLinkFrames.preAuthWhitelist, isNot(contains('enroll:error')));
      final gate = DeviceLinkHandshake();
      gate.beginEnroll('enroll-1');
      final decision = gate.inspect(_frame('enroll:error', {'code': 'PAIR_TICKET_EXPIRED'}));
      expect(decision.action, HandshakeAction.ignore);
      expect(decision.sendAuth, isFalse);
      expect(decision.clearTicket, isFalse);
      expect(gate.waitingEnrollOk, isTrue);
    });

    test('a matching unified error clears the ticket, stops the link, no auth', () {
      final gate = DeviceLinkHandshake();
      gate.beginEnroll('enroll-42');
      final decision = gate.inspect(_frame(DeviceLinkFrames.error, {
        'msg_id': 'srv-1',
        'reply_to': 'enroll-42',
        'code': DeviceLinkErrorCodes.pairTicketExpired,
        'message': '配对票据已过期',
      }));
      expect(decision.action, HandshakeAction.enrollFailed);
      expect(decision.clearTicket, isTrue);
      expect(decision.stopLink, isTrue);
      expect(decision.sendAuth, isFalse);
      expect(decision.code, DeviceLinkErrorCodes.pairTicketExpired);
      expect(gate.authed, isFalse);
      expect(gate.enrollFailed, isTrue);
      expect(gate.waitingEnrollOk, isFalse);
    });

    test('a mismatched error reply_to does not fail or release auth', () {
      final gate = DeviceLinkHandshake();
      gate.beginEnroll('enroll-42');
      final decision = gate.inspect(_frame(DeviceLinkFrames.error, {
        'reply_to': 'enroll-other',
        'code': 'BAD_REQUEST',
      }));
      expect(decision.action, HandshakeAction.ignore);
      expect(decision.sendAuth, isFalse);
      expect(decision.clearTicket, isFalse);
      expect(gate.enrollFailed, isFalse);
      expect(gate.waitingEnrollOk, isTrue);
      expect(gate.authed, isFalse);
    });

    test('an error without reply_to is ignored during enrollment', () {
      final gate = DeviceLinkHandshake();
      gate.beginEnroll('enroll-42');
      final decision = gate.inspect(_frame(DeviceLinkFrames.error, {'code': 'BAD_REQUEST'}));
      expect(decision.action, HandshakeAction.ignore);
      expect(decision.sendAuth, isFalse);
      expect(gate.authed, isFalse);
    });

    test('matches camelCase replyTo for the pending enroll request', () {
      final gate = DeviceLinkHandshake();
      gate.beginEnroll('enroll-99');
      final decision = gate.inspect(_frame(DeviceLinkFrames.error, {
        'replyTo': 'enroll-99',
        'code': DeviceLinkErrorCodes.signatureInvalid,
        'message': '登记签名校验失败',
      }));
      expect(decision.action, HandshakeAction.enrollFailed);
      expect(decision.clearTicket, isTrue);
      expect(decision.stopLink, isTrue);
      expect(decision.sendAuth, isFalse);
      expect(decision.code, DeviceLinkErrorCodes.signatureInvalid);
      expect(gate.authed, isFalse);
    });

    test('an unmatched error after enroll ok never triggers auth by itself', () {
      final gate = DeviceLinkHandshake();
      gate.beginEnroll('enroll-7');
      final ok = gate.inspect(_frame(DeviceLinkFrames.enrollOk, {'reply_to': 'enroll-7'}));
      expect(ok.sendAuth, isTrue);
      expect(gate.authed, isFalse);
      final err = gate.inspect(_frame(DeviceLinkFrames.error, {
        'reply_to': 'enroll-other',
        'code': 'BAD_REQUEST',
      }));
      expect(err.action, HandshakeAction.ignore);
      expect(err.sendAuth, isFalse);
      expect(gate.authed, isFalse);
    });

    test('enroll:ok releases auth and consumes the ticket, still not authed yet', () {
      final gate = DeviceLinkHandshake();
      gate.beginEnroll('enroll-42');
      final decision = gate.inspect(_frame(DeviceLinkFrames.enrollOk, {
        'msg_id': 'enroll-42',
        'deviceId': 'd8e32686bbefd39f',
        'userId': 0,
      }));
      expect(decision.action, HandshakeAction.enrollOk);
      expect(decision.sendAuth, isTrue);
      expect(decision.clearTicket, isTrue);
      expect(decision.stopLink, isFalse);
      expect(gate.waitingEnrollOk, isFalse);
      expect(gate.authed, isFalse, reason: 'enroll:ok 不等于 auth:ok，仍需 auth 帧验证');
    });

    test('enroll:ok without a pending enroll request is ignored', () {
      final gate = DeviceLinkHandshake();
      expect(gate.inspect(_frame(DeviceLinkFrames.enrollOk)).action, HandshakeAction.ignore);
      expect(gate.authed, isFalse);
    });

    test('after auth:ok authenticated frames are processed; auth:error revokes', () {
      final gate = DeviceLinkHandshake();
      gate.beginEnroll('enroll-1');
      gate.inspect(_frame(DeviceLinkFrames.enrollOk));
      gate.inspect(_frame(DeviceLinkFrames.authOk));
      expect(gate.authed, isTrue);
      expect(
        gate.inspect(_frame(DeviceLinkFrames.command, {'command': 'remote:event'})).action,
        HandshakeAction.process,
      );
      expect(
        gate.inspect(_frame(DeviceLinkFrames.fileChunk)).action,
        HandshakeAction.process,
      );
      final err = gate.inspect(_frame(DeviceLinkFrames.authError, {'code': 'nonce_replay'}));
      expect(err.action, HandshakeAction.authError);
      expect(err.code, 'nonce_replay');
      expect(gate.authed, isFalse);
    });
  });
}
