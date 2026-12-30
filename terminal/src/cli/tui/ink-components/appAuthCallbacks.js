'use strict';

function createRunAuthForm(getContext) {
  let ctx;
  return async (command, presetArg) => {
    if (!ctx) ctx = getContext();
    
      const push = (role, content) =>
        ctx.query.setMessages((m) => [...m, { role, content, timestamp: Date.now() }]);
      let cliAuth;
      try {
        cliAuth = require('../../../../../core/runtime/node/backend/src/services/cliAuthService');
      } catch {
        cliAuth = null;
      }
      if (!cliAuth) {
        push('error', ctx.tuiErrorOf(new Error('账号服务不可用'), { action: '账号', target: '服务' }));
        return true;
      }

      if (command === 'login') {
        const session = cliAuth.checkSession();
        if (session.loggedIn) {
          push('notice', `当前已登录: ${session.username}（切换账号请先 /logout）`);
          return true;
        }
        // 自动登录：尝试用 default-admin 凭证静默登录（跳过输入）
        {
          let _defaultCreds = null;
          try {
            _defaultCreds =
              require('../../../../../core/runtime/node/backend/src/services/credentialGenerator').readDefaultAdminCredentials();
          } catch {
            _defaultCreds = null;
          }
          if (_defaultCreds) {
            const autoResult = await cliAuth.login(_defaultCreds.username, _defaultCreds.password);
            if (autoResult && autoResult.success) {
              push('notice', `已自动登录: ${autoResult.username} (管理员)`);
              return true;
            }
          }
        }
        const answers = await ctx.askForm({
          title: '登录',
          fields: [
            {
              name: 'username',
              label: '用户名:',
              validate: (v) => v.trim().length > 0 || '请输入用户名',
            },
            {
              name: 'password',
              label: '密码:',
              type: 'password',
              validate: (v) => v.length > 0 || '请输入密码',
            },
          ],
        });
        if (!answers) {
          push('notice', '已取消登录');
          return true;
        }
        const result = await cliAuth.login(answers.username, answers.password);
        if (result.success) {
          push('notice', `登录成功! 欢迎, ${result.username}`);
          // 登录态变了 → 清掉「画一次即冻结」的 banner 元素引用，
          // 下次渲染会重新生成 WelcomeBanner（拿到新的 cliAuth.checkSession().username）。
          try {
            ctx._bannerElementRef.current = null;
          } catch {
            /* ref 可能尚未初始化，首帧渲染前 harmless */
          }
        } else {
          push('error', ctx.tuiErrorOf(result.error || new Error('登录失败'), { action: '登录', target: '账号' }));
        }
        return true;
      }

      if (command === 'register') {
        if (cliAuth.isRegistered()) {
          push('notice', '本机已有注册账号。如需重置请删除 ~/.khyquant/credentials.json');
          return true;
        }
        const answers = await ctx.askForm({
          title: '注册',
          fields: [
            {
              name: 'username',
              label: '用户名 (至少 2 字符，**即账号**):',
              validate: (v) => v.trim().length >= 2 || '至少 2 个字符',
            },
            {
              name: 'password',
              label: '设置密码 (至少 6 字符):',
              type: 'password',
              validate: (v) => v.length >= 6 || '至少 6 个字符',
            },
            {
              name: 'confirm',
              label: '确认密码:',
              type: 'password',
              validate: (v, a) => v === a.password || '两次密码不一致',
            },
            { name: 'email', label: '邮箱 (可选):', validate: () => true },
            {
              // ARCH-074: 登录别名，逗号分隔。可留空（=不使用别名）。
              // 仅做粗粒度校验（不含逗号 / 长度合理），精确字符集由后端保证。
              name: 'aliases',
              label: '别名 (可选，逗号分隔;用于局域网/别机登录):',
              validate: (v) => {
                if (!v) return true;
                const items = String(v)
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean);
                if (items.length > 8) return '最多 8 个别名';
                if (items.some((s) => s.length > 32)) return '单个别名最多 32 字符';
                return true;
              },
            },
          ],
        });
        if (!answers) {
          push('notice', '已取消注册');
          return true;
        }
        const aliasesList = String(answers.aliases || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const result = await cliAuth.register(
          answers.username,
          answers.password,
          answers.email || undefined,
          aliasesList.length > 0 ? aliasesList : undefined
        );
        if (result.success) {
          push(
            'notice',
            `注册成功! 欢迎, ${result.username}` +
              (aliasesList.length > 0 ? `\n别名: ${aliasesList.join(', ')}` : '')
          );
          // 注册即自动登录 → 账号已变化 → 让 banner 重新渲染出新用户名。
          try {
            ctx._bannerElementRef.current = null;
          } catch {
            /* ref 未就绪时忽略 */
          }
        } else {
          push('error', ctx.tuiErrorOf(result.error || new Error('注册失败'), { action: '注册', target: '账号' }));
        }
        return true;
      }

      if (command === 'passwd') {
        const answers = await ctx.askForm({
          title: '修改密码',
          fields: [
            {
              name: 'oldPassword',
              label: '当前密码:',
              type: 'password',
              validate: (v) => v.length > 0 || '请输入当前密码',
            },
            {
              name: 'newPassword',
              label: '新密码 (至少 6 字符):',
              type: 'password',
              validate: (v) => v.length >= 6 || '至少 6 个字符',
            },
            {
              name: 'confirm',
              label: '确认新密码:',
              type: 'password',
              validate: (v, a) => v === a.newPassword || '两次密码不一致',
            },
          ],
        });
        if (!answers) {
          push('notice', '已取消修改密码');
          return true;
        }
        const result = await cliAuth.changePassword(answers.oldPassword, answers.newPassword);
        if (result.success) {
          push('notice', '密码修改成功');
        } else {
          push('error', ctx.tuiErrorOf(result.error || new Error('修改失败'), { action: '改密', target: '账号' }));
        }
        return true;
      }

      if (command === 'user') {
        const session = cliAuth.checkSession();
        if (!session.loggedIn) {
          push('error', '未登录，无法改名：请先 /login 登录后再 /user rename <新账号名>');
          return true;
        }
        // 已随命令给出新账号名（/user rename <名>）→ 直接提交，不再弹表单。
        const presetName = String(presetArg || '').trim();
        let result;
        if (presetName) {
          result = await cliAuth.renameAccount(presetName);
        } else {
          const answers = await ctx.askForm({
            title: '账号改名',
            fields: [
              {
                name: 'newName',
                label: `新账号名 (当前: ${session.username}，旧名将保留为登录别名):`,
                validate: (v) =>
                  /^[a-zA-Z0-9_-]{2,32}$/.test(String(v || '').trim()) ||
                  '账号名需 2-32 个字符，仅限字母/数字/下划线/连字符',
              },
            ],
          });
          if (!answers) {
            push('notice', '已取消账号改名');
            return true;
          }
          result = await cliAuth.renameAccount(String(answers.newName || '').trim());
        }
        if (result.success) {
          push('notice', `账号已改名: ${result.oldUsername} → ${result.username}（旧名保留为登录别名）`);
          for (const line of result.details || []) {
            push('notice', line);
          }
          // 账号已变 → 清掉「画一次即冻结」的 banner 元素引用，重新渲染新用户名。
          try {
            ctx._bannerElementRef.current = null;
          } catch {
            /* ref 未就绪时忽略 */
          }
        } else {
          push('error', ctx.tuiErrorOf(result.error || new Error('改名失败'), { action: '改名', target: '账号' }));
        }
        return true;
      }

      return false;
    
  };
}

function createRunApiKeyConfig(getContext) {
  let ctx;
  return async () => {
    if (!ctx) ctx = getContext();
    
    const push = (role, content) =>
      ctx.query.setMessages((m) => [...m, { role, content, timestamp: Date.now() }]);
    let gw;
    try {
      gw = require('../../handlers/gateway');
    } catch {
      gw = null;
    }
    if (!gw) {
      push('error', ctx.tuiErrorOf(new Error('网关服务不可用'), { action: '网关', target: '服务' }));
      return;
    }
    const onNotice = (c) => push('notice', c);
    const onError = (c) => push('error', ctx.tuiErrorOf(c, { action: '网关', target: '服务' }));

    const top = await ctx.askForm({
      title: 'API Key 配置',
      fields: [
        {
          name: 'action',
          label: '请选择:',
          type: 'select',
          choices: [
            { name: '添加 API Key（厂商密钥）', value: 'add-key' },
            { name: '配置网络代理（Clash / HTTP）', value: 'proxy' },
            { name: '其他高级配置（经典模式）', value: 'advanced' },
          ],
        },
      ],
    });
    if (!top) {
      push('notice', '已取消');
      return;
    }

    if (top.action === 'advanced') {
      push('notice', '「高级网关配置」暂不支持于全屏界面：请退出后运行 KHY_PLAIN=1 khy /apikey。');
      return;
    }

    if (top.action === 'add-key') {
      const choices = gw.getProviderKeyChoices();
      const pick = await ctx.askForm({
        title: '选择厂商',
        fields: [{ name: 'provider', label: '厂商:', type: 'select', choices }],
      });
      if (!pick) {
        push('notice', '已取消');
        return;
      }
      const provider = pick.provider;

      const fields = [
        {
          name: 'keyInput',
          label: `${provider.name} API Key:`,
          type: 'password',
          validate: (v) => v.trim().length > 0 || '请输入 API Key',
        },
      ];
      if (!provider.isToken) {
        fields.push({ name: 'label', label: '标签 (可选):', validate: () => true });
      }
      if (provider.models && provider.models.length > 0) {
        fields.push({
          name: 'model',
          label: '默认模型 (可选):',
          type: 'select',
          choices: [
            { name: '（不设置默认模型）', value: '' },
            ...provider.models.map((m) => ({ name: m, value: m })),
          ],
        });
      }
      const ans = await ctx.askForm({ title: `添加 ${provider.name}`, fields });
      if (!ans) {
        push('notice', '已取消');
        return;
      }

      await gw.applyProviderKey(
        {
          provider,
          keyInput: ans.keyInput,
          label: ans.label || '',
          model: ans.model || '',
        },
        { onNotice, onError }
      );
      return;
    }

    if (top.action === 'proxy') {
      const info = gw.getProxyConfigInfo();
      push('notice', info.active ? `当前代理: ${info.url || '(已启用)'}` : '当前未启用代理');
      if (info.warning) {
        push('notice', info.warning);
      }

      const ans = await ctx.askForm({
        title: '网络代理',
        fields: [
          {
            name: 'action',
            label: '操作:',
            type: 'select',
            choices: [
              { name: '自动检测并启用 Clash', value: 'detect' },
              { name: '手动设置 HTTP 代理端口', value: 'http' },
              { name: '关闭代理', value: 'off' },
            ],
          },
        ],
      });
      if (!ans) {
        push('notice', '已取消');
        return;
      }

      let port;
      if (ans.action === 'http') {
        const p = await ctx.askForm({
          title: 'HTTP 代理端口',
          fields: [
            {
              name: 'port',
              label: '端口:',
              defaultValue: '7890',
              validate: (v) => /^\d+$/.test(v.trim()) || '请输入端口数字',
            },
          ],
        });
        if (!p) {
          push('notice', '已取消');
          return;
        }
        port = p.port;
      }
      await gw.applyProxyAction({ action: ans.action, port }, { onNotice, onError });
      return;
    }
  
  };
}

module.exports = {
    createRunAuthForm,
    createRunApiKeyConfig,
};
