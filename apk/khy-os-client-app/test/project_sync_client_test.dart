import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/projects/project_sync_client.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('com.khyos.khy_os_client/link_bg');
  final calls = <MethodCall>[];

  setUp(() {
    calls.clear();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
      calls.add(call);
      if (call.method == 'projectSync') {
        return <String, dynamic>{
          'ok': true,
          'status': 'synced',
          'message': '已同步：没有文件变化',
        };
      }
      if (call.method == 'projectSessionLease') {
        return <String, dynamic>{'ok': true, 'holder': 'phone', 'leaseId': 'l1'};
      }
      if (call.method == 'projectSessionHandoff') {
        return <String, dynamic>{'ok': true, 'holder': 'pc', 'handedOff': true};
      }
      if (call.method == 'projectBuild') {
        return <String, dynamic>{
          'ok': true,
          'artifactPath': '/sdcard/khy-os/downloads/app.apk',
          'sha256': 'abc',
        };
      }
      return null;
    });
  });

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  test('sync/lease/handoff/build pass exact method and arguments', () async {
    final client = ProjectSyncClient(channel: channel);
    final sync = await client.sync('p1');
    expect(sync['status'], 'synced');
    expect((calls.last.arguments as Map)['projectId'], 'p1');

    final lease = await client.leaseSession(sessionId: 'project:p1', projectId: 'p1');
    expect(lease['holder'], 'phone');
    expect(calls.last.method, 'projectSessionLease');
    final leaseArgs = (calls.last.arguments as Map).cast<String, Object?>();
    expect(leaseArgs['sessionId'], 'project:p1');

    final handoff = await client.handoffSession(sessionId: 'project:p1', to: 'pc');
    expect(handoff['handedOff'], true);
    final handoffArgs = (calls.last.arguments as Map).cast<String, Object?>();
    expect(handoffArgs['to'], 'pc');
    expect(handoffArgs['from'], 'phone');

    final build = await client.build('p1', release: true);
    expect(build['ok'], true);
    final buildArgs = (calls.last.arguments as Map).cast<String, Object?>();
    expect(buildArgs['projectId'], 'p1');
    expect(buildArgs['release'], true);
  });

  test('channel errors become explicit failures', () async {
    final client = ProjectSyncClient(channel: channel);
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
      throw PlatformException(code: 'bridge_error', message: '后台未就绪');
    });
    final result = await client.sync('p1');
    expect(result['ok'], false);
    expect(result['message'], contains('后台未就绪'));
  });
}
