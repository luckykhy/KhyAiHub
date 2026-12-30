import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/device_control.dart';
import 'package:khy_os_client/core/ui_agent/ui_app_allowlist.dart';

const AppInfo xiaohongshu = AppInfo(
  label: '小红书',
  packageName: 'com.xingin.xhs',
);
const AppInfo wechat = AppInfo(label: '微信', packageName: 'com.tencent.mm');
const AppInfo settings = AppInfo(
  label: '设置',
  packageName: 'com.android.settings',
);
const AppInfo game = AppInfo(label: '星穹铁道', packageName: 'com.mihoyo.starrail');

void main() {
  UiAppAllowlistResolver resolver(List<AppInfo> apps) => UiAppAllowlistResolver(
    loadInstalledApps: () async => apps,
    selfPackage: 'com.khyos.khy_os_client',
  );

  test('resolves every app named next to a launch cue', () async {
    final allowlist = await resolver(
      const <AppInfo>[xiaohongshu, wechat, settings],
    ).resolve(
      goal: '打开小红书收集信息，然后切到微信发给我',
      currentPackage: 'com.example.launcher',
    );

    expect(allowlist.packages, contains('com.xingin.xhs'));
    expect(allowlist.packages, contains('com.tencent.mm'));
    expect(allowlist.packages, contains('com.example.launcher'));
    expect(allowlist.packages, isNot(contains('com.android.settings')));
    expect(allowlist.summary, contains('小红书'));
  });

  test('does not authorise a label that merely appears in the sentence', () async {
    final allowlist = await resolver(
      const <AppInfo>[settings],
    ).resolve(
      goal: '把字体设置大一点',
      currentPackage: 'com.example.launcher',
    );

    expect(allowlist.packages, <String>['com.example.launcher']);
  });

  test('accepts an explicit package name and the resolved target', () async {
    final allowlist = await resolver(
      const <AppInfo>[game],
    ).resolve(
      goal: '打开 com.mihoyo.starrail 查一下今天的体力',
      currentPackage: 'com.example.launcher',
      appQuery: '星穹铁道',
      targetApp: game,
    );

    expect(allowlist.packages, contains('com.mihoyo.starrail'));
  });

  test('never includes this app or system UI, and caps the scope', () async {
    final apps = <AppInfo>[
      const AppInfo(label: '应用一', packageName: 'com.example.one'),
      const AppInfo(label: '应用二', packageName: 'com.example.two'),
      const AppInfo(label: '应用三', packageName: 'com.example.three'),
      const AppInfo(label: '应用四', packageName: 'com.example.four'),
      const AppInfo(label: 'khy', packageName: 'com.khyos.khy_os_client'),
      const AppInfo(label: '系统界面', packageName: 'com.android.systemui'),
    ];
    final allowlist = await resolver(apps).resolve(
      goal: '打开应用一，再打开应用二，再打开应用三，再打开应用四，最后回到khy',
      currentPackage: 'com.example.launcher',
    );

    expect(allowlist.packages.length, lessThanOrEqualTo(4));
    expect(allowlist.packages, isNot(contains('com.khyos.khy_os_client')));
    expect(allowlist.packages, isNot(contains('com.android.systemui')));
  });

  test('falls back to the current package when nothing resolves', () async {
    final allowlist = await resolver(
      const <AppInfo>[],
    ).resolve(goal: '帮我看看现在', currentPackage: 'com.example.launcher');

    expect(allowlist.packages, <String>['com.example.launcher']);
  });
}
