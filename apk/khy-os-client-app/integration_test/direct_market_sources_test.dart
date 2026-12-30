import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/market/direct_market_client.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('built-in plugin sources load without a PC connection', (tester) async {
    final client = DirectMarketClient();
    try {
      final payload = await client.load().timeout(const Duration(seconds: 120));
      expect(payload.ecosystems, isNotEmpty);
      expect(payload.sources.any((source) => source.status == 'ok'), true);
    } finally {
      client.close();
    }
  });
}
