import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:path/path.dart' as p;

/// Pure limits and validators for the mobile project workspace.
///
/// The same values gate both tool arguments and snapshots; keeping them here
/// means a model cannot widen its own write scope by inventing a larger limit.
abstract final class ProjectContract {
  static const String manifestName = 'project.json';
  static const int maxEditFiles = 40;
  static const int maxEditTotalChars = 450000;
  static const int maxSnapshots = 10;
  static const int maxReadBytes = 256 * 1024;

  static final RegExp projectIdPattern = RegExp(r'^[a-zA-Z0-9_-]{1,64}$');
  static final RegExp _safeFilePattern = RegExp(
    r'^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}$',
  );

  static const Set<String> allowedTextExtensions = {
    '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx',
    '.json', '.md', '.txt', '.svg', '.vue', '.yaml', '.yml', '.xml', '.toml',
    '.ini', '.conf', '.csv', '.webmanifest',
  };

  static const Set<String> excludedDirNames = {
    '.git', 'node_modules', 'build', 'dist', 'out', '.gradle', '.idea',
    '.dart_tool', '.next', '.cache',
  };

  static const List<String> excludedPathPatterns = [
    '.env',
    'credentials',
    'secrets',
    'local.properties',
    'id_rsa',
    'id_ed25519',
  ];

  static const List<String> excludedExtensions = [
    '.pem', '.key', '.keystore', '.jks', '.p12', '.pfx',
  ];

  static bool isSafeProjectId(String id) => projectIdPattern.hasMatch(id);

  /// Validate a POSIX relative path. Rejects traversal, absolute paths, drive
  /// prefixes, control chars, and symlinks outside the project root.
  static String normalizeRelative(String raw) {
    var s = raw.trim();
    if (s.isEmpty) throw const ProjectException('invalid_path', '路径不能为空');
    if (s.contains('\u0000')) {
      throw const ProjectException('invalid_path', '路径包含非法字符');
    }
    s = s.replaceAll('\\', '/');
    if (s.startsWith('/') || RegExp(r'^[a-zA-Z]:').hasMatch(s)) {
      throw const ProjectException('invalid_path', '必须使用项目内相对路径');
    }
    while (s.startsWith('./')) {
      s = s.substring(2);
    }
    if (s.endsWith('/')) s = s.substring(0, s.length - 1);
    final parts = s.split('/');
    if (parts.isEmpty || parts.any((x) => x.isEmpty || x == '.' || x == '..')) {
      throw const ProjectException('invalid_path', '路径不能包含 . 或 .. 段');
    }
    if (s.length > 240) throw const ProjectException('invalid_path', '路径过长');
    final base = parts.last;
    if (base == manifestName) {
      throw const ProjectException('invalid_path', '不能直接修改项目元数据文件');
    }
    for (final part in parts) {
      if (part.length > 100 || !_safeFilePattern.hasMatch(part)) {
        throw ProjectException('invalid_path', '非法文件名：$part');
      }
    }
    return s;
  }

  static bool isExcludedDir(String name) =>
      excludedDirNames.contains(name) || name == '.khy-snapshots';

  static bool isExcludedFromSync(String relPath) {
    final parts = relPath.split('/');
    if (parts.any(isExcludedDir)) return true;
    final name = parts.last.toLowerCase();
    if (name == manifestName) return true;
    if (excludedExtensions.any(name.endsWith)) return true;
    for (final prefix in excludedPathPatterns) {
      if (name == prefix || name.startsWith('$prefix.')) return true;
    }
    return false;
  }

  static bool isAllowedTextFile(String relPath) {
    final lower = relPath.toLowerCase();
    if (ProjectContract.isExcludedFromSync(relPath)) return false;
    return allowedTextExtensions.any(lower.endsWith);
  }

  static String sha256Bytes(List<int> bytes) =>
      sha256.convert(bytes).toString();

  static String sha256Text(String text) => sha256Bytes(utf8.encode(text));

  /// Resolve [relPath] inside [root] and refuse symlink escapes.
  static File resolveFile(Directory root, String rawRelPath, {bool forWrite = false}) {
    final rel = normalizeRelative(rawRelPath);
    final rootAbs = p.normalize(root.absolute.path);
    final candidate = p.normalize(p.joinAll(<String>[rootAbs, ...rel.split('/')]));
    if (!p.isWithin(rootAbs, candidate)) {
      throw const ProjectException('invalid_path', '路径越出项目根目录');
    }
    final segments = rel.split('/');
    var cursor = rootAbs;
    for (var i = 0; i < segments.length; i++) {
      cursor = p.join(cursor, segments[i]);
      final type = FileSystemEntity.typeSync(cursor, followLinks: false);
      if (type == FileSystemEntityType.link) {
        throw const ProjectException('invalid_path', '不允许跟随符号链接');
      }
      if (i < segments.length - 1 && type != FileSystemEntityType.directory &&
          type != FileSystemEntityType.notFound) {
        throw const ProjectException('invalid_path', '路径中的父级不是目录');
      }
    }
    if (forWrite) {
      final parent = Directory(p.dirname(candidate));
      if (parent.existsSync()) {
        final parentAbs = p.normalize(parent.path);
        if (!p.equals(parentAbs, rootAbs) && !p.isWithin(rootAbs, parentAbs)) {
          throw const ProjectException('invalid_path', '路径越出项目根目录');
        }
      }
    }
    return File(candidate);
  }

  static Directory resolveDir(Directory root, String rawRelPath) {
    final rel = normalizeRelative(rawRelPath);
    final rootAbs = p.normalize(root.absolute.path);
    final candidate = p.normalize(p.joinAll(<String>[rootAbs, ...rel.split('/')]));
    if (!p.isWithin(rootAbs, candidate)) {
      throw const ProjectException('invalid_path', '路径越出项目根目录');
    }
    var cursor = rootAbs;
    for (final segment in rel.split('/')) {
      cursor = p.join(cursor, segment);
      if (FileSystemEntity.typeSync(cursor, followLinks: false) ==
          FileSystemEntityType.link) {
        throw const ProjectException('invalid_path', '不允许跟随符号链接');
      }
    }
    return Directory(candidate);
  }
}

class ProjectException implements Exception {
  final String code;
  final String message;
  const ProjectException(this.code, this.message);

  @override
  String toString() => message;
}
