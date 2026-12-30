import 'dart:convert';
import 'dart:io';

import 'package:path/path.dart' as p;

import 'task_state.dart';

/// Append-only honest dispatch receipts: `<docs>/floating/receipts.jsonl`.
/// Only metadata is retained—never prompt text, document text or file bytes.
class OverlayReceiptStore {
  OverlayReceiptStore(Directory docsDir)
    : file = File(
        p.join(docsDir.path, TaskStateStore.dirName, 'receipts.jsonl'),
      );

  OverlayReceiptStore.inDocs(String docsDir) : this(Directory(docsDir));

  static const int maxReasonChars = 300;

  final File file;
  Future<void> _pending = Future<void>.value();

  Future<bool> append({
    required String eventId,
    required String status,
    String? reason,
    String taskId = '',
    String runId = '',
    int attachmentCount = 0,
    int imageCount = 0,
  }) async {
    final line = jsonEncode({
      'atMs': DateTime.now().millisecondsSinceEpoch,
      'eventId': eventId,
      'status': status,
      if (reason != null && reason.isNotEmpty)
        'reason': reason.length > maxReasonChars
            ? reason.substring(0, maxReasonChars)
            : reason,
      'taskId': taskId,
      'runId': runId,
      'attachmentCount': attachmentCount,
      'imageCount': imageCount,
    });
    final next = _pending.then((_) async {
      try {
        await file.parent.create(recursive: true);
        await file.writeAsString('$line\n', mode: FileMode.append, flush: true);
        return true;
      } catch (_) {
        return false;
      }
    });
    _pending = next.then<void>((_) {});
    return next;
  }
}
