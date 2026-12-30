'use strict';

/**
 * Family profile commands.
 *
 * Secrets are read from stdin or a hidden prompt, never from positional
 * arguments. The command only prints masked metadata; plaintext keys stay in
 * the device vault runtime.
 */

const fs = require('fs');
const { printInfo, printError, printSuccess, printTable } = require('../formatters');
const { MANIFEST_EXPORT_KEY } = require('../commandManifest');
const markFailure = require('../../../../core/runtime/node/backend/src/utils/markProcessFailure');

function _readStdin() {
  try {
    return String(fs.readFileSync(0, 'utf8') || '').replace(/\r?\n$/, '');
  } catch {
    return '';
  }
}

async function _secret(value, options, flag, label) {
  const explicit = String(value || '').trim();
  if (explicit) return explicit;
  if (options && options[flag]) {
    const secret = _readStdin();
    if (!secret) throw new Error(`${label}不能为空`);
    return secret;
  }
  if (process.stdin.isTTY) {
    const inquirer = require('inquirer');
    const answer = await inquirer.prompt([
      { type: 'password', name: 'secret', message: label, mask: '*' },
    ]);
    if (!answer.secret) throw new Error(`${label}不能为空`);
    return String(answer.secret);
  }
  throw new Error(`请通过 --${flag} 从 stdin 传入${label}`);
}

function _getRuntime(deps = {}) {
  if (deps.runtime) return deps.runtime;
  return require('../../../../core/runtime/node/backend/src/services/familyVaultRuntime').getDefaultRuntime();
}

function _number(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

async function _dispatch(action, args, options, deps) {
  const runtime = _getRuntime(deps);
  switch (action) {
    case 'status':
      printInfo(JSON.stringify(runtime.status(), null, 2));
      return 0;
    case 'create': {
      const passphrase = await _secret('', options, 'passphrase-stdin', '家庭保险库口令');
      const result = runtime.create({ passphrase });
      printSuccess(`家庭保险库已创建：${result.familyId}`);
      printInfo(`恢复码（仅显示一次，请离线保存）：${result.recoveryCode}`);
      if (options.sync) {
        await runtime.registerCloud({ name: String(options.name || 'Family Vault'), timezone: String(options.timezone || 'Asia/Shanghai') });
        printSuccess('家庭保险库密文已同步到云端');
      }
      return 0;
    }
    case 'unlock': {
      const passphrase = await _secret('', options, 'passphrase-stdin', '家庭保险库口令');
      runtime.unlock({ passphrase });
      printSuccess('家庭保险库已解锁');
      return 0;
    }
    case 'recover': {
      const recoveryCode = await _secret('', options, 'code-stdin', '恢复码');
      const result = runtime.recover({ recoveryCode });
      await runtime.persistWrap();
      printSuccess('家庭保险库已恢复；请保存新的恢复码');
      printInfo(`新恢复码（仅显示一次）：${result.recoveryCode}`);
      return 0;
    }
    case 'join': {
      const familyId = String(args[0] || '').trim();
      if (!familyId) throw new Error('用法：khy family join <familyId> --code-stdin [--passphrase-stdin]');
      const recoveryCode = await _secret('', options, 'code-stdin', '恢复码');
      const passphrase = options['passphrase-stdin']
        ? await _secret('', options, 'passphrase-stdin', '新家庭口令')
        : undefined;
      const result = await runtime.joinCloud({ familyId, recoveryCode, passphrase });
      printSuccess(`已加入家庭保险库：${result.familyId}`);
      printInfo(`新恢复码（仅显示一次）：${result.recoveryCode}`);
      return 0;
    }
    case 'lock':
      runtime.lock();
      printSuccess('家庭保险库已锁定');
      return 0;
    case 'list': {
      const profiles = runtime.listProfiles();
      if (profiles.length === 0) {
        printInfo('还没有家庭成员 Profile');
        return 0;
      }
      printTable(
        ['Profile', '名称', 'Provider', '默认模型', 'Key 绑定', '时区'],
        profiles.map((profile) => [
          profile.profileId,
          profile.displayName,
          profile.provider || '-',
          profile.defaultModel || '-',
          String(profile.keyBindings.length),
          profile.timezone || 'UTC',
        ])
      );
      return 0;
    }
    case 'use': {
      const profileId = String(args[0] || '').trim();
      if (!profileId) throw new Error('用法：khy family use <profileId>');
      runtime.setActiveProfile(profileId);
      printSuccess(`当前设备已切换到 Profile：${profileId}`);
      return 0;
    }
    case 'add-profile': {
      const profileId = String(args[0] || '').trim();
      if (!profileId) throw new Error('用法：khy family add-profile <profileId> --name <名称> --provider <provider>');
      const profile = runtime.getProfile(profileId) || { profileId, keyBindings: [] };
      Object.assign(profile, {
        displayName: String(options.name || profile.displayName || profileId),
        provider: String(options.provider || profile.provider || 'opencode'),
        endpoint: String(options.endpoint || profile.endpoint || ''),
        defaultModel: String(options.model || profile.defaultModel || ''),
        timezone: String(options.timezone || profile.timezone || 'Asia/Shanghai'),
      });
      runtime.saveProfile(profile);
      printSuccess(`已保存 Profile：${profileId}`);
      return 0;
    }
    case 'add-key': {
      const keyId = String(args[0] || '').trim();
      if (!keyId) throw new Error('用法：khy family add-key <keyId> --provider <provider> --secret-stdin');
      const secret = await _secret('', options, 'secret-stdin', 'Provider Key');
      const result = runtime.saveKey({
        keyId,
        provider: String(options.provider || 'opencode'),
        label: String(options.label || keyId),
        endpoint: String(options.endpoint || ''),
        secret,
      });
      printSuccess(`已保存 Key：${result.keyId}（${result.provider}）`);
      return 0;
    }
    case 'bind-key': {
      const profileId = String(args[0] || '').trim();
      const keyId = String(args[1] || '').trim();
      if (!profileId || !keyId) throw new Error('用法：khy family bind-key <profileId> <keyId>');
      const profile = runtime.getProfile(profileId);
      if (!profile) throw new Error(`Profile 不存在：${profileId}`);
      profile.keyBindings = (profile.keyBindings || []).filter((binding) => binding.keyId !== keyId);
      profile.keyBindings.push({
        bindingId: `binding-${keyId}`,
        keyId,
        provider: profile.provider,
        priority: _number(options.priority, 0),
        enabled: true,
      });
      runtime.saveProfile(profile);
      printSuccess(`已绑定 ${keyId} → ${profileId}`);
      return 0;
    }
    case 'remove-profile': {
      const profileId = String(args[0] || '').trim();
      if (!profileId) throw new Error('用法：khy family remove-profile <profileId>');
      runtime.deleteRecord('profile', profileId);
      if (runtime.status().activeProfileId === profileId) runtime.setActiveProfile('');
      printSuccess(`已删除 Profile：${profileId}`);
      return 0;
    }
    case 'remove-key': {
      const keyId = String(args[0] || '').trim();
      if (!keyId) throw new Error('用法：khy family remove-key <keyId>');
      runtime.deleteRecord('key', keyId);
      printSuccess(`已删除 Key：${keyId}`);
      return 0;
    }
    case 'budget': {
      const profileId = String(args[0] || '').trim();
      if (!profileId) throw new Error('用法：khy family budget <profileId> [--usd N] [--tokens N] [--requests N]');
      const profile = runtime.getProfile(profileId);
      if (!profile) throw new Error(`Profile 不存在：${profileId}`);
      const current = profile.budget && profile.budget.daily ? profile.budget.daily : {};
      profile.budget = {
        warnRatio: _number(options['warn-ratio'], 0.8),
        action: 'notify_allow',
        daily: {
          costMicroUsd: Math.round(
            _number(options.usd, Number(current.costMicroUsd || 0) / 1_000_000) * 1_000_000
          ),
          tokens: Math.floor(_number(options.tokens, current.tokens || 0)),
          requests: Math.floor(_number(options.requests, current.requests || 0)),
        },
      };
      runtime.saveProfile(profile);
      printSuccess(`已更新 ${profileId} 的每日软预算（超限仅提醒）`);
      return 0;
    }
    case 'usage':
      printInfo(JSON.stringify(runtime.outbox.stats(), null, 2));
      return 0;
    case 'sync':
      printInfo(JSON.stringify(await runtime.sync(), null, 2));
      return 0;
    default:
      throw new Error(
        '可用子命令：status/create/unlock/recover/join/lock/list/use/add-profile/remove-profile/add-key/remove-key/bind-key/budget/usage/sync'
      );
  }
}

async function handleFamily(action, args = [], options = {}, deps = {}) {
  try {
    return await _dispatch(String(action || 'status'), args, options, deps);
  } catch (error) {
    printError(error && error.message ? error.message : String(error));
    markFailure();
    return 1;
  }
}

module.exports = {
  handleFamily,
  [MANIFEST_EXPORT_KEY]: {
    name: 'family',
    aliases: ['家庭成员', 'family-profile'],
    description: '家庭成员 Profile、E2EE Key 保险库与每日软预算',
    usage:
      'family [status|create|unlock|recover|join <familyId>|lock|list|use <id>|add-profile <id>|remove-profile <id>|add-key <id>|remove-key <id>|bind-key <profileId> <keyId>|budget <id>|usage|sync]',
    subCommands: [
      'status',
      'create',
      'unlock',
      'recover',
      'join',
      'lock',
      'list',
      'use',
      'add-profile',
      'remove-profile',
      'add-key',
      'remove-key',
      'bind-key',
      'budget',
      'usage',
      'sync',
    ],
    category: 'system',
    handler: async (parsed) => handleFamily(parsed.subCommand, parsed.args, parsed.options),
  },
};
