import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:path/path.dart' as p;

import '../../data/models/models.dart';
import '../gateway/provider_adapter.dart';

/// A local task prompt plus its validated, app-owned attachments.
/// Text-only prompts deliberately retain the old string wire shape.
class AgentPrompt {
  AgentPrompt({
    required this.text,
    List<MessageAttachment> images = const [],
    List<DocumentSidecar> documents = const [],
    Map<String, String> imageHashes = const {},
  }) : images = List.unmodifiable(images),
       documents = List.unmodifiable(documents),
       _imageHashes = Map.unmodifiable(imageHashes),
       _validated = false;

  AgentPrompt._({
    required this.text,
    required List<MessageAttachment> images,
    required List<DocumentSidecar> documents,
  }) : images = List.unmodifiable(images),
       documents = List.unmodifiable(documents),
       _imageHashes = const {},
       _validated = true;

  final String text;
  final List<MessageAttachment> images;
  final List<DocumentSidecar> documents;
  final Map<String, String> _imageHashes;
  final bool _validated;

  bool get hasImages => images.isNotEmpty;
  bool get hasDocuments => documents.isNotEmpty;

  /// Parse the floating inbox's attachmentVersion:1 manifest. This checks the
  /// untrusted declaration; [validateFiles] checks bytes before dispatch.
  factory AgentPrompt.fromInbox(
    Map<String, dynamic> raw, {
    required Directory attachmentsRoot,
  }) {
    final text = raw['text'];
    if (text is! String) throw const FormatException('missing text');
    final version = raw['attachmentVersion'];
    final attachments = raw['attachments'];
    if (version == null && attachments == null) {
      return AgentPrompt(text: text.trim());
    }
    if (version != 1 || attachments is! List || attachments.length > 5) {
      throw const FormatException('invalid attachment manifest');
    }
    final root = _canonicalDirectory(attachmentsRoot);
    final images = <MessageAttachment>[];
    final imageHashes = <String, String>{};
    final documents = <DocumentSidecar>[];
    final ids = <String>{};
    for (final entry in attachments) {
      if (entry is! Map) throw const FormatException('invalid attachment');
      final a = Map<String, dynamic>.from(entry);
      final id = _string(a, 'id');
      final name = _string(a, 'name');
      final kind = _string(a, 'kind');
      if (!ids.add(id)) throw const FormatException('duplicate attachment id');
      if (kind != 'image' && kind != 'document') {
        throw const FormatException('invalid attachment kind');
      }
      if (images.length >= 4 && kind == 'image') {
        throw const FormatException('too many images');
      }
      final path = _containedPath(_string(a, 'path'), root);
      final size = a['size'];
      if (size is! int ||
          size < 0 ||
          size > (kind == 'image' ? 2 * 1024 * 1024 : 10 * 1024 * 1024)) {
        throw const FormatException('invalid attachment size');
      }
      final digest = _string(a, 'sha256');
      if (!RegExp(r'^[0-9a-fA-F]{64}$').hasMatch(digest)) {
        throw const FormatException('invalid attachment hash');
      }
      final mime = _string(a, 'mimeType').toLowerCase();
      if (!RegExp(r'^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$').hasMatch(mime)) {
        throw const FormatException('invalid attachment type');
      }
      if (kind == 'image') {
        if (!const {
          'image/png',
          'image/jpeg',
          'image/webp',
          'image/gif',
        }.contains(mime)) {
          throw const FormatException('unsupported image type');
        }
        imageHashes[id] = digest.toLowerCase();
        images.add(
          MessageAttachment(
            id: id,
            type: AttachmentType.image,
            path: path,
            mimeType: mime,
            size: size,
          ),
        );
      } else {
        if (mime.startsWith('image/')) {
          throw const FormatException('image marked as document');
        }
        documents.add(
          DocumentSidecar(
            id: id,
            name: name,
            path: path,
            mimeType: mime,
            size: size,
            sha256: digest.toLowerCase(),
            textPath: a['textPath'] == null
                ? null
                : _containedPath(_string(a, 'textPath'), root),
            textChars: a['textChars'] == null
                ? null
                : _nonNegativeInt(a, 'textChars'),
            textTruncated: a['textTruncated'] == null
                ? false
                : _bool(a, 'textTruncated'),
          ),
        );
      }
    }
    return AgentPrompt(
      text: text.trim(),
      images: images,
      imageHashes: imageHashes,
      documents: documents,
    );
  }

  /// Verify existence, canonical containment (including symlinks), byte size,
  /// SHA-256 and image signatures. No byte is dispatched before this succeeds.
  Future<AgentPrompt> validateFiles() async {
    if (_validated) return this;
    final checked = <MessageAttachment>[];
    for (final image in images) {
      final expectedHash = _imageHashes[image.id];
      if (expectedHash == null) {
        throw const FormatException('missing image hash');
      }
      final digest = await _verifyFile(image.path, image.size!, expectedHash);
      final mime = _imageMime(digest.bytes);
      if (mime == null || mime != image.mimeType) {
        throw const FormatException('image bytes do not match declared type');
      }
      checked.add(
        MessageAttachment(
          id: image.id,
          type: AttachmentType.image,
          path: digest.path,
          mimeType: mime,
          size: digest.bytes.length,
        ),
      );
    }
    final docs = <DocumentSidecar>[];
    for (final doc in documents) {
      final digest = await _verifyFile(doc.path, doc.size, doc.sha256);
      // Text MIME types must actually decode as UTF-8. Other document types
      // remain valid attachments but get an honest unsupported-text note.
      if (_isTextMime(doc.mimeType)) {
        utf8.decode(digest.bytes);
      }
      docs.add(
        DocumentSidecar(
          id: doc.id,
          name: doc.name,
          path: digest.path,
          mimeType: doc.mimeType,
          size: digest.bytes.length,
          sha256: doc.sha256,
          textPath: doc.textPath,
          textChars: doc.textChars,
          textTruncated: doc.textTruncated,
        ),
      );
    }
    return AgentPrompt._(text: text, images: checked, documents: docs);
  }

  /// First user message content. Documents are sidecars in the text block;
  /// images use the provider adapter's shared image_url data-URI helper.
  Future<Object> userContent() async {
    final notes = <String>[];
    for (final doc in documents) {
      String? sidecar;
      String? failure;
      try {
        final file = File(doc.textPath ?? '');
        if (doc.textPath == null || !await file.exists()) {
          failure = 'no readable text sidecar';
        } else {
          final bytes = await file.readAsBytes();
          sidecar = utf8.decode(bytes);
          if (doc.textChars != null && doc.textChars != sidecar.length) {
            failure = 'text sidecar length differs from manifest';
          }
        }
      } catch (_) {
        failure = 'text sidecar is unreadable';
      }
      if (sidecar != null && failure == null) {
        var text = sidecar;
        var truncated = doc.textTruncated;
        if (text.length > 20000) {
          text = text.substring(0, 20000);
          truncated = true;
        }
        notes.add('文档「${doc.name}」文本${truncated ? '（已截断）' : ''}：\n$text');
      } else {
        notes.add(
          '文档「${doc.name}」未能读取文本（${failure ?? 'unsupported document type'}）。'
          '文件：${doc.path}；清单：${doc.name}，${doc.mimeType}，${doc.size} bytes。',
        );
      }
    }
    final textBlock = [text, ...notes].join('\n\n');
    if (images.isEmpty) return textBlock;
    return buildMultimodalUserContent(textBlock, images);
  }
}

class DocumentSidecar {
  const DocumentSidecar({
    required this.id,
    required this.name,
    required this.path,
    required this.mimeType,
    required this.size,
    required this.sha256,
    this.textPath,
    this.textChars,
    this.textTruncated = false,
  });

  final String id;
  final String name;
  final String path;
  final String mimeType;
  final int size;
  final String sha256;
  final String? textPath;
  final int? textChars;
  final bool textTruncated;
}

class _VerifiedFile {
  const _VerifiedFile(this.path, this.bytes);
  final String path;
  final List<int> bytes;
}

Future<_VerifiedFile> _verifyFile(
  String path,
  int expectedSize,
  String expectedHash,
) async {
  final file = File(path);
  final length = await file.length();
  if (length != expectedSize) {
    throw const FormatException('attachment size mismatch');
  }
  if (length > 10 * 1024 * 1024) {
    throw const FormatException('attachment too large');
  }
  final bytes = await file.readAsBytes();
  if (sha256.convert(bytes).toString() != expectedHash) {
    throw const FormatException('attachment hash mismatch');
  }
  return _VerifiedFile(path, bytes);
}

String _canonicalDirectory(Directory dir) {
  if (!dir.existsSync()) {
    throw const FormatException('attachments root missing');
  }
  return p.normalize(dir.resolveSymbolicLinksSync());
}

String _containedPath(String value, String root) {
  if (value.isEmpty || !p.isAbsolute(value)) {
    throw const FormatException('attachment path must be absolute');
  }
  final normalized = p.normalize(value);
  final file = File(normalized);
  if (!file.existsSync()) throw const FormatException('attachment missing');
  final canonical = p.normalize(file.resolveSymbolicLinksSync());
  if (!p.isWithin(root, canonical)) {
    throw const FormatException('attachment symlink escapes root');
  }
  return canonical;
}

String _string(Map<String, dynamic> raw, String key) {
  final value = raw[key];
  if (value is! String ||
      value.trim().isEmpty ||
      value.length > 1024 ||
      value.contains('\u0000')) {
    throw FormatException('invalid $key');
  }
  return value.trim();
}

int _nonNegativeInt(Map<String, dynamic> raw, String key) {
  final value = raw[key];
  if (value is! int || value < 0) throw FormatException('invalid $key');
  return value;
}

bool _bool(Map<String, dynamic> raw, String key) {
  final value = raw[key];
  if (value is! bool) throw FormatException('invalid $key');
  return value;
}

bool _isTextMime(String mime) =>
    mime == 'text/plain' ||
    mime == 'text/markdown' ||
    mime == 'text/csv' ||
    mime == 'application/json';

String? _imageMime(List<int> bytes) {
  if (bytes.length >= 8 &&
      bytes[0] == 0x89 &&
      bytes[1] == 0x50 &&
      bytes[2] == 0x4e &&
      bytes[3] == 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 3 &&
      bytes[0] == 0xff &&
      bytes[1] == 0xd8 &&
      bytes[2] == 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 12 &&
      String.fromCharCodes(bytes.sublist(0, 4)) == 'RIFF' &&
      String.fromCharCodes(bytes.sublist(8, 12)) == 'WEBP') {
    return 'image/webp';
  }
  if (bytes.length >= 6 &&
      const [
        'GIF87a',
        'GIF89a',
      ].contains(String.fromCharCodes(bytes.sublist(0, 6)))) {
    return 'image/gif';
  }
  return null;
}
