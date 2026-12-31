// khy-canary: Khy-20261101-110-C54CY3NF
import 'dart:async';

import 'package:flutter/material.dart';

import '../../core/gateway/khyos_api.dart';
import '../../core/gateway/pairing.dart';
import '../../core/services/bridge_link_tls.dart';
import '../../core/services/device_control.dart';
import '../../core/services/device_link_protocol.dart';
import '../../core/services/lan_discovery.dart';
import '../../core/services/pc_remote_policy.dart';
import '../widgets/khy_brand_mark.dart';
import 'pc_remote_screen.dart';
import 'qr_scan_screen.dart';

class ConnectionScreen extends StatefulWidget {
  final KhyOsApi api;
  final VoidCallback onConnected;

  /// Overridable for tests; defaults to the process-wide service.
  final LanDiscoveryService? discovery;

  /// Open the scanner immediately when this screen is pushed (settings quick
  /// entry); default false keeps the old manual-scan flow.
  final bool autoStartScan;

  /// Settings quick-pairing entry only needs the outbound device link target
  /// (wss + ticket + cert pin); skip the backend HTTP verifyAndSave step so
  /// pairing does not fail just because the desktop HTTP backend is absent.
  final bool pairingLinkOnly;

  const ConnectionScreen({
    super.key,
    required this.api,
    required this.onConnected,
    this.discovery,
    this.autoStartScan = false,
    this.pairingLinkOnly = false,
  });

  /// Ensure the host API has a saved node before enabling the PC bridge.
  ///
  /// The model picker can offer 「电脑桥」 before the user has ever paired. In
  /// that case this opens the existing pairing screen with the same [KhyOsApi]
  /// instance used by chat, so a successful pairing is immediately usable by
  /// the driver instead of leaving a dead destination selected.
  static Future<bool> ensureConnected(
    BuildContext context,
    KhyOsApi api,
  ) async {
    final saved = await api.loadConnection();
    if (saved?.isConnected == true &&
        await api.probeEndpoint(saved!.apiBaseUrl)) {
      return true;
    }
    if (!context.mounted) return false;
    final connected = await Navigator.of(context).push<bool>(
      MaterialPageRoute<bool>(
        builder: (_) => ConnectionScreen(
          api: api,
          onConnected: () {
            if (context.mounted) Navigator.of(context).pop(true);
          },
        ),
      ),
    );
    return connected == true;
  }

  @override
  State<ConnectionScreen> createState() => _ConnectionScreenState();
}

class _ConnectionScreenState extends State<ConnectionScreen> {
  final _addressController = TextEditingController();
  final _pairingController = TextEditingController();
  late final LanDiscoveryService _discovery =
      widget.discovery ?? LanDiscoveryService.instance;
  bool _isConnecting = false;
  bool _discoveryRunning = false;
  String? _discoveryStatus;
  String? _pendingTarget;
  String? _error;

  /// 连接进度的可读描述：动作 + 目标 + 进度（RUNTIME-002）。
  String? _progress;

  /// 中性提示（例如「已把桌面远控链接交给浏览器」），不是失败。
  String? _notice;

  @override
  void initState() {
    super.initState();
    _restoreLastAddress();
    _discovery.addListener(_onDiscoveryChanged);
    unawaited(_startDiscovery());
    if (widget.autoStartScan) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) unawaited(_scanQr());
      });
    }
  }

  @override
  void dispose() {
    _discovery.removeListener(_onDiscoveryChanged);
    unawaited(_discovery.stop());
    _addressController.dispose();
    _pairingController.dispose();
    super.dispose();
  }

  void _onDiscoveryChanged() {
    if (mounted) setState(() {});
  }

  /// 开屏即监听局域网 UDP 8794 广播（动作+目标+进度）。
  Future<void> _startDiscovery() async {
    if (mounted) {
      setState(() {
        _discoveryStatus =
            '正在扫描局域网电脑（UDP ${DeviceLinkLimits.discoveryPort}，'
            '每 ${DeviceLinkLimits.discoveryIntervalMs ~/ 1000}s 广播一次，'
            '${(DeviceLinkLimits.discoveryTtlMs / 1000).ceil()}s 无广播自动移除）…';
      });
    }
    final ok = await _discovery.start();
    if (!mounted) return;
    setState(() {
      _discoveryRunning = ok;
      if (!ok) {
        _discoveryStatus =
            '局域网发现未启动：原生监听不可用或 UDP ${DeviceLinkLimits.discoveryPort} 端口绑定失败。'
            '可改用扫码或手动地址连接；确认手机与电脑在同一 Wi-Fi 后重试。';
      } else if (_discovery.devices.isEmpty) {
        _discoveryStatus =
            '正在等待局域网电脑广播（UDP ${DeviceLinkLimits.discoveryPort}）：'
            '电脑需已启动设备链路，且与手机在同一 Wi-Fi…';
      } else {
        _discoveryStatus = null;
      }
    });
  }

  /// 点击发现结果：先核对指纹 == App 内置 pin，再只保存 wss 目标并进入
  /// 「待登记」确认态。发现广播不含票据，登记必须再扫一次二维码。
  Future<void> _selectDiscovered(DiscoveredPc pc) async {
    final decision = DiscoveryTargetSelection.select(pc);
    if (!decision.ok) {
      setState(() {
        _error = decision.message;
        _notice = null;
      });
      return;
    }
    final ok = await DeviceControl.bridgeLinkSetTarget(
      endpoint: decision.endpoint,
      ticket: '',
      certFingerprint: decision.certFingerprint,
      source: decision.source,
    );
    if (!mounted) return;
    setState(() {
      if (ok) {
        _error = null;
        _notice = decision.message;
        _pendingTarget = decision.endpoint;
      } else {
        _error =
            '保存出向链路目标失败：原生侧未响应或地址未被接受（${decision.endpoint}）。'
            '请更新 App 后重试，或改用扫码配对。';
        _notice = null;
        _pendingTarget = null;
      }
    });
  }

  /// 装好即连：把记住的地址依次快探一遍，连上哪个算哪个。
  ///
  /// 记住的是**一串**而不是一个：PC 的局域网 IP 会变（换网段就换），只记一个
  /// 地址意味着 IP 一变就必然失败、用户得手输——那正是这一步要消灭的动作。
  /// 先快探（每个地址几秒），探中了再走正式校验；探中的那个填回输入框，
  /// 失败时地址保留在框里，重试按钮立即可用。
  Future<void> _restoreLastAddress() async {
    List<String> candidates;
    try {
      candidates = await widget.api.loadRememberedEndpoints();
    } catch (_) {
      candidates = const [];
    }
    if (candidates.isEmpty) {
      // 老的单地址存档（升级前写的）也算一个候选。
      try {
        final saved = await widget.api.loadConnection();
        final legacy = (saved?.apiBaseUrl ?? '').trim();
        if (legacy.isNotEmpty) candidates = [legacy];
      } catch (_) {
        return;
      }
    }
    if (!mounted || candidates.isEmpty) return;

    for (final address in candidates) {
      if (!mounted) return;
      setState(() {
        _isConnecting = true;
        _error = null;
        _progress =
            '连接 $address（试第 ${candidates.indexOf(address) + 1}/${candidates.length} 个记住的地址）…';
      });
      if (await widget.api.probeEndpoint(address)) {
        if (!mounted) return;
        _addressController.text = address;
        await _autoConnect(address);
        return;
      }
    }
    if (!mounted) return;
    setState(() {
      _isConnecting = false;
      _progress = null;
      _error =
          '记住的 ${candidates.length} 个地址都没连上（${candidates.join('、')}）。'
          '请确认手机与电脑在同一局域网；也可以点「Connect」重试，或改用配对码。';
    });
  }

  /// 有界自动重连：最多 3 次，间隔递增。任何异常都如实落到 _error，
  /// 不把「试过了」显示成「连上了」。
  Future<void> _autoConnect(String address) async {
    const maxAttempts = 3;
    for (var attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (!mounted) return;
      setState(() {
        _isConnecting = true;
        _error = null;
        _progress = '连接 $address（第 $attempt/$maxAttempts 次）…';
      });
      try {
        final existing = await widget.api.loadConnection();
        await widget.api.verifyAndSave(
          address,
          deviceId: existing?.apiBaseUrl == address ? existing?.deviceId : null,
        );
        if (!mounted) return;
        setState(() => _progress = null);
        widget.onConnected();
        return;
      } catch (e) {
        if (attempt >= maxAttempts) {
          if (mounted) {
            setState(() {
              _error =
                  '连接 $address 失败（已试 $maxAttempts 次）：$e\n'
                  '手机与电脑需在同一局域网；可点「Connect」重试，或改用配对码。';
              _progress = null;
            });
          }
          break;
        }
        await Future<void>.delayed(Duration(seconds: attempt * 2));
      }
    }
    if (mounted && _progress != null) {
      setState(() => _progress = null);
    }
    if (mounted) setState(() => _isConnecting = false);
  }

  /// 配对内容里的出向链路字段（wss 目标 / 登记票据 / 证书指纹）交给原生目标
  /// 存储，后台 BridgeLink 下一轮读取配置时据此先 enroll 再 auth。
  ///
  /// Returns false when the payload's fingerprint/ticket/endpoint was rejected;
  /// the caller must not continue as if pairing succeeded.
  Future<bool> _applyPairingLink(
    PairingPayload pairing, {
    String source = 'qr',
  }) async {
    if (!pairing.hasDeviceLink &&
        !pairing.hasEnrollTicket &&
        !pairing.hasRelay) {
      return true;
    }
    final endpoint = pairing.deviceLinkUrl ?? '';
    if (endpoint.isEmpty && !pairing.hasRelay) {
      if (mounted) {
        setState(() {
          _notice = null;
          _error =
              '配对内容含登记票据但缺少出向链路地址（wss://…）：已跳过链路登记。'
              '请重新执行 `khy mobile app` 生成二维码，或改用局域网发现后扫码登记。';
        });
      }
      return false;
    }
    final fp = pairing.certFingerprint;
    if (fp != null && fp.isNotEmpty && !pinMatchesFingerprint(fp)) {
      if (mounted) {
        setState(() {
          _notice = null;
          _error =
              '已拒绝出向链路目标：配对内容里的证书指纹与 App 内置 pin 不一致'
              '（收到 ${fp.length > 12 ? '${fp.substring(0, 8)}…${fp.substring(fp.length - 4)}' : fp}）。'
              '请核对两端证书后重新生成配对二维码，或改用局域网发现核对指纹。';
        });
      }
      return false;
    }
    final relayFp = pairing.relayCertFingerprint;
    if (relayFp != null &&
        relayFp.isNotEmpty &&
        !pinMatchesFingerprint(relayFp)) {
      if (mounted) {
        setState(() {
          _notice = null;
          _error =
              '已拒绝 Relay 回退：配对内容里的中转证书指纹与 App 内置 pin 不一致。'
              '请核对中转证书后重新生成配对二维码。';
        });
      }
      return false;
    }
    final ticket = pairing.enrollTicket ?? '';
    if (ticket.isNotEmpty && !DeviceLinkProtocol.isValidEnrollTicket(ticket)) {
      if (mounted) {
        setState(() {
          _notice = null;
          _error =
              '已拒绝出向链路目标：配对票据格式无效（需要 32-64 位十六进制或 URL 安全字符，'
              '收到 ${ticket.length} 位）。请重新执行 `khy mobile app` 生成二维码后扫描。';
        });
      }
      return false;
    }
    final ok = await DeviceControl.bridgeLinkSetTarget(
      endpoint: endpoint,
      ticket: ticket,
      certFingerprint: fp,
      source: source,
      relayUrl: pairing.relayUrl,
      relayRoom: pairing.relayRoom,
      relayPeerDeviceId: pairing.relayPeerDeviceId,
      relayCertFingerprint: relayFp,
      relayConfigured: true,
    );
    if (!mounted) return ok;
    final sourceLabel = switch (source) {
      'discovery' => '局域网发现',
      'manual' => '手动输入',
      'legacy' => '旧目标文件',
      _ => '扫码配对',
    };
    final targetLabel = endpoint.isNotEmpty
        ? endpoint
        : 'Relay ${pairing.relayUrl}（房间 ${pairing.relayRoom}）';
    final relaySuffix = pairing.hasRelay ? '；直连不可达时自动回退 Relay' : '';
    setState(
      () => _notice = ok
          ? '出向链路目标已保存 $targetLabel（来源：$sourceLabel；${ticket.isNotEmpty ? '待登记：后台链路连上后先 enroll 再 auth' : '无待登记票据，直接 auth'}）$relaySuffix'
          : '出向链路目标保存失败：原生侧未响应或地址被拒（只接受 wss:// / ws://），请更新 App 或核对二维码后重试',
    );
    return ok;
  }

  /// 桌面端远控链接现在在 App 内原生打开（F-03）：先按私网 /r 策略校验，
  /// 不合格就说明原因并停在配对页，不再把链接丢给系统浏览器。
  Future<void> _openRemoteControl(PairingRemoteControlException e) async {
    final PcRemoteTarget target;
    try {
      target = PcRemotePolicy.parse(e.remoteControlUrl);
    } on PcRemotePolicyException catch (err) {
      if (!mounted) return;
      setState(() {
        _error = err.message;
        _notice = null;
      });
      return;
    }
    if (!mounted) return;
    setState(() {
      _error = null;
      _notice = '正在 App 内打开电脑端远控页面（${target.origin}/r）…';
    });
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(builder: (_) => PcRemoteScreen(url: target.url)),
    );
  }

  Future<void> _saveApiConnection(PairingPayload pairing) async {
    await widget.api.verifyAndSave(
      pairing.apiBaseUrl,
      deviceId: pairing.deviceId,
    );
    final token = pairing.token;
    if (token == null || token.isEmpty) return;
    final saved = await widget.api.loadConnection();
    if (saved != null) {
      await widget.api.saveConnection(saved.copyWith(accessToken: token));
    }
  }

  Future<void> _connect() async {
    final raw = _addressController.text.trim();
    if (raw.isEmpty) return;

    // 手填地址与配对码走同一个解析器：否则同一个链接在两条入口上
    // 一条给出「这是远控链接」、另一条默默发请求然后 404。
    final PairingPayload parsed;
    try {
      parsed = PairingPayloadParser.parse(raw);
    } on PairingRemoteControlException catch (e) {
      await _openRemoteControl(e);
      return;
    } on PairingParseException catch (e) {
      setState(() {
        _error = e.message;
        _notice = null;
      });
      return;
    }
    final address = parsed.apiBaseUrl;

    setState(() {
      _isConnecting = true;
      _error = null;
      _notice = null;
      _progress = '连接 $address…';
    });

    try {
      final linkOk = await _applyPairingLink(parsed, source: 'manual');
      if (!linkOk) {
        if (mounted) {
          setState(() {
            _isConnecting = false;
            _progress = null;
          });
        }
        return;
      }
      final hasLinkTarget =
          parsed.hasDeviceLink || parsed.hasEnrollTicket || parsed.hasRelay;
      if (hasLinkTarget) {
        if (mounted) {
          setState(() {
            _isConnecting = false;
            _progress = null;
            _error = null;
            _notice =
                '电脑端配对信息已保存：后台链路将连接 '
                '${parsed.deviceLinkUrl ?? parsed.relayUrl ?? '电脑端'} 并完成设备登记';
          });
          widget.onConnected();
        }
        return;
      }
      await _saveApiConnection(parsed);
      if (mounted) {
        setState(() => _progress = null);
        widget.onConnected();
      }
    } catch (e) {
      if (mounted) setState(() => _error = e.toString());
    } finally {
      if (mounted) {
        setState(() {
          _isConnecting = false;
          _progress = null;
        });
      }
    }
  }

  Future<void> _usePairing() async {
    final payload = _pairingController.text.trim();
    if (payload.isEmpty) return;

    setState(() {
      _isConnecting = true;
      _error = null;
      _notice = null;
    });

    try {
      // Payload is `{"apiBaseUrl": "..."}` from `khy mobile app`, not a query
      // string — see PairingPayloadParser for the full contract.
      final pairing = PairingPayloadParser.parse(payload);
      final linkOk = await _applyPairingLink(pairing, source: 'qr');
      if (!linkOk) {
        if (mounted) {
          setState(() {
            _isConnecting = false;
            _progress = null;
          });
        }
        return;
      }
      final hasLinkTarget =
          pairing.hasDeviceLink || pairing.hasEnrollTicket || pairing.hasRelay;
      if (hasLinkTarget) {
        if (mounted) {
          setState(() {
            _isConnecting = false;
            _progress = null;
            _error = null;
            _notice =
                '电脑端配对信息已保存：后台链路将连接 '
                '${pairing.deviceLinkUrl ?? pairing.relayUrl ?? '电脑端'} 并完成设备登记';
          });
          widget.onConnected();
        }
        return;
      }
      await _saveApiConnection(pairing);
      if (mounted) {
        widget.onConnected();
      }
    } on PairingRemoteControlException catch (e) {
      // 桌面端面板的二维码指向 /r 远控页：App 内原生打开（F-03）。
      await _openRemoteControl(e);
    } on PairingParseException catch (e) {
      if (mounted) setState(() => _error = e.message);
    } catch (e) {
      if (mounted) setState(() => _error = e.toString());
    } finally {
      if (mounted) setState(() => _isConnecting = false);
    }
  }

  Future<void> _scanQr() async {
    final result = await Navigator.of(context).push<String>(
      MaterialPageRoute(
        builder: (_) => const QrScanScreen(announceScanPage: true),
      ),
    );
    if (!mounted || result == null || result.trim().isEmpty) return;
    _pairingController.text = result;
    setState(() {
      _error = null;
      _notice = null;
    });
    // Scan → save target / enroll trigger in one step; pasting into the
    // field and pressing「Use Pairing Code」remains the fallback.
    await _usePairing();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final cs = theme.colorScheme;

    return Scaffold(
      backgroundColor: cs.surface,
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(24),
            child: Column(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                // 品牌块：墨黑底 + 琥珀主标（与 Web / 桌面端 / TUI 同一枚主标）。
                const KhyBrandTile(size: 80, radius: 20, markScale: 0.66),
                const SizedBox(height: 24),
                Text(
                  'khy-os',
                  style: theme.textTheme.headlineMedium?.copyWith(
                    fontWeight: FontWeight.bold,
                  ),
                ),
                const SizedBox(height: 8),
                Text(
                  'Connect to your khy-os node',
                  style: theme.textTheme.bodyLarge?.copyWith(
                    color: cs.onSurfaceVariant,
                  ),
                ),
                const SizedBox(height: 24),
                _buildDiscoverySection(theme, cs),
                const SizedBox(height: 24),
                _buildSection(
                  title: 'Pairing Code',
                  icon: Icons.qr_code_scanner,
                  child: Column(
                    children: [
                      TextField(
                        controller: _pairingController,
                        maxLines: 3,
                        decoration: const InputDecoration(
                          hintText: 'Paste pairing content or scan QR code',
                          border: OutlineInputBorder(),
                        ),
                      ),
                      const SizedBox(height: 12),
                      Row(
                        children: [
                          Expanded(
                            child: OutlinedButton.icon(
                              onPressed: _isConnecting ? null : _scanQr,
                              icon: const Icon(Icons.qr_code_scanner),
                              label: const Text('Scan QR'),
                            ),
                          ),
                          const SizedBox(width: 12),
                          Expanded(
                            child: FilledButton(
                              onPressed: _isConnecting ? null : _usePairing,
                              child: _isConnecting
                                  ? const SizedBox(
                                      width: 20,
                                      height: 20,
                                      child: CircularProgressIndicator(
                                        strokeWidth: 2,
                                      ),
                                    )
                                  : const Text('Use Pairing Code'),
                            ),
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 24),
                _buildSection(
                  title: 'Manual Connection',
                  icon: Icons.dns_outlined,
                  child: Column(
                    children: [
                      TextField(
                        controller: _addressController,
                        decoration: const InputDecoration(
                          hintText: 'https://your-khy-node.example',
                          border: OutlineInputBorder(),
                          prefixIcon: Icon(Icons.link),
                        ),
                      ),
                      const SizedBox(height: 12),
                      SizedBox(
                        width: double.infinity,
                        child: FilledButton(
                          onPressed: _isConnecting ? null : _connect,
                          child: const Text('Check and Connect'),
                        ),
                      ),
                    ],
                  ),
                ),
                if (_progress != null) ...[
                  const SizedBox(height: 16),
                  Row(
                    mainAxisAlignment: MainAxisAlignment.center,
                    children: [
                      const SizedBox(
                        width: 14,
                        height: 14,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      ),
                      const SizedBox(width: 8),
                      Flexible(
                        child: Text(
                          _progress!,
                          style: theme.textTheme.bodySmall?.copyWith(
                            color: cs.onSurfaceVariant,
                          ),
                        ),
                      ),
                    ],
                  ),
                ],
                if (_notice != null) ...[
                  const SizedBox(height: 16),
                  Container(
                    key: const Key('connection-notice'),
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      color: cs.secondaryContainer,
                      borderRadius: BorderRadius.circular(12),
                    ),
                    child: Row(
                      children: [
                        Icon(
                          Icons.info_outline,
                          color: cs.onSecondaryContainer,
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            _notice!,
                            style: TextStyle(color: cs.onSecondaryContainer),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
                if (_error != null) ...[
                  const SizedBox(height: 16),
                  Container(
                    key: const Key('connection-error'),
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      color: cs.errorContainer,
                      borderRadius: BorderRadius.circular(12),
                    ),
                    child: Row(
                      children: [
                        Icon(Icons.error_outline, color: cs.error),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            _error!,
                            style: TextStyle(color: cs.onErrorContainer),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildDiscoverySection(ThemeData theme, ColorScheme cs) {
    final devices = _discovery.devices;
    final ttlSec = (DeviceLinkLimits.discoveryTtlMs / 1000).ceil();
    return _buildSection(
      title: '局域网发现（同一 Wi-Fi）',
      icon: Icons.wifi_find,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              if (_discoveryRunning && devices.isEmpty) ...[
                const SizedBox(
                  width: 14,
                  height: 14,
                  child: CircularProgressIndicator(strokeWidth: 2),
                ),
                const SizedBox(width: 8),
              ],
              Expanded(
                child: Text(
                  _discoveryStatus ??
                      '已发现 ${devices.length} 台电脑（UDP ${DeviceLinkLimits.discoveryPort}，'
                          '${ttlSec}s 无广播自动消失）：点一台保存出向链路目标，再扫码一次完成登记。',
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: cs.onSurfaceVariant,
                  ),
                ),
              ),
            ],
          ),
          if (devices.isNotEmpty) ...[
            const SizedBox(height: 8),
            for (final pc in devices)
              Material(
                color: Colors.transparent,
                child: ListTile(
                  key: Key('discovered-${pc.key}'),
                  contentPadding: EdgeInsets.zero,
                  leading: Icon(Icons.computer_outlined, color: cs.primary),
                  title: Text(
                    pc.displayName,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  subtitle: Text(
                    '${pc.host} · ${pc.endpoint}\n证书指纹与 App pin 一致；点「选择」仅保存目标，登记需扫描配对二维码票据',
                    maxLines: 3,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: cs.onSurfaceVariant,
                    ),
                  ),
                  trailing: OutlinedButton(
                    key: Key('discovered-select-${pc.key}'),
                    onPressed: _isConnecting
                        ? null
                        : () => _selectDiscovered(pc),
                    child: const Text('选择'),
                  ),
                  onTap: _isConnecting ? null : () => _selectDiscovered(pc),
                ),
              ),
          ],
          if (_pendingTarget != null) ...[
            const SizedBox(height: 8),
            Container(
              key: const Key('discovery-pending-confirm'),
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: cs.tertiaryContainer,
                borderRadius: BorderRadius.circular(12),
              ),
              child: Row(
                children: [
                  Icon(
                    Icons.verified_user_outlined,
                    size: 18,
                    color: cs.onTertiaryContainer,
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      '待登记目标：$_pendingTarget。请扫描电脑上 `khy mobile app` 的配对二维码一次完成一次性登记'
                      '（发现广播不含票据）。',
                      style: TextStyle(color: cs.onTertiaryContainer),
                    ),
                  ),
                ],
              ),
            ),
          ],
          if (!_discoveryRunning) ...[
            const SizedBox(height: 8),
            Align(
              alignment: Alignment.centerLeft,
              child: TextButton(
                key: const Key('discovery-retry'),
                onPressed: _isConnecting ? null : _startDiscovery,
                child: const Text('重新扫描局域网'),
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildSection({
    required String title,
    required IconData icon,
    required Widget child,
  }) {
    final theme = Theme.of(context);
    final cs = theme.colorScheme;

    return Container(
      padding: const EdgeInsets.all(20),
      decoration: BoxDecoration(
        color: cs.surfaceContainerHighest.withValues(alpha: 0.3),
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: cs.outlineVariant.withValues(alpha: 0.3)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(icon, size: 20, color: cs.primary),
              const SizedBox(width: 8),
              Text(
                title,
                style: theme.textTheme.titleSmall?.copyWith(
                  fontWeight: FontWeight.w600,
                ),
              ),
            ],
          ),
          const SizedBox(height: 16),
          child,
        ],
      ),
    );
  }
}
