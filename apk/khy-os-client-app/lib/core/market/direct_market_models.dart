import 'dart:convert';

import '../gateway/market_catalog.dart';

enum DirectMarketEntryKind { skill, mcp, plugin }

class MarketSourceDefinition {
  const MarketSourceDefinition({
    required this.id,
    required this.title,
    required this.adapter,
    required this.baseUrls,
    required this.builtin,
    required this.trusted,
    this.rawBaseUrl = '',
    this.browseOnly = false,
    this.note = '',
    this.token = '',
  });

  final String id;
  final String title;
  final String adapter;
  final List<String> baseUrls;
  final bool builtin;
  final bool trusted;
  final String rawBaseUrl;
  final bool browseOnly;
  final String note;
  final String token;

  MarketSourceDefinition copyWith({bool? trusted, String? token}) =>
      MarketSourceDefinition(
        id: id,
        title: title,
        adapter: adapter,
        baseUrls: baseUrls,
        builtin: builtin,
        trusted: trusted ?? this.trusted,
        rawBaseUrl: rawBaseUrl,
        browseOnly: browseOnly,
        note: note,
        token: token ?? this.token,
      );

  Map<String, dynamic> toJson() => <String, dynamic>{
    'id': id,
    'title': title,
    'adapter': adapter,
    'baseUrls': baseUrls,
    'builtin': builtin,
    'trusted': trusted,
    if (rawBaseUrl.isNotEmpty) 'rawBaseUrl': rawBaseUrl,
    'browseOnly': browseOnly,
    'note': note,
  };

  factory MarketSourceDefinition.fromJson(Map<String, dynamic> json) {
    final baseUrls = marketStrings(json['baseUrls']);
    if (baseUrls.isEmpty) {
      throw const FormatException('插件源缺少 baseUrls');
    }
    return MarketSourceDefinition(
      id: marketText(json['id']),
      title: marketText(json['title']),
      adapter: marketText(json['adapter']),
      baseUrls: baseUrls,
      builtin: json['builtin'] == true,
      trusted: json['trusted'] == true,
      rawBaseUrl: marketText(json['rawBaseUrl']),
      browseOnly: json['browseOnly'] == true,
      note: marketText(json['note']),
    );
  }
}

class DirectMarketEntry {
  const DirectMarketEntry({
    required this.id,
    required this.sourceId,
    required this.title,
    required this.description,
    required this.kind,
    required this.supported,
    this.version = '',
    this.upstreamUrl = '',
    this.packageUrl = '',
    this.sha256 = '',
    this.size = 0,
    this.capabilities = const <String>[],
    this.config = const <String, dynamic>{},
    this.unsupportedReason = '',
    this.installed = false,
    this.raw = const <String, dynamic>{},
  });

  final String id;
  final String sourceId;
  final String title;
  final String description;
  final DirectMarketEntryKind kind;
  final bool supported;
  final String version;
  final String upstreamUrl;
  final String packageUrl;
  final String sha256;
  final int size;
  final List<String> capabilities;
  final Map<String, dynamic> config;
  final String unsupportedReason;
  final bool installed;
  final Map<String, dynamic> raw;

  String get market => switch (kind) {
    DirectMarketEntryKind.skill => 'skill',
    DirectMarketEntryKind.mcp => 'mcp',
    DirectMarketEntryKind.plugin => 'extension',
  };

  Map<String, dynamic> toMarketEntry() => <String, dynamic>{
    'marketId': id,
    'name': title,
    'displayName': title,
    'upstreamUrl': upstreamUrl,
    'type': kind.name,
    'khyosMarket': market,
    'compat': supported ? 'direct' : 'blocked',
    'compatNote': supported ? '' : unsupportedReason,
    'license': 'unknown',
    'what': description,
    'version': version,
    'installed': installed,
    'direct': true,
    'sourceId': sourceId,
    'packageUrl': packageUrl,
    'sha256': sha256,
    'size': size,
    'capabilities': capabilities,
    'mcpConfig': config,
    'unsupportedReason': unsupportedReason,
    'raw': raw,
    'installSpec': <String, dynamic>{
      'mode': kind.name,
      if (packageUrl.isNotEmpty) 'packageUrl': packageUrl,
      if (sha256.isNotEmpty) 'sha256': sha256,
      if (size > 0) 'size': size,
      if (config.isNotEmpty) 'config': config,
    },
  };
}

class DirectMarketCatalog {
  const DirectMarketCatalog({
    required this.ecosystems,
    required this.sources,
    required this.warnings,
    required this.fetchedAt,
  });

  final List<EcoMarket> ecosystems;
  final List<MarketSourceDefinition> sources;
  final List<String> warnings;
  final String fetchedAt;

  MarketCatalogPayload toPayload({Set<String> installed = const <String>{}}) {
    final markets = ecosystems
        .map((market) {
          final entries = market.entries
              .map((raw) {
                final entry = Map<String, dynamic>.from(raw);
                final id = marketText(entry['marketId']);
                entry['installed'] = installed.contains(id);
                return entry;
              })
              .toList(growable: false);
          return EcoMarket(
            eco: market.eco,
            title: market.title,
            live: market.live,
            surveyedAt: market.surveyedAt,
            entries: entries,
            blocked: market.blocked,
            marketplaces: market.marketplaces,
            uncertainties: market.uncertainties,
            counts: market.counts,
          );
        })
        .toList(growable: false);

    return MarketCatalogPayload(
      ecosystems: markets,
      rules: const <String>[],
      licenseGate: '手机直连模式：内置源使用 HTTPS 与固定源白名单；自定义源需显式信任并提供 SHA-256。',
      generatedAt: fetchedAt,
      fetchedAt: fetchedAt,
      refreshing: false,
      refreshStartedAt: '',
      refreshError: '',
      sources: sources
          .map(
            (source) => MarketSourceStatus(
              id: source.id,
              title: source.title,
              kind: source.builtin ? 'builtin' : 'custom',
              status: 'ok',
              eco: source.id,
              entries: markets
                  .where((market) => market.eco == source.id)
                  .fold<int>(0, (sum, market) => sum + market.entries.length),
              blocked: 0,
              fetchedAt: fetchedAt,
              message: source.note,
            ),
          )
          .toList(growable: false),
      totals: null,
      degraded: '',
      warnings: warnings,
    );
  }
}

class DirectMarketException implements Exception {
  const DirectMarketException(this.message, {this.code = 'market_failed'});

  final String message;
  final String code;

  @override
  String toString() => message;
}

DirectMarketEntry parseCustomMarketEntry(
  Map<String, dynamic> json, {
  required String sourceId,
}) {
  final id = marketText(json['id']).trim();
  final title = marketText(json['name']).trim();
  final kindRaw = marketText(json['kind']).trim().toLowerCase();
  if (id.isEmpty || title.isEmpty) {
    throw const FormatException('条目缺少 id 或 name');
  }
  final kind = switch (kindRaw) {
    'skill' => DirectMarketEntryKind.skill,
    'mcp' => DirectMarketEntryKind.mcp,
    'plugin' => DirectMarketEntryKind.plugin,
    _ => throw FormatException('不支持的条目类型：$kindRaw'),
  };
  final packageUrl = marketText(json['packageUrl']).trim();
  final sha256 = marketText(json['sha256']).trim().toLowerCase();
  final size = marketInt(json['size']);
  final config = json['config'] is Map
      ? marketMap(json['config'])
      : <String, dynamic>{};
  if (kind == DirectMarketEntryKind.mcp) {
    if (config.isEmpty) throw const FormatException('MCP 条目缺少 config');
  } else {
    if (packageUrl.isEmpty ||
        !RegExp(r'^[a-f0-9]{64}$').hasMatch(sha256) ||
        size <= 0) {
      throw const FormatException('包条目必须提供 packageUrl、64 位 sha256 与正整数 size');
    }
  }
  return DirectMarketEntry(
    id: id,
    sourceId: sourceId,
    title: title,
    description: marketText(json['description']),
    kind: kind,
    supported: true,
    version: marketText(json['version']),
    upstreamUrl: marketText(json['upstreamUrl']),
    packageUrl: packageUrl,
    sha256: sha256,
    size: size,
    capabilities: marketStrings(json['capabilities']),
    config: config,
    raw: json,
  );
}

String marketCanonicalJson(Object? value) => jsonEncode(value);
