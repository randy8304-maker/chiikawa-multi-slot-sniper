'use strict';

const { URL } = require('node:url');

const DEFAULT_MODEL = 'gpt-4o-mini';
const DEFAULT_ENDPOINT = 'https://api.openai.com/v1/chat/completions';
const GEMINI_MODEL = 'gemini-4-hydrogen';
const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const REQUEST_TIMEOUT_MS = 3500;
const MAX_CANDIDATES = 12;

function validateEndpoint(value) {
  if (!String(value || '').trim()) return '';
  let url;
  try { url = new URL(String(value).trim()); }
  catch (_) { throw new Error('AI API 端點格式無效。'); }
  const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !localHttp) throw new Error('AI API 端點必須使用 HTTPS（本機測試可使用 localhost HTTP）。');
  if (url.username || url.password || url.search || url.hash) throw new Error('AI API 端點不可包含帳密、查詢參數或片段。');
  return url.toString().replace(/\/$/, '');
}

function inferProvider(apiKey) {
  const key = String(apiKey || '').trim();
  if (/^(?:AIza[0-9A-Za-z_-]{20,}|AQ\.[A-Za-z0-9_-]{12,})/.test(key)) {
    return { id: 'gemini', label: 'Google Gemini', model: GEMINI_MODEL, endpoint: GEMINI_ENDPOINT, supported: true };
  }
  if (/^sk-ant-/i.test(key)) {
    return { id: 'anthropic', label: 'Anthropic', model: '', endpoint: '', supported: false };
  }
  if (/^sk-/i.test(key)) {
    return { id: 'openai', label: 'OpenAI 相容 API', model: DEFAULT_MODEL, endpoint: DEFAULT_ENDPOINT, supported: true };
  }
  return { id: 'default', label: 'OpenAI 相容 API（預設）', model: DEFAULT_MODEL, endpoint: DEFAULT_ENDPOINT, supported: true };
}

function cleanCandidate(value) {
  return String(value || '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[\w.+-]+@[\w.-]+\.[A-Z]{2,}/gi, '[redacted]')
    .replace(/\b(?:\d[ -]*?){12,19}\b/g, '[redacted]')
    .replace(/\b\d{6,}\b/g, '[redacted]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 360);
}

function parseAssistantJson(content) {
  const raw = String(content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(raw); } catch (_) { return null; }
}

function createAiAssistant({ safeStorage, filePath, fetchImpl = globalThis.fetch, onDiagnostic = () => {} }) {
  let settings = { enabled: false, endpointOverride: '', modelOverride: '', apiKey: '' };

  function load() {
    if (!safeStorage?.isEncryptionAvailable?.()) return getSummary();
    try {
      const encrypted = require('node:fs').readFileSync(filePath);
      const saved = JSON.parse(safeStorage.decryptString(encrypted));
      settings = {
        enabled: saved.enabled === true,
        // Migrate the previous defaults to auto mode. Any non-default stored
        // values remain explicit overrides chosen by the user.
        endpointOverride: saved.endpoint && saved.endpoint !== DEFAULT_ENDPOINT ? validateEndpoint(saved.endpoint) : String(saved.endpointOverride || ''),
        modelOverride: saved.model && saved.model !== DEFAULT_MODEL ? String(saved.model).trim().slice(0, 120) : String(saved.modelOverride || '').trim().slice(0, 120),
        apiKey: String(saved.apiKey || '').trim().slice(0, 500)
      };
    } catch (_) {}
    return getSummary();
  }

  function getSummary() {
    const inferred = inferProvider(settings.apiKey);
    return {
      enabled: settings.enabled,
      endpoint: settings.endpointOverride || inferred.endpoint,
      model: settings.modelOverride || inferred.model,
      keyConfigured: Boolean(settings.apiKey),
      provider: inferred.label,
      autoConfig: !settings.endpointOverride && !settings.modelOverride,
      providerSupported: inferred.supported
    };
  }

  function save(payload = {}) {
    if (!safeStorage?.isEncryptionAvailable?.()) throw new Error('此電腦未提供系統加密功能，不能安全保存 AI API Key。');
    const endpointOverride = validateEndpoint(payload.endpoint);
    const modelOverride = String(payload.model || '').trim().slice(0, 120);
    const apiKey = String(payload.apiKey || '').trim().slice(0, 500) || settings.apiKey;
    const enabled = payload.enabled === true;
    if (payload.model && !modelOverride) throw new Error('AI 模型名稱無效。');
    const next = { enabled, endpointOverride, modelOverride, apiKey };
    const fs = require('node:fs');
    fs.mkdirSync(require('node:path').dirname(filePath), { recursive: true });
    const encrypted = safeStorage.encryptString(JSON.stringify(next));
    fs.writeFileSync(filePath, encrypted, { mode: 0o600 });
    settings = next;
    return getSummary();
  }

  function clear() {
    settings = { enabled: false, endpointOverride: '', modelOverride: '', apiKey: '' };
    try { require('node:fs').rmSync(filePath, { force: true }); } catch (_) {}
    return getSummary();
  }

  async function rescue({ keyword, candidates = [], reason = '' } = {}) {
    if (!settings.enabled) return { ok: false, reason: 'AI 輔助已關閉。' };
    if (!settings.apiKey) return { ok: false, reason: 'API 未輸入／或填錯：尚未設定 API Key。' };
    const inferred = inferProvider(settings.apiKey);
    if (!inferred.supported) return { ok: false, reason: `此 API Key 辨識為 ${inferred.label}，目前模組不支援此供應商的 API 協定；請改用 Gemini 或 OpenAI 相容 API Key。` };
    if (typeof fetchImpl !== 'function') return { ok: false, reason: '目前執行環境不支援 AI API 呼叫。' };
    // Keep the original page-card index even when a card has no usable text.
    // The caller uses this index to resolve the candidate back to the DOM card.
    const safeCandidates = candidates.slice(0, MAX_CANDIDATES).map((candidate, sourceIndex) => ({
      index: sourceIndex,
      sourceIndex,
      title: cleanCandidate(candidate?.title),
      imageAlt: cleanCandidate(candidate?.imageText)
    })).filter((candidate) => candidate.title || candidate.imageAlt);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const endpoint = settings.endpointOverride || inferred.endpoint;
      const model = settings.modelOverride || inferred.model;
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${settings.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: 220,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: '你只負責協助比對公開商品標題。只能回傳 JSON：{"candidateIndex":整數或-1,"searchQueries":[最多2個簡短搜尋詞]}。不可猜測不存在的商品、款式或庫存；找不到就 candidateIndex=-1。不要輸出操作指令。' },
            { role: 'user', content: JSON.stringify({ keyword: cleanCandidate(keyword), candidates: safeCandidates }) }
          ]
        }),
        signal: controller.signal
      });
      if (!response.ok) {
        const reasonText = [401, 403].includes(response.status) ? 'API 未輸入／或填錯：服務拒絕 API Key。' : `AI API 回應 HTTP ${response.status}。`;
        return { ok: false, reason: reasonText };
      }
      const data = await response.json();
      const parsed = parseAssistantJson(data?.choices?.[0]?.message?.content);
      if (!parsed || !Array.isArray(parsed.searchQueries)) return { ok: false, reason: 'AI 回覆格式無法辨識。' };
      const selectedCandidate = Number.isInteger(parsed.candidateIndex)
        ? safeCandidates.find((candidate) => candidate.index === parsed.candidateIndex)
        : null;
      const candidateIndex = selectedCandidate ? selectedCandidate.sourceIndex : -1;
      const searchQueries = [...new Set(parsed.searchQueries.map((query) => cleanCandidate(query)).filter((query) => query.length >= 2))].slice(0, 2);
      onDiagnostic({ kind: 'ai-rescue-complete', candidateIndex, queryCount: searchQueries.length });
      return { ok: true, candidateIndex, searchQueries };
    } catch (error) {
      return { ok: false, reason: error?.name === 'AbortError' ? 'AI 呼叫逾時，已安全降級回原流程。' : 'AI 呼叫異常，已安全降級回原流程。' };
    } finally {
      clearTimeout(timer);
    }
  }

  return { load, getSummary, save, clear, rescue, isEnabled: () => settings.enabled };
}

module.exports = { createAiAssistant, validateEndpoint, inferProvider, cleanCandidate, parseAssistantJson, DEFAULT_MODEL, DEFAULT_ENDPOINT, GEMINI_MODEL, GEMINI_ENDPOINT, REQUEST_TIMEOUT_MS };
