import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tools/screen_recognition.dart';
import 'package:khy_os_client/core/tools/tool_engine.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('com.khyos.khy_os_client/device');

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  ToolDef tool(String name) =>
      createScreenRecognitionTools().firstWhere((value) => value.name == name);

  Map<String, dynamic> mainInventory() => {
    'focusedDisplayId': 0,
    'displays': [
      {
        'id': 0,
        'name': 'Physical display',
        'isDefault': true,
        'isSecondary': false,
        'width': 1200,
        'height': 2670,
      },
    ],
  };

  test('ui_tree method returns live snapshot and target bounds', () async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          switch (call.method) {
            case 'getDisplayInventory':
              return mainInventory();
            case 'a11ySnapshot':
              return {
                'success': true,
                'displayId': 0,
                'generation': 7,
                'capturedAtMs': 1234,
                'nodes': [
                  {
                    'text': '搜索框',
                    'bounds': {
                      'left': 10,
                      'top': 20,
                      'right': 100,
                      'bottom': 80,
                    },
                  },
                ],
              };
            default:
              return null;
          }
        });

    final result = await tool(
      'screen_recognize',
    ).execute({'method': 'ui_tree', 'target': '搜索框', 'resume_target': false});

    expect(result.success, isTrue);
    expect(result.metadata?['method'], 'ui_tree');
    expect(result.metadata?['found'], isTrue);
    expect(result.metadata?['match']['centerX'], 55);
    expect(result.metadata?['generation'], 7);
    expect(result.metadata?['display']['role'], 'main');
  });

  test('auto target falls back from UI tree to OCR', () async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          switch (call.method) {
            case 'getDisplayInventory':
              return mainInventory();
            case 'a11ySnapshot':
              return {
                'success': true,
                'displayId': 0,
                'nodes': [
                  {
                    'text': '其它内容',
                    'bounds': {'left': 0, 'top': 0, 'right': 10, 'bottom': 10},
                  },
                ],
              };
            case 'a11yOcr':
              // MainActivity normalises ScreenOcr's `ok` into the channel's
              // `success`; everything else is the block payload verbatim.
              return {
                'ok': true,
                'success': true,
                'text': '发送按钮',
                'blocks': [
                  {
                    'text': '发送按钮',
                    'bounds': {'x': 900, 'y': 2400, 'w': 120, 'h': 60},
                    'centerX': 960,
                    'centerY': 2430,
                  },
                ],
                'image_w': 900,
                'image_h': 2003,
                'screen_w': 1200,
                'screen_h': 2670,
              };
            default:
              return null;
          }
        });

    final result = await tool('screen_recognize')
        .execute({'method': 'auto', 'target': '发送按钮', 'resume_target': false});

    expect(result.success, isTrue);
    expect(result.metadata?['method'], 'ocr');
    expect(result.metadata?['methods_tried'], containsAll(['ui_tree', 'ocr']));
    expect(result.metadata?['match']['centerY'], 2430);
    expect(result.metadata?['blocks'], hasLength(1));
    expect(result.metadata?['blocks'][0]['text'], '发送按钮');
    expect(result.metadata?['screen_w'], 1200);
    expect(result.metadata?['screen_h'], 2670);
  });

  test('ocr method returns structured blocks in metadata', () async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          switch (call.method) {
            case 'getDisplayInventory':
              return mainInventory();
            case 'a11yOcr':
              return {
                'success': true,
                'text': '微信 通讯录',
                'blocks': [
                  {
                    'text': '微信',
                    'bounds': {'x': 40, 'y': 120, 'w': 160, 'h': 90},
                    'centerX': 120,
                    'centerY': 165,
                  },
                  {
                    'text': '通讯录',
                    'bounds': {'x': 40, 'y': 240, 'w': 200, 'h': 90},
                    'centerX': 140,
                    'centerY': 285,
                  },
                ],
                'screen_w': 1200,
                'screen_h': 2670,
              };
            default:
              return null;
          }
        });

    final result = await tool(
      'screen_recognize',
    ).execute({'method': 'ocr', 'resume_target': false});

    expect(result.success, isTrue);
    expect(result.metadata?['method'], 'ocr');
    expect(result.metadata?['blocks'], hasLength(2));
    expect(result.metadata?['blocks'][1]['text'], '通讯录');
    expect(result.metadata?['screen_w'], 1200);
  });

  test('resume reports the target only after the foreground confirms it', () async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          switch (call.method) {
            case 'getLastTargetPackage':
              return {'package': 'com.tencent.mm'};
            case 'ensureTargetApp':
              return {'success': true};
            case 'getForegroundPackage':
              return {'package': 'com.tencent.mm'};
            case 'getDisplayInventory':
              return mainInventory();
            case 'a11ySnapshot':
              return {
                'success': true,
                'nodes': [
                  {
                    'text': '微信',
                    'bounds': {'left': 0, 'top': 0, 'right': 10, 'bottom': 10},
                  },
                ],
              };
            default:
              return null;
          }
        });

    final result = await tool(
      'screen_recognize',
    ).execute({'method': 'ui_tree'});

    expect(result.success, isTrue);
    expect(result.metadata?['resumed_package'], 'com.tencent.mm');
    expect(result.metadata?['resume_confirmed'], isTrue);
    expect(result.output, contains('已返回目标应用'));
  });

  test('resume failure is reported instead of claiming the target', () async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          switch (call.method) {
            case 'getLastTargetPackage':
              return {'package': 'com.tencent.mm'};
            case 'ensureTargetApp':
              return {'success': true};
            case 'getForegroundPackage':
              return {'package': 'com.android.launcher3'};
            case 'getDisplayInventory':
              return mainInventory();
            case 'a11ySnapshot':
              return {
                'success': true,
                'nodes': [
                  {
                    'text': '桌面',
                    'bounds': {'left': 0, 'top': 0, 'right': 10, 'bottom': 10},
                  },
                ],
              };
            default:
              return null;
          }
        });

    final result = await tool(
      'screen_recognize',
    ).execute({'method': 'ui_tree'});

    expect(result.success, isTrue);
    expect(result.metadata?.containsKey('resumed_package'), isFalse);
    expect(result.metadata?['resume_confirmed'], isFalse);
    expect(result.metadata?['foreground_package'], 'com.android.launcher3');
    expect(result.output, contains('未能确认返回 com.tencent.mm'));
  });

  test('display selection distinguishes main, secondary and active', () {
    final inventory = {
      'focusedDisplayId': 42,
      'displays': [
        {
          'id': 0,
          'name': 'Physical',
          'isDefault': true,
          'isSecondary': false,
          'width': 1200,
          'height': 2670,
        },
        {
          'id': 42,
          'name': 'Khy secondary',
          'isDefault': false,
          'isSecondary': true,
          'width': 720,
          'height': 1280,
          // Real sidecar lease: the display owner is khy-os itself, the app
          // drawing on it is exposed separately as topPackage.
          'ownerPackage': 'com.khyos.khy_os_client',
          'topPackage': 'com.tencent.mm',
          'leaseActive': true,
        },
      ],
    };

    expect(
      selectRecognitionDisplay(inventory: inventory, request: 'main')?.id,
      0,
    );
    expect(
      selectRecognitionDisplay(inventory: inventory, request: 'secondary')?.id,
      42,
    );
    expect(
      selectRecognitionDisplay(inventory: inventory, request: 'active')?.id,
      42,
    );
    expect(
      selectRecognitionDisplay(
        inventory: inventory,
        request: 'auto',
        targetPackage: 'com.tencent.mm',
      )?.id,
      42,
    );
    expect(
      selectRecognitionDisplay(
        inventory: inventory,
        request: 'auto',
        explicitDisplayId: 0,
      )?.id,
      0,
    );
  });

  test('sidecar-only lease matches the target through packageName', () {
    final inventory = {
      'focusedDisplayId': 0,
      'displays': [
        {
          'id': 0,
          'name': 'Physical',
          'isDefault': true,
          'isSecondary': false,
          'width': 1200,
          'height': 2670,
        },
        {
          // Sidecar-only display: no accessibility windows, so topPackage is
          // absent; the lease carries the drawn app as packageName.
          'id': 77,
          'name': 'Khy secondary display',
          'isDefault': false,
          'isSecondary': true,
          'isPrivateVirtual': true,
          'width': 720,
          'height': 1280,
          'ownerPackage': 'com.khyos.khy_os_client',
          'packageName': 'com.tencent.mm',
          'leaseActive': true,
          'source': 'sidecar',
        },
      ],
    };

    final chosen = selectRecognitionDisplay(
      inventory: inventory,
      request: 'auto',
      targetPackage: 'com.tencent.mm',
    );
    expect(chosen?.id, 77);
    expect(chosen?.activePackage, 'com.tencent.mm');
  });

  test('return_to_target launches the remembered package', () async {
    final calls = <String>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          calls.add(call.method);
          switch (call.method) {
            case 'getLastTargetPackage':
              return {'package': 'com.tencent.mm'};
            case 'returnToTargetApp':
              return {'success': true, 'package': 'com.tencent.mm'};
            case 'getForegroundPackage':
              return {'package': 'com.tencent.mm'};
            default:
              return null;
          }
        });

    final result = await tool('return_to_target').execute({});

    expect(result.success, isTrue);
    expect(
      calls.take(2),
      ['getLastTargetPackage', 'returnToTargetApp'],
    );
    expect(result.output, contains('com.tencent.mm'));
    expect(result.metadata?['resume_confirmed'], isTrue);
  });

  test('return_to_target fails when another app stays in front', () async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          switch (call.method) {
            case 'getLastTargetPackage':
              return {'package': 'com.tencent.mm'};
            case 'returnToTargetApp':
              return {'success': true};
            case 'getForegroundPackage':
              return {'package': 'com.android.launcher3'};
            default:
              return null;
          }
        });

    final result = await tool('return_to_target').execute({});

    expect(result.success, isFalse);
    expect(result.output, contains('当前前台 com.android.launcher3'));
    expect(result.metadata?['resume_confirmed'], isFalse);
  });
}
