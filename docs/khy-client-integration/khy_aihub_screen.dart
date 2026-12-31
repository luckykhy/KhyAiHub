// Unified KhyAiHub home screen for the Khy-OS Flutter client.
// Drop into apk/khy-os-client-app/lib/ui/screens/khy_aihub_screen.dart.
// Requires flutter_inappwebview in pubspec.yaml and assets/khyaihub/ copied from `npm run build:embed`.
import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_inappwebview/flutter_inappwebview.dart';

class KhyAiHubScreen extends StatefulWidget {
  const KhyAiHubScreen({
    super.key,
    this.hostBaseUrl,
    this.hostApiKey,
    this.deviceId,
    this.onOpenNativeScreen,
    this.assetFile = 'assets/khyaihub/index.html',
  });

  /// Reads the Khy-OS gateway base URL from the client connection (e.g. _api.connection?.apiBaseUrl).
  final String? Function()? hostBaseUrl;
  final String? Function()? hostApiKey;
  final String? Function()? deviceId;
  final Future<bool> Function(String screen, Map<String, dynamic>? payload)? onOpenNativeScreen;
  final String assetFile;

  @override
  State<KhyAiHubScreen> createState() => _KhyAiHubScreenState();
}

class _KhyAiHubScreenState extends State<KhyAiHubScreen> {
  static const _channel = MethodChannel('khy/trust_ring');
  bool _loading = true;

  Future<dynamic> _handleBridge(List<dynamic> args) async {
    final method = args.isNotEmpty ? args[0]?.toString() ?? '' : '';
    final params = args.length > 1 && args[1] is Map
        ? Map<String, dynamic>.from(args[1] as Map)
        : <String, dynamic>{};
    switch (method) {
      case 'getInstalledApps':
        try {
          final list = await _channel.invokeListMethod<dynamic>('listApps') ?? const [];
          final apps = <Map<String, String>>[];
          for (final item in list) {
            final map = item is Map ? Map<String, dynamic>.from(item) : <String, dynamic>{};
            final name = (map['name'] ?? '').toString().trim();
            final packageName = (map['packageName'] ?? '').toString().trim();
            if (name.isEmpty || packageName.isEmpty) continue;
            apps.add({'name': name, 'packageName': packageName});
          }
          return apps;
        } catch (_) {
          return <Map<String, String>>[];
        }
      case 'launchApp':
        try {
          final packageName = (params['packageName'] ?? '').toString().trim();
          if (packageName.isEmpty) return false;
          final ok = await _channel.invokeMethod<bool>('launchApp', {'packageName': packageName});
          return ok == true;
        } catch (_) {
          return false;
        }
      case 'getDeviceInfo':
        try {
          final info = await _channel.invokeMapMethod<String, dynamic>('deviceInfo') ?? <String, dynamic>{};
          return {
            'name': (info['name'] ?? 'Android 手机').toString(),
            'model': (info['model'] ?? '').toString(),
            'manufacturer': (info['manufacturer'] ?? '').toString(),
            'os': (info['os'] ?? 'android').toString(),
            'osVersion': (info['osVersion'] ?? '').toString(),
            'deviceId': widget.deviceId?.call() ?? '',
          };
        } catch (_) {
          return {'name': 'Android 手机', 'os': 'android'};
        }
      case 'getHostConfig':
        final baseUrl = (widget.hostBaseUrl?.call() ?? '').trim();
        if (baseUrl.isEmpty) return null;
        final apiKey = (widget.hostApiKey?.call() ?? '').trim();
        return {
          'baseUrl': baseUrl,
          'name': 'Khy-OS 主机',
          if (apiKey.isNotEmpty) 'apiKey': apiKey,
        };
      case 'openExternalUrl':
        try {
          final url = (params['url'] ?? '').toString().trim();
          if (!url.startsWith('http://') && !url.startsWith('https://')) return false;
          final ok = await _channel.invokeMethod<bool>('openExternalUrl', {'url': url});
          return ok == true;
        } catch (_) {
          return false;
        }
      case 'httpRequest':
        return _proxyHttp(params);
      case 'openNativeScreen':
        final screen = (params['screen'] ?? '').toString();
        final payload = params['payload'] is Map
            ? Map<String, dynamic>.from(params['payload'] as Map)
            : null;
        final handler = widget.onOpenNativeScreen;
        if (handler == null) return false;
        return await handler(screen, payload);
      default:
        throw PlatformException(code: 'unsupported', message: 'unsupported bridge method: $method');
    }
  }

  Future<Map<String, dynamic>> _proxyHttp(Map<String, dynamic> params) async {
    final url = (params['url'] ?? '').toString();
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      return {'statusCode': 0, 'body': ''};
    }
    final method = (params['method'] ?? 'GET').toString().toUpperCase();
    final headers = params['headers'] is Map
        ? Map<String, dynamic>.from(params['headers'] as Map)
        : <String, dynamic>{};
    final timeout = params['timeoutMs'] is num ? (params['timeoutMs'] as num).toInt() : 6000;
    try {
      final dio = Dio(BaseOptions(
        connectTimeout: Duration(milliseconds: timeout),
        receiveTimeout: Duration(milliseconds: timeout),
        sendTimeout: Duration(milliseconds: timeout),
        validateStatus: (_) => true,
      ));
      final response = await dio.request<dynamic>(
        url,
        data: params['body'],
        options: Options(method: method, headers: headers, responseType: ResponseType.plain),
      );
      return {
        'statusCode': response.statusCode ?? 0,
        'body': response.data == null ? '' : response.data.toString(),
      };
    } catch (_) {
      return {'statusCode': 0, 'body': ''};
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: const Color(0xFF050810),
      body: SafeArea(
        child: Stack(
          children: [
            InAppWebView(
              initialFile: widget.assetFile,
              initialSettings: InAppWebViewSettings(
                javaScriptEnabled: true,
                domStorageEnabled: true,
                databaseEnabled: true,
                allowFileAccess: true,
                allowFileAccessFromFileURLs: true,
                allowUniversalAccessFromFileURLs: true,
                mediaPlaybackRequiresUserGesture: false,
                supportZoom: false,
                transparentBackground: true,
                mixedContentMode: MixedContentMode.MIXED_CONTENT_ALWAYS_ALLOW,
              ),
              onWebViewCreated: (controller) {
                controller.addJavaScriptHandler(
                  handlerName: 'KhyClientBridge',
                  callback: _handleBridge,
                );
              },
              onLoadStart: (controller, url) {
                if (mounted) setState(() => _loading = true);
              },
              onLoadStop: (controller, url) {
                if (mounted) setState(() => _loading = false);
              },
            ),
            if (_loading)
              const Center(
                child: CircularProgressIndicator(color: Color(0xFF38BDF8)),
              ),
          ],
        ),
      ),
    );
  }
}
