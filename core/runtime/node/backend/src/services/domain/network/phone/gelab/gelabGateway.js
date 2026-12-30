'use strict';

function extractText(result) {
  if (!result || typeof result !== 'object') return String(result || '');
  if (result.success === false) return '';
  if (typeof result.content === 'string') return result.content;
  if (Array.isArray(result.content)) {
    return result.content.filter((block) => block && block.type === 'text').map((block) => block.text || '').join('');
  }
  if (typeof result.text === 'string') return result.text;
  if (typeof result.message === 'string') return result.message;
  return '';
}

function lastAttemptError(result) {
  if (!Array.isArray(result?.attempts) || result.attempts.length === 0) return '';
  const last = result.attempts[result.attempts.length - 1];
  return String((last && (last.error || last.message)) || '');
}

function parseJsonObject(text) {
  const source = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = source.indexOf('{');
  const end = source.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('模型未返回 JSON 对象');
  return JSON.parse(source.slice(start, end + 1));
}

function createGelabGateway(options = {}) {
  const generate = options.generate;
  if (typeof generate !== 'function') throw new Error('generate is required');

  async function call(prompt, callOptions = {}) {
    const timeoutMs = Number(callOptions.timeoutMs) > 0 ? Number(callOptions.timeoutMs) : 0;
    const controller = timeoutMs > 0 ? new AbortController() : null;
    let timedOut = false;
    const onAbort = () => controller?.abort();
    if (controller && callOptions.signal) {
      if (callOptions.signal.aborted) controller.abort();
      else callOptions.signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = controller ? setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs) : null;
    let result;
    try {
      result = await generate(prompt, {
        model: callOptions.model,
        temperature: callOptions.temperature,
        topP: callOptions.topP,
        maxTokens: callOptions.maxTokens,
        images: callOptions.images,
        requestSource: 'internal',
        _computerUse: true,
        sessionId: callOptions.sessionId,
        signal: controller ? controller.signal : callOptions.signal,
        system: callOptions.system,
      });
    } catch (err) {
      if (timedOut) {
        err.code = 'model_timeout';
        err.message = `模型调用超时（${timeoutMs}ms）：${err.message || '请求已中止'}`;
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (controller && callOptions.signal) callOptions.signal.removeEventListener('abort', onAbort);
    }
    if (result && result.success === false) {
      const error = new Error(`模型通道失败（${result.provider || result.adapter || '未知通道'}）: ${String(result.error || lastAttemptError(result) || '未知错误').slice(0, 400)}`);
      error.result = result;
      error.errorType = result.errorType || '';
      throw error;
    }
    const text = extractText(result).trim();
    if (!text) throw new Error(`模型返回空内容（provider=${result?.provider || '?'}）`);
    return { text, result };
  }

  async function json(prompt, callOptions = {}) {
    const { text, result } = await call(prompt, callOptions);
    try {
      return { value: parseJsonObject(text), text, result };
    } catch (err) {
      const error = new Error(`模型 JSON 无法解析：${err.message}`);
      error.code = 'invalid_model_json';
      error.text = text;
      throw error;
    }
  }

  return { call, json };
}

module.exports = { createGelabGateway, extractText, parseJsonObject };
