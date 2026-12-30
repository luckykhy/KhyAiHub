import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:khy_os_client/core/market/direct_market_models.dart';
import 'package:khy_os_client/core/market/market_http.dart';
import 'package:khy_os_client/core/market/market_source_adapters.dart';

void main() {
  MarketSourceDefinition source({
    required String id,
    required String adapter,
    required String url,
    String rawBaseUrl = '',
  }) =>
      MarketSourceDefinition(
        id: id,
        title: id,
        adapter: adapter,
        baseUrls: <String>[url],
        builtin: true,
        trusted: true,
        rawBaseUrl: rawBaseUrl,
      );

  test('custom source adapter parses versioned manifest', () async {
    final client = MarketHttpClient(
      checkDns: false,
      client: MockClient((request) async => http.Response(jsonEncode(<String, dynamic>{
        'schema': 'khy-market-source/v1',
        'entries': <Map<String, dynamic>>[
          <String, dynamic>{
            'id': 'com.example.skill',
            'name': 'Skill',
            'kind': 'skill',
            'packageUrl': 'https://example.com/skill.zip',
            'sha256': 'c' * 64,
            'size': 10,
          },
        ],
      }), 200)),
    );
    final entries = await CustomSourceAdapter(client).fetch(source(
      id: 'custom',
      adapter: 'custom',
      url: 'https://example.com/source.json',
    ));
    expect(entries, hasLength(1));
    expect(entries.single.kind, DirectMarketEntryKind.skill);
  });

  test('MCP registry keeps remote HTTP and marks stdio unsupported', () async {
    final client = MarketHttpClient(
      checkDns: false,
      client: MockClient((request) async => http.Response(jsonEncode(<String, dynamic>{
        'servers': <Map<String, dynamic>>[
          <String, dynamic>{
            'server': <String, dynamic>{
              'name': 'io.example/remote',
              'title': 'Remote',
              'remotes': <Map<String, dynamic>>[
                <String, dynamic>{'type': 'streamable-http', 'url': 'https://example.com/mcp'},
              ],
            },
          },
          <String, dynamic>{
            'server': <String, dynamic>{
              'name': 'io.example/stdio',
              'packages': <Map<String, dynamic>>[
                <String, dynamic>{'registryType': 'npm', 'identifier': 'example-mcp'},
              ],
            },
          },
        ],
      }), 200)),
    );
    final entries = await McpRegistryAdapter(client).fetch(source(
      id: 'mcp-registry',
      adapter: 'mcp-registry',
      url: 'https://registry.example.com',
    ));
    expect(entries.singleWhere((entry) => entry.id.endsWith('remote')).supported, true);
    expect(entries.singleWhere((entry) => entry.id.endsWith('stdio')).supported, false);
  });

  test('Open VSX entries are browse-only on phone', () async {
    final client = MarketHttpClient(
      checkDns: false,
      client: MockClient((request) async => http.Response(jsonEncode(<String, dynamic>{
        'extensions': <Map<String, dynamic>>[
          <String, dynamic>{'namespace': 'example', 'name': 'tools', 'displayName': 'Tools'},
        ],
      }), 200)),
    );
    final entries = await OpenVsxAdapter(client).fetch(source(
      id: 'open-vsx',
      adapter: 'open-vsx',
      url: 'https://open-vsx.example.com',
    ));
    expect(entries.single.supported, false);
    expect(entries.single.unsupportedReason, contains('VS Code'));
  });
}
