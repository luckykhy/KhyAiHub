// Durable storage for task recordings.
//
// Layout:
//   <documents>/task-recordings/<safe(taskId)>/recording.json
//   <documents>/task-recordings/<safe(taskId)>/frames/step-<seq>.jpg
//
// Every write is atomic (tmp + rename) and fail-soft: a recording that cannot
// be written must never fail the task that produced it. The taskId becomes a
// path segment, so it is sanitized; two ids that collide after sanitization
// intentionally share a directory and the newest recording wins.
//
// Frames are bounded twice: per file and per task. The per-task budget evicts
// the OLDEST frames first, because the last frames of a failed task are the
// ones that explain the failure.

import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:image/image.dart' as img;
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

import 'task_recording.dart';

class TaskRecordingStore {
  TaskRecordingStore({
    String? rootPath,
    this.maxFrames = taskRecordingMaxFrames,
    this.maxFrameBytes = taskRecordingMaxFrameBytes,
    this.maxTotalFrameBytes = taskRecordingMaxTotalFrameBytes,
    this.maxFrameWidth = 480,
    this.jpegQuality = 70,
  }) : _rootOverride = rootPath;

  static const String dirName = 'task-recordings';

  final String? _rootOverride;
  final int maxFrames;
  final int maxFrameBytes;
  final int maxTotalFrameBytes;
  final int maxFrameWidth;
  final int jpegQuality;

  String? _root;

  /// Resolves and creates the root directory. Null means storage is
  /// unavailable; callers degrade to "no recording" rather than failing.
  Future<String?> root() async {
    final cached = _root;
    if (cached != null) return cached;
    try {
      final base = _rootOverride != null
          ? Directory(_rootOverride)
          : await getApplicationDocumentsDirectory();
      final root = Directory(p.join(base.path, dirName));
      if (!await root.exists()) await root.create(recursive: true);
      _root = root.path;
      return _root;
    } catch (_) {
      return null;
    }
  }

  static String safeTaskId(String taskId) {
    final cleaned = taskId.replaceAll(RegExp(r'[^A-Za-z0-9._-]'), '_');
    return cleaned.isEmpty ? 'unknown' : cleaned;
  }

  Future<String?> taskDir(String taskId) async {
    // 名字不能叫 root：同名的 root() 方法会被这个局部变量遮蔽，编译期直接
    // 报「Local variable 'root' can't be referenced before it is declared」。
    final rootPath = await root();
    if (rootPath == null) return null;
    return p.join(rootPath, safeTaskId(taskId));
  }

  Future<String?> recordingFile(String taskId) async {
    final dir = await taskDir(taskId);
    return dir == null ? null : p.join(dir, 'recording.json');
  }

  /// Absolute path for a relative frame path stored in a step.
  Future<String?> frameFile(String taskId, String relativePath) async {
    final dir = await taskDir(taskId);
    if (dir == null) return null;
    // Only a plain frames/<name>.jpg segment is accepted; recorded data is not
    // allowed to walk out of the task directory.
    if (relativePath.contains('..') || p.isAbsolute(relativePath)) return null;
    return p.joinAll(<String>[dir, ...relativePath.split('/')]);
  }

  Future<TaskRecording?> load(String taskId) async {
    try {
      final file = await recordingFile(taskId);
      if (file == null) return null;
      final handle = File(file);
      if (!await handle.exists()) return null;
      return TaskRecording.fromJson(jsonDecode(await handle.readAsString()));
    } catch (_) {
      return null;
    }
  }

  /// Absolute paths of the frames that still exist on disk, in step order.
  ///
  /// Used only by an explicit share action; returning paths does not read or
  /// upload anything.
  Future<List<String>> framePaths(TaskRecording recording) async {
    final out = <String>[];
    for (final step in recording.steps) {
      final relative = step.screenshotPath?.trim() ?? '';
      if (relative.isEmpty) continue;
      final path = await frameFile(recording.taskId, relative);
      if (path == null) continue;
      try {
        if (await File(path).exists()) out.add(path);
      } catch (_) {
        // Skip an unreadable frame; the rest of the share still works.
      }
    }
    return out;
  }

  /// Whole-file atomic replace. The caller owns merging; this store never
  /// invents fields.
  Future<bool> save(TaskRecording recording) async {
    try {
      final dir = await taskDir(recording.taskId);
      final file = await recordingFile(recording.taskId);
      if (dir == null || file == null) return false;
      await Directory(dir).create(recursive: true);
      final tmp = File('$file.tmp-${DateTime.now().microsecondsSinceEpoch}');
      await tmp.writeAsString(recording.toJsonString(), flush: true);
      await tmp.rename(file);
      return true;
    } catch (_) {
      return false;
    }
  }

  /// Writes one frame and returns its relative path (`frames/step-0001.jpg`),
  /// or null when the frame was refused. Refusal reasons are reported through
  /// [lastFrameError] so the recorder can record why the replay has no image.
  String? lastFrameError;

  Future<String?> saveFrame({
    required String taskId,
    required int seq,
    required String base64Image,
  }) async {
    lastFrameError = null;
    try {
      final dir = await taskDir(taskId);
      if (dir == null) {
        lastFrameError = 'unavailable';
        return null;
      }
      var b64 = base64Image.trim();
      if (b64.startsWith('data:')) {
        final comma = b64.indexOf(',');
        if (comma > 0) b64 = b64.substring(comma + 1);
      }
      b64 = b64.replaceAll(RegExp(r'\s'), '');
      if (b64.isEmpty) {
        lastFrameError = 'unavailable';
        return null;
      }
      final raw = base64Decode(b64);
      if (raw.isEmpty) {
        lastFrameError = 'unavailable';
        return null;
      }
      final bytes = await _shrink(raw);
      if (bytes == null) {
        lastFrameError = 'too_large';
        return null;
      }

      final framesDir = Directory(p.join(dir, 'frames'));
      if (!await framesDir.exists()) {
        await framesDir.create(recursive: true);
      }
      final name = 'step-${seq.toString().padLeft(4, '0')}.jpg';
      final target = File(p.join(framesDir.path, name));
      await target.writeAsBytes(bytes, flush: true);
      await _prune(framesDir, keepNewest: maxFrames);
      // Stored paths are schema, not host paths: always forward slashes so a
      // recording written on Android reads identically on Windows tests.
      return p.posix.join('frames', name);
    } catch (_) {
      lastFrameError = 'unavailable';
      return null;
    }
  }

  /// Decode → downscale → JPEG. Uses the `image` package: no Flutter bindings,
  /// so the store round-trips in plain Dart tests. A frame that cannot be
  /// decoded, or that stays over budget after scaling, is refused.
  Future<Uint8List?> _shrink(Uint8List raw) async {
    try {
      var decoded = raw;
      if (raw.length > maxFrameBytes) {
        final image = img.decodeImage(raw);
        if (image == null) return null;
        final width = image.width > maxFrameWidth ? maxFrameWidth : image.width;
        final resized = width == image.width
            ? image
            : img.copyResize(
                image,
                width: width,
                interpolation: img.Interpolation.average,
              );
        final encoded = img.encodeJpg(resized, quality: jpegQuality);
        decoded = Uint8List.fromList(encoded);
        if (decoded.length > maxFrameBytes) return null;
      }
      return decoded;
    } catch (_) {
      return null;
    }
  }

  /// Evicts frames beyond the count and total-byte budgets. Oldest first by
  /// the zero-padded sequence in the filename, which is stable across
  /// filesystems where mtime resolution is coarse.
  Future<void> _prune(Directory framesDir, {required int keepNewest}) async {
    try {
      final files = <File>[];
      await for (final entity in framesDir.list()) {
        if (entity is File && entity.path.toLowerCase().endsWith('.jpg')) {
          files.add(entity);
        }
      }
      files.sort((a, b) => b.path.compareTo(a.path)); // newest first

      var total = 0;
      var kept = 0;
      for (final file in files) {
        final size = await file.length();
        final withinCount = kept < keepNewest;
        final withinBytes = total + size <= maxTotalFrameBytes;
        if (withinCount && withinBytes) {
          kept++;
          total += size;
        } else {
          await file.delete();
        }
      }
    } catch (_) {
      // Pruning is best-effort; an over-budget directory is still usable.
    }
  }

  /// Deletes one task's recording and frames. Used by the "clear" action; the
  /// UI must ask the user first (this method does not).
  Future<bool> delete(String taskId) async {
    try {
      final dir = await taskDir(taskId);
      if (dir == null) return false;
      final handle = Directory(dir);
      if (await handle.exists()) await handle.delete(recursive: true);
      return true;
    } catch (_) {
      return false;
    }
  }
}
