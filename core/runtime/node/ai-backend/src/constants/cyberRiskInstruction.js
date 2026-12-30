'use strict';

/**
 * Security instruction for responsible AI tool use.
 * Ported from Claude Code's cyberRiskInstruction.ts architecture.
 *
 * Twin of core/runtime/node/backend/src/constants/cyberRiskInstruction.js — keep the
 * text byte-identical. When the backend copy changes, update this file in the
 * same batch; the drift is caught by test/cyberRiskInstruction.wiring.test.js.
 * Deliberately a copy, not a require: ai-backend has no guaranteed runtime reach
 * into backend/src (the only existing cross-package require is lazy + fail-soft),
 * and a hard edge would add a new cross-layer-require finding to the layout debt.
 */
const CYBER_RISK_INSTRUCTION =
  'IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. ' +
  'Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. ' +
  'Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: ' +
  'pentesting engagements, CTF competitions, security research, or defensive use cases.';

module.exports = { CYBER_RISK_INSTRUCTION };
