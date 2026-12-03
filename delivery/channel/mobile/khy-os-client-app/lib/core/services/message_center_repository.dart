import 'package:path/path.dart' as p;
import 'package:sqflite/sqflite.dart';

import 'message_center_models.dart';

class MessageCenterRepository {
  Database? _db;

  Future<Database> _open() async {
    if (_db != null) return _db!;
    final dir = await getDatabasesPath();
    final path = p.join(dir, 'message_center.db');
    _db = await openDatabase(path, version: 1, onCreate: (db, _) async {
      await db.execute('''
        CREATE TABLE sessions (
          session_id TEXT PRIMARY KEY,
          title TEXT,
          source_kind TEXT,
          last_message_seq INTEGER,
          unread_count INTEGER,
          last_message TEXT
        )
      ''');
      await db.execute('''
        CREATE TABLE messages (
          message_id TEXT PRIMARY KEY,
          session_id TEXT,
          seq INTEGER,
          body TEXT,
          sender_name TEXT,
          kind TEXT,
          created_at INTEGER,
          UNIQUE(session_id, seq)
        )
      ''');
      await db.execute('''
        CREATE TABLE outbox (
          client_message_id TEXT PRIMARY KEY,
          session_id TEXT,
          body TEXT,
          created_at INTEGER
        )
      ''');
      await db.execute('''
        CREATE TABLE cursors (
          device_id TEXT PRIMARY KEY,
          last_event_seq INTEGER
        )
      ''');
    });
    return _db!;
  }

  Future<void> cacheSessions(List<MessageCenterSession> sessions) async {
    final db = await _open();
    final batch = db.batch();
    for (final session in sessions) {
      batch.insert('sessions', {
        'session_id': session.id,
        'title': session.title,
        'source_kind': session.sourceKind,
        'last_message_seq': session.lastMessageSeq,
        'unread_count': session.unreadCount,
        'last_message': session.lastMessage,
      }, conflictAlgorithm: ConflictAlgorithm.replace);
    }
    await batch.commit(noResult: true);
  }

  Future<List<MessageCenterSession>> cachedSessions() async {
    final db = await _open();
    final rows = await db.query('sessions', orderBy: 'last_message_seq DESC');
    return rows.map((row) => MessageCenterSession(
      id: '${row['session_id']}',
      title: '${row['title'] ?? ''}',
      sourceKind: '${row['source_kind'] ?? 'khy'}',
      lastMessageSeq: int.tryParse('${row['last_message_seq'] ?? 0}') ?? 0,
      unreadCount: int.tryParse('${row['unread_count'] ?? 0}') ?? 0,
      lastMessage: '${row['last_message'] ?? ''}',
    )).toList();
  }

  Future<void> cacheMessages(String sessionId, List<MessageCenterMessage> messages) async {
    final db = await _open();
    final batch = db.batch();
    for (final message in messages) {
      batch.insert('messages', {
        'message_id': message.id,
        'session_id': sessionId,
        'seq': message.seq,
        'body': message.body,
        'sender_name': message.senderName,
        'kind': message.kind,
        'created_at': message.createdAt,
      }, conflictAlgorithm: ConflictAlgorithm.replace);
    }
    await batch.commit(noResult: true);
  }

  Future<List<MessageCenterMessage>> cachedMessages(String sessionId) async {
    final db = await _open();
    final rows = await db.query('messages', where: 'session_id = ?', whereArgs: [sessionId], orderBy: 'seq ASC');
    return rows.map((row) => MessageCenterMessage(
      id: '${row['message_id']}',
      sessionId: sessionId,
      seq: int.tryParse('${row['seq'] ?? 0}') ?? 0,
      kind: '${row['kind'] ?? 'agent'}',
      senderName: '${row['sender_name'] ?? 'Khy'}',
      body: '${row['body'] ?? ''}',
      createdAt: int.tryParse('${row['created_at'] ?? 0}') ?? 0,
    )).toList();
  }

  Future<void> enqueue(String sessionId, String body, String clientMessageId) async {
    final db = await _open();
    await db.insert('outbox', {
      'client_message_id': clientMessageId,
      'session_id': sessionId,
      'body': body,
      'created_at': DateTime.now().millisecondsSinceEpoch,
    }, conflictAlgorithm: ConflictAlgorithm.ignore);
  }

  Future<List<Map<String, Object?>>> pendingOutbox() async {
    final db = await _open();
    return db.query('outbox', orderBy: 'created_at ASC');
  }

  Future<void> markSent(String clientMessageId) async {
    final db = await _open();
    await db.delete('outbox', where: 'client_message_id = ?', whereArgs: [clientMessageId]);
  }

  Future<int> cursor(String deviceId) async {
    final db = await _open();
    final rows = await db.query('cursors', where: 'device_id = ?', whereArgs: [deviceId], limit: 1);
    return rows.isEmpty ? 0 : int.tryParse('${rows.first['last_event_seq'] ?? 0}') ?? 0;
  }

  Future<void> saveCursor(String deviceId, int seq) async {
    final db = await _open();
    await db.insert('cursors', {
      'device_id': deviceId,
      'last_event_seq': seq,
    }, conflictAlgorithm: ConflictAlgorithm.replace);
  }

  Future<void> close() async {
    await _db?.close();
    _db = null;
  }
}
