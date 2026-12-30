import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/config/app_config.dart';
import 'package:khy_os_client/core/config/built_in_keys.dart';
import 'package:khy_os_client/core/services/chat_destination.dart';
import 'package:khy_os_client/core/services/chat_target.dart';

AppConfigData amooConfig({String model = 'openclaw/main'}) =>
    AppConfigData(baseUrl: BuiltInKeys.amooBaseUrl, apiKey: '', model: model);

void main() {
  group('ChatDestinationResolver Amoo provider', () {
    test('exact local URL resolves to Amoo with a runtime-only credential', () {
      final destination = ChatDestinationResolver.resolve(
        amooConfig(),
        ActiveDriverNotifier.kAssistantDriverId,
      );

      expect(destination.kind, ChatDestinationKind.provider);
      expect(destination.targetId, ActiveDriverNotifier.kAssistantDriverId);
      expect(destination.providerId, 'amoo');
      expect(destination.isAmoo, isTrue);
      expect(destination.baseUrl, BuiltInKeys.amooBaseUrl);
      expect(destination.model, 'openclaw/main');
      expect(destination.runtimeCredential, isTrue);
      expect(destination.displayLabel, 'Amoo · openclaw/main');
    });

    test('whitespace-padded lookalike is rejected instead of normalized', () {
      final config = amooConfig().copyWith(
        baseUrl: ' ${BuiltInKeys.amooBaseUrl} ',
      );
      expect(
        config.isAmooLocalProvider,
        isTrue,
        reason: 'the shared classifier trims before comparing',
      );

      expect(
        () => ChatDestinationResolver.resolve(
          config,
          ActiveDriverNotifier.kAssistantDriverId,
        ),
        throwsA(
          isA<ChatDestinationException>().having(
            (e) => e.message,
            'message',
            contains('地址无效'),
          ),
        ),
      );
    });

    test(
      'host, port, scheme and path lookalikes never receive Amoo routing',
      () {
        for (final url in const [
          'http://127.0.0.1:8898/v1',
          'http://localhost:8899/v1',
          'https://127.0.0.1:8899/v1',
          'http://127.0.0.1:8899/v1.evil',
          'http://127.0.0.1:8899/v1/',
        ]) {
          final destination = ChatDestinationResolver.resolve(
            amooConfig().copyWith(baseUrl: url),
            ActiveDriverNotifier.kAssistantDriverId,
          );
          expect(destination.isAmoo, isFalse, reason: url);
          expect(destination.runtimeCredential, isFalse, reason: url);
          expect(destination.baseUrl, url);
        }
      },
    );

    test('master switch blocks Amoo without falling back', () {
      final config = amooConfig().copyWith(disabledDrivers: const ['amoo']);

      expect(
        () => ChatDestinationResolver.resolve(
          config,
          ActiveDriverNotifier.kAssistantDriverId,
        ),
        throwsA(
          isA<ChatDestinationException>().having(
            (e) => e.message,
            'message',
            'Amoo 已停用，请选择其他提供商',
          ),
        ),
      );
    });

    test('invalid Amoo model is rejected without fallback', () {
      expect(
        () => ChatDestinationResolver.resolve(
          amooConfig(model: 'openclaw/unknown'),
          ActiveDriverNotifier.kAssistantDriverId,
        ),
        throwsA(
          isA<ChatDestinationException>().having(
            (e) => e.message,
            'message',
            contains('模型无效'),
          ),
        ),
      );
    });

    test('legacy persisted Amoo config remains routable', () {
      final legacy = AppConfigData.fromJson({
        'baseUrl': BuiltInKeys.amooBaseUrl,
        'apiKey': '',
        'model': 'openclaw/default',
      });
      final destination = ChatDestinationResolver.resolve(
        legacy,
        ActiveDriverNotifier.kAssistantDriverId,
      );

      expect(destination.isAmoo, isTrue);
      expect(destination.model, 'openclaw/default');
      expect(destination.runtimeCredential, isTrue);
    });

    test(
      'resolution never writes a runtime credential into persisted config',
      () {
        final config = amooConfig();
        ChatDestinationResolver.resolve(
          config,
          ActiveDriverNotifier.kAssistantDriverId,
        );

        expect(config.apiKey, isEmpty);
        expect(config.effectiveApiKey, isEmpty);
        expect(config.toJson()['apiKey'], isEmpty);
        expect(config.toJson().toString(), isNot(contains('Bearer')));
      },
    );
  });

  group('ChatDestinationResolver existing routes', () {
    test(
      'normal built-in provider keeps its configured endpoint and model',
      () {
        final config = AppConfigData(
          baseUrl: BuiltInKeys.get('Agnes')!.baseUrl,
          apiKey: '',
          model: 'agnes-2.5-flash',
        );
        final destination = ChatDestinationResolver.resolve(
          config,
          ActiveDriverNotifier.kAssistantDriverId,
        );

        expect(destination.kind, ChatDestinationKind.provider);
        expect(destination.providerId, 'Agnes');
        expect(destination.baseUrl, config.baseUrl);
        expect(destination.model, config.model);
        expect(destination.runtimeCredential, isFalse);
        expect(destination.displayLabel, 'agnes-2.5-flash/Agnes');
      },
    );

    test('custom provider keeps custom identity', () {
      final config = AppConfigData(
        baseUrl: 'https://provider.example/v1',
        apiKey: 'user-key',
        model: 'model-a',
      );
      final destination = ChatDestinationResolver.resolve(
        config,
        ActiveDriverNotifier.kAssistantDriverId,
      );

      expect(destination.providerId, 'custom');
      expect(destination.baseUrl, config.baseUrl);
      expect(destination.model, 'model-a');
    });

    test('non-assistant target preserves driver routing', () {
      final destination = ChatDestinationResolver.resolve(
        amooConfig(),
        'script',
      );

      expect(destination.kind, ChatDestinationKind.driver);
      expect(destination.targetId, 'script');
      expect(destination.providerId, 'custom');
      expect(destination.baseUrl, isEmpty);
      expect(destination.model, isEmpty);
      expect(destination.runtimeCredential, isFalse);
      expect(destination.displayLabel, '本地脚本');
    });
  });
}
