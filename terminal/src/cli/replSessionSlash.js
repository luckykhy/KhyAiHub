"use strict";
async function runSlashCommandPath(ctx) {
  const cmds = ctx._getSlashCommands();
  const selected = ctx._flagArgEntry || ctx._skillEntry || ctx._ccEntry || cmds.find(sc => sc.cmd === ctx.trimmed);
  if (selected) {
    try {
      if (selected._skillDir) {
        // 用户自建技能:读该技能 prompt.md(回退 SKILL.md)正文,与本次参数拼成一条
        // 普通消息,经内部行重放喂进主 agentic 通道(与用户直接输入等效)。缺 prompt.md →
        // 明确提示而非静默无反应(用户痛点:khy 说建好了但 /x 敲了没动静)。
        const {
          loadUserSkillPrompt
        } = require('./repl/userSkillCommands');
        let _skillPrompt = null;
        try {
          _skillPrompt = loadUserSkillPrompt(selected._skillDir);
        } catch {
          _skillPrompt = null;
        }
        if (!_skillPrompt) {
          ctx.printError(`技能 ${selected.cmd} 缺少 prompt.md,无法执行`);
          ctx.printInfo(`请在 ${selected._skillDir} 下补全 prompt.md(或 SKILL.md)后重试`);
        } else {
          const _composed = ctx._skillArgText ? `${_skillPrompt}\n\n${ctx._skillArgText}` : _skillPrompt;
          ctx.printInfo(`已载入技能 ${selected.label || selected.cmd}${ctx._skillArgText ? '(附带参数)' : ''}`);
          // 让当前 line 处理干净收尾后再重放,避免同步重入 rl.on('line')。
          ctx.recoverReadlineInput();
          ctx.rl.prompt();
          ctx.setImmediate(() => {
            try {
              ctx.rl.emit('line', `${ctx.INTERNAL_LINE_PREFIX}${_composed}`);
            } catch {
              /* best effort */
            }
          });
          return {
            __replReturn: true,
            value: undefined
          };
        }
      } else if (selected._commandFile) {
        // Claude Code 自定义斜杠命令:读命令文件正文(剥离 frontmatter),兑现
        // $ARGUMENTS / $1..$9 占位符(CC 语义),拼成一条普通消息经内部行重放喂进主
        // agentic 通道(与用户直接输入等效)。文件缺失/空 → 明确提示而非静默无反应。
        const {
          loadCcCommandBody,
          renderCcCommandBody
        } = require('./repl/ccUserCommands');
        let _ccBody = null;
        try {
          _ccBody = loadCcCommandBody(selected._commandFile);
        } catch {
          _ccBody = null;
        }
        if (!_ccBody) {
          ctx.printError(`命令 ${selected.cmd} 的定义文件缺失或为空,无法执行`);
          ctx.printInfo(`请检查 ${selected._commandFile}`);
        } else {
          let _ccComposed = _ccBody;
          try {
            _ccComposed = renderCcCommandBody(_ccBody, ctx._ccArgText);
          } catch {
            _ccComposed = _ccBody;
          }
          ctx.printInfo(`已载入命令 ${selected.label || selected.cmd}${ctx._ccArgText ? '(附带参数)' : ''}`);
          ctx.recoverReadlineInput();
          ctx.rl.prompt();
          ctx.setImmediate(() => {
            try {
              ctx.rl.emit('line', `${ctx.INTERNAL_LINE_PREFIX}${_ccComposed}`);
            } catch {
              /* best effort */
            }
          });
          return {
            __replReturn: true,
            value: undefined
          };
        }
      } else if (selected.flag) {
        // Handle special flags
        if (selected.flag.startsWith('effort-')) {
          const level = selected.flag.replace('effort-', '');
          if (ctx.ai().setEffort(level)) {
            const presets = ctx.ai().getEffortPresets();
            const p = presets[level];
            ctx.printSuccess(`模型精度已切换: ${level} (${p.label}) — temp=${p.temperature}, maxTokens=${p.maxTokens}`);
          }
        } else if (selected.flag === 'thinking') {
          const aiMod = ctx.ai();
          const nowEnabled = !aiMod.isThinkingEnabled();
          aiMod.setThinkingEnabled(nowEnabled);
          if (nowEnabled) {
            ctx.printSuccess('扩展思考已开启 — 模型将产出推理（DeepSeek 自动切 R1），实时显示后折叠');
          } else {
            ctx.printInfo('扩展思考已关闭 — 跳过推理请求（DeepSeek 用 V3），省时延与 token');
          }
        } else if (selected.flag === 'plan') {
          ctx._planMode = true;
          ctx.printInfo('计划模式已开启 — AI 将先规划再执行');
          console.log(ctx.c.dim('  ⚠ 只读模式：AI 只能读取/分析，不能修改文件或执行命令'));
          console.log(ctx.c.dim('  计划审批后才会执行写操作'));
        } else if (selected.flag === 'vim') {
          if (ctx._vimHandler && ctx._vimHandler.isActive()) {
            ctx._vimHandler.disable();
            ctx._vimHandler = null;
            ctx.vimSettings().setEditorMode('normal');
            ctx.printSuccess('Vim 模式已关闭');
          } else {
            if (!ctx._vimHandler) {
              ctx._vimHandler = ctx.vimInput().createVimInputHandler(ctx.rl, {
                enabled: true,
                prompt: ctx.buildCwdPrompt()
              });
            } else {
              ctx._vimHandler.enable();
            }
            ctx.vimSettings().setEditorMode('vim');
            ctx.printSuccess('Vim 模式已开启 — Esc 进入 NORMAL，i 进入 INSERT');
          }
        } else if (selected.flag === 'voice') {
          try {
            const voiceService = require('../../../core/runtime/node/backend/src/services/voiceService');
            const settings = voiceService.getVoiceSettings();
            if (settings.enabled) {
              voiceService.setVoiceEnabled(false);
              voiceService.stopSpeaking();
              ctx.printSuccess('语音模式已关闭');
            } else {
              const caps = voiceService.getCapabilities();
              voiceService.setVoiceEnabled(true);
              ctx.printSuccess(`语音模式已开启 — TTS: ${caps.tts || 'none'} | STT: ${caps.stt || 'none'}`);
            }
          } catch (err) {
            ctx.printError(`语音服务异常: ${err.message}`);
          }
        } else if (selected.flag === 'image') {
          ctx.printInfo('用法: image <文件路径> <分析提示>  或  paste <分析提示>');
          ctx.printInfo('示例: image ./landing.png 还原这个网页为可运行 HTML');
        } else if (selected.flag === 'paste') {
          let _imgAck = null; // 声明于 try 前,使 catch/成功两处 disarm 可见
          try {
            const imageService = require('../../../core/runtime/node/backend/src/services/imageService');
            const renderer = require('./aiRenderer');
            const {
              prompt: userPrompt
            } = await ctx.inqPrompt([{
              type: 'input',
              name: 'prompt',
              message: '图片分析提示:',
              default: '请分析这张图片'
            }]);
            const readStart = Date.now();
            const image = imageService.readImageFromClipboard();
            renderer.printToolCallResult('Clipboard', 'clipboard', 'success', `${image.format.toUpperCase()}, ${ctx._formatImageSize(image.sizeBytes)}`, Date.now() - readStart);
            imageService.printImagePreview(image);
            ctx._busy = true;
            if (ctx._replFsm) {
              ctx._replFsm.fire('input_start');
              ctx._replFsm.fire('submit');
            }
            ctx._startBusyPromptKeepalive();
            const prompt = ctx.buildContextualImagePrompt(userPrompt, ctx.buildImageSceneHint('clipboard paste image', ctx.history));
            _imgAck = ctx._armImageAck(); // 图片非流式 await 前武装首响应守护
            const aiResult = await ctx.ai().chat(prompt, {
              images: [{
                base64: image.base64,
                mimeType: image.mimeType
              }],
              deferSideEffects: true
            });
            if (aiResult.reply) {
              renderer.printStepLine('success', 'AI 图片分析', aiResult.provider || 'vision');
              const rendered = renderer.renderAiResponse(aiResult.reply);
              ctx.printLines(rendered, '  ');
            } else {
              ctx.printInfo('AI 未返回分析结果 — 当前提供方可能不支持视觉能力');
            }
            try {
              if (_imgAck) {
                _imgAck.disarm();
              }
            } catch {
              /* 守护解除失败不影响主流程 */
            }
            ctx._busy = false;
            if (ctx._replFsm) {
              ctx._replFsm.fire('done');
            }
          } catch (e) {
            try {
              if (_imgAck) {
                _imgAck.disarm();
              }
            } catch {
              /* 守护解除失败不影响主流程 */
            }
            ctx._busy = false;
            if (ctx._replFsm) {
              ctx._replFsm.fire('done', {
                reason: 'error'
              });
            }
            // 刀107:同上——图像粘贴 chat() 子流 abort 兜底,补记中断标记(仅 abort·fail-soft)。
            try {
              if (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR')) {
                ctx.ai().recordInterruption('');
              }
            } catch {
              /* best effort */
            }
            ctx.printError(`读取剪贴板图片失败: ${e.message}`);
            ctx.printInfo('请确认剪贴板中包含图片数据');
          }
        } else if (selected.flag === 'clipboard') {
          try {
            const clipAdapter = require('../../../core/runtime/node/backend/src/services/gateway/adapters/clipboardRelayAdapter');
            const status = clipAdapter.getStatus();
            if (status.available) {
              ctx.printSuccess(status.detail);
            } else {
              ctx.printError(status.detail);
            }
            try {
              const clipBridge = require('../../../core/runtime/node/backend/src/services/windowsClipboardImg2FileService');
              const bridgeStatus = clipBridge.getClipboardImg2FileBridgeStatus();
              if (bridgeStatus.supported) {
                if (bridgeStatus.running) {
                  const poll = bridgeStatus.meta?.pollMs || 500;
                  ctx.printSuccess(`图片粘贴桥接运行中（轮询 ${poll}ms，PID ${bridgeStatus.pid}）`);
                } else if (!bridgeStatus.enabled) {
                  ctx.printInfo('图片粘贴桥接已禁用（环境变量 KHY_CLIPBOARD_IMG2FILE_ENABLED=false）');
                } else {
                  ctx.printInfo('图片粘贴桥接未启动，可运行: clipboard bridge start');
                }
              }
            } catch {
              // best effort
            }
            ctx.printInfo('用法: clipboard relay <提示>  或  webai <提示>');
            ctx.printInfo('管理: clipboard relay list / set <服务> / open');
            ctx.printInfo('图片粘贴桥接: clipboard bridge [status|start|stop|restart]');
          } catch (e) {
            ctx.printError(`剪贴板中继不可用: ${e.message}`);
          }
        } else if (selected.flag === 'websearch') {
          try {
            const webSearch = require('../../../core/runtime/node/backend/src/services/webSearchService');
            if (!webSearch.isAvailable()) {
              ctx.printInfo('未检测到 Kiro 认证，自动使用回退搜索');
            }
            const {
              query
            } = await ctx.inqPrompt([{
              type: 'input',
              name: 'query',
              message: '搜索关键词:',
              validate: v => v.trim() ? true : '请输入搜索关键词'
            }]);
            // Single source for the result cap so the status progress signal and
            // the digest limit never drift apart.
            const SEARCH_RESULT_LIMIT = 10;
            const SEARCH_PER_GROUP = 5;
            ctx.printInfo(ctx.formatStatusMessage('搜索', `「${query}」`, `目标 ${SEARCH_RESULT_LIMIT} 条结果`));
            const result = await webSearch.search(query);
            if (result.success) {
              const digest = webSearch.digestResults(result.results || [], {
                limit: SEARCH_RESULT_LIMIT,
                perGroup: SEARCH_PER_GROUP
              });
              console.log('');
              console.log(ctx.c.bold.cyan(`  搜索结果（已整理 ${digest.total} 条，按来源分组）`));
              console.log(ctx.c.dim('  ─'.repeat(30)));
              if (digest.total === 0) {
                console.log(ctx.c.dim('\n  未找到相关结果。\n'));
              }
              let n = 0;
              for (const g of digest.groups) {
                console.log('');
                console.log(ctx.c.bold.white(`  【${g.label}】`));
                for (const r of g.items) {
                  n += 1;
                  console.log(ctx.c.white(`    ${n}. ${r.title}`) + (r.domain ? ctx.c.dim(`  (${r.domain})`) : ''));
                  if (r.snippet) {
                    console.log(ctx.c.gray(`       ${r.snippet}`));
                  }
                  console.log(ctx.c.blue(`       ${r.url}`));
                }
              }
              console.log('');
            } else {
              ctx.printError(result.error || '搜索失败');
            }
          } catch (e) {
            ctx.printError(`搜索失败: ${e.message}`);
          }
        } else if (selected.flag === 'proxy') {
          try {
            const proxyConfig = require('../../../core/runtime/node/backend/src/services/proxyConfigService');
            const status = proxyConfig.getStatus();
            if (status.active) {
              ctx.printSuccess(`代理已启用: ${status.url}`);
              const {
                action
              } = await ctx.inqPrompt([{
                type: 'list',
                name: 'action',
                message: '代理操作:',
                choices: [{
                  name: '关闭代理',
                  value: 'off'
                }, {
                  name: '重新检测 Clash',
                  value: 'detect'
                }, {
                  name: '取消',
                  value: 'cancel'
                }]
              }]);
              if (action === 'off') {
                proxyConfig.disableProxy();
                ctx.printSuccess('代理已关闭');
              } else if (action === 'detect') {
                const r = await proxyConfig.autoDetectAndEnable();
                r.success ? ctx.printSuccess(`已检测并启用: ${r.proxy.url}`) : ctx.printError(r.error);
              }
            } else {
              const {
                action
              } = await ctx.inqPrompt([{
                type: 'list',
                name: 'action',
                message: '代理设置:',
                choices: [{
                  name: '自动检测 Clash',
                  value: 'detect'
                }, {
                  name: '手动配置 HTTP 代理',
                  value: 'http'
                }, {
                  name: '手动配置 SOCKS5 代理',
                  value: 'socks5'
                }, {
                  name: '取消',
                  value: 'cancel'
                }]
              }]);
              if (action === 'detect') {
                ctx.printInfo(ctx.formatStatusMessage('检测', 'Clash 本地代理', '扫描本地候选端口'));
                const r = await proxyConfig.autoDetectAndEnable();
                r.success ? ctx.printSuccess(`已检测并启用: ${r.proxy.url}`) : ctx.printError(r.error);
              } else if (action === 'http' || action === 'socks5') {
                const {
                  port
                } = await ctx.inqPrompt([{
                  type: 'input',
                  name: 'port',
                  message: `端口 (默认 ${action === 'http' ? '7890' : '1080'}):`,
                  default: action === 'http' ? '7890' : '1080'
                }]);
                const r = await proxyConfig.enableProxy({
                  type: action,
                  host: '127.0.0.1',
                  port
                });
                r.success ? ctx.printSuccess(`代理已启用: ${r.proxy.url}`) : ctx.printError(r.error);
              }
            }
          } catch (e) {
            ctx.printError(`代理配置失败: ${e.message}`);
          }
        } else if (selected.flag === 'models') {
          try {
            const ollamaMgr = require('../../../core/runtime/node/backend/src/services/ollamaModelManager');
            const running = await ollamaMgr.isOllamaRunning();
            const hw = ollamaMgr.detectHardware();
            console.log('');
            ctx.printInfo(`硬件: ${hw.totalRamGB} GB RAM · ${hw.cpuCount} CPUs` + (hw.gpu ? ` · GPU: ${hw.gpu.name} (${(hw.gpu.vramMB / 1024).toFixed(1)} GB)` : ''));
            ctx.printInfo(`硬件等级: ${hw.tier.toUpperCase()} — Ollama ${running ? ctx.c.green('运行中') : ctx.c.yellow('未运行')}`);
            console.log('');
            if (running) {
              const models = await ollamaMgr.listModels();
              if (models.length > 0) {
                ctx.printSuccess(`已安装 ${models.length} 个模型:`);
                for (const m of models) {
                  console.log(ctx.c.dim(`    ${m.name}  (${m.size}, ${m.paramSize})`));
                }
              } else {
                ctx.printInfo('暂无已安装模型');
              }
            }
            const {
              recommended
            } = ollamaMgr.getRecommendations();
            const mainChoices = [{
              name: '下载推荐模型',
              value: 'pull'
            }, {
              name: '导入本地模型文件/目录 (GGUF / Safetensors)',
              value: 'import'
            }, {
              name: '设置默认模型',
              value: 'set'
            }, {
              name: '删除已安装模型',
              value: 'delete'
            }, {
              name: '取消',
              value: 'cancel'
            }];
            const {
              action
            } = await ctx.inqPrompt([{
              type: 'list',
              name: 'action',
              message: '模型管理操作:',
              choices: mainChoices
            }]);
            if (action === 'pull') {
              console.log('');
              ctx.printInfo(`推荐模型 (${hw.tier} 级别):`);
              const choices = recommended.map(m => ({
                name: `${m.name} (${m.size}) — ${m.reason}`,
                value: m.id
              }));
              choices.push({
                name: '取消',
                value: 'cancel'
              });
              const {
                modelId
              } = await ctx.inqPrompt([{
                type: 'list',
                name: 'modelId',
                message: '选择要下载的模型:',
                choices
              }]);
              if (modelId !== 'cancel' && running) {
                ctx.printInfo(ctx.formatStatusMessage('下载', modelId, '连接 Ollama · 0%'));
                await ollamaMgr.pullModel(modelId, progress => {
                  if (progress.total > 0 && process.stdout.isTTY) {
                    process.stdout.write(`\r  ⟳ ${progress.status} ${progress.percent}%`);
                  }
                });
                console.log('');
                ctx.printSuccess(`模型 ${modelId} 下载完成!`);
              }
            } else if (action === 'import') {
              if (!running) {
                ctx.printError('Ollama 未运行。请先安装并启动: https://ollama.ai');
              } else {
                const ans = await ctx.inqPrompt([{
                  type: 'input',
                  name: 'source',
                  message: '本地路径 (.gguf/.safetensors/目录):'
                }, {
                  type: 'input',
                  name: 'name',
                  message: '目标模型名 (可空自动生成):',
                  default: ''
                }, {
                  type: 'input',
                  name: 'base',
                  message: '若是 adapter，填写 base 模型 (如 qwen2.5:7b，可空):',
                  default: ''
                }]);
                const imported = await ollamaMgr.importModel(ans.source, ans.name, {
                  base: ans.base || undefined
                });
                if (!imported.success) {
                  ctx.printError(`导入失败: ${imported.error}`);
                } else {
                  ctx.printSuccess(`导入成功: ${imported.model} (${imported.sourceKind})`);
                  ctx.printInfo(`运行: models set ${imported.model}`);
                }
              }
            } else if (action === 'set') {
              if (!running) {
                ctx.printError('Ollama 未运行。请先安装并启动: https://ollama.ai');
              } else {
                const models = await ollamaMgr.listModels();
                if (!models.length) {
                  ctx.printInfo('暂无已安装模型');
                } else {
                  const fs = require('fs');
                  const envPath = ctx.path.resolve(ctx.__dirname, '../../.env');
                  let envContent = '';
                  try {
                    envContent = fs.readFileSync(envPath, 'utf-8');
                  } catch {
                    /* no .env */
                  }
                  const setEnvVar = (k, v) => {
                    const regex = new RegExp(`^${k}=.*$`, 'm');
                    const line = `${k}=${v}`;
                    if (regex.test(envContent)) {
                      envContent = envContent.replace(regex, line);
                    } else {
                      envContent = envContent.trimEnd() + '\n' + line + '\n';
                    }
                    fs.writeFileSync(envPath, envContent);
                    process.env[k] = String(v);
                  };
                  const {
                    picked
                  } = await ctx.inqPrompt([{
                    type: 'list',
                    name: 'picked',
                    message: '选择默认 Ollama 模型:',
                    choices: models.map(m => ({
                      name: `${m.name} (${m.size})`,
                      value: m.name
                    }))
                  }]);
                  setEnvVar('GATEWAY_PREFERRED_ADAPTER', 'ollama');
                  setEnvVar('GATEWAY_PREFERRED_STRICT', 'true');
                  setEnvVar('OLLAMA_MODEL', picked);
                  try {
                    const gateway = require('../../../core/runtime/node/backend/src/services/gateway/aiGateway');
                    await gateway.refreshAdapters();
                  } catch {
                    /* best effort */
                  }
                  ctx.printSuccess(`已设置默认模型: ollama/${picked}`);
                }
              }
            } else if (action === 'delete') {
              if (!running) {
                ctx.printError('Ollama 未运行。请先安装并启动: https://ollama.ai');
              } else {
                const models = await ollamaMgr.listModels();
                if (!models.length) {
                  ctx.printInfo('暂无已安装模型');
                } else {
                  const {
                    picked
                  } = await ctx.inqPrompt([{
                    type: 'list',
                    name: 'picked',
                    message: '选择要删除的模型:',
                    choices: [...models.map(m => ({
                      name: `${m.name} (${m.size})`,
                      value: m.name
                    })), {
                      name: '取消',
                      value: 'cancel'
                    }]
                  }]);
                  if (picked !== 'cancel') {
                    const ok = await ollamaMgr.deleteModel(picked);
                    if (ok) {
                      ctx.printSuccess(`已删除模型: ${picked}`);
                    } else {
                      ctx.printError(`删除失败: ${picked}`);
                    }
                  }
                }
              }
            }
          } catch (e) {
            ctx.printError(`模型管理失败: ${e.message}`);
          }
        } else if (selected.flag === 'scan') {
          try {
            const av = require('../../../core/runtime/node/backend/src/services/antivirusService');
            const tools = av.detectTools();
            if (!tools.hasClamAV) {
              ctx.printError('ClamAV 未安装');
              const inst = av.getInstallInstructions();
              ctx.printInfo(`安装命令: ${inst.install}`);
            } else {
              ctx.printInfo(ctx.formatStatusMessage('扫描', '项目文件', process.cwd()));
              const result = av.scanProject();
              if (result.clean) {
                ctx.printSuccess(`扫描完成: 未发现威胁 (${require('./ccFormat').ccFormatDurationOr(result.elapsed, `${(result.elapsed / 1000).toFixed(1)}s`, process.env)})`);
              } else {
                ctx.printError(`发现 ${result.infected} 个威胁!`);
                for (const t of result.threats) {
                  console.log(ctx.c.red(`    ${t.virus} → ${t.file}`));
                }
                ctx.printInfo('已隔离到 ~/.khyquant/quarantine/');
              }
            }
          } catch (e) {
            ctx.printError(`扫描失败: ${e.message}`);
          }
        } else if (selected.flag === 'security-full') {
          try {
            const secGuard = require('../../../core/runtime/node/backend/src/services/securityGuardService');
            const integrity = require('../../../core/runtime/node/backend/src/services/fileIntegrityService');
            const resGuard = require('../../../core/runtime/node/backend/src/services/resourceGuard');
            console.log('');
            ctx.printInfo('文件完整性校验...');
            const intResult = integrity.verify();
            if (intResult.verified) {
              ctx.printSuccess(`完整性: ${intResult.unchanged} 文件无改动`);
            } else {
              ctx.printError(`完整性异常: ${intResult.modified.length} 修改, ${intResult.removed.length} 删除`);
              for (const f of intResult.modified.slice(0, 5)) {
                console.log(ctx.c.yellow(`    修改: ${f}`));
              }
              for (const f of intResult.removed.slice(0, 5)) {
                console.log(ctx.c.red(`    删除: ${f}`));
              }
            }
            if (intResult.added.length > 0) {
              ctx.printInfo(`新增文件: ${intResult.added.length} (正常更新)`);
            }
            ctx.printInfo('威胁扫描...');
            const threats = secGuard.scanForThreats();
            if (threats.clean) {
              ctx.printSuccess('威胁扫描: 未发现异常');
            } else {
              ctx.printError(`发现 ${threats.threats.length} 个威胁:`);
              for (const t of threats.threats) {
                console.log(ctx.c.red(`    [${t.severity}] ${t.type}: ${t.detail}`));
              }
            }
            if (typeof resGuard.systemHealthCheck === 'function') {
              const health = resGuard.systemHealthCheck();
              if (health.healthy) {
                ctx.printSuccess('系统资源: 正常');
              } else {
                for (const w of health.warnings) {
                  ctx.printWarn(w);
                }
              }
            } else {
              ctx.printWarn('系统资源检查不可用（resourceGuard 未提供 systemHealthCheck），已跳过');
            }
            const stats = secGuard.getSecurityStats();
            if (stats.totalEvents > 0) {
              ctx.printInfo(`安全事件: ${stats.totalEvents} 总计, ${stats.last24h} 近24小时`);
            }
            console.log('');
          } catch (e) {
            ctx.printError(`安全检查失败: ${e.message}`);
          }
        } else if (selected.flag === 'hardware') {
          try {
            const hw = require('../../../core/runtime/node/backend/src/services/hardwareProfileService');
            const {
              lines,
              profile
            } = hw.getHardwareSummary();
            console.log('');
            ctx.printInfo('硬件配置:');
            for (const line of lines) {
              console.log(ctx.c.dim(`    ${line}`));
            }
            console.log('');

            // Operating-system dimension (identity + container/cgroup + modifiers)
            if (profile.os) {
              ctx.printInfo('操作系统:');
              const osp = profile.os;
              console.log(ctx.c.dim(`    系统: ${osp.os} (${osp.kernel})`) + (osp.source === 'pinned' ? ctx.c.yellow(' (KHY_OS_PROFILE 锁定)') : ''));
              if (osp.isWSL) {
                console.log(ctx.c.yellow('    环境: WSL (跨 /mnt IO 较慢，已放宽超时)'));
              }
              if (osp.container && osp.container.detected) {
                const eff = profile.effective || {};
                const memTxt = eff.ramMB ? `${Math.round(eff.ramMB / 1024)}GB` : '未限';
                const cpuTxt = eff.cpuCount ? `${eff.cpuCount}核` : '未限';
                console.log(ctx.c.yellow(`    容器: ${osp.container.runtime} (有效 ${memTxt}/${cpuTxt})`));
              }
              if (profile.effective && profile.effective.clamped) {
                console.log(ctx.c.yellow('    ⚠ 已按容器限额收紧档位 (宿主资源不代表可用资源)'));
              }
              const mult = osp.modifiers ? osp.modifiers.timeoutMultiplier : 1;
              if (mult && mult !== 1) {
                console.log(ctx.c.dim(`    超时修正系数: ×${mult}`));
              }
              console.log('');
            }
            if (profile.localModels.length > 0) {
              ctx.printInfo('推荐本地模型:');
              for (const m of profile.localModels) {
                const rec = m.recommended ? ctx.c.green(' ★ 推荐') : '';
                if (m.recommendation === 'api-only') {
                  console.log(ctx.c.yellow(`    ${m.reason}`));
                } else {
                  console.log(ctx.c.dim(`    ${m.name} (${m.sizeGB}GB)`) + rec);
                  console.log(ctx.c.dim(`      ${m.reason}`));
                }
              }
            }
            console.log('');
            ctx.printInfo('资源限制:');
            const lim = profile.limits;
            console.log(ctx.c.dim(`    Node.js 堆: ${lim.nodeHeapMB}MB`));
            console.log(ctx.c.dim(`    并发数: ${lim.maxConcurrency}`));
            console.log(ctx.c.dim(`    多智能体: ${lim.enableMultiAgent ? '启用' : '禁用'}`));
            console.log(ctx.c.dim(`    本地模型: ${lim.enableLocalModel ? '启用' : '禁用'}`));
            console.log('');

            // Effective runtime knobs + their source (auto-derived vs user override)
            try {
              const applied = hw.getAppliedLimits();
              ctx.printInfo('生效运行参数:');
              const tierTag = applied.pinned ? ctx.c.yellow(' (KHY_HW_PROFILE 锁定)') : '';
              console.log(ctx.c.dim(`    档位: ${applied.profile}`) + tierTag);
              for (const [key, val] of Object.entries(applied.env)) {
                const overridden = applied.source[key] === 'user-override';
                const tag = overridden ? ctx.c.yellow(' ← 用户覆盖') : ctx.c.dim(' (硬件派生)');
                console.log(ctx.c.dim(`    ${key}=${val}`) + tag);
              }
              console.log(ctx.c.dim('    提示: 设 KHY_HW_PROFILE=server-minimal|desktop-cpu|workstation 可手动锁定档位'));
              console.log(ctx.c.dim('    提示: 设 KHY_OS_PROFILE=linux|windows|macos 锁定 OS；KHY_EFFECTIVE_MEM_MB/KHY_EFFECTIVE_CPUS 手动夹取有效资源'));
              console.log('');
            } catch {
              /* transparency block is best-effort */
            }
          } catch (e) {
            ctx.printError(`硬件检测失败: ${e.message}`);
          }
        } else if (selected.flag === 'review') {
          try {
            const {
              handleReview
            } = require('./handlers/review');
            ctx._busy = true;
            if (ctx._replFsm) {
              ctx._replFsm.fire('input_start');
              ctx._replFsm.fire('submit');
            }
            ctx._startBusyPromptKeepalive();
            await handleReview();
            ctx._busy = false;
            if (ctx._replFsm) {
              ctx._replFsm.fire('done');
            }
          } catch (e) {
            ctx.printError(`代码审查失败: ${e.message}`);
            ctx._busy = false;
          }
          // Idempotent turn-end for the catch path above (no-op when already ready).
          if (ctx._replFsm) {
            ctx._replFsm.fire('done', {
              reason: 'error'
            });
          }
        } else if (selected.flag === 'subscribe') {
          try {
            const {
              handleDocsSubscription
            } = require('./handlers/docs');
            await handleDocsSubscription();
          } catch (e) {
            ctx.printError(`显示订阅指引失败: ${e.message}`);
          }

          // ── Claude Code aligned flag handlers ──────────────────────
        } else if (new Set(['compact', 'snip', 'config', 'context', 'diff', 'effort', 'env', 'export', 'fast', 'files', 'hooks', 'mcp', 'session', 'share', 'stats', 'status', 'summary', 'tasks', 'theme', 'branch', 'debug', 'stickers']).has(selected.flag)) {
          ctx.recoverReadlineInput();
          const cmdParsed = ctx.parseInput(selected.cmd.slice(1));
          if (cmdParsed) {
            const result = await ctx.route(cmdParsed);
            ctx.recoverReadlineInput();
            if (result === 'exit') {
              const savedMeta = ctx.ai().saveConversation();
              ctx.saveHistory(ctx.history);
              ctx.setTerminalTitle('');
              console.log('');
              console.log(ctx.c.cyan(`  ${ctx.MASCOT_MINI} `) + ctx.c.dim(ctx.getRandomFarewell()));
              ctx.printResumeRecoveryHints(savedMeta);
              console.log('');
              ctx._uninstallBusyPromptConsolePatch();
              ctx._intentionalExit = true;
              process.exit(0);
            }
          }
        } else if (selected.flag === 'compact') {
          // 菜单 /compact 孪生：门控开（默认）→ 走 compactOrchestrator 单一编排器
          // （AI 摘要优先 + 真进度条 + 写回持久化），与 router case 同一实现；
          // 门控 KHY_COMPACT_TWIN_ALIGN 关 → 逐字节回退今日 '对话已压缩'。
          const _crAlign = require('./compactResultSummary');
          if (!_crAlign.compactTwinAlignEnabled(process.env)) {
            ctx.printInfo(ctx.formatStatusMessage('压缩', '会话历史', `${(ctx.ai().getConversation ? ctx.ai().getConversation() : []).length} 条消息`));
            try {
              ctx.ai().compactConversation && ctx.ai().compactConversation();
              ctx.printSuccess('对话已压缩');
            } catch (e) {
              ctx.printError(`会话压缩失败: ${e.message}`);
            }
          } else {
            ctx._busy = true;
            if (ctx._replFsm) {
              ctx._replFsm.fire('input_start');
              ctx._replFsm.fire('submit');
            }
            ctx._startBusyPromptKeepalive();
            const spinner = ctx._makeCompactSpinner();
            const renderPhase = ctx._compactPhaseRenderer(spinner);
            try {
              const {
                compactSession
              } = require('./compactOrchestrator');
              let _opts = {
                mode: 'auto'
              };
              try {
                _opts = require('./compactInstructions').buildCompactOptions({}, process.env);
              } catch (_) {/* 压缩选项构建失败时使用默认值 */}
              await compactSession(_opts, {
                onPhase: evt => {
                  if (evt.stage === 'done') {
                    spinner.stop();
                  } else {
                    renderPhase(evt);
                  }
                }
              });
            } catch (e) {
              spinner.stop();
              ctx.printError(`会话压缩失败：${e.message}；上下文未改动，可重试或运行 khy gateway status 检查网关`);
            } finally {
              ctx._busy = false;
              if (ctx._replFsm) {
                ctx._replFsm.fire('done');
              }
            }
          }
        } else if (selected.flag === 'config') {
          const settings = (() => {
            // Portable-aware settings file; fallback to legacy ~/.khy.
            let _sf;
            try {
              _sf = ctx.path.join(require('../../../core/runtime/node/backend/src/utils/dataHome').getDataHome(), 'settings.json');
            } catch {
              _sf = ctx.path.join(ctx.os.homedir(), '.khy', 'settings.json');
            }
            return ctx.safeReadJsonSync(_sf, {
              schema: {},
              silent: true
            }).data;
          })();
          console.log(ctx.c.bold('\n  配置'));
          for (const [k, v] of Object.entries(settings)) {
            console.log(`    ${ctx.c.cyan(k)}: ${JSON.stringify(v)}`);
          }
          if (Object.keys(settings).length === 0) {
            console.log(ctx.c.dim('    未发现自定义配置'));
          }
          console.log('');
        } else if (selected.flag === 'context') {
          try {
            const hud = require('./hudRenderer');
            const state = hud.getState();
            // 占用率/余量/健康分级收敛到纯叶子 SSOT(与 CtxInspectTool / router 同源,不再自写 round 公式)。
            const {
              computeContextStats
            } = require('../../../core/runtime/node/backend/src/services/domain/session/context/ctxWindowStats.js');
            const stats = computeContextStats({
              used: state.contextWindow.used,
              limit: state.contextWindow.limit,
              sessionInput: state.sessionTokens.input,
              sessionOutput: state.sessionTokens.output,
              requestCount: state.requestCount,
              // 刀103:透传 model 供身份详情行(菜单孪生此前从不传 → stats.model 恒 '')。
              model: state.lastModel
            }, process.env);
            const statusZh = stats.status === 'critical' ? ctx.c.red('接近上限') : stats.status === 'warning' ? ctx.c.yellow('偏高') : ctx.c.green('健康');
            console.log(ctx.c.bold('\n  上下文窗口'));
            console.log(`    已使用: ${ctx._tk1(stats.used)} / ${ctx._tk0(stats.limit)} 令牌 (${stats.percentUsed}%) ${statusZh}`);
            console.log(`    剩余: ${ctx._tk1(stats.remaining)} 令牌`);
            console.log(`    会话令牌: ↑${ctx._tk1(stats.sessionInput)} ↓${ctx._tk1(stats.sessionOutput)}`);
            console.log(`    请求次数: ${stats.requestCount}`);
            // 刀103:补 router 详情行里两条交互中文孪生共漏的 模型 + 上限来源(诚实标注)。
            // 同源纯叶子 buildContextIdentityLines(不含 Requests·中文孪生自印请求次数)。
            // 门控 KHY_CONTEXT_PANEL_DETAIL 关 → [] → 逐字节回退刀103前四行。
            try {
              for (const _l of require('./contextPanelDetail').buildContextIdentityLines(stats, process.env)) {
                console.log(`    ${ctx.c.dim(_l)}`);
              }
            } catch (_) {
              /* fail-soft:略过身份行 */
            }
            // Thread4:per-category 上下文分解网格(对齐 CC /context 分类可视化)。
            // 收集真实数据源(System tools = 工具定义 JSON 估算,即 API 实发的工具
            // schema 开销),纯叶子后端逻辑生成 CC 风格 10×10 网格 + 图例。门控
            // KHY_CONTEXT_BREAKDOWN 关 / 无数据 → [] → 逐字节回退(不追加网格)。
            try {
              const {
                analyzeContextBreakdown,
                renderContextBreakdownLines
              } = require('../../../core/runtime/node/backend/src/services/domain/session/context/contextBreakdown.js');
              const {
                estimateTokens
              } = require('../../../core/runtime/node/backend/src/services/textHeuristics');
              const _sections = [];
              try {
                const {
                  getToolDefinitions
                } = require('../../../core/runtime/node/backend/src/services/toolCalling');
                const _defs = getToolDefinitions();
                if (Array.isArray(_defs) && _defs.length > 0) {
                  _sections.push({
                    name: 'System tools',
                    text: JSON.stringify(_defs)
                  });
                }
              } catch (_) {
                /* 注册表不可用则该类别省略 */
              }
              const _bd = analyzeContextBreakdown({
                contextWindow: stats.limit,
                sections: _sections,
                estimateTokens
              }, process.env);
              const _bdLines = renderContextBreakdownLines(_bd, {
                model: stats.model,
                width: 10,
                height: 10
              }, process.env);
              if (_bdLines.length > 0) {
                console.log('');
                for (const _l of _bdLines) {
                  console.log(`    ${ctx.c.dim(_l)}`);
                }
              }
              if (_bd) {
                try {
                  const {
                    analyzeContextSuggestions,
                    renderContextSuggestionLines
                  } = require('../../../core/runtime/node/backend/src/services/domain/session/context/contextSuggestions.js');
                  let _tct = null;
                  try {
                    const {
                      analyzeMessageBreakdown
                    } = require('../../../core/runtime/node/backend/src/services/domain/session/context/messageBreakdown.js');
                    const _mb = analyzeMessageBreakdown({
                      messages: ctx.ai().getConversation ? ctx.ai().getConversation() : [],
                      estimateTokens
                    }, process.env);
                    if (_mb && _mb.toolCallsByType && _mb.toolCallsByType.length > 0) {
                      _tct = _mb.toolCallsByType;
                    }
                  } catch (_) {
                    /* honest-NA */
                  }
                  const _sug = analyzeContextSuggestions({
                    percentage: _bd.percentage,
                    contextWindow: _bd.contextWindow,
                    categories: _bd.categories,
                    toolCallsByType: _tct
                  }, process.env);
                  const _sugLines = renderContextSuggestionLines(_sug, {}, process.env);
                  if (_sugLines.length > 0) {
                    console.log('');
                    for (const _l of _sugLines) {
                      console.log(`    ${ctx.c.dim(_l)}`);
                    }
                  }
                } catch (_) {
                  /* fail-soft:略过建议 */
                }
              }
            } catch (_) {
              /* fail-soft:略过分解网格 */
            }
            console.log('');
          } catch (e) {
            ctx.printError(`上下文窗口读取失败: ${e.message}`);
          }
        } else if (selected.flag === 'diff') {
          try {
            const {
              execFileSync
            } = require('child_process');
            // --no-index 在有差异时退出码为 1(execFileSync 抛),diff 文本在 e.stdout,须捕获。
            const runGit = args => {
              try {
                return {
                  stdout: execFileSync('git', args, {
                    encoding: 'utf-8',
                    timeout: 8000,
                    maxBuffer: 1 << 24
                  })
                };
              } catch (e) {
                return {
                  stdout: e && e.stdout ? String(e.stdout) : ''
                };
              }
            };
            const diff = require('./gitDiffCollect').collectWorkingTreeDiff(runGit, process.env).trim();
            if (diff) {
              // 文件级概览首屏(KHY_DIFF_OVERVIEW 默认开,与 /diff slash 入口同一口径)。
              const _collect = require('./gitDiffCollect');
              if (_collect.diffOverviewEnabled(process.env)) {
                const _ov = _collect.formatDiffOverview(_collect.summarizeDiffFiles(diff));
                for (const _line of _ov) {
                  console.log(ctx.c.dim(_line));
                }
                console.log('');
              }
              // 统一 diff 文本按行首 +/-/@@ 着色:新增绿、删除红、上下文/头部 dim。
              // 不可用 renderSideBySideDiff(它会把整份 diff 当 oldContent 与空串再做一次 LCS,
              // 导致每行都变红删除且丢弃返回值=屏上全无输出/全红)。
              console.log(require('./diffRenderer').renderDiff(diff));
            } else {
              ctx.printInfo('当前没有未提交变更');
            }
          } catch (e) {
            ctx.printError(`Git 差异读取失败: ${e.message}`);
          }
        } else if (selected.flag === 'effort') {
          ctx.printInfo('使用 /max、/high、/medium 或 /low 设置思考强度');
        } else if (selected.flag === 'env') {
          console.log(ctx.c.bold('\n  环境信息'));
          // 刀109:菜单 /env 孪生对齐键入孪生超集(承刀103/104 change-both-twins)。门控关 →
          // 逐字节回退今日行(平台/Node/工作目录/Shell/终端/Git 分支·无版本)。门控开 → 复用
          // envInfoLines SSOT 叶子(补 版本,与键入孪生逐字段一致)。
          const _envLeaf = (() => {
            try {
              return require('./envInfoLines');
            } catch {
              return null;
            }
          })();
          if (_envLeaf && _envLeaf.envInfoAlignEnabled(process.env)) {
            let _branch = '';
            try {
              _branch = require('child_process').execSync('git rev-parse --abbrev-ref HEAD', {
                encoding: 'utf-8',
                timeout: 2000
              }).trim();
            } catch (_) {
              /* not a git repo */
            }
            for (const _l of _envLeaf.buildEnvInfoLines({
              platform: process.platform,
              arch: process.arch,
              nodeVersion: process.version,
              cwd: process.cwd(),
              shell: process.env.SHELL,
              term: process.env.TERM,
              version: ctx.VERSION,
              gitBranch: _branch
            })) {
              console.log(_l);
            }
          } else {
            console.log(`    平台: ${process.platform} ${process.arch}`);
            console.log(`    Node: ${process.version}`);
            console.log(`    工作目录: ${process.cwd()}`);
            console.log(`    Shell: ${process.env.SHELL || 'N/A'}`);
            console.log(`    终端: ${process.env.TERM || 'N/A'}`);
            try {
              const {
                execSync
              } = require('child_process');
              const branch = execSync('git rev-parse --abbrev-ref HEAD', {
                encoding: 'utf-8',
                timeout: 2000
              }).trim();
              console.log(`    Git 分支: ${branch}`);
            } catch {
              /* not a git repo */
            }
          }
          console.log('');
        } else if (selected.flag === 'export') {
          try {
            const convo = ctx.ai().getConversation ? ctx.ai().getConversation() : [];
            const stamp = Date.now();
            // JSON: faithful structured dump of the live conversation.
            const jsonPath = ctx.path.join(process.cwd(), `khy-session-${stamp}.json`);
            ctx.fs.writeFileSync(jsonPath, JSON.stringify(convo, null, 2), 'utf-8');
            // Markdown: readable transcript via the shared session builder.
            let mdPath = '';
            try {
              const {
                formatSessionMarkdown
              } = require('./handlers/session');
              const liveId = ctx.ai().getLiveSessionId && ctx.ai().getLiveSessionId() || '';
              const md = formatSessionMarkdown({
                sessionId: liveId,
                title: '',
                messages: convo,
                updatedAt: stamp
              });
              mdPath = ctx.path.join(process.cwd(), `khy-session-${stamp}.md`);
              ctx.fs.writeFileSync(mdPath, md, 'utf-8');
            } catch {
              /* markdown is a bonus; JSON already written */
            }
            ctx.printSuccess(`会话已导出: ${jsonPath}${mdPath ? `\n  + ${mdPath}` : ''}`);
            ctx.printInfo('导出过去/已保存的会话可用: session export <序号|ID> [--format md|json]');
          } catch (e) {
            ctx.printError(`导出失败: ${e.message}`);
          }
        } else if (selected.flag === 'local') {
          ctx._toggleLocalMode();
        } else if (selected.flag === 'fast') {
          ctx._fastMode = !ctx._fastMode;
          ctx.printSuccess(`快速模式已${ctx._fastMode ? '开启' : '关闭'}`);
        } else if (selected.flag === 'files') {
          try {
            const {
              execSync
            } = require('child_process');
            const files = execSync('git ls-files', {
              encoding: 'utf-8',
              timeout: 5000
            }).trim().split('\n');
            console.log(ctx.c.bold(`\n  仓库文件（${files.length} 个）:`));
            ctx.printLines(files.slice(0, 30).join('\n'), '    ');
            if (files.length > 30) {
              console.log(ctx.c.dim(`    ... 其余 ${files.length - 30} 个文件未展开`));
            }
            console.log('');
          } catch (e) {
            ctx.printError(`文件列表读取失败: ${e.message}`);
          }
        } else if (selected.flag === 'hooks') {
          try {
            const hookSystem = require('./hooks/hookSystem');
            const count = hookSystem.registry.count;
            console.log(ctx.c.bold(`\n  Hook 注册情况（共 ${count} 个）`));
            for (const ev of hookSystem.registry.events) {
              const hooks = hookSystem.registry.getHooks(ev);
              if (hooks.length > 0) {
                console.log(`    ${ev}: ${hooks.length} hook(s)`);
              }
            }
            console.log('');
          } catch (e) {
            ctx.printError(`Hook 信息读取失败: ${e.message}`);
          }
        } else if (selected.flag === 'mcp') {
          try {
            const mcp = require('../../../core/runtime/node/backend/src/services/mcp/index');
            const cfg = mcp.loadConfig(process.env.KHYQUANT_CWD || process.cwd());
            const configured = Object.keys(cfg && cfg.mcpServers || {});
            const connected = typeof mcp.getConnectedServers === 'function' ? mcp.getConnectedServers() : [];
            console.log(ctx.c.bold(`\n  MCP 服务（已配置 ${configured.length} · 已连接 ${connected.length}）`));
            if (configured.length === 0) {
              console.log('    暂无已配置的 MCP 服务。');
            } else {
              for (const name of configured) {
                const mark = connected.includes(name) ? ctx.c.green('●已连接') : ctx.c.gray('○未连接');
                console.log(`    ${mark}  ${name}`);
              }
            }
            console.log(ctx.c.gray('\n  配置文件: ~/.khy/mcp.json（项目级 <项目>/.khy/mcp.json）'));
            console.log(ctx.c.gray('  添加服务: khy mcp add <名> [--scope user|project] [--env K=V] -- <命令> [参数…]'));
            console.log(ctx.c.gray('  发现预设: khy mcp presets（内置常用开源 server，可一键 khy mcp add <预设名>）'));
            console.log(ctx.c.gray('  查看详情: khy mcp show <名>　验证连接: khy mcp test <名>　启停: khy mcp enable|disable <名>'));
            console.log(ctx.c.gray('  开关自动连接: KHY_MCP_AUTOCONNECT=false 可禁用'));
            console.log('');
          } catch (e) {
            ctx.printError(`MCP 状态读取失败: ${e.message}`);
          }
        } else if (selected.flag === 'session') {
          const elapsed = ((Date.now() - ctx._sessionStart) / 1000 / 60).toFixed(1);
          console.log(ctx.c.bold('\n  会话信息'));
          console.log(`    时长: ${elapsed} 分钟`);
          console.log(`    版本: ${ctx.VERSION}`);
          console.log('');
        } else if (selected.flag === 'share') {
          ctx.printInfo('CLI 模式暂不支持分享。');
        } else if (selected.flag === 'stats') {
          try {
            const hud = require('./hudRenderer');
            const s = hud.getState();
            console.log(ctx.c.bold('\n  会话统计'));
            console.log(`    请求次数: ${s.requestCount}`);
            console.log(`    令牌用量: ↑${ctx._tk1(s.sessionTokens.input)} ↓${ctx._tk1(s.sessionTokens.output)}，总计 ${ctx._tk1(s.sessionTokens.total)}`);
            console.log(`    已使用工具: ${s.toolHistory.length}`);
            console.log(`    活跃代理: ${s.activeAgents.length}`);
            // 刀104:补 router /stats(router.js:1679)已呈现、两交互中文孪生共漏的对话构成
            // (消息按角色分布)——走 ai.getConversationStats() live 数据,fail-soft。
            try {
              const _cs = ctx.ai().getConversationStats && ctx.ai().getConversationStats();
              for (const _l of require('./statsConversationLines').buildConversationCompositionLines(_cs, process.env)) {
                console.log(`    ${_l}`);
              }
            } catch (_) {
              /* fail-soft:略过对话构成行 */
            }
            console.log('');
          } catch (e) {
            ctx.printError(`统计读取失败: ${e.message}`);
          }
        } else if (selected.flag === 'status') {
          try {
            const hud = require('./hudRenderer');
            hud.refreshGit();
            const s = hud.getState();
            // 刀111:菜单 /status 孪生对齐 刀101 已富化的键入 /status 孪生(repl.js:4715)——补同一
            // statusPanelExtras 叶子的 模型/账户/git ahead-behind。router(刀94)+键入孪生(刀101)早已走此
            // 叶子,菜单孪生却仍只印 分支/活跃工具/活跃代理/上下文窗口(漏 模型/账户/gitSuffix)= 同一命令
            // 第三处实现的残留 drift(呈现侧未接 half-wired)。复用同一叶子(模型友好名走 formatModelLabel
            // SSOT 由此壳注入),渲染留壳;门控 KHY_STATUS_PANEL_DETAIL 关 → 三片全空 → 逐字节回退刀111前。
            // 刻意不动菜单孪生特有的 活跃工具/活跃代理(既存面差异·超本刀范围)。
            let extras = {
              model: null,
              account: null,
              gitSuffix: ''
            };
            try {
              const {
                buildStatusPanelExtras
              } = require('./statusPanelExtras');
              const {
                formatModelLabel
              } = require('./ccModelName');
              extras = buildStatusPanelExtras(s, {
                formatModelLabel
              }, process.env);
            } catch {
              /* fail-soft:额外三片失败绝不影响主 /status */
            }
            console.log(ctx.c.bold('\n  状态'));
            if (extras.model) {
              console.log(`    模型: ${extras.model}`);
            }
            if (extras.account) {
              console.log(`    账户: ${extras.account}`);
            }
            if (s.git.branch) {
              console.log(`    分支: ${s.git.branch}${s.git.dirty ? ` (${s.git.dirtyCount} 处变更)` : ''}${extras.gitSuffix}`);
            }
            if (s.activeTool) {
              console.log(`    活跃工具: ${s.activeTool.name}`);
            }
            if (s.activeAgents.length > 0) {
              console.log(`    活跃代理: ${s.activeAgents.map(a => a.name).join(', ')}`);
            }
            console.log(`    上下文窗口: ${Math.round(s.contextWindow.used / 1000)}k/${Math.round(s.contextWindow.limit / 1000)}k`);
            console.log('');
          } catch (e) {
            ctx.printError(`状态读取失败: ${e.message}`);
          }
        } else if (selected.flag === 'mind') {
          ctx._renderTaskMindMap('manual');
        } else if (selected.flag === 'summary') {
          ctx.printInfo(ctx.formatStatusMessage('生成', '会话摘要', `${(ctx.ai().getConversation ? ctx.ai().getConversation() : []).length} 条消息`));
          try {
            const convo = ctx.ai().getConversation ? ctx.ai().getConversation() : [];
            ctx.printInfo(`当前会话共有 ${convo.length} 条消息，可继续让 AI 生成摘要。`);
          } catch (e) {
            ctx.printError(`会话摘要生成失败: ${e.message}`);
          }
        } else if (selected.flag === 'tasks') {
          await ctx._handleTasksCommand('');
        } else if (selected.flag === 'theme') {
          // 刀112:菜单 /theme 孪生对齐 live 主题注册表(cli/themeRegistry.js·8 套主题·
          // 被 router /theme→/skin list + aiRenderer + TUI 消费)。此前硬编码 "主题: dark(默认)"
          // 无视注册表 = 呈现侧未接的 half-wired 幽灵显示(用户 /skin set dracula 明明生效)。
          // 复用 listThemes() SSOT + 纯叶子 themePanelLines 排版;门控 KHY_THEME_PANEL 关 /
          // 注册表读空 → [] → 逐字节回退刀112前单行 printInfo。
          let _themeLines = [];
          try {
            const _tp = require('./themePanelLines');
            if (_tp.themePanelEnabled(process.env)) {
              const tr = require('./themeRegistry');
              try {
                tr.init && tr.init();
              } catch {
                /* 已初始化则忽略 */
              }
              _themeLines = _tp.buildThemePanelLines(tr.listThemes(), process.env);
            }
          } catch {
            /* fail-soft:主题面板失败绝不影响菜单 */
          }
          if (_themeLines.length > 0) {
            console.log(ctx.c.bold('\n  主题'));
            for (const _l of _themeLines) {
              console.log(_l);
            }
            console.log('');
          } else {
            ctx.printInfo('主题: dark（默认），可使用 /config 设置自定义主题。');
          }
        } else if (selected.flag === 'branch') {
          try {
            const {
              execSync
            } = require('child_process');
            const branches = execSync('git branch -a', {
              encoding: 'utf-8',
              timeout: 5000
            }).trim();
            console.log(ctx.c.bold('\n  Git 分支'));
            console.log(branches.split('\n').map(b => `    ${b.trim()}`).join('\n'));
            console.log('');
          } catch (e) {
            ctx.printError(`分支信息读取失败: ${e.message}`);
          }
        } else if (selected.flag === 'debug') {
          // 刀113:菜单 /debug 孪生从静态提示接到 live 工具调用查看器。此前只印一行提示
          // (且指向 /debug <tool_name>,而真查看器是 /debug-tool-call —— 提示误导)。复用
          // 与 handleDebugToolCall 同一底座(sessionForestService.getCurrentSessionId +
          // sessionPersistence.buildConversationChain + debugToolCall 叶子 extractToolCalls/
          // formatToolCallDebug)内联渲染本会话最近 5 次工具调用 = 呈现侧接上 half-wired。
          // 双门控:KHY_DEBUG_MENU_INLINE(菜单内联)+ KHY_DEBUG_TOOL_CALL(底层特性)任一关、
          // 或无会话 / 无工具调用 / fail-soft → 逐字节回退刀113前静态提示行。
          let _dbgShown = false;
          try {
            const dbg = require('./debugToolCall');
            if (dbg.menuInlineEnabled(process.env) && dbg.isEnabled(process.env)) {
              let _sid = null;
              try {
                _sid = require('../../../core/runtime/node/backend/src/services/domain/session/session/sessionForestService.js').getCurrentSessionId();
              } catch {
                /* best-effort */
              }
              if (_sid) {
                let _chain = [];
                try {
                  _chain = require('../../../core/runtime/node/backend/src/services/sessionPersistence').buildConversationChain(_sid);
                } catch {
                  _chain = [];
                }
                const _pairs = dbg.extractToolCalls(_chain, {
                  limit: 5
                });
                if (_pairs.length > 0) {
                  console.log(ctx.c.bold('\n  最近工具调用'));
                  console.log(dbg.formatToolCallDebug(_pairs, {}));
                  console.log(ctx.c.dim('    更多历史:/debug-tool-call [N]'));
                  console.log('');
                  _dbgShown = true;
                }
              }
            }
          } catch {
            /* fail-soft:调试面板失败绝不影响菜单 */
          }
          if (!_dbgShown) {
            ctx.printInfo('调试模式：使用 /debug <tool_name> 调试最近一次工具调用。');
          }
        } else if (selected.flag === 'stickers') {
          const stickers = ['(╯°□°)╯︵ ┻━┻', '┬─┬ノ( º _ ºノ)', '( •_•)>⌐■-■', '(⌐■_■)', '\\(^_^)/', '(>_<)', '(◕‿◕)', '(ノಠ益ಠ)ノ彡┻━┻'];
          console.log('\n  ' + stickers[Math.floor(Math.random() * stickers.length)] + '\n');
        } else if (selected.flag === 'effort-max') {
          ctx._effortLevel = 'max';
          ctx.printSuccess('思考强度已切换为 MAX — AI 将使用最高精度');
        } else if (selected.flag === 'checkpoint') {
          try {
            const cwd = process.env.KHYQUANT_CWD || process.cwd();
            const ckptSvc = require('../../../core/runtime/node/backend/src/services/domain/workspace/workspace/checkpointService.js');
            const ckResult = ckptSvc.saveCheckpoint(cwd, {
              message: '手动检查点',
              mode: 'auto'
            });
            ctx.printSuccess(`检查点已保存: ${ckResult.id} (${ckResult.mode}, ${ckResult.files || 0} 文件)`);
          } catch (e) {
            ctx.printError(`检查点保存失败: ${e.message}`);
          }
        } else if (selected.flag === 'rollback') {
          try {
            const cwd = process.env.KHYQUANT_CWD || process.cwd();
            const ckptSvc = require('../../../core/runtime/node/backend/src/services/domain/workspace/workspace/checkpointService.js');
            const ckList = ckptSvc.listCheckpoints(cwd);
            if (!ckList || ckList.length === 0) {
              ctx.printWarn('没有可用的检查点。使用 /checkpoint 手动保存，或等待 AI 对话自动保存。');
            } else {
              const recent = ckList.slice(-10).reverse();
              const choices = recent.map(ck => ({
                name: `${ck.id}  ${ck.mode}  ${new Date(ck.timestamp).toLocaleString()}  ${(ck.message || '').slice(0, 40)}`,
                value: ck.id
              }));
              const {
                selected: chosenId
              } = await ctx.inqPrompt([{
                type: 'list',
                name: 'selected',
                message: '选择要回滚到的检查点:',
                choices
              }]);
              if (chosenId) {
                ckptSvc.restoreCheckpoint(cwd, chosenId);
                ctx.printSuccess(`已回滚到检查点: ${chosenId}`);
              }
            }
          } catch (e) {
            ctx.printError(`回滚失败: ${e.message}`);
          }
        } else if (selected.flag === 'worktree') {
          // Bare /worktree (picker / no args) → show usage. Args go through the
          // /worktree regex handler below (this exact-match path excludes spaces).
          try {
            const {
              runWorktreeCommand
            } = require('./repl/worktreeCommand');
            await runWorktreeCommand('', {
              onCwdChange: t => {
                ctx._atCurrentDir = t;
              }
            });
          } catch (e) {
            ctx.printError(`/worktree 执行失败: ${e.message}`);
          }
        } else if (selected.flag === 'snip') {
          // /snip — 手动裁剪近期消息以省上下文(与 /force-snip 同效果)。
          try {
            const aiMod = ctx.ai();
            if (typeof aiMod.snipConversation !== 'function') {
              ctx.printError('snip 不可用');
            } else {
              const snipResult = aiMod.snipConversation({});
              if (!snipResult || snipResult.success === false) {
                ctx.printError(snipResult?.error || 'snip 失败');
              } else if (snipResult.changed === false) {
                ctx.printInfo(`无可裁剪内容：当前消息 ${snipResult.previousCount}`);
              } else {
                ctx.printSuccess(`已裁剪 ${snipResult.removedCount} 条消息：${snipResult.previousCount} -> ${snipResult.nextCount}`);
              }
            }
          } catch (e) {
            ctx.printError(`snip 失败: ${e.message}`);
          }
        } else if (selected.flag === 'desktop') {
          // /desktop — 开关鼠标/键盘/窗口自动化。
          try {
            const {
              handleDesktop
            } = require('./handlers/desktop');
            await handleDesktop('', [], {});
          } catch (e) {
            ctx.printError(`桌面操控操作失败: ${e.message}`);
          }
        }
      } else if (selected.cmd === '/new' || selected.cmd === '/reset') {
        // ── /new · /reset — 新建/重置会话(清后端历史 + 复位网关熔断 + 清可见 transcript) ──
        try {
          require('./ai').clearHistory();
        } catch {
          /* best-effort */
        }
        try {
          require('./sessionClear').resetGatewayBreakerOnSessionClear(process.env);
        } catch {
          /* best-effort */
        }
        ctx.printInfo('会话已清空，开始新的对话');
        ctx.recoverReadlineInput();
        ctx.rl.prompt();
        return {
          __replReturn: true,
          value: undefined
        };
      } else if (selected.cmd === '/study') {
        // ── /study — study mode toggle (no password required) ──
        try {
          const aiMod = ctx.ai();
          // Parse action from the trimmed text (trimmed is just "/study" from picker)
          const studyState = aiMod.isStudyMode ? aiMod.isStudyMode() : false;
          // Prompt user for action
          const {
            action
          } = await ctx.inqPrompt([{
            type: 'list',
            name: 'action',
            message: `学习模式: ${studyState ? ctx.c.green('开启') : ctx.c.dim('关闭')}`,
            choices: [{
              name: studyState ? '关闭学习模式' : '开启学习模式',
              value: studyState ? 'off' : 'on'
            }, {
              name: '查看状态',
              value: 'status'
            }, {
              name: '取消',
              value: 'cancel'
            }]
          }]);
          if (action === 'status') {
            ctx.printInfo(`学习模式当前状态: ${studyState ? ctx.c.green('开启') : ctx.c.dim('关闭')}`);
          } else if (action === 'on') {
            if (studyState) {
              ctx.printInfo('学习模式已处于激活状态');
            } else {
              // Study mode is no longer password-gated — enable directly.
              aiMod.enableStudyMode && aiMod.enableStudyMode();
              console.log('');
              ctx.printSuccess('学习模式已开启！');
              console.log(ctx.c.dim('  现在你可以向 AI 提问关于本项目的一切'));
              console.log(ctx.c.dim('  建议先运行 knowledge self 查看当前能力边界与学习路径'));
              console.log('');
            }
          } else if (action === 'off') {
            if (!studyState) {
              ctx.printInfo('学习模式已处于关闭状态');
            } else {
              aiMod.disableStudyMode && aiMod.disableStudyMode();
              ctx.printSuccess('学习模式已关闭');
            }
          }
        } catch (e) {
          ctx.printError(`学习模式操作失败: ${e.message}`);
        }
      } else if (selected.cmd === '/role') {
        // ── /role — 角色扮演(本次对话生效) ──
        try {
          const {
            handleRole
          } = require('./handlers/role');
          await handleRole('', [], {});
        } catch (e) {
          ctx.printError(`角色扮演操作失败: ${e.message}`);
        }
      } else if (selected.cmd === '/trace') {
        // ── /trace — 调试追踪开关 ──
        try {
          const {
            handleTrace
          } = require('./handlers/trace');
          await handleTrace('', [], {});
        } catch (e) {
          ctx.printError(`追踪开关操作失败: ${e.message}`);
        }
      } else if (selected.cmd === '/pool') {
        // ── /pool — API Key 池状态 ──
        try {
          const {
            handlePool
          } = require('./handlers/pool');
          await handlePool('status', [], {});
        } catch (e) {
          ctx.printError(`Key 池操作失败: ${e.message}`);
        }
      } else if (selected.cmd === '/optimize') {
        // ── /optimize — AI 自我优化 ──
        try {
          const {
            handleOptimize
          } = require('./handlers/optimize');
          await handleOptimize('', [], {});
        } catch (e) {
          ctx.printError(`自优化操作失败: ${e.message}`);
        }
      } else if (selected.cmd === '/mind' || selected.flag === 'mind') {
        // ── /mind — 思维导图(认知双图) ──
        try {
          ctx._renderTaskMindMap('manual');
        } catch (e) {
          ctx.printError(`思维导图操作失败: ${e.message}`);
        }
      } else if (selected.cmd === '/folded') {
        // ── /folded — 折叠明细 ──
        try {
          const shown = ctx._printFoldedStatusDetails();
          if (!shown) {
            ctx.printInfo('暂无折叠状态明细');
          }
        } catch (e) {
          ctx.printError(`折叠明细操作失败: ${e.message}`);
        }
      } else if (selected.route) {
        ctx.recoverReadlineInput();
        const cmdParsed = ctx.parseInput(selected.route);
        if (cmdParsed) {
          const result = await ctx.route(cmdParsed);
          ctx.recoverReadlineInput();
          if (result === 'exit') {
            const savedMeta = ctx.ai().saveConversation();
            ctx.saveHistory(ctx.history);
            ctx.setTerminalTitle('');
            console.log('');
            console.log(ctx.c.cyan(`  ${ctx.MASCOT_MINI} `) + ctx.c.dim(ctx.getRandomFarewell()));
            ctx.printResumeRecoveryHints(savedMeta);
            console.log('');
            ctx._uninstallBusyPromptConsolePatch();
            ctx._intentionalExit = true;
            process.exit(0);
          }
        }
      } else {
        // No flag/route defined — try routing the command name directly
        ctx.recoverReadlineInput();
        const cmdParsed = ctx.parseInput(selected.cmd.slice(1)); // strip leading '/'
        if (cmdParsed) {
          const result = await ctx.route(cmdParsed);
          ctx.recoverReadlineInput();
          if (result === 'exit') {
            const savedMeta = ctx.ai().saveConversation();
            ctx.saveHistory(ctx.history);
            ctx.setTerminalTitle('');
            console.log('');
            console.log(ctx.c.cyan(`  ${ctx.MASCOT_MINI} `) + ctx.c.dim(ctx.getRandomFarewell()));
            ctx.printResumeRecoveryHints(savedMeta);
            console.log('');
            ctx._uninstallBusyPromptConsolePatch();
            ctx._intentionalExit = true;
            process.exit(0);
          }
        }
      }
    } catch (e) {
      /* command handler error */
    }
    ctx.recoverReadlineInput();
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }
  return {
    __replReturn: false
  };
}

module.exports = { runSlashCommandPath };
