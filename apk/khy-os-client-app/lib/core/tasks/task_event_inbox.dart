// Trusted-route inbox admission. This module does not consume prompts or
// execute events; it proves that the envelope was durably accepted and acked.
library;

import 'task_models.dart';
import 'task_store.dart';

final class TaskRoutePolicy {
  const TaskRoutePolicy({
    required this.allowedKinds,
    this.allowPromptCreation = false,
  });

  final Set<TaskEventKind> allowedKinds;
  final bool allowPromptCreation;
}

/// A route is resolved by a trusted transport, not copied from untrusted text.
/// The default is deliberately local-only. Adding another route requires an
/// explicit adapter policy; `local_agent` is never inferred from payload text.
final class TaskInbox {
  TaskInbox({
    required this.repository,
    Map<TaskRoute, TaskRoutePolicy>? routePolicies,
  }) : routePolicies =
           routePolicies ??
           const <TaskRoute, TaskRoutePolicy>{
             TaskRoute.localAgent: TaskRoutePolicy(
               allowPromptCreation: true,
               allowedKinds: <TaskEventKind>{
                 TaskEventKind.prompt,
                 TaskEventKind.steer,
                 TaskEventKind.cancel,
                 TaskEventKind.resume,
                 TaskEventKind.approvalResult,
                 TaskEventKind.checkpoint,
                 TaskEventKind.callUpdate,
                 TaskEventKind.effectUpdate,
                 TaskEventKind.leaseUpdate,
               },
             ),
           };

  final TaskRepository repository;
  final Map<TaskRoute, TaskRoutePolicy> routePolicies;

  InboxAcceptance _reject(TaskEvent event, String reason) => InboxAcceptance(
    status: InboxAcceptanceStatus.rejected,
    eventId: event.id,
    reason: reason,
  );

  Future<InboxAcceptance> accept(TaskEvent event) async {
    final policy = routePolicies[event.route];
    if (policy == null) {
      return _reject(event, 'route ${event.route.wire} is not allowed');
    }
    if (!policy.allowedKinds.contains(event.kind)) {
      return _reject(
        event,
        '${event.kind.wire} is not allowed on ${event.route.wire}',
      );
    }
    if (event.kind == TaskEventKind.prompt && !policy.allowPromptCreation) {
      return _reject(event, 'this route cannot create a local task');
    }
    if (event.targetTaskId != null) {
      final task = await repository.findTask(event.targetTaskId!);
      if (task == null) return _reject(event, 'target task does not exist');
      if (task.route != event.route) {
        return _reject(event, 'event route does not match target task route');
      }
      if (task.execution == TaskExecutionState.unknown) {
        return _reject(
          event,
          'target task state is unknown; reconcile before accepting',
        );
      }
      if (event.ownerId.isNotEmpty &&
          (event.ownerId != task.ownerId ||
              event.ownerEpoch != task.ownerEpoch)) {
        return _reject(event, 'stale owner epoch for target task');
      }
    }
    // The repository compares canonical bytes and target binding before the
    // insert, then commits the ack in the same transaction.
    return repository.acceptEvent(event);
  }

  Future<InboxAcceptance> acknowledge(EventId id) =>
      repository.acknowledgeEvent(id);

  Future<InboxAcceptance> bindPrompt(EventId id, TaskId taskId) async {
    final stored = await repository.findInboxEvent(id);
    if (stored == null) {
      return InboxAcceptance(
        status: InboxAcceptanceStatus.rejected,
        eventId: id,
        reason: 'prompt event is not committed',
      );
    }
    if (stored.event.kind != TaskEventKind.prompt) {
      return InboxAcceptance(
        status: InboxAcceptanceStatus.rejected,
        eventId: id,
        reason: 'only prompt events can be assigned at admission',
      );
    }
    final task = await repository.findTask(taskId);
    if (task == null || task.route != stored.event.route) {
      return InboxAcceptance(
        status: InboxAcceptanceStatus.rejected,
        eventId: id,
        reason: 'binding task is absent or on a different route',
      );
    }
    return repository.bindPromptEvent(id, taskId);
  }
}
