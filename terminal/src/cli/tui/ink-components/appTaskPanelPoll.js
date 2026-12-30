'use strict';

const { _readMergedTaskLines } = require('./appHostHelpers');

// ── T-047 项②:任务面板版本化拉取（门控 KHY_TASK_PANEL_VERSIONED_POLL 默认开）─────────
//
// 背景:_readMergedTaskLines() 每个 heartbeat(1s)都重扫 _taskStore(snapshot→list→
// statSync + readdir,实测占一帧 45%),而任务状态在绝大多数帧里根本没变。appHostHelpers
// 的 250ms TTL memo 把扫盘率压到 ≤4/s,但按**时间窗**粗粒度缓存:写入后最多迟钝 250ms,
// 且窗口内每次渲染仍要跑一遍 snapshot 字符串构建 + merge 解析。
//
// 本刀换成**版本号**精确失效:_taskStore.snapshotVersion() 是写入时自增的内存计数器,
// 计划侧(taskPanelState)用一份 cheap 签名覆盖(updateTask 原地改状态,引用不变)。
//  - 版本 + 签名都不变且未过新鲜度窗 → 直接复用上帧 lines(零扫盘、零合并);
//  - 任一变化 → 本函数**自己扫**(不经 appHostHelpers 的 TTL memo——那层会在版本已变时
//    仍旧吐旧行,把「写入下一帧立即可见」拖成永久陈旧),保证同进程写入即时反映;
//  - 版本不变但过了新鲜度窗 → 照旧全量读一次:另一进程直写 large_task_runtime.json
//    (Web 看板)不 bump 我们的版本号,靠这个窗兜底(≤ taskSnapshotTtlMs 反映),
//    与今日行为一致,不引入新的永久陈旧面。
// 门控关 / 旧 store 无 snapshotVersion → 直接走 _readMergedTaskLines()(逐字节回退今日)。
//
// ⚠ 缓存是模块级单槽:TUI 全局只有一个 App / 一个任务面板,任务状态是进程级单例,
// 与 taskLinesMemo 的单槽假设同族。
let _taskPollCache = null; // { storeVersion, planSig, at, lines }

function _taskPanelVersionedPollEnabled(env) {
  const flag = String((env && env.KHY_TASK_PANEL_VERSIONED_POLL) || '')
    .trim()
    .toLowerCase();
  return !(flag === '0' || flag === 'false' || flag === 'off' || flag === 'no');
}

/** 新鲜度窗(ms):复用 perfTunables 的 taskSnapshotTtlMs(SSOT),取不到回落 250。 */
function _taskPollTtlMs(env) {
  try {
    const tunables = require('../perfTunables');
    if (tunables && typeof tunables.taskSnapshotTtlMs === 'function') {
      const n = Number(tunables.taskSnapshotTtlMs(env));
      if (Number.isFinite(n) && n >= 0) {
        return n;
      }
    }
  } catch {
    /* 叶子不可用 → 回落默认 */
  }
  return 250;
}

/**
 * 计划侧 cheap 签名:无计划 → 'n';否则 长度 + 逐条 status。
 * taskPanelState.updateTask 原地改状态(数组引用不变),故必须展开 status;
 * description 仅在 setTasks 换数组时变,签名不覆盖它——计划步骤文案在执行期不动。
 * @param {Array<{description:string,status:string}>|null} planTasks
 * @returns {string}
 */
function _planTasksSignature(planTasks) {
  if (!Array.isArray(planTasks) || planTasks.length === 0) {
    return 'n';
  }
  return `${planTasks.length}:${planTasks.map((t) => (t && t.status) || '').join(',')}`;
}

/**
 * 版本化拉取:见上方块注释。输出与 _readMergedTaskLines() 逐字节一致
 * (mergeTaskLines 是同一纯函数;taskLinesMemo 只是它的记忆层,绕过不改变值)。
 * @returns {string[]}
 */
function _readMergedTaskLinesPolled() {
  try {
    if (process.env.KHY_TASK_PANEL === '0') {
      return [];
    }
    if (!_taskPanelVersionedPollEnabled(process.env)) {
      return _readMergedTaskLines();
    }
    const taskStore = require('../../../../../core/runtime/node/backend/src/tools/_taskStore');
    const version =
      taskStore && typeof taskStore.snapshotVersion === 'function'
        ? taskStore.snapshotVersion()
        : null;
    if (!Number.isFinite(version)) {
      return _readMergedTaskLines(); // 旧 store 无版本号 → 逐字节回退今日
    }
    const _planOn = process.env.KHY_PLAN_TASK_PANEL !== '0';
    let planTasks = null;
    if (_planOn) {
      const panelState = require('../../../../../core/runtime/node/backend/src/services/taskPanelState');
      planTasks =
        panelState && typeof panelState.getTasks === 'function'
          ? panelState.getTasks()
          : null;
    }
    const planSig = _planTasksSignature(planTasks);
    const now = Date.now();
    if (
      _taskPollCache &&
      _taskPollCache.storeVersion === version &&
      _taskPollCache.planSig === planSig &&
      now - _taskPollCache.at < _taskPollTtlMs(process.env)
    ) {
      return _taskPollCache.lines;
    }
    const snap = typeof taskStore.snapshot === 'function' ? taskStore.snapshot() : '';
    const { mergeTaskLines } = require('./taskPanelLines');
    const lines = mergeTaskLines(snap, planTasks);
    _taskPollCache = { storeVersion: version, planSig, at: now, lines };
    return lines;
  } catch {
    return [];
  }
}


function _resetTaskPollCacheForTest() {
  _taskPollCache = null;
}

module.exports = {
  _readMergedTaskLinesPolled,
  _resetTaskPollCacheForTest,
};
