import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart' as crypto;
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

import '../gateway/market_catalog.dart';
import '../vfs/vfs_archive.dart';
import '../vfs/vfs_exception.dart';
import 'direct_market_models.dart';
import 'market_http.dart';
import 'market_source_store.dart';

typedef PluginInstallBridge = Future<void> Function(String pluginDir);

class MarketPackageStore {
  MarketPackageStore._({
    required Future<Directory> Function() resolveRoot,
    http.Client? client,
    this.installPlugin,
    this.checkDns = true,
  }) : _resolveRoot = resolveRoot,
       _client = client ?? http.Client();

  factory MarketPackageStore.forTesting({
    required Future<Directory> Function() resolveRoot,
    http.Client? client,
    PluginInstallBridge? installPlugin,
    bool checkDns = true,
  }) => MarketPackageStore._(
    resolveRoot: resolveRoot,
    client: client,
    installPlugin: installPlugin,
    checkDns: checkDns,
  );

  static final MarketPackageStore instance = MarketPackageStore._(
    resolveRoot: () async => Directory(
      p.join((await getApplicationSupportDirectory()).path, 'market'),
    ),
    installPlugin: _nativeInstall,
  );

  static Future<void> _nativeInstall(String pluginDir) async {
    final result = await _channel.invokeMethod<Object?>(
      'pluginInstall',
      <String, dynamic>{'path': pluginDir},
    );
    if (result is! Map || result['ok'] != true) {
      throw DirectMarketException(
        '插件已落盘但原生装载失败：${result is Map ? result['message'] : result}',
      );
    }
  }

  static const _channel = MethodChannel('com.khyos.khy_os_client/device');
  static const maxPackageBytes = 128 * 1024 * 1024;
  static const packageCacheTtl = Duration(hours: 24);

  final Future<Directory> Function() _resolveRoot;
  final http.Client _client;
  final PluginInstallBridge? installPlugin;
  final bool checkDns;

  Future<Directory> get root async => _resolveRoot();

  Future<Set<String>> installedIds() async {
    final records = await _records();
    return records
        .map((record) => marketText(record['id']))
        .where((id) => id.isNotEmpty)
        .toSet();
  }

  Future<List<Map<String, dynamic>>> installed() async => _records();

  Future<MarketInstallResult> install(
    Map<String, dynamic> entry, {
    Map<String, String> env = const <String, String>{},
    Map<String, String> headers = const <String, String>{},
    void Function(int received, int total)? onProgress,
  }) async {
    final id = marketText(entry['marketId']).trim();
    final kind = marketText(entry['type']).trim().toLowerCase();
    if (id.isEmpty)
      return const MarketInstallResult(ok: false, message: '市场条目缺少 id');
    if (entry['supported'] == false ||
        marketText(entry['compat']) == 'blocked') {
      return MarketInstallResult(
        ok: false,
        mode: kind,
        message: marketText(entry['unsupportedReason']).isNotEmpty
            ? marketText(entry['unsupportedReason'])
            : '手机端暂不支持该条目',
      );
    }
    try {
      switch (kind) {
        case 'skill':
          await _installSkill(entry, onProgress: onProgress);
          break;
        case 'plugin':
          await _installPlugin(entry, onProgress: onProgress);
          break;
        case 'mcp':
          await _installMcp(entry, env: env, headers: headers);
          break;
        default:
          return const MarketInstallResult(ok: false, message: '不支持的安装类型');
      }
      await _recordInstalled(entry);
      return MarketInstallResult(
        ok: true,
        mode: kind,
        message: '${marketText(entry['name'])} 已安装到手机',
        artifacts: <String>[id],
      );
    } on DirectMarketException catch (error) {
      return MarketInstallResult(ok: false, mode: kind, message: error.message);
    } on VfsException catch (error) {
      return MarketInstallResult(ok: false, mode: kind, message: error.message);
    } catch (error) {
      return MarketInstallResult(ok: false, mode: kind, message: '安装失败：$error');
    }
  }

  Future<MarketInstallResult> uninstall(Map<String, dynamic> entry) async {
    final id = marketText(entry['marketId']).trim();
    final records = await _records();
    final matches = records
        .where((item) => marketText(item['id']) == id)
        .toList(growable: false);
    final record = matches.isEmpty ? null : matches.first;
    if (record == null) {
      return const MarketInstallResult(
        ok: false,
        message: '手机本地没有该插件的安装台账，拒绝删除',
      );
    }
    final path = marketText(record['path']);
    final root = await this.root;
    if (path.isEmpty ||
        !p.isWithin(p.normalize(root.path), p.normalize(path))) {
      return const MarketInstallResult(
        ok: false,
        message: '安装路径不在手机插件目录内，拒绝删除',
      );
    }
    try {
      if (marketText(record['kind']) == 'mcp') {
        final file = File(p.join(root.path, 'mcp.json'));
        if (file.existsSync()) {
          final decoded = jsonDecode(await file.readAsString());
          final current = decoded is Map
              ? Map<String, dynamic>.from(decoded)
              : <String, dynamic>{};
          final servers = current['servers'] is Map
              ? marketMap(current['servers'])
              : <String, dynamic>{};
          servers.remove(id);
          current['servers'] = servers;
          final temp = File('${file.path}.tmp');
          await temp.writeAsString(jsonEncode(current), flush: true);
          await temp.rename(file.path);
        }
      } else {
        if (marketText(record['kind']) == 'plugin') {
          await _channel.invokeMethod<Object?>(
            'pluginUnload',
            <String, dynamic>{'id': id},
          );
        }
        final target = Directory(path);
        if (target.existsSync()) await target.delete(recursive: true);
      }
      await _writeRecords(
        records
            .where((item) => marketText(item['id']) != id)
            .toList(growable: false),
      );
      return MarketInstallResult(
        ok: true,
        mode: marketText(record['kind']),
        message: '已从手机卸载',
        artifacts: <String>[id],
      );
    } catch (error) {
      return MarketInstallResult(ok: false, message: '卸载失败：$error');
    }
  }

  Future<void> _installSkill(
    Map<String, dynamic> entry, {
    void Function(int received, int total)? onProgress,
  }) async {
    final raw = entry['raw'] is Map
        ? marketMap(entry['raw'])
        : <String, dynamic>{};
    final packagePath = await _resolvePackage(
      entry,
      raw,
      onProgress: onProgress,
    );
    final staging = await _stagingDir(entry);
    try {
      await _extract(packagePath, staging);
      final skillDir = await _findSkillDir(staging, raw);
      if (skillDir == null) {
        throw const DirectMarketException('包内没有可安装的 SKILL.md');
      }
      final name = p.basename(skillDir.path);
      final target = Directory(p.join((await root).path, 'skills', name));
      await _atomicReplace(target, skillDir);
    } finally {
      if (staging.existsSync()) await staging.delete(recursive: true);
    }
  }

  Future<void> _installPlugin(
    Map<String, dynamic> entry, {
    void Function(int received, int total)? onProgress,
  }) async {
    final raw = entry['raw'] is Map
        ? marketMap(entry['raw'])
        : <String, dynamic>{};
    final packagePath = await _resolvePackage(
      entry,
      raw,
      onProgress: onProgress,
    );
    final staging = await _stagingDir(entry);
    try {
      await _extract(packagePath, staging);
      final pluginDir = await _findPluginDir(staging);
      if (pluginDir == null) {
        throw const DirectMarketException('包内没有 plugin.json 或入口脚本');
      }
      final id = marketText(entry['marketId']);
      final target = Directory(p.join((await root).path, 'plugins', id));
      await _atomicReplace(target, pluginDir);
      try {
        final bridge = installPlugin;
        if (bridge != null) {
          await bridge(target.path);
        } else {
          final result = await _channel.invokeMethod<Object?>(
            'pluginInstall',
            <String, dynamic>{'path': target.path},
          );
          if (result is! Map || result['ok'] != true) {
            throw DirectMarketException(
              '插件已落盘但原生装载失败：${result is Map ? result['message'] : result}',
            );
          }
        }
      } catch (_) {
        if (target.existsSync()) await target.delete(recursive: true);
        rethrow;
      }
    } finally {
      if (staging.existsSync()) await staging.delete(recursive: true);
    }
  }

  Future<void> _installMcp(
    Map<String, dynamic> entry, {
    Map<String, String> env = const <String, String>{},
    Map<String, String> headers = const <String, String>{},
  }) async {
    final config = entry['mcpConfig'] is Map
        ? marketMap(entry['mcpConfig'])
        : <String, dynamic>{};
    if (config.isEmpty) throw const DirectMarketException('MCP 条目缺少配置');
    final file = File(p.join((await root).path, 'mcp.json'));
    Map<String, dynamic> current = <String, dynamic>{};
    if (file.existsSync()) {
      final decoded = jsonDecode(await file.readAsString());
      if (decoded is Map) current = Map<String, dynamic>.from(decoded);
    }
    final servers = current['servers'] is Map
        ? marketMap(current['servers'])
        : <String, dynamic>{};
    servers[marketText(entry['marketId'])] = <String, dynamic>{
      ...config,
      if (env.isNotEmpty) 'env': env,
      if (headers.isNotEmpty) 'headers': headers,
    };
    current['servers'] = servers;
    final temp = File('${file.path}.tmp');
    await temp.writeAsString(jsonEncode(current), flush: true);
    await temp.rename(file.path);
  }

  Future<String> _resolvePackage(
    Map<String, dynamic> entry,
    Map<String, dynamic> raw, {
    void Function(int received, int total)? onProgress,
  }) async {
    final sourceId = marketText(entry['sourceId']);
    var packageUrl = marketText(entry['packageUrl']);
    var expectedHash = marketText(entry['sha256']).toLowerCase();
    var expectedSize = marketInt(entry['size']);
    if (sourceId == 'kimi-code') {
      final resolved = await _resolveKimiPackage(raw);
      packageUrl = resolved.$1;
      expectedHash = '';
      expectedSize = 0;
    } else if (sourceId == 'stepfun-openclaw') {
      packageUrl = await _resolveStepfunPackage(raw);
      expectedHash = '';
      expectedSize = 0;
    }
    if (packageUrl.isEmpty) throw const DirectMarketException('条目没有可下载的包地址');
    return _download(
      packageUrl,
      expectedHash,
      expectedSize,
      onProgress: onProgress,
    );
  }

  Future<(String, String)> _resolveKimiPackage(Map<String, dynamic> raw) async {
    final plugin = raw['plugin'] is Map
        ? marketMap(raw['plugin'])
        : <String, dynamic>{};
    final source = marketText(plugin['source']);
    final uri = Uri.tryParse(source);
    if (uri == null || uri.host.toLowerCase() != 'github.com') {
      throw const DirectMarketException('Kimi 技能来源不是 GitHub 仓库，手机端无法固定版本下载');
    }
    final parts = uri.pathSegments.where((part) => part.isNotEmpty).toList();
    if (parts.length < 2) throw const DirectMarketException('GitHub 仓库地址不完整');
    final owner = parts[0];
    final repo = parts[1].replaceAll(RegExp(r'\.git$'), '');
    var ref = 'HEAD';
    if (parts.length >= 4 && parts[2] == 'tree') ref = parts[3];
    final client = MarketHttpClient();
    try {
      final commit = await client.getJson(
        Uri.parse('https://api.github.com/repos/$owner/$repo/commits/$ref'),
        headers: const <String, String>{
          'accept': 'application/vnd.github+json',
          'user-agent': 'KhyOS-Mobile',
        },
      );
      final sha = marketText(commit['sha']);
      if (sha.isEmpty)
        throw const DirectMarketException('GitHub 未返回 commit SHA，无法固定下载版本');
      return ('https://codeload.github.com/$owner/$repo/zip/$sha', sha);
    } finally {
      client.close();
    }
  }

  Future<String> _resolveStepfunPackage(Map<String, dynamic> raw) async {
    final assetId = marketText(raw['assetId']);
    if (assetId.isEmpty) throw const DirectMarketException('阶跃条目缺少 assetId');
    final client = MarketHttpClient();
    try {
      final matches = (await MarketSourceStore.instance.list())
          .where((item) => item.id == 'stepfun-openclaw')
          .toList(growable: false);
      if (matches.isEmpty) throw const DirectMarketException('找不到阶跃插件源定义');
      final base = matches.first.baseUrls.first;
      final result = await client.postJson(
        Uri.parse(
          '$base/api/step.seafood.catalog.CatalogService/GetReversionDownloadUrl',
        ),
        headers: const <String, String>{'connect-protocol-version': '1'},
        body: <String, dynamic>{'assetId': assetId},
      );
      final url = marketText(result['downloadUrl']);
      if (url.isEmpty) throw const DirectMarketException('阶跃未返回下载地址');
      return url;
    } finally {
      client.close();
    }
  }

  Future<String> _download(
    String rawUrl,
    String expectedHash,
    int expectedSize, {
    void Function(int received, int total)? onProgress,
  }) async {
    if (expectedSize > maxPackageBytes) {
      throw const DirectMarketException('插件包超过 128MB 上限，拒绝下载');
    }
    final root = await this.root;
    final cache = Directory(p.join(root.path, 'cache'));
    await cache.create(recursive: true);
    final name = '${crypto.sha256.convert(utf8.encode(rawUrl)).toString()}.zip';
    final target = File(p.join(cache.path, name));
    if (await _readCachedPackage(target, expectedHash, expectedSize)) {
      onProgress?.call(target.lengthSync(), target.lengthSync());
      return target.path;
    }
    final part = File('${target.path}.part');
    if (part.existsSync()) await part.delete();
    var url = MarketUrlGuard.requireHttpsPublic(rawUrl);
    var received = 0;
    var completed = false;
    final digest = Completer<crypto.Digest>();
    final hashSink = crypto.sha256.startChunkedConversion(_DigestSink(digest));
    IOSink? output;
    try {
      for (var hop = 0; hop < 6; hop += 1) {
        if (checkDns) await MarketUrlGuard.checkResolved(url.toString());
        final request = http.Request('GET', url)..followRedirects = false;
        final response = await _client
            .send(request)
            .timeout(
              const Duration(seconds: 20),
              onTimeout: () =>
                  throw const DirectMarketException('下载连接超时 (20s)，请重试'),
            );
        if (response.statusCode >= 300 &&
            response.statusCode < 400 &&
            response.headers['location'] != null) {
          await response.stream.drain<void>();
          url = MarketUrlGuard.requireHttpsPublic(
            url.resolve(response.headers['location']!).toString(),
          );
          continue;
        }
        if (response.statusCode != 200 && response.statusCode != 206) {
          await response.stream.drain<void>();
          throw DirectMarketException(
            '下载 HTTP ${response.statusCode}：请检查包地址后重试',
          );
        }
        final declared = response.contentLength ?? 0;
        final total = expectedSize > 0 ? expectedSize : declared;
        output = part.openWrite(mode: FileMode.write);
        await for (final chunk in response.stream.timeout(
          const Duration(seconds: 20),
        )) {
          output.add(chunk);
          hashSink.add(chunk);
          received += chunk.length;
          if (received > maxPackageBytes ||
              (expectedSize > 0 && received > expectedSize)) {
            throw const DirectMarketException('下载字节数超过声明上限，已停止');
          }
          onProgress?.call(received, total);
        }
        await output.flush();
        await output.close();
        output = null;
        hashSink.close();
        completed = true;
        break;
      }
      if (!completed) throw const DirectMarketException('下载没有完成，请重试');
      final actualHash = (await digest.future).toString();
      if (expectedHash.isNotEmpty && actualHash != expectedHash) {
        throw const DirectMarketException('SHA-256 校验失败：下载内容与插件源清单不一致，拒绝安装');
      }
      if (expectedSize > 0 && received != expectedSize) {
        throw DirectMarketException(
          '下载不完整：期望 $expectedSize 字节，实际 $received 字节',
        );
      }
      if (received <= 0) throw const DirectMarketException('下载到空文件，拒绝安装');
      await part.rename(target.path);
      await _writePackageMeta(target, actualHash, received);
      return target.path;
    } finally {
      await output?.close();
      if (part.existsSync()) await part.delete();
    }
  }

  Future<bool> _readCachedPackage(
    File target,
    String expectedHash,
    int expectedSize,
  ) async {
    if (!target.existsSync()) return false;
    final size = target.lengthSync();
    if (size <= 0 || (expectedSize > 0 && size != expectedSize)) return false;
    final metaFile = File('${target.path}.meta.json');
    Map<String, dynamic> meta = <String, dynamic>{};
    if (metaFile.existsSync()) {
      try {
        final decoded = jsonDecode(await metaFile.readAsString());
        if (decoded is Map) meta = Map<String, dynamic>.from(decoded);
      } catch (_) {
        meta = <String, dynamic>{};
      }
    }
    final downloadedAt = DateTime.tryParse(marketText(meta['downloadedAt']));
    final fresh =
        downloadedAt != null &&
        DateTime.now().toUtc().difference(downloadedAt) < packageCacheTtl;
    final recordedHash = marketText(meta['sha256']).toLowerCase();
    if (fresh &&
        marketInt(meta['size']) == size &&
        (expectedHash.isEmpty || recordedHash == expectedHash)) {
      return true;
    }
    if (expectedHash.isNotEmpty) {
      final actual = (await crypto.sha256.bind(target.openRead()).single)
          .toString();
      if (actual != expectedHash) return false;
      await _writePackageMeta(target, actual, size);
      return true;
    }
    return false;
  }

  Future<void> _writePackageMeta(File target, String hash, int size) async {
    try {
      final metaFile = File('${target.path}.meta.json');
      final temp = File('${metaFile.path}.tmp');
      await temp.writeAsString(
        jsonEncode(<String, dynamic>{
          'sha256': hash,
          'size': size,
          'downloadedAt': DateTime.now().toUtc().toIso8601String(),
        }),
        flush: true,
      );
      await temp.rename(metaFile.path);
    } catch (_) {
      // Metadata failure only forfeits the next cache hit.
    }
  }

  Future<Directory> _stagingDir(Map<String, dynamic> entry) async {
    final id = marketText(entry['marketId'])
        .replaceAll(RegExp(r'[^A-Za-z0-9_.-]'), '_');
    final dir = Directory(
      p.join(
        (await root).path,
        'staging',
        '${id}_${DateTime.now().microsecondsSinceEpoch}',
      ),
    );
    await dir.create(recursive: true);
    return dir;
  }

  Future<void> _extract(String packagePath, Directory target) async {
    final result = await VfsArchive.extract(
      packagePath,
      target.path,
      overwrite: true,
    );
    if (result.count == 0) throw const DirectMarketException('压缩包没有可提取内容');
    if (result.message.contains('拒绝') || result.message.contains('已停止')) {
      throw DirectMarketException('压缩包包含不安全或超限条目，已拒绝安装：${result.message}');
    }
  }

  Future<Directory?> _findSkillDir(
    Directory root,
    Map<String, dynamic> raw,
  ) async {
    final requested = raw['skills'] is List
        ? marketStrings(raw['skills'])
        : const <String>[];
    for (final skill in requested) {
      final candidate = Directory(p.normalize(p.join(root.path, skill)));
      if (!p.isWithin(root.path, candidate.path)) {
        throw const DirectMarketException('技能目录路径逃出插件包根目录');
      }
      if (candidate.existsSync() &&
          File(p.join(candidate.path, 'SKILL.md')).existsSync()) {
        return candidate;
      }
    }
    final skillFile = File(p.join(root.path, 'SKILL.md'));
    if (skillFile.existsSync()) return root;
    Directory? found;
    await for (final entity in root.list(recursive: true, followLinks: false)) {
      if (entity is File && p.basename(entity.path) == 'SKILL.md') {
        found = entity.parent;
        break;
      }
    }
    return found;
  }

  Future<Directory?> _findPluginDir(Directory root) async {
    if (File(p.join(root.path, 'plugin.json')).existsSync()) return root;
    await for (final entity in root.list(recursive: true, followLinks: false)) {
      if (entity is File && p.basename(entity.path) == 'plugin.json')
        return entity.parent;
    }
    return null;
  }

  Future<void> _atomicReplace(Directory target, Directory source) async {
    await target.parent.create(recursive: true);
    final backup = Directory(
      '${target.path}.bak-${DateTime.now().microsecondsSinceEpoch}',
    );
    if (target.existsSync()) await target.rename(backup.path);
    try {
      await source.rename(target.path);
    } catch (_) {
      if (backup.existsSync()) await backup.rename(target.path);
      rethrow;
    }
    if (backup.existsSync()) await backup.delete(recursive: true);
  }

  Future<List<Map<String, dynamic>>> _records() async {
    final file = File(p.join((await root).path, 'installed.json'));
    if (!file.existsSync()) return <Map<String, dynamic>>[];
    final decoded = jsonDecode(await file.readAsString());
    final rows = decoded is Map ? decoded['installed'] : null;
    if (rows is! List) return <Map<String, dynamic>>[];
    return rows
        .whereType<Map>()
        .map((row) => Map<String, dynamic>.from(row))
        .toList(growable: true);
  }

  Future<void> _writeRecords(List<Map<String, dynamic>> records) async {
    final root = await this.root;
    await root.create(recursive: true);
    final file = File(p.join(root.path, 'installed.json'));
    final temp = File('${file.path}.tmp');
    await temp.writeAsString(
      jsonEncode(<String, dynamic>{'installed': records}),
      flush: true,
    );
    await temp.rename(file.path);
  }

  Future<void> _recordInstalled(Map<String, dynamic> entry) async {
    final records = await _records();
    final id = marketText(entry['marketId']);
    records.removeWhere((record) => marketText(record['id']) == id);
    final kind = marketText(entry['type']);
    records.add(<String, dynamic>{
      'id': id,
      'name': marketText(entry['name']),
      'kind': kind,
      'version': marketText(entry['version']),
      'sourceId': marketText(entry['sourceId']),
      'sha256': marketText(entry['sha256']),
      'path': p.join(
        (await root).path,
        kind == 'skill'
            ? 'skills'
            : kind == 'plugin'
            ? 'plugins'
            : '',
        id,
      ),
      'installedAt': DateTime.now().toUtc().toIso8601String(),
    });
    await _writeRecords(records);
  }
}

class _DigestSink implements Sink<crypto.Digest> {
  _DigestSink(this.completer);

  final Completer<crypto.Digest> completer;
  crypto.Digest? value;

  @override
  void add(crypto.Digest data) {
    value = data;
  }

  @override
  void close() => completer.complete(value ?? crypto.Digest([]));
}
