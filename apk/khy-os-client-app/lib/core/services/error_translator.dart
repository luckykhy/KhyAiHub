/// 错误自动翻译：英文技术错误 → 中文人话。
///
/// 为什么需要：模型返回的错误常是英文技术串（IOException: adb_agentbus_unavailable、
/// Connection refused、TimeoutException…），用户看不懂。翻译层做成纯叶子——
/// 不依赖 Flutter，可单测。匹配不到的原文透传（不猜、不丢信息）。
library;

/// 把一条技术错误翻译成中文。没有匹配规则就原样返回——宁可显示原文
/// 也不显示一个猜的翻译。
String translateError(String raw) {
  if (raw.isEmpty) return raw;
  final lower = raw.toLowerCase();

  // ── 网络与连接 ──
  if (lower.contains('adb_agentbus_unavailable') ||
      lower.contains('adb_not_paired') ||
      lower.contains('agentbus_unavailable')) {
    return 'ADB 代理总线不可用：手机未与电脑配对 adb 授权。请在设置页「权限中心」重新配对，或在聊天页头部切换到云端模型。';
  }
  if (lower.contains('connection refused') || lower.contains('econnrefused')) {
    return '连接被拒绝：目标服务未运行或端口错误。检查服务地址与端口后重试。';
  }
  if (lower.contains('connection timeout') ||
      lower.contains('connect timed out') ||
      lower.contains('timeoutexception') ||
      lower.contains('socket timeout')) {
    return '连接超时：服务未在时限内响应。检查网络后重试，或切换到更快的模型通道。';
  }
  if (lower.contains('name or service not known') ||
      lower.contains('unknown host') ||
      lower.contains('nodename nor servname')) {
    return '域名无法解析：检查端点 URL 拼写与网络连接。';
  }
  if (lower.contains('ssl') || lower.contains('tls') || lower.contains('certificate')) {
    return 'TLS/SSL 证书错误：端点证书不受信任或已过期。检查端点是否为合法 HTTPS。';
  }
  if (lower.contains('network is unreachable') || lower.contains('no route to host')) {
    return '网络不可达：检查手机网络连接（Wi-Fi/移动数据）后重试。';
  }
  if (lower.contains('http 401') || lower.contains('unauthorized') ||
      lower.contains('authentication failed') || lower.contains('api key invalid') ||
      lower.contains('invalid api key') || lower.contains('401')) {
    return '认证失败 (401)：API Key 无效或已过期。请在设置页「API 配置」更新密钥。';
  }
  if (lower.contains('http 403') || lower.contains('forbidden') || lower.contains('403')) {
    return '权限不足 (403)：无权访问该模型或通道。请检查订阅或更换密钥。';
  }
  if (lower.contains('http 404') || lower.contains('not found') || lower.contains('404')) {
    return '模型或端点不存在 (404)：请用 /model 查看可用模型，或检查端点 URL。';
  }
  if (lower.contains('http 429') || lower.contains('rate limit') ||
      lower.contains('too many requests') || lower.contains('quota exceeded') ||
      lower.contains('rate_limit')) {
    return '限流 (429)：请求过多或额度已用完。稍后重试，或运行 khy gateway config 切换通道。';
  }
  if (lower.contains('http 5') || lower.contains('internal server error') ||
      lower.contains('bad gateway') || lower.contains('service unavailable')) {
    return '上游服务异常：模型服务暂不可用，请稍后重试。';
  }
  if (lower.contains('context length') || lower.contains('context too long') ||
      lower.contains('maximum context') || lower.contains('token limit')) {
    return '上下文超限：对话过长，请运行 /compact 压缩或新建会话。';
  }

  // ── IO 与文件 ──
  if (lower.contains('file not found') || lower.contains('no such file') ||
      lower.contains('nosuchfile') || lower.contains('path not found')) {
    return '文件不存在：检查路径拼写后重试。';
  }
  if (lower.contains('permission denied') || lower.contains('eacces') ||
      lower.contains('epermission')) {
    return '权限不足：系统拒绝访问该资源。请检查文件权限或授予相关权限。';
  }
  if (lower.contains('is a directory') || lower.contains('eisdir')) {
    return '路径是目录而非文件：请确认目标路径是文件。';
  }
  if (lower.contains('out of memory') || lower.contains('oom') ||
      lower.contains('allocation failed')) {
    return '内存不足：请关闭其他应用后重试。';
  }

  // ── 工具与执行 ──
  if (lower.contains('tool not found') || lower.contains('tool_not_found')) {
    return '工具不存在：模型尝试调用未注册的工具，请重试或检查工具配置。';
  }
  if (lower.contains('command not found') || lower.contains('not found in path')) {
    return '命令未找到：系统未安装该命令或不在 PATH 中。';
  }
  if (lower.contains('user denied') || lower.contains('用户拒绝')) {
    return '用户拒绝了该操作。';
  }
  if (lower.contains('permission denied') || lower.contains('eacces')) {
    return '权限被拒绝：用户未授权该操作。';
  }

  // ── 默认透传 ──
  return raw;
}
