/// Device-link protocol mirror for the Flutter client.
///
/// Single source of truth on the PC side:
///   * `core/runtime/substrate/platform/packages/core/src/contracts/device-link.js`
///   * `core/runtime/node/backend/src/constants/serviceDefaults.js`
///
/// The mobile side keeps one mirror here instead of scattering frame names,
/// ports and caps through UI screens: a contract test reads the JS files and
/// compares the values when they are present (see
/// `test/device_link_contract_test.dart`). Ports and limits are the mobile
/// copy of the PC defaults; when the PC default changes, change it here in
/// the same commit.
library;

import 'dart:convert';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';

import 'package:khy_os_client/core/services/bridge_link_tls.dart';

/// Bus protocol version shared by `auth`/`auth:ok` and message-center frames.
const int kDeviceLinkProtocolVersion = 2;

/// Frame type names. There is deliberately no `enroll:error`: every
/// enrollment failure travels on the unified `error` frame and is matched by
/// `reply_to` (see `DeviceLinkHandshake`).
abstract final class DeviceLinkFrames {
  static const String auth = 'auth';
  static const String authOk = 'auth:ok';
  static const String authError = 'auth:error';
  static const String ping = 'ping';
  static const String pong = 'pong';
  static const String enrollRequest = 'enroll:request';
  static const String enrollOk = 'enroll:ok';
  static const String sessionJoin = 'session:join';
  static const String sessionJoined = 'session:joined';
  static const String sessionLeave = 'session:leave';
  static const String sessionError = 'session:error';
  static const String command = 'command';
  static const String error = 'error';
  static const String remoteEvent = 'remote:event';

  // file sender frames
  static const String fileManifest = 'file:manifest';
  static const String fileOffer = 'file:offer';
  static const String fileChunk = 'file:chunk';
  static const String fileComplete = 'file:complete';
  static const String fileCancel = 'file:cancel';

  // file receiver frames
  static const String fileManifestAck = 'file:manifest:ack';
  static const String fileAccept = 'file:accept';
  static const String fileReject = 'file:reject';
  static const String fileAck = 'file:ack';
  static const String fileDone = 'file:done';

  // clipboard / notification families are dispatched by prefix; the exact
  // sub-type set is owned by the contract document.
  static const String filePrefix = 'file:';
  static const String clipboardPrefix = 'clipboard:';
  static const String notificationPrefix = 'notification:';
  static const String remotePrefix = 'remote:';
  static const String clipboardUpdate = 'clipboard:update';
  static const String clipboardAck = 'clipboard:ack';
  static const String notificationList = 'notification:list';
  static const String notificationRead = 'notification:read';
  static const String notificationDismiss = 'notification:dismiss';

  // F-07 screen streaming
  static const String screenStart = 'screen:start';
  static const String screenStop = 'screen:stop';
  static const String screenState = 'screen:state';
  static const String screenFrame = 'screen:frame';
  static const String screenAck = 'screen:ack';
  static const String screenPrefix = 'screen:';

  // F-08 PC reverse control
  static const String remoteControlStart = 'remote:control:start';
  static const String remoteControlStop = 'remote:control:stop';
  static const String remoteControlState = 'remote:control:state';
  static const String remoteInput = 'remote:input';
  static const String remoteInputAck = 'remote:input:ack';

  // F-10 terminal/session takeover
  static const String terminalSubscribe = 'terminal:subscribe';
  static const String terminalUnsubscribe = 'terminal:unsubscribe';
  static const String terminalOutput = 'terminal:output';
  static const String terminalState = 'terminal:state';
  static const String terminalInput = 'terminal:input';
  static const String terminalInterrupt = 'terminal:interrupt';
  static const String terminalPrefix = 'terminal:';

  // F-11 desktop mirroring
  static const String desktopStart = 'desktop:start';
  static const String desktopStop = 'desktop:stop';
  static const String desktopState = 'desktop:state';
  static const String desktopFrame = 'desktop:frame';
  static const String desktopFrameAck = 'desktop:frame:ack';
  static const String desktopInput = 'desktop:input';
  static const String desktopInputAck = 'desktop:input:ack';
  static const String desktopPrefix = 'desktop:';

  // F-12 sensitive data
  static const String dataQuery = 'data:query';
  static const String dataResult = 'data:result';
  static const String dataClear = 'data:clear';
  static const String dataState = 'data:state';
  static const String dataPrefix = 'data:';

  // ADR-0006 mobile project workspace control frames
  static const String devProjectSyncRequest = 'dev:project.sync.request';
  static const String devProjectSyncPlan = 'dev:project.sync.plan';
  static const String devProjectSyncPull = 'dev:project.sync.pull';
  static const String devProjectSyncCommit = 'dev:project.sync.commit';
  static const String devSessionLeaseRequest = 'dev:session.lease.request';
  static const String devSessionLeaseGrant = 'dev:session.lease.grant';
  static const String devSessionHandoff = 'dev:session.handoff';
  static const String devBuildRequest = 'dev:build.request';
  static const String devBuildEvent = 'dev:build.event';
  static const String devBuildResult = 'dev:build.result';
  static const String devPrefix = 'dev:';

  /// Pre-auth whitelist. Before `auth:ok` only authentication/handshake and
  /// keepalive frames are meaningful; `error` additionally needs a matching
  /// `reply_to` (checked by [DeviceLinkHandshake]).
  static const Set<String> preAuthWhitelist = {
    authOk,
    authError,
    enrollOk,
    pong,
    error,
  };

  /// Frozen frame name list. `enroll:error` is intentionally absent.
  static const Set<String> all = {
    auth,
    authOk,
    authError,
    ping,
    pong,
    enrollRequest,
    enrollOk,
    sessionJoin,
    sessionJoined,
    sessionLeave,
    sessionError,
    command,
    error,
    remoteEvent,
    fileManifest,
    fileManifestAck,
    fileOffer,
    fileAccept,
    fileReject,
    fileChunk,
    fileAck,
    fileComplete,
    fileDone,
    fileCancel,
    clipboardUpdate,
    clipboardAck,
    notificationList,
    notificationRead,
    notificationDismiss,
    screenStart,
    screenStop,
    screenState,
    screenFrame,
    screenAck,
    remoteControlStart,
    remoteControlStop,
    remoteControlState,
    remoteInput,
    remoteInputAck,
    terminalSubscribe,
    terminalUnsubscribe,
    terminalOutput,
    terminalState,
    terminalInput,
    terminalInterrupt,
    desktopStart,
    desktopStop,
    desktopState,
    desktopFrame,
    desktopFrameAck,
    desktopInput,
    desktopInputAck,
    dataQuery,
    dataResult,
    dataClear,
    dataState,
    devProjectSyncRequest,
    devProjectSyncPlan,
    devProjectSyncPull,
    devProjectSyncCommit,
    devSessionLeaseRequest,
    devSessionLeaseGrant,
    devSessionHandoff,
    devBuildRequest,
    devBuildEvent,
    devBuildResult,
  };
}

/// Sender/receiver roles per file frame (direction-neutral contract).
const Map<String, String> kFileFrameRoles = {
  'file:manifest': 'sender',
  'file:manifest:ack': 'receiver',
  'file:offer': 'sender',
  'file:accept': 'receiver',
  'file:reject': 'receiver',
  'file:chunk': 'sender',
  'file:ack': 'receiver',
  'file:complete': 'sender',
  'file:done': 'receiver',
  'file:cancel': 'sender',
};

/// Unified error codes from the contract (mirrors `ERROR_CODES` in JS).
abstract final class DeviceLinkErrorCodes {
  static const String invalidJson = 'INVALID_JSON';
  static const String protocolMismatch = 'PROTOCOL_MISMATCH';
  static const String unauthenticated = 'UNAUTHENTICATED';
  static const String forbidden = 'FORBIDDEN';
  static const String notFound = 'NOT_FOUND';
  static const String validationError = 'VALIDATION_ERROR';
  static const String internal = 'INTERNAL';
  static const String unknownType = 'UNKNOWN_TYPE';
  static const String featureUnsupported = 'FEATURE_UNSUPPORTED';
  static const String invalidState = 'INVALID_STATE';
  static const String idempotencyConflict = 'IDEMPOTENCY_CONFLICT';
  static const String pairWindowClosed = 'PAIR_WINDOW_CLOSED';
  static const String pairTicketInvalid = 'PAIR_TICKET_INVALID';
  static const String pairTicketExpired = 'PAIR_TICKET_EXPIRED';
  static const String signatureInvalid = 'SIGNATURE_INVALID';
  static const String encodingMismatch = 'ENCODING_MISMATCH';
  static const String deviceIdMismatch = 'DEVICE_ID_MISMATCH';
  static const String keyConflict = 'KEY_CONFLICT';
  static const String slotsFull = 'SLOTS_FULL';
  static const String transferForbidden = 'TRANSFER_FORBIDDEN';
  static const String manifestTooLarge = 'MANIFEST_TOO_LARGE';
  static const String fileManifestPageInvalid = 'FILE_MANIFEST_PAGE_INVALID';
  static const String deviceNotConnected = 'DEVICE_NOT_CONNECTED';
  static const String screenUnavailable = 'SCREEN_UNAVAILABLE';
  static const String screenPermissionDenied = 'SCREEN_PERMISSION_DENIED';
  static const String screenBusy = 'SCREEN_BUSY';
  static const String screenFrameTooLarge = 'SCREEN_FRAME_TOO_LARGE';
  static const String controlDisabled = 'CONTROL_DISABLED';
  static const String controlRateLimited = 'CONTROL_RATE_LIMITED';
  static const String controlForbidden = 'CONTROL_FORBIDDEN';
  static const String controlBadInput = 'CONTROL_BAD_INPUT';
  static const String terminalForbidden = 'TERMINAL_FORBIDDEN';
  static const String terminalNotFound = 'TERMINAL_NOT_FOUND';
  static const String desktopUnavailable = 'DESKTOP_UNAVAILABLE';
  static const String dataPermissionDenied = 'DATA_PERMISSION_DENIED';
  static const String dataKindUnsupported = 'DATA_KIND_UNSUPPORTED';
  static const String dataClearFailed = 'DATA_CLEAR_FAILED';

  // Transfer-level codes used by the file engine on both ends. They are
  // carried on `file:reject`, `file:error`-style unified `error` frames and
  // `details.reason` distinguishes quota / concurrency / path refusals.
  static const String offsetMismatch = 'OFFSET_MISMATCH';
  static const String hashMismatch = 'HASH_MISMATCH';
  static const String idleTimeout = 'IDLE_TIMEOUT';
}

/// Caps mirrored from the PC service defaults / contract.
abstract final class DeviceLinkLimits {
  static const int maxPayloadBytes = 1024 * 1024;
  static const int pairWindowTtlMs = 120000;

  static const int discoveryPort = 8794;
  static const int discoveryIntervalMs = 1000;
  static const int discoveryTtlMs = 6000;
  static const int discoveryProtocol = 1;

  static const int fileChunk = 65536;
  static const int fileMaxChunk = 262144;
  static const int fileMaxBytes = 512 * 1024 * 1024;
  static const int fileQuota = 5 * 1024 * 1024 * 1024;
  static const int fileMaxConcurrent = 2;
  static const int fileIdleMs = 60000;

  static const int manifestMaxEntries = 500;
  static const int manifestMaxBytes = 262144;
  static const int manifestMaxTotalEntries = 5000;

  static const int clipboardMaxChars = 16384;
  static const int clipboardMinIntervalMs = 800;
  static const int clipboardMaxPerMin = 30;
  static const int clipboardPollMs = 1000;

  static const int notificationMaxItems = 200;
  static const int notificationBatchMax = 15;
  static const int notificationBatchWindowMs = 1200;
  static const int notificationTextMax = 2000;

  static const int screenDefaultFps = 10;
  static const int screenMaxFps = 15;
  static const int screenMinFps = 1;
  static const int screenDefaultLongSide = 1280;
  static const int screenMaxLongSide = 1280;
  static const int screenDefaultQuality = 70;
  static const int screenMinQuality = 30;
  static const int screenMaxQuality = 90;
  static const int screenIdleStopMs = 5000;
  static const int screenMaxFrameBytes = 1024 * 1024;
  static const int screenDefaultBitrate = 1500000;
  static const int screenMaxBitrate = 4000000;

  static const int remoteInputMaxPerSec = 60;
  static const int remoteInputMaxText = 4096;
  static const int remoteControlMaxSessions = 2;
  static const int remoteInputAuditMax = 500;

  static const int terminalMaxOutputChars = 8000;
  static const int terminalBufferItems = 500;
  static const int terminalMaxInputChars = 4096;

  static const int desktopDefaultFps = 15;
  static const int desktopMinFps = 5;
  static const int desktopMaxFps = 30;
  static const int desktopMaxFrameBytes = 2 * 1024 * 1024;
  static const int desktopMaxLongSide = 1280;
  static const int desktopMaxText = 2048;
  static const int desktopMaxInputHz = 120;
  static const int desktopCoalesceMs = 12;
  static const int desktopStateIntervalMs = 250;
  static const int desktopMaxBufferedBytes = 256 * 1024;

  static const int dataQueryDefaultLimit = 50;
  static const int dataQueryMaxLimit = 200;
  static const int dataResultMaxItems = 200;

  /// Idempotency ledger: LRU 4096 entries / 10 minutes.
  static const int idempotencyLru = 4096;
  static const int idempotencyTtlMs = 10 * 60 * 1000;

  /// Loopback admin port is pinned to 127.0.0.1:8793 on the PC side.
  static const int adminTokenMinHexLength = 48;
}

/// Ports mirrored from `constants/serviceDefaults.js`.
abstract final class DeviceLinkPorts {
  static const int wssPort = 8792;
  static const int adminPort = 8793;
  static const int phoneBridgePort = 8896;
  static const int remoteDefaultPort = 9413;
  static const int remoteTlsDefaultPort = 9417;
}

abstract final class DeviceLinkDirections {
  static const String phoneToPc = 'phone2pc';
  static const String pcToPhone = 'pc2phone';
}

/// Idempotency key field (contract `IDEMPOTENCY.KEY_FIELD`).
const String kDeviceLinkIdempotencyKeyField = 'msg_id';

/// Mirrors `FILE_FLOW_VECTORS` from the JS contract byte for byte (two
/// directions). Used by the contract test to prove both ends agree on the
/// manifest/chunk wire shape.
const Map<String, Map<String, dynamic>> kFileFlowVectors = {
  'phone2pc': {
    'direction': DeviceLinkDirections.phoneToPc,
    'manifest': {
      'type': DeviceLinkFrames.fileManifest,
      'direction': DeviceLinkDirections.phoneToPc,
      'manifest_id': 'm1',
      'page': 1,
      'page_count': 1,
      'total_entries': 1,
      'total_bytes': 5,
      'entries': [
        {'path': 'hello.txt', 'size': 5, 'is_dir': false},
      ],
      'msg_id': 'v-p2p-1',
    },
    'chunk': {
      'type': DeviceLinkFrames.fileChunk,
      'direction': DeviceLinkDirections.phoneToPc,
      'manifest_id': 'm1',
      'path': 'hello.txt',
      'offset': 0,
      'data_b64': 'aGVsbG8=',
      'msg_id': 'v-p2p-2',
    },
  },
  'pc2phone': {
    'direction': DeviceLinkDirections.pcToPhone,
    'manifest': {
      'type': DeviceLinkFrames.fileManifest,
      'direction': DeviceLinkDirections.pcToPhone,
      'manifest_id': 'm2',
      'page': 1,
      'page_count': 1,
      'total_entries': 1,
      'total_bytes': 5,
      'entries': [
        {'path': 'note.txt', 'size': 5, 'is_dir': false},
      ],
      'msg_id': 'v-p2c-1',
    },
    'chunk': {
      'type': DeviceLinkFrames.fileChunk,
      'direction': DeviceLinkDirections.pcToPhone,
      'manifest_id': 'm2',
      'path': 'note.txt',
      'offset': 0,
      'data_b64': 'aGVsbG8=',
      'msg_id': 'v-p2c-2',
    },
  },
};

/// Static helpers that work the same on both ends of the link.
abstract final class DeviceLinkProtocol {
  /// TLS certificate pin (sha256 of DER, lowercase hex). The value lives in
  /// [kPcLinkCertSha256]; this alias is the contract-facing name.
  static const String certFingerprintPin = kPcLinkCertSha256;

  static const int protocolVersion = kDeviceLinkProtocolVersion;

  /// The exact bytes an enrolling device signs.
  ///
  /// Format: `enroll|deviceId|ts|sha256hex(ticket)`. Mirrors the JS contract
  /// exactly: the third argument is the already-computed lowercase sha256 hex
  /// of the ticket (`sha256Hex(ticket)`), not the raw ticket.
  ///
  /// `BridgeLink` and `DeviceIdentity.enrollSigningPayload` on Android must
  /// match byte for byte (the JS verifier recomputes this string from the
  /// frame's `ticket`).
  static String enrollSigningPayload(String deviceId, Object ts, String ticketHash) {
    return 'enroll|$deviceId|$ts|${ticketHash.toLowerCase()}';
  }

  /// Enrollment tickets are one-time high-entropy tokens: 32–64 URL-safe
  /// characters. The PC currently emits 32-char base64url (`randomBytes(24)`)
  /// and hex 32–64 also fits; arbitrary text, whitespace or short guesses must
  /// never reach the restricted native signer. Mirrors
  /// `BridgeLinkNative.isValidEnrollTicket`.
  static final RegExp _enrollTicketPattern = RegExp(r'^[A-Za-z0-9_-]{32,64}$');

  static bool isValidEnrollTicket(String? ticket) {
    if (ticket == null) return false;
    return _enrollTicketPattern.hasMatch(ticket.trim());
  }

  /// Server accepts enrollment timestamps within ±5 minutes. Mirrors
  /// `BridgeLinkNative.ENROLL_TS_WINDOW_MS`.
  static const int enrollTsWindowMs = 5 * 60 * 1000;

  /// Resolve the enrollment timestamp: absent -> now; supplied -> itself only
  /// when inside the replay window, otherwise -1 (reject).
  static int resolveEnrollTs(int? requestedTs, int nowMs) {
    if (requestedTs == null) return nowMs;
    if (requestedTs <= 0) return -1;
    if ((nowMs - requestedTs).abs() > enrollTsWindowMs) return -1;
    return requestedTs;
  }

  /// Lowercase hex sha256 of the UTF-8 text.
  static String sha256Hex(String text) {
    return sha256.convert(utf8.encode(text)).toString();
  }

  /// Normalize clipboard text identically on both ends: CRLF/CR become LF,
  /// then at most one trailing LF is dropped.
  static String normalizeClipboardText(String text) {
    var normalized = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
    if (normalized.endsWith('\n')) {
      normalized = normalized.substring(0, normalized.length - 1);
    }
    return normalized;
  }

  /// Clipboard digest: lowercase sha256 hex of the UTF-8 normalized text.
  /// Both ends hash normalized text so CRLF/trailing-LF differences on
  /// Windows never look like a fresh change (false echo loop).
  static String clipboardDigest(String text) =>
      sha256Hex(normalizeClipboardText(text));

  /// Contract cap applies to the normalized text (UTF-16 code units, same as
  /// JavaScript String.length).
  static bool isClipboardTextWithinLimit(String text) =>
      normalizeClipboardText(text).length <= DeviceLinkLimits.clipboardMaxChars;

  /// Text sync supports non-empty text and URLs up to the contract cap.
  static bool isSupportedClipboardText(String text) {
    final normalized = normalizeClipboardText(text);
    if (normalized.isEmpty) return false;
    if (normalized.length > DeviceLinkLimits.clipboardMaxChars) return false;
    return !normalized.contains('\u0000');
  }

  /// Required wire fields for the clipboard frames (mirrors the contract
  /// shape: text + timestamp + source side + digest).
  static const List<String> clipboardUpdateRequiredFields = <String>[
    'type',
    'text',
    'digest',
    'source',
    'ts',
  ];
  static const List<String> clipboardAckRequiredFields = <String>[
    'type',
    'status',
    'digest',
  ];

  /// `error` frame code: unified `code`, falling back to legacy `error`.
  static String errorCodeOf(Map<String, dynamic> frame) {
    final code = frame['code']?.toString() ?? '';
    if (code.isNotEmpty) return code;
    final legacy = frame['error']?.toString() ?? '';
    return legacy.isEmpty ? 'unknown_error' : legacy;
  }

  static String errorMessageOf(Map<String, dynamic> frame) {
    final message = frame['message']?.toString() ?? '';
    if (message.isNotEmpty) return message;
    final legacy = frame['error']?.toString() ?? '';
    return legacy;
  }
}

/// Binary frame constants shared with `BINARY_FRAME` in the PC contract.
abstract final class DeviceLinkBinary {
  static const String magic = 'KHYB';
  static const int version = 1;
  static const int headerBytes = 16;

  static const int screenMjpeg = 1;
  static const int screenH264Key = 2;
  static const int screenH264Delta = 3;
  static const int desktopJpeg = 4;

  static Uint8List encode({
    required int kind,
    required int seq,
    required int timestampMs,
    required List<int> payload,
    int flags = 0,
  }) {
    final out = Uint8List(headerBytes + payload.length);
    out[0] = 0x4b; // K
    out[1] = 0x48; // H
    out[2] = 0x59; // Y
    out[3] = 0x42; // B
    final data = ByteData.sublistView(out);
    data.setUint8(4, version);
    data.setUint8(5, kind & 0xff);
    data.setUint16(6, flags & 0xffff, Endian.big);
    data.setUint32(8, seq & 0xffffffff, Endian.big);
    data.setUint32(12, timestampMs & 0xffffffff, Endian.big);
    out.setRange(headerBytes, out.length, payload);
    return out;
  }

  /// Returns `{ok: true, kind, seq, ts32, flags, payload}` or `{ok: false, code, message}`.
  static Map<String, dynamic> parse(List<int> bytes) {
    if (bytes.length < headerBytes) {
      return {'ok': false, 'code': 'BINARY_FRAME_TOO_SHORT', 'message': '二进制帧短于 16 字节头部'};
    }
    final bytesList = bytes is Uint8List ? bytes : Uint8List.fromList(bytes);
    if (bytesList[0] != 0x4b || bytesList[1] != 0x48 || bytesList[2] != 0x59 || bytesList[3] != 0x42) {
      return {'ok': false, 'code': 'BINARY_FRAME_BAD_MAGIC', 'message': '二进制帧魔数非法（需 KHYB）'};
    }
    final data = ByteData.sublistView(bytesList);
    final v = data.getUint8(4);
    if (v != version) {
      return {'ok': false, 'code': 'BINARY_FRAME_UNSUPPORTED_VERSION', 'message': '不支持的二进制帧版本：$v'};
    }
    return {
      'ok': true,
      'version': v,
      'kind': data.getUint8(5),
      'flags': data.getUint16(6, Endian.big),
      'seq': data.getUint32(8, Endian.big),
      'ts32': data.getUint32(12, Endian.big),
      'payload': Uint8List.sublistView(bytesList, headerBytes),
    };
  }
}

/// What the connection loop should do with an incoming frame.
enum HandshakeAction {
  ignore,
  pong,
  authOk,
  authError,
  enrollOk,
  enrollFailed,

  /// Authenticated frame (message-center, command, file, clipboard, ...).
  process,
}

class HandshakeDecision {
  final HandshakeAction action;

  /// Send the normal `auth` frame now (only after `enroll:ok`).
  final bool sendAuth;

  /// Drop the persisted enrollment ticket (enroll:ok consumed it; enroll
  /// failure must not be retried with the same ticket).
  final bool clearTicket;

  /// Stop the link loop for this endpoint after an enrollment failure.
  final bool stopLink;

  final String code;
  final String message;

  const HandshakeDecision(
    this.action, {
    this.sendAuth = false,
    this.clearTicket = false,
    this.stopLink = false,
    this.code = '',
    this.message = '',
  });
}

/// Pure pre-auth/auth state machine for one connection.
///
/// The real loop uses it to decide what to send next; tests drive it without
/// a socket to prove: unauthenticated frames outside the whitelist are
/// ignored, `enroll:error` is not a frame type, enrollment failure clears the
/// ticket and never sends `auth`, and only `enroll:ok` releases `auth`.
class DeviceLinkHandshake {
  bool _authed = false;
  bool _waitingEnrollOk = false;
  String? _pendingEnrollMsgId;
  bool _enrollFailed = false;

  bool get authed => _authed;
  bool get waitingEnrollOk => _waitingEnrollOk;
  bool get enrollFailed => _enrollFailed;
  String? get pendingEnrollMsgId => _pendingEnrollMsgId;

  void resetForConnection() {
    _authed = false;
    _waitingEnrollOk = false;
    _pendingEnrollMsgId = null;
    _enrollFailed = false;
  }

  void beginEnroll(String msgId) {
    _waitingEnrollOk = true;
    _pendingEnrollMsgId = msgId;
    _enrollFailed = false;
  }

  HandshakeDecision inspect(Map<String, dynamic> msg) {
    final type = msg['type']?.toString() ?? '';

    if (_authed) {
      if (type == DeviceLinkFrames.authError) {
        _authed = false;
        return HandshakeDecision(
          HandshakeAction.authError,
          code: DeviceLinkProtocol.errorCodeOf(msg),
          message: DeviceLinkProtocol.errorMessageOf(msg),
        );
      }
      if (type == DeviceLinkFrames.authOk) {
        return const HandshakeDecision(HandshakeAction.authOk);
      }
      return const HandshakeDecision(HandshakeAction.process);
    }

    switch (type) {
      case DeviceLinkFrames.authOk:
        _authed = true;
        _waitingEnrollOk = false;
        _pendingEnrollMsgId = null;
        return const HandshakeDecision(HandshakeAction.authOk);
      case DeviceLinkFrames.authError:
        return HandshakeDecision(
          HandshakeAction.authError,
          code: DeviceLinkProtocol.errorCodeOf(msg),
          message: DeviceLinkProtocol.errorMessageOf(msg),
        );
      case DeviceLinkFrames.pong:
        return const HandshakeDecision(HandshakeAction.pong);
      case DeviceLinkFrames.enrollOk:
        if (!_waitingEnrollOk) {
          return const HandshakeDecision(HandshakeAction.ignore);
        }
        _waitingEnrollOk = false;
        _pendingEnrollMsgId = null;
        return const HandshakeDecision(
          HandshakeAction.enrollOk,
          sendAuth: true,
          clearTicket: true,
        );
      case DeviceLinkFrames.error:
        if (_waitingEnrollOk && _matchesPendingError(msg)) {
          _waitingEnrollOk = false;
          _pendingEnrollMsgId = null;
          _enrollFailed = true;
          return HandshakeDecision(
            HandshakeAction.enrollFailed,
            clearTicket: true,
            stopLink: true,
            code: DeviceLinkProtocol.errorCodeOf(msg),
            message: DeviceLinkProtocol.errorMessageOf(msg),
          );
        }
        return const HandshakeDecision(HandshakeAction.ignore);
      default:
        return const HandshakeDecision(HandshakeAction.ignore);
    }
  }

  bool _matchesPendingError(Map<String, dynamic> msg) {
    final pending = _pendingEnrollMsgId;
    if (pending == null || pending.isEmpty) return false;
    final replyTo = (msg['reply_to'] ?? msg['replyTo'])?.toString() ?? '';
    return replyTo.isNotEmpty && replyTo == pending;
  }
}
