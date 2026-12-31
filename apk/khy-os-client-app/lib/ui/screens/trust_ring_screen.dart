import 'package:flutter/material.dart';
import 'package:webview_flutter/webview_flutter.dart';

/// Trust Ring screen: loads the trust-ring PWA (full functionality) in a WebView.
/// PWA source lives in trust-ring-pwa/; `npm run build:embed` -> dist/khy-embed/
/// which is copied to assets/trust_ring/.
class TrustRingScreen extends StatefulWidget {
  const TrustRingScreen({super.key, this.url});

  /// Remote URL of the trust-ring PWA (optional). Falls back to bundled asset.
  final String? url;

  @override
  State<TrustRingScreen> createState() => _TrustRingScreenState();
}

class _TrustRingScreenState extends State<TrustRingScreen> {
  late final WebViewController _controller;
  bool _loading = true;

  @override
  void initState() {
    super.initState();
    _controller = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setNavigationDelegate(NavigationDelegate(
        onPageStarted: (_) => setState(() => _loading = true),
        onPageFinished: (_) => setState(() => _loading = false),
      ));
    if (widget.url != null && widget.url!.isNotEmpty) {
      _controller.loadRequest(Uri.parse(widget.url!));
    } else {
      _controller.loadFlutterAsset('assets/trust_ring/index.html');
    }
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
