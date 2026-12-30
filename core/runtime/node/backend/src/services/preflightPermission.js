/**
 * Preflight Permission — batch tool approval before execution starts.
 *
 * Scans all tools a task needs, checks which require approval,
 * and presents a single grouped permission dialog instead of
 * interrupting per-tool during execution.
 *
 * Usage:
 *   const { runPreflight } = require('./preflightPermission');
 *   const { approved, denied } = await runPreflight(toolCalls);
 */

// ── Main Preflight Check ──────────────────────────────────────────

/**
 * Run preflight permission check on a set of tool calls.
 *
 * @param {Array<{name: string, params?: object}>} toolCalls - Parsed tool calls
 * @param {object} [options]
 * @param {boolean} [options.silent=false] - Skip interactive prompt (for testing)
 * @param {Function} [options.onControlRequest] - Ink/host interactive channel.
 *   When present, the classic raw-mode batch dialog is skipped entirely (it calls
 *   stdin.setRawMode(false) and corrupts the Ink TUI into cooked mode). Per-tool
 *   approval is instead handled by the Ink-routed requestPermission as each tool
 *   executes, so no batch decision is pre-resolved here.
 * @returns {Promise<{approved: Set<string>, denied: Set<string>}>}
 */
async function runPreflight(toolCalls, options = {}) {
  const approved = new Set();
  const denied = new Set();
  const needsApproval = [];

  // Collaboration batch proposal. This path never writes the legacy tool-name
  // preflight context: the broker issues action-bound grants and executeTool
  // revalidates them through the canonical permission pipeline.
  if (options.collaboration && options.collaboration.enabled) {
    const { planPreflight } = require('./tool/loop/interaction');
    let assessRisk = null;
    try { assessRisk = require('./tool/toolCalling').assessCollaborationRisk; } catch { /* conservative fallback */ }
    const proposal = planPreflight(toolCalls, { ...options.collaboration, assessRisk });
    if (!proposal || !proposal.interactive || !options.broker || typeof options.onControlRequest !== 'function') {
      return { approved, denied, collaboration: true };
    }
    const request = proposal.request;
    const subject = request.subject || {};
    const binding = {
      tool: '_batch',
      target: (request.binding && request.binding.target) || subject.target,
      argsDigest: (request.binding && request.binding.argsDigest) || subject.argsDigest,
      risk: (request.binding && request.binding.risk) || subject.risk,
      workspaceRoot: (request.binding && request.binding.workspaceRoot) || options.collaboration.workspaceRoot,
      cwd: (request.binding && request.binding.cwd) || options.collaboration.cwd,
      policyVersion: (request.binding && request.binding.policyVersion) || options.collaboration.policyVersion,
      redlines: [],
      taskId: options.collaboration.taskId,
      runId: options.collaboration.runId,
      callId: options.collaboration.callId,
    };
    const owner = {
      userId: options.collaboration.userId,
      sessionId: options.collaboration.sessionId,
      runId: options.collaboration.runId,
      taskId: options.collaboration.taskId,
    };
    const result = await options.broker.runWithContext(options.collaboration, async () => {
      const registered = options.broker.register({ request, binding, itemBindings: proposal.itemBindings, owner });
      if (typeof options.onCollaborationEvent === 'function') {
        options.onCollaborationEvent(require('./tool/loop/collaborationEvents').interactionRequested(request));
      }
      let wireRequest = request;
      try {
        const codec = require('@khy/core');
        wireRequest = options.collaboration.wireVersion === 2 && typeof codec.CollaborationRequestV2Schema?.parse === 'function'
          ? codec.CollaborationRequestV2Schema.parse(request)
          : typeof codec.encodeLegacyRequestV2 === 'function'
            ? codec.encodeLegacyRequestV2(request)
            : codec.encodeLegacyRequest(request);
      } catch {
        /* canonical request is accepted by newer hosts */
      }
      const response = await options.onControlRequest(wireRequest);
      options.broker.resolve(request.requestId, response, owner);
      return registered.promise;
    });
    const allowedItems = new Set(
      Array.isArray(result.itemDecisions)
        ? result.itemDecisions.filter((entry) => entry.decision === 'allow').map((entry) => entry.itemId)
        : []
    );
    for (const item of request.items || []) {
      const allowed = result.decision === 'allow' && (!allowedItems.size || allowedItems.has(item.itemId));
      (allowed ? approved : denied).add(item.callId);
    }
    const bindings = new Map(proposal.entries.map((entry) => [entry.call.id || entry.call.callId || entry.assessment.context.callId, entry.binding]));
    return { approved, denied, bindings, collaboration: true, result };
  }

  // Ink/host channel present → defer to per-tool interactive approval (ink
  // PermissionsPrompt) and never run the classic raw-mode batch dialog.
  if (typeof options.onControlRequest === 'function') {
    return { approved, denied };
  }

  // Deduplicate tool names
  const uniqueTools = new Map();
  for (const call of toolCalls) {
    if (call.legacy || call.name === '_legacy_cmd') {
      continue;
    }
    if (!uniqueTools.has(call.name)) {
      uniqueTools.set(call.name, call);
    }
  }

  // Check each tool against permission store
  let permStore;
  try {
    permStore = require('./permissionStore');
  } catch {
    permStore = null;
  }

  let toolCalling;
  try {
    toolCalling = require('./toolCalling');
  } catch {
    toolCalling = null;
  }

  for (const [name] of uniqueTools) {
    // Check if already approved
    let alreadyApproved = false;

    // Check permission store
    if (permStore) {
      let risk = 'medium';
      let isReadOnly = false;
      try {
        const registry = require('../tools');
        const regTool = registry.get(name);
        if (regTool) {
          risk = regTool.risk || 'medium';
          isReadOnly = typeof regTool.isReadOnly === 'function' ? regTool.isReadOnly({}) : false;
        }
      } catch {
        /* registry not available */
      }

      const decision = permStore.check(name, {}, { risk, isReadOnly });
      if (decision === 'allow') {
        alreadyApproved = true;
      } else if (decision === 'deny') {
        denied.add(name);
        continue;
      }
    }

    // Check toolCalling's isApproved / dangerousMode / safe-risk
    if (!alreadyApproved && toolCalling) {
      if (toolCalling.isDangerousMode()) {
        alreadyApproved = true;
      } else if (toolCalling.isApproved(name)) {
        alreadyApproved = true;
      } else {
        // Check if tool is safe risk (auto-approve)
        const tools = toolCalling.listTools ? toolCalling.listTools() : [];
        const toolDef = tools.find((t) => t.name === name);
        if (toolDef && toolDef.risk === 'safe') {
          alreadyApproved = true;
        }
      }
    }

    if (alreadyApproved) {
      approved.add(name);
    } else {
      // Gather info for batch prompt
      let description = '';
      let risk = 'medium';
      try {
        const registry = require('../tools');
        const regTool = registry.get(name);
        if (regTool) {
          description = regTool.description || '';
          risk = regTool.risk || 'medium';
        }
      } catch {
        /* fallback */
      }

      if (!description && toolCalling) {
        const tools = toolCalling.listTools ? toolCalling.listTools() : [];
        const toolDef = tools.find((t) => t.name === name);
        if (toolDef) {
          description = toolDef.description || '';
          risk = toolDef.risk || 'medium';
        }
      }

      needsApproval.push({ name, risk, description });
    }
  }

  // If nothing needs approval, return early
  if (needsApproval.length === 0) {
    return { approved, denied };
  }

  // Silent mode (for testing or non-interactive contexts)
  if (options.silent) {
    for (const t of needsApproval) {
      denied.add(t.name);
    }
    return { approved, denied };
  }

  // Show batch approval dialog
  let dialogResult;
  try {
    // Dependency inversion (DESIGN-ARCH-057): batch dialog provided by
    // cli/ui/permissionDialog via permissionPromptPort, not required from the
    // service layer. Null when headless → caught below → deny all for safety.
    const _prompter = require('./permissionPromptPort').getPermissionPrompter();
    const formatBatchPermissionDialog = _prompter && _prompter.promptBatch;
    if (!formatBatchPermissionDialog) {
      throw new Error('no interactive prompter registered');
    }
    dialogResult = await formatBatchPermissionDialog(needsApproval);
  } catch {
    // Dialog not available — deny all for safety
    for (const t of needsApproval) {
      denied.add(t.name);
    }
    return { approved, denied };
  }

  if (dialogResult.decision === 'approve-all') {
    // Approve all for this run only
    for (const t of needsApproval) {
      approved.add(t.name);
    }
  } else if (dialogResult.decision === 'approve-all-always') {
    // Approve all permanently
    for (const t of needsApproval) {
      approved.add(t.name);
      if (permStore) {
        try {
          permStore.approve(t.name, 'forever');
        } catch {
          /* best effort */
        }
      }
    }
  } else {
    // deny-all
    for (const t of needsApproval) {
      denied.add(t.name);
      if (permStore) {
        try {
          permStore.deny(t.name, 'session');
        } catch {
          /* best effort */
        }
      }
    }
  }

  return { approved, denied };
}

// ── Exports ────────────────────────────────────────────────────────

module.exports = {
  runPreflight,
};
