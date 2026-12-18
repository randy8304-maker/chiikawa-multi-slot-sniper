'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAiAssistant, createInteractionRecovery, cleanCandidate, DEFAULT_ENDPOINT, DEFAULT_MODEL, inferProvider, GEMINI_ENDPOINT, GEMINI_MODEL } = require('./ai-assistant');

function fakeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value, 'utf8').toString('base64'),
    decryptString: (value) => Buffer.from(String(value), 'base64').toString('utf8')
  };
}

const sample = {color:'blue',url:'data:image/png;base64,test'};
const key = 'sk-proj-unit-test';
function response(value) {
  return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify(value)}}]})};
}

// Load previous encrypted settings to exercise upgrades through the production read path.
function seed(assistant, filePath, settings = {}) {
  fs.writeFileSync(filePath, fakeStorage().encryptString(JSON.stringify({enabled:true,apiKey:key,...settings})));
  return assistant.load();
}

test('save verifies both modalities, ignores old/custom destinations and reloads the verified model', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ai-save-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const filePath = path.join(dir,'ai.enc');
  const urls = [];
  const assistant = createAiAssistant({filePath,safeStorage:fakeStorage(),fetchImpl:async(url,options)=>{
    urls.push(url);
    const {model,messages} = JSON.parse(options.body);
    assert.equal(model,DEFAULT_MODEL);
    return response(typeof messages[0].content === 'string' ? {status:'ready'} : {color:'blue'});
  }});
  assert.equal(assistant.getSummary().enabled,false);
  seed(assistant,filePath,{endpointOverride:'https://other.invalid',modelOverride:'old'});
  const saved = await assistant.save({apiKey:key,model:'forged',endpoint:'https://other.invalid'},sample);
  assert.deepEqual(urls,[DEFAULT_ENDPOINT,DEFAULT_ENDPOINT]);
  assert.equal(saved.enabled,true);
  assert.equal(saved.model,DEFAULT_MODEL);
  assert.ok(!JSON.stringify(saved).includes(key) && !fs.readFileSync(filePath).includes(key));
  assert.deepEqual(createAiAssistant({filePath,safeStorage:fakeStorage()}).load(),saved);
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
    seed(assistant,filePath);
    const result = await assistant.rescue({
      keyword: 'Clinic mascot', reason: 'not found',
      candidates: [{ title: 'Clinic mascot', imageText: 'photo', cardText: 'Contact me at user@example.com card 4111 1111 1111 1111 https://shop.example' }]
    });
    assert.deepEqual(result, { ok: true, candidateIndex: 0, searchQueries: ['Mascot clinic'] });
    assert.equal(request.headers.Authorization, 'Bearer ' + key);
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
    seed(assistant,path.join(dir,'ai.enc'));
    const result = await assistant.rescue({ keyword: 'target', candidates: [{ title: '', imageText: '' }, { title: 'Target product', imageText: '' }] });
    assert.equal(result.candidateIndex, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('only recognized OpenAI and Gemini keys select official endpoints', () => {
  for (const key of ['AIza'+'A'.repeat(32),'AQ.'+'a'.repeat(24)]) assert.equal(inferProvider(key).endpoint,GEMINI_ENDPOINT);
  assert.equal(inferProvider(key).endpoint,DEFAULT_ENDPOINT);
  for (const key of ['sk-or-v1-abc','sk-ant-abc','unknown']) assert.equal(inferProvider(key).endpoint,'');
});

test('rescue keeps single-attempt fallback for 503, unauthorized, timeout, disabled and missing keys', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ai-fast-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const filePath = path.join(dir,'ai.enc');
  const outcomes = [503,401,new DOMException('','TimeoutError')];
  const assistant = createAiAssistant({safeStorage:fakeStorage(),filePath,fetchImpl:async()=>{
    const status = outcomes.shift();
    if (status instanceof Error) throw status;
    return {ok:false,status};
  }});
  assert.match((await assistant.rescue()).reason,/關閉/);
  assistant.setEnabled(true);
  assert.match((await assistant.rescue()).reason,/未輸入/);
  seed(assistant,filePath);
  for (const reason of [/503/,/API 未輸入/,/逾時/]) assert.match((await assistant.rescue()).reason,reason);
  assert.equal(outcomes.length,0);
});

test('candidate sanitizer removes URLs, email and card-like digit sequences', () => {
  const value = cleanCandidate('Name https://example.test user@test.com 4111 1111 1111 1111');
  assert.equal(value.includes('example.test'), false);
  assert.equal(value.includes('user@test.com'), false);
  assert.equal(value.includes('4111 1111 1111 1111'), false);
});

test('probe separates model, permission, timeout and image errors without saving or reflecting credentials', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ai-capability-'));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  const filePath = path.join(dir,'ai.enc');
  let responses = [];
  const assistant = createAiAssistant({safeStorage:fakeStorage(),filePath,fetchImpl:async ()=>{
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return typeof next === 'number' ? {ok:false,status:next} :
      {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify(next)}}]})};
  }});
  const sample = {color:'blue',url:'data:image/png;base64,test'};
  const draft = {apiKey:key};
  for (const [reply, expected] of [[401,/金鑰/],[403,/權限/],[404,/模型/],[429,/額度/]]) {
    responses = reply === 404 ? [404,404] : [reply];
    assert.match((await assistant.testConnection(draft,sample)).reason,expected);
  }
  responses = [Object.assign(new Error('test-secret'),{name:'TimeoutError'})];
  assert.match((await assistant.testConnection(draft,sample)).reason,/逾時/);
  responses = [{status:'ready'},{color:'red'},{status:'ready'},{color:'green'}];
  const fail = await assistant.testConnection(draft,sample);
  assert.ok(fail.textOK && !fail.ok);
  assert.equal(fs.existsSync(filePath),false);
  responses = [503,503];
  assert.match((await assistant.testConnection(draft,sample)).reason,/503.*忙碌/);
  responses = [503,{status:'ready'},{color:'blue'}];
  const alternate = await assistant.testConnection(draft,sample);
  assert.match(alternate.reason,/503.*備援/);
  assert.equal(alternate.summary.preview.model,'gpt-5.4-nano');
  assert.equal(alternate.summary.keyConfigured,false);
  assert.equal(fs.existsSync(filePath),false);
  responses = [{status:'ready'},503,{status:'ready'},{color:'blue'}];
  const saved = await assistant.save({apiKey:'AQ.'+'A'.repeat(24)},sample);
  assert.equal(saved.model,'gemini-3.8-flash');
  assert.equal(saved.endpoint,GEMINI_ENDPOINT);
  assert.equal(saved.preview,null);
  responses = [401];
  await assert.rejects(assistant.save(draft,sample),/401/);
  assert.deepEqual(assistant.getSummary(),saved);
});

test('Gemini Free tier probes move to the next Flash model on text or image 429 and stop at exhaustion', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ai-gemini-quota-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const apiKey = 'AIza'+'A'.repeat(32);
  const models = ['gemini-3.5-flash-lite','gemini-3.8-flash'];
  assert.deepEqual(inferProvider(apiKey).models,models);
  assert.equal(GEMINI_MODEL,models[0]);
  for (const limited of ['text','image','both models']) {
    const calls = [];
    const assistant = createAiAssistant({safeStorage:fakeStorage(),filePath:path.join(dir,'ai.enc'),fetchImpl:async (url, options)=>{
      assert.equal(url,GEMINI_ENDPOINT);
      const {model,messages} = JSON.parse(options.body);
      const stage = typeof messages[0].content === 'string' ? 'text' : 'image';
      calls.push([model,stage]);
      if (limited === 'both models' || (model === models[0] && stage === limited)) return {ok:false,status:429};
      return response(stage === 'text' ? {status:'ready'} : {color:sample.color});
    }});
    const result = await assistant.testConnection({apiKey},sample);
    const attempts = [[models[0],'text']];
    if (limited === 'image') attempts.push([models[0],'image']);
    attempts.push([models[1],'text']);
    if (limited !== 'both models') attempts.push([models[1],'image']);
    assert.deepEqual(calls,attempts);
    assert.match(result.reason,/429/);
    assert.equal(result.ok,limited !== 'both models');
    assert.equal(assistant.getSummary().preview?.model, result.ok ? models[1] : undefined);
  }
});

test('deadlines abort the transport and settle even if headers or the response body never resolve', {timeout:2500}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ai-stalled-'));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  const filePath = path.join(dir,'ai.enc');
  for (const mode of ['headers','body']) {
    const progress = [];
    let signal, finish;
    const assistant = createAiAssistant({safeStorage:fakeStorage(),filePath,probeRequestMs:mode === 'body' ? 500 : 60,
      probeTotalMs:mode === 'body' ? 70 : 500, fetchImpl:async (_url,options)=>{
        signal = options.signal;
        if (mode === 'body' && typeof JSON.parse(options.body).messages[0].content === 'string') return response({status:'ready'});
        const stuck = new Promise(resolve=>{finish=resolve;});
        return mode === 'headers' ? stuck : {ok:true,json:()=>stuck};
      }});
    const start = Date.now();
    await assert.rejects(assistant.save({apiKey:key},sample,{onProgress:s=>progress.push(s)}),
      mode === 'headers' ? /文字測試.*等待回應.*逾時.*單次上限/ : /圖片測試.*讀取回應內容.*逾時.*整輪上限/);
    assert.ok(Date.now()-start < 1000);
    assert.ok(signal.aborted);
    assert.match(progress.at(-1),/模型 1\/2/);
    finish(response({color:'blue'}));
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(fs.existsSync(filePath),false);
  }
});

test('preload releases a lost IPC request and cancels only its own probe', async () => {
  let api, expire, cancel;
  const ipc = {invoke:()=>new Promise(()=>{}),send:(...args)=>{cancel=args;}};
  require('node:vm').runInNewContext(fs.readFileSync(path.join(__dirname,'preload.js'),'utf8'),{
    require:()=>({contextBridge:{exposeInMainWorld:(_name,value)=>{api=value;}},ipcRenderer:ipc}),
    crypto:require('node:crypto'),process:{argv:[]},setTimeout:(fn,ms)=>{assert.equal(ms,19000);expire=fn;},clearTimeout(){}
  });
  const pending = api.saveAiSettings({apiKey:key});
  expire();
  await assert.rejects(pending,/主程序未在 19 秒/);
  assert.equal(cancel[0],'ai:cancel-probe');
  assert.ok(cancel[1]);
  ipc.invoke=async()=>({ok:true});
  assert.equal((await api.testAiSettings({apiKey:key})).ok,true);
});

test('clearing settings discards an in-flight successful probe', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ai-stale-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const filePath = path.join(dir,'ai.enc');
  let finish;
  const assistant = createAiAssistant({filePath,safeStorage:fakeStorage(),fetchImpl:async (_url,options)=>{
    if (typeof JSON.parse(options.body).messages[0].content === 'string')
      return new Promise(resolve=>{finish=()=>resolve(response({status:'ready'}));});
    return response({color:'blue'});
  }});
  const pending = assistant.save({apiKey:key},sample);
  assistant.clear();
  finish();
  await assert.rejects(pending,/取消/);
  assert.equal(fs.existsSync(filePath),false);
});

test('product preview renders only same-origin public catalog images and skips challenge and checkout pages', () => {
  const {publicProductPreview} = require('./ai-assistant');
  const origin = 'https://chiikawamarket.jp';
  const href = origin+'/products/public';
  const link = {origin,pathname:'/products/public',href};
  const allowed = {closest:()=>link, complete:true,naturalWidth:100,naturalHeight:80,currentSrc:origin+'/cdn/shop/files/public.jpg'};
  const drawn = [];
  const ctx = {fillRect(){},fillText(){},drawImage(img){drawn.push(img.currentSrc);}};
  const location = {origin,pathname:'/search'};
  const document = {querySelector:()=>null,querySelectorAll:()=>[{...allowed,currentSrc:origin+'/account/photo.png'},allowed],
    createElement:()=>({getContext:()=>ctx,toDataURL:()=>'public-preview'})};
  const render = () => require('node:vm').runInNewContext('('+publicProductPreview.toString()+')(hrefs)',{document,location,hrefs:[href],URL});
  assert.equal(render(),'public-preview');
  assert.deepEqual(drawn,[allowed.currentSrc]);
  document.querySelector=()=>({});
  assert.equal(render(),null);
  location.pathname='/checkout';
  document.querySelector=()=>null;
  assert.equal(render(),null);
  assert.equal(drawn.length,1);
});

test('multimodal rescue exports only selected public fields and drops replies after disabling', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'ai-visual-rescue-'));
  t.after(()=>fs.rmSync(directory,{force:true,recursive:true}));
  let finish;
  const assistant = createAiAssistant({safeStorage:fakeStorage(),filePath:path.join(directory,'ai.enc'),
    fetchImpl:async (_url, options)=>{
      const content = JSON.parse(options.body).messages[1].content;
      assert.deepEqual(content[1],{type:'image_url',image_url:{url:'data:image/jpeg;base64,example'}});
      assert.doesNotMatch(content[0].text,/private-session|private-password/);
      return new Promise(resolve=>{finish=resolve;});
    }});
  seed(assistant,path.join(directory,'ai.enc'));
  const pending = assistant.rescue({keyword:'target',candidates:[{title:'target Cookie: private-session',cardText:'private-password'}],
    image:'data:image/jpeg;base64,example'});
  assistant.setEnabled(false);
  finish({ok:true,json:async()=>({choices:[{message:{content:'{"candidateIndex":0,"searchQueries":[]}'}}]})});
  assert.deepEqual(await pending,{ok:false,reason:'AI 設定已變更，已捨棄舊回覆。'});
});

test('interaction advice transmits only a known issue and rejects coordinates or arbitrary actions', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-control-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const filePath = path.join(dir,'ai.enc');
  let reply = 'end', calls = 0;
  const assistant = createAiAssistant({filePath,safeStorage:fakeStorage(),fetchImpl:async (url, req) => {
    ++calls;
    assert.equal(url,DEFAULT_ENDPOINT);
    assert.deepEqual(JSON.parse(JSON.parse(req.body).messages[1].content),
      {issue:'not-reachable',choices:['start','end','manual']});
    return response({action:reply});
  }});
  seed(assistant,filePath);
  assert.equal(await assistant.adviseInteraction('not-reachable'),'end');
  reply = 'click';
  assert.equal(await assistant.adviseInteraction('not-reachable'),'manual');
  assert.equal(await assistant.adviseInteraction('captcha'),'manual');
  assert.equal(calls,2);
});

test('per-run interaction allowance, challenge handoff, stale responses, cancellation and hard deadline', async () => {
  let enabled = true, current = true, captcha = true, attempts = 0;
  const assistant = {isEnabled:()=>enabled, adviseInteraction:async ()=>'reread'};
  const controller = new AbortController();
  const params = {assistant, issue:'not-ready', signal:controller.signal, current:()=>current,
    inspect:async ()=>({isCaptcha:captcha}), onAttempt:()=>++attempts};
  const gate = createInteractionRecovery();
  assert.equal(await gate(params),'captcha');
  enabled = false;
  assert.equal(await gate(params),'off');
  assert.equal(attempts,0);
  enabled = true;
  captcha = false;
  assert.equal(await gate(params),'reread');
  assert.equal(await gate(params),'manual');
  assert.equal(attempts,1);
  assistant.adviseInteraction = async () => { captcha = true; return 'reread'; };
  assert.equal(await createInteractionRecovery()(params),'captcha');
  captcha = false;
  assistant.adviseInteraction = async () => { current = false; return 'start'; };
  assert.equal(await createInteractionRecovery()(params),'manual');
  current = true;
  assistant.adviseInteraction = () => new Promise(()=>{});
  const start = Date.now();
  assert.equal(await createInteractionRecovery()(params),'manual');
  assert.ok(Date.now()-start < 4800);
  const pending = createInteractionRecovery()(params);
  controller.abort();
  assert.equal(await pending,'manual');
});
