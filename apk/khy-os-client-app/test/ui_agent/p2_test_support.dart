import 'package:khy_os_client/core/tasks/task_models.dart';
import 'package:khy_os_client/core/tasks/task_runtime_controller.dart';
import 'package:khy_os_client/core/ui_agent/ui_models.dart';
import 'package:khy_os_client/core/wechat/wechat_approval_bridge.dart';

final class FakeClock {
  FakeClock(this.now);
  DateTime now;
  DateTime call() => now;
  int get ms => now.millisecondsSinceEpoch;
}

final class FakeApprovalChannel implements ApprovalChannel {
  FakeApprovalChannel(this.decision);
  WechatApprovalDecision decision;
  int requests = 0;
  final List<String> tools = <String>[];
  final List<Map<String, dynamic>> params = <Map<String, dynamic>>[];
  void Function()? onRequest;

  @override
  Future<WechatApprovalDecision> request({
    required String toolName,
    required Map<String, dynamic> params,
    String? reasoning,
  }) async {
    requests++;
    tools.add(toolName);
    this.params.add(Map<String, dynamic>.from(params));
    onRequest?.call();
    return decision;
  }
}

UiObservation observation({
  String id = 'obs-1',
  String packageName = 'com.example.app',
  String windowId = 'window-1',
  int displayId = 0,
  int generation = 1,
}) => UiObservation(
  id: id,
  packageName: packageName,
  windowId: windowId,
  displayId: displayId,
  generation: generation,
  windowActive: true,
  windowFocused: true,
  screenWidth: 1080,
  screenHeight: 1920,
  source: 'test',
);

UiGraph graph({
  String id = 'obs-1',
  String packageName = 'com.example.app',
  String windowId = 'window-1',
  int displayId = 0,
  int generation = 1,
  Set<UiRisk> risk = const <UiRisk>{},
}) => UiGraph(
  observation: observation(
    id: id,
    packageName: packageName,
    windowId: windowId,
    displayId: displayId,
    generation: generation,
  ),
  candidates: <UiCandidate>[
    UiCandidate(
      id: 'button',
      role: 'button',
      label: '继续',
      bounds: const UiRect(10, 10, 100, 100),
      capabilities: const <UiCapability>{
        UiCapability.click,
        UiCapability.setText,
      },
      risk: risk,
      source: 'test',
      nodeId: 'button',
      fingerprint: 'button-fingerprint',
    ),
  ],
);

UiTaskSpec taskSpec({
  String goal = 'Open the requested page',
  int maxSteps = 4,
  int maxWrites = 1,
  Set<String> packages = const <String>{'com.example.app'},
}) => UiTaskSpec(
  goal: goal,
  allowedPackages: packages.toList(),
  allowedDisplayIds: const <int>[0],
  maxSteps: maxSteps,
  maxWrites: maxWrites,
  acceptanceCriteria: const <String>['requested page visible'],
);

UiActionPlan plan({
  String observationId = 'obs-1',
  UiActionKind kind = UiActionKind.click,
  String? text,
}) => UiActionPlan(
  observationId: observationId,
  kind: kind,
  target: 'button',
  text: text,
  intent: 'continue',
  expected: 'next page',
  progress: 'one step',
);

Map<String, Object?> taskScope(UiTaskSpec spec) => uiTaskScope(
  spec,
  target: 'ui:display=0:window=window-1:package=com.example.app',
);

TaskRecord admittedTask({String sessionId = 'conversation-1'}) => TaskRecord(
  id: const TaskId('task-1'),
  sessionId: sessionId,
  origin: TaskOrigin.overlay,
  route: TaskRoute.localAgent,
  ownerId: 'local-ui-agent',
  ownerEpoch: 1,
  createdAt: 100,
  updatedAt: 100,
  policyVersion: uiPolicyVersionV1,
  acceptanceCriteria: const <String>['requested page visible'],
  currentRunId: const RunId('run-1'),
  reason: 'running',
  nextAction: 'execute',
);

RunRecord admittedRun(TaskRecord task) => RunRecord(
  id: const RunId('run-1'),
  taskId: task.id,
  runNo: 1,
  entryRoute: TaskRoute.localAgent,
  driverSnapshot: taskScope(taskSpec()),
  modelSnapshot: const <String, Object?>{},
  startedAt: 100,
  updatedAt: 100,
  ownerId: task.ownerId,
  ownerEpoch: task.ownerEpoch,
);
