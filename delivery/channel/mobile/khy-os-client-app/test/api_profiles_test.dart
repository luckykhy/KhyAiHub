import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/config/api_profiles.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('plugins.it_nomads.com/flutter_secure_storage');
  final values = <String, String>{};

  setUp(() {
    values.clear();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          final args = call.arguments as Map;
          final key = args['key'] as String;
          switch (call.method) {
            case 'read':
              return values[key];
            case 'write':
              values[key] = args['value'] as String;
              return null;
            case 'delete':
              values.remove(key);
              return null;
            default:
              return null;
          }
        });
  });

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  test('profile JSON round-trips without losing credentials or fields', () {
    final profile = ApiProfile(
      id: 'p1',
      name: 'StepFun',
      baseUrl: 'https://api.stepfun.com/v1',
      apiKey: 'test-key',
      model: 'step-5-preview',
      systemPrompt: 'be concise',
      updatedAt: 123,
    );
    final restored = ApiProfile.fromJson(profile.toJson());
    expect(restored.id, profile.id);
    expect(restored.name, profile.name);
    expect(restored.baseUrl, profile.baseUrl);
    expect(restored.apiKey, profile.apiKey);
    expect(restored.model, profile.model);
    expect(restored.systemPrompt, profile.systemPrompt);
    expect(restored.updatedAt, profile.updatedAt);
  });

  test('profiles persist, activate, switch and delete locally', () async {
    final first = await ApiProfileStore.instance.save(
      ApiProfile(
        id: '',
        name: 'StepFun',
        baseUrl: 'https://api.stepfun.com/v1',
        apiKey: 'key-a',
        model: 'step-5-preview',
        systemPrompt: '',
        updatedAt: 0,
      ),
    );
    final second = await ApiProfileStore.instance.save(
      ApiProfile(
        id: '',
        name: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'key-b',
        model: 'gpt-test',
        systemPrompt: '',
        updatedAt: 0,
      ),
    );
    expect(first.id, isNotEmpty);
    expect(second.id, isNot(first.id));
    expect(await ApiProfileStore.instance.list(), hasLength(2));

    await ApiProfileStore.instance.setActiveId(second.id);
    expect(await ApiProfileStore.instance.activeId(), second.id);

    await ApiProfileStore.instance.delete(second.id);
    expect(await ApiProfileStore.instance.list(), hasLength(1));
    expect(await ApiProfileStore.instance.activeId(), isNull);
  });
}
