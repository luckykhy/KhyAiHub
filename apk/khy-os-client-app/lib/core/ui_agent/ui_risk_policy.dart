import 'dart:convert';

import 'package:flutter/services.dart';

/// Shared with the Android bridge through assets/ui_risk_policy.json.
class UiRiskPolicy {
  final int version;
  final List<String> hardStopKeywords;
  final List<String> hardStopPackages;
  final List<String> approvalKeywords;
  final List<String> approvalTools;

  const UiRiskPolicy({
    required this.version,
    required this.hardStopKeywords,
    required this.hardStopPackages,
    required this.approvalKeywords,
    required this.approvalTools,
  });

  static UiRiskPolicy current = const UiRiskPolicy(
    version: 1,
    hardStopKeywords: [
      'password', 'otp', 'verification code', 'biometric', 'keyguard',
      '密码', '验证码', '校验码', '生物识别', '锁屏',
    ],
    hardStopPackages: ['android', 'com.android.systemui'],
    approvalKeywords: [
      'payment', 'transfer', 'send', 'submit', 'delete', 'remove',
      'install', 'uninstall', 'share', 'publish', 'order', 'purchase',
      'buy', 'subscribe', 'login', 'log in', 'sign in',
      'grant permission', 'permission grant',
      '支付', '付款', '转账', '打款', '充值', '提现', '发送', '提交',
      '删除', '安装', '卸载', '分享', '发布', '下单', '订单', '购买',
      '订阅', '登录', '登陆', '授予权限', '权限授予',
    ],
    approvalTools: ['wechat_send'],
  );

  factory UiRiskPolicy.fromJson(Map<String, dynamic> json) {
    List<String> strings(String key) =>
        (json[key] as List<dynamic>? ?? const <dynamic>[])
            .map((value) => value.toString())
            .toList(growable: false);
    return UiRiskPolicy(
      version: (json['version'] as num?)?.toInt() ?? 1,
      hardStopKeywords: strings('hardStopKeywords'),
      hardStopPackages: strings('hardStopPackages'),
      approvalKeywords: strings('approvalKeywords'),
      approvalTools: strings('approvalTools'),
    );
  }

  static Future<UiRiskPolicy> loadFromAssets() async {
    final raw = await rootBundle.loadString('assets/ui_risk_policy.json');
    return UiRiskPolicy.fromJson(jsonDecode(raw) as Map<String, dynamic>);
  }

  bool containsApprovalKeyword(String value) {
    final lower = value.toLowerCase();
    return approvalKeywords.any(lower.contains);
  }

  bool containsHardStopKeyword(String value) {
    final lower = value.toLowerCase();
    return hardStopKeywords.any(lower.contains);
  }
}
