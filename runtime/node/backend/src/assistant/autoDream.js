/**
 * Auto-Dream — 4-phase memory consolidation for KAIROS assistant mode.
 *
 * Triggers automatically when:
 *   1. Time gate: >24h since last consolidation
 *   2. Session gate: ≥5 new log entries since last dream
 *
 * 4 Phases:
 *   Orient    → Survey existing memory directory
 *   Gather    → Collect recent logs and signals
 *   Consolidate → AI synthesizes and compresses memories
 *   Prune     → Remove stale, update index
 *
 * Ported from Claude Code's services/autoDream/autoDream.ts.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const {
  tryAcquireLock,
  releaseLock,
  rollbackLock,
  readLastConsolidatedAt,
} = require('./consolidationLock');
const { getRecentLogs, getLogFileCount } = require('./dailyLog');

// ── Configuration ──────────────────────────────────────────────────

const MIN_HOURS = 24;
const MIN_SESSIONS = 5;
const SESSION_SCAN_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes between scans

let _lastScanAt = 0;

// ── Lossless Archive ───────────────────────────────────────────────

/**
 * Move a memory file into the lossless archive instead of deleting it.
 *
 * The original content is preserved verbatim under
 * `<memDir>/archive/<timestamp>-<filename>` so a memory the model marks for
 * deletion (e.g. a contradicted fact) can always be recovered. A no-op if the
 * source file does not exist.
 *
 * @param {string} memDir - Memory directory root
 * @param {string} filename - Memory file to archive
 * @returns {string|null} Absolute archive path, or null if nothing was moved
 */
function _archiveMemoryFile(memDir, filename) {
  const filePath = path.join(memDir, filename);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    const archiveDir = path.join(memDir, 'archive');
    fs.mkdirSync(archiveDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(archiveDir, `${stamp}-${path.basename(filename)}`);
    fs.renameSync(filePath, dest);
    return dest;
  } catch {
    // Fallback: copy then unlink so the content is never lost on a cross-device
    // rename failure. If even the copy fails, leave the original in place.
    try {
      const archiveDir = path.join(memDir, 'archive');
      fs.mkdirSync(archiveDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const dest = path.join(archiveDir, `${stamp}-${path.basename(filename)}`);
      fs.copyFileSync(filePath, dest);
      fs.unlinkSync(filePath);
      return dest;
    } catch {
      return null;
    }
  }
}

// ── Dream summary append (append-only MEMORY.md contract) ───────────

// Header seeded when MEMORY.md does not exist yet. Kept identical to the shape
// already on disk so a freshly created index is indistinguishable from a
// hand-created one.
const MEMORY_INDEX_HEADER = '# 记忆索引\n> 本文件由记忆系统自动维护，记录所有持久化记忆的索引。\n## 记忆列表';

/** Matches the machine-owned dream summary heading inside an index text. */
const DREAM_SUMMARY_HEADING_RE = /^#{1,6}\s*Auto-Dream Summary\b.*$/im;

/**
 * Pull the dream summary section out of an AI-produced index payload.
 *
 * The consolidation prompt asks the model for `indexUpdates`, and that payload
 * may be a whole MEMORY.md. Only the `## Auto-Dream Summary …` section of it is
 * machine-owned. The `- [Title](file.md)` pointer lines are a *derived* index:
 * they are deterministically rebuildable from the memory files themselves by
 * memdir.updateMemoryIndex, so they are deliberately NOT copied over — copying
 * them is what used to turn this write into a whole-file replacement.
 *
 * @param {string} text - Raw `indexUpdates` payload
 * @returns {string|null} Heading + body, trimmed; null when no such section
 */
function _extractDreamSummarySection(text) {
  const raw = String(text || '');
  const match = raw.match(DREAM_SUMMARY_HEADING_RE);
  if (!match) {
    return null;
  }
  const rest = raw.slice(match.index + match[0].length);
  // The section ends at the next heading so a sibling section never leaks in.
  const nextHeading = rest.search(/\n#{1,6}\s/);
  const body = nextHeading === -1 ? rest : rest.slice(0, nextHeading);
  // `body` keeps the newline that terminated the heading line, so it is
  // concatenated as-is — inserting another one would double the blank line.
  return `${match[0].trim()}${body}`.trim();
}

/**
 * Build the section to append: the model's own summary when it supplied one,
 * otherwise a deterministic fallback carrying the date, its `summary` text and
 * the number of memory files it touched.
 *
 * @param {string} indexUpdates - Raw `indexUpdates` payload
 * @param {string} summary - The model's `summary` field
 * @param {Array} memories - The memory changes the model asked for
 * @returns {string}
 */
function _buildDreamSummarySection(indexUpdates, summary, memories) {
  const extracted = _extractDreamSummarySection(indexUpdates);
  if (extracted) {
    return extracted;
  }
  const date = new Date().toISOString().split('T')[0];
  const lines = [`## Auto-Dream Summary (${date})`, ''];
  const text = String(summary || '').trim();
  if (text) {
    lines.push(text, '');
  }
  lines.push(`${Array.isArray(memories) ? memories.length : 0} memory file(s) reviewed.`, '');
  return lines.join('\n').trim();
}

/**
 * Append the dream summary section to MEMORY.md. This NEVER rewrites the file.
 *
 * Why a whole-file replacement is forbidden: MEMORY.md's own first line says it
 * is maintained by the memory system, yet people hand-edit the L1 pointer lines
 * in it anyway. Overwriting it with the model's `indexUpdates` silently dropped
 * every line the model did not happen to reproduce — no backup, no warning, the
 * hand-written context simply gone on the next dream. MEMORY.md is therefore
 * treated as a deterministically rebuildable derived index that humans may
 * annotate: the only machine-owned delta is the dated dream summary section,
 * and it is only ever appended.
 *
 * Growth is bounded by construction — one section per consolidation date, and
 * memdir.truncateEntrypoint warns once the entrypoint caps are exceeded.
 *
 * @param {string} indexPath - Absolute path to MEMORY.md
 * @param {string} section - Section text to append
 * @returns {{ appended: boolean, reason: string }}
 */
function _appendDreamSummary(indexPath, section) {
  const block = String(section || '').trim();
  if (!block) {
    return { appended: false, reason: 'empty-section' };
  }

  let existing = '';
  try {
    existing = fs.readFileSync(indexPath, 'utf-8');
  } catch {
    /* no index yet — it is created by this append */
  }

  // Idempotence: the section is keyed by its heading line, which carries the
  // consolidation date, so re-running the same dream (or a retry after a
  // partial failure) is a no-op instead of stacking duplicate sections.
  const heading = block.split('\n')[0].trim();
  if (existing.includes(heading)) {
    return { appended: false, reason: 'already-appended' };
  }

  const prefix = existing === '' ? `${MEMORY_INDEX_HEADER}\n\n` : existing.endsWith('\n') ? '\n' : '\n\n';
  fs.appendFileSync(indexPath, `${prefix}${block}\n`, 'utf-8');
  return { appended: true, reason: 'appended' };
}

// ── Gate Check ─────────────────────────────────────────────────────

/**
 * Check if auto-dream should run.
 * @returns {{ needed: boolean, reason: string }}
 */
function shouldDream() {
  // Feature gate
  try {
    const { isEnabled } = require('../services/featureFlags');
    if (!isEnabled('assistant')) {
      return { needed: false, reason: '助手功能已关闭' };
    }
  } catch {
    /* no feature flags, continue */
  }

  // Throttle scans
  const now = Date.now();
  if (now - _lastScanAt < SESSION_SCAN_INTERVAL_MS) {
    return { needed: false, reason: '扫描节流中' };
  }
  _lastScanAt = now;

  // Time gate
  const lastConsolidated = readLastConsolidatedAt();
  const hoursSince = (now - lastConsolidated) / (1000 * 60 * 60);
  if (hoursSince < MIN_HOURS) {
    return {
      needed: false,
      reason: `距上次整理仅 ${hoursSince.toFixed(1)} 小时（需 ${MIN_HOURS} 小时）`,
    };
  }

  // Session gate (approximate: count recent log entries)
  const recentLogs = getRecentLogs(7);
  const recentCount = recentLogs.length;
  if (recentCount < MIN_SESSIONS) {
    return { needed: false, reason: `近期仅有 ${recentCount} 条会话（需 ${MIN_SESSIONS} 条）` };
  }

  return { needed: true, reason: `已过 ${hoursSince.toFixed(0)} 小时，共 ${recentCount} 条会话` };
}

// ── Dream Execution ────────────────────────────────────────────────

/**
 * Run the 4-phase dream consolidation.
 * @param {object} aiModule - The AI module with chat() function
 * @returns {Promise<{success: boolean, phases: string[], filesCreated: string[], error?: string}>}
 */
async function runDream(aiModule) {
  const { getMemoryDataDir } = require('../utils/dataHome');
  const memDir = getMemoryDataDir();
  const phases = [];
  const filesCreated = [];

  // Acquire lock
  const lock = tryAcquireLock();
  if (!lock.acquired) {
    return {
      success: false,
      phases: [],
      filesCreated: [],
      error: `Blocked by PID ${lock.blockedBy}`,
    };
  }

  try {
    // Phase 1: Orient — survey existing memory
    phases.push('orient');
    const existingFiles = [];
    try {
      // Enumerate through memdir's collector instead of a flat readdirSync here.
      // Since BP2 a memory may live one level down under user/ feedback/
      // project/ reference/, and the old root-only scan made every tiered memory
      // invisible to consolidation — it could never be merged, pruned or
      // archived. The bounded walk (memory root + one level of the four tier
      // subdirs, never .archive/ or logs/) lives in memdir._collectMemoryFiles
      // and is surfaced by listMemories(); reimplementing it here would fork a
      // second, drifting copy of the recall surface.
      const memdir = require('../memdir/memdir');
      for (const entry of memdir.listMemories()) {
        const { body } = memdir.readMemory(entry.filename);
        existingFiles.push({ name: entry.filename, preview: body.slice(0, 200) });
      }
    } catch {
      /* empty memory dir */
    }

    let memoryIndex = '';
    const indexPath = path.join(memDir, 'MEMORY.md');
    try {
      memoryIndex = fs.readFileSync(indexPath, 'utf-8');
    } catch {
      /* no index */
    }

    // Phase 2: Gather — collect recent signals
    phases.push('gather');
    const recentLogs = getRecentLogs(7);
    const logSummary = recentLogs
      .map((l) => `### ${l.date}\n${l.content.slice(0, 500)}`)
      .join('\n\n');

    // Phase 3: Consolidate — AI synthesis
    phases.push('consolidate');
    const consolidatePrompt = `You are a memory consolidation agent performing automatic dream consolidation.

## Current Memory Index
${memoryIndex || '(empty)'}

## Existing Memory Files (${existingFiles.length})
${existingFiles.map((f) => `- ${f.name}: ${f.preview}`).join('\n')}

## Recent Activity Logs
${logSummary || '(no recent logs)'}

## Instructions

1. Identify key themes, decisions, and patterns from recent activity
2. Create or update memory files to capture important persistent knowledge
3. Merge related memories to reduce redundancy
4. Convert relative dates to absolute dates
5. Delete contradicted facts

Output a JSON object with:
- "memories": [{ "filename": "topic.md", "content": "markdown content", "action": "create|update|delete" }]
- "indexUpdates": "optional MEMORY.md content that contains a '## Auto-Dream Summary' section (append-only: only that section is appended, MEMORY.md is never replaced)"
- "summary": "brief description of what was consolidated"

Respond ONLY with valid JSON.`;

    let result;
    try {
      if (aiModule && aiModule.chat) {
        const resp = await aiModule.chat(consolidatePrompt, { _isFollowUp: true, effort: 'high' });
        result = resp.reply || resp.text || '';
      } else {
        // No AI available — generate a simple summary
        const summary = `## Auto-Dream Summary (${new Date().toISOString().split('T')[0]})\n\n${recentLogs.length} days of activity reviewed.\n`;
        const summaryFile = `dream_${Date.now()}.md`;
        fs.writeFileSync(path.join(memDir, summaryFile), summary, 'utf-8');
        filesCreated.push(summaryFile);
        phases.push('prune');
        releaseLock();
        return { success: true, phases, filesCreated };
      }
    } catch (err) {
      phases.push('error');
      rollbackLock(lock.priorMtime);
      return {
        success: false,
        phases,
        filesCreated: [],
        error: `AI consolidation failed: ${err.message}`,
      };
    }

    // Parse AI response and apply changes
    try {
      // Extract JSON from response (may be wrapped in ```json blocks)
      const jsonMatch = result.match(/```json\s*([\s\S]*?)```/) || result.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[1] || jsonMatch[0]);

        // Apply memory changes
        if (parsed.memories && Array.isArray(parsed.memories)) {
          for (const mem of parsed.memories) {
            const filePath = path.join(memDir, mem.filename);
            if (mem.action === 'delete') {
              // Lossless forget: move the file into the archive rather than
              // physically deleting it, so a consolidated/contradicted memory
              // can always be recovered.
              _archiveMemoryFile(memDir, mem.filename);
            } else {
              fs.writeFileSync(filePath, mem.content, 'utf-8');
              filesCreated.push(mem.filename);
            }
          }
        }

        // Update index — APPEND ONLY. `indexUpdates` used to be written straight
        // over MEMORY.md, which is forbidden: see _appendDreamSummary for why a
        // whole-file replacement destroys hand-written L1 lines. Only the dated
        // dream summary section is appended; pointer lines are derived data that
        // memdir.updateMemoryIndex rebuilds from the memory files themselves.
        if (parsed.indexUpdates) {
          _appendDreamSummary(
            indexPath,
            _buildDreamSummarySection(parsed.indexUpdates, parsed.summary, parsed.memories)
          );
        }
      }
    } catch {
      /* JSON parse failed, skip file changes */
    }

    // Phase 4: Prune — cleanup
    phases.push('prune');

    releaseLock();
    return { success: true, phases, filesCreated };
  } catch (err) {
    rollbackLock(lock.priorMtime);
    return { success: false, phases, filesCreated: [], error: err.message };
  }
}

module.exports = { shouldDream, runDream };
