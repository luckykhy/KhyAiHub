// Generic resource-key leases. This is not Amoo's session/shard lease book:
// resourceKey/holder/epoch are the whole ownership model here.
library;

import 'task_models.dart';
import 'task_state_machine.dart';
import 'task_store.dart';

enum LeaseOperationStatus { success, notFound, staleEpoch, illegal, busy }

final class LeaseOperationResult {
  const LeaseOperationResult({
    required this.status,
    this.lease,
    this.acquisition,
    this.reason = '',
  });
  final LeaseOperationStatus status;
  final LeaseRecord? lease;
  final LeaseAcquisition? acquisition;
  final String reason;
}

/// Process-level coordinator over durable records. Admission itself is atomic
/// in TaskRepository.acquireLease; the pure state checks also run here so fake
/// repositories and future adapters obey the same rules.
final class TaskLeaseCoordinator {
  TaskLeaseCoordinator(
    this.repository, {
    this.machine = const TaskStateMachine(),
  });

  final TaskRepository repository;
  final TaskStateMachine machine;

  bool _current(LeaseRecord lease, String holderId, int ownerEpoch) =>
      lease.holderId == holderId && lease.ownerEpoch == ownerEpoch;

  Future<LeaseOperationResult> acquire(LeaseRecord lease) async {
    final existing = await repository.findLease(lease.id);
    if (existing != null) {
      if (existing.resourceKey != lease.resourceKey ||
          existing.holderId != lease.holderId ||
          existing.ownerEpoch != lease.ownerEpoch) {
        return const LeaseOperationResult(
          status: LeaseOperationStatus.busy,
          reason: 'leaseId is already bound to different ownership',
        );
      }
      if (existing.state != LeaseState.active) {
        return LeaseOperationResult(
          status: LeaseOperationStatus.illegal,
          reason: 'cannot reacquire a ${existing.state.name} lease',
        );
      }
    }
    final acquisition = await repository.acquireLease(lease);
    return LeaseOperationResult(
      status: switch (acquisition.status) {
        LeaseAcquisitionStatus.acquired => LeaseOperationStatus.success,
        LeaseAcquisitionStatus.busy => LeaseOperationStatus.busy,
        LeaseAcquisitionStatus.reconciliationRequired =>
          LeaseOperationStatus.busy,
        LeaseAcquisitionStatus.conflict => LeaseOperationStatus.illegal,
      },
      lease: acquisition.lease,
      acquisition: acquisition,
      reason: acquisition.reason,
    );
  }

  Future<LeaseOperationResult> check(
    LeaseId id, {
    required String holderId,
    required int ownerEpoch,
    required int nowMs,
  }) async {
    final lease = await repository.findLease(id);
    if (lease == null) {
      return const LeaseOperationResult(
        status: LeaseOperationStatus.notFound,
        reason: 'lease does not exist',
      );
    }
    if (!_current(lease, holderId, ownerEpoch)) {
      return const LeaseOperationResult(
        status: LeaseOperationStatus.staleEpoch,
        reason: 'lease holder or epoch does not match',
      );
    }
    if (lease.state != LeaseState.active) {
      return LeaseOperationResult(
        status: LeaseOperationStatus.illegal,
        lease: lease,
        reason: 'lease is ${lease.state.name}',
      );
    }
    if (lease.isExpired(nowMs)) {
      // Do not silently release. A clock cannot attest that an external action
      // stopped; transition to reconciling and keep the resource blocked.
      final reconciling = lease.copyWith(
        state: LeaseState.reconciling,
        renewedAt: nowMs,
        reconciliation: 'lease expired; old action stop is unconfirmed',
      );
      await repository.saveLease(reconciling);
      return LeaseOperationResult(
        status: LeaseOperationStatus.illegal,
        lease: reconciling,
        reason: 'lease expired; reconciliation required',
      );
    }
    return LeaseOperationResult(
      status: LeaseOperationStatus.success,
      lease: lease,
    );
  }

  Future<LeaseOperationResult> renew(
    LeaseId id, {
    required String holderId,
    required int ownerEpoch,
    required int nowMs,
    required int ttlMs,
  }) async {
    if (ttlMs <= 0) {
      return const LeaseOperationResult(
        status: LeaseOperationStatus.illegal,
        reason: 'lease ttl must be positive',
      );
    }
    final checked = await check(
      id,
      holderId: holderId,
      ownerEpoch: ownerEpoch,
      nowMs: nowMs,
    );
    if (checked.status != LeaseOperationStatus.success) return checked;
    final lease = checked.lease!;
    // Renewal is a field update on a live active lease, not an active -> active
    // state edge. Start from now rather than accumulating the old TTL.
    final renewed = lease.copyWith(expiresAt: nowMs + ttlMs, renewedAt: nowMs);
    await repository.saveLease(renewed);
    return LeaseOperationResult(
      status: LeaseOperationStatus.success,
      lease: renewed,
    );
  }

  /// Request revocation. Revocation withdraws admission authority immediately;
  /// the resource remains blocked until the executor confirms the old action
  /// stopped. Compensation is a new call/effect, never an implicit replay.
  Future<LeaseOperationResult> revoke(
    LeaseId id, {
    required String holderId,
    required int ownerEpoch,
    required int nowMs,
    required String reason,
  }) async {
    if (reason.trim().isEmpty) {
      return const LeaseOperationResult(
        status: LeaseOperationStatus.illegal,
        reason: 'revocation requires a reason',
      );
    }
    final lease = await repository.findLease(id);
    if (lease == null) {
      return const LeaseOperationResult(status: LeaseOperationStatus.notFound);
    }
    if (!_current(lease, holderId, ownerEpoch)) {
      return const LeaseOperationResult(
        status: LeaseOperationStatus.staleEpoch,
      );
    }
    if (!machine.isLegalLeaseTransition(lease.state, LeaseState.reconciling)) {
      return LeaseOperationResult(
        status: LeaseOperationStatus.illegal,
        lease: lease,
        reason: 'cannot revoke from ${lease.state.name}',
      );
    }
    final revoked = lease.copyWith(
      state: LeaseState.reconciling,
      renewedAt: nowMs,
      revocationReason: reason,
      reconciliation: 'revocation requested; awaiting stop confirmation',
    );
    await repository.saveLease(revoked);
    return LeaseOperationResult(
      status: LeaseOperationStatus.success,
      lease: revoked,
    );
  }

  /// Explicitly reconcile an expired/revoked lease. `stoppedConfirmed` is
  /// executor evidence; false keeps the blocker, true releases the resource.
  Future<LeaseOperationResult> reconcile(
    LeaseId id, {
    required String holderId,
    required int ownerEpoch,
    required int nowMs,
    required bool stoppedConfirmed,
    required String evidence,
  }) async {
    if (evidence.trim().isEmpty) {
      return const LeaseOperationResult(
        status: LeaseOperationStatus.illegal,
        reason: 'reconciliation requires evidence',
      );
    }
    final lease = await repository.findLease(id);
    if (lease == null) {
      return const LeaseOperationResult(status: LeaseOperationStatus.notFound);
    }
    if (!_current(lease, holderId, ownerEpoch)) {
      return const LeaseOperationResult(
        status: LeaseOperationStatus.staleEpoch,
      );
    }
    if (lease.state != LeaseState.reconciling &&
        lease.state != LeaseState.expired &&
        lease.state != LeaseState.active) {
      return LeaseOperationResult(
        status: LeaseOperationStatus.illegal,
        lease: lease,
        reason: 'cannot reconcile ${lease.state.name}',
      );
    }
    final nextState = stoppedConfirmed
        ? (lease.revocationReason.isEmpty
              ? LeaseState.released
              : LeaseState.revoked)
        : LeaseState.reconciling;
    if (!machine.isLegalLeaseTransition(lease.state, nextState)) {
      return LeaseOperationResult(
        status: LeaseOperationStatus.illegal,
        lease: lease,
        reason: 'illegal lease reconciliation edge',
      );
    }
    final reconciled = lease.copyWith(
      state: nextState,
      renewedAt: nowMs,
      releasedAt: stoppedConfirmed ? nowMs : null,
      reconciliation: evidence,
    );
    await repository.saveLease(reconciled);
    return LeaseOperationResult(
      status: LeaseOperationStatus.success,
      lease: reconciled,
      reason: stoppedConfirmed
          ? 'old action confirmed stopped'
          : 'old action still unconfirmed',
    );
  }

  Future<LeaseOperationResult> release(
    LeaseId id, {
    required String holderId,
    required int ownerEpoch,
    required int nowMs,
    required String evidence,
  }) => reconcile(
    id,
    holderId: holderId,
    ownerEpoch: ownerEpoch,
    nowMs: nowMs,
    stoppedConfirmed: true,
    evidence: evidence,
  );
}
