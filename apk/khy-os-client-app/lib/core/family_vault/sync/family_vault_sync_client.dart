import 'package:dio/dio.dart';

class FamilyVaultRemoteException implements Exception {
  final String message;
  final int? statusCode;

  const FamilyVaultRemoteException(this.message, [this.statusCode]);

  @override
  String toString() => 'FamilyVaultRemoteException: $message';
}

class TrustedNodeVaultStatus {
  final String deviceId;
  final bool online;
  final bool locked;
  final bool executorReady;
  final int lastSeenAt;

  const TrustedNodeVaultStatus({
    required this.deviceId,
    required this.online,
    required this.locked,
    required this.executorReady,
    required this.lastSeenAt,
  });

  factory TrustedNodeVaultStatus.fromJson(Map<String, dynamic> json) {
    final deviceId = json['deviceId'];
    final online = json['online'];
    final locked = json['locked'];
    final executorReady = json['executorReady'];
    final lastSeenAt = json['lastSeenAt'];
    if (deviceId is! String || deviceId.isEmpty || online is! bool || locked is! bool ||
        executorReady is! bool || lastSeenAt is! num) {
      throw const FamilyVaultRemoteException('可信节点状态响应格式无效');
    }
    return TrustedNodeVaultStatus(
      deviceId: deviceId,
      online: online,
      locked: locked,
      executorReady: executorReady,
      lastSeenAt: lastSeenAt.toInt(),
    );
  }
}

/// Ciphertext-only sync client. It has no method that accepts plaintext keys.
class FamilyVaultSyncClient {
  final Dio _dio;
  final String baseUrl;
  final String token;
  final String deviceId;

  FamilyVaultSyncClient({
    required this.baseUrl,
    this.token = '',
    this.deviceId = '',
    Dio? dio,
  }) : _dio = dio ?? Dio(BaseOptions(
          connectTimeout: const Duration(seconds: 15),
          receiveTimeout: const Duration(seconds: 15),
        ));

  Dio get dio => _dio;

  Future<Map<String, dynamic>> createVault({
    required String name,
    required String timezone,
    required Map<String, dynamic> wrap,
    required String recoveryCodeVerifier,
  }) =>
      _request('/api/family-vault/vaults', method: 'POST', data: {
        'name': name,
        'timezone': timezone,
        'wrap': wrap,
        'recoveryCodeVerifier': recoveryCodeVerifier,
      });

  Future<Map<String, dynamic>> updateVault(String familyId, Map<String, dynamic> patch) =>
      _request('/api/family-vault/vaults/${Uri.encodeComponent(familyId)}', method: 'PATCH', data: patch);

  Future<Map<String, dynamic>> joinDevice(String familyId, String recoveryCode, String deviceName) =>
      _request('/api/family-vault/vaults/${Uri.encodeComponent(familyId)}/devices/join', method: 'POST', data: {
        'recoveryCode': recoveryCode,
        'deviceName': deviceName,
      }, allowRecoveryCode: true);

  Future<Map<String, dynamic>> bootstrap(String familyId, {int? sinceRevision}) async {
    final query = sinceRevision == null ? '' : '?sinceRevision=$sinceRevision';
    return _request('/api/family-vault/families/${Uri.encodeComponent(familyId)}/bootstrap$query', method: 'GET');
  }

  Future<Map<String, dynamic>> putRecord(
    String familyId,
    String kind,
    String recordId,
    Map<String, dynamic> record,
    int expectedRevision,
  ) =>
      _request(
        '/api/family-vault/families/${Uri.encodeComponent(familyId)}/records/${Uri.encodeComponent(kind)}/${Uri.encodeComponent(recordId)}',
        method: 'PUT',
        data: record,
        headers: {'If-Match': '"$familyId:$expectedRevision"'},
      );

  Future<Map<String, dynamic>> changes(String familyId, int afterRevision) => _request(
        '/api/family-vault/families/${Uri.encodeComponent(familyId)}/changes?afterRevision=$afterRevision',
        method: 'GET',
      );

  Future<Map<String, dynamic>> postUsageBatch(String familyId, List<Map<String, dynamic>> events) => _request(
        '/api/family-usage/events:batch',
        method: 'POST',
        data: {'familyId': familyId, 'events': events},
      );

  Future<Map<String, dynamic>> profileToday(String familyId, String profileId) => _request(
        '/api/family-usage/profiles/${Uri.encodeComponent(profileId)}/today?familyId=${Uri.encodeComponent(familyId)}',
        method: 'GET',
      );

  /// Target contract agreed with Node: status metadata only, never key material.
  Future<TrustedNodeVaultStatus> nodeStatus(String deviceId) async {
    final data = await _request(
      '/api/family-vault/devices/${Uri.encodeComponent(deviceId)}/status',
      method: 'GET',
    );
    return TrustedNodeVaultStatus.fromJson(data);
  }

  Future<Map<String, dynamic>> _request(
    String path, {
    required String method,
    Map<String, dynamic>? data,
    Map<String, dynamic>? headers,
    bool allowRecoveryCode = false,
  }) async {
    if (data != null && !allowRecoveryCode) _assertNoForbiddenSyncFields(data, 'payload');
    try {
      final response = await _dio.request(
        '$baseUrl$path',
        data: data,
        options: Options(
          method: method,
          contentType: data == null ? null : Headers.jsonContentType,
          headers: {
            if (token.isNotEmpty) 'Authorization': 'Bearer $token',
            if (deviceId.isNotEmpty) 'X-Khy-Device-Id': deviceId,
            if (headers != null) ...headers,
          },
        ),
      );
      final raw = response.data;
      if (raw is! Map) throw const FamilyVaultRemoteException('家庭保险库响应格式无效');
      final map = Map<String, dynamic>.from(raw);
      if (map['success'] == false) {
        throw const FamilyVaultRemoteException('家庭保险库请求被拒绝');
      }
      final inner = map['data'];
      return inner is Map ? Map<String, dynamic>.from(inner) : map;
    } on DioException catch (error) {
      final status = error.response?.statusCode;
      throw FamilyVaultRemoteException(
        status == 404 ? '可信节点未连接' : '家庭保险库服务不可用',
        status,
      );
    } on FamilyVaultRemoteException {
      rethrow;
    } catch (_) {
      throw const FamilyVaultRemoteException('家庭保险库响应格式无效');
    }
  }
}

/// Injected seam so tests and future pairing implementations can supply status
/// without coupling the vault runtime to a particular transport.
abstract class RemoteVaultStatusProbe {
  Future<TrustedNodeVaultStatus> probe(String deviceId);
}

class HttpRemoteVaultStatusProbe implements RemoteVaultStatusProbe {
  final FamilyVaultSyncClient client;

  HttpRemoteVaultStatusProbe(this.client);

  @override
  Future<TrustedNodeVaultStatus> probe(String deviceId) => client.nodeStatus(deviceId);
}

enum RemoteVaultDenyReason { unpaired, missingProbe, offline, locked, notReady, mismatch }

class RemoteVaultReadyException implements Exception {
  final RemoteVaultDenyReason reason;
  final String message;

  const RemoteVaultReadyException(this.reason, this.message);

  @override
  String toString() => 'RemoteVaultReadyException: $message';
}

class RemoteVaultGate {
  final RemoteVaultStatusProbe? probe;
  final bool Function(String deviceId) isTrustedDevice;

  RemoteVaultGate({this.probe, required this.isTrustedDevice});

  Future<TrustedNodeVaultStatus> assertReady(String deviceId) async {
    if (deviceId.trim().isEmpty || !isTrustedDevice(deviceId)) {
      throw const RemoteVaultReadyException(RemoteVaultDenyReason.unpaired, '可信节点未连接');
    }
    final activeProbe = probe;
    if (activeProbe == null) {
      throw const RemoteVaultReadyException(RemoteVaultDenyReason.missingProbe, '可信节点未连接');
    }
    final TrustedNodeVaultStatus status;
    try {
      status = await activeProbe.probe(deviceId).timeout(const Duration(seconds: 15));
    } on RemoteVaultReadyException {
      rethrow;
    } catch (_) {
      throw const RemoteVaultReadyException(RemoteVaultDenyReason.offline, '可信节点未连接');
    }
    if (status.deviceId != deviceId) {
      throw const RemoteVaultReadyException(RemoteVaultDenyReason.mismatch, '可信节点未连接');
    }
    if (!status.online) {
      throw const RemoteVaultReadyException(RemoteVaultDenyReason.offline, '可信节点未连接');
    }
    if (status.locked) {
      throw const RemoteVaultReadyException(RemoteVaultDenyReason.locked, '可信节点已锁定');
    }
    if (!status.executorReady) {
      throw const RemoteVaultReadyException(RemoteVaultDenyReason.notReady, '可信节点尚未就绪');
    }
    return status;
  }
}

const Set<String> _forbiddenSyncFields = {
  'secret', 'apikey', 'plaintext', 'passphrase', 'recoverycode', 'masterkey',
  'dek', 'kek', 'token', 'password', 'privatekey', 'accesstoken',
  'refreshtoken', 'authorization', 'credential', 'clientsecret',
};

void _assertNoForbiddenSyncFields(Object? value, String path, [Set<Object>? seen]) {
  if (value == null) return;
  final visited = seen ?? <Object>{};
  if (value is Map) {
    if (visited.contains(value)) {
      throw const FamilyVaultRemoteException('家庭保险库同步数据包含循环引用');
    }
    visited.add(value);
    try {
      for (final entry in value.entries) {
        final key = entry.key.toString().toLowerCase().replaceAll(RegExp(r'[_-]'), '');
        if (_forbiddenSyncFields.contains(key)) {
          throw const FamilyVaultRemoteException('家庭保险库同步数据禁止包含明文字段');
        }
        _assertNoForbiddenSyncFields(entry.value, '$path.${entry.key}', visited);
      }
    } finally {
      visited.remove(value);
    }
  } else if (value is List) {
    if (visited.contains(value)) {
      throw const FamilyVaultRemoteException('家庭保险库同步数据包含循环引用');
    }
    visited.add(value);
    try {
      for (var i = 0; i < value.length; i++) {
        _assertNoForbiddenSyncFields(value[i], '$path[$i]', visited);
      }
    } finally {
      visited.remove(value);
    }
  }
}
