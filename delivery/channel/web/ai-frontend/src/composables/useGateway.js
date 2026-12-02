import { ref } from 'vue';
import request from '@/api/request';
import { unwrap } from '@/api/unwrap';
import { useLoadError, loadInto } from '@/api/loadError';

/**
 * Composable for AI Gateway admin state.
 */
export function useGateway() {
  const status = ref(null);
  const pool = ref(null);
  const config = ref(null);
  const modelCatalog = ref([]);
  const catalogEdges = ref([]);
  const catalogSources = ref(null);
  const slots = ref(null);
  const protocols = ref([]);
  const plugins = ref([]);
  const oauth = ref(null);
  const oauthProviders = ref([]);
  const tls = ref(null);
  const upstream = ref(null);
  const upstreamBusy = ref('');
  const loading = ref(false);
  const modelSlots = ref(null);
  const imageConfig = ref(null);
  // 一次 fetchAll 并发十几个读取，共用一条错误位：后到的覆盖先到的。宁可只报
  // 其中一条，也不要「半数接口失败」在页面上渲染成一份干净的空列表。
  const loadError = useLoadError();

  async function fetchStatus() {
    loading.value = true;
    try {
      const next = await loadInto('网关状态', loadError, async () =>
        unwrap(await request.get('/api/ai-gateway/status'))
      );
      if (next) status.value = next;
    } finally {
      loading.value = false;
    }
  }

  async function fetchPool() {
    const next = await loadInto('密钥池', loadError, async () =>
      unwrap(await request.get('/api/ai-gateway/pool'))
    );
    if (next) pool.value = next;
  }

  async function fetchConfig() {
    const next = await loadInto('网关配置', loadError, async () =>
      unwrap(await request.get('/api/ai-gateway/config'))
    );
    if (next) config.value = next;
  }

  async function fetchSlots() {
    const next = await loadInto('槽位配置', loadError, async () =>
      unwrap(await request.get('/api/ai-gateway/slots'))
    );
    if (next) slots.value = next;
  }

  async function fetchModelCatalog() {
    const next = await loadInto('模型列表', loadError, async () =>
      unwrap(await request.get('/api/ai-gateway/models')) || []
    );
    // 读失败时保留上一次的好数据：写回 [] 就是把「读不到」说成「没有模型」。
    if (next) modelCatalog.value = next;
  }

  /** Load models via SSE stream for progress feedback. Returns the full data array.
   *  Accepts an optional AbortSignal so keep-alive re-activation can cancel a
   *  dangling stream instead of leaking the EventSource + safety timer. */
  async function fetchModelCatalogStream(onProgress, signal) {
    return new Promise((resolve) => {
      const base = (import.meta.env.VITE_AI_API_BASE_URL || '').replace(/\/$/, '');
      const url = `${base}/api/models/stream`;
      const es = new EventSource(url);
      let data = [];
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(safetyTimer);
        if (signal) signal.removeEventListener('abort', onAbort);
        try {
          es.close();
        } catch {
          /* already closed */
        }
        resolve(val);
      };
      const onAbort = () => finish(data);
      if (signal) {
        if (signal.aborted) {
          finish(data);
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      es.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          if (msg.type === 'progress') {
            onProgress?.(msg);
          } else if (msg.type === 'done') {
            data = msg.data || [];
            finish(data);
          } else if (msg.type === 'error') {
            finish([]);
          }
        } catch {
          /* ignore malformed */
        }
      };
      es.onerror = () => finish(data);
      // Timeout safety: 60s max — cancellable via finish() so it never dangles.
      const safetyTimer = setTimeout(() => finish(data), 60000);
    });
  }

  // Unified multi-pivot catalog: the single joined edge list (providers + keys +
  // env maps + image/video namespaces). Powers every "by-*" view; see
  // composables/useModelPivots.js for the client-side grouping.
  async function fetchCatalog() {
    const payload = await loadInto('模型目录', loadError, async () =>
      unwrap(await request.get('/api/ai-gateway/catalog')) || {}
    );
    if (!payload) return;
    catalogEdges.value = Array.isArray(payload.edges) ? payload.edges : [];
    catalogSources.value = payload.sources || null;
  }

  async function fetchProtocols() {
    const next = await loadInto('协议列表', loadError, async () =>
      unwrap(await request.get('/api/ai-gateway/protocols'))
    );
    if (next) protocols.value = next.protocols || [];
  }

  async function fetchPlugins() {
    const next = await loadInto('插件列表', loadError, async () =>
      unwrap(await request.get('/api/ai-gateway/plugins'))
    );
    if (next) plugins.value = next;
  }

  async function fetchOAuth() {
    const next = await loadInto('OAuth 状态', loadError, async () =>
      unwrap(await request.get('/api/ai-gateway/oauth/status'))
    );
    if (next) oauth.value = next;
  }

  async function fetchOAuthProviders() {
    const payload = await loadInto('OAuth 提供商', loadError, async () =>
      unwrap(await request.get('/api/ai-gateway/oauth/providers')) || {}
    );
    if (!payload) return null;
    oauthProviders.value = Array.isArray(payload.providers) ? payload.providers : [];
    if (payload.status && typeof payload.status === 'object') {
      oauth.value = payload.status;
    }
    return payload;
  }

  async function fetchTls() {
    const next = await loadInto('TLS 状态', loadError, async () =>
      unwrap(await request.get('/api/ai-gateway/tls/status'))
    );
    if (next) tls.value = next;
  }

  async function togglePlugin(name, enabled) {
    await request.post(`/api/ai-gateway/plugins/${name}/toggle`, { enabled });
    await fetchPlugins();
  }

  async function refreshOAuth(provider) {
    await request.post(`/api/ai-gateway/oauth/${provider}/refresh`);
    await Promise.all([fetchOAuth(), fetchOAuthProviders()]);
  }

  async function fetchOAuthCredential(provider) {
    const res = await request.get(`/api/ai-gateway/oauth/credentials/${provider}`);
    return unwrap(res);
  }

  async function saveOAuthCredentials(provider, payload) {
    const res = await request.put(`/api/ai-gateway/oauth/credentials/${provider}`, payload);
    await Promise.all([fetchOAuth(), fetchOAuthProviders()]);
    return unwrap(res);
  }

  async function deleteOAuthCredentials(provider) {
    await request.delete(`/api/ai-gateway/oauth/credentials/${provider}`);
    await Promise.all([fetchOAuth(), fetchOAuthProviders()]);
  }

  async function startTls(opts = {}) {
    await request.post('/api/ai-gateway/tls/start', opts);
    await fetchTls();
  }

  async function stopTls() {
    await request.post('/api/ai-gateway/tls/stop');
    await fetchTls();
  }

  async function fetchUpstream() {
    const next = await loadInto('上游服务状态', loadError, async () =>
      unwrap(await request.get('/api/upstream/status'))
    );
    if (next) upstream.value = next;
  }

  async function startUpstream(target = 'all') {
    upstreamBusy.value = `start:${target}`;
    try {
      const result = unwrap(await request.post('/api/upstream/start', { target }));
      await fetchUpstream();
      return result;
    } finally {
      upstreamBusy.value = '';
    }
  }

  async function stopUpstream(target = 'all') {
    upstreamBusy.value = `stop:${target}`;
    try {
      const result = unwrap(await request.post('/api/upstream/stop', { target }));
      await fetchUpstream();
      return result;
    } finally {
      upstreamBusy.value = '';
    }
  }

  async function diagnoseUpstream() {
    upstreamBusy.value = 'diagnose';
    try {
      const result = unwrap(await request.post('/api/upstream/diagnose', {}));
      await fetchUpstream();
      return result;
    } finally {
      upstreamBusy.value = '';
    }
  }

  async function addPoolKey(provider, keyData) {
    const res = await request.post(`/api/ai-gateway/pool/${provider}/keys`, keyData);
    await fetchPool();
    return unwrap(res);
  }

  async function removePoolKey(provider, keyId) {
    await request.delete(`/api/ai-gateway/pool/${provider}/keys/${keyId}`);
    await fetchPool();
  }

  async function updatePoolKey(provider, keyId, updates) {
    const res = await request.put(`/api/ai-gateway/pool/${provider}/keys/${keyId}`, updates);
    await fetchPool();
    return unwrap(res);
  }

  async function updateConfig(payload) {
    const res = await request.put('/api/ai-gateway/config', payload);
    await fetchConfig();
    return unwrap(res);
  }

  // ── Claude Code Model Slots ──

  async function fetchModelSlots() {
    const next = await loadInto('Claude 槽位', loadError, async () =>
      unwrap(await request.get('/api/ai-gateway/model-slots'))
    );
    if (next) modelSlots.value = next;
  }

  async function updateModelSlots(payload) {
    const res = await request.put('/api/ai-gateway/model-slots', payload);
    await fetchModelSlots();
    return unwrap(res);
  }

  // ── Image-generation model selection ──

  async function fetchImageConfig() {
    const next = await loadInto('图像模型配置', loadError, async () =>
      unwrap(await request.get('/api/ai-gateway/image-config'))
    );
    if (next) imageConfig.value = next;
  }

  async function updateImageConfig(payload) {
    const res = await request.put('/api/ai-gateway/image-config', payload);
    await fetchImageConfig();
    return unwrap(res);
  }

  // ── Plugin CRUD ──

  async function fetchPluginCode(name) {
    const res = await request.get(`/api/ai-gateway/plugins/${name}/code`);
    return unwrap(res).code;
  }

  async function createPlugin(name, code) {
    const res = await request.post('/api/ai-gateway/plugins', { name, code });
    await fetchPlugins();
    return unwrap(res);
  }

  async function updatePlugin(name, code) {
    const res = await request.put(`/api/ai-gateway/plugins/${name}`, { code });
    await fetchPlugins();
    return unwrap(res);
  }

  async function deletePlugin(name) {
    await request.delete(`/api/ai-gateway/plugins/${name}`);
    await fetchPlugins();
  }

  async function validatePlugin(code) {
    const res = await request.post('/api/ai-gateway/plugins/validate', { code });
    return unwrap(res);
  }

  async function fetchTemplate() {
    const res = await request.get('/api/ai-gateway/plugins/template');
    return unwrap(res).code;
  }

  async function reloadPlugins() {
    const res = await request.post('/api/ai-gateway/plugins/reload');
    await fetchPlugins();
    return unwrap(res);
  }

  // ── Custom Providers (OpenAI-compatible) ──

  const customProviders = ref([]);
  const customProviderPresets = ref([]);

  async function fetchCustomProviders() {
    const payload = await loadInto('自定义供应商', loadError, async () =>
      unwrap(await request.get('/api/ai-gateway/custom-providers'))
    );
    if (!payload) return;
    customProviders.value = payload?.providers || [];
    customProviderPresets.value = payload?.presets || [];
  }

  async function addCustomProvider(payload) {
    const res = await request.post('/api/ai-gateway/custom-providers', payload);
    await Promise.all([fetchCustomProviders(), fetchPool()]);
    return unwrap(res);
  }

  async function removeCustomProvider(poolKey, options = {}) {
    const qs = options.removeKeys ? '?removeKeys=true' : '';
    await request.delete(`/api/ai-gateway/custom-providers/${poolKey}${qs}`);
    await Promise.all([fetchCustomProviders(), fetchPool()]);
  }

  async function replaceCustomProviderKey(poolKey, key) {
    const res = await request.put(`/api/ai-gateway/custom-providers/${poolKey}`, { key });
    await Promise.all([fetchCustomProviders(), fetchPool()]);
    return unwrap(res);
  }

  // ── Model Curation (per-adapter overrides + verify) ──

  const modelOverrides = ref({});

  async function fetchModelOverrides() {
    const payload = await loadInto('模型覆盖配置', loadError, async () =>
      unwrap(await request.get('/api/ai-gateway/model-overrides'))
    );
    if (payload) modelOverrides.value = payload?.overrides || {};
  }

  async function updateModelOverrides(adapter, patch) {
    const res = await request.put(`/api/ai-gateway/model-overrides/${adapter}`, patch);
    await Promise.all([fetchModelOverrides(), fetchModelCatalog()]);
    return unwrap(res);
  }

  async function verifyAdapterModels(adapter, model = '') {
    const qs = model ? `?model=${encodeURIComponent(model)}` : '';
    const res = await request.post(`/api/ai-gateway/models/${adapter}/verify${qs}`);
    await fetchModelCatalog();
    return unwrap(res);
  }

  // ── Account Pool ──

  const accounts = ref([]);

  async function fetchAccounts(provider = '') {
    const payload = await loadInto('账号池', loadError, async () => {
      const params = provider ? `?provider=${encodeURIComponent(provider)}` : '';
      return unwrap(await request.get(`/api/ai-gateway/accounts${params}`));
    });
    if (!payload) return;
    accounts.value = payload?.accounts || payload || [];
  }

  async function usePoolAccount(provider, id) {
    const res = await request.post(`/api/ai-gateway/accounts/${provider}/use/${id}`);
    await fetchAccounts();
    return unwrap(res);
  }

  async function importAccounts(provider) {
    const res = await request.post(`/api/ai-gateway/accounts/${provider}/import`);
    await fetchAccounts();
    return unwrap(res);
  }

  async function removePoolAccount(id) {
    await request.delete(`/api/ai-gateway/accounts/${id}`);
    await fetchAccounts();
  }

  async function togglePoolAccount(id, enabled) {
    if (enabled) await request.post(`/api/ai-gateway/accounts/${id}/enable`);
    else await request.post(`/api/ai-gateway/accounts/${id}/disable`);
    await fetchAccounts();
  }

  async function unbanPoolAccount(id) {
    await request.post(`/api/ai-gateway/accounts/${id}/unban`);
    await fetchAccounts();
  }

  async function fetchAll() {
    await Promise.all([
      fetchStatus(),
      fetchPool(),
      fetchConfig(),
      fetchModelCatalog(),
      fetchCatalog(),
      fetchSlots(),
      fetchProtocols(),
      fetchPlugins(),
      fetchOAuth(),
      fetchOAuthProviders(),
      fetchModelSlots(),
      fetchImageConfig(),
      fetchTls(),
      fetchUpstream(),
      fetchAccounts(),
      fetchCustomProviders(),
    ]);
  }

  return {
    status,
    pool,
    config,
    modelCatalog,
    catalogEdges,
    catalogSources,
    modelSlots,
    imageConfig,
    slots,
    protocols,
    plugins,
    oauth,
    oauthProviders,
    tls,
    upstream,
    upstreamBusy,
    loading,
    loadError,
    accounts,
    customProviders,
    customProviderPresets,
    modelOverrides,
    fetchModelOverrides,
    updateModelOverrides,
    verifyAdapterModels,
    fetchStatus,
    fetchPool,
    fetchConfig,
    fetchModelCatalog,
    fetchModelCatalogStream,
    fetchCatalog,
    fetchModelSlots,
    fetchSlots,
    fetchProtocols,
    fetchPlugins,
    fetchOAuth,
    fetchOAuthProviders,
    fetchTls,
    togglePlugin,
    refreshOAuth,
    fetchOAuthCredential,
    saveOAuthCredentials,
    deleteOAuthCredentials,
    startTls,
    stopTls,
    fetchUpstream,
    startUpstream,
    stopUpstream,
    diagnoseUpstream,
    addPoolKey,
    removePoolKey,
    updatePoolKey,
    updateConfig,
    updateModelSlots,
    fetchImageConfig,
    updateImageConfig,
    fetchPluginCode,
    createPlugin,
    updatePlugin,
    deletePlugin,
    validatePlugin,
    fetchTemplate,
    reloadPlugins,
    fetchAccounts,
    usePoolAccount,
    importAccounts,
    removePoolAccount,
    togglePoolAccount,
    unbanPoolAccount,
    fetchCustomProviders,
    addCustomProvider,
    removeCustomProvider,
    replaceCustomProviderKey,
    fetchAll,
  };
}
