import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/config/app_config.dart';
import 'package:khy_os_client/core/config/built_in_keys.dart';
import 'package:khy_os_client/core/config/endpoint_defaults.dart';

void main() {
  group('AppConfigData', () {
    test('hasUserKey', () {
      final c = AppConfigData(
        baseUrl: 'https://x.com',
        apiKey: 'sk-123',
        model: 'gpt-4',
      );
      expect(c.hasUserKey, true);

      final empty = AppConfigData(
        baseUrl: 'https://x.com',
        apiKey: '',
        model: 'gpt-4',
      );
      expect(empty.hasUserKey, false);
    });

    test('isConfigured requires baseUrl AND effectiveApiKey', () {
      final c = AppConfigData(baseUrl: '', apiKey: '', model: 'gpt-4');
      expect(c.isConfigured, false);

      final ok = AppConfigData(
        baseUrl: 'https://x.com',
        apiKey: 'sk-123',
        model: 'gpt-4',
      );
      expect(ok.isConfigured, true);
    });

    test('effectiveApiKey uses user key when present', () {
      final c = AppConfigData(
        baseUrl: 'https://unknown.com',
        apiKey: 'user-key',
        model: 'm',
      );
      expect(c.effectiveApiKey, 'user-key');
    });

    test('effectiveApiKey falls back to builtin for known baseUrl', () {
      // Use a known builtin provider URL
      final providers = BuiltInKeys.providers;
      expect(providers, isNotEmpty);

      BuiltInProvider? firstWithKey;
      try {
        firstWithKey = providers.values.firstWhere((p) => p.hasKey);
      } catch (_) {}
      if (firstWithKey != null) {
        final c = AppConfigData(
          baseUrl: firstWithKey.baseUrl,
          apiKey: '',
          model: 'm',
        );
        expect(c.hasBuiltInKey, true);
        expect(c.effectiveApiKey, isNotEmpty);
        expect(c.usingBuiltInKey, true);
      }
    });

    test('Zen 端点优先使用用户账号 Key', () {
      final c = AppConfigData(
        baseUrl: kOpencodeZenBaseUrl,
        apiKey: 'sk-user-byok',
        model: 'mimo-v2.6-flash-free',
      );
      expect(c.hasUserKey, isTrue);
      expect(c.effectiveApiKey, 'sk-user-byok');
    });

    test('Zen 端点空用户 Key 回退匿名 public', () {
      final c = AppConfigData(
        baseUrl: kOpencodeZenBaseUrl,
        apiKey: '',
        model: 'mimo-v2.6-flash-free',
      );
      expect(c.hasUserKey, isFalse);
      expect(c.effectiveApiKey, 'public');
    });

    test('Amoo 本机助手无远程 Key 也算已配置，且不伪造静态 token', () {
      final c = AppConfigData(
        baseUrl: 'http://127.0.0.1:8899/v1',
        apiKey: '',
        model: 'openclaw/default',
      );
      expect(c.isAmooLocalProvider, isTrue);
      expect(c.isConfigured, isTrue);
      expect(c.hasUserKey, isFalse);
      expect(c.hasBuiltInKey, isFalse);
      expect(c.effectiveApiKey, isEmpty);
      expect(c.usingBuiltInKey, isFalse);
      expect(c.maskedEffectiveKey, contains('本机令牌'));
      expect(c.toJson()['apiKey'], isEmpty);
      expect(c.toJson().toString(), isNot(contains('sk-amoo-')));
    });

    test('Amoo 本机助手仍优先使用用户显式填写的 Key', () {
      final c = AppConfigData(
        baseUrl: 'http://127.0.0.1:8899/v1',
        apiKey: 'user-override',
        model: 'openclaw/main',
      );
      expect(c.hasUserKey, isTrue);
      expect(c.effectiveApiKey, 'user-override');
      expect(c.isConfigured, isTrue);
    });

    test('withAmooModel 只写既有字段，并清空任何持久化 Key', () {
      final original = AppConfigData(
        baseUrl: 'https://old.example/v1',
        apiKey: 'old-user-key',
        model: 'old-model',
        systemPrompt: 'keep',
      );
      final amoo = original.withAmooModel('openclaw/main');

      expect(amoo.baseUrl, BuiltInKeys.amooBaseUrl);
      expect(amoo.apiKey, isEmpty);
      expect(amoo.model, 'openclaw/main');
      expect(amoo.systemPrompt, 'keep');
      expect(amoo.isAmooLocalProvider, isTrue);
      expect(amoo.isAmooLocalModel, isTrue);
      expect(amoo.providerIdentity, BuiltInKeys.amooProviderName);
      expect(amoo.toJson()['apiKey'], isEmpty);
    });

    test('maskedApiKey shows first8...last4 for long keys', () {
      final c = AppConfigData(
        baseUrl: 'https://x.com',
        apiKey: 'sk-examplekey12345',
        model: 'm',
      );
      final masked = c.maskedApiKey;
      expect(masked, contains('...'));
      expect(masked.length, lessThan('sk-examplekey12345'.length));
    });

    test('maskedApiKey short key unchanged', () {
      final c = AppConfigData(
        baseUrl: 'https://x.com',
        apiKey: 'short',
        model: 'm',
      );
      expect(c.maskedApiKey, 'short');
    });

    test('maskedApiKey empty when no user key', () {
      final c = AppConfigData(baseUrl: 'https://x.com', apiKey: '', model: 'm');
      expect(c.maskedApiKey, '');
    });

    test(
      'hasVisionConfig follows the chat model when vision fields are blank',
      () {
        final no = AppConfigData(baseUrl: '', apiKey: '', model: '');
        expect(no.hasVisionConfig, false);

        final current = AppConfigData(
          baseUrl: 'https://api.stepfun.com/v1',
          apiKey: 'k',
          model: 'step-5-preview',
        );
        expect(current.hasVisionConfig, true);
        expect(current.effectiveVisionBaseUrl, 'https://api.stepfun.com/v1');
        expect(current.effectiveVisionModel, 'step-5-preview');
        expect(current.effectiveVisionKey, 'k');

        final yes = AppConfigData(
          baseUrl: 'https://x.com',
          apiKey: 'k',
          model: 'm',
          visionBaseUrl: 'https://vision.com',
          visionApiKey: 'vk',
          visionModel: 'gpt-4o',
        );
        expect(yes.hasVisionConfig, true);
        expect(yes.effectiveVisionBaseUrl, 'https://vision.com');
        expect(yes.effectiveVisionModel, 'gpt-4o');
      },
    );

    test('vision fields fall back independently and explicit values win', () {
      final urlOnly = AppConfigData(
        baseUrl: 'https://chat.example/v1',
        apiKey: 'chat-key',
        model: 'chat-model',
        visionBaseUrl: 'https://vision.example/v1',
      );
      expect(urlOnly.effectiveVisionBaseUrl, 'https://vision.example/v1');
      expect(urlOnly.effectiveVisionModel, 'chat-model');

      final modelOnly = AppConfigData(
        baseUrl: 'https://chat.example/v1',
        apiKey: 'chat-key',
        model: 'chat-model',
        visionModel: 'vision-model',
      );
      expect(modelOnly.effectiveVisionBaseUrl, 'https://chat.example/v1');
      expect(modelOnly.effectiveVisionModel, 'vision-model');

      final explicit = AppConfigData(
        baseUrl: 'https://chat.example/v1',
        apiKey: 'chat-key',
        model: 'chat-model',
        visionBaseUrl: 'https://vision.example/v1',
        visionApiKey: 'vision-key',
        visionModel: 'vision-model',
      );
      expect(explicit.effectiveVisionBaseUrl, 'https://vision.example/v1');
      expect(explicit.effectiveVisionModel, 'vision-model');
      expect(explicit.effectiveVisionKey, 'vision-key');
    });

    test('effectiveVisionKey falls back to main key', () {
      final c = AppConfigData(
        baseUrl: 'https://x.com',
        apiKey: 'main-key',
        model: 'm',
        visionBaseUrl: 'https://vision.com',
        visionModel: 'gpt-4o',
      );
      expect(c.effectiveVisionKey, 'main-key');

      final withVisionKey = AppConfigData(
        baseUrl: 'https://x.com',
        apiKey: 'main-key',
        model: 'm',
        visionBaseUrl: 'https://vision.com',
        visionApiKey: 'vision-key',
        visionModel: 'gpt-4o',
      );
      expect(withVisionKey.effectiveVisionKey, 'vision-key');
    });

    // ── visionIsLocal：隐私闸门的分类器 ──
    //
    // 这一组不是"配置解析"，是红线守卫。effectiveVisionKey 上面的回退逻辑
    // 和 P2 后台同步的启动闸门都读这一个 getter，所以它认错一个地址的后果
    // 不是显示错误，是用户的微信截屏被发去一个他们没同意的地方。

    test('visionIsLocal 认本机回环，且只认回环', () {
      for (final url in const [
        'http://localhost:11434/v1',
        'http://localhost',
        'http://127.0.0.1:11434/v1',
        'http://127.0.0.1',
        'http://[::1]:11434/v1',
        'http://user@localhost:11434/v1', // userinfo 不改变连到哪台机器
      ]) {
        expect(
          AppConfigData(
            baseUrl: '',
            apiKey: '',
            model: 'm',
            visionBaseUrl: url,
          ).visionIsLocal,
          true,
          reason: '$url 是本机回环，必须算本地',
        );
      }

      for (final url in const [
        'https://api.openai.com/v1',
        'http://192.168.2.46:11434/v1', // 局域网是别处，不是本机
        'http://10.0.0.5:11434/v1',
        'http://localhost.example.com/v1', // 前缀像回环，主机不是
        'http://localhostx/v1',
        'http://evil.com/?x=localhost',
        'not a url at all',
        '',
      ]) {
        expect(
          AppConfigData(
            baseUrl: '',
            apiKey: '',
            model: 'm',
            visionBaseUrl: url,
          ).visionIsLocal,
          false,
          reason: '$url 不是本机回环，绝不能算本地',
        );
      }
    });

    test('https 上的 localhost 仍是本机', () {
      // scheme 不改变"连到哪台机器"这个答案。TLS 到回环在实际部署里存在
      // （自签证书的本地代理），把它判成远程会让同步无谓地拒绝启动。
      final c = AppConfigData(
        baseUrl: '',
        apiKey: '',
        model: 'm',
        visionBaseUrl: 'https://localhost:11434/v1',
      );
      expect(c.visionIsLocal, true);
    });

    test('前缀匹配会被 localhost.example.com 骗过，所以必须按主机判', () {
      // 这一条单独存在，是因为 startsWith('http://localhost') 是这里最容易
      // 被写出来、也最危险的实现：它把别人的机器算成本机。方向很关键——
      // 误判成本地只是同步不启动（安全），误判成远程会让用户的微信截屏
      // 发去外部主机，而 App 每一处都以为它没出设备。
      const spoofed = 'http://localhost.example.com/v1';
      expect(
        spoofed.startsWith('http://localhost'),
        true,
        reason: '前提：朴素前缀实现确实会中招',
      );
      expect(
        AppConfigData(
          baseUrl: '',
          apiKey: '',
          model: 'm',
          visionBaseUrl: spoofed,
        ).visionIsLocal,
        false,
      );
    });

    test('本地视觉端点不发送任何 key，包括回退的主 key', () {
      // 把真凭证发到回环地址是无谓的暴露：能读到它的只有已经拿到这台设备的
      // 人，而 Ollama 根本不看这个头。所以本地不是"用主 key 顶着"，是空。
      final c = AppConfigData(
        baseUrl: 'https://x.com',
        apiKey: 'main-key',
        model: 'm',
        visionBaseUrl: 'http://localhost:11434/v1',
        visionModel: 'gelab-zero-4b',
      );
      expect(c.visionIsLocal, true);
      expect(c.effectiveVisionKey, '');
    });

    test('本地端点配上用户自己填的 visionApiKey 时仍然用那个', () {
      // 上一条只针对"没填 vision key"的情形。用户显式填了就不该被吞掉——
      // 有些代理型端点既要回环又要鉴权，替用户清空会让他连不上且不知道为什么。
      final c = AppConfigData(
        baseUrl: 'https://x.com',
        apiKey: 'main-key',
        model: 'm',
        visionBaseUrl: 'http://localhost:11434/v1',
        visionApiKey: 'vision-key',
        visionModel: 'gelab-zero-4b',
      );
      expect(c.effectiveVisionKey, 'vision-key');
    });

    test('空 visionBaseUrl 跟随主端点，不误判本机', () {
      final c = AppConfigData(
        baseUrl: 'https://x.com',
        apiKey: 'k',
        model: 'm',
      );
      expect(c.visionIsLocal, false);
      expect(c.hasVisionConfig, true);
      expect(c.effectiveVisionBaseUrl, 'https://x.com');
    });

    test('主端点为本机时，跟随的视觉请求不发送主 key', () {
      final c = AppConfigData(
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKey: 'main-key',
        model: 'local-vl',
      );
      expect(c.visionIsLocal, true);
      expect(c.effectiveVisionKey, '');
    });

    test('toJson / fromJson round-trip', () {
      final original = AppConfigData(
        baseUrl: 'https://api.com/v1',
        apiKey: 'sk-test',
        model: 'gpt-4o',
        systemPrompt: 'be nice',
        visionBaseUrl: 'https://vision.com',
        visionApiKey: 'vk',
        visionModel: 'gpt-4o-vision',
      );
      final restored = AppConfigData.fromJson(original.toJson());
      expect(restored.baseUrl, original.baseUrl);
      expect(restored.apiKey, original.apiKey);
      expect(restored.model, original.model);
      expect(restored.systemPrompt, original.systemPrompt);
      expect(restored.visionBaseUrl, original.visionBaseUrl);
      expect(restored.visionApiKey, original.visionApiKey);
      expect(restored.visionModel, original.visionModel);
    });

    test(
      'blank vision fields stay blank in JSON and still follow chat config',
      () {
        final original = AppConfigData(
          baseUrl: 'https://api.stepfun.com/v1',
          apiKey: 'sk-test',
          model: 'step-5-preview',
        );
        final restored = AppConfigData.fromJson(original.toJson());
        expect(restored.visionBaseUrl, isEmpty);
        expect(restored.visionModel, isEmpty);
        expect(restored.effectiveVisionBaseUrl, original.baseUrl);
        expect(restored.effectiveVisionModel, original.model);
        expect(restored.hasVisionConfig, isTrue);
      },
    );

    test('copyWith preserves unchanged fields', () {
      final original = AppConfigData(
        baseUrl: 'https://a.com',
        apiKey: 'key',
        model: 'm',
      );
      final updated = original.copyWith(model: 'new-model');
      expect(updated.model, 'new-model');
      expect(updated.baseUrl, 'https://a.com');
      expect(updated.apiKey, 'key');
    });

    // ── remoteMode：独立/远程档位必须活过一次重启 ──
    //
    // 2026-11-16 实机：模式只存在 widget 状态里，冷启动后用户选过的「独立」
    // 悄悄变回远程，「Zen 免费档由手机直连」也跟着失效。这条钉住三处：
    // 序列化、copyWith、以及 effective（它手工重建对象，最容易漏字段）。

    test('remoteMode 默认独立，且写进配置再读出来不变', () {
      const fresh = AppConfigData(baseUrl: '', apiKey: '', model: 'm');
      expect(fresh.remoteMode, false);

      final remote = fresh.copyWith(remoteMode: true);
      expect(remote.remoteMode, true);
      expect(AppConfigData.fromJson(remote.toJson()).remoteMode, true);

      // 只改别的字段时不能被 reset 回默认。
      expect(remote.copyWith(model: 'other').remoteMode, true);
    });

    test('effective 不会丢掉 remoteMode', () {
      // hasUserKey 为真时 effective 直接返回 this；这一支最容易验证也最容易写坏。
      final cfg = AppConfigData(
        baseUrl: 'https://opencode.ai/zen/v1',
        apiKey: 'public',
        model: 'mimo-v2.6-flash-free',
        remoteMode: true,
      );
      expect(cfg.effective.remoteMode, true);
    });

    test('老配置没有 remoteMode 这个键：按独立处理', () {
      final legacy = AppConfigData.fromJson({
        'baseUrl': 'https://a.com',
        'apiKey': '',
        'model': 'm',
      });
      expect(legacy.remoteMode, false);
    });

    // ── sessionSyncEnabled：会话同步的默认值 ──

    test('默认同步，且关闭后序列化回来仍是 false', () {
      const open = AppConfigData(baseUrl: '', apiKey: '', model: 'm');
      expect(open.sessionSyncEnabled, true);

      final closed = open.copyWith(sessionSyncEnabled: false);
      expect(closed.sessionSyncEnabled, false);
      final back = AppConfigData.fromJson(closed.toJson());
      expect(back.sessionSyncEnabled, false);
      // 关闭是用户做过的决定，写进配置再读出来不能变回开。
      expect(closed.toJson()['sessionSyncEnabled'], false);
    });

    test('老配置没有这个键：按默认开处理，整份配置照常读出来', () {
      final legacy = AppConfigData.fromJson({
        'baseUrl': 'https://a.com',
        'apiKey': 'k',
        'model': 'm',
      });
      expect(legacy.sessionSyncEnabled, true);
      expect(legacy.baseUrl, 'https://a.com');
    });

    test('值是坏类型时回到默认，而不是让整份配置反序列化失败', () {
      final broken = AppConfigData.fromJson({
        'baseUrl': 'https://a.com',
        'apiKey': 'k',
        'model': 'm',
        'sessionSyncEnabled': 'false',
      });
      expect(broken.sessionSyncEnabled, true);
      expect(broken.apiKey, 'k');
    });

    test('effective 不丢同步设置', () {
      // effective 在没有内置 key 时原样返回；这条钉的是"重造配置对象的
      // 那些分支也必须带上这个字段"——漏一个，用户关掉的同步就会在启动时变回开。
      const cfg = AppConfigData(
        baseUrl: 'https://unknown.example.com/v1',
        apiKey: '',
        model: 'm',
        sessionSyncEnabled: false,
      );
      expect(cfg.effective.sessionSyncEnabled, false);
    });
  });

  group('AppConfig persistence', () {
    setUp(() => FlutterSecureStorage.setMockInitialValues({}));

    test('Zen 账号 Key 保存后可从本机安全存储读回', () async {
      await AppConfig.save(
        baseUrl: kOpencodeZenBaseUrl,
        apiKey: 'sk-user-byok',
        model: 'mimo-v2.6-flash-free',
      );
      final loaded = await AppConfig.load();
      expect(loaded.baseUrl, kOpencodeZenBaseUrl);
      expect(loaded.apiKey, 'sk-user-byok');
      expect(loaded.model, 'mimo-v2.6-flash-free');
    });

    test('清除 Zen 账号 Key 后读回空值，其它配置保留', () async {
      await AppConfig.save(
        baseUrl: kOpencodeZenBaseUrl,
        apiKey: 'sk-user-byok',
        model: 'mimo-v2.6-flash-free',
        systemPrompt: 'keep-me',
      );
      await AppConfig.save(apiKey: '');
      final loaded = await AppConfig.load();
      expect(loaded.apiKey, isEmpty);
      expect(loaded.baseUrl, kOpencodeZenBaseUrl);
      expect(loaded.model, 'mimo-v2.6-flash-free');
      expect(loaded.systemPrompt, 'keep-me');
    });
  });

  group('BuiltInKeys', () {
    test('providers is non-empty', () {
      expect(BuiltInKeys.providers, isNotEmpty);
    });

    test('get returns provider by name or null', () {
      final names = BuiltInKeys.providers.keys.toList();
      final found = BuiltInKeys.get(names.first);
      expect(found, isNotNull);
      expect(found!.baseUrl, isNotEmpty);

      expect(BuiltInKeys.get('nonexistent-provider-xyz'), isNull);
    });

    test('matchBaseUrl exact match', () {
      final providers = BuiltInKeys.providers.values;
      final withKey = providers.where((p) => p.hasKey).firstOrNull;
      if (withKey != null) {
        expect(BuiltInKeys.matchBaseUrl(withKey.baseUrl), isA<String>());
      }
    });

    test('matchBaseUrl unknown URL returns null', () {
      expect(
        BuiltInKeys.matchBaseUrl('https://unknown-domain-xyz.com/v1'),
        isNull,
      );
    });

    test('hasBuiltInKey true for known provider with key', () {
      final providers = BuiltInKeys.providers.values;
      final withKey = providers.where((p) => p.hasKey).firstOrNull;
      if (withKey != null) {
        expect(BuiltInKeys.hasBuiltInKey(withKey.baseUrl), true);
      }
    });

    test('hasBuiltInKey false for unknown URL', () {
      expect(BuiltInKeys.hasBuiltInKey('https://not-a-provider.com/v1'), false);
    });

    test('getBuiltInKey returns non-empty for known provider', () {
      final providers = BuiltInKeys.providers.values;
      final withKey = providers.where((p) => p.hasKey).firstOrNull;
      if (withKey != null) {
        final key = BuiltInKeys.getBuiltInKey(withKey.baseUrl);
        expect(key, isNotEmpty);
      }
    });

    test('getBuiltInKey returns empty for unknown URL', () {
      expect(BuiltInKeys.getBuiltInKey('https://unknown.com/v1'), '');
    });

    test('defaultProvider 是 agnes，且永远不返回 null', () async {
      // 用户明确要求"不要默认智谱，默认 agnes"。这里同时守住另一件事：
      // 这个 getter 以前写的是"返回第一个有内置 key 的"，而 R2 禁止明文 key
      // 进 bundle，所以那个循环永远不命中，实际悄悄返回注册表第一项。
      final def = BuiltInKeys.defaultProvider;
      expect(def.baseUrl, 'https://apihub.agnes-ai.com/v1');
      expect(def.defaultModel, isNotEmpty);
    });

    test('没有任何内置供应商携带明文 key（R2 守卫）', () {
      // 这不是"功能测试"，是红线守卫：一旦有人把真 key 硬编码进
      // built_in_keys.dart 并让 hasKey 变 true，这条会亮红。
      for (final entry in BuiltInKeys.providers.entries) {
        expect(
          entry.value.hasKey,
          false,
          reason: '${entry.key} 携带了内置 key，违反 R2（禁止明文 key 进 bundle）',
        );
      }
    });

    test('没有用户 key 时 effective 不伪造 key', () {
      // 既然一个内置 key 都没有，effective 必须原样返回而不是编一个出来。
      const cfg = AppConfigData(
        baseUrl: 'https://unknown.example.com/v1',
        apiKey: '',
        model: 'm',
      );
      expect(cfg.effective.apiKey, '');
      expect(cfg.effective.baseUrl, 'https://unknown.example.com/v1');
    });
  });
}
