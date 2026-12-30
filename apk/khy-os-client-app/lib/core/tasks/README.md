# P2 task runtime core

This directory is a testable foundation for the ARCH-232 unified mobile task
runtime. It is not wired into `AgentLoop`, `ToolEngine`, the existing B+
`ApprovalGatedToolEngine`, Android services, or UI entry points. Adding those
connections is a later slice.

## Ownership and storage authority

- `ConversationDB` remains the sole authority for conversation messages. A
  `TaskRecord` references `sessionId`; task tables do not duplicate message
  bodies. Tool raw arguments are not stored either: `CallRecord` and approvals
  carry an arguments digest.
- `SqliteTaskRepository` is the authority for task, run, call, effect,
  checkpoint, lease, approval and inbox state. Mandatory writes throw on
  failure; they must not be converted into best-effort UI mirrors.
- `TrajectoryStore` and `AuditLog` remain evidence projections, not state
  authorities. `task_projection.dart` returns DTOs only and writes nothing.
- Each task has `ownerId` and `ownerEpoch`. Route is delivery information, not
  identity or authorization. The P2 execution context accepts only
  `local_agent`; remote/Amoo/WeChat/script/plugin execution needs adapters.
- `saveCallWithEffect` commits the call and `may_have_occurred` boundary in one
  transaction before dispatch. A later adapter must use it for external
  effects. `acquireLease` performs atomic resource-key admission.

## State and safety contracts

Execution state and business verdict are separate. Settling requires an
explicit `done`, `partial`, `failed` or `unknown` verdict. Max-step exhaustion,
stream closure and process death never imply `done`. Unresolved calls/effects
block `done` and `partial`. Unknown recovered state can settle only as
`unknown`.

There is no exactly-once external-effect promise. Lost receipts enter
`outcome_uncertain`/`reconciling`; external actions are never blindly replayed.
Compensation is a new action requiring its own call, authorization and effect
record.

The inbox dedupes by `eventId` plus canonical content. Reuse with changed
content or target is a conflict. The ack is written in the same transaction as
the envelope and becomes observable only after commit. An untargeted prompt is
bound to a task at admission without rewriting its original canonical bytes.

Cancellation distinguishes requested, confirmed and unknown. A lease expiry
withdraws admission authority but does not prove that the old action stopped;
the resource remains blocked until explicit reconciliation evidence arrives.

Approvals bind task/run/call/tool/arguments digest/target/policy version and
expiry. Redemption is atomic and one-time. Changed bindings, expiry and replay
fail closed. The existing memory-only `ApprovalGate` is not used as a durable
store, and ARCH-216's B+ decorator is unchanged.

## Cross-store atomicity limitation

SQLite transactions cover only this repository's tables. Conversation writes,
inbox transport delivery, trajectory/audit files, native bridges and external
systems do not participate in those transactions. Therefore:

1. Commit task/inbox state before acknowledging a transport event.
2. Persist the call/effect boundary before external dispatch.
3. Reconcile uncertain external outcomes from receipts or explicit evidence.
4. Project trajectory/audit records idempotently after task commits; a missing
   projection is recoverable, but a missing task/effect write is not.

This slice does not claim crash-safe exactly-once delivery across those stores.

## Non-goals

No Flutter UI, Android dependencies, model loop, tool registry changes,
background-display work, remote owner handoff, automatic external replay, or
production entry-point wiring. `TaskEvent.sequence` is carried and projected;
the transport adapter is still responsible for assigning monotonic per-owner
sequences.

## Tests

Tests live in `test/tasks/` and use `flutter_test` with an in-memory
`TaskRepository`. They cover transition legality/verdict separation, codecs and
unknown defaults, inbox dedupe/conflict/routes/binding, lease exclusion and
expiry reconciliation, cancellation confirmation, one-time approvals, and
projections that refuse to invent `done`.

Flutter/Dart SDK availability must be checked before running:

```sh
flutter test test/tasks/
```
