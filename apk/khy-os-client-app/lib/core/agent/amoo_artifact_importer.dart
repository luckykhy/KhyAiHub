import 'dart:io';

import 'package:crypto/crypto.dart';

class AmooImportedArtifact {
  const AmooImportedArtifact({
    required this.relativePath,
    required this.absolutePath,
    required this.size,
    required this.sha256,
    required this.verified,
    this.conflict = false,
    this.error,
  });

  final String relativePath;
  final String absolutePath;
  final int size;
  final String sha256;
  final bool verified;
  final bool conflict;
  final String? error;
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

  Future<List<AmooImportedArtifact>> importAll(List<dynamic> artifacts) async {
    final out = <AmooImportedArtifact>[];
    for (final raw in artifacts) {
      if (raw is! Map) continue;
      out.add(await importOne(Map<String, dynamic>.from(raw)));
    }
    return out;
  }

  Future<AmooImportedArtifact> importOne(Map<String, dynamic> artifact) async {
    final relative = _safeRelativePath('${artifact['path'] ?? ''}');
    final expectedSize = artifact['size'] is num
        ? (artifact['size'] as num).toInt()
        : -1;
    final expectedHash = '${artifact['sha256'] ?? ''}'.trim().toLowerCase();
    if (relative.isEmpty) {
      return AmooImportedArtifact(
        relativePath: relative,
        absolutePath: '',
        size: expectedSize,
        sha256: expectedHash,
        verified: false,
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
          return AmooImportedArtifact(
            relativePath: relative,
            absolutePath: target.path,
            size: existingBytes.length,
            sha256: existingHash,
            verified: true,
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
      return AmooImportedArtifact(
        relativePath: relative,
        absolutePath: target.path,
        size: copied.length,
        sha256: copiedHash,
        verified: verified,
        conflict: conflict,
        error: verified ? null : 'copy_verification_failed',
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
      error: error,
    );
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
