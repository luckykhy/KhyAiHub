// Action-bound one-time approvals over the existing ApprovalChannel semantics.
// This does not alter ARCH-216's B+ decorator or authorize in base ToolEngine.
library;

import 'dart:convert';

import 'package:crypto/crypto.dart';

import '../wechat/wechat_approval_bridge.dart'
    show ApprovalChannel, WechatApprovalDecision;
import 'task_models.dart';
import 'task_store.dart';

final class ActionBinding {
  ActionBinding({
    required this.taskId,
    required this.runId,
    required this.callId,
    required this.tool,
    required Map<String, Object?> args,
    required this.target,
    required this.policyVersion,
  }) : args = Map<String, Object?>.unmodifiable(args),
       argsDigest = digestArgs(args);

  final TaskId taskId;
  final RunId runId;
  final CallId callId;
  final String tool;
  final Map<String, Object?> args;
  final String argsDigest;
  final String target;
  final String policyVersion;

  /// SHA-256 over canonical JSON. Unlike ApprovalGate's display digest, this
  /// does not redact/truncate arguments; two different actions must not collide.
  static String digestArgs(Map<String, Object?> args) =>
      sha256.convert(utf8.encode(canonicalTaskJson(args))).toString();

  bool matches(ActionApprovalRecord grant) =>
      grant.taskId.value == taskId.value &&
      grant.runId.value == runId.value &&
      grant.callId.value == callId.value &&
      grant.tool == tool &&
      grant.argsDigest == argsDigest &&
      grant.target == target &&
      grant.policyVersion == policyVersion;
}

enum ApprovalRedemptionStatus {
  allowed,
  missing,
  pending,
  denied,
  expired,
  consumed,
  bindingMismatch,
}

final class ApprovalRedemption {
  const ApprovalRedemption({
    required this.status,
    this.grant,
    this.reason = '',
  });
  final ApprovalRedemptionStatus status;
  final ActionApprovalRecord? grant;
  final String reason;

  bool get allowed => status == ApprovalRedemptionStatus.allowed;
}

/// Adapts the existing human-approval channel to a durable grant per exact
/// action. A decision without a pending committed record fails closed.
final class TaskApprovalBridge {
  TaskApprovalBridge({
    required this.repository,
    required this.channel,
    Duration ttl = const Duration(milliseconds: 120000),
  }) : ttlMs = ttl.inMilliseconds;

  final TaskRepository repository;
  final ApprovalChannel channel;
  final int ttlMs;

  Future<ActionApprovalRecord> request({
    required String approvalId,
    required ActionBinding binding,
    required int nowMs,
    String? reasoning,
  }) async {
    if (approvalId.trim().isEmpty || ttlMs <= 0) {
      throw ArgumentError('approvalId and positive ttl are required');
    }
    final existing = await repository.findApproval(approvalId);
    if (existing != null) {
      if (!binding.matches(existing)) {
        throw StateError('approvalId reuse with changed action binding');
      }
      return existing;
    }
    final pending = ActionApprovalRecord(
      id: approvalId,
      taskId: binding.taskId,
      runId: binding.runId,
      callId: binding.callId,
      tool: binding.tool,
      argsDigest: binding.argsDigest,
      target: binding.target,
      policyVersion: binding.policyVersion,
      createdAt: nowMs,
      expiresAt: nowMs + ttlMs,
    );
    // Persist pending before asking a human. If this write fails, no prompt is
    // sent and no execution can be admitted.
    await repository.saveApproval(pending);
    try {
      final decision = await channel.request(
        toolName: binding.tool,
        params: binding.args,
        reasoning: reasoning,
      );
      final state = switch (decision) {
        WechatApprovalDecision.allow => ActionApprovalState.approved,
        WechatApprovalDecision.deny => ActionApprovalState.denied,
        WechatApprovalDecision.timeout => ActionApprovalState.expired,
      };
      final decided = pending.copyWith(
        state: state,
        decidedAt: DateTime.now().millisecondsSinceEpoch,
        decidedBy: 'approval_channel',
      );
      await repository.saveApproval(decided);
      return decided;
    } catch (_) {
      // Channel failure cannot be interpreted as consent. Expire the durable
      // pending grant rather than leaving a replayable unanswered question.
      final expired = pending.copyWith(state: ActionApprovalState.expired);
      await repository.saveApproval(expired);
      return expired;
    }
  }

  /// Explicit durable decision path for an existing pending grant. Decisions
  /// are first-wins; expired grants cannot be revived.
  Future<ActionApprovalRecord> decide({
    required String approvalId,
    required bool allow,
    required String decidedBy,
    required int nowMs,
  }) async {
    if (decidedBy.trim().isEmpty) throw ArgumentError('decidedBy is required');
    final grant = await repository.findApproval(approvalId);
    if (grant == null) throw StateError('approval does not exist');
    if (grant.state != ActionApprovalState.pending) return grant;
    final state = nowMs >= grant.expiresAt
        ? ActionApprovalState.expired
        : (allow ? ActionApprovalState.approved : ActionApprovalState.denied);
    final decided = grant.copyWith(
      state: state,
      decidedAt: nowMs,
      decidedBy: decidedBy,
    );
    await repository.saveApproval(decided);
    return decided;
  }

  Future<ApprovalRedemption> redeem({
    required String approvalId,
    required ActionBinding binding,
    required int nowMs,
  }) async {
    final grant = await repository.findApproval(approvalId);
    if (grant == null) {
      return const ApprovalRedemption(
        status: ApprovalRedemptionStatus.missing,
        reason: 'no approval record',
      );
    }
    if (!binding.matches(grant)) {
      return ApprovalRedemption(
        status: ApprovalRedemptionStatus.bindingMismatch,
        grant: grant,
        reason: 'task/run/call/tool/args/target/policy binding changed',
      );
    }
    if (nowMs >= grant.expiresAt ||
        grant.state == ActionApprovalState.expired) {
      return ApprovalRedemption(
        status: ApprovalRedemptionStatus.expired,
        grant: grant,
        reason: 'grant expired',
      );
    }
    if (grant.state == ActionApprovalState.consumed) {
      return const ApprovalRedemption(
        status: ApprovalRedemptionStatus.consumed,
        reason: 'grant was already redeemed once',
      );
    }
    if (grant.state == ActionApprovalState.denied) {
      return const ApprovalRedemption(
        status: ApprovalRedemptionStatus.denied,
        reason: 'grant denied',
      );
    }
    if (grant.state != ActionApprovalState.approved) {
      return const ApprovalRedemption(
        status: ApprovalRedemptionStatus.pending,
        reason: 'grant not approved',
      );
    }
    final consumed = await repository.consumeApproval(
      id: approvalId,
      taskId: binding.taskId.value,
      runId: binding.runId.value,
      callId: binding.callId.value,
      tool: binding.tool,
      argsDigest: binding.argsDigest,
      target: binding.target,
      policyVersion: binding.policyVersion,
      nowMs: nowMs,
    );
    if (consumed == null) {
      return const ApprovalRedemption(
        status: ApprovalRedemptionStatus.consumed,
        reason: 'atomic redemption failed; fail closed',
      );
    }
    return ApprovalRedemption(
      status: ApprovalRedemptionStatus.allowed,
      grant: consumed,
    );
  }
}
