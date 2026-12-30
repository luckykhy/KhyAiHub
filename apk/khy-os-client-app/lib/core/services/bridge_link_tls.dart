// C 段真连接（裁决=wss；证书=自签 + App 内 pin）。
//
// WHY 指纹内置而不是从 /sdcard 读：能写 /sdcard 的人就能换掉它——pin 的全部
// 价值在于校验者手里那份依据不被同一只手改写。指纹是公钥的哈希，不是密钥；
// 服务端换证书时这里同步改值，并让两端对账（服务端 /cert 同值）。
//
// 记录的指纹来源：本机 2026-11 的 device-link-cert-meta.json（sha256(der) =
// 6653449d3fb9a286a22458757f2433e3aa158803eb30178ee69779c7294e318a），与
// core/runtime/node/backend/src/constants/serviceDefaults.js 的
// DEVICE_LINK_CERT_FINGERPRINT_PIN 同源；生成/查看入口是
// core/runtime/node/backend/src/services/crossPlatform/ws/deviceLinkWss.js
// 的 ensureDeviceLinkCert / admin GET /cert。
//
// 换证书流程（风险边界，别跳过）：PC 侧用 ALLOW_NEW_CERT=1 生成并持久化新证书
// 后，必须把新指纹同时写进本文件的 kPcLinkCertSha256 与 PC 的
// DEVICE_LINK_CERT_FINGERPRINT_PIN，再重建 App——只改一端会让握手全部失败。
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:web_socket_channel/io.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

/// PC 侧 device-link 证书（自签 RSA-2048，keytool 生成）的 sha256(der)。
const String kPcLinkCertSha256 =
    '6653449d3fb9a286a22458757f2433e3aa158803eb30178ee69779c7294e318a';

/// Lowercase hex without separators; accepts the colon-separated form that
/// `openssl x509 -fingerprint -sha256` prints.
String normalizeCertFingerprint(String raw) =>
    raw.replaceAll(':', '').replaceAll(RegExp(r'\s+'), '').toLowerCase();

/// The observed server certificate fingerprint (sha256 of DER, lowercase hex).
String certFingerprintOf(X509Certificate cert) =>
    sha256.convert(cert.der).toString();

/// Compare an observed/pinned fingerprint text with [pinned].
///
/// `null`/empty observed values never match: unknown is not "probably fine".
bool pinMatchesFingerprint(
  String? observed, {
  String pinned = kPcLinkCertSha256,
}) {
  if (observed == null) return false;
  final normalized = normalizeCertFingerprint(observed);
  if (normalized.isEmpty) return false;
  return normalized == normalizeCertFingerprint(pinned);
}

/// pin 只认这一个指纹；系统 CA 链验证结果不参与——自签证书必然验证失败，
/// 决定权完全在指纹比对上。错指纹 = 拒绝握手，fail-closed。
bool certFingerprintMatches(
  X509Certificate cert, {
  String pinned = kPcLinkCertSha256,
  void Function(String fingerprint)? onObserved,
}) {
  final observed = certFingerprintOf(cert);
  onObserved?.call(observed);
  return pinMatchesFingerprint(observed, pinned: pinned);
}

/// 连接出向链路。
///
/// wss：挂一个只认内置指纹的 HttpClient——dart:io 的 WebSocket.connect 不暴露
/// 证书回调，但 3.0.3 的 IOWebSocketChannel.connect 收 customClient。
/// ws：明文直连（harness/回退态），行为与旧路径逐字节一致。
///
/// [onServerFingerprint] 在 TLS 证书校验回调里收到服务端实际出示的指纹
/// （即使校验失败也会收到）：BridgeLink 把它写进 status.json 的 `cert_fp`，
/// 让 `link_pin_match` 能如实显示「指纹不一致」而不是只说连不上。
WebSocketChannel connectLink(
  Uri uri, {
  Duration connectTimeout = const Duration(seconds: 10),
  void Function(String fingerprint)? onServerFingerprint,
}) {
  if (uri.scheme != 'wss') {
    return WebSocketChannel.connect(uri);
  }
  final client = HttpClient()
    ..badCertificateCallback = (cert, host, port) => certFingerprintMatches(
          cert,
          onObserved: onServerFingerprint,
        );
  return IOWebSocketChannel.connect(
    uri,
    customClient: client,
    connectTimeout: connectTimeout,
  );
}
