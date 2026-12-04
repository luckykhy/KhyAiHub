// khy-canary: Khy-20261203-UNIFIED-DESTINATION
import 'package:khy_os_client/core/config/app_config.dart';
import 'package:khy_os_client/core/config/built_in_keys.dart';
import 'package:khy_os_client/core/drivers/app_driver_registry.dart';
import 'package:khy_os_client/core/services/chat_target.dart';

/// The two routing families supported by unified chat.
enum ChatDestinationKind { provider, driver }

/// Immutable routing snapshot for one accepted chat turn.
///
/// A provider destination uses the configured OpenAI-compatible endpoint. A
/// driver destination preserves the existing driver execution path. Amoo is a
/// provider destination even though its native automation driver stays
/// registered for advanced tools.
class ChatDestination {
  final ChatDestinationKind kind;
  final String targetId;
  final String providerId;
  final String baseUrl;
  final String model;
  final bool runtimeCredential;

  const ChatDestination({
    required this.kind,
    required this.targetId,
    required this.providerId,
    required this.baseUrl,
    required this.model,
    required this.runtimeCredential,
  });

  bool get isAmoo => providerId == 'amoo';

  String get displayLabel {
    if (isAmoo) return 'Amoo · $model';
    if (kind == ChatDestinationKind.driver) {
      return AppDriverRegistry.shortName(targetId);
    }
    if (model.isEmpty) return providerId;
    return '$model/$providerId';
  }
}

/// A routing validation failure that must be shown before creating messages.
class ChatDestinationException implements Exception {
  final String message;

  const ChatDestinationException(this.message);

  @override
  String toString() => message;
}

/// Resolves the selected chat target without silently changing providers.
class ChatDestinationResolver {
  static ChatDestination resolve(AppConfigData config, String targetId) {
    if (targetId != ActiveDriverNotifier.kAssistantDriverId) {
      return ChatDestination(
        kind: ChatDestinationKind.driver,
        targetId: targetId,
        providerId: 'custom',
        baseUrl: '',
        model: '',
        runtimeCredential: false,
      );
    }

    if (config.isAmooLocalProvider) {
      if (config.isDriverDisabled('amoo')) {
        throw const ChatDestinationException('Amoo 已停用，请选择其他提供商');
      }
      if (config.baseUrl != BuiltInKeys.amooBaseUrl) {
        throw const ChatDestinationException('Amoo 本机地址无效，请重新选择 Amoo 模型');
      }
      if (!BuiltInKeys.amooModels.contains(config.model)) {
        throw ChatDestinationException(
          'Amoo 模型无效：${config.model}，请重新选择 Amoo 模型',
        );
      }
      return ChatDestination(
        kind: ChatDestinationKind.provider,
        targetId: ActiveDriverNotifier.kAssistantDriverId,
        providerId: 'amoo',
        baseUrl: BuiltInKeys.amooBaseUrl,
        model: config.model,
        runtimeCredential: true,
      );
    }

    return ChatDestination(
      kind: ChatDestinationKind.provider,
      targetId: ActiveDriverNotifier.kAssistantDriverId,
      providerId: config.providerIdentity,
      baseUrl: config.baseUrl,
      model: config.model,
      runtimeCredential: false,
    );
  }
}
