import '../gateway/market_catalog.dart';
import 'direct_market_models.dart';
import 'market_http.dart';

abstract interface class MarketSourceAdapter {
  Future<List<DirectMarketEntry>> fetch(MarketSourceDefinition source);
}

class MarketAdapterRegistry {
  MarketAdapterRegistry(this.http);

  final MarketHttpClient http;

  MarketSourceAdapter adapterFor(MarketSourceDefinition source) =>
      switch (source.adapter) {
        'custom' => CustomSourceAdapter(http),
        'mcp-registry' => McpRegistryAdapter(http),
        'open-vsx' => OpenVsxAdapter(http),
        'kimi' => KimiAdapter(http),
        'stepfun' => StepfunAdapter(http),
        _ => throw DirectMarketException('不认识的插件源适配器：${source.adapter}'),
      };
}

class CustomSourceAdapter implements MarketSourceAdapter {
  const CustomSourceAdapter(this.http);

  final MarketHttpClient http;

  @override
  Future<List<DirectMarketEntry>> fetch(MarketSourceDefinition source) async {
    final entries = <DirectMarketEntry>[];
    for (final baseUrl in source.baseUrls) {
      final uri = MarketUrlGuard.requireHttpsPublic(baseUrl);
      final json = await http.getJson(uri, headers: _auth(source));
      if (marketText(json['schema']) != 'khy-market-source/v1') {
        throw const DirectMarketException(
          '自定义源 schema 必须是 khy-market-source/v1',
        );
      }
      final rows = json['entries'];
      if (rows is! List) throw const FormatException('自定义源缺少 entries 数组');
      if (rows.length > 500)
        throw const DirectMarketException('自定义源条目超过 500 条上限');
      for (final row in rows) {
        if (row is! Map) continue;
        entries.add(
          parseCustomMarketEntry(
            Map<String, dynamic>.from(row),
            sourceId: source.id,
          ),
        );
      }
    }
    return entries;
  }

  Map<String, String> _auth(MarketSourceDefinition source) =>
      source.token.isEmpty
      ? const <String, String>{}
      : <String, String>{'authorization': 'Bearer ${source.token}'};
}

class McpRegistryAdapter implements MarketSourceAdapter {
  const McpRegistryAdapter(this.http);

  final MarketHttpClient http;
  static const queries = <String>[
    'github',
    'filesystem',
    'browser',
    'database',
    'search',
    'slack',
    'notion',
    'memory',
    'fetch',
    'shell',
  ];

  @override
  Future<List<DirectMarketEntry>> fetch(MarketSourceDefinition source) async {
    final base = source.baseUrls.first.replaceAll(RegExp(r'/+$'), '');
    final rows = <Map<String, dynamic>>[];
    final seen = <String>{};
    for (final query in queries) {
      final uri = Uri.parse('$base/v0/servers').replace(
        queryParameters: <String, String>{
          'search': query,
          'limit': '20',
          'version': 'latest',
        },
      );
      final json = await http.getJson(uri);
      final servers = json['servers'];
      if (servers is! List) continue;
      for (final item in servers) {
        if (item is! Map) continue;
        final server = item['server'];
        if (server is! Map) continue;
        final name = marketText(server['name']);
        if (name.isEmpty || !seen.add(name)) continue;
        rows.add(Map<String, dynamic>.from(server));
      }
    }
    return rows.map(_entry).toList(growable: false);
  }

  DirectMarketEntry _entry(Map<String, dynamic> server) {
    final name = marketText(server['name']);
    final remotes = server['remotes'];
    Map<String, dynamic>? remote;
    if (remotes is List) {
      for (final item in remotes) {
        if (item is! Map) continue;
        final type = marketText(item['type']).toLowerCase();
        final url = marketText(item['url']);
        if ((type == 'streamable-http' || type == 'http' || type == 'sse') &&
            url.startsWith('https://')) {
          remote = Map<String, dynamic>.from(item);
          break;
        }
      }
    }
    final supported = remote != null;
    final type = remote == null ? '' : marketText(remote['type']).toLowerCase();
    final config = <String, dynamic>{
      if (remote != null) ...<String, dynamic>{
        'type': type == 'sse' ? 'sse' : 'http',
        'url': marketText(remote['url']),
      },
    };
    return DirectMarketEntry(
      id: name,
      sourceId: 'mcp-registry',
      title: marketText(server['title']).isNotEmpty
          ? marketText(server['title'])
          : name.split('/').last,
      description: marketText(server['description']),
      kind: DirectMarketEntryKind.mcp,
      supported: supported,
      version: marketText(server['version']),
      upstreamUrl: marketText(
        server['repository'] is Map ? (server['repository'] as Map)['url'] : '',
      ),
      config: config,
      unsupportedReason: supported
          ? ''
          : '该 MCP 仅提供 stdio/npm/pypi/oci 启动方式；手机端没有对应运行时。',
      raw: server,
    );
  }
}

class OpenVsxAdapter implements MarketSourceAdapter {
  const OpenVsxAdapter(this.http);

  final MarketHttpClient http;

  @override
  Future<List<DirectMarketEntry>> fetch(MarketSourceDefinition source) async {
    final base = source.baseUrls.first.replaceAll(RegExp(r'/+$'), '');
    final rows = <Map<String, dynamic>>[];
    final seen = <String>{};
    for (final query in const <String>['mcp', 'agent']) {
      final uri = Uri.parse('$base/api/-/search').replace(
        queryParameters: <String, String>{
          'query': query,
          'size': '12',
          'sortBy': 'downloadCount',
          'sortOrder': 'desc',
        },
      );
      final json = await http.getJson(uri);
      final extensions = json['extensions'];
      if (extensions is! List) continue;
      for (final item in extensions) {
        if (item is! Map) continue;
        final namespace = marketText(item['namespace']);
        final name = marketText(item['name']);
        final id = '$namespace.$name';
        if (id.isEmpty || !seen.add(id)) continue;
        rows.add(Map<String, dynamic>.from(item));
      }
    }
    return rows
        .map((row) {
          final id =
              '${marketText(row['namespace'])}.${marketText(row['name'])}';
          return DirectMarketEntry(
            id: id,
            sourceId: source.id,
            title: marketText(row['displayName']).isNotEmpty
                ? marketText(row['displayName'])
                : id,
            description: marketText(row['description']),
            kind: DirectMarketEntryKind.plugin,
            supported: false,
            version: marketText(row['version']),
            upstreamUrl:
                '$base/${marketText(row['namespace'])}/${marketText(row['name'])}',
            unsupportedReason: 'Open VSX 扩展需要 VS Code 宿主，手机端仅浏览。',
            raw: row,
          );
        })
        .toList(growable: false);
  }
}

class KimiAdapter implements MarketSourceAdapter {
  const KimiAdapter(this.http);

  final MarketHttpClient http;
  static const manifestCandidates = <String>[
    'kimi.plugin.json',
    '.kimi-plugin/plugin.json',
  ];

  @override
  Future<List<DirectMarketEntry>> fetch(MarketSourceDefinition source) async {
    final entries = <DirectMarketEntry>[];
    for (final marketUrl in source.baseUrls) {
      final market = await http.getJson(
        MarketUrlGuard.requireHttpsPublic(marketUrl),
      );
      final plugins = market['plugins'];
      if (plugins is! List) continue;
      for (final item in plugins) {
        if (item is! Map) continue;
        final plugin = Map<String, dynamic>.from(item);
        final sourceUrl = marketText(plugin['source']);
        if (sourceUrl.isEmpty) continue;
        final manifest = await _manifest(sourceUrl, source);
        final skills = manifest?['skills'];
        final skillRows = skills is List
            ? skills
            : skills is String
            ? <String>[skills]
            : const <String>[];
        final id = marketText(plugin['id']).isNotEmpty
            ? marketText(plugin['id'])
            : sourceUrl;
        final title = marketText(plugin['displayName']).isNotEmpty
            ? marketText(plugin['displayName'])
            : marketText(manifest?['name']).isNotEmpty
            ? marketText(manifest?['name'])
            : id;
        final supported = skillRows.isNotEmpty;
        entries.add(
          DirectMarketEntry(
            id: id,
            sourceId: source.id,
            title: title,
            description: marketText(manifest?['description']),
            kind: supported
                ? DirectMarketEntryKind.skill
                : DirectMarketEntryKind.plugin,
            supported: supported,
            version: marketText(manifest?['version']),
            upstreamUrl: sourceUrl,
            capabilities: skillRows
                .map(marketText)
                .where((value) => value.isNotEmpty)
                .toList(growable: false),
            unsupportedReason: supported
                ? ''
                : '该 Kimi 插件没有可移植的 skills 目录；命令/hooks/agent 形态手机端暂不支持。',
            raw: <String, dynamic>{
              'plugin': plugin,
              'manifest': manifest,
              'skills': skillRows,
            },
          ),
        );
      }
    }
    return entries;
  }

  Future<Map<String, dynamic>?> _manifest(
    String sourceUrl,
    MarketSourceDefinition source,
  ) async {
    final github = _github(sourceUrl);
    if (github == null) return null;
    final ref = github.ref.isEmpty ? 'HEAD' : github.ref;
    final roots = <String>[
      if (github.subdir.isNotEmpty)
        '${source.rawBaseUrl}/${github.owner}/${github.repo}/$ref/${github.subdir}',
      '${source.rawBaseUrl}/${github.owner}/${github.repo}/$ref',
    ];
    for (final root in roots) {
      for (final candidate in manifestCandidates) {
        try {
          return await http.getJson(
            MarketUrlGuard.requireHttpsPublic('$root/$candidate'),
          );
        } on DirectMarketException {
          continue;
        }
      }
    }
    return null;
  }

  _GitHubSource? _github(String raw) {
    final uri = Uri.tryParse(raw);
    if (uri == null || uri.host.toLowerCase() != 'github.com') return null;
    final parts = uri.pathSegments.where((part) => part.isNotEmpty).toList();
    if (parts.length < 2) return null;
    var ref = '';
    var subdir = '';
    if (parts.length >= 4 && parts[2] == 'tree') {
      ref = parts[3];
      subdir = parts.sublist(4).join('/');
    }
    return _GitHubSource(
      parts[0],
      parts[1].replaceAll(RegExp(r'\.git$'), ''),
      ref,
      subdir,
    );
  }
}

class _GitHubSource {
  const _GitHubSource(this.owner, this.repo, this.ref, this.subdir);

  final String owner;
  final String repo;
  final String ref;
  final String subdir;
}

class StepfunAdapter implements MarketSourceAdapter {
  const StepfunAdapter(this.http);

  final MarketHttpClient http;
  static const service = 'step.seafood.catalog.CatalogService';
  static const types = <int>[2, 3, 6, 1, 4, 5];

  @override
  Future<List<DirectMarketEntry>> fetch(MarketSourceDefinition source) async {
    final base = source.baseUrls.first.replaceAll(RegExp(r'/+$'), '');
    final entries = <DirectMarketEntry>[];
    for (final type in types) {
      final json = await http.postJson(
        Uri.parse('$base/api/$service/SearchAssets'),
        headers: const <String, String>{'connect-protocol-version': '1'},
        body: <String, dynamic>{'assetType': type, 'pageSize': 20},
      );
      final items = json['items'];
      if (items is! List) continue;
      for (final item in items) {
        if (item is! Map) continue;
        final row = Map<String, dynamic>.from(item);
        final assetId = marketText(row['assetId']);
        if (assetId.isEmpty) continue;
        final name = marketText(row['name']).isNotEmpty
            ? marketText(row['name'])
            : marketText(row['displayName']);
        final supported = type == 2;
        entries.add(
          DirectMarketEntry(
            id: assetId,
            sourceId: source.id,
            title: name.isEmpty ? assetId : name,
            description: marketText(row['longDescription']).isNotEmpty
                ? marketText(row['longDescription'])
                : marketText(row['description']),
            kind: supported
                ? DirectMarketEntryKind.skill
                : DirectMarketEntryKind.plugin,
            supported: supported,
            version: marketText(row['latestSemver']),
            upstreamUrl: '$base/asset/${Uri.encodeComponent(assetId)}',
            unsupportedReason: supported
                ? ''
                : '该阶跃资产不是 Skill；手机端暂不执行 OpenClaw 插件/agent/触发器/通信器。',
            raw: row,
          ),
        );
      }
    }
    return entries;
  }
}
