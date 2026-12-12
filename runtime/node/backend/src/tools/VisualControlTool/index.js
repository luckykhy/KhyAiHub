'use strict';

/**
 * VisualControlTool — 视觉操控能力的只读发现面（T-V1）。
 *
 * 只做两件事：catalog（三条执行线的可用性与门态）与 status（本 owner 的视觉任务
 * 日志）。**故意没有 verify / run / click / type**：本工具必须是只读面，且
 * `isReadOnly(input)` 按动作返回——未知动作既不受「只读自动放行」保护，也不会
 * 被执行。验收与操控只由已审批的执行线（ComputerUse / PhoneGuiAgent / WebBrowser
 * + guiEval）调用，见 visualControl/acceptance.js（T-V2）。
 */

const { BaseTool } = require('../_baseTool');

const ACTIONS = ['catalog', 'status'];

function ownerKey(context) {
  const userId = context?.traceContext?.userId || context?.userId || 'local';
  const sessionId = context?.traceContext?.sessionId || context?.sessionId || 'no-session';
  return `${userId}:${sessionId}`;
}

function resolveDeps() {
  const deps = {};
  try {
    const { DesktopController } = require('../../services/domain/desktop/desktopControl');
    deps.desktopController = new DesktopController({});
  } catch {
    /* 桌面线不可用时 catalog 降级该线 */
  }
  try {
    deps.browserSession = require('../../services/domain/desktop/browser/session');
  } catch {
    /* 浏览器线降级 */
  }
  try {
    deps.gelabConfig = require('../../services/domain/network/phone/gelab/gelabConfig');
  } catch {
    /* 手机线降级 */
  }
  try {
    deps.phoneBridge = require('../../services/domain/network/phone/phoneBridgeConfig');
  } catch {
    /* serial 提示降级 */
  }
  return deps;
}

function readJournal(context) {
  try {
    const journal = require('../../services/domain/visualControl/taskJournal');
    return journal.listForOwner(ownerKey(context));
  } catch {
    return { tasks: [], note: '任务日志未接线（visualControl/taskJournal）' };
  }
}

class VisualControlTool extends BaseTool {
  static toolName = 'VisualControl';
  static category = 'system';
  static risk = 'low';
  static aliases = ['visual_control', '视觉能力', '视觉操控目录'];
  static searchHint = '只读发现视觉操控能力（桌面/浏览器/手机）与本人视觉任务状态；不能看屏幕、点击或输入';
  static shouldDefer = true;
  static maxResultSizeChars = 12000;

  isReadOnly(input) {
    return input?.action === 'catalog' || input?.action === 'status';
  }

  isConcurrencySafe() {
    return true;
  }

  isDestructive() {
    return false;
  }

  prompt() {
    return '- Read-only discovery for visual control: catalog lists desktop/browser/phone lines, gate mode and available tools; status lists this owner\'s visual tasks.\n'
      + '- This tool cannot see the screen, click, type or verify. Use ComputerUse/DesktopControl (desktop), WebBrowser (browser) or PhoneGuiAgent (phone) for actual control; acceptance is invoked by those approved lines.';
  }

  get inputSchema() {
    return {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ACTIONS,
          example: 'catalog',
          description: 'catalog = capability catalog; status = my visual task journal. Example: "catalog".',
        },
        taskId: {
          type: 'string',
          maxLength: 128,
          description: 'Optional task id filter for status. Example: "vn-1".',
        },
      },
      required: ['action'],
    };
  }

  getActivityDescription(input) {
    return `视觉能力目录:${input?.action || 'catalog'}`;
  }

  async execute(params = {}, context = {}) {
    const action = params.action || 'catalog';
    if (!ACTIONS.includes(action)) {
      return { success: false, error: `未知 action:${action}；可用：${ACTIONS.join(' / ')}` };
    }
    if (action === 'catalog') {
      try {
        const { buildCatalog } = require('../../services/domain/visualControl/catalog');
        const catalog = buildCatalog(resolveDeps());
        return { success: true, action, catalog };
      } catch (err) {
        return {
          success: false,
          action,
          error: `能力目录构建失败：${(err && err.message) || String(err)}`,
          hint: '单线探测失败不应到达这里；若出现请检查 catalog.js 的注入面。',
        };
      }
    }
    const journal = readJournal(context);
    const tasks = Array.isArray(journal.tasks)
      ? journal.tasks.filter((t) => !params.taskId || t.taskId === params.taskId)
      : [];
    return {
      success: true,
      action,
      owner: ownerKey(context),
      tasks,
      ...(journal.note ? { note: journal.note } : {}),
    };
  }
}

module.exports = VisualControlTool;
