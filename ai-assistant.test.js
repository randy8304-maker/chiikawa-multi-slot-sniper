'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAiAssistant, cleanCandidate, validateEndpoint, inferProvider, GEMINI_ENDPOINT, GEMINI_MODEL } = require('./ai-assistant');

function fakeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value, 'utf8').toString('base64'),
    decryptString: (value) => Buffer.from(String(value), 'base64').toString('utf8')
  };
}

test('AI settings default off and persist encrypted without exposing API key in summary', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-ai-'));
  const filePath = path.join(dir, 'ai.enc');
  try {
    const assistant = createAiAssistant({ safeStorage: fakeStorage(), filePath });
    assert.equal(assistant.getSummary().enabled, false);
    const saved = assistant.save({ enabled: true, endpoint: 'https://ai.example/v1/chat/completions', model: 'test-model', apiKey: 'secret-test-key' });
    assert.equal(saved.enabled, true);
    assert.equal(saved.keyConfigured, true);
    assert.equal(JSON.stringify(saved).includes('secret-test-key'), false);
    assert.equal(fs.readFileSync(filePath).includes(Buffer.from('secret-test-key')), false);
    const reloaded = createAiAssistant({ safeStorage: fakeStorage(), filePath });
    assert.equal(reloaded.load().enabled, true);
    assert.equal(reloaded.getSummary().model, 'test-model');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('AI rescue sends only sanitized product hints and parses candidate suggestions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-ai-call-'));
  const filePath = path.join(dir, 'ai.enc');
  let request;
  try {
    const assistant = createAiAssistant({
      safeStorage: fakeStorage(), filePath,
      fetchImpl: async (_url, options) => {
        request = { headers: options.headers, body: JSON.parse(options.body) };
        return { ok: true, json: async () => ({ choices: [{ message: { content: '{"candidateIndex":0,"searchQueries":["Mascot clinic"]}' } }] }) };
      }
    });
    assistant.save({ enabled: true, endpoint: 'https://ai.example/v1/chat/completions', model: 'test-model', apiKey: 'secret-test-key' });
    const result = await assistant.rescue({
      keyword: 'Clinic mascot', reason: 'not found',
      candidates: [{ title: 'Clinic mascot', imageText: 'photo', cardText: 'Contact me at user@example.com card 4111 1111 1111 1111 https://shop.example' }]
    });
    assert.deepEqual(result, { ok: true, candidateIndex: 0, searchQueries: ['Mascot clinic'] });
    assert.equal(request.headers.Authorization, 'Bearer secret-test-key');
    const serialized = JSON.stringify(request.body);
    assert.equal(serialized.includes('user@example.com'), false);
    assert.equal(serialized.includes('4111 1111 1111 1111'), false);
    assert.equal(serialized.includes('shop.example'), false);
    assert.equal(serialized.includes('apiKey'), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('candidate index still points to the correct page card when earlier cards have no text', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-ai-index-'));
  try {
    const assistant = createAiAssistant({
      safeStorage: fakeStorage(), filePath: path.join(dir, 'ai.enc'),
      fetchImpl: async (_url, options) => {
        const payload = JSON.parse(options.body);
        assert.deepEqual(payload.messages[1].content && JSON.parse(payload.messages[1].content).candidates.map((item) => item.index), [1]);
        return { ok: true, json: async () => ({ choices: [{ message: { content: '{"candidateIndex":1,"searchQueries":[]}' } }] }) };
      }
    });
    assistant.save({ enabled: true, endpoint: 'https://ai.example/v1/chat/completions', apiKey: 'test-key' });
    const result = await assistant.rescue({ keyword: 'target', candidates: [{ title: '', imageText: '' }, { title: 'Target product', imageText: '' }] });
    assert.equal(result.candidateIndex, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('API key prefixes infer Gemini or OpenAI defaults while manual values take precedence', async () => {
  assert.equal(inferProvider(`AIza${'A'.repeat(32)}`).id, 'gemini');
  assert.equal(inferProvider(`AQ.${'A'.repeat(24)}`).id, 'gemini');
  assert.equal(inferProvider('sk-proj-test-key').id, 'openai');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-ai-infer-'));
  try {
    let used;
    const assistant = createAiAssistant({
      safeStorage: fakeStorage(), filePath: path.join(dir, 'ai.enc'),
      fetchImpl: async (url, options) => {
        used = { url, body: JSON.parse(options.body) };
        return { ok: true, json: async () => ({ choices: [{ message: { content: '{"candidateIndex":-1,"searchQueries":[]}' } }] }) };
      }
    });
    assistant.save({ enabled: true, apiKey: `AIza${'A'.repeat(32)}` });
    assert.equal(assistant.getSummary().autoConfig, true);
    assert.equal(assistant.getSummary().endpoint, GEMINI_ENDPOINT);
    assert.equal(assistant.getSummary().model, GEMINI_MODEL);
    await assistant.rescue({ keyword: 'target' });
    assert.equal(used.url, GEMINI_ENDPOINT);
    assert.equal(used.body.model, GEMINI_MODEL);
    assistant.save({ enabled: true, apiKey: `AIza${'A'.repeat(32)}`, endpoint: 'https://proxy.example/v1/chat/completions', model: 'custom-model' });
    assert.equal(assistant.getSummary().autoConfig, false);
    await assistant.rescue({ keyword: 'target' });
    assert.equal(used.url, 'https://proxy.example/v1/chat/completions');
    assert.equal(used.body.model, 'custom-model');
    assistant.save({ enabled: true, apiKey: 'sk-ant-test' });
    assert.equal((await assistant.rescue({ keyword: 'target' })).ok, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('disabled, missing-key, invalid endpoint, timeout and API auth errors fail closed', async () => {
  assert.throws(() => validateEndpoint('http://example.com/api'), /HTTPS/);
  assert.throws(() => validateEndpoint('https://user:pass@example.com/api'), /不可包含帳密/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-ai-fail-'));
  const filePath = path.join(dir, 'ai.enc');
  try {
    const assistant = createAiAssistant({ safeStorage: fakeStorage(), filePath, fetchImpl: async () => { throw Object.assign(new Error('timeout'), { name: 'AbortError' }); } });
    assert.equal((await assistant.rescue({ keyword: 'x' })).ok, false);
    assistant.save({ enabled: true, endpoint: 'https://ai.example/v1/chat/completions', apiKey: '' });
    assert.match((await assistant.rescue({ keyword: 'x' })).reason, /API 未輸入/);
    assistant.save({ enabled: true, endpoint: 'https://ai.example/v1/chat/completions', apiKey: 'key' });
    assert.match((await assistant.rescue({ keyword: 'x' })).reason, /逾時/);
    const unauthorized = createAiAssistant({ safeStorage: fakeStorage(), filePath: path.join(dir, 'unauthorized.enc'), fetchImpl: async () => ({ ok: false, status: 401 }) });
    unauthorized.save({ enabled: true, endpoint: 'https://ai.example/v1/chat/completions', apiKey: 'bad' });
    assert.match((await unauthorized.rescue({ keyword: 'x' })).reason, /API 未輸入／或填錯/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('candidate sanitizer removes URLs, email and card-like digit sequences', () => {
  const value = cleanCandidate('Name https://example.test user@test.com 4111 1111 1111 1111');
  assert.equal(value.includes('example.test'), false);
  assert.equal(value.includes('user@test.com'), false);
  assert.equal(value.includes('4111 1111 1111 1111'), false);
});
