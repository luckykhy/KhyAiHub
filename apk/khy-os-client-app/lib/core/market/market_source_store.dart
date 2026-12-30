import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart' as crypto;
import 'package:flutter/services.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

import 'direct_market_models.dart';
import 'market_http.dart';

class MarketSourceStore {
  MarketSourceStore._({
    required Future<Directory> Function() resolveRoot,
    AssetBundle? bundle,
    FlutterSecureStorage? storage,
  }) : _resolveRoot = resolveRoot,
       _bundle = bundle ?? rootBundle,
       _storage = storage ?? const FlutterSecureStorage();

  factory MarketSourceStore.forTesting({
    required Future<Directory> Function() resolveRoot,
    AssetBundle? bundle,
    FlutterSecureStorage? storage,
  }) => MarketSourceStore._(
    resolveRoot: resolveRoot,
    bundle: bundle,
    storage: storage,
  );

  static final MarketSourceStore instance = MarketSourceStore._(
    resolveRoot: () async => Directory(
      p.join((await getApplicationSupportDirectory()).path, 'market'),
    ),
  );

  final Future<Directory> Function() _resolveRoot;
  final AssetBundle _bundle;
  final FlutterSecureStorage _storage;
  List<MarketSourceDefinition>? _custom;

  Future<List<MarketSourceDefinition>> builtins() async {
    final raw = await _bundle.loadString('assets/market_sources.json');
    final json = jsonDecode(raw) as Map<String, dynamic>;
    final rows = json['sources'];
    if (rows is! List) throw const FormatException('内置插件源清单缺少 sources 数组');
    return rows
        .whereType<Map>()
        .map(
          (row) =>
              MarketSourceDefinition.fromJson(Map<String, dynamic>.from(row)),
        )
        .where((source) => source.builtin)
        .toList(growable: false);
  }

  Future<List<MarketSourceDefinition>> list() async {
    final custom = await _customSources();
    final authorized = <MarketSourceDefinition>[];
    for (final source in custom) {
      authorized.add(source.copyWith(token: await tokenFor(source.id)));
    }
    return <MarketSourceDefinition>[...await builtins(), ...authorized];
  }

  Future<MarketSourceDefinition> addCustomSource(
    String rawUrl, {
    String? title,
  }) async {
    final uri = MarketUrlGuard.requireHttpsPublic(rawUrl);
    if (!uri.path.endsWith('.json')) {
      throw const DirectMarketException('自定义插件源地址必须指向 JSON 清单（.json）');
    }
    final id =
        'custom-${crypto.sha256.convert(utf8.encode(uri.toString())).toString().substring(0, 16)}';
    final existing = (await _customSources())
        .where((source) => source.id == id)
        .toList();
    if (existing.isNotEmpty) return existing.first;
    final source = MarketSourceDefinition(
      id: id,
      title: title?.trim().isNotEmpty == true ? title!.trim() : uri.host,
      adapter: 'custom',
      baseUrls: <String>[uri.toString()],
      builtin: false,
      trusted: true,
      note: '用户添加的自定义插件源',
    );
    final next = <MarketSourceDefinition>[...await _customSources(), source];
    await _writeCustom(next);
    return source;
  }

  Future<void> setTrusted(String id, bool trusted) async {
    final next = (await _customSources())
        .map((source) {
          return source.id == id ? source.copyWith(trusted: trusted) : source;
        })
        .toList(growable: false);
    await _writeCustom(next);
  }

  Future<void> removeCustomSource(String id) async {
    final next = (await _customSources())
        .where((source) => source.id != id)
        .toList(growable: false);
    await _writeCustom(next);
    await _storage.delete(key: _tokenKey(id));
  }

  Future<void> setToken(String id, String token) async {
    if (token.trim().isEmpty) {
      await _storage.delete(key: _tokenKey(id));
      return;
    }
    await _storage.write(key: _tokenKey(id), value: token.trim());
  }

  Future<String> tokenFor(String id) async =>
      await _storage.read(key: _tokenKey(id)) ?? '';

  String _tokenKey(String id) => 'khy_market_source_token_$id';

  Future<List<MarketSourceDefinition>> _customSources() async {
    final cached = _custom;
    if (cached != null) return cached;
    final root = await _resolveRoot();
    await root.create(recursive: true);
    final file = File(p.join(root.path, 'sources.json'));
    if (!file.existsSync()) {
      _custom = <MarketSourceDefinition>[];
      return _custom!;
    }
    final decoded = jsonDecode(await file.readAsString());
    final rows = decoded is Map ? decoded['sources'] : null;
    if (rows is! List) {
      throw const FormatException('sources.json 缺少 sources 数组');
    }
    final sources = rows
        .whereType<Map>()
        .map(
          (row) =>
              MarketSourceDefinition.fromJson(Map<String, dynamic>.from(row)),
        )
        .where((source) => !source.builtin)
        .toList(growable: false);
    _custom = sources;
    return sources;
  }

  Future<void> _writeCustom(List<MarketSourceDefinition> sources) async {
    final root = await _resolveRoot();
    await root.create(recursive: true);
    final file = File(p.join(root.path, 'sources.json'));
    final temp = File('${file.path}.tmp');
    await temp.writeAsString(
      jsonEncode(<String, dynamic>{
        'schema': 'khy-market-sources/1',
        'sources': sources
            .map((source) => source.toJson())
            .toList(growable: false),
      }),
      flush: true,
    );
    await temp.rename(file.path);
    _custom = sources;
  }
}
