import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../core/family_vault/crypto/family_vault_crypto.dart';
import '../../core/family_vault/models/family_vault_models.dart';
import '../../core/family_vault/profile/family_vault_runtime.dart';
import '../../core/family_vault/sync/family_vault_sync_client.dart';
import '../theme/app_colors.dart';
import '../theme/design_tokens.dart';

/// Family Profile / E2EE Vault settings. The screen only receives secret-free
/// status/profile views; key secrets are entered into transient controllers and
/// immediately handed to the runtime for encrypted persistence.
class FamilyVaultScreen extends StatefulWidget {
  final FamilyVaultRuntime? runtime;

  const FamilyVaultScreen({super.key, this.runtime});

  @override
  State<FamilyVaultScreen> createState() => _FamilyVaultScreenState();
}

class _FamilyVaultScreenState extends State<FamilyVaultScreen> {
  late final FamilyVaultRuntime _runtime = widget.runtime ?? FamilyVaultRuntime.instance;
  FamilyVaultStatus _status = const FamilyVaultStatus();
  List<FamilyProfile> _profiles = [];
  List<Map<String, dynamic>> _keys = [];
  FamilyBudgetUsage _usage = const FamilyBudgetUsage();
  bool _loading = true;
  bool _busy = false;
  String? _message;
  bool _messageIsError = false;

  FamilyVaultRuntime get runtime => _runtime;

  @override
  void initState() {
    super.initState();
    _refresh();
  }

  Future<void> _refresh() async {
    try {
      final status = await _runtime.status();
      final profiles = status.locked ? <FamilyProfile>[] : _runtime.listProfiles();
      final keys = status.locked ? <Map<String, dynamic>>[] : _runtime.listKeys();
      var usage = const FamilyBudgetUsage();
      if (!status.locked && status.activeProfileId.isNotEmpty) {
        try {
          usage = await _runtime.todayUsage(status.activeProfileId);
        } catch (_) {
          usage = const FamilyBudgetUsage();
        }
      }
      if (!mounted) return;
      setState(() {
        _status = status;
        _profiles = profiles;
        _keys = keys;
        _usage = usage;
        _loading = false;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _message = '家庭保险库状态读取失败';
        _messageIsError = true;
      });
    }
  }

  void _notify(String text, {bool error = false}) {
    if (!mounted) return;
    setState(() {
      _message = text;
      _messageIsError = error;
    });
  }

  Future<void> _run(Future<void> Function() action, {required String success}) async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      await action();
      await _refresh();
      _notify(success);
    } catch (error) {
      _notify(_safeError(error), error: true);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return Scaffold(
      backgroundColor: palette.pageBg,
      appBar: AppBar(
        title: const Text('家庭保险库'),
        backgroundColor: palette.pageBg,
        foregroundColor: palette.textPrimary,
        elevation: 0,
      ),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(AppSpacing.page),
          children: [
            _statusCard(palette),
            if (_message != null) ...[
              const SizedBox(height: AppSpacing.cardGap),
              _messageBanner(palette),
            ],
            if (_status.configured && _status.locked) ...[
              const SizedBox(height: AppSpacing.cardGap),
              _card(palette, [
                Text('保险库已锁定', style: AppText.cardTitle.copyWith(color: palette.textPrimary)),
                const SizedBox(height: AppSpacing.dense),
                Text('解锁后才会在本机内存中解密 Profile 与 Key；锁定会清零密钥材料。',
                    style: AppText.secondary.copyWith(color: palette.textSecondary)),
                const SizedBox(height: AppSpacing.cardGap),
                Wrap(
                  spacing: AppSpacing.dense,
                  runSpacing: AppSpacing.dense,
                  children: [
                    FilledButton(
                      onPressed: _busy ? null : _unlockDialog,
                      child: const Text('解锁'),
                    ),
                    OutlinedButton(
                      onPressed: _busy ? null : _recoverDialog,
                      child: const Text('使用恢复码'),
                    ),
                  ],
                ),
              ]),
            ],
            if (!_status.configured) ...[
              const SizedBox(height: AppSpacing.cardGap),
              _card(palette, [
                Text('创建家庭保险库', style: AppText.cardTitle.copyWith(color: palette.textPrimary)),
                const SizedBox(height: AppSpacing.dense),
                Text('口令与恢复码只用于本机解锁。服务端只保存密文 envelope。',
                    style: AppText.secondary.copyWith(color: palette.textSecondary)),
                const SizedBox(height: AppSpacing.cardGap),
                FilledButton(
                  onPressed: _busy ? null : _createDialog,
                  child: const Text('创建'),
                ),
              ]),
            ],
            if (!_status.locked) ...[
              const SizedBox(height: AppSpacing.section),
              _sectionTitle('家庭成员 Profile', palette),
              const SizedBox(height: AppSpacing.dense),
              _card(palette, [
                if (_profiles.isEmpty)
                  Text('还没有 Profile。创建后可将家庭成员与各自 Key 绑定。',
                      style: AppText.secondary.copyWith(color: palette.textSecondary))
                else
                  for (var i = 0; i < _profiles.length; i++) ...[
                    if (i > 0) const Divider(height: 1),
                    _profileTile(_profiles[i], palette),
                  ],
                const SizedBox(height: AppSpacing.cardGap),
                Wrap(
                  spacing: AppSpacing.dense,
                  runSpacing: AppSpacing.dense,
                  children: [
                    OutlinedButton.icon(
                      onPressed: _busy ? null : () => _profileDialog(),
                      icon: const Icon(Icons.person_add_alt_1_outlined, size: 18),
                      label: const Text('新增 Profile'),
                    ),
                    OutlinedButton.icon(
                      onPressed: _busy ? null : _addKeyDialog,
                      icon: const Icon(Icons.key_outlined, size: 18),
                      label: const Text('添加 Key'),
                    ),
                  ],
                ),
              ]),
              const SizedBox(height: AppSpacing.section),
              _sectionTitle('Key 绑定', palette),
              const SizedBox(height: AppSpacing.dense),
              _card(palette, [
                if (_keys.isEmpty)
                  Text('尚未添加 Key。Secret 只以加密 envelope 保存，界面不回显。',
                      style: AppText.secondary.copyWith(color: palette.textSecondary))
                else
                  for (final key in _keys)
                    ListTile(
                      contentPadding: EdgeInsets.zero,
                      leading: Icon(Icons.vpn_key_outlined, color: palette.primary),
                      title: Text('${key['label'] ?? key['keyId']}', style: AppText.cardTitle.copyWith(color: palette.textPrimary)),
                      subtitle: Text(
                        '${key['provider'] ?? ''} · ${key['keyId']}\nSecret 已加密保存',
                        style: AppText.secondary.copyWith(color: palette.textSecondary),
                      ),
                    ),
              ]),
              const SizedBox(height: AppSpacing.section),
              _sectionTitle('每日预算（仅警告，不拦截）', palette),
              const SizedBox(height: AppSpacing.dense),
              _card(palette, [
                if (_status.activeProfileId.isEmpty)
                  Text('先激活一个 Profile，再配置每日预算。',
                      style: AppText.secondary.copyWith(color: palette.textSecondary))
                else ...[
                  _budgetTile('Token', _usage.totalTokens, _activeProfile?.budget.totalTokens ?? 0, palette),
                  _budgetTile('费用（USD）', _usage.costMicroUsd, _activeProfile?.budget.costMicroUsd ?? 0, palette, micros: true),
                  _budgetTile('请求数', _usage.requestCount, _activeProfile?.budget.requestCount ?? 0, palette),
                  const SizedBox(height: AppSpacing.cardGap),
                  OutlinedButton(
                    onPressed: _busy ? null : _budgetDialog,
                    child: const Text('编辑三类预算'),
                  ),
                  if (_activeProfile != null && _usage.warnings(_activeProfile!.budget).isNotEmpty) ...[
                    const SizedBox(height: AppSpacing.cardGap),
                    ..._usage.warnings(_activeProfile!.budget).map((warning) => Padding(
                          padding: const EdgeInsets.only(top: AppSpacing.micro),
                          child: Text('${warning.label}已达到 ${warning.displayValue}（仅警告）',
                              style: AppText.secondary.copyWith(color: palette.warning)),
                        )),
                  ],
                ],
              ]),
              const SizedBox(height: AppSpacing.cardGap),
              _card(palette, [
                ListTile(
                  contentPadding: EdgeInsets.zero,
                  leading: Icon(Icons.sync, color: palette.primary),
                  title: Text('同步状态', style: AppText.cardTitle.copyWith(color: palette.textPrimary)),
                  subtitle: Text(
                    '待同步 ${_status.pendingRecords} 条 · 服务端版本 $_revision',
                    style: AppText.secondary.copyWith(color: palette.textSecondary),
                  ),
                  trailing: _busy
                      ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
                      : TextButton(
                          onPressed: _sync,
                          child: const Text('同步'),
                        ),
                ),
                if (_runtime.syncClient != null)
                  Wrap(
                    spacing: AppSpacing.dense,
                    children: [
                      TextButton(onPressed: _busy ? null : _registerCloud, child: const Text('创建云端家庭')),
                      TextButton(onPressed: _busy ? null : _joinDialog, child: const Text('加入已有家庭')),
                    ],
                  ),
                const Divider(height: 1),
                ListTile(
                  contentPadding: EdgeInsets.zero,
                  leading: Icon(Icons.lock_outline, color: palette.warning),
                  title: Text('远程发送保护', style: AppText.cardTitle.copyWith(color: palette.textPrimary)),
                  subtitle: const Text('发送前检查可信节点在线、未锁定且执行器就绪；失败时不会降级到明文 Key。',
                      style: AppText.secondary),
                ),
              ]),
            ],
            const SizedBox(height: AppSpacing.section),
            if (!_status.locked)
              OutlinedButton.icon(
                onPressed: _busy ? null : _lock,
                icon: const Icon(Icons.lock_outlined, size: 18),
                label: const Text('立即锁定'),
              ),
            const SizedBox(height: AppSpacing.section),
            Text(
              '协议：scrypt(N=16384, r=8, p=1) + AES-256-GCM；AAD 绑定 familyId、kind、recordId、revision、keyVersion。',
              style: AppText.micro.copyWith(color: palette.textSecondary),
            ),
          ],
        ),
      ),
    );
  }

  int get _revision => _status.revision;

  FamilyProfile? get _activeProfile {
    for (final profile in _profiles) {
      if (profile.profileId == _status.activeProfileId) return profile;
    }
    return null;
  }

  Widget _statusCard(AppPalette palette) {
    final configured = _status.configured;
    return _card(palette, [
      Row(
        children: [
          Icon(
            _loading
                ? Icons.hourglass_empty
                : configured
                    ? (_status.locked ? Icons.lock_outline : Icons.lock_open)
                    : Icons.shield_outlined,
            color: configured ? (_status.locked ? palette.warning : palette.success) : palette.textSecondary,
          ),
          const SizedBox(width: AppSpacing.dense),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  _loading ? '读取中' : !configured ? '未创建' : _status.locked ? '已锁定' : '已解锁',
                  style: AppText.cardTitle.copyWith(color: palette.textPrimary),
                ),
                if (configured)
                  Text('家庭 ${_status.familyId}', style: AppText.secondary.copyWith(color: palette.textSecondary)),
              ],
            ),
          ),
          if (configured && !_status.locked)
            Text('${_profiles.length} 个 Profile', style: AppText.secondary.copyWith(color: palette.textSecondary)),
        ],
      ),
    ]);
  }

  Widget _messageBanner(AppPalette palette) {
    return Container(
      padding: const EdgeInsets.all(AppSpacing.dense),
      decoration: BoxDecoration(
        color: (_messageIsError ? palette.error : palette.success).withValues(alpha: AppAlpha.weakFill),
        borderRadius: BorderRadius.circular(AppRadius.small),
        border: Border.all(color: (_messageIsError ? palette.error : palette.success).withValues(alpha: AppAlpha.strokeWeak)),
      ),
      child: Text(_message!, style: AppText.secondary.copyWith(color: _messageIsError ? palette.error : palette.success)),
    );
  }

  Widget _profileTile(FamilyProfile profile, AppPalette palette) {
    final active = profile.profileId == _status.activeProfileId;
    return ListTile(
      contentPadding: EdgeInsets.zero,
      leading: Icon(active ? Icons.check_circle : Icons.person_outline, color: active ? palette.success : palette.primary),
      title: Text(profile.displayName, style: AppText.cardTitle.copyWith(color: palette.textPrimary)),
      subtitle: Text(
        '${profile.provider.isEmpty ? '未设置供应商' : profile.provider} · ${profile.keyBindings.where((binding) => binding.enabled).length} 个 Key 绑定',
        style: AppText.secondary.copyWith(color: palette.textSecondary),
      ),
      trailing: Wrap(
        spacing: AppSpacing.micro,
        children: [
          IconButton(
            tooltip: '编辑 Profile 与预算',
            icon: const Icon(Icons.edit_outlined, size: 20),
            onPressed: _busy ? null : () => _profileDialog(profile),
          ),
          IconButton(
            tooltip: '管理 Key 绑定',
            icon: const Icon(Icons.link_outlined, size: 20),
            onPressed: _busy ? null : () => _bindingsDialog(profile),
          ),
          TextButton(
            onPressed: active || _busy ? null : () => _activate(profile.profileId),
            child: Text(active ? '已激活' : '激活'),
          ),
        ],
      ),
    );
  }

  Widget _budgetTile(String label, int used, int limit, AppPalette palette, {bool micros = false}) {
    String format(int value) => micros ? (value / 1000000).toStringAsFixed(2) : '$value';
    final reached = limit > 0 && used >= limit;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: AppSpacing.micro),
      child: Row(
        children: [
          Expanded(child: Text(label, style: AppText.body.copyWith(color: palette.textPrimary))),
          Text('${format(used)} / ${limit == 0 ? '未设置' : format(limit)}',
              style: AppText.secondary.copyWith(color: reached ? palette.warning : palette.textSecondary)),
        ],
      ),
    );
  }

  Widget _sectionTitle(String title, AppPalette palette) => Text(
        title,
        style: AppText.cardTitle.copyWith(color: palette.textPrimary),
      );

  Widget _card(AppPalette palette, List<Widget> children) => Container(
        width: double.infinity,
        padding: const EdgeInsets.all(AppSpacing.cardPad),
        decoration: BoxDecoration(
          color: palette.surface,
          borderRadius: BorderRadius.circular(AppRadius.medium),
          border: Border.all(color: palette.stroke),
        ),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: children),
      );

  Future<void> _createDialog() async {
    final passphrase = await _secretDialog(
      title: '创建家庭保险库',
      label: '解锁口令',
      confirmLabel: '创建',
      validator: (value) => value.isEmpty ? '口令不能为空' : null,
    );
    if (passphrase == null) return;
    await _run(() async {
      final result = await _runtime.create(passphrase: passphrase);
      _notify('保险库已创建。请立即保存恢复码。');
      if (!mounted) return;
      await _recoveryCodeDialog('保存恢复码', result['recoveryCode'] as String);
    }, success: '家庭保险库已创建');
  }

  Future<void> _registerCloud() => _run(() async {
        await _runtime.registerCloud();
      }, success: '家庭保险库密文已同步到云端');

  Future<void> _joinDialog() async {
    final familyId = await _secretDialog(
      title: '加入家庭保险库',
      label: '家庭 ID',
      confirmLabel: '下一步',
      obscure: false,
      validator: (value) => value.trim().isEmpty ? '家庭 ID 不能为空' : null,
    );
    if (familyId == null) return;
    final recoveryCode = await _secretDialog(
      title: '加入家庭保险库',
      label: '恢复码',
      confirmLabel: '下一步',
      obscure: false,
      validator: (value) => value.trim().length < 32 ? '恢复码至少 32 位' : null,
    );
    if (recoveryCode == null) return;
    final passphrase = await _secretDialog(
      title: '加入家庭保险库',
      label: '本机新口令',
      confirmLabel: '加入',
      validator: (value) => value.isEmpty ? '口令不能为空' : null,
    );
    if (passphrase == null) return;
    await _run(() async {
      final result = await _runtime.joinCloud(
        familyId: familyId.trim(),
        recoveryCode: recoveryCode.trim(),
        passphrase: passphrase,
      );
      if (!mounted) return;
      await _recoveryCodeDialog('保存轮换后的恢复码', result['recoveryCode'] as String);
    }, success: '已加入家庭保险库');
  }

  Future<void> _unlockDialog() async {
    final passphrase = await _secretDialog(
      title: '解锁家庭保险库',
      label: '解锁口令',
      confirmLabel: '解锁',
      validator: (value) => value.isEmpty ? '口令不能为空' : null,
    );
    if (passphrase == null) return;
    await _run(() async {
      await _runtime.unlock(passphrase: passphrase);
    }, success: '家庭保险库已解锁');
  }

  Future<void> _recoverDialog() async {
    final code = await _secretDialog(
      title: '使用恢复码',
      label: '恢复码',
      confirmLabel: '恢复并轮换',
      obscure: false,
      validator: (value) => value.length < 32 ? '恢复码至少 32 位' : null,
    );
    if (code == null) return;
    await _run(() async {
      final result = await _runtime.recover(recoveryCode: code.trim());
      if (!mounted) return;
      await _recoveryCodeDialog('恢复码已轮换，请保存新恢复码', result['newRecoveryCode'] as String);
    }, success: '家庭保险库已恢复');
  }

  Future<void> _recoveryCodeDialog(String title, String code) async {
    await showDialog<void>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(title),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text('请离线保存。关闭后不再显示；遗失且忘记口令时将无法恢复。'),
              const SizedBox(height: AppSpacing.dense),
              SelectableText(code, style: AppText.mono),
            ],
          ),
          actions: [
            TextButton(
              onPressed: () => Clipboard.setData(ClipboardData(text: code)),
              child: const Text('复制'),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(context),
              child: const Text('我已保存'),
            ),
          ],
        ),
      );
  }

  Future<String?> _secretDialog({
    required String title,
    required String label,
    required String confirmLabel,
    required String? Function(String) validator,
    bool obscure = true,
  }) async {
    final controller = TextEditingController();
    String? error;
    final result = await showDialog<String>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: Text(title),
          content: TextField(
            controller: controller,
            obscureText: obscure,
            autocorrect: false,
            enableSuggestions: false,
            decoration: InputDecoration(labelText: label, errorText: error),
            onChanged: (_) {
              if (error != null) setDialogState(() => error = null);
            },
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(context), child: const Text('取消')),
            FilledButton(
              onPressed: () {
                final value = controller.text;
                final validation = validator(value);
                if (validation != null) {
                  setDialogState(() => error = validation);
                  return;
                }
                Navigator.pop(context, value);
              },
              child: Text(confirmLabel),
            ),
          ],
        ),
      ),
    );
    controller.clear();
    controller.dispose();
    return result;
  }

  Future<void> _profileDialog([FamilyProfile? existing]) async {
    final isNew = existing == null;
    final nameController = TextEditingController(text: existing?.displayName ?? '');
    final providerController = TextEditingController(text: existing?.provider ?? '');
    final endpointController = TextEditingController(text: existing?.endpoint ?? '');
    final modelController = TextEditingController(text: existing?.defaultModel ?? '');
    final tokensController = TextEditingController(text: '${existing?.budget.totalTokens ?? 0}');
    final costController = TextEditingController(text: '${existing?.budget.costMicroUsd ?? 0}');
    final requestsController = TextEditingController(text: '${existing?.budget.requestCount ?? 0}');
    String? error;
    final saved = await showDialog<bool>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: Text(isNew ? '新增 Profile' : '编辑 Profile'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                TextField(controller: nameController, decoration: const InputDecoration(labelText: '显示名称')),
                TextField(controller: providerController, decoration: const InputDecoration(labelText: '供应商')),
                TextField(controller: endpointController, decoration: const InputDecoration(labelText: 'Endpoint')),
                TextField(controller: modelController, decoration: const InputDecoration(labelText: '默认模型')),
                const Divider(),
                TextField(
                  controller: tokensController,
                  keyboardType: TextInputType.number,
                  decoration: const InputDecoration(labelText: '每日 Token 上限（0=不设）'),
                ),
                TextField(
                  controller: costController,
                  keyboardType: TextInputType.number,
                  decoration: const InputDecoration(labelText: '每日费用上限（微美元，0=不设）'),
                ),
                TextField(
                  controller: requestsController,
                  keyboardType: TextInputType.number,
                  decoration: const InputDecoration(labelText: '每日请求上限（0=不设）'),
                ),
                if (error != null) Text(error!, style: TextStyle(color: Theme.of(context).colorScheme.error)),
              ],
            ),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('取消')),
            FilledButton(
              onPressed: () {
                final name = nameController.text.trim();
                if (name.isEmpty) {
                  setDialogState(() => error = '显示名称不能为空');
                  return;
                }
                final tokens = int.tryParse(tokensController.text.trim()) ?? -1;
                final cost = int.tryParse(costController.text.trim()) ?? -1;
                final requests = int.tryParse(requestsController.text.trim()) ?? -1;
                if (tokens < 0 || cost < 0 || requests < 0) {
                  setDialogState(() => error = '预算必须是非负整数');
                  return;
                }
                Navigator.pop(context, true);
              },
              child: const Text('保存'),
            ),
          ],
        ),
      ),
    );
    if (saved != true) {
      for (final controller in [nameController, providerController, endpointController, modelController, tokensController, costController, requestsController]) {
        controller.dispose();
      }
      return;
    }
    final bindings = existing?.keyBindings ?? <FamilyKeyBinding>[];
    final profile = FamilyProfile(
      profileId: existing?.profileId ?? FamilyVaultRuntime.newProfileId(),
      displayName: nameController.text.trim(),
      provider: providerController.text.trim(),
      endpoint: endpointController.text.trim(),
      defaultModel: modelController.text.trim(),
      budget: FamilyDailyBudget(
        totalTokens: int.parse(tokensController.text.trim()),
        costMicroUsd: int.parse(costController.text.trim()),
        requestCount: int.parse(requestsController.text.trim()),
      ),
      keyBindings: bindings,
    );
    for (final controller in [nameController, providerController, endpointController, modelController, tokensController, costController, requestsController]) {
      controller.dispose();
    }
    await _run(() async {
      await _runtime.saveProfile(profile);
    }, success: 'Profile 已加密保存');
  }

  Future<void> _bindingsDialog(FamilyProfile profile) async {
    if (_keys.isEmpty) {
      _notify('请先添加 Key，再绑定到 Profile');
      return;
    }
    final selected = <String>{for (final binding in profile.keyBindings) binding.keyId};
    final saved = await showDialog<bool>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: Text('Key 绑定 · ${profile.displayName}'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                for (final key in _keys)
                  CheckboxListTile(
                    contentPadding: EdgeInsets.zero,
                    title: Text('${key['label'] ?? key['keyId']}'),
                    subtitle: Text('${key['provider'] ?? ''} · ${key['keyId']}'),
                    value: selected.contains(key['keyId']),
                    onChanged: (checked) => setDialogState(() {
                      if (checked == true) {
                        selected.add('${key['keyId']}');
                      } else {
                        selected.remove('${key['keyId']}');
                      }
                    }),
                  ),
              ],
            ),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('取消')),
            FilledButton(
              onPressed: () => Navigator.pop(context, true),
              child: const Text('保存绑定'),
            ),
          ],
        ),
      ),
    );
    if (saved != true) return;
    final bindings = <FamilyKeyBinding>[];
    for (final keyId in selected) {
      final existing = profile.keyBindings.where((binding) => binding.keyId == keyId);
      bindings.add(existing.isEmpty
          ? FamilyKeyBinding(bindingId: FamilyVaultRuntime.newBindingId(), keyId: keyId)
          : existing.first);
    }
    await _run(() async {
      await _runtime.saveProfile(profile.copyWith(keyBindings: bindings));
    }, success: 'Key 绑定已加密保存');
  }

  Future<void> _addKeyDialog() async {
    final labelController = TextEditingController();
    final providerController = TextEditingController();
    final endpointController = TextEditingController();
    final secretController = TextEditingController();
    FamilyProfile? profile = _activeProfile;
    String? error;
    final saved = await showDialog<bool>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: const Text('添加 Key'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                DropdownButtonFormField<String>(
                  initialValue: profile?.profileId,
                  items: [for (final item in _profiles) DropdownMenuItem(value: item.profileId, child: Text(item.displayName))],
                  onChanged: (value) => setDialogState(() => profile = _profiles.firstWhere((item) => item.profileId == value)),
                  decoration: const InputDecoration(labelText: '绑定到 Profile'),
                ),
                TextField(controller: labelController, decoration: const InputDecoration(labelText: '标签')),
                TextField(controller: providerController, decoration: const InputDecoration(labelText: '供应商')),
                TextField(controller: endpointController, decoration: const InputDecoration(labelText: 'Endpoint（可留空）')),
                TextField(
                  controller: secretController,
                  obscureText: true,
                  autocorrect: false,
                  enableSuggestions: false,
                  decoration: const InputDecoration(labelText: 'Secret（保存后不回显）'),
                ),
                if (error != null) Text(error!, style: TextStyle(color: Theme.of(context).colorScheme.error)),
              ],
            ),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('取消')),
            FilledButton(
              onPressed: () {
                if (profile == null || secretController.text.trim().isEmpty) {
                  setDialogState(() => error = '请选择 Profile 并填写 Secret');
                  return;
                }
                Navigator.pop(context, true);
              },
              child: const Text('加密保存'),
            ),
          ],
        ),
      ),
    );
    if (saved != true) {
      for (final controller in [labelController, providerController, endpointController, secretController]) {
        controller.clear();
        controller.dispose();
      }
      return;
    }
    final target = profile!;
    final key = FamilyKeyRecord(
      keyId: FamilyVaultRuntime.newKeyId(),
      provider: providerController.text.trim(),
      label: labelController.text.trim(),
      endpoint: endpointController.text.trim(),
      secret: FamilyKeySecret(secretController.text.trim()),
    );
    secretController.clear();
    for (final controller in [labelController, providerController, endpointController, secretController]) {
      controller.dispose();
    }
    await _run(() async {
      await _runtime.saveKey(key);
      final binding = FamilyKeyBinding(
        bindingId: FamilyVaultRuntime.newBindingId(),
        keyId: key.keyId,
        provider: key.provider,
      );
      await _runtime.saveProfile(target.copyWith(keyBindings: [...target.keyBindings, binding]));
    }, success: 'Key 已加密保存并绑定；Secret 未显示');
  }

  Future<void> _budgetDialog() async {
    final profile = _activeProfile;
    if (profile == null) return;
    final tokensController = TextEditingController(text: '${profile.budget.totalTokens}');
    final costController = TextEditingController(text: '${profile.budget.costMicroUsd}');
    final requestsController = TextEditingController(text: '${profile.budget.requestCount}');
    String? error;
    final saved = await showDialog<bool>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: const Text('每日预算（仅警告）'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              TextField(controller: tokensController, keyboardType: TextInputType.number, decoration: const InputDecoration(labelText: 'Token 上限')),
              TextField(controller: costController, keyboardType: TextInputType.number, decoration: const InputDecoration(labelText: '费用上限（微美元）')),
              TextField(controller: requestsController, keyboardType: TextInputType.number, decoration: const InputDecoration(labelText: '请求数上限')),
              if (error != null) Text(error!, style: TextStyle(color: Theme.of(context).colorScheme.error)),
            ],
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('取消')),
            FilledButton(
              onPressed: () {
                final tokens = int.tryParse(tokensController.text.trim()) ?? -1;
                final cost = int.tryParse(costController.text.trim()) ?? -1;
                final requests = int.tryParse(requestsController.text.trim()) ?? -1;
                if (tokens < 0 || cost < 0 || requests < 0) {
                  setDialogState(() => error = '预算必须是非负整数');
                  return;
                }
                Navigator.pop(context, true);
              },
              child: const Text('保存'),
            ),
          ],
        ),
      ),
    );
    if (saved != true) {
      tokensController.dispose();
      costController.dispose();
      requestsController.dispose();
      return;
    }
    final updated = profile.copyWith(budget: FamilyDailyBudget(
      totalTokens: int.parse(tokensController.text.trim()),
      costMicroUsd: int.parse(costController.text.trim()),
      requestCount: int.parse(requestsController.text.trim()),
    ));
    tokensController.dispose();
    costController.dispose();
    requestsController.dispose();
    await _run(() async {
      await _runtime.saveProfile(updated);
    }, success: '预算已保存；仅警告，不拦截请求');
  }

  Future<void> _activate(String profileId) => _run(() async {
        await _runtime.setActiveProfile(profileId);
      }, success: 'Profile 已激活');

  Future<void> _lock() => _run(() async {
        await _runtime.lock();
      }, success: '家庭保险库已锁定，内存密钥材料已清零');

  Future<void> _sync() => _run(() async {
        await _runtime.sync();
      }, success: '家庭保险库同步完成');
}

String _safeError(Object error) {
  if (error is FamilyVaultException) return error.message;
  if (error is RemoteVaultReadyException) return error.message;
  if (error is FamilyVaultRemoteException) return error.message;
  return '操作失败，请检查保险库状态或网络';
}
