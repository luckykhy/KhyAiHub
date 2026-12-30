import 'dart:convert';
import 'dart:typed_data';

import '../crypto/family_vault_crypto.dart';

/// Secret-free key binding embedded in a Profile record.
class FamilyKeyBinding {
  final String bindingId;
  final String keyId;
  final String provider;
  final int priority;
  final bool enabled;

  const FamilyKeyBinding({
    required this.bindingId,
    required this.keyId,
    this.provider = '',
    this.priority = 0,
    this.enabled = true,
  });

  Map<String, dynamic> toJson() => {
        'bindingId': bindingId,
        'keyId': keyId,
        'provider': provider,
        'priority': priority,
        'enabled': enabled,
      };

  factory FamilyKeyBinding.fromJson(Map<String, dynamic> json) => FamilyKeyBinding(
        bindingId: _requiredString(json['bindingId'], 'bindingId'),
        keyId: _requiredString(json['keyId'], 'keyId'),
        provider: json['provider']?.toString() ?? '',
        priority: (json['priority'] as num?)?.toInt() ?? 0,
        enabled: json['enabled'] is bool ? json['enabled'] as bool : true,
      );

  @override
  String toString() => 'FamilyKeyBinding(bindingId: $bindingId, keyId: $keyId, enabled: $enabled)';
}

/// Three warn-only daily ceilings. They never block a request; the UI and caller
/// surface a warning after a ceiling is reached.
class FamilyDailyBudget {
  final int totalTokens;
  final int costMicroUsd;
  final int requestCount;
  final double warnRatio;

  const FamilyDailyBudget({
    this.totalTokens = 0,
    this.costMicroUsd = 0,
    this.requestCount = 0,
    this.warnRatio = 0.8,
  });

  bool get enabled => totalTokens > 0 || costMicroUsd > 0 || requestCount > 0;

  Map<String, dynamic> toDailyJson() => {
        'tokens': totalTokens,
        'costMicroUsd': costMicroUsd,
        'requests': requestCount,
      };

  Map<String, dynamic> toJson() => {
        'daily': toDailyJson(),
        'warnRatio': warnRatio,
      };

  factory FamilyDailyBudget.fromJson(Map<String, dynamic> json) {
    final rawDaily = json['daily'];
    final daily = rawDaily is Map ? Map<String, dynamic>.from(rawDaily) : json;
    return FamilyDailyBudget(
      totalTokens: _nonNegativeInt(daily['tokens'] ?? daily['totalTokens']),
      costMicroUsd: _nonNegativeInt(daily['costMicroUsd']),
      requestCount: _nonNegativeInt(daily['requests'] ?? daily['requestCount']),
      warnRatio: (json['warnRatio'] as num?)?.toDouble() ?? 0.8,
    );
  }

  FamilyDailyBudget copyWith({int? totalTokens, int? costMicroUsd, int? requestCount, double? warnRatio}) =>
      FamilyDailyBudget(
        totalTokens: totalTokens ?? this.totalTokens,
        costMicroUsd: costMicroUsd ?? this.costMicroUsd,
        requestCount: requestCount ?? this.requestCount,
        warnRatio: warnRatio ?? this.warnRatio,
      );
}

enum FamilyBudgetWarningKind { tokens, cost, requests }

class FamilyBudgetWarning {
  final FamilyBudgetWarningKind kind;
  final int used;
  final int limit;

  const FamilyBudgetWarning(this.kind, this.used, this.limit);

  String get label {
    switch (kind) {
      case FamilyBudgetWarningKind.tokens:
        return '每日 Token 预算';
      case FamilyBudgetWarningKind.cost:
        return '每日费用预算';
      case FamilyBudgetWarningKind.requests:
        return '每日请求预算';
    }
  }

  String get displayValue => kind == FamilyBudgetWarningKind.cost
      ? '${(used / 1000000).toStringAsFixed(2)} / ${(limit / 1000000).toStringAsFixed(2)} USD'
      : '$used / $limit';
}

class FamilyBudgetUsage {
  final int totalTokens;
  final int costMicroUsd;
  final int requestCount;

  const FamilyBudgetUsage({
    this.totalTokens = 0,
    this.costMicroUsd = 0,
    this.requestCount = 0,
  });

  List<FamilyBudgetWarning> warnings(FamilyDailyBudget budget) {
    final result = <FamilyBudgetWarning>[];
    void check(FamilyBudgetWarningKind kind, int limit, int used) {
      final ratio = budget.warnRatio <= 0 || budget.warnRatio > 1 ? 0.8 : budget.warnRatio;
      if (limit > 0 && used >= limit * ratio) result.add(FamilyBudgetWarning(kind, used, limit));
    }

    check(FamilyBudgetWarningKind.tokens, budget.totalTokens, totalTokens);
    check(FamilyBudgetWarningKind.cost, budget.costMicroUsd, costMicroUsd);
    check(FamilyBudgetWarningKind.requests, budget.requestCount, requestCount);
    return result;
  }
}

/// Profile JSON is synchronized as ciphertext. It contains no provider secret.
class FamilyProfile {
  final String profileId;
  final String displayName;
  final String provider;
  final String endpoint;
  final String defaultModel;
  final String timezone;
  final FamilyDailyBudget budget;
  final List<FamilyKeyBinding> keyBindings;
  final int schemaVersion;

  const FamilyProfile({
    required this.profileId,
    required this.displayName,
    this.provider = '',
    this.endpoint = '',
    this.defaultModel = '',
    this.timezone = 'UTC',
    this.budget = const FamilyDailyBudget(),
    this.keyBindings = const [],
    this.schemaVersion = 1,
  });

  Map<String, dynamic> toJson() => {
        'profileId': profileId,
        'schemaVersion': schemaVersion,
        'displayName': displayName,
        'provider': provider,
        'endpoint': endpoint,
        'defaultModel': defaultModel,
        'timezone': timezone,
        'budget': budget.toJson(),
        'keyBindings': keyBindings.map((binding) => binding.toJson()).toList(),
      };

  factory FamilyProfile.fromJson(Map<String, dynamic> json) {
    final rawBindings = json['keyBindings'];
    final bindings = rawBindings is List
        ? rawBindings.whereType<Map>().map((item) => FamilyKeyBinding.fromJson(Map<String, dynamic>.from(item))).toList(growable: false)
        : const <FamilyKeyBinding>[];
    final rawBudget = json['budget'];
    return FamilyProfile(
      profileId: _requiredString(json['profileId'], 'profileId'),
      displayName: json['displayName']?.toString() ?? json['name']?.toString() ?? json['profileId']?.toString() ?? '',
      provider: json['provider']?.toString() ?? '',
      endpoint: json['endpoint']?.toString() ?? '',
      defaultModel: json['defaultModel']?.toString() ?? '',
      timezone: json['timezone']?.toString() ?? 'UTC',
      budget: rawBudget is Map ? FamilyDailyBudget.fromJson(Map<String, dynamic>.from(rawBudget)) : const FamilyDailyBudget(),
      keyBindings: bindings,
      schemaVersion: (json['schemaVersion'] as num?)?.toInt() ?? 1,
    );
  }

  FamilyProfile copyWith({
    String? profileId,
    String? displayName,
    String? provider,
    String? endpoint,
    String? defaultModel,
    String? timezone,
    FamilyDailyBudget? budget,
    List<FamilyKeyBinding>? keyBindings,
  }) =>
      FamilyProfile(
        profileId: profileId ?? this.profileId,
        displayName: displayName ?? this.displayName,
        provider: provider ?? this.provider,
        endpoint: endpoint ?? this.endpoint,
        defaultModel: defaultModel ?? this.defaultModel,
        timezone: timezone ?? this.timezone,
        budget: budget ?? this.budget,
        keyBindings: keyBindings ?? this.keyBindings,
        schemaVersion: schemaVersion,
      );

  @override
  String toString() => 'FamilyProfile(profileId: $profileId, displayName: $displayName)';
}

/// Holds a provider secret as bytes so toString/diagnostics cannot expose it.
class FamilyKeySecret {
  final Uint8List _bytes;

  FamilyKeySecret(String secret) : _bytes = Uint8List.fromList(utf8.encode(secret));

  FamilyKeySecret.fromBytes(Uint8List bytes) : _bytes = Uint8List.fromList(bytes);

  Uint8List get bytes => _bytes;

  String asString() => utf8.decode(_bytes);

  void clear() => zeroBytes(_bytes);

  @override
  String toString() => 'FamilyKeySecret(<redacted>)';
}

class FamilyKeyRecord {
  final String keyId;
  final String provider;
  final String label;
  final String endpoint;
  final FamilyKeySecret secret;
  final int schemaVersion;

  FamilyKeyRecord({
    required this.keyId,
    required this.secret,
    this.provider = '',
    this.label = '',
    this.endpoint = '',
    this.schemaVersion = 1,
  });

  Map<String, dynamic> toJson() => {
        'keyId': keyId,
        'schemaVersion': schemaVersion,
        'provider': provider,
        'label': label,
        'endpoint': endpoint,
        'secret': secret.asString(),
      };

  factory FamilyKeyRecord.fromJson(Map<String, dynamic> json) => FamilyKeyRecord(
        keyId: _requiredString(json['keyId'], 'keyId'),
        provider: json['provider']?.toString() ?? '',
        label: json['label']?.toString() ?? '',
        endpoint: json['endpoint']?.toString() ?? '',
        secret: FamilyKeySecret(_requiredString(json['secret'], 'secret')),
        schemaVersion: (json['schemaVersion'] as num?)?.toInt() ?? 1,
      );

  Map<String, dynamic> toPublicJson() => {
        'keyId': keyId,
        'provider': provider,
        'label': label,
        'endpoint': endpoint,
      };

  @override
  String toString() => 'FamilyKeyRecord(keyId: $keyId, provider: $provider)';
}

/// Public status shape; contains no key, token, passphrase or ciphertext.
class FamilyVaultStatus {
  final bool configured;
  final bool locked;
  final String familyId;
  final int revision;
  final String activeProfileId;
  final int profileCount;
  final int pendingRecords;

  const FamilyVaultStatus({
    this.configured = false,
    this.locked = true,
    this.familyId = '',
    this.revision = 0,
    this.activeProfileId = '',
    this.profileCount = 0,
    this.pendingRecords = 0,
  });

  Map<String, dynamic> toJson() => {
        'configured': configured,
        'locked': locked,
        'familyId': familyId,
        'revision': revision,
        'activeProfileId': activeProfileId,
        'profileCount': profileCount,
        'pendingRecords': pendingRecords,
      };
}

class FamilyVaultCiphertextRecord {
  final String kind;
  final String recordId;
  final int revision;
  final int changeRevision;
  final int keyVersion;
  final bool deleted;
  final Map<String, dynamic>? envelope;
  final int updatedAt;

  const FamilyVaultCiphertextRecord({
    required this.kind,
    required this.recordId,
    required this.revision,
    this.changeRevision = 0,
    required this.keyVersion,
    this.deleted = false,
    this.envelope,
    this.updatedAt = 0,
  });

  Map<String, dynamic> toJson() => {
        'kind': kind,
        'recordId': recordId,
        'revision': revision,
        'changeRevision': changeRevision,
        'keyVersion': keyVersion,
        'deleted': deleted,
        'envelope': envelope,
        'updatedAt': updatedAt,
      };

  factory FamilyVaultCiphertextRecord.fromJson(Map<String, dynamic> json) {
    final rawEnvelope = json['envelope'];
    return FamilyVaultCiphertextRecord(
      kind: _requiredString(json['kind'], 'kind'),
      recordId: _requiredString(json['recordId'], 'recordId'),
      revision: (json['revision'] as num?)?.toInt() ?? 0,
      changeRevision: (json['changeRevision'] as num?)?.toInt() ?? (json['revision'] as num?)?.toInt() ?? 0,
      keyVersion: (json['keyVersion'] as num?)?.toInt() ?? 1,
      deleted: json['deleted'] is bool ? json['deleted'] as bool : false,
      envelope: rawEnvelope is Map ? Map<String, dynamic>.from(rawEnvelope) : null,
      updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
    );
  }
}

String _requiredString(Object? value, String field) {
  if (value is! String || value.isEmpty) {
    throw const FamilyVaultException(FamilyVaultErrorCode.invalidSchema, 'Required string field is missing', 'json');
  }
  return value;
}

int _nonNegativeInt(Object? value) => value is num && value.isFinite && value > 0 ? value.toInt() : 0;
