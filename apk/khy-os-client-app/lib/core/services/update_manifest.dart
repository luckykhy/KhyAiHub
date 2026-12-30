import 'dart:convert';
import 'dart:typed_data';

import 'package:crypto/crypto.dart' as crypto;

/// Unified update manifest mirror of
/// `core/runtime/substrate/platform/packages/core/src/contracts/update-manifest.js`.
///
/// Pure parsing/validation, deterministic rollout bucket, SemVer comparison,
/// offer decision and Ed25519 signature verification (no new pub dependency:
/// SHA-256/512 come from the existing `crypto` package; Ed25519 verification is
/// implemented here with BigInt arithmetic).

const int kUpdateManifestVersion = 1;
const List<String> kUpdateManifestPlatforms = ['windows', 'android'];
const List<String> kUpdateManifestChannels = ['stable', 'preview', 'dev'];
const String kUpdateManifestSignAlgorithm = 'Ed25519';

class UpdateManifestDecisionReasons {
  static const String updateAvailable = 'update_available';
  static const String upToDate = 'up_to_date';
  static const String channelMismatch = 'channel_mismatch';
  static const String minVersionNotMet = 'min_version_not_met';
  static const String rolloutExcluded = 'rollout_excluded';
  static const String invalidCurrentVersion = 'invalid_current_version';
  static const String notYetReleased = 'not_yet_released';
  static const String invalidManifest = 'invalid_manifest';
}

final RegExp _semverStrict = RegExp(
  r'^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$',
);
final RegExp _semverLoose = RegExp(
  r'^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$',
);
final RegExp _sha256Re = RegExp(r'^[a-f0-9]{64}$');
final RegExp _archRe = RegExp(r'^[A-Za-z0-9_.-]+$');
const int _maxSafeInt = 9007199254740991;

class UpdateManifestAsset {
  const UpdateManifestAsset({
    required this.platform,
    this.arch,
    required this.url,
    required this.sha256,
    required this.size,
    this.signature,
  });

  final String platform;
  final String? arch;
  final String url;
  final String sha256;
  final int size;
  final String? signature;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'platform': platform,
        if (arch != null) 'arch': arch,
        'url': url,
        'sha256': sha256,
        'size': size,
        if (signature != null) 'signature': signature,
      };
}

class UpdateManifestRollout {
  const UpdateManifestRollout({required this.percent, required this.salt});

  final num percent;
  final String salt;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'percent': percent,
        'salt': salt,
      };
}

class UpdateManifest {
  const UpdateManifest({
    required this.schema,
    required this.version,
    required this.channel,
    required this.releasedAt,
    required this.notes,
    this.minVersion,
    required this.mandatory,
    required this.assets,
    required this.rollout,
    required this.signature,
    required this.keyId,
  });

  final int schema;
  final String version;
  final String channel;
  final String releasedAt;
  final String notes;
  final String? minVersion;
  final bool mandatory;
  final List<UpdateManifestAsset> assets;
  final UpdateManifestRollout rollout;
  final String signature;
  final String keyId;

  /// Normalized manifest including the signature. Signing payload excludes the
  /// top-level signature (see [updateManifestSigningPayload]).
  Map<String, dynamic> toJson() => <String, dynamic>{
        'schema': schema,
        'version': version,
        'channel': channel,
        'releasedAt': releasedAt,
        'notes': notes,
        if (minVersion != null) 'minVersion': minVersion,
        'mandatory': mandatory,
        'assets': assets.map((a) => a.toJson()).toList(),
        'rollout': rollout.toJson(),
        'signature': signature,
        'keyId': keyId,
      };
}

class UpdateManifestParseResult {
  const UpdateManifestParseResult({
    required this.ok,
    this.manifest,
    required this.errors,
  });

  final bool ok;
  final UpdateManifest? manifest;
  final List<String> errors;
}

class UpdateOfferDecision {
  const UpdateOfferDecision({
    required this.offer,
    required this.reason,
    required this.mandatory,
    required this.rolloutEligible,
    this.errors = const <String>[],
  });

  final bool offer;
  final String? reason;
  final bool mandatory;
  final bool rolloutEligible;
  final List<String> errors;

  bool get available => offer;
  bool get manualConfirmationRequired => true;
}

bool _isMap(Object? value) => value is Map;

Map<String, dynamic> _asMap(Map value) {
  final result = <String, dynamic>{};
  for (final entry in value.entries) {
    result[entry.key.toString()] = entry.value;
  }
  return result;
}

bool _isNonEmptyString(Object? value) =>
    value is String && value.trim().isNotEmpty;

bool _isHttpsUrl(Object? value) {
  if (value is! String) return false;
  final uri = Uri.tryParse(value);
  return uri != null && uri.scheme == 'https' && uri.host.isNotEmpty;
}

List<String> _unknownKeys(Map<String, dynamic> map, List<String> allowed) {
  return map.keys.where((key) => !allowed.contains(key)).toList();
}

UpdateManifestAsset? _validateAsset(
  Object? raw,
  int index,
  List<String> errors,
) {
  final label = 'assets[$index]';
  if (!_isMap(raw)) {
    errors.add('$label must be an object');
    return null;
  }
  final map = _asMap(raw as Map);
  final unknown = _unknownKeys(
    map,
    const ['platform', 'arch', 'url', 'sha256', 'size', 'signature'],
  );
  if (unknown.isNotEmpty) {
    errors.add('$label has unknown fields: ${unknown.join(', ')}');
  }

  final platform = map['platform'] is String ? map['platform'] as String : '';
  if (!kUpdateManifestPlatforms.contains(platform)) {
    errors.add('$label.platform must be one of ${kUpdateManifestPlatforms.join('|')}');
  }

  String? arch;
  if (map['arch'] != null) {
    final value = map['arch'];
    if (value is! String || !_archRe.hasMatch(value)) {
      errors.add('$label.arch must match ${_archRe.pattern}');
    } else {
      arch = value;
    }
  }

  final url = map['url'] is String ? (map['url'] as String).trim() : '';
  if (!_isHttpsUrl(url)) errors.add('$label.url must be an HTTPS URL');

  final sha256 = map['sha256'] is String
      ? (map['sha256'] as String).toLowerCase()
      : '';
  if (!_sha256Re.hasMatch(sha256)) {
    errors.add('$label.sha256 must be a 64-char hex digest');
  }

  int? size;
  final rawSize = map['size'];
  if (rawSize is num &&
      rawSize.isFinite &&
      rawSize == rawSize.truncateToDouble() &&
      rawSize > 0 &&
      rawSize <= _maxSafeInt) {
    size = rawSize.toInt();
  } else {
    errors.add('$label.size must be a positive integer');
  }

  String? signature;
  if (map['signature'] != null) {
    if (!_isNonEmptyString(map['signature'])) {
      errors.add('$label.signature must be a non-empty string');
    } else {
      signature = (map['signature'] as String).trim();
    }
  }

  return UpdateManifestAsset(
    platform: platform,
    arch: arch,
    url: url,
    sha256: sha256,
    size: size ?? 0,
    signature: signature,
  );
}

UpdateManifestRollout _validateRollout(Object? raw, List<String> errors) {
  if (!_isMap(raw)) {
    errors.add('rollout must be an object');
    return const UpdateManifestRollout(percent: 0, salt: '');
  }
  final map = _asMap(raw as Map);
  final unknown = _unknownKeys(map, const ['percent', 'salt']);
  if (unknown.isNotEmpty) {
    errors.add('rollout has unknown fields: ${unknown.join(', ')}');
  }
  final rawPercent = map['percent'];
  num percent = 0;
  if (rawPercent is num &&
      rawPercent.isFinite &&
      rawPercent >= 0 &&
      rawPercent <= 100) {
    // Normalize integral doubles to int so canonical JSON matches JS
    // JSON.stringify (JS prints 50 for 50.0, Dart prints 50.0 for a double).
    percent = rawPercent == rawPercent.truncateToDouble()
        ? rawPercent.toInt()
        : rawPercent;
  } else {
    errors.add('rollout.percent must be a number between 0 and 100');
  }
  final salt = map['salt'] is String ? map['salt'] as String : '';
  if (!_isNonEmptyString(salt)) {
    errors.add('rollout.salt must be a non-empty string');
  }
  return UpdateManifestRollout(percent: percent, salt: salt);
}

/// Validate and normalize a raw manifest object or JSON string. Mirrors JS
/// `parseUpdateManifest`: unknown fields are rejected so unsigned extras can
/// never slip through.
UpdateManifestParseResult parseUpdateManifest(Object? raw) {
  if (raw is UpdateManifest) {
    return UpdateManifestParseResult(
      ok: true,
      manifest: raw,
      errors: const <String>[],
    );
  }
  Object? source = raw;
  if (source is String) {
    try {
      source = jsonDecode(source);
    } catch (error) {
      return UpdateManifestParseResult(
        ok: false,
        errors: <String>['manifest must be valid JSON: $error'],
      );
    }
  }
  if (!_isMap(source)) {
    return const UpdateManifestParseResult(
      ok: false,
      errors: <String>['manifest must be an object'],
    );
  }
  final map = _asMap(source as Map);
  final errors = <String>[];

  final unknown = _unknownKeys(
    map,
    const [
      'schema', 'version', 'channel', 'releasedAt', 'notes',
      'minVersion', 'mandatory', 'assets', 'rollout', 'signature', 'keyId',
    ],
  );
  if (unknown.isNotEmpty) {
    errors.add('manifest has unknown fields: ${unknown.join(', ')}');
  }

  if (map['schema'] != kUpdateManifestVersion) {
    errors.add('schema must be $kUpdateManifestVersion');
  }

  final version = map['version'] is String ? (map['version'] as String).trim() : '';
  if (!_semverStrict.hasMatch(version)) {
    errors.add('version must be a semantic version');
  }

  final channel = map['channel'] is String ? (map['channel'] as String).trim() : '';
  if (!kUpdateManifestChannels.contains(channel)) {
    errors.add('channel must be one of ${kUpdateManifestChannels.join('|')}');
  }

  final releasedAt = map['releasedAt'] is String
      ? (map['releasedAt'] as String).trim()
      : '';
  if (releasedAt.isEmpty || DateTime.tryParse(releasedAt) == null) {
    errors.add('releasedAt must be an ISO date');
  }

  if (map['notes'] is! String) errors.add('notes must be a string');

  String? minVersion;
  if (map['minVersion'] != null) {
    final value = map['minVersion'];
    if (value is! String || !_semverStrict.hasMatch(value.trim())) {
      errors.add('minVersion must be a semantic version');
    } else {
      minVersion = value.trim();
    }
  }

  bool mandatory = false;
  if (map['mandatory'] != null) {
    if (map['mandatory'] is! bool) {
      errors.add('mandatory must be a boolean');
    } else {
      mandatory = map['mandatory'] as bool;
    }
  }

  final assets = <UpdateManifestAsset>[];
  final rawAssets = map['assets'];
  if (rawAssets is! List || rawAssets.isEmpty) {
    errors.add('assets must be a non-empty array');
  } else {
    for (var index = 0; index < rawAssets.length; index++) {
      final asset = _validateAsset(rawAssets[index], index, errors);
      if (asset != null) assets.add(asset);
    }
  }

  final rollout = _validateRollout(map['rollout'], errors);

  final signature = _isNonEmptyString(map['signature'])
      ? (map['signature'] as String).trim()
      : '';
  if (signature.isEmpty) errors.add('signature must be a non-empty string');
  final keyId = _isNonEmptyString(map['keyId'])
      ? (map['keyId'] as String).trim()
      : '';
  if (keyId.isEmpty) errors.add('keyId must be a non-empty string');

  if (errors.isNotEmpty) {
    return UpdateManifestParseResult(ok: false, errors: errors);
  }
  return UpdateManifestParseResult(
    ok: true,
    errors: const <String>[],
    manifest: UpdateManifest(
      schema: kUpdateManifestVersion,
      version: version,
      channel: channel,
      releasedAt: releasedAt,
      notes: map['notes'] as String,
      minVersion: minVersion,
      mandatory: mandatory,
      assets: assets,
      rollout: rollout,
      signature: signature,
      keyId: keyId,
    ),
  );
}

String _canonicalJson(Object? value) {
  if (value == null) return 'null';
  if (value is bool) return value ? 'true' : 'false';
  if (value is int) return value.toString();
  if (value is double) {
    if (!value.isFinite) {
      throw const FormatException('cannot canonicalize non-finite number');
    }
    if (value == value.truncateToDouble()) return value.toInt().toString();
    return value.toString();
  }
  if (value is String) return jsonEncode(value);
  if (value is List) {
    return '[${value.map(_canonicalJson).join(',')}]';
  }
  if (value is Map) {
    final keys = value.keys.map((key) => key.toString()).toList()..sort();
    final parts = keys.map((key) => '${jsonEncode(key)}:${_canonicalJson(value[key])}');
    return '{${parts.join(',')}}';
  }
  throw FormatException('unsupported value in canonical JSON: $value');
}

Map<String, dynamic> _unsignedManifestJson(UpdateManifest manifest) {
  return <String, dynamic>{
    'schema': manifest.schema,
    'version': manifest.version,
    'channel': manifest.channel,
    'releasedAt': manifest.releasedAt,
    'notes': manifest.notes,
    if (manifest.minVersion != null) 'minVersion': manifest.minVersion,
    'mandatory': manifest.mandatory,
    'assets': manifest.assets.map((asset) => asset.toJson()).toList(),
    'rollout': manifest.rollout.toJson(),
    'keyId': manifest.keyId,
  };
}

/// Canonical signing payload: normalized manifest without top-level signature,
/// sorted keys, no whitespace. Byte-for-byte identical to the JS builder.
String updateManifestSigningPayload(Object? manifest) {
  final parsed = manifest is UpdateManifest
      ? UpdateManifestParseResult(ok: true, manifest: manifest, errors: const [])
      : parseUpdateManifest(manifest);
  if (!parsed.ok || parsed.manifest == null) {
    throw FormatException('invalid update manifest: ${parsed.errors.join('; ')}');
  }
  return _canonicalJson(_unsignedManifestJson(parsed.manifest!));
}

/// Deterministic rollout bucket in [0, 100):
/// `sha256("<salt>:<deviceId>")` first 8 hex chars / 2^32 * 100.
/// Must match JS `rolloutBucket`. Returns null for invalid inputs.
double? rolloutBucket(String deviceId, Object? rollout) {
  if (deviceId.trim().isEmpty) return null;
  String? salt;
  if (rollout is UpdateManifestRollout) {
    salt = rollout.salt;
  } else if (rollout is Map) {
    salt = rollout['salt'] is String ? rollout['salt'] as String : null;
  } else {
    return null;
  }
  if (salt == null || salt.trim().isEmpty) return null;
  final digest = crypto.sha256.convert(utf8.encode('$salt:$deviceId')).toString();
  final value = int.parse(digest.substring(0, 8), radix: 16);
  return value / 4294967296.0 * 100.0;
}

/// True when the deterministic bucket is strictly below `rollout.percent`.
bool isRolloutEligible(String deviceId, Object? rollout) {
  num? percent;
  Object? saltSource;
  if (rollout is UpdateManifestRollout) {
    percent = rollout.percent;
    saltSource = rollout;
  } else if (rollout is Map) {
    final value = rollout['percent'];
    if (value is! num || !value.isFinite || value < 0 || value > 100) return false;
    percent = value;
    saltSource = rollout;
  } else {
    return false;
  }
  if (percent == null || percent < 0 || percent > 100) return false;
  final bucket = rolloutBucket(deviceId, saltSource);
  if (bucket == null) return false;
  return bucket < percent;
}

class _Semver {
  const _Semver(this.major, this.minor, this.patch, this.prerelease);

  final int major;
  final int minor;
  final int patch;
  final List<String> prerelease;
}

_Semver? _parseSemver(String value) {
  final match = _semverLoose.firstMatch(value.trim());
  if (match == null) return null;
  final parts = match.group(1)!.split('.').map((part) => int.tryParse(part)).toList();
  if (parts.length > 3 || parts.any((part) => part == null || part! > _maxSafeInt)) {
    return null;
  }
  final prerelease = (match.group(2) == null || match.group(2)!.isEmpty)
      ? <String>[]
      : match.group(2)!.split('.');
  return _Semver(
    parts.isNotEmpty ? parts[0]! : 0,
    parts.length > 1 ? parts[1]! : 0,
    parts.length > 2 ? parts[2]! : 0,
    prerelease,
  );
}

int _comparePrerelease(List<String> left, List<String> right) {
  if (left.isEmpty && right.isEmpty) return 0;
  if (left.isEmpty) return 1;
  if (right.isEmpty) return -1;
  final length = left.length > right.length ? left.length : right.length;
  for (var i = 0; i < length; i++) {
    if (i >= left.length) return -1;
    if (i >= right.length) return 1;
    final a = left[i];
    final b = right[i];
    if (a == b) continue;
    final aNumeric = RegExp(r'^\d+$').hasMatch(a);
    final bNumeric = RegExp(r'^\d+$').hasMatch(b);
    if (aNumeric && bNumeric) {
      final diff = int.parse(a) - int.parse(b);
      if (diff != 0) return diff > 0 ? 1 : -1;
      continue;
    }
    if (aNumeric) return -1;
    if (bNumeric) return 1;
    final lexical = a.compareTo(b);
    return lexical < 0 ? -1 : 1;
  }
  return 0;
}

/// SemVer precedence: -1 when a < b, 0 equal, 1 when a > b. Unparseable
/// values fall back to 0.0.0 exactly like the JS implementation.
int compareSemver(String a, String b) {
  final left = _parseSemver(a) ?? const _Semver(0, 0, 0, <String>[]);
  final right = _parseSemver(b) ?? const _Semver(0, 0, 0, <String>[]);
  if (left.major != right.major) return left.major > right.major ? 1 : -1;
  if (left.minor != right.minor) return left.minor > right.minor ? 1 : -1;
  if (left.patch != right.patch) return left.patch > right.patch ? 1 : -1;
  return _comparePrerelease(left.prerelease, right.prerelease);
}

/// Pure offer decision; manual confirmation is always required.
UpdateOfferDecision shouldOfferUpdate({
  required Object? manifest,
  required String currentVersion,
  required String deviceId,
  required String channel,
  int? nowMs,
}) {
  final parsed = manifest is UpdateManifest
      ? UpdateManifestParseResult(ok: true, manifest: manifest, errors: const [])
      : parseUpdateManifest(manifest);
  if (!parsed.ok || parsed.manifest == null) {
    return UpdateOfferDecision(
      offer: false,
      reason: UpdateManifestDecisionReasons.invalidManifest,
      mandatory: false,
      rolloutEligible: false,
      errors: parsed.errors,
    );
  }
  final m = parsed.manifest!;
  final rolloutEligible = isRolloutEligible(deviceId, m.rollout);

  UpdateOfferDecision decision(String reason) => UpdateOfferDecision(
        offer: false,
        reason: reason,
        mandatory: m.mandatory,
        rolloutEligible: rolloutEligible,
      );

  if (m.channel != channel) {
    return decision(UpdateManifestDecisionReasons.channelMismatch);
  }
  if (_parseSemver(currentVersion) == null) {
    return decision(UpdateManifestDecisionReasons.invalidCurrentVersion);
  }
  final now = nowMs ?? DateTime.now().millisecondsSinceEpoch;
  final releasedAt = DateTime.parse(m.releasedAt).millisecondsSinceEpoch;
  if (releasedAt > now) {
    return decision(UpdateManifestDecisionReasons.notYetReleased);
  }
  if (compareSemver(currentVersion, m.version) >= 0) {
    return decision(UpdateManifestDecisionReasons.upToDate);
  }
  if (m.minVersion != null && compareSemver(currentVersion, m.minVersion!) < 0) {
    return decision(UpdateManifestDecisionReasons.minVersionNotMet);
  }
  if (!rolloutEligible) {
    return decision(UpdateManifestDecisionReasons.rolloutExcluded);
  }
  return UpdateOfferDecision(
    offer: true,
    reason: UpdateManifestDecisionReasons.updateAvailable,
    mandatory: m.mandatory,
    rolloutEligible: true,
  );
}

// ---------------------------------------------------------------------------
// Ed25519 verification (pure Dart BigInt; no extra dependency)
// ---------------------------------------------------------------------------

class _Ed25519Point {
  const _Ed25519Point(this.x, this.y, this.z, this.t);
  final BigInt x;
  final BigInt y;
  final BigInt z;
  final BigInt t;
}

class _Ed25519 {
  static final BigInt _p = (BigInt.one << 255) - BigInt.from(19);
  static final BigInt _l = (BigInt.one << 252) +
      BigInt.parse('27742317777372353535851937790883648493');
  static final BigInt _d = _mod(
    -BigInt.from(121665) * _modInv(BigInt.from(121666)),
  );
  static final BigInt _sqrtM1 = _pow(BigInt.two, (_p - BigInt.one) >> 2);
  static final _Ed25519Point _identity =
      _Ed25519Point(BigInt.zero, BigInt.one, BigInt.one, BigInt.zero);
  static final _Ed25519Point _base = _fromAffine(
    BigInt.parse(
      '15112221349535400772501151409588531511454012693041857206046113283949847762202',
    ),
    BigInt.parse(
      '46316835694926478169428394003475163141307993866256225615783033603165251855960',
    ),
  );

  static BigInt _mod(BigInt value) {
    final result = value % _p;
    return result.isNegative ? result + _p : result;
  }

  static BigInt _pow(BigInt base, BigInt exponent) {
    var result = BigInt.one;
    var b = _mod(base);
    var e = exponent;
    while (e > BigInt.zero) {
      if (e.isOdd) result = _mod(result * b);
      b = _mod(b * b);
      e = e >> 1;
    }
    return result;
  }

  static BigInt _modInv(BigInt value) => _pow(_mod(value), _p - BigInt.two);

  static BigInt _fromLittleEndian(List<int> bytes) {
    var result = BigInt.zero;
    for (var i = bytes.length - 1; i >= 0; i--) {
      result = (result << 8) + BigInt.from(bytes[i]);
    }
    return result;
  }

  static _Ed25519Point _fromAffine(BigInt x, BigInt y) =>
      _Ed25519Point(x, y, BigInt.one, _mod(x * y));

  static _Ed25519Point? _decodePoint(List<int> bytes) {
    if (bytes.length != 32) return null;
    final sign = (bytes[31] >> 7) & 1;
    final copy = Uint8List.fromList(bytes);
    copy[31] &= 0x7f;
    final y = _fromLittleEndian(copy);
    if (y >= _p) return null;
    final y2 = _mod(y * y);
    final u = _mod(y2 - BigInt.one);
    final v = _mod(_d * y2 + BigInt.one);
    if (v == BigInt.zero) return null;
    final x2 = _mod(u * _modInv(v));
    var x = _pow(x2, (_p + BigInt.from(3)) >> 3);
    if (_mod(x * x) != x2) {
      x = _mod(x * _sqrtM1);
      if (_mod(x * x) != x2) return null;
    }
    if (x == BigInt.zero && sign == 1) return null;
    if ((x.isOdd ? 1 : 0) != sign) x = _mod(-x);
    return _fromAffine(x, y);
  }

  static _Ed25519Point _add(_Ed25519Point p1, _Ed25519Point p2) {
    final a = _mod((p1.y - p1.x) * (p2.y - p2.x));
    final b = _mod((p1.y + p1.x) * (p2.y + p2.x));
    final c = _mod(p1.t * BigInt.two * _d * p2.t);
    final dd = _mod(p1.z * BigInt.two * p2.z);
    final e = _mod(b - a);
    final f = _mod(dd - c);
    final g = _mod(dd + c);
    final h = _mod(b + a);
    return _Ed25519Point(
      _mod(e * f),
      _mod(g * h),
      _mod(f * g),
      _mod(e * h),
    );
  }

  static _Ed25519Point _mul(_Ed25519Point point, BigInt scalar) {
    var result = _identity;
    var addend = point;
    var k = scalar;
    while (k > BigInt.zero) {
      if (k.isOdd) result = _add(result, addend);
      addend = _add(addend, addend);
      k = k >> 1;
    }
    return result;
  }

  static bool _equal(_Ed25519Point a, _Ed25519Point b) {
    return _mod(a.x * b.z) == _mod(b.x * a.z) &&
        _mod(a.y * b.z) == _mod(b.y * a.z);
  }

  static bool verify(
    Uint8List publicKey,
    List<int> message,
    Uint8List signature,
  ) {
    if (publicKey.length != 32 || signature.length != 64) return false;
    final s = _fromLittleEndian(signature.sublist(32));
    if (s >= _l) return false;
    final rBytes = signature.sublist(0, 32);
    final rPoint = _decodePoint(rBytes);
    final aPoint = _decodePoint(publicKey);
    if (rPoint == null || aPoint == null) return false;
    final digest = crypto.sha512.convert(<int>[
      ...rBytes,
      ...publicKey,
      ...message,
    ]).bytes;
    final k = _fromLittleEndian(digest) % _l;
    final sB = _mul(_base, s);
    final rPlusKa = _add(rPoint, _mul(aPoint, k));
    return _equal(sB, rPlusKa);
  }
}

Uint8List? _decodeEd25519Pem(String publicKeyPem) {
  final match = RegExp(
    r'-----BEGIN PUBLIC KEY-----([\s\S]+?)-----END PUBLIC KEY-----',
  ).firstMatch(publicKeyPem);
  if (match == null) return null;
  final body = match.group(1)!.replaceAll(RegExp(r'\s+'), '');
  List<int> der;
  try {
    der = base64.decode(base64.normalize(body));
  } catch (_) {
    return null;
  }
  if (der.length == 32) return Uint8List.fromList(der);
  const prefix = <int>[
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b,
    0x65, 0x70, 0x03, 0x21, 0x00,
  ];
  if (der.length != 44) return null;
  for (var i = 0; i < prefix.length; i++) {
    if (der[i] != prefix[i]) return null;
  }
  return Uint8List.fromList(der.sublist(12));
}

Uint8List? _decodeSignature(String signature) {
  final text = signature.trim();
  if (text.isEmpty) return null;
  if (RegExp(r'^[0-9a-fA-F]{128}$').hasMatch(text)) {
    final result = Uint8List(64);
    for (var i = 0; i < 64; i++) {
      result[i] = int.parse(text.substring(i * 2, i * 2 + 2), radix: 16);
    }
    return result;
  }
  final normalized = text.replaceAll('-', '+').replaceAll('_', '/');
  if (!RegExp(r'^[A-Za-z0-9+/]+={0,2}$').hasMatch(normalized)) return null;
  try {
    final bytes = base64.decode(base64.normalize(normalized));
    return bytes.length == 64 ? Uint8List.fromList(bytes) : null;
  } catch (_) {
    return null;
  }
}

/// Verify the detached Ed25519 signature (hex or base64) over the canonical
/// signing payload. Fails closed (returns false) on any invalid input.
bool verifyUpdateManifestSignature(Object? manifest, String publicKeyPem) {
  if (publicKeyPem.trim().isEmpty) return false;
  final parsed = manifest is UpdateManifest
      ? UpdateManifestParseResult(ok: true, manifest: manifest, errors: const [])
      : parseUpdateManifest(manifest);
  if (!parsed.ok || parsed.manifest == null) return false;
  final m = parsed.manifest!;
  final publicKey = _decodeEd25519Pem(publicKeyPem);
  if (publicKey == null) return false;
  final signature = _decodeSignature(m.signature);
  if (signature == null) return false;
  try {
    final payload = utf8.encode(updateManifestSigningPayload(m));
    return _Ed25519.verify(publicKey, payload, signature);
  } catch (_) {
    return false;
  }
}
