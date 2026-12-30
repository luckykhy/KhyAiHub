// F-03 origin-bound secure storage tests (no platform plugin needed).
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/pc_remote_session_store.dart';

class _MemoryAdapter implements PcRemoteStorageAdapter {
  final Map<String, String> values = <String, String>{};
  bool failRead = false;

  @override
  Future<String?> read(String key) async {
    if (failRead) throw StateError('storage unavailable');
    return values[key];
  }

  @override
  Future<void> write(String key, String value) async {
    values[key] = value;
  }

  @override
  Future<void> delete(String key) async {
    values.remove(key);
  }
}

void main() {
  test('stores token/role/savedAt keyed by exact origin and never URL/pairCode', () async {
    final adapter = _MemoryAdapter();
    final store = PcRemoteSessionStore(adapter: adapter);
    const origin = 'https://192.168.1.9:9417';

    expect(
      await store.save(
        origin: origin,
        token: 'old-token-123',
        role: 'operator',
        savedAtMs: 1700000000000,
      ),
      isTrue,
    );
    final key = PcRemoteSessionStore.keyFor(origin)!;
    expect(adapter.values.keys.single, key);
    final raw = adapter.values[key]!;
    final decoded = (jsonDecode(raw) as Map).cast<String, Object?>();
    expect(decoded.keys.toSet(), {'origin', 'token', 'role', 'savedAtMs'});
    expect(raw, isNot(contains('/r')));
    expect(raw, isNot(contains('pairCode')));
    expect(raw, isNot(contains('#p=')));

    final loaded = await store.load(origin);
    expect(loaded, isNotNull);
    expect(loaded!.origin, origin);
    expect(loaded.token, 'old-token-123');
    expect(loaded.role, 'operator');
    expect(loaded.savedAtMs, 1700000000000);
  });

  test('only the exact origin can read its session', () async {
    final adapter = _MemoryAdapter();
    final store = PcRemoteSessionStore(adapter: adapter);
    await store.save(
      origin: 'https://192.168.1.9:9417',
      token: 'token-for-192-168-1-9',
      role: 'operator',
    );

    expect(await store.load('https://192.168.1.10:9417'), isNull);
    expect(await store.load('https://192.168.1.9:9418'), isNull);
    expect(await store.load('http://192.168.1.9:9417'), isNull);
    expect(await store.load('https://192.168.2.9:9417'), isNull);

    // A corrupted payload whose stored origin differs is rejected even when it
    // sits under the requested origin's key.
    final key = PcRemoteSessionStore.keyFor('https://192.168.1.10:9417')!;
    adapter.values[key] = jsonEncode({
      'origin': 'https://192.168.1.9:9417',
      'token': 'wrong-origin-token',
      'role': 'operator',
      'savedAtMs': 1,
    });
    expect(await store.load('https://192.168.1.10:9417'), isNull);
  });

  test('clear removes only one origin and leaves other origins intact', () async {
    final adapter = _MemoryAdapter();
    final store = PcRemoteSessionStore(adapter: adapter);
    const a = 'https://192.168.1.9:9417';
    const b = 'https://192.168.1.10:9417';
    await store.save(origin: a, token: 'token-a-111', role: 'operator');
    await store.save(origin: b, token: 'token-b-222', role: 'viewer');

    await store.clear(a);
    expect(await store.load(a), isNull);
    final remaining = await store.load(b);
    expect(remaining, isNotNull);
    expect(remaining!.token, 'token-b-222');
    expect(remaining.role, 'viewer');
  });

  test('rejects invalid token/role and fails soft on storage errors', () async {
    final adapter = _MemoryAdapter();
    final store = PcRemoteSessionStore(adapter: adapter);
    expect(await store.save(origin: 'https://192.168.1.9:9417', token: '', role: 'operator'), isFalse);
    expect(await store.save(origin: 'https://192.168.1.9:9417', token: 'abc', role: 'root'), isFalse);
    expect(await store.save(origin: 'not-an-origin', token: 'abc', role: 'viewer'), isFalse);
    expect(await store.save(origin: 'https://192.168.1.9:9417', token: 'has space', role: 'viewer'), isFalse);

    await store.save(origin: 'https://192.168.1.9:9417', token: 'valid-token', role: 'viewer');
    adapter.failRead = true;
    expect(await store.load('https://192.168.1.9:9417'), isNull);
  });

  test('keyFor normalizes canonical https origins only', () {
    expect(PcRemoteSessionStore.keyFor('https://192.168.1.9:9417'),
        '${PcRemoteSessionStore.keyPrefix}https://192.168.1.9:9417');
    expect(PcRemoteSessionStore.keyFor('https://192.168.1.9:443'),
        '${PcRemoteSessionStore.keyPrefix}https://192.168.1.9');
    expect(PcRemoteSessionStore.keyFor('http://192.168.1.9:80'), isNull);
    expect(PcRemoteSessionStore.keyFor('not-an-origin'), isNull);
  });
}
