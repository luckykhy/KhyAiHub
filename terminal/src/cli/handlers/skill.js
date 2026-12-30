/**
 * skill.js — Skill lifecycle management and execution
 *
 * Manages the full skill lifecycle: install, search, run, learn,
 * and uninstall. Supports built-in skills, remote registry, and
 * user-learned workflow/package skills.
 *
 * @module handlers/skill
 */
'use strict';

// ── Imports ──

const { MANIFEST_EXPORT_KEY } = require('../commandManifest');
const chalk = require('chalk').default || require('chalk');

const { printSuccess, printError, printInfo, printTable, withSpinner } = require('../formatters');

async function handleSkillCommand(subCommand, args, options) {
  switch (subCommand) {
    case 'list':
      await handleSkillList(options);
      break;
    case 'install':
      await handleSkillInstall(args[0]);
      break;
    case 'add':
      await handleSkillAdd(args[0], options);
      break;
    case 'uninstall':
      await handleSkillUninstall(args[0]);
      break;
    case 'search':
      await handleSkillSearch(args.join(' '));
      break;
    case 'run':
      await handleSkillRun(args[0], args.slice(1), options);
      break;
    case 'learn':
      await handleSkillLearn(args, options);
      break;
    case 'learned':
      await handleSkillLearned();
      break;
    case 'journey':
      await handleSkillJourney();
      break;
    case 'forget':
      await handleSkillForget(args[0]);
      break;
    case 'suggest':
      await handleSkillSuggest();
      break;
    case 'stats':
      await handleSkillStats();
      break;
    case 'curator':
      await handleSkillCurator(args, options);
      break;
    case 'pin':
      await handleSkillPin(args[0]);
      break;
    case 'unpin':
      await handleSkillUnpin(args[0]);
      break;
    case 'archive':
      await handleSkillArchive(args[0]);
      break;
    case 'restore':
      await handleSkillRestore(args[0]);
      break;
    case 'sync':
      await handleSkillSync(options);
      break;
    case 'restore-builtin':
      await handleSkillRestoreBuiltin(args[0]);
      break;
    case 'enable':
      await handleSkillEnable(args[0], true);
      break;
    case 'disable':
      await handleSkillEnable(args[0], false);
      break;
    case 'import':
      await handleSkillImport(args[0], options);
      break;
    case 'export':
      await handleSkillExport(args[0], options);
      break;
    default:
      await handleSkillList(options);
      break;
  }
}

async function handleSkillList(options) {
  const skillRegistry = require('../../../../core/runtime/node/backend/src/services/skillRegistry');
  const refresh = options.refresh || options.r;
  const skills = await skillRegistry.listSkills({ refresh });

  if (skills.length === 0) {
    printInfo('没有可用的 skill');
    return;
  }

  console.log('');
  console.log(chalk.bold('  可用 Skills'));
  console.log('');

  const sourceLabel = {
    builtin: chalk.green('内置'),
    installed: chalk.cyan('已安装'),
    remote: chalk.yellow('远程'),
  };

  const skillState = require('../../../../core/runtime/node/backend/src/services/skillStateService');
  const headers = ['触发器', '名称', '描述', '来源', '状态'];
  const rows = skills.map((s) => [
    chalk.white(s.trigger || '-'),
    s.name || s.id,
    chalk.dim(s.description || ''),
    sourceLabel[s.source] || s.source,
    skillState.isEnabled(s.name || s.id) ? chalk.green('启用') : chalk.red('禁用'),
  ]);

  printTable(headers, rows);

  console.log('');
  printInfo('使用方法: 直接输入触发器 (如 /analyze 茅台)');
  printInfo('安装远程 skill: skill install <id>');
}

async function handleSkillInstall(skillId) {
  if (!skillId) {
    printError('请指定要安装的 skill ID');
    printInfo('用法: skill install <id>');
    return;
  }

  const skillRegistry = require('../../../../core/runtime/node/backend/src/services/skillRegistry');

  await withSpinner(`正在安装 skill: ${skillId}`, async () => {
    await skillRegistry.installSkill(skillId);
  });

  printSuccess(`Skill "${skillId}" 安装成功`);
  printInfo('使用触发器或 skill run 命令执行');
}

async function handleSkillUninstall(skillId) {
  if (!skillId) {
    printError('请指定要卸载的 skill ID');
    return;
  }

  const skillRegistry = require('../../../../core/runtime/node/backend/src/services/skillRegistry');
  skillRegistry.uninstallSkill(skillId);
  printSuccess(`Skill "${skillId}" 已卸载`);
}

async function handleSkillSearch(keyword) {
  if (!keyword) {
    printError('请输入搜索关键词');
    return;
  }

  const skillRegistry = require('../../../../core/runtime/node/backend/src/services/skillRegistry');
  const all = await skillRegistry.listSkills({ refresh: true });
  const results = all.filter(
    (s) =>
      (s.name && s.name.includes(keyword)) ||
      (s.description && s.description.includes(keyword)) ||
      (s.id && s.id.includes(keyword)) ||
      (s.tags && s.tags.some((t) => t.includes(keyword)))
  );

  if (results.length === 0) {
    printInfo(`没有找到匹配 "${keyword}" 的 skill`);
    return;
  }

  console.log('');
  console.log(chalk.bold(`  搜索结果: "${keyword}"`));
  const headers = ['ID', '名称', '描述'];
  const rows = results.map((s) => [s.id, s.name || '-', chalk.dim(s.description || '')]);
  printTable(headers, rows);
}

async function handleSkillRun(skillId, args, options) {
  if (!skillId) {
    printError('请指定 skill ID');
    printInfo('用法: skill run <id> [参数...]');
    return;
  }

  const skillRegistry = require('../../../../core/runtime/node/backend/src/services/skillRegistry');
  try {
    const result = await skillRegistry.executeSkill(skillId, args, { options });
    if (result && result.type === 'ai-prompt') {
      printInfo('Skill 生成了 AI 提示，正在转发...');
      // Return the prompt for AI processing
      return { aiForward: result.prompt };
    }
  } catch (err) {
    printError(`Skill 执行失败: ${err.message}`);
  }
}

// ─── Skill Learning Commands ─────────────────────────────────────────────────

async function handleSkillLearn(args, options) {
  const learner = require('../../../../core/runtime/node/backend/src/services/skillLearningService');

  if (args.length === 0) {
    printError('请指定学习来源');
    console.log('');
    printInfo('用法:');
    console.log(chalk.dim('  skill learn npm <包名> [函数名]  — 从 npm 包学习'));
    console.log(chalk.dim('  skill learn github <仓库URL>     — 从 GitHub 仓库学习'));
    console.log(chalk.dim('  skill learn dir <目录路径>       — 从本地目录提炼技能'));
    console.log(chalk.dim('  skill learn url <网址>           — 从网页提炼技能'));
    console.log(chalk.dim('  skill learn workflow "<命令序列>" — 从命令序列创建工作流'));
    return;
  }

  const source = args[0].toLowerCase();

  switch (source) {
    case 'npm': {
      const packageName = args[1];
      if (!packageName) {
        printError('请指定 npm 包名');
        return;
      }
      const functionName = args[2];

      if (functionName) {
        // Learn a specific function
        const skillName = args[3] || functionName;
        const result = learner.learnFromPackage(packageName, functionName, skillName);
        printSuccess(`已学习: ${result.name} (from ${packageName}.${functionName})`);
        printInfo(`Skill ID: ${result.id}`);
        printInfo(`文件: ${result.filePath}`);
      } else {
        // Discover what's available
        const discoveries = await learner.discoverFromNpm(packageName);
        if (discoveries.length === 0) {
          printInfo(`${packageName} 中未发现可学习的函数`);
          return;
        }

        console.log('');
        console.log(chalk.bold(`  ${packageName} 可学习内容:`));
        console.log('');
        for (const d of discoveries) {
          if (d.adaptable) {
            console.log(`  ${chalk.green('●')} ${d.name} — ${chalk.dim(d.type)}`);
          } else {
            console.log(
              `  ${chalk.yellow('○')} ${d.name} — ${chalk.dim('需先安装: ' + d.installCmd)}`
            );
          }
        }
        console.log('');
        printInfo('学习指定函数: skill learn npm <包名> <函数名>');
      }
      break;
    }

    case 'github': {
      const repoUrl = args[1];
      if (!repoUrl) {
        printError('请指定 GitHub 仓库地址');
        return;
      }
      const result = await learner.learnFromGitHub(repoUrl, options);
      printSuccess(`已加入学习队列: ${result.repo}`);
      printInfo(result.message);
      break;
    }

    case 'dir':
    case 'directory': {
      const dirPath = args[1];
      if (!dirPath) {
        printError('请指定目录路径');
        printInfo('用法: skill learn dir <目录路径>');
        return;
      }
      const result = learner.learnFromDirectory(dirPath, options);
      if (!result.ok) {
        printError(result.error || result.message || '学习失败');
        return;
      }
      printSuccess(`已从目录学习: ${result.name}`);
      printInfo(`描述: ${result.description}`);
      printInfo(
        `Skill ID: ${result.id}  提炼命令 ${result.commandCount} 条 / 章节 ${result.headingCount} 个`
      );
      if (result.filePath) {
        printInfo(`文件: ${result.filePath}`);
      }
      break;
    }

    case 'url':
    case 'web': {
      const url = args[1];
      if (!url) {
        printError('请指定网址');
        printInfo('用法: skill learn url <网址>');
        return;
      }
      const result = await learner.learnFromUrl(url, options);
      if (!result.ok) {
        printError(result.error || result.message || '学习失败');
        return;
      }
      printSuccess(`已从网页学习: ${result.name}`);
      printInfo(`描述: ${result.description}`);
      printInfo(
        `Skill ID: ${result.id}  提炼命令 ${result.commandCount} 条 / 章节 ${result.headingCount} 个`
      );
      if (result.filePath) {
        printInfo(`文件: ${result.filePath}`);
      }
      break;
    }

    case 'workflow': {
      const sequenceStr = args
        .slice(1)
        .join(' ')
        .replace(/^["']|["']$/g, '');
      if (!sequenceStr) {
        printError('请指定命令序列');
        printInfo('用法: skill learn workflow "quote sh600519 → backtest sh600519"');
        return;
      }
      const commands = sequenceStr.split(/\s*[→→>]\s*/);
      if (commands.length < 2) {
        printError('工作流至少需要 2 个步骤');
        return;
      }
      const name = options.name || `自动流程-${commands[0]}`;
      const result = learner.learnWorkflow(name, commands, options.desc);
      printSuccess(`已学习工作流: ${result.name}`);
      printInfo(`Skill ID: ${result.id}`);
      printInfo(`步骤: ${commands.join(' → ')}`);
      break;
    }

    default:
      printError(`未知学习来源: ${source}`);
      printInfo('支持: npm, github, dir, url, workflow');
      break;
  }
}

async function handleSkillLearned() {
  const learner = require('../../../../core/runtime/node/backend/src/services/skillLearningService');
  const skills = learner.getLearnedSkills();

  if (skills.length === 0) {
    printInfo('还没有学习过任何 skill');
    printInfo('使用 skill learn 开始学习，或使用 skill suggest 查看建议');
    return;
  }

  console.log('');
  console.log(chalk.bold(`  已学习的 Skills (${skills.length})`));
  console.log('');

  for (const skill of skills) {
    const source = chalk.dim(`[${skill.source}]`);
    const date = skill.learnedAt ? chalk.dim(skill.learnedAt.slice(0, 10)) : '';
    console.log(`  ${chalk.white(skill.name)} ${source} ${date}`);
    console.log(`     ${chalk.dim(skill.description || '')}`);
    console.log(`     ID: ${chalk.cyan(skill.id)}`);
  }

  console.log('');
  printInfo('删除: skill forget <id>');
}

async function handleSkillJourney() {
  const learner = require('../../../../core/runtime/node/backend/src/services/skillLearningService');
  const result = learner.getSkillJourney();

  if (result && result.disabled) {
    printInfo(result.message || 'skill journey 已禁用');
    return;
  }
  if (!result || !result.ok) {
    printError('无法构建学习轨迹');
    return;
  }
  if (!result.entries || result.entries.length === 0) {
    printInfo('还没有任何学习轨迹');
    printInfo('使用 skill learn 学习技能,或积累记忆后再查看');
    return;
  }

  console.log('');
  console.log(chalk.bold('  学习轨迹 (Journey)'));
  console.log('');

  const kindStyle = {
    skill: { color: chalk.cyan, label: '技能' },
    memory: { color: chalk.magenta, label: '记忆' },
  };

  for (const e of result.entries) {
    const style = kindStyle[e.kind] || { color: chalk.white, label: e.kind };
    const day = e.date ? chalk.dim(e.date.slice(0, 10)) : chalk.dim('——————');
    console.log(
      `  ${day}  ${style.color(`[${style.label}]`)} ${chalk.white(e.title)}`
    );
    if (e.description) {
      console.log(`              ${chalk.dim(e.description)}`);
    }
  }

  const s = result.summary || {};
  console.log('');
  printInfo(`共 ${s.total || 0} 项 · 技能 ${s.skillCount || 0} · 记忆 ${s.memoryCount || 0}`);
}

async function handleSkillForget(skillId) {
  if (!skillId) {
    printError('请指定要遗忘的 skill ID');
    printInfo('用法: skill forget <id>');
    printInfo('查看已学习: skill learned');
    return;
  }

  const learner = require('../../../../core/runtime/node/backend/src/services/skillLearningService');
  const removed = learner.forgetSkill(skillId);
  if (removed) {
    printSuccess(`已遗忘 skill: ${skillId}`);
  } else {
    printError(`未找到 skill: ${skillId}`);
  }
}

async function handleSkillSuggest() {
  const learner = require('../../../../core/runtime/node/backend/src/services/skillLearningService');
  const suggestions = learner.getSuggestedLearning();

  if (suggestions.length === 0) {
    printInfo('暂无学习建议');
    printInfo('继续使用系统，系统会根据你的使用习惯推荐技能');
    return;
  }

  console.log('');
  console.log(chalk.bold('  学习建议'));
  console.log('');

  for (const s of suggestions) {
    console.log(`  ${chalk.white(s.name)}`);
    console.log(`     ${chalk.dim(s.reason)}`);
    console.log(`     ${chalk.cyan('→')} ${chalk.dim(s.action)}`);
    console.log('');
  }
}

async function handleSkillStats() {
  const learner = require('../../../../core/runtime/node/backend/src/services/skillLearningService');
  const stats = learner.getLearningStats();

  console.log('');
  console.log(chalk.bold('  技能学习统计'));
  console.log('');
  console.log(`  已学习技能:    ${chalk.bold(stats.totalSkills)}`);
  console.log(`  交互模式记录:  ${chalk.bold(stats.patternCount)}`);
  console.log(`  待学习工作流:  ${chalk.bold(stats.suggestedWorkflows)}`);
  console.log(`  发现源数量:    ${chalk.bold(stats.discoverySources)}`);

  if (Object.keys(stats.byCategory).length > 0) {
    console.log('');
    console.log(chalk.dim('  按类别:'));
    for (const [cat, count] of Object.entries(stats.byCategory)) {
      console.log(`    ${cat}: ${count}`);
    }
  }

  if (Object.keys(stats.bySource).length > 0) {
    console.log('');
    console.log(chalk.dim('  按来源:'));
    for (const [src, count] of Object.entries(stats.bySource)) {
      console.log(`    ${src}: ${count}`);
    }
  }

  console.log('');
}

// ─── Curator / Lifecycle Commands ────────────────────────────────────────────

async function handleSkillCurator(args, options) {
  const curator = require('../../../../core/runtime/node/backend/src/services/skillCuratorService');
  const skillModule = require('../../../../core/runtime/node/backend/src/skills/index');
  const sub = (args[0] || 'status').toLowerCase();

  if (sub === 'status') {
    const allSkills = await skillModule.discoverAllSkills();
    const status = curator.getCuratorStatus(allSkills);
    console.log('');
    console.log(chalk.bold('  Skill Curator 状态'));
    console.log('');
    console.log(`  活跃:     ${chalk.green(status.active)}`);
    console.log(`  不活跃:   ${chalk.yellow(status.stale)}`);
    console.log(`  已归档:   ${chalk.dim(status.archived)}`);
    if (status.pinned.length > 0) {
      console.log(`  已钉选:   ${status.pinned.join(', ')}`);
    }
    if (status.staleList.length > 0) {
      console.log('');
      console.log(chalk.yellow('  不活跃的技能:'));
      for (const name of status.staleList) {
        const usage = curator.getSkillUsage(name);
        console.log(
          `    ${name} — ${chalk.dim(`使用 ${usage?.use_count || 0} 次，最近: ${usage?.last_activity_at?.slice(0, 10) || '未知'}`)}`
        );
      }
    }
    console.log('');
  } else if (sub === 'run') {
    const allSkills = await skillModule.discoverAllSkills();
    const result = curator.runCurator(allSkills);
    printInfo(result.summary);
  } else {
    printError(`未知的 curator 子命令: ${sub}`);
    printInfo('用法: skill curator [status|run]');
  }
}

async function handleSkillPin(name) {
  if (!name) {
    printError('用法: skill pin <name>');
    return;
  }
  const curator = require('../../../../core/runtime/node/backend/src/services/skillCuratorService');
  if (curator.pinSkill(name)) {
    printSuccess(`技能 "${name}" 已钉选（免于自动归档）。`);
  } else {
    printError(`技能 "${name}" 暂无使用记录：请先至少使用一次再钉选。`);
  }
}

async function handleSkillUnpin(name) {
  if (!name) {
    printError('用法: skill unpin <name>');
    return;
  }
  const curator = require('../../../../core/runtime/node/backend/src/services/skillCuratorService');
  if (curator.unpinSkill(name)) {
    printSuccess(`技能 "${name}" 已取消钉选。`);
  } else {
    printError(`技能 "${name}" 暂无使用记录。`);
  }
}

async function handleSkillArchive(name) {
  if (!name) {
    printError('用法: skill archive <name>');
    return;
  }
  const skillModule = require('../../../../core/runtime/node/backend/src/skills/index');
  const skill = skillModule.findSkill(name);
  if (!skill) {
    printError(`未找到技能 "${name}"。`);
    return;
  }
  const curator = require('../../../../core/runtime/node/backend/src/services/skillCuratorService');
  if (curator.archiveSkill(skill)) {
    printSuccess(`技能 "${name}" 已归档至 .archive/。`);
  } else {
    printError(`无法归档 "${name}"：内置技能或不在用户目录中。`);
  }
}

async function handleSkillRestore(name) {
  if (!name) {
    printError('用法: skill restore <name>');
    return;
  }
  const curator = require('../../../../core/runtime/node/backend/src/services/skillCuratorService');
  if (curator.restoreSkill(name)) {
    printSuccess(`技能 "${name}" 已从归档恢复。`);
  } else {
    printError(`技能 "${name}" 不在归档中。`);
  }
}

// ─── Built-in Version Sync (D) ───────────────────────────────────────────────

async function handleSkillSync(options) {
  const sync = require('../../../../core/runtime/node/backend/src/services/skillVersionSync');
  const opts = sync.defaultSyncOptions();
  if (options && (options.force || options.f)) opts.force = true;

  const report = await withSpinner('同步内置技能指纹索引 (builtin_released.json)', async () =>
    sync.syncBuiltinSkills(opts)
  );

  if (report.skipped) {
    printInfo(report.reason);
    return;
  }

  const lines = [];
  if (report.releasedNew.length > 0) {
    lines.push(`首次释放 ${report.releasedNew.length} 个：${report.releasedNew.join(', ')}`);
  }
  if (report.upgraded.length > 0) {
    lines.push(`随版本升级 ${report.upgraded.length} 个：${report.upgraded.join(', ')}`);
  }
  if (report.userModified.length > 0) {
    lines.push(`保留用户改动 ${report.userModified.length} 个：${report.userModified.join(', ')}（恢复内置版用 khy skill restore-builtin <name>）`);
  }
  if (report.tombstoned.length > 0) {
    lines.push(`尊重用户删除 ${report.tombstoned.length} 个：${report.tombstoned.join(', ')}（不再自动恢复）`);
  }
  if (report.orphaned.length > 0) {
    lines.push(`上游已移除 ${report.orphaned.length} 个：${report.orphaned.join(', ')}（本地副本保留为普通技能）`);
  }
  if (report.conflicts.length > 0) {
    lines.push(`目录冲突跳过 ${report.conflicts.length} 个：${report.conflicts.join(', ')}`);
  }
  if (report.preservedUserOwn.length > 0) {
    lines.push(`用户自建同名跳过 ${report.preservedUserOwn.length} 个：${report.preservedUserOwn.join(', ')}`);
  }

  printSuccess(`内置技能同步完成（khy ${report.khyVersion}，索引已写入 ${sync.INDEX_FILENAME}）`);
  for (const line of lines) printInfo(`  ${line}`);
  if (lines.length === 0) {
    printInfo('  无变化：所有内置技能已是当前版本');
  }
}

async function handleSkillRestoreBuiltin(name) {
  if (!name) {
    printError('用法: skill restore-builtin <name>');
    printInfo('将某个内置技能的本地副本恢复为随版分发的内置版（覆盖用户改动，清除删除标记）');
    return;
  }
  const sync = require('../../../../core/runtime/node/backend/src/services/skillVersionSync');
  try {
    const result = await withSpinner(`恢复内置版技能 ${name}`, async () =>
      sync.restoreBuiltinSkill(name, sync.defaultSyncOptions())
    );
    printSuccess(`Skill "${name}" 已恢复为内置版（fingerprint ${result.fingerprint.slice(0, 12)}…）`);
  } catch (err) {
    printError(err.message);
  }
}

// ─── Enable / Disable (A2) ───────────────────────────────────────────────────

async function handleSkillEnable(name, enabled) {
  if (!name) {
    printError(`用法: skill ${enabled ? 'enable' : 'disable'} <name>`);
    return;
  }
  const skillModule = require('../../../../core/runtime/node/backend/src/skills/index');
  const skill = skillModule.findSkill(name);
  if (!skill) {
    printError(`未找到技能 "${name}"。`);
    return;
  }

  const state = require('../../../../core/runtime/node/backend/src/services/skillStateService');
  state.setEnabled(skill.name, enabled);
  if (enabled) {
    printSuccess(`技能 "${skill.name}" 已启用。`);
  } else {
    printSuccess(`技能 "${skill.name}" 已禁用（对模型隐藏并拒绝执行）。`);
  }
}

// ─── Add from external ecosystem (GitHub etc.) ────────────────────────────────

async function handleSkillAdd(source, options) {
  if (!source) {
    printError('用法:skill add <owner/repo | https://github.com/… | git@…> [--skill <名称>]');
    printInfo('从外部仓库(对齐 npx skills add)拉取一个 skill 并安装到 khy 的 skills 目录。');
    return;
  }
  const installer = require('../../../../core/runtime/node/backend/src/services/skillInstallService');
  const skill = options && (options.skill || options.s);
  try {
    const result = await withSpinner(`从 ${source} 拉取技能`, async () =>
      installer.addFromSource(source, { skill: skill ? String(skill) : undefined })
    );
    printSuccess(`技能 "${result.name}" 已安装到 ${result.dest}`);
    if (result.subdir) {
      printInfo(`来源: ${result.source}${result.ref ? `@${result.ref}` : ''} (${result.subdir})`);
    } else {
      printInfo(`来源: ${result.source}${result.ref ? `@${result.ref}` : ''}`);
    }
    printInfo(
      '默认已启用并即刻可发现。用 `skill list` 验证，`skill disable <name>` 关闭。'
    );
  } catch (err) {
    printError(`添加失败：${err.message}`);
  }
}

// ─── Import / Export (A3) ─────────────────────────────────────────────────────

async function handleSkillImport(srcPath, options) {
  if (!srcPath) {
    printError('用法: skill import <path>（.md 文件、技能目录或 .zip 包）');
    return;
  }
  const pkg = require('../../../../core/runtime/node/backend/src/services/skillPackageService');
  try {
    const result = await withSpinner(`从 ${srcPath} 导入技能`, async () =>
      pkg.importSkill(srcPath, options || {})
    );
    printSuccess(`技能 "${result.name}" 已导入到 ${result.dest}`);
    printInfo('默认已启用。用 `skill disable <name>` 关闭。');
  } catch (err) {
    printError(`导入失败：${err.message}`);
  }
}

async function handleSkillExport(name, options) {
  if (!name) {
    printError('用法: skill export <name> [--dest <dir>] [--format folder|md]');
    return;
  }
  const pkg = require('../../../../core/runtime/node/backend/src/services/skillPackageService');
  const format = options.format || 'folder';
  const dest = options.dest || options.d || process.cwd();
  try {
    const result = await pkg.exportSkill(name, dest, { format });
    printSuccess(`技能 "${name}" 已导出（${format}）到 ${result.dest}`);
  } catch (err) {
    printError(`导出失败：${err.message}`);
  }
}

module.exports = {
  handleSkillCommand,
  [MANIFEST_EXPORT_KEY]: {
    name: 'skill',
    description: '技能全生命周期：安装/搜索/运行/学习',
    category: 'system',
    handler: async (parsed) => handleSkillCommand(parsed.subCommand, parsed.args, parsed.options),
  },
};
