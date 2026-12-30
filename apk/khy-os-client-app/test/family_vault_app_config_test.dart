import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/config/app_config.dart';

void main() {
  test('activeProfileId is device-local config and survives copy/effective', () {
    const original = AppConfigData(baseUrl: '', apiKey: '', model: '', activeProfileId: 'profile-a');
    expect(original.toJson()['activeProfileId'], 'profile-a');
    expect(AppConfigData.fromJson(original.toJson()).activeProfileId, 'profile-a');
    expect(original.copyWith(model: 'other').activeProfileId, 'profile-a');
    expect(original.effective.activeProfileId, 'profile-a');
  });

  test('legacy config without activeProfileId remains compatible', () {
    final legacy = AppConfigData.fromJson({'baseUrl': '', 'apiKey': '', 'model': ''});
    expect(legacy.activeProfileId, '');
  });
}
