// khy-canary: Khy-20261113-006-P4REG
import 'package:khy_os_client/core/config/app_config.dart';
import 'package:khy_os_client/core/drivers/amoo_driver.dart';
import 'package:khy_os_client/core/drivers/driver.dart';
import 'package:khy_os_client/core/drivers/driver_registry.dart';
import 'package:khy_os_client/core/drivers/local_driver.dart';
import 'package:khy_os_client/core/drivers/pc_bridge_driver.dart';
import 'package:khy_os_client/core/drivers/script_driver.dart';
import 'package:khy_os_client/core/gateway/khyos_api.dart';
import 'package:khy_os_client/core/toolhost/tool_host_client.dart';

/// 执行器的 driver 装配单例。
///
/// 为什么需要它：driver 清单的权威在注册表，UI（模型选择器的 driver 组、
/// 目标切换）必须读同一份——把 amoo 写进 UI 的 drivers 列表，就等于每加
/// 一个 driver 都要改渲染层，那正是 T2 要禁的事。
///
/// 禁用位每次构造时从 [AppConfigData] 读：用户在设置里拨开关后，下一次
/// 装配（重启/切 tab）即生效——不在运行中热改，避免「拨了没生效」与
/// 「拨了立即断掉正在进行的会话」两种抱怨二选一。
class AppDriverRegistry {
  AppDriverRegistry._();

  static final AppDriverRegistry instance = AppDriverRegistry._();

  DriverRegistry? _cached;
  List<String>? _cachedDisabled;
  KhyOsApi? _cachedApi;

  /// 当前生效的注册表。disabled 或宿主连接实例变化才重建，否则返回缓存。
  DriverRegistry registryFor(
    AppConfigData config,
    ToolHostClient host, {
    KhyOsApi? api,
  }) {
    final disabled = List<String>.of(config.disabledDrivers)..sort();
    final same =
        _cachedDisabled != null &&
        _cachedDisabled!.length == disabled.length &&
        _cachedDisabled!.every(disabled.contains) &&
        identical(_cachedApi, api);
    if (_cached != null && same) return _cached!;

    final reg = DriverRegistry(disabledIds: config.disabledDrivers);
    // 全部注册（含被禁用的）：禁用 = 不出场，不是不在册——从册上删掉的话，
    // 重新启用要等下一次装配，而用户刚拨的开关看起来就像没生效。
    // 出场过滤由 DriverRegistry.enabledDrivers 自己做（disabled + enabled）。
    for (final d in _allDrivers(config, api)) {
      reg.register(d);
    }
    _cached = reg;
    _cachedDisabled = disabled;
    _cachedApi = api;
    return reg;
  }

  /// 全部 driver 实现（含被禁用的——在册才能重新启用）。
  List<Driver> _allDrivers(AppConfigData config, KhyOsApi? api) => [
    AmooDriver(config: config),
    LocalDriver(config: config),
    PcBridgeDriver(config: config, api: api),
    ScriptDriver(config: config),
  ];

  /// driver 的展示名。UI 只读这一张表，不自己拼名字。
  static String displayName(String driverId) => switch (driverId) {
    'amoo' => 'Amoo · 本机助手',
    'local' => '本机模型',
    'pc-bridge' => '电脑桥',
    'script' => '本地脚本',
    _ => driverId,
  };

  /// chip 与顶栏副标题用的短名。picker 可以写 [displayName] 那么长，
  /// chip 只有几十 dp，塞进去只会被截断成两截谁也认不出的字。
  static String shortName(String driverId) => switch (driverId) {
    'amoo' => 'Amoo',
    'local' => '本机模型',
    'pc-bridge' => '电脑桥',
    'script' => '本地脚本',
    _ => displayName(driverId),
  };

  /// Unified chat has no separate Amoo status card; Amoo is represented by its
  /// provider destination in the model picker.
  static bool hasStatusCard(String driverId) => false;
}
