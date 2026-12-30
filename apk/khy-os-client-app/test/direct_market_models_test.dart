import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/gateway/market_catalog.dart';
import 'package:khy_os_client/core/market/direct_market_models.dart';

void main() {
  test('custom skill entry requires package hash and size', () {
    final entry = parseCustomMarketEntry(<String, dynamic>{
      'id': 'com.example.skill',
      'name': 'Example Skill',
      'kind': 'skill',
      'description': 'test',
      'packageUrl': 'https://example.com/skill.zip',
      'sha256': 'a' * 64,
      'size': 123,
    }, sourceId: 'custom-one');
    expect(entry.kind, DirectMarketEntryKind.skill);
    expect(entry.supported, true);
    expect(entry.toMarketEntry()['direct'], true);
    expect(marketInstallMode(entry.toMarketEntry()), 'skill');
  });

  test('custom plugin entry is installable only in direct mode', () {
    final entry = parseCustomMarketEntry(<String, dynamic>{
      'id': 'com.example.plugin',
      'name': 'Example Plugin',
      'kind': 'plugin',
      'packageUrl': 'https://example.com/plugin.zip',
      'sha256': 'b' * 64,
      'size': 456,
      'capabilities': ['log', 'ui.toast'],
    }, sourceId: 'custom-one');
    final json = entry.toMarketEntry();
    expect(marketInstallMode(json), 'plugin');
    expect(json['capabilities'], ['log', 'ui.toast']);
    expect(marketInstallMode(<String, dynamic>{...json, 'direct': false}), isNull);
  });

  test('mcp entry stores remote config without a package', () {
    final entry = parseCustomMarketEntry(<String, dynamic>{
      'id': 'remote-mcp',
      'name': 'Remote MCP',
      'kind': 'mcp',
      'config': <String, dynamic>{'type': 'http', 'url': 'https://example.com/mcp'},
    }, sourceId: 'custom-one');
    expect(entry.supported, true);
    expect(entry.packageUrl, isEmpty);
    expect(entry.config['url'], 'https://example.com/mcp');
  });

  test('invalid hash and unknown kind fail closed', () {
    expect(
      () => parseCustomMarketEntry(<String, dynamic>{
        'id': 'x',
        'name': 'x',
        'kind': 'skill',
        'packageUrl': 'https://example.com/x.zip',
        'sha256': 'bad',
        'size': 1,
      }, sourceId: 'custom'),
      throwsFormatException,
    );
    expect(
      () => parseCustomMarketEntry(<String, dynamic>{
        'id': 'x',
        'name': 'x',
        'kind': 'binary',
      }, sourceId: 'custom'),
      throwsFormatException,
    );
  });
}
