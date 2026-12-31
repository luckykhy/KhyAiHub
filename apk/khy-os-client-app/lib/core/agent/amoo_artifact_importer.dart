import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';

class AmooImportedArtifact {
  const AmooImportedArtifact({
    required this.relativePath,
    required this.absolutePath,
    required this.size,
    required this.sha256,
    required this.verified,
    this.mime = '',
    this.conflict = false,
    this.error,
  });

  final String relativePath;
  final String absolutePath;
  final int size;
  final String sha256;
  final bool verified;
  final String mime;
  final bool conflict;
  final String? error;
}

class AmooArtifactImportBatch {
  const AmooArtifactImportBatch(this.items);

  final List<AmooImportedArtifact> items;

  bool get ok => items.every((item) => item.verified);
  int get verifiedCount => items.where((item) => item.verified).length;
  List<AmooImportedArtifact> get failures =>
      items.where((item) => !item.verified).toList(growable: false);
}

/// Safely imports Amoo native artifacts into the current conversation workspace.
///
/// The native artifact root is untrusted input. Paths are rebuilt from a
/// validated relative path, canonical containment is checked on both sides,
/// and the copied bytes are read back before an artifact is marked verified.
class AmooArtifactImporter {
  AmooArtifactImporter({
    required this._artifactRoot,
    required this._workspaceRoot,
  });

  final Directory _artifactRoot;
  final Directory _workspaceRoot;

  Future<AmooArtifactImportBatch> importAll(List<dynamic> artifacts) async {
    final out = <AmooImportedArtifact>[];
    for (final raw in artifacts) {
      if (raw is! Map) {
        out.add(AmooImportedArtifact(
          relativePath: '',
          absolutePath: '',
          size: 0,
          sha256: '',
          verified: false,
          error: 'invalid_artifact',
        ));
        continue;
      }
      out.add(await importOne(Map<String, dynamic>.from(raw)));
    }
    return AmooArtifactImportBatch(out);
  }

  Future<AmooImportedArtifact> importOne(Map<String, dynamic> artifact) async {
    final relative = _safeRelativePath('${artifact['path'] ?? ''}');
    final expectedSize = artifact['size'] is num
        ? (artifact['size'] as num).toInt()
        : -1;
    final expectedHash = '${artifact['sha256'] ?? ''}'.trim().toLowerCase();
    final mime = _mimeFor(relative);
    if (relative.isEmpty) {
      return AmooImportedArtifact(
        relativePath: relative,
        absolutePath: '',
        size: expectedSize,
        sha256: expectedHash,
        verified: false,
        mime: mime,
        error: 'invalid_relative_path',
      );
    }
    try {
      final source = File(
        '${_artifactRoot.path}${Platform.pathSeparator}$relative',
      );
      final workspace = await _workspaceRoot.create(recursive: true);
      final sourcePath = await source.resolveSymbolicLinks();
      final workspacePath = await workspace.resolveSymbolicLinks();
      final artifactRootPath = await _artifactRoot.resolveSymbolicLinks();
      if (!_within(sourcePath, artifactRootPath)) {
        return _failure(relative, expectedSize, expectedHash, 'source_escape');
      }
      if (!await source.exists()) {
        return _failure(relative, expectedSize, expectedHash, 'source_missing');
      }
      final sourceBytes = await source.readAsBytes();
      if (expectedSize >= 0 && sourceBytes.length != expectedSize) {
        return _failure(
          relative,
          expectedSize,
          expectedHash,
          'source_size_mismatch',
        );
      }
      final sourceHash = sha256.convert(sourceBytes).toString();
      if (expectedHash.isNotEmpty && sourceHash != expectedHash) {
        return _failure(
          relative,
          expectedSize,
          expectedHash,
          'source_hash_mismatch',
        );
      }

      var target = File('${workspace.path}${Platform.pathSeparator}$relative');
      var conflict = false;
      if (await target.exists()) {
        final existingBytes = await target.readAsBytes();
        final existingHash = sha256.convert(existingBytes).toString();
        if (existingHash == sourceHash) {
          final manifestError = await _recordManifest(
            target,
            relative,
            existingBytes.length,
            existingHash,
            mime,
          );
          return AmooImportedArtifact(
            relativePath: relative,
            absolutePath: target.path,
            size: existingBytes.length,
            sha256: existingHash,
            verified: manifestError == null,
            mime: mime,
            error: manifestError,
          );
        }
        conflict = true;
        target = File(_conflictPath(target.path));
      }
      final targetPath = await target.resolveSymbolicLinks().catchError(
        (_) async => target.path,
      );
      if (!_within(targetPath, workspacePath)) {
        return _failure(relative, expectedSize, expectedHash, 'target_escape');
      }
      await target.parent.create(recursive: true);
      final temp = File(
        '${target.path}.tmp-${DateTime.now().microsecondsSinceEpoch}',
      );
      try {
        final sink = temp.openSync(mode: FileMode.write);
        try {
          sink.writeFromSync(sourceBytes);
          sink.flushSync();
        } finally {
          sink.closeSync();
        }
        await temp.rename(target.path);
      } finally {
        if (await temp.exists()) await temp.delete();
      }
      final copied = await target.readAsBytes();
      final copiedHash = sha256.convert(copied).toString();
      final verified =
          copied.length == sourceBytes.length && copiedHash == sourceHash;
      if (!verified) {
        return _failure(relative, expectedSize, expectedHash, 'copy_verification_failed');
      }
      final manifestError = await _recordManifest(
        target,
        relative,
        copied.length,
        copiedHash,
        mime,
      );
      return AmooImportedArtifact(
        relativePath: relative,
        absolutePath: target.path,
        size: copied.length,
        sha256: copiedHash,
        verified: manifestError == null,
        mime: mime,
        conflict: conflict,
        error: manifestError,
      );
    } catch (error) {
      return _failure(
        relative,
        expectedSize,
        expectedHash,
        'import_failed:${error.runtimeType}',
      );
    }
  }

  Future<String?> _recordManifest(
    File target,
    String relative,
    int size,
    String hash,
    String mime,
  ) async {
    try {
      final manifest = File('${_workspaceRoot.path}${Platform.pathSeparator}manifest.json');
      final decoded = await manifest.exists()
          ? jsonDecode(await manifest.readAsString())
          : <String, dynamic>{};
      final map = decoded is Map ? Map<String, dynamic>.from(decoded) : <String, dynamic>{};
      final rawArtifacts = map['artifacts'];
      final artifacts = rawArtifacts is List
          ? rawArtifacts.whereType<Map>().map(Map<String, dynamic>.from).toList()
          : <Map<String, dynamic>>[];
      artifacts.removeWhere((item) =>
          item['path'] == relative && item['sha256'] == hash);
      artifacts.add(<String, dynamic>{
        'path': relative,
        'absolute_path': target.path,
        'bytes': size,
        'sha256': hash,
        'mime': mime,
        'imported_at': DateTime.now().toUtc().toIso8601String(),
      });
      map['version'] = 1;
      map['updated_at'] = DateTime.now().toUtc().toIso8601String();
      map['artifacts'] = artifacts;
      final temp = File('${manifest.path}.tmp-${DateTime.now().microsecondsSinceEpoch}');
      try {
        await temp.writeAsString(jsonEncode(map), flush: true);
        await temp.rename(manifest.path);
      } finally {
        if (await temp.exists()) await temp.delete();
      }
      return null;
    } catch (_) {
      return 'manifest_write_failed';
    }
  }

  AmooImportedArtifact _failure(
    String relative,
    int size,
    String hash,
    String error,
  ) {
    return AmooImportedArtifact(
      relativePath: relative,
      absolutePath: '',
      size: size,
      sha256: hash,
      verified: false,
      mime: _mimeFor(relative),
      error: error,
    );
  }

  String _mimeFor(String path) {
    final lower = path.toLowerCase();
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.gif')) return 'image/gif';
    if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html';
    if (lower.endsWith('.json')) return 'application/json';
    if (lower.endsWith('.pdf')) return 'application/pdf';
    if (lower.endsWith('.zip')) return 'application/zip';
    return 'application/octet-stream';
  }

  bool _within(String candidate, String root) {
    final normalizedRoot = root
        .replaceAll('\\', '/')
        .replaceAll(RegExp(r'/+$'), '');
    final normalizedCandidate = candidate.replaceAll('\\', '/');
    return normalizedCandidate == normalizedRoot ||
        normalizedCandidate.startsWith('$normalizedRoot/');
  }

  String _safeRelativePath(String input) {
    final value = input.trim().replaceAll('\\', '/');
    if (value.isEmpty ||
        value.startsWith('/') ||
        RegExp(r'^[A-Za-z]:').hasMatch(value) ||
        value.contains('\u0000') ||
        value == 'manifest.json' ||
        value.length > 240) {
      return '';
    }
    final parts = value.split('/');
    if (parts.any((part) => part.isEmpty || part == '.' || part == '..')) {
      return '';
    }
    return parts.join('/');
  }

  String _conflictPath(String path) {
    final dot = path.lastIndexOf('.');
    final slash = path.lastIndexOf(Platform.pathSeparator);
    final stamp = DateTime.now().microsecondsSinceEpoch;
    if (dot > slash) {
      return '${path.substring(0, dot)}.amoo-$stamp${path.substring(dot)}';
    }
    return '$path.amoo-$stamp';
  }
}
