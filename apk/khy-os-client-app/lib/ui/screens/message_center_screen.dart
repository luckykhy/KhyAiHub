import 'dart:async';

import 'package:flutter/material.dart';

import '../../core/gateway/khyos_api.dart';
import '../../core/services/bridge_link.dart';
import '../../core/services/message_center_client.dart';
import '../../core/services/message_center_models.dart';
import '../../core/services/message_center_repository.dart';
import 'message_thread_screen.dart';

class MessageCenterScreen extends StatefulWidget {
  final KhyOsApi? api;

  const MessageCenterScreen({super.key, this.api});

  @override
  State<MessageCenterScreen> createState() => _MessageCenterScreenState();
}

class _MessageCenterScreenState extends State<MessageCenterScreen> with SingleTickerProviderStateMixin {
  late final KhyOsApi _api;
  late final MessageCenterRepository _repository;
  late final MessageCenterClient _client;
  late final TabController _tabs;
  List<MessageCenterSession> _sessions = [];
  List<MessageCenterNotification> _notifications = [];
  bool _loading = true;
  String _error = '';
  bool _notificationsEnabled = true;
  StreamSubscription<Map<String, dynamic>>? _eventSubscription;

  @override
  void initState() {
    super.initState();
    _tabs = TabController(length: 3, vsync: this);
    _api = widget.api ?? KhyOsApi();
    _repository = MessageCenterRepository();
    _client = MessageCenterClient(api: _api, repository: _repository);
    _eventSubscription = BridgeLink.instance.messageCenterEvents.listen((_) => _load());
    _load();
  }

  Future<void> _load() async {
    setState(() => _loading = true);
    try {
      await _api.loadConnection();
      _sessions = await _client.listSessions();
      _notifications = await _client.listNotifications();
      final prefs = await _client.listPreferences();
      final global = prefs.where((item) => item['scope_type'] == 'global' && item['scope_id'] == '*');
      _notificationsEnabled = global.isEmpty || global.first['enabled'] != 0;
      if (mounted) setState(() => _error = '');
    } catch (error) {
      if (mounted) setState(() => _error = '$error');
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _open(MessageCenterSession session) async {
    await Navigator.of(context).push(MaterialPageRoute(
      builder: (_) => MessageThreadScreen(client: _client, session: session),
    ));
    await _load();
  }

  Future<void> _savePreferences() async {
    await _client.updatePreferences({
      'scopeType': 'global',
      'scopeId': '*',
      'channelMask': 255,
      'enabled': _notificationsEnabled,
      'minimumLevel': 'info',
    });
    if (mounted) ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('通知偏好已保存')));
  }

  @override
  void dispose() {
    _tabs.dispose();
    _eventSubscription?.cancel();
    _repository.close();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final unread = _sessions.fold<int>(0, (sum, item) => sum + item.unreadCount);
    return Scaffold(
      appBar: AppBar(
        title: const Text('消息中心'),
        bottom: TabBar(controller: _tabs, tabs: const [
          Tab(text: '会话'),
          Tab(text: '通知'),
          Tab(text: '偏好'),
        ]),
      ),
      body: _loading
          ? const Center(child: CircularProgressIndicator())
          : _error.isNotEmpty
              ? Center(child: Text(_error))
              : TabBarView(controller: _tabs, children: [
                  ListView(
                    padding: const EdgeInsets.all(12),
                    children: [
                      if (unread > 0) Text('$unread 条未读', style: Theme.of(context).textTheme.titleMedium),
                      ..._sessions.map((session) => ListTile(
                            leading: CircleAvatar(child: Text(session.sourceKind.substring(0, 1).toUpperCase())),
                            title: Text(session.title),
                            subtitle: Text(session.lastMessage.isEmpty ? '暂无消息' : session.lastMessage, maxLines: 1, overflow: TextOverflow.ellipsis),
                            trailing: session.unreadCount > 0 ? CircleAvatar(radius: 12, child: Text('${session.unreadCount}')) : null,
                            onTap: () => _open(session),
                          )),
                      if (_sessions.isEmpty) const Center(child: Text('暂无跨会话消息')),
                    ],
                  ),
                  ListView(
                    padding: const EdgeInsets.all(12),
                    children: _notifications.map((item) => ListTile(
                          title: Text(item.title),
                          subtitle: Text(item.body),
                          trailing: PopupMenuButton<String>(
                            onSelected: (status) async {
                              await _client.updateNotification(item.id, status);
                              await _load();
                            },
                            itemBuilder: (_) => const [
                              PopupMenuItem(value: 'read', child: Text('标记已读')),
                              PopupMenuItem(value: 'dismissed', child: Text('忽略')),
                            ],
                          ),
                        )).toList(),
                  ),
                  ListView(
                    padding: const EdgeInsets.all(16),
                    children: [
                      SwitchListTile(
                        title: const Text('消息通知'),
                        value: _notificationsEnabled,
                        onChanged: (value) => setState(() => _notificationsEnabled = value),
                      ),
                      FilledButton(onPressed: _savePreferences, child: const Text('保存偏好')),
                    ],
                  ),
                ]),
    );
  }
}
