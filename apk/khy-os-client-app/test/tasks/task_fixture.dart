library;

import 'package:khy_os_client/core/tasks/task_models.dart';

import 'fake_task_repository.dart';

final class TaskFixture {
  const TaskFixture({
    required this.repository,
    required this.task,
    required this.run,
    required this.call,
  });

  final FakeTaskRepository repository;
  final TaskRecord task;
  final RunRecord run;
  final CallRecord call;
}

TaskRecord sampleTask({
  String id = 'task-1',
  String sessionId = 'session-1',
  String ownerId = 'phone-a',
  int ownerEpoch = 1,
  TaskExecutionState execution = TaskExecutionState.running,
  TaskVerdict verdict = TaskVerdict.none,
  TaskEndReason endReason = TaskEndReason.accepted,
  CancellationState cancellation = CancellationState.none,
  String reason = 'executing accepted goal',
  String nextAction = 'continue with next safe call',
  String route = 'local_agent',
}) => TaskRecord(
  id: TaskId(id),
  sessionId: sessionId,
  origin: TaskOrigin.overlay,
  route: TaskRoute.parse(route),
  ownerId: ownerId,
  ownerEpoch: ownerEpoch,
  createdAt: 100,
  updatedAt: 200,
  execution: execution,
  verdict: verdict,
  endReason: endReason,
  cancellation: cancellation,
  reason: reason,
  nextAction: nextAction,
  policyVersion: 'policy-1',
  acceptanceCriteria: const <String>['user goal verified'],
  summary: 'complete the requested task',
);

RunRecord sampleRun(TaskRecord task, {String id = 'run-1'}) => RunRecord(
  id: RunId(id),
  taskId: task.id,
  runNo: 1,
  entryRoute: task.route,
  driverSnapshot: const <String, Object?>{'driver': 'local'},
  modelSnapshot: const <String, Object?>{'model': 'test'},
  startedAt: 100,
  updatedAt: 200,
  state: TaskExecutionState.running,
  ownerId: task.ownerId,
  ownerEpoch: task.ownerEpoch,
);

CallRecord sampleCall(
  TaskRecord task,
  RunRecord run, {
  String id = 'call-1',
  String tool = 'exec',
  String target = 'device-1',
  CallExecutionState state = CallExecutionState.executing,
}) => CallRecord(
  id: CallId(id),
  taskId: task.id,
  runId: run.id,
  tool: tool,
  argsDigest: 'digest-$id',
  caller: 'agent_loop',
  target: target,
  createdAt: 100,
  updatedAt: 200,
  state: state,
  ownerId: task.ownerId,
  ownerEpoch: task.ownerEpoch,
);

Future<TaskFixture> makeFixture({
  FakeTaskRepository? repository,
  TaskRecord? task,
}) async {
  final repo = repository ?? FakeTaskRepository();
  final record = task ?? sampleTask();
  final run = sampleRun(record);
  final admission = await repo.admit(task: record, run: run);
  if (admission.conflict) throw StateError(admission.reason);
  final call = sampleCall(record, run);
  await repo.saveCall(call);
  return TaskFixture(repository: repo, task: record, run: run, call: call);
}
