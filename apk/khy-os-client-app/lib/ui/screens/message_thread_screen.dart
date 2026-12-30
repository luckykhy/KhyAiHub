import 'dart:async';

import 'package:flutter/material.dart';
import 'package:uuid/uuid.dart';

import '../../core/services/bridge_link.dart';

import '../../core/services/message_center_client.dart';
import '../../core/services/message_center_models.dart';

class MessageThreadScreen extends StatefulWidget {
  final MessageCenterClient client;
  final MessageCenterSession session;

  const MessageThreadScreen({super.key, required this.client, required this.session});

  @override
  State<MessageThreadScreen> createState() => _MessageThreadScreenState();
}

class _MessageThreadScreenState extends State<MessageThreadScreen> {
  final _controller = TextEditingController();
  final _scroll = ScrollController();
  List<MessageCenterMessage> _messages = [];
  bool _loading = true;
  String _error = '';
  StreamSubscription<Map<String, dynamic>>? _eventSubscription;

  @override
  void initState() {
    super.initState();
    _eventSubscription = BridgeLink.instance.messageCenterEvents.listen((_) => _load());
    _load();
  }

  Future<void> _load() async {
    try {
      _messages = await widget.client.listMessages(widget.session.id);
      if (widget.session.lastMessageSeq > 0) {
        await widget.client.markRead(widget.session.id, widget.session.lastMessageSeq);
      }
      if (mounted) setState(() => _error = '');
    } catch (error) {
      if (mounted) setState(() => _error = '$error');
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _send() async {
    final body = _controller.text.trim();
    if (body.isEmpty) return;
    _controller.clear();
    try {
      await widget.client.send(widget.session.id, body, const Uuid().v4());
      await _load();
    } catch (error) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$error')));
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    _scroll.dispose();
    _eventSubscription?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(widget.session.title)),
      body: _loading
          ? const Center(child: CircularProgressIndicator())
          : _error.isNotEmpty
              ? Center(child: Text(_error))
              : Column(
                  children: [
                    Expanded(
                      child: ListView.builder(
                        controller: _scroll,
                        padding: const EdgeInsets.all(12),
                        itemCount: _messages.length,
                        itemBuilder: (context, index) {
                          final message = _messages[index];
                          return Align(
                            alignment: message.kind == 'user' ? Alignment.centerRight : Alignment.centerLeft,
                            child: Container(
                              margin: const EdgeInsets.symmetric(vertical: 6),
                              padding: const EdgeInsets.all(10),
                              constraints: const BoxConstraints(maxWidth: 320),
                              decoration: BoxDecoration(
                                color: message.kind == 'user'
                                    ? Theme.of(context).colorScheme.primaryContainer
                                    : Theme.of(context).colorScheme.surfaceContainerHighest,
                                borderRadius: BorderRadius.circular(10),
                              ),
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(message.senderName, style: Theme.of(context).textTheme.labelSmall),
                                  const SizedBox(height: 4),
                                  Text(message.body),
                                ],
                              ),
                            ),
                          );
                        },
                      ),
                    ),
                    SafeArea(
                      top: false,
                      child: Padding(
                        padding: const EdgeInsets.all(8),
                        child: Row(
                          children: [
                            Expanded(child: TextField(controller: _controller, minLines: 1, maxLines: 4)),
                            IconButton.filled(onPressed: _send, icon: const Icon(Icons.send)),
                          ],
                        ),
                      ),
                    ),
                  ],
                ),
    );
  }
}
