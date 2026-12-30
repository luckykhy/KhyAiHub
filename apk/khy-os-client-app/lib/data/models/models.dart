// khy-canary: Khy-20261101-104-RDZMHK4E
import 'package:collection/collection.dart';

/// AI 消息角色
enum MessageRole {
  user,
  assistant,
  system,
  tool;

  String get value => name;

  static MessageRole fromString(String value) {
    return MessageRole.values.firstWhereOrNull((e) => e.name == value) ??
        MessageRole.user;
  }
}

/// 聊天消息
class ChatMessage {
  final String id;
  final String conversationId;
  final MessageRole role;
  final String content;

  /// 思维链正文（reasoning / chain-of-thought）。null 或空 = 上游没给思维链，
  /// 界面就不渲染思维链块。
  ///
  /// 刻意是独立字段而不是拼进 [content]：混进正文的思维链会被当回答渲染出来，
  /// 还会随对话历史上传给下一轮请求，等于把"怎么想的"固化成"说过什么"。
  /// 两条内容在协议里本来就是两个键（content / reasoning_content），拆开只是
  /// 照原样保留。
  final String? reasoning;
  final List<MessageAttachment>? attachments;
  final List<ToolCall>? toolCalls;
  final List<MessageAttachment>? artifacts;
  final TokenUsage? usage;
  final DateTime timestamp;

  /// 这一条是谁答的——**driver id**。null / 'model' = 用户配置的模型；
  /// 'amoo' / 'local' / 'pc-bridge' / 'script' = 对应的 driver。
  ///
  /// 为什么值得单开一个字段而不是复用 role：任何 driver 的回复都是
  /// assistant 角色，但它在界面上的来源标注、等待时长、以及「可能被 driver
  /// 杀进程打断」的语义都和模型回复不同。没有这个字段，用户看到一段来路
  /// 不明的文字，没法判断该找谁——换模型？还是去开哪个 driver？
  ///
  /// 可空且默认 null 是为了不破坏历史记录：老会话的 JSON 里没有这个键，
  /// fromJson 读到 null 就走模型那条老路，一行数据迁移都不用做。
  final String? source;

  const ChatMessage({
    required this.id,
    required this.conversationId,
    required this.role,
    required this.content,
    this.reasoning,
    this.attachments,
    this.toolCalls,
    this.artifacts,
    this.usage,
    required this.timestamp,
    this.source,
  });

  /// 是否来自指定 driver（而不是用户配置的模型）。
  ///
  /// 从 `fromAmoo` 改成带参数的版本：渲染层不该认识任何一个具体 driver
  /// 的名字——徽章画什么由 [source] 决定，加第四个 driver 时这里一行不改。
  bool fromDriver(String driverId) => source == driverId;

  /// 有 driver 来源标注（非默认模型来路）。
  bool get hasDriverSource =>
      source != null && source!.isNotEmpty && source != 'model';

  Map<String, dynamic> toJson() => {
    'id': id,
    'conversationId': conversationId,
    'role': role.value,
    'content': content,
    'reasoning': reasoning,
    'attachments': attachments?.map((e) => e.toJson()).toList(),
    'toolCalls': toolCalls?.map((e) => e.toJson()).toList(),
    'artifacts': artifacts?.map((e) => e.toJson()).toList(),
    'usage': usage?.toJson(),
    'timestamp': timestamp.toIso8601String(),
    'source': source,
  };

  factory ChatMessage.fromJson(Map<String, dynamic> json) => ChatMessage(
    id: json['id'] as String,
    conversationId: json['conversationId'] as String,
    role: MessageRole.fromString(json['role'] as String),
    content: json['content'] as String,
    // 这一个字段用类型检查而不是硬转，与同文件其余字段不一致是故意的：
    // 它是后加的，读到的 JSON 可能来自更早的版本、也可能被手改坏，而
    // `as String?` 遇到 int 会抛——异常会一路打到界面上。缺键 → null，
    // 与"从来没有思维链"是同一件事，老消息行为一字不变。
    reasoning: json['reasoning'] is String ? json['reasoning'] as String : null,
    attachments: (json['attachments'] as List?)
        ?.map((e) => MessageAttachment.fromJson(e as Map<String, dynamic>))
        .toList(),
    toolCalls: (json['toolCalls'] as List?)
        ?.map((e) => ToolCall.fromJson(e as Map<String, dynamic>))
        .toList(),
    artifacts: (json['artifacts'] as List?)
        ?.map((e) => MessageAttachment.fromJson(e as Map<String, dynamic>))
        .toList(),
    usage: json['usage'] != null
        ? TokenUsage.fromJson(json['usage'] as Map<String, dynamic>)
        : null,
    timestamp: DateTime.parse(json['timestamp'] as String),
    // 同 reasoning：后加字段，用类型检查兜住手改坏的 JSON。
    source: json['source'] is String ? json['source'] as String : null,
  );

  ChatMessage copyWith({
    String? id,
    String? conversationId,
    MessageRole? role,
    String? content,
    String? reasoning,
    List<MessageAttachment>? attachments,
    List<ToolCall>? toolCalls,
    List<MessageAttachment>? artifacts,
    TokenUsage? usage,
    DateTime? timestamp,
    String? source,
  }) {
    return ChatMessage(
      id: id ?? this.id,
      conversationId: conversationId ?? this.conversationId,
      role: role ?? this.role,
      content: content ?? this.content,
      reasoning: reasoning ?? this.reasoning,
      attachments: attachments ?? this.attachments,
      toolCalls: toolCalls ?? this.toolCalls,
      artifacts: artifacts ?? this.artifacts,
      usage: usage ?? this.usage,
      timestamp: timestamp ?? this.timestamp,
      source: source ?? this.source,
    );
  }

  /// 图片附件；没有（字段本身可空）时是空列表。
  ///
  /// 发送链（`provider_adapter` 的多模态 content block）与消息行缩略图共用这
  /// 一个定义。两边各写一个 where 条件，就会出现「图上送了、行里不显示」或
  /// 反过来——而这种分叉没有任何症状，只是用户以为自己发出去的图模型没看到。
  ///
  /// 只收 [AttachmentType.image]：视频抽帧要原生工（Android 无 ffmpeg），
  /// 音频/文件当前也没有多模态通道，混进来只会造出发过去也没人读的块。
  List<MessageAttachment> get imageAttachments =>
      attachments?.where((a) => a.type == AttachmentType.image).toList() ??
      const [];
}

/// 消息附件
class MessageAttachment {
  final String id;
  final AttachmentType type;
  final String path;
  final String? mimeType;
  final int? size;
  final String? name;
  final int? itemCount;
  final int? width;
  final int? height;
  final String? sha256;
  final String? sourceTool;
  final String? origin;
  final String? createdAt;
  final bool? verified;

  const MessageAttachment({
    required this.id,
    required this.type,
    required this.path,
    this.mimeType,
    this.size,
    this.name,
    this.itemCount,
    this.width,
    this.height,
    this.sha256,
    this.sourceTool,
    this.origin,
    this.createdAt,
    this.verified,
  });

  String get fileName {
    if (name != null && name!.isNotEmpty) return name!;
    return path.split(RegExp(r'[\\/]')).last;
  }

  String get extension {
    final dot = fileName.lastIndexOf('.');
    return dot > 0 ? fileName.substring(dot + 1).toLowerCase() : '';
  }

  String get formatLabel {
    if (type != AttachmentType.file) return type.label;
    return extension.isEmpty ? '文件' : extension.toUpperCase();
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'type': type.value,
      'path': path,
      'mimeType': mimeType,
      'size': size,
      'name': name,
      'itemCount': itemCount,
      'width': width,
      'height': height,
      'sha256': sha256,
      'sourceTool': sourceTool,
      'origin': origin,
      'createdAt': createdAt,
      'verified': verified,
    };
  }

  factory MessageAttachment.fromJson(Map<String, dynamic> json) =>
      MessageAttachment(
        id: json['id'] as String,
        type: AttachmentType.fromString(json['type'] as String),
        path: json['path'] as String,
        mimeType: json['mimeType'] as String?,
        size: json['size'] is num ? (json['size'] as num).toInt() : null,
        name: json['name'] as String?,
        itemCount: json['itemCount'] is num
            ? (json['itemCount'] as num).toInt()
            : null,
        width: json['width'] is num ? (json['width'] as num).toInt() : null,
        height: json['height'] is num ? (json['height'] as num).toInt() : null,
        sha256: json['sha256'] is String ? json['sha256'] as String : null,
        sourceTool: json['sourceTool'] is String
            ? json['sourceTool'] as String
            : null,
        origin: json['origin'] is String ? json['origin'] as String : null,
        createdAt: json['createdAt'] is String
            ? json['createdAt'] as String
            : null,
        verified: json['verified'] is bool ? json['verified'] as bool : null,
      );
}

enum AttachmentType {
  image,
  archive,
  file,
  project,
  audio,
  video;

  String get value => name;

  String get label => switch (this) {
    image => '图片',
    archive => '压缩包',
    file => '文件',
    project => '项目文件夹',
    audio => '音频',
    video => '视频',
  };

  static AttachmentType fromString(String value) {
    for (final type in AttachmentType.values) {
      if (type.name == value) return type;
    }
    return AttachmentType.file;
  }
}

/// 工具调用
class ToolCall {
  final String id;
  final String name;
  final Map<String, dynamic> arguments;

  const ToolCall({
    required this.id,
    required this.name,
    required this.arguments,
  });

  Map<String, dynamic> toJson() => {
    'id': id,
    'name': name,
    'arguments': arguments,
  };

  factory ToolCall.fromJson(Map<String, dynamic> json) => ToolCall(
    id: json['id'] as String,
    name: json['name'] as String,
    arguments: json['arguments'] as Map<String, dynamic>,
  );
}

/// Token 用量
class TokenUsage {
  final int promptTokens;
  final int completionTokens;
  final int totalTokens;

  const TokenUsage({
    required this.promptTokens,
    required this.completionTokens,
    required this.totalTokens,
  });

  Map<String, dynamic> toJson() => {
    'promptTokens': promptTokens,
    'completionTokens': completionTokens,
    'totalTokens': totalTokens,
  };

  factory TokenUsage.fromJson(Map<String, dynamic> json) => TokenUsage(
    promptTokens: json['promptTokens'] as int,
    completionTokens: json['completionTokens'] as int,
    totalTokens: json['totalTokens'] as int,
  );
}

/// 对话
class Conversation {
  final String id;
  final String title;
  final String mode; // chat, agent, independent
  final String? providerId;
  final String? modelId;
  final DateTime createdAt;
  final DateTime updatedAt;
  final Map<String, dynamic>? metadata;

  const Conversation({
    required this.id,
    required this.title,
    this.mode = 'chat',
    this.providerId,
    this.modelId,
    required this.createdAt,
    required this.updatedAt,
    this.metadata,
  });

  Map<String, dynamic> toJson() => {
    'id': id,
    'title': title,
    'mode': mode,
    'providerId': providerId,
    'modelId': modelId,
    'createdAt': createdAt.toIso8601String(),
    'updatedAt': updatedAt.toIso8601String(),
    'metadata': metadata,
  };

  factory Conversation.fromJson(Map<String, dynamic> json) => Conversation(
    id: json['id'] as String,
    title: json['title'] as String,
    mode: json['mode'] as String? ?? 'chat',
    providerId: json['providerId'] as String?,
    modelId: json['modelId'] as String?,
    createdAt: DateTime.parse(json['createdAt'] as String),
    updatedAt: DateTime.parse(json['updatedAt'] as String),
    metadata: json['metadata'] as Map<String, dynamic>?,
  );
}

/// Provider 配置
class ProviderConfig {
  final String id;
  final String name;
  final String type; // openai, anthropic, deepseek, ollama, custom
  final String baseUrl;
  final String? apiKeyEncrypted;
  final List<String> models;
  final Map<String, String>? customHeaders;
  final bool enabled;
  final DateTime createdAt;

  const ProviderConfig({
    required this.id,
    required this.name,
    required this.type,
    required this.baseUrl,
    this.apiKeyEncrypted,
    this.models = const [],
    this.customHeaders,
    this.enabled = true,
    required this.createdAt,
  });

  Map<String, dynamic> toJson() => {
    'id': id,
    'name': name,
    'type': type,
    'baseUrl': baseUrl,
    'apiKeyEncrypted': apiKeyEncrypted,
    'models': models,
    'customHeaders': customHeaders,
    'enabled': enabled,
    'createdAt': createdAt.toIso8601String(),
  };

  factory ProviderConfig.fromJson(Map<String, dynamic> json) => ProviderConfig(
    id: json['id'] as String,
    name: json['name'] as String,
    type: json['type'] as String,
    baseUrl: json['baseUrl'] as String,
    apiKeyEncrypted: json['apiKeyEncrypted'] as String?,
    models: (json['models'] as List?)?.cast<String>() ?? [],
    customHeaders: (json['customHeaders'] as Map<String, dynamic>?)
        ?.cast<String, String>(),
    enabled: json['enabled'] as bool? ?? true,
    createdAt: DateTime.parse(json['createdAt'] as String),
  );
}
