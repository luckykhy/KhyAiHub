import 'dart:convert';
import 'dart:io';

import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

import '../gateway/market_catalog.dart';
import 'direct_market_models.dart';
import 'market_http.dart';
import 'market_source_adapters.dart';
import 'market_source_store.dart';

typedef DirectMarketInstall = Future<MarketInstallResult> Function(
  Map<String, dynamic> entry, {
  Map<String, String> env,
  Map<String, String> headers,
});

class DirectMarketClient implements MarketClientPort {
  DirectMarketClient({
    MarketSourceStore? sources,
    MarketHttpClient? http,
    this.installer,
    this.installedIds,
    Future<Directory> Function()? resolveRoot,
  }) : _sources = sources ?? MarketSourceStore.instance,
       _http = http ?? MarketHttpClient(),
       _resolveRoot =
           resolveRoot ??
           (() async => Directory(
             p.join((await getApplicationSupportDirectory()).path, 'market'),
           ));

  static const catalogTtl = Duration(minutes: 15);

  final MarketSourceStore _sources;
  final MarketHttpClient _http;
  final DirectMarketInstall? installer;
  final Future<Set<String>> Function()? installedIds;
  final Future<Directory> Function() _resolveRoot;

  @override
  Future<MarketCatalogPayload> load({bool force = false}) async {
    if (!force) {
      final cached = await _readCache();
      if (cached != null) return cached.copyInstalled(await _installed());
    }

    final sources = await _sources.list();
    final fetchedAt = DateTime.now().toUtc().toIso8601String();
    final results = await Future.wait(
      sources.map((source) => _fetchSource(source, fetchedAt)),
    );
    final markets = <EcoMarket>[];
    final statuses = <MarketSourceStatus>[];
    final warnings = <String>[];
    for (final result in results) {
      final market = result.$1;
      if (market != null) markets.add(market);
      statuses.add(result.$2);
      final warning = result.$3;
      if (warning != null) warnings.add(warning);
    }

    if (markets.isEmpty) {
      final stale = await _readCache(allowStale: true);
      if (stale != null) {
        return stale.copyInstalled(await _installed()).copyWarnings(<String>[
          ...stale.warnings,
          '本次刷新失败，显示上次缓存：${warnings.join('；')}',
        ]);
      }
      throw const DirectMarketException('所有插件源都读取失败：请检查网络后重试。');
    }

    final payload = MarketCatalogPayload(
      ecosystems: markets,
      rules: const <String>[],
      licenseGate: '手机直连模式：内置源使用 HTTPS 与固定源白名单；自定义源需显式信任并提供 SHA-256。',
      generatedAt: fetchedAt,
      fetchedAt: fetchedAt,
      refreshing: false,
      refreshStartedAt: '',
      refreshError: '',
      sources: statuses,
      totals: null,
      degraded: warnings.isEmpty ? '' : warnings.join('\n'),
      warnings: warnings,
    ).copyInstalled(await _installed());
    await _writeCache(payload);
    return payload;
  }

  Future<(EcoMarket?, MarketSourceStatus, String?)> _fetchSource(
    MarketSourceDefinition source,
    String fetchedAt,
  ) async {
    try {
      final adapter = MarketAdapterRegistry(_http).adapterFor(source);
      final entries = await adapter
          .fetch(source)
          .timeout(const Duration(seconds: 30));
      final supported = entries
          .where((entry) => entry.supported)
          .toList(growable: false);
      final blocked = entries
          .where((entry) => !entry.supported)
          .map(
            (entry) => <String, dynamic>{
              'name': entry.title,
              'upstreamUrl': entry.upstreamUrl,
              'compat': 'blocked',
              'reason': entry.unsupportedReason,
            },
          )
          .toList(growable: false);
      return (
        EcoMarket(
          eco: source.id,
          title: source.title,
          live: true,
          surveyedAt: fetchedAt.split('T').first,
          entries: supported
              .map((entry) => entry.toMarketEntry())
              .toList(growable: false),
          blocked: blocked,
          marketplaces: <Map<String, dynamic>>[
            <String, dynamic>{
              'name': source.title,
              'url': source.baseUrls.first,
              'kind': source.builtin ? '内置直连源' : '自定义源',
              'note': source.note,
            },
          ],
          uncertainties: const <String>[],
          counts: <String, int>{
            'entries': supported.length,
            'blocked': blocked.length,
          },
        ),
        MarketSourceStatus(
          id: source.id,
          title: source.title,
          kind: source.builtin ? 'builtin' : 'custom',
          status: 'ok',
          eco: source.id,
          entries: supported.length,
          blocked: blocked.length,
          fetchedAt: fetchedAt,
          message: source.note,
        ),
        null,
      );
    } catch (error) {
      return (
        null,
        MarketSourceStatus(
          id: source.id,
          title: source.title,
          kind: source.builtin ? 'builtin' : 'custom',
          status: 'error',
          eco: source.id,
          entries: 0,
          blocked: 0,
          fetchedAt: fetchedAt,
          message: '$error',
        ),
        '${source.title} 读取失败：$error',
      );
    }
  }

  Future<Set<String>> _installed() async => installedIds?.call() ?? <String>{};

  Future<File> _cacheFile() async =>
      File(p.join((await _resolveRoot()).path, 'catalog.json'));

  Future<MarketCatalogPayload?> _readCache({bool allowStale = false}) async {
    try {
      final file = await _cacheFile();
      if (!file.existsSync()) return null;
      final decoded = jsonDecode(await file.readAsString());
      if (decoded is! Map) return null;
      final payload = MarketCatalogPayload.fromJson(
        Map<String, dynamic>.from(decoded),
      );
      final at = DateTime.tryParse(payload.fetchedAt);
      if (at == null) return null;
      if (!allowStale && DateTime.now().toUtc().difference(at) > catalogTtl)
        return null;
      return payload;
    } catch (_) {
      return null;
    }
  }

  Future<void> _writeCache(MarketCatalogPayload payload) async {
    try {
      final file = await _cacheFile();
      await file.parent.create(recursive: true);
      final temp = File('${file.path}.tmp');
      await temp.writeAsString(jsonEncode(payload.toJson()), flush: true);
      await temp.rename(file.path);
    } catch (_) {
      // Cache failure must never turn a successful source read into a failure.
    }
  }

  @override
  Future<MarketInstallResult> install(
    Map<String, dynamic> entry, {
    Map<String, String> env = const <String, String>{},
    Map<String, String> headers = const <String, String>{},
  }) async {
    final run = installer;
    if (run == null) throw const DirectMarketException('手机本地安装器尚未接线');
    return run(entry, env: env, headers: headers);
  }

  @override
  Future<MarketInstallResult> uninstall(Map<String, dynamic> entry) async {
    final run = installer;
    if (run == null) throw const DirectMarketException('手机本地安装器尚未接线');
    return run(entry);
  }

  void close() => _http.close();
}

extension on MarketCatalogPayload {
  MarketCatalogPayload copyInstalled(Set<String> installed) {
    return MarketCatalogPayload(
      ecosystems: ecosystems
          .map(
            (market) => EcoMarket(
              eco: market.eco,
              title: market.title,
              live: market.live,
              surveyedAt: market.surveyedAt,
              entries: market.entries
                  .map((raw) {
                    final entry = Map<String, dynamic>.from(raw);
                    entry['installed'] = installed.contains(
                      marketText(entry['marketId']),
                    );
                    return entry;
                  })
                  .toList(growable: false),
              blocked: market.blocked,
              marketplaces: market.marketplaces,
              uncertainties: market.uncertainties,
              counts: market.counts,
            ),
          )
          .toList(growable: false),
      rules: rules,
      licenseGate: licenseGate,
      generatedAt: generatedAt,
      fetchedAt: fetchedAt,
      refreshing: refreshing,
      refreshStartedAt: refreshStartedAt,
      refreshError: refreshError,
      sources: sources,
      totals: totals,
      degraded: degraded,
      warnings: warnings,
    );
  }

  MarketCatalogPayload copyWarnings(List<String> next) => MarketCatalogPayload(
    ecosystems: ecosystems,
    rules: rules,
    licenseGate: licenseGate,
    generatedAt: generatedAt,
    fetchedAt: fetchedAt,
    refreshing: refreshing,
    refreshStartedAt: refreshStartedAt,
    refreshError: refreshError,
    sources: sources,
    totals: totals,
    degraded: degraded,
    warnings: next,
  );
}
