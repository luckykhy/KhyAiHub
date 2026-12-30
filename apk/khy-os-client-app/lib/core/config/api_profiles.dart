import 'dart:convert';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:uuid/uuid.dart';

/// One saved API configuration. Secrets stay in FlutterSecureStorage together
/// with the profile list; no credentials are written to logs or public files.
class ApiProfile {
  ApiProfile({
    required this.id,
    required this.name,
    required this.baseUrl,
    required this.apiKey,
    required this.model,
    required this.systemPrompt,
    required this.updatedAt,
  });

  final String id;
  final String name;
  final String baseUrl;
  final String apiKey;
  final String model;
  final String systemPrompt;
  final int updatedAt;

  ApiProfile copyWith({
    String? id,
    String? name,
    String? baseUrl,
    String? apiKey,
    String? model,
    String? systemPrompt,
    int? updatedAt,
  }) => ApiProfile(
    id: id ?? this.id,
    name: name ?? this.name,
    baseUrl: baseUrl ?? this.baseUrl,
    apiKey: apiKey ?? this.apiKey,
    model: model ?? this.model,
    systemPrompt: systemPrompt ?? this.systemPrompt,
    updatedAt: updatedAt ?? this.updatedAt,
  );

  Map<String, dynamic> toJson() => <String, dynamic>{
    'id': id,
    'name': name,
    'base_url': baseUrl,
    'api_key': apiKey,
    'model': model,
    'system_prompt': systemPrompt,
    'updated_at': updatedAt,
  };

  factory ApiProfile.fromJson(Map<String, dynamic> json) => ApiProfile(
    id: json['id'] is String ? json['id'] as String : '',
    name: json['name'] is String ? json['name'] as String : '',
    baseUrl: json['base_url'] is String ? json['base_url'] as String : '',
    apiKey: json['api_key'] is String ? json['api_key'] as String : '',
    model: json['model'] is String ? json['model'] as String : '',
    systemPrompt: json['system_prompt'] is String
        ? json['system_prompt'] as String
        : '',
    updatedAt: json['updated_at'] is num
        ? (json['updated_at'] as num).toInt()
        : 0,
  );
}

/// Secure, local profile store. The active profile id is stored separately so
/// older installations without profiles keep working unchanged.
class ApiProfileStore {
  ApiProfileStore._();

  static final ApiProfileStore instance = ApiProfileStore._();

  static const _storage = FlutterSecureStorage();
  static const _profilesKey = 'api_profiles_v1';
  static const _activeKey = 'active_api_profile_v1';
  static const _uuid = Uuid();

  Future<List<ApiProfile>> list() async {
    try {
      final raw = await _storage.read(key: _profilesKey);
      if (raw == null || raw.isEmpty) return const <ApiProfile>[];
      final decoded = jsonDecode(raw);
      if (decoded is! List) return const <ApiProfile>[];
      final profiles = decoded
          .whereType<Map>()
          .map((item) => ApiProfile.fromJson(Map<String, dynamic>.from(item)))
          .where(
            (profile) =>
                profile.id.isNotEmpty &&
                profile.name.isNotEmpty &&
                profile.baseUrl.isNotEmpty,
          )
          .toList();
      profiles.sort((a, b) => b.updatedAt.compareTo(a.updatedAt));
      return profiles;
    } catch (_) {
      return const <ApiProfile>[];
    }
  }

  Future<ApiProfile> save(ApiProfile profile) async {
    final profiles = List<ApiProfile>.of(await list());
    final next = profile.id.isEmpty ? _uuid.v4() : profile.id;
    final saved = profile.copyWith(
      name: profile.name.trim().isEmpty ? '未命名方案' : profile.name.trim(),
      baseUrl: profile.baseUrl.trim(),
      model: profile.model.trim(),
      systemPrompt: profile.systemPrompt.trim(),
      updatedAt: DateTime.now().millisecondsSinceEpoch,
    );
    final withId = saved.id.isEmpty ? saved.copyWith(id: next) : saved;
    final index = profiles.indexWhere((item) => item.id == withId.id);
    if (index >= 0) {
      profiles[index] = withId;
    } else {
      profiles.add(withId);
    }
    await _write(profiles);
    return withId;
  }

  Future<void> delete(String id) async {
    final profiles = List<ApiProfile>.of(await list());
    profiles.removeWhere((profile) => profile.id == id);
    await _write(profiles);
    if (await activeId() == id) await setActiveId(null);
  }

  Future<String?> activeId() async {
    try {
      return await _storage.read(key: _activeKey);
    } catch (_) {
      return null;
    }
  }

  Future<void> setActiveId(String? id) async {
    try {
      if (id == null) {
        await _storage.delete(key: _activeKey);
      } else {
        await _storage.write(key: _activeKey, value: id);
      }
    } catch (_) {
      // Profile switching must fail visibly at the UI layer; the store keeps
      // its total-return contract and the caller verifies by reading back.
    }
  }

  Future<void> _write(List<ApiProfile> profiles) async {
    await _storage.write(
      key: _profilesKey,
      value: jsonEncode(profiles.map((profile) => profile.toJson()).toList()),
    );
  }
}
