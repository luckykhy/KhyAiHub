'use strict';

/**
 * codexAdapter — 把模型 provider 增删改查落到 Codex CLI 的
 * `~/.codex/config.toml` 的 `[model_providers.<id>]` 表。
 *
 * 写路径复用既有正门 `ccSwitch/codexWriter.setCodexUpstreamConfigOnly`
 * (config-only 切换:key 写进 provider 表的 `experimental_bearer_token`,
 * auth.json 只保留官方登录)——本文件不复制 TOML 写逻辑,只做形状适配:
 * 把统一契约(`configPath/list/get/add/remove/usable`)映射到该写者与
 * config.toml 的正则解析。契约同其它 adapter:fail-soft、merge-write、
 * remove 带 confirmed 闸门、结果只回脱敏 key。
 */

const path = require('path');

const S = require('./_shared');

const APP = 'codex';

function _writer() {
  return require('../../config/ccSwitch/codexWriter');
}

/** ~/.codex/config.toml(CODEX_HOME / HOME 覆盖与 _shared 惯例对齐)。 */
function configPath(env = process.env) {
  return _writer().resolveCodexConfigPaths(env).configPath;
}

/** Codex 配置目录(~/.codex 或 ~/.config/codex,已有 config.toml 者优先)。 */
function configDir(env = process.env) {
  return _writer().resolveCodexConfigPaths(env).dir;
}

/** ~/.codex/auth.json(官方登录文件;本适配器默认不碰,仅 removeKeys 时清 key)。 */
function authPath(env = process.env) {
  return _writer().resolveCodexConfigPaths(env).authPath;
}

function _unquote(raw) {
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return raw;
  }
}

/** 解析 preamble(model/model_provider)与全部 [model_providers.*] 表。 */
function _parse(content) {
  const lines = String(content || '').split('\n');
  const preamble = {};
  const tables = new Map();
  let current = null;
  for (const line of lines) {
    const sec = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (sec) {
      const name = sec[1].trim();
      current = name.startsWith('model_providers.') ? name.slice('model_providers.'.length) : null;
      if (current && !tables.has(current)) tables.set(current, {});
      continue;
    }
    const strM = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*"((?:\\.|[^"\\])*)"/);
    if (strM) {
      const key = strM[1];
      const val = _unquote(strM[2]);
      if (current) {
        tables.get(current)[key] = val;
      } else if (key === 'model' || key === 'model_provider') {
        preamble[key] = val;
      }
      continue;
    }
    const boolM = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(true|false)\s*$/);
    if (boolM && current) {
      tables.get(current)[boolM[1]] = boolM[2] === 'true';
    }
  }
  return { preamble, tables };
}

function _load(env) {
  const file = configPath(env);
  const text = S.readIfExists(file);
  return { file, content: text || '', parsed: _parse(text || '') };
}

function _providerView(id, fields, preamble) {
  const active = preamble.model_provider === id;
  const model = active ? preamble.model || '' : '';
  return {
    id,
    name: fields.name || id,
    endpoint: fields.base_url || '',
    hasKey: Boolean(fields.experimental_bearer_token),
    models: model ? [model] : [],
    defaultModel: model,
    active,
    wireApi: fields.wire_api || '',
    requiresOpenaiAuth: fields.requires_openai_auth === true,
  };
}

function _allViews(parsed) {
  return [...parsed.tables.entries()].map(([id, fields]) => _providerView(id, fields, parsed.preamble));
}

function list(env = process.env) {
  try {
    const { parsed } = _load(env);
    return {
      success: true,
      app: APP,
      providers: _allViews(parsed),
      model: parsed.preamble.model || '',
    };
  } catch (e) {
    return { success: false, app: APP, error: String((e && e.message) || e) };
  }
}

function get(target, env = process.env) {
  try {
    const { parsed } = _load(env);
    const id = _writer().sanitizeProviderName(target || '');
    if (!id || !parsed.tables.has(id)) {
      return { success: false, app: APP, error: `provider not found: ${target || '(空)'}` };
    }
    return { success: true, app: APP, provider: _providerView(id, parsed.tables.get(id), parsed.preamble) };
  } catch (e) {
    return { success: false, app: APP, error: String((e && e.message) || e) };
  }
}

/**
 * 增/改(upsert,幂等):委托 codexWriter 重写该 provider 表并置顶层
 * model_provider/model。key 只进表的 experimental_bearer_token(官方要求),
 * auth.json 不动(preserveOfficialLogin 默认 true)。
 */
function add({ provider, model, apiKey, endpoint, wireApi, protocol, requiresOpenaiAuth } = {}, env = process.env) {
  try {
    const providerName = String(provider || '').trim();
    if (!providerName) {
      return { success: false, app: APP, error: 'provider is required' };
    }
    const writer = _writer();
    const resolvedKey = S.resolveApiKey(writer.sanitizeProviderName(providerName), apiKey);
    const resolvedEndpoint = endpoint || S.resolveEndpoint(providerName, '');
    const resolvedModel = model || S.resolveModel(providerName, '');
    const resolvedWireApi =
      wireApi || (String(protocol || '').toLowerCase() === 'openai_responses' ? 'responses' : 'chat');

    const r = writer.setCodexUpstreamConfigOnly({
      providerName,
      baseUrl: resolvedEndpoint,
      model: resolvedModel,
      apiKey: resolvedKey.key || undefined,
      wireApi: resolvedWireApi,
      requiresOpenaiAuth: requiresOpenaiAuth === true,
      env,
    });
    if (!r || r.success !== true) {
      return { success: false, app: APP, error: (r && r.error) || 'codex 配置写入失败' };
    }
    return {
      success: true,
      app: APP,
      action: 'add',
      provider: r.provider,
      model: r.model,
      endpoint: r.baseUrl,
      keySource: resolvedKey.source,
      keyMasked: S.maskKey(resolvedKey.key),
      file: r.configPath,
      error: r.error || undefined,
      detail: r.detail,
    };
  } catch (e) {
    return { success: false, app: APP, error: String((e && e.message) || e) };
  }
}

/** 从 preamble 删除一个顶层键(与 codexWriter.upsertPreambleKey 对偶)。 */
function _removePreambleKey(content, key) {
  const lines = String(content || '').split('\n');
  const firstSection = lines.findIndex((l) => /^\s*\[/.test(l));
  const headEnd = firstSection < 0 ? lines.length : firstSection;
  const re = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`);
  const head = lines.slice(0, headEnd).filter((l) => !re.test(l));
  return head.concat(lines.slice(headEnd)).join('\n');
}

function remove({ target, confirmed, removeKeys } = {}, env = process.env) {
  try {
    const writer = _writer();
    const id = writer.sanitizeProviderName(target || '');
    const { file, content, parsed } = _load(env);
    if (!id || !parsed.tables.has(id)) {
      return { success: false, app: APP, error: `provider not found: ${target || '(空)'}` };
    }
    const wasActive = parsed.preamble.model_provider === id;
    const hadToken = Boolean((parsed.tables.get(id) || {}).experimental_bearer_token);

    if (!confirmed) {
      return {
        success: true,
        app: APP,
        action: 'remove',
        preview: true,
        confirmed: false,
        target: id,
        willRemoveKeys: Boolean(removeKeys),
        message: `将从 ${APP} 的 config.toml 删除 provider「${id}」的表${wasActive ? '并清除顶层 model_provider/model 指向' : ''}${removeKeys ? '，并清除 auth.json 里的 OPENAI_API_KEY' : ''}。回复「确认删除」以执行。`,
      };
    }

    let next = writer.removeTomlSection(content, `model_providers.${id}`);
    if (wasActive) {
      next = _removePreambleKey(_removePreambleKey(next, 'model_provider'), 'model');
    }
    S.atomicWrite(file, next.endsWith('\n') ? next : `${next}\n`);

    let keyRemoved = hadToken;
    if (removeKeys) {
      // 官方登录文件:只摘 OPENAI_API_KEY 一个键;摘空了整文件一并删除。
      const authFile = authPath(env);
      const authText = S.readIfExists(authFile);
      if (authText != null) {
        try {
          const auth = JSON.parse(authText) || {};
          if (auth.OPENAI_API_KEY !== undefined) {
            delete auth.OPENAI_API_KEY;
            keyRemoved = true;
            if (Object.keys(auth).length === 0) {
              require('fs').unlinkSync(authFile);
            } else {
              S.atomicWrite(authFile, `${JSON.stringify(auth, null, 2)}\n`);
            }
          }
        } catch {
          /* auth.json 损坏:已删 provider 表,登录文件留原样并在结果里说明 */
        }
      }
    }

    return {
      success: true,
      app: APP,
      action: 'remove',
      confirmed: true,
      target: id,
      activeWasRemoved: wasActive,
      keyRemoved,
      file,
    };
  } catch (e) {
    return { success: false, app: APP, error: String((e && e.message) || e) };
  }
}

/** 反向读取(khy 消费侧):含表内 bearer token 的可用视图(key 仅进程内流转)。 */
function usable(env = process.env) {
  try {
    const { parsed } = _load(env);
    const providers = [...parsed.tables.entries()].map(([id, fields]) => {
      const view = _providerView(id, fields, parsed.preamble);
      return {
        id,
        endpoint: view.endpoint,
        apiKey: fields.experimental_bearer_token || '',
        models: view.models,
        defaultModel: view.defaultModel,
      };
    });
    return { success: true, app: APP, providers };
  } catch (e) {
    return { success: false, app: APP, error: String((e && e.message) || e) };
  }
}

module.exports = { configPath, configDir, authPath, list, get, add, remove, usable };
