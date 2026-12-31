import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show rootBundle;
import 'package:webview_flutter/webview_flutter.dart';

/// Trust Ring screen: hosts the bundled trust-ring PWA.
///
/// The PWA is a Vite ES-module build; Android WebView blocks module scripts
/// loaded from `file:///android_asset` (origin `null`), which rendered a black
/// page. We instead serve the embedded assets over a loopback HTTP server so
/// module scripts and fetches resolve with a normal http origin.
class TrustRingScreen extends StatefulWidget {
  const TrustRingScreen({super.key, this.url});

  /// Remote URL of the trust-ring PWA (optional). Falls back to bundled assets.
  final String? url;

  @override
  State<TrustRingScreen> createState() => _TrustRingScreenState();
}

class _TrustRingScreenState extends State<TrustRingScreen> {
  late final WebViewController _controller;
  HttpServer? _server;
  bool _loading = true;

  static const String _assetRoot = 'assets/trust_ring';

  @override
  void initState() {
    super.initState();
    _controller = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setBackgroundColor(const Color(0xFF050810))
      ..setNavigationDelegate(NavigationDelegate(
        onPageStarted: (_) {
          if (mounted) setState(() => _loading = true);
        },
        onPageFinished: (_) {
          if (mounted) setState(() => _loading = false);
        },
        onWebResourceError: (error) {
          debugPrint('[trust_ring] web resource error: ${error.errorCode} ${error.description} ${error.url}');
        },
      ))
      ..addJavaScriptChannel('KhyClientBridge', onMessageReceived: _onBridgeMessage);
    _boot();
  }

  Future<void> _boot() async {
    if (widget.url != null && widget.url!.trim().isNotEmpty) {
      await _controller.loadRequest(Uri.parse(widget.url!.trim()));
      return;
    }
    try {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      _server = server;
      server.listen(_serveAsset);
      await _controller.loadRequest(Uri.parse('http://127.0.0.1:${server.port}/index.html'));
    } catch (e) {
      debugPrint('[trust_ring] local server failed: $e');
      await _controller.loadFlutterAsset('$_assetRoot/index.html');
    }
  }

  Future<void> _serveAsset(HttpRequest request) async {
    var path = request.uri.path;
    if (path == '/' || path.isEmpty) path = '/index.html';
    final key = '$_assetRoot$path';
    try {
      final data = await rootBundle.load(key);
      request.response.headers.contentType = _contentType(path);
      request.response.add(data.buffer.asUint8List(data.offsetInBytes, data.lengthInBytes));
    } catch (_) {
      request.response.statusCode = HttpStatus.notFound;
    }
    await request.response.close();
  }

  ContentType _contentType(String path) {
    final lower = path.toLowerCase();
    if (lower.endsWith('.html')) return ContentType('text', 'html', charset: 'utf-8');
    if (lower.endsWith('.js') || lower.endsWith('.mjs')) {
      return ContentType('application', 'javascript', charset: 'utf-8');
    }
    if (lower.endsWith('.css')) return ContentType('text', 'css', charset: 'utf-8');
    if (lower.endsWith('.json')) return ContentType('application', 'json', charset: 'utf-8');
    if (lower.endsWith('.svg')) return ContentType('image', 'svg+xml');
    if (lower.endsWith('.png')) return ContentType('image', 'png');
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return ContentType('image', 'jpeg');
    if (lower.endsWith('.webp')) return ContentType('image', 'webp');
    if (lower.endsWith('.woff2')) return ContentType('font', 'woff2');
    return ContentType.binary;
  }

  Future<void> _onBridgeMessage(JavaScriptMessage message) async {
    String id = '';
    String method = '';
    try {
      final decoded = jsonDecode(message.message);
      if (decoded is Map) {
        id = decoded['id']?.toString() ?? '';
        method = decoded['method']?.toString() ?? '';
      }
    } catch (_) {
      return;
    }
    Object? result;
    try {
      result = await _handleBridge(method);
    } catch (e) {
      await _resolveBridge(id, false, e.toString());
      return;
    }
    await _resolveBridge(id, true, result);
  }

  Future<Object?> _handleBridge(String method) async {
    switch (method) {
      case 'getDeviceInfo':
        return {
          'name': Platform.localHostname,
          'os': Platform.operatingSystem,
          'osVersion': Platform.operatingSystemVersion,
          'model': Platform.localHostname,
        };
      case 'getInstalledApps':
        return <Map<String, String>>[];
      case 'getHostConfig':
        return null;
      case 'launchApp':
      case 'openNativeScreen':
        return false;
      default:
        return null;
    }
  }

  Future<void> _resolveBridge(String id, bool ok, Object? payload) async {
    if (id.isEmpty) return;
    final payloadJson = jsonEncode(payload);
    final okLiteral = ok ? 'true' : 'false';
    try {
      await _controller.runJavaScript(
        'window.__khyBridgeResolve && window.__khyBridgeResolve(${jsonEncode(id)}, $okLiteral, $payloadJson);',
      );
    } catch (_) {}
  }

  @override
  void dispose() {
    _server?.close(force: true);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('信任环')),
      body: Stack(
        children: [
          WebViewWidget(controller: _controller),
          if (_loading) const Center(child: CircularProgressIndicator()),
        ],
      ),
    );
  }
}
