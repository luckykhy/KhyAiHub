import 'package:flutter/material.dart';

import '../../core/market/direct_market_models.dart';
import '../../core/market/market_http.dart';
import '../../core/market/market_source_store.dart';
import '../theme/app_colors.dart';
import '../theme/design_tokens.dart';
import '../widgets/aurora.dart';

class PluginMarketSourcesSheet extends StatefulWidget {
  const PluginMarketSourcesSheet({super.key, this.store});

  final MarketSourceStore? store;

  static Future<bool?> show(BuildContext context) => showModalBottomSheet<bool>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    builder: (_) => PluginMarketSourcesSheet(),
  );

  @override
  State<PluginMarketSourcesSheet> createState() =>
      _PluginMarketSourcesSheetState();
}

class _PluginMarketSourcesSheetState extends State<PluginMarketSourcesSheet> {
  late final MarketSourceStore _store =
      widget.store ?? MarketSourceStore.instance;
  final _urlController = TextEditingController();
  final _titleController = TextEditingController();
  final _tokenController = TextEditingController();
  List<MarketSourceDefinition> _sources = const <MarketSourceDefinition>[];
  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _urlController.dispose();
    _titleController.dispose();
    _tokenController.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final sources = await _store.list();
      if (!mounted) return;
      setState(() {
        _sources = sources;
        _loading = false;
        _error = null;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = '$error';
      });
    }
  }

  Future<void> _add() async {
    final raw = _urlController.text.trim();
    if (raw.isEmpty) {
      setState(() => _error = '请填写自定义插件源 JSON 地址');
      return;
    }
    try {
      MarketUrlGuard.requireHttpsPublic(raw);
    } on DirectMarketException catch (error) {
      setState(() => _error = error.message);
      return;
    }
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('信任这个插件源？'),
        content: Text(
          '该源可以提供 Skill、MCP 配置或 QuickJS 插件包。安装前会校验 SHA-256，'
          '但自定义源的签名由源维护者负责。\n\n$raw',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('信任并添加'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    try {
      final source = await _store.addCustomSource(
        raw,
        title: _titleController.text.trim(),
      );
      await _store.setToken(source.id, _tokenController.text);
      _urlController.clear();
      _titleController.clear();
      _tokenController.clear();
      await _load();
    } catch (error) {
      if (mounted) setState(() => _error = '$error');
    }
  }

  Future<void> _remove(MarketSourceDefinition source) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('移除自定义源？'),
        content: Text('只移除来源地址，不删除已安装插件。\n\n${source.title}'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('移除'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    await _store.removeCustomSource(source.id);
    await _load();
  }

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return SafeArea(
      child: Padding(
        padding: const EdgeInsets.all(AppSpacing.page),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                const GradientTile(icon: Icons.source_outlined, size: 36),
                const SizedBox(width: AppSpacing.inner),
                const Expanded(child: Text('插件源', style: AppText.cardTitle)),
                IconButton(
                  onPressed: () => Navigator.pop(context, true),
                  icon: const Icon(Icons.close),
                ),
              ],
            ),
            const SizedBox(height: AppSpacing.cardGap),
            Text(
              '手机直连模式无需电脑。内置源固定走 HTTPS；自定义源需显式信任。',
              style: AppText.secondary.copyWith(color: palette.textSecondary),
            ),
            const SizedBox(height: AppSpacing.cardGap),
            if (_loading)
              const Center(child: CircularProgressIndicator())
            else ...[
              if (_error != null) ...[
                _banner(context, _error!),
                const SizedBox(height: AppSpacing.cardGap),
              ],
              Flexible(
                child: ListView.separated(
                  shrinkWrap: true,
                  itemCount: _sources.length,
                  separatorBuilder: (_, __) =>
                      const SizedBox(height: AppSpacing.dense),
                  itemBuilder: (context, index) {
                    final source = _sources[index];
                    return Container(
                      padding: const EdgeInsets.all(AppSpacing.cardPad),
                      decoration: BoxDecoration(
                        color: palette.surface,
                        borderRadius: BorderRadius.circular(AppRadius.medium),
                        border: Border.all(color: palette.stroke),
                      ),
                      child: Row(
                        children: [
                          Icon(
                            source.builtin
                                ? Icons.verified_outlined
                                : Icons.link,
                            color: palette.primary,
                            size: 20,
                          ),
                          const SizedBox(width: AppSpacing.inner),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(source.title, style: AppText.cardTitle),
                                Text(
                                  source.baseUrls.join('\n'),
                                  style: AppText.label.copyWith(
                                    color: palette.textSecondary,
                                  ),
                                ),
                                if (source.note.isNotEmpty)
                                  Text(
                                    source.note,
                                    style: AppText.label.copyWith(
                                      color: palette.textSecondary,
                                    ),
                                  ),
                              ],
                            ),
                          ),
                          if (!source.builtin)
                            IconButton(
                              tooltip: '移除源',
                              onPressed: () => _remove(source),
                              icon: const Icon(Icons.delete_outline),
                            ),
                        ],
                      ),
                    );
                  },
                ),
              ),
              const SizedBox(height: AppSpacing.cardGap),
              Text('添加自定义源', style: AppText.cardTitle),
              const SizedBox(height: AppSpacing.dense),
              TextField(
                controller: _titleController,
                decoration: const InputDecoration(
                  labelText: '显示名称（可选）',
                  border: OutlineInputBorder(),
                ),
              ),
              const SizedBox(height: AppSpacing.dense),
              TextField(
                controller: _urlController,
                keyboardType: TextInputType.url,
                autocorrect: false,
                decoration: const InputDecoration(
                  labelText: 'HTTPS JSON 清单地址',
                  hintText: 'https://example.com/khy-market-source.json',
                  border: OutlineInputBorder(),
                ),
              ),
              const SizedBox(height: AppSpacing.dense),
              TextField(
                controller: _tokenController,
                obscureText: true,
                autocorrect: false,
                decoration: const InputDecoration(
                  labelText: '访问令牌（可选）',
                  helperText: '仅保存在手机安全存储，不写进插件包',
                  border: OutlineInputBorder(),
                ),
              ),
              const SizedBox(height: AppSpacing.dense),
              SizedBox(
                width: double.infinity,
                child: FilledButton.icon(
                  onPressed: _add,
                  icon: const Icon(Icons.add),
                  label: const Text('信任并添加'),
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }

  Widget _banner(BuildContext context, String message) {
    final palette = AppPalette.of(context);
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(AppSpacing.cardPad),
      decoration: BoxDecoration(
        color: palette.error.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(AppRadius.medium),
      ),
      child: Text(
        message,
        style: AppText.secondary.copyWith(color: palette.error),
      ),
    );
  }
}
