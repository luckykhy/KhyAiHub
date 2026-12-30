/// Origin-bound secure storage for the desktop Web remote-control session.
///
/// Only the exact canonical origin is used as the storage key, and the stored
/// record repeats the origin so a corrupted/moved entry can never be read for
/// another origin. The record deliberately holds only token/role/savedAt —
/// never the `/r` URL, never the consumed pair code. Any storage failure is
/// fail-soft (treated as "no stored session") so a missing plugin or corrupted
/// entry cannot crash the remote-control screen.
library;

import 'dart:convert';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import 'pc_remote_policy.dart';

class PcRemoteSession {
  final String origin;
  final String token;
  final String role;
  final int savedAtMs;

  const PcRemoteSession({
    required this.origin,
    required this.token,
    required this.role,
    required this.savedAtMs,
  });

  bool get isOperator => role == 'operator';

  Map<String, Object?> toJson() => <String, Object?>{
        'origin': origin,
        'token': token,
        'role': role,
        'savedAtMs': savedAtMs,
      };

  static PcRemoteSession? fromJson(Object? decoded, {required String expectedOrigin}) {
    if (decoded is! Map) return null;
    final map = decoded.cast<Object?, Object?>();
    final origin = map['origin']?.toString() ?? '';
    final token = map['token']?.toString() ?? '';
    final role = map['role']?.toString() ?? '';
    final savedRaw = map['savedAtMs'];
    final savedAt = savedRaw is num ? savedRaw.toInt() : 0;
    // Exact-origin read: a record whose origin differs is never usable.
    if (origin != expectedOrigin) return null;
    if (!PcRemotePolicy.isValidToken(token)) return null;
    if (!PcRemotePolicy.isValidRole(role)) return null;
    return PcRemoteSession(
      origin: origin,
      token: token,
      role: role,
      savedAtMs: savedAt,
    );
  }
}

/// Thin seam over secure storage so widget/unit tests can run without the
/// platform plugin. The default implementation uses flutter_secure_storage.
abstract interface class PcRemoteStorageAdapter {
  Future<String?> read(String key);
  Future<void> write(String key, String value);
  Future<void> delete(String key);
}

class SecurePcRemoteStorageAdapter implements PcRemoteStorageAdapter {
  const SecurePcRemoteStorageAdapter([this._storage = const FlutterSecureStorage()]);

  final FlutterSecureStorage _storage;

  @override
  Future<String?> read(String key) => _storage.read(key: key);

  @override
  Future<void> write(String key, String value) => _storage.write(key: key, value: value);

  @override
  Future<void> delete(String key) => _storage.delete(key: key);
}

/// Token store keyed by exact canonical origin.
class PcRemoteSessionStore {
  PcRemoteSessionStore({PcRemoteStorageAdapter? adapter})
      : _adapter = adapter ?? const SecurePcRemoteStorageAdapter();

  static const String keyPrefix = 'khy.pc_remote.session.v1.';

  final PcRemoteStorageAdapter _adapter;

  /// Key for [origin]; null when [origin] is not a canonical HTTPS origin.
  static String? keyFor(String origin) {
    final canonical = PcRemotePolicy.tryNormalizeOrigin(origin);
    if (canonical == null) return null;
    return '$keyPrefix$canonical';
  }

  /// Load the session for [origin]. Any other origin's entry returns null.
  Future<PcRemoteSession?> load(String origin) async {
    final canonical = PcRemotePolicy.tryNormalizeOrigin(origin);
    if (canonical == null) return null;
    final key = '$keyPrefix$canonical';
    String? raw;
    try {
      raw = await _adapter.read(key);
    } catch (_) {
      return null;
    }
    if (raw == null || raw.trim().isEmpty) return null;
    Object? decoded;
    try {
      decoded = jsonDecode(raw);
    } catch (_) {
      return null;
    }
    final session = PcRemoteSession.fromJson(decoded, expectedOrigin: canonical);
    if (session == null) return null;
    // Re-normalizing the stored origin also rejects aliases/URLs smuggled into
    // the payload.
    if (PcRemotePolicy.tryNormalizeOrigin(session.origin) != canonical) return null;
    return session;
  }

  /// Persist a session for [origin] (exact origin; token/role/savedAt only).
  Future<bool> save({
    required String origin,
    required String token,
    required String role,
    int? savedAtMs,
  }) async {
    final canonical = PcRemotePolicy.tryNormalizeOrigin(origin);
    if (canonical == null) return false;
    if (!PcRemotePolicy.isValidToken(token)) return false;
    if (!PcRemotePolicy.isValidRole(role)) return false;
    final record = PcRemoteSession(
      origin: canonical,
      token: token,
      role: role,
      savedAtMs: savedAtMs ?? DateTime.now().millisecondsSinceEpoch,
    );
    try {
      await _adapter.write('$keyPrefix$canonical', jsonEncode(record.toJson()));
      return true;
    } catch (_) {
      return false;
    }
  }

  /// Remove only [origin]'s entry; other origins are untouched.
  Future<void> clear(String origin) async {
    final canonical = PcRemotePolicy.tryNormalizeOrigin(origin);
    if (canonical == null) return;
    try {
      await _adapter.delete('$keyPrefix$canonical');
    } catch (_) {
      // Fail-soft: a storage error must not block the visible rescan prompt.
    }
  }
}
