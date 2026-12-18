'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { _electron } = require('playwright-core');
const { createRuntimeLog } = require('./runtime-log');

test('runtime journal preserves concurrent slot events, complete errors and redacts private data', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-journal-'));
  t.after(() => fs.rmSync(directory, {recursive:true, force:true}));
  const logger = createRuntimeLog(directory);
  const reason = '商品確認'.repeat(150) + '，按鈕仍未啟用';
  for (const slotId of ['A','B','C','D','E']) {
    logger.write({type:'status', slotId, runId:2, phase:'waiting-captcha'});
    logger.write({type:'log', slotId, runId:2, level:'error', message:reason +
      ' https://user:private@shop.test/checkouts/secret-cart?token=private person@example.org sk-abcdefghijklmnop'});
  }
  await logger.flush();
  assert.equal(logger.pending, 0);
  const [file] = fs.readdirSync(directory);
  const data = fs.readFileSync(path.join(directory, file), 'utf8');
  assert.doesNotMatch(data, /private|secret-cart|person@example|sk-abcdefghijklmnop/);
  const rows = data.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(r=>r.slotId), ['A','A','B','B','C','C','D','D','E','E']);
  for (const id of ['D','E']) assert.equal((await logger.recentSlotLog(id)).count, 2);
  assert.ok(rows.every(r=>r.runId===2 && /^\d\d:\d\d:\d\d\.\d{3}$/.test(r.localTime)));
  assert.ok(rows.filter(r=>r.level==='error').every(r=>r.message.includes(reason)));
});

test('Electron isolates five panels, storefront sessions, visible checkout fields, terminal stop and redacted exports', { timeout: 65000 }, async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'shopping-slots-ui-'));
  const env = { ...process.env, HARRISON_TEST_USER_DATA: profile };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({ executablePath: require('electron'), args: ['--disable-background-networking',
    '--host-resolver-rules=MAP *.invalid ~NOTFOUND', '.'], cwd: __dirname, env, timeout: 20000 });
  t.after(async () => {
    await app.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  });
  const page = await app.firstWindow();
  await page.locator('[data-order=add]').waitFor();
  await t.test('batch actions match the single-slot colors and support keyboard focus', async () => {
    const copy = page.getByRole('button', { name: '複製設定至其他槽', exact: true });
    const start = page.getByRole('button', { name: '全部啟動', exact: true });
    const stop = page.getByRole('button', { name: '全部停止', exact: true });
    const colors = button => button.evaluate(el => {
      const css = getComputedStyle(el);
      return { background: css.backgroundColor, text: css.color, border: css.borderTopColor, line: css.borderTopStyle };
    });
    const batchStart = await colors(start);
    const singleStart = await colors(page.locator('#startBtn'));
    assert.equal(batchStart.background, singleStart.background);
    assert.equal(batchStart.text, singleStart.text);
    assert.deepEqual(await colors(stop), await colors(page.locator('#stopBtn')));
    assert.equal(await start.innerText(), '▶ 全部啟動');
    assert.equal(await stop.innerText(), '■ 全部停止');
    const copyColors = await colors(copy);
    assert.equal(copyColors.background, 'rgba(0, 0, 0, 0)');
    assert.equal(copyColors.line, 'solid');
    assert.notEqual(copyColors.border, (await colors(stop)).border);

    await page.locator('[data-order=add]').focus();
    for (const button of [copy, start, stop]) {
      await page.keyboard.press('Tab');
      assert.ok(await button.evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle === 'solid'));
    }
  });
  // Inert local documents, no product, cart handler, order or external request.
  let checkoutSubmissions = 0, cartReads = 0, cartPages = 0, cartWrites = 0;
  let evidenceMode;
  let hangGemini, abortedProbeReplies = 0;
  const server = require('node:http').createServer((req, res) => {
    if (req.url === '/ai-probe') {
      let body = '';
      req.on('data', chunk => {body += chunk;});
      req.on('end', async () => {
        try {
          const {model,messages} = JSON.parse(body);
          const image = Array.isArray(messages[0].content);
          if (model === 'gemini-3.5-flash-lite' && hangGemini) {
            if (hangGemini === 'headers' || image) {
              res.on('close', () => { if (!res.writableEnded) abortedProbeReplies++; });
              if (image) { res.writeHead(200, {'Content-Type':'application/json'}); res.write('{'); }
            } else res.end(JSON.stringify({choices:[{message:{content:'{"status":"ready"}'}}]}));
            return;
          }
          if (model === 'gpt-5.4-mini') { res.writeHead(503); res.end(); return; }
          assert.ok(['gpt-5.4-nano','gemini-3.5-flash-lite'].includes(model));
          const content = messages[0].content;
          const reply = typeof content === 'string' ? {status:'ready'} : await app.evaluate(({nativeImage}, url) => {
            const pixel = nativeImage.createFromDataURL(url).toBitmap();
            return {color:['blue','green','red'][pixel.subarray(0,3).indexOf(255)]};
          }, content[1].image_url.url);
          res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(reply)}}]}));
        } catch { res.writeHead(400); res.end(); }
      });
      return;
    }
    if (req.url === '/cart.js' && evidenceMode) {
      cartReads++;
      const slot = /example=([ABC])/.exec(req.headers.cookie || '')?.[1] || 'new';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const token = evidenceMode === 'shared' ? 'shared' : slot;
      setTimeout(() => res.end(JSON.stringify({ token, items: [], item_count: 0 })), 120);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.url === '/cart.js') cartReads++;
    if (/^\/cart\/?$/.test(req.url)) cartPages++;
    if (req.method === 'POST') cartWrites++;
    if (req.url === '/submit-fixture') checkoutSubmissions++;
    if (req.url === '/verification-fixture') {
      res.end('<body>人間であることを確認</body><script>setTimeout(()=>document.body.textContent="Ready",800)</script>');
      return;
    }
    if (req.url.startsWith('/checkout/')) {
      res.end(`<body style="background:#0a9240"><form action="/submit-fixture" method="post">
        <input id="contact" value="Visible field"><button type="submit">Pay</button></form>
        <iframe title="Opaque payment frame" src="data:text/html,%3Cinput%20value%3D'Frame%20field'%3E"></iframe></body>`);
      return;
    }
    res.end('<title>Window fixture</title><button id="target" onclick="this.dataset.hit=1">Local input</button>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  await t.test('AI panel probes unsaved credentials and enables on save', async () => {
    await page.click('#aiSettingsBtn');
    await app.evaluate((_electron, origin) => {
      const fetch = globalThis.fetch;
      globalThis.fetch = (url, options) => {
        if (url === 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions' &&
            options.headers.Authorization === 'Bearer AQ.'+'A'.repeat(24)) return fetch(origin+'/ai-probe',options);
        if (url !== 'https://api.openai.com/v1/chat/completions') return fetch(url,options);
        if (options.headers.Authorization !== 'Bearer sk-proj-local-test') throw Error('Unexpected fixture credential');
        return fetch(origin+'/ai-probe',options);
      };
    }, origin);
    await page.fill('#aiApiKey','AQ.'+'A'.repeat(24));
    for (const [button, mode, phase] of [['#saveAiBtn','headers','文字測試 · 等待回應'],['#testAiBtn','body','圖片測試 · 讀取回應內容']]) {
      hangGemini = mode;
      const started = Date.now();
      await page.click(button);
      await page.waitForFunction(phase => document.querySelector('#aiSavedStatus').textContent.includes(phase), phase);
      assert.equal(await page.locator(button).isDisabled(),true);
      await page.waitForFunction(()=>document.querySelector('#aiSavedStatus').textContent.includes('逾時') &&
        !document.querySelector('#saveAiBtn').disabled && !document.querySelector('#testAiBtn').disabled, null, {timeout:10500});
      assert.ok(Date.now()-started < 11000);
      assert.equal((await page.evaluate(()=>sniperAPI.getAiSettings())).keyConfigured,false);
    }
    assert.equal(abortedProbeReplies,2);
    hangGemini = null;
    await page.fill('#aiApiKey','sk-proj-local-test');
    await page.locator('#aiPopover summary').click();
    for (const id of ['aiEndpoint','aiModel']) assert.equal(await page.locator('#'+id).isEditable(), false);
    await page.click('#testAiBtn');
    await page.waitForFunction(()=>document.querySelector('#aiSavedStatus').textContent.includes('文字與圖片辨識測試均通過'));
    assert.equal((await page.evaluate(()=>sniperAPI.getAiSettings())).keyConfigured,false);
    await page.click('#saveAiBtn');
    await page.waitForFunction(()=>document.querySelector('#aiEnabledToggle').getAttribute('aria-pressed')==='true');
    assert.equal(await page.inputValue('#aiModel'),'gpt-5.4-nano');
    assert.equal(await page.inputValue('#aiEndpoint'),'https://api.openai.com/v1/chat/completions');
    await page.keyboard.press('Escape');
  });
  const inPanel = (id, script) => app.evaluate(async ({webContents}, {id,script}) => {
    for (const wc of webContents.getAllWebContents()) {
      if (!wc.getURL().endsWith('/index.html')) continue;
      if (await wc.executeJavaScript('window.sniperAPI.slotId') === id) return wc.executeJavaScript(script);
    }
    throw Error('Missing panel ' + id);
  }, {id,script});
  async function waitPanel(id) {
    await assert.doesNotReject(async () => {
      for (let i=0;i<80;i++) {
        if (await inPanel(id, 'typeof window.orderDraft === "object" && !!document.querySelector("#orderTabs button")').catch(()=>false)) return;
        await new Promise(r=>setTimeout(r,50));
      }
      throw Error('Panel not ready: '+id);
    });
  }
  const command = (id,action,arg) => inPanel(id,'sniperAPI.slotCommand('+JSON.stringify(action)+','+JSON.stringify(arg ?? null)+')');
  async function respond(id, choice) {
    for (let i=0;i<80;i++) {
      if (await inPanel(id, 'document.querySelector("#orderPrompt").open')) {
        await inPanel(id, 'document.querySelector("#orderPrompt button[value='+choice+']").click();void 0');
        return;
      }
      await new Promise(r=>setTimeout(r,35));
    }
    throw Error('Missing confirmation for '+id);
  }
  const schedule = {enabled:true, date:'2099-05-22', time:'12:34:56'};
  async function checkTimer(id, value) {
    const expected = value.enabled ? value.date + ' ' + value.time : '關閉';
    for (let i=0;i<60;i++) {
      const settings = await inPanel(id, '[readTimerSettings(),document.querySelector("#timerBadge").textContent]');
      if (settings[1] === expected) {
        assert.deepEqual(settings[0],value);
        return;
      }
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.fail('Timer did not synchronize to slot ' + id);
  }
  await page.locator('#timerSettingsBtn').click();
  await page.locator('#timerToggle').click();
  await page.locator('#runDate').fill(schedule.date);
  await page.locator('#runTime').fill(schedule.time);
  await page.locator('#runTime').press('Tab');
  await page.keyboard.press('Escape');
  async function checkCard(id, expected) {
    const fields = await inPanel(id, `['cardBadge','cardNumber','cardExpiry','cardholder'].map(
      key => { const el=document.getElementById(key); return key==='cardBadge' ? el.textContent : el.value; })`);
    assert.deepEqual(fields, expected);
  }
  const firstCard = ['•••• 1111','','12/29','Test One'];
  const nextCard = ['•••• 4444','','10/30','Test Two'];
  const clearedCard = ['未保存','','',''];
  await inPanel('A', 'sniperAPI.saveCardDetails({number:"4111111111111111",expiry:"1229",cardholder:"Test One"})');
  await command('A','add'); await waitPanel('B'); await checkTimer('B',schedule);
  await checkCard('B',firstCard);
  await command('B','add'); await waitPanel('C'); await checkTimer('C',schedule);
  await t.test('D/E inherit settings, keep storefronts on detach and dock, and route stop shortcuts', async () => {
    await command('C','add'); await waitPanel('D');
    await command('D','add'); await waitPanel('E');
    await command('E','add');
    assert.equal(await inPanel('E','document.querySelector("[data-order=add]").disabled'),true);
    for (const id of ['D','E']) {
      await checkTimer(id,schedule);
      await checkCard(id,firstCard);
      await inPanel(id,'orderDraft.apply({siteUrl:"https://example.invalid/",items:"Test",targetQty:"1"})');
    }
    const previousDrafts = await Promise.all(['A','B','C'].map(id=>inPanel(id,'window.orderDraft.read()')));
    for (const id of ['A','B','C']) await inPanel(id,'document.getElementById("siteUrl").value="https://example.invalid/"');
    await Promise.all([command('E','clearAll'),respond('E','confirm')]);
    const hosts = () => app.evaluate(({BaseWindow,session}) => BaseWindow.getAllWindows().map(w => ({
      id:w.id, children:w.contentView.children.filter(v => v.webContents?.session === session.fromPartition('persist:chiikawa-storefront-slot-5'))
        .map(v=>v.webContents.id)
    })));
    const before = await hosts();
    const point = {id:'E',runId:0,clientX:400,clientY:500};
    await command('E','drop',{...point,id:'A'});
    await command('E','drop',{...point,runId:8});
    assert.deepEqual(await hosts(),before);
    const previewBeforeRelease = await app.evaluate(async ({webContents,BaseWindow}) => {
      const panel = webContents.getAllWebContents().find(p=>p.isFocused() && p.getURL().endsWith('/index.html'));
      let preview;
      const {x,y} = await panel.executeJavaScript("document.querySelector('[data-order=select][data-slot=E]').getBoundingClientRect().toJSON()");
      for (const [type, dy] of [['mouseMove',0],['mouseDown',0],['mouseMove',12],['mouseMove',90],['mouseUp',90]]) {
        panel.sendInputEvent({type, button:'left', x:Math.round(x)+12, y:Math.round(y)+10+dy, clickCount:1,
          modifiers:type==='mouseDown'||type==='mouseMove'&&dy ? ['leftButtonDown'] : []});
        await new Promise(r=>setTimeout(r,35));
        if (type === 'mouseMove' && dy === 90) {
          preview = BaseWindow.getAllWindows().find(w=>w.getTitle()==='槽位 E')?.id;
        }
      }
      return preview;
    });
    assert.ok(previewBeforeRelease);
    await states(rows=>rows[4].detached);
    assert.equal(await inPanel('E','document.body.classList.contains("slot-detached")'),true);
    assert.equal(await inPanel('E','getComputedStyle(document.querySelector("[data-order=clearAll]")).display'),'none');
    const snapshot = await inPanel('E','sniperAPI.slotState()');
    assert.equal(snapshot.selected,'A');
    assert.equal(snapshot.slots[4].detached,true);
    const floating = await hosts();
    assert.equal(floating.length,2);
    assert.equal(floating.find(w=>w.id!==before[0].id).id,previewBeforeRelease);
    assert.equal(before[0].children.length,1);
    assert.deepEqual(floating.find(w=>w.id!==before[0].id).children,before[0].children);
    const shortcut = shift => app.evaluate(({BaseWindow},shift) => {
      const panel = BaseWindow.getAllWindows().flatMap(w=>w.contentView.children)
        .find(v=>v.webContents?.getURL().endsWith('/index.html') && v.webContents.isFocused()).webContents;
      for (const type of ['keyDown','keyUp']) panel.sendInputEvent({type,keyCode:'F9',modifiers:shift?['shift']:[]});
    },shift);
    for (const id of ['D','E']) await inPanel(id,'document.querySelector("#startBtn").click()');
    await states(rows=>rows[3].busy && rows[4].busy);
    await inPanel('E','for(let i=0;i<4;i++) document.getElementById("startBtn").click()');
    await command('A','select','D');
    await Promise.all([command('D','clearAll'),respond('D','confirm')]);
    await inPanel('D','sniperAPI.saveCardDetails({number:"4000000000004444",expiry:"1030",cardholder:"Test Two"})');
    await checkCard('E',nextCard);
    await inPanel('D','sniperAPI.saveCardDetails({number:"4111111111111111",expiry:"1229",cardholder:"Test One"})');
    const updatedSchedule = {...schedule,time:'21:32:10'};
    const setTime = value => inPanel('D','(()=>{const n=document.getElementById("runTime");n.value=' +
      JSON.stringify(value) + ';n.dispatchEvent(new Event("change"))})()');
    await setTime(updatedSchedule.time);
    await checkTimer('E',updatedSchedule);
    await setTime(schedule.time);
    await command('D','select','E');
    const active = await states(rows=>rows[3].busy && rows[4].busy);
    assert.equal(active[4].runId,1);
    await shortcut(false);
    await states(rows=>rows[3].busy && !rows[4].busy);
    const destination = await app.evaluate(async ({BrowserWindow,BaseWindow}) => {
      const win = BrowserWindow.getAllWindows()[0], pos = win.getContentBounds();
      const y = await win.webContents.executeJavaScript('document.getElementById("orderBar").getBoundingClientRect().top');
      const from = BaseWindow.getAllWindows().find(w=>w.id!==win.id).getContentBounds();
      return {clientX:pos.x+120-from.x,clientY:pos.y+y+10-from.y};
    });
    await command('E','drop',{...point,...destination,runId:1});
    assert.equal((await inPanel('E','sniperAPI.slotState()')).selected,'E');
    assert.deepEqual(await hosts(),before);
    await states(rows=>rows[3].busy);
    await shortcut(true);
    await states(rows=>rows.every(s=>!s.busy));
    await command('E','select','C');
    await command('C','close','D');
    await command('C','add'); await waitPanel('D');
    await checkTimer('D',schedule);
    await checkCard('D',firstCard);
    assert.equal(await inPanel('D','Array.from(document.querySelectorAll("#orderTabs [role=tab]"),b=>b.dataset.slot).join("")'),'ABCDE');
    await command('D','select','C');
    await command('C','close','E'); await command('C','close','D');
    for (const [i,id] of ['A','B','C'].entries())
      await inPanel(id,'orderDraft.apply(' + JSON.stringify(previousDrafts[i]) + ')');
  });
  await t.test('AI settings propagate on creation, key replacement, toggling, tab selection and deletion', async () => {
    async function checkAll(enabled, model, endpoint) {
      for (const id of ['A','B','C']) {
        const state = await inPanel(id, `(async () => {
          const s = await sniperAPI.getAiSettings();
          return [s.enabled,s.keyConfigured,s.model,s.endpoint,aiEnabledToggle.getAttribute('aria-pressed'),
            aiModelInput.value,aiEndpointInput.value,aiApiKeyInput.value];
        })()`);
        assert.deepEqual(state,[enabled,Boolean(model),model,endpoint,String(enabled),model,endpoint,''],id);
      }
    }
    const openai = 'https://api.openai.com/v1/chat/completions';
    const gemini = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
    await checkAll(true,'gpt-5.4-nano',openai);
    await command('C','select','B');
    await inPanel('B', 'aiApiKeyInput.value="AQ."+"A".repeat(24); saveAiBtn.click()');
    await page.waitForFunction(()=>aiModelInput.value==='gemini-3.5-flash-lite');
    await checkAll(true,'gemini-3.5-flash-lite',gemini);
    await command('B','select','C');
    for (const enabled of [false,true]) {
      await inPanel('C','aiEnabledToggle.click()');
      await page.waitForFunction(enabled=>aiEnabledToggle.getAttribute('aria-pressed')===String(enabled), enabled);
      await checkAll(enabled,'gemini-3.5-flash-lite',gemini);
    }
    await inPanel('C','document.querySelector("#clearAiBtn").click()');
    await page.waitForFunction(()=>!document.querySelector('#aiModel').value);
    await checkAll(false,'','');
  });
  await t.test('payment card changes propagate to all three trusted panels', async () => {
    await checkCard('C',firstCard);
    await inPanel('C','sniperAPI.clearCardDetails()');
    for (const id of ['A','B','C']) await checkCard(id,clearedCard);
    const summary = await inPanel('B','sniperAPI.saveCardDetails({number:"5555555555554444",expiry:"1030",cardholder:"Test Two"})');
    assert.equal(summary.number, undefined);
    for (const id of ['A','B','C']) await checkCard(id,nextCard);
  });
  await t.test('three slots keep their navigation and summary outside the compact activity log', async () => {
    for (const id of ['A','B','C']) {
      assert.equal(await inPanel(id, 'document.querySelector(".activity-panel [data-order=select], #otherOrders") === null'), true);
      assert.match(await inPanel(id, 'document.querySelector("#ordersSummary").textContent'), /A ○ 待命.*B ○ 待命.*C ○ 待命/);
    }
    const layout = await inPanel('C', `(() => {
      const grid = document.querySelector('#slotsGrid');
      const label = document.querySelector('#liveLogsLabel');
      const emptyHeight = grid.getBoundingClientRect().height;
      renderSlots([{status:'已開啟結帳頁',currentItem:'版面測試',latencyMs:10,addedItems:['版面測試']}]);
      const logGap = label.getBoundingClientRect().top - grid.getBoundingClientRect().bottom;
      renderSlots([]);
      return {
        adjacent: grid.nextElementSibling === label,
        noSummary: !document.querySelector('#orderMetrics') && document.querySelector('#orderNotice').hidden,
        emptyHeight, logGap
      };
    })()`);
    assert.equal(layout.adjacent, true);
    assert.equal(layout.noSummary, true);
    assert.equal(layout.emptyHeight, 0);
    assert.ok(layout.logGap >= 0 && layout.logGap <= 6, 'Unexpected gap before logs: ' + layout.logGap);
  });
  await t.test('only tabs waiting for CAPTCHA pulse and the animation clears on resume or stop', async () => {
    const tabs = page.locator('#orderTabs [role=tab]');
    const animations = phases => tabs.evaluateAll((buttons, phases) => buttons.map((button, i) => {
      button.dataset.phase = phases[i];
      return getComputedStyle(button).animationName;
    }), phases);
    try {
      await page.emulateMedia({reducedMotion:'no-preference'});
      assert.deepEqual(await animations(['captcha','login','captcha']), ['captchaPulse','none','captchaPulse']);
      assert.deepEqual(await animations(['running','captcha','stopped']), ['none','captchaPulse','none']);
      assert.deepEqual(await animations(['idle','stopped','manual']), ['none','none','none']);
      await page.emulateMedia({reducedMotion:'reduce'});
      assert.deepEqual(await animations(['captcha','captcha','captcha']), ['none','none','none']);
    } finally {
      await animations(['idle','idle','idle']);
      await page.emulateMedia({reducedMotion:null});
    }
  });
  await t.test('copy dialog lists each destination separately and cancels with Escape or the secondary button', async () => {
    await command('C','select','A');
    await page.locator('#siteUrl').fill('https://chiikawamarket.jp/');
    await page.locator('#items').fill('來源設定');
    const previous = await inPanel('B', 'orderDraft.read()');
    const dialog = page.getByRole('dialog', { name: '從槽位 A 複製設定' });
    for (const how of ['escape', 'cancel']) {
      await page.getByRole('button', {name: '複製設定至其他槽'}).click();
      await dialog.waitFor();
      assert.deepEqual(await dialog.locator('li strong').allTextContents(), ['槽位 B', '槽位 C']);
      assert.deepEqual(await dialog.locator('li span').allTextContents(), Array(2).fill('覆寫商店、網址、品名與件數'));
      assert.ok(await dialog.evaluate(el => parseFloat(getComputedStyle(el).paddingLeft) >= 16));
      const cancel = dialog.getByRole('button', {name: '取消'});
      assert.ok(await cancel.evaluate(el => document.activeElement === el));
      assert.ok(await dialog.evaluate(el => {
        const [secondary, primary] = el.querySelectorAll('button');
        return getComputedStyle(secondary).backgroundColor === 'rgb(31, 41, 55)' &&
          getComputedStyle(primary).backgroundColor === getComputedStyle(document.querySelector('#startBtn')).backgroundColor;
      }));
      if (how === 'escape') await page.keyboard.press('Escape');
      else await cancel.click();
      await dialog.waitFor({state: 'hidden'});
      assert.deepEqual(await inPanel('B', 'orderDraft.read()'), previous);
    }
    await command('A','select','C');
  });
  assert.equal(await inPanel('C','document.querySelector("[data-order=add]").disabled'),false);
  assert.equal(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().length),1);
  const tabs = await inPanel('C', `[...document.querySelectorAll('#orderTabs [role=tab]')].map(b => b.textContent.trim())`);
  assert.deepEqual(tabs, ['槽位 A 本機　○ 待命', '槽位 B　○ 待命', '槽位 C　○ 待命']);
  for (const id of ['A','B','C']) {
    assert.equal(await inPanel(id, '!!document.querySelector("#orderIdentity, [data-order=renew]")'), false);
    assert.equal(await inPanel(id, '!document.querySelector("[data-order=fillCard]")'), true);
  }
  const draft = {siteUrl:'http://slot-ui.invalid/products/fixture',items:'Fixture（Ａ）',targetQty:'2'};
  const updated = {...schedule, time:'15:01:02'};
  await t.test('all timer controls follow edits from B and C without copying order settings or arming slots', async () => {
    await command('C','select','B');
    await inPanel('B','document.querySelector("#timerToggle").click()');
    for (const id of ['A','B','C']) await checkTimer(id,{...schedule,enabled:false});
    await command('B','select','C');
    await inPanel('C',`document.querySelector('#timerToggle').click();
      const clockField=document.querySelector('#runTime'); clockField.value='15:01:02';
      clockField.dispatchEvent(new Event('change'));`);
    for (const id of ['A','B','C']) await checkTimer(id,updated);
    assert.deepEqual(await inPanel('A','JSON.parse(localStorage.getItem(TIMER_SETTINGS_KEY))'),updated);
    assert.ok((await inPanel('C','sniperAPI.slotState()')).slots.every(s=>!s.busy && s.runId===0));
  });
  await inPanel('C','orderDraft.apply('+JSON.stringify(draft)+')');
  await Promise.all([command('C','copy'),respond('C','confirm')]);
  assert.equal((await inPanel('B','orderDraft.read()')).items,draft.items);
  for (const id of ['A','B','C']) await checkTimer(id,updated);
  await command('C','select','A');
  async function states(check) {
    let snapshot;
    for (let i=0;i<80;i++) {
      snapshot=await page.evaluate(() => window.sniperAPI.slotState());
      if (check(snapshot.slots)) return snapshot.slots;
      await new Promise(r=>setTimeout(r,50));
    }
    assert.fail('Unexpected order states '+JSON.stringify(snapshot));
  }
  await page.keyboard.press('Shift+F8');
  await states(rows=>rows.length===3 && rows.every(r=>r.busy && r.runId===1));
  assert.equal(await inPanel('A','document.querySelector("#orderPrompt").open'),false);
  await page.click('[data-order="startAll"]');
  assert.ok((await inPanel('A','sniperAPI.slotState()')).slots.every(r=>r.runId===1));
  await page.keyboard.press('F9');
  await states(rows=>!rows[0].busy && rows[1].busy && rows[2].busy);
  await page.keyboard.press('F8');
  await states(rows=>rows[0].busy && rows[0].runId===2 && rows[1].runId===1);
  await page.keyboard.press('Shift+F9');
  await states(rows=>rows.every(r=>!r.busy && r.phase==='stopped'));
  await t.test('scheduled runs and stops reach the log while Electron is open', async () => {
    const journalDir = path.join(profile,'logs');
    const file = fs.readdirSync(journalDir).find(name=>name.startsWith('flow-'));
    let rows;
    await assert.doesNotReject(async () => {
      for (let i=0;i<60;i++) {
        const data = fs.readFileSync(path.join(journalDir,file),'utf8');
        rows = data.split('\n').slice(0,-1).map(line=>JSON.parse(line));
        if (['A','B','C'].every(id=>rows.some(r=>r.slotId===id && r.slotPhase==='stopped'))) return;
        await new Promise(resolve=>setTimeout(resolve,50));
      }
      assert.fail('Missing terminal status in running application journal');
    });
    const displayTime = await app.evaluate((_electron, value)=>new Date(value).toLocaleString(), updated.date+'T'+updated.time);
    for (const slotId of ['A','B','C']) {
      assert.ok(rows.some(r=>r.type==='run-start' && r.slotId===slotId && r.runId===1));
      assert.ok(rows.some(r=>r.phase==='waiting' && r.slotId===slotId && r.runId===1));
      assert.ok(rows.some(r=>r.slotId===slotId && r.runId===1 && r.message?.includes(displayTime)));
      assert.ok(rows.some(r=>r.slotId===slotId && r.message?.includes('停止')));
    }
  });
  await command('A','select','C');
  for (const id of ['A','B','C']) {
    await inPanel(id,'sniperAPI.browserGo('+JSON.stringify(origin+'/view-'+id)+')');
  }
  // The collapsed pane has no CSS box. The native storefront must retain a
  // usable viewport for checkbox hit testing until the user expands it again.
  await inPanel('C','sniperAPI.toggleBrowser()');
  let parked;
  for (let i=0;i<60;i++) {
    parked = await inPanel('C','sniperAPI.getBrowserInfo()');
    if (!parked.visible && !parked.viewVisible && parked.bounds.x < 0) break;
    await new Promise(resolve=>setTimeout(resolve,40));
  }
  assert.ok(!parked.visible && parked.bounds.x < 0 && parked.bounds.width > 0 && parked.bounds.height > 0);
  await inPanel('C','sniperAPI.toggleBrowser()');
  for (let i=0;i<60;i++) {
    parked = await inPanel('C','sniperAPI.getBrowserInfo()');
    if (parked.viewVisible && parked.bounds.x >= 0) break;
    await new Promise(resolve=>setTimeout(resolve,40));
  }
  assert.ok(parked.visible && parked.viewVisible && parked.bounds.x >= 0, JSON.stringify(parked));
  // Compare real native bounds with the renderer after the user switches layout.
  for (const stacked of [false, true]) {
    if (stacked) await inPanel('C', 'document.querySelector("#layoutToggleBtn").click()');
    const measure = `(async () => {
      const pane = document.querySelector('#shopPane');
      const toolbar = document.querySelector('#shopToolbar');
      const rect = document.querySelector('#shopViewport').getBoundingClientRect();
      const bar = toolbar.getBoundingClientRect();
      const info = await sniperAPI.getBrowserInfo();
      return {
        stacked: document.body.classList.contains('stacked-layout'),
        firstChild: pane.firstElementChild.id,
        topGap: bar.top - pane.getBoundingClientRect().top - parseFloat(getComputedStyle(pane).borderTopWidth),
        bottomGap: rect.top - bar.bottom,
        visible: info.viewVisible, native: info.bounds,
        viewport: {x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height)}
      };
    })()`;
    let geometry;
    for (let i = 0; i < 60; i++) {
      geometry = await inPanel('C', measure);
      if (geometry.visible && Object.keys(geometry.viewport).every(k => geometry.viewport[k] === geometry.native[k])) break;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.equal(geometry.stacked, stacked);
    assert.equal(geometry.firstChild, 'shopToolbar');
    // Computed CSS borders can be fractional at OS display scales such as 125%.
    assert.ok(Math.abs(geometry.topGap) < 0.02 && Math.abs(geometry.bottomGap) < 0.02 && geometry.visible, JSON.stringify(geometry));
    assert.ok(geometry.viewport.width > 0 && geometry.viewport.height > 0);
    assert.deepEqual(geometry.native, geometry.viewport);
  }
  await inPanel('C', 'document.querySelector("#layoutToggleBtn").click()');
  const sessions = () => app.evaluate(async ({webContents})=>{
    const list = webContents.getAllWebContents().filter(w=>w.getURL().includes('/view-')).sort((a,b)=>a.getURL().localeCompare(b.getURL()));
    const out = [];
    for (const w of list) {
      await w.session.cookies.set({ url:new URL('/',w.getURL()).href,name:'example',value:w.getURL().slice(-1) });
    }
    for (const w of list) out.push([w.session.isPersistent(),(await w.session.cookies.get({name:'example'}))[0].value]);
    return out;
  });
  assert.deepEqual(await sessions(),[[true,'A'],[true,'B'],[true,'C']]);
  // Reproduce switching away while A is waiting for the store to enable its
  // controls. A must keep rendering and see its own cart when B removes an item.
  const storeScript = (id, script) => app.evaluate(({webContents}, {id,script}) =>
    webContents.getAllWebContents().find(w=>w.getURL().endsWith('/view-'+id)).executeJavaScript(script), {id,script});
  await command('C','select','A');
  for (const id of ['A','B','C']) await storeScript(id, "localStorage.setItem('testCart','1')");
  await storeScript('A', `window.hiddenDuringWait=false;
    document.addEventListener('visibilitychange',()=>{if(document.hidden)window.hiddenDuringWait=true;});
    document.querySelector('#target').disabled=true;`);
  await command('A','select','B');
  await storeScript('B', "localStorage.removeItem('testCart')");
  await inPanel('B', 'document.querySelector("textarea").focus()');
  await storeScript('A', `new Promise(resolve=>requestAnimationFrame(()=>{
    document.querySelector('#target').disabled=false;resolve();
  }))`);
  assert.deepEqual(await storeScript('A', "[window.hiddenDuringWait,document.querySelector('#target').disabled,localStorage.testCart]"), [false,false,'1']);
  assert.equal(await storeScript('B', "localStorage.getItem('testCart')"), null);
  assert.equal(await storeScript('C', "localStorage.testCart"), '1');
  await command('B','select','C');
  const {prepareStoreButton,dispatchStoreClick,terminalPage} = require('./store-interaction');
  const background = await app.evaluate(async ({webContents}, scripts) => {
    const list = webContents.getAllWebContents(), owner = list.find(w=>w.getURL().endsWith('/view-B'));
    const dispatch = Function('return ('+scripts.terminal+')')();
    const clickStore = Function('terminalPage','return ('+scripts.click+')')(dispatch);
    const zoom = owner.getZoomFactor();
    const point = await owner.executeJavaScript('('+scripts.prepare+')(document.querySelector("#target"),'+zoom+',false,true)');
    const click = await clickStore(owner,point,owner.getURL(),zoom,()=>false);
    if (!click.ok) throw Error(JSON.stringify({click,point,dom:await owner.executeJavaScript('JSON.stringify([document.visibilityState,innerWidth,innerHeight,document.querySelector("#target").getBoundingClientRect(),document.elementFromPoint(20,15)?.tagName])')}));
    // Electron queues native mouse events. Wait for this one dispatch to reach
    // the renderer before sampling all three slots.
    for (let i=0; i<40; i++) {
      if (await owner.executeJavaScript('document.querySelector("#target").dataset.hit')) break;
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    const hits = await Promise.all(['A','B','C'].map(id => list.find(w=>w.getURL().endsWith('/view-'+id)).executeJavaScript('document.querySelector("#target").dataset.hit || ""')));
    return {ok:click.ok,hits};
  },{prepare:prepareStoreButton.toString(),click:dispatchStoreClick.toString(),terminal:terminalPage.toString()});
  assert.deepEqual(background, {ok:true,hits:['','1','']});
  const scheduled = {siteUrl:draft.siteUrl, items:[draft.items], targetQty:2, scheduledAt:Date.now() + 120000};
  await inPanel('B', 'sniperAPI.start(' + JSON.stringify(scheduled) + ')');
  await states(rows => rows[1].busy);
  await app.evaluate(async ({webContents})=>{
    const owner=webContents.getAllWebContents().find(w=>w.getURL().endsWith('/view-B'));
    await owner.executeJavaScript("window.open('/checkout/private');void 0",true);
  });
  let snapshot;
  for (let i=0;i<80;i++) {
    snapshot=await inPanel('C','sniperAPI.slotState()');
    if (snapshot.slots.find(s=>s.id==='B').atCheckout && await app.evaluate(({webContents})=>
      webContents.getAllWebContents().some(w=>w.getURL().includes('/checkout/private')))) break;
    await new Promise(r=>setTimeout(r,50));
  }
  assert.equal(snapshot.selected,'C');
  const child = await app.evaluate(({webContents})=>{
    const list=webContents.getAllWebContents();
    return list.find(w=>w.getURL().includes('/checkout/private'))?.session === list.find(w=>w.getURL().endsWith('/view-B')).session;
  });
  assert.ok(child);
  async function verifyCheckout(id, expectedUrl) {
    let info;
    for (let i = 0; i < 80; i++) {
      info = await inPanel(id, 'sniperAPI.getBrowserInfo()');
      if (info.url === expectedUrl && info.viewVisible && info.bounds?.x >= 0) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(info.url, expectedUrl);
    assert.ok(info.viewVisible && info.bounds.x >= 0 && info.bounds.width > 0 && info.bounds.height > 0);
    assert.equal((await inPanel(id, 'sniperAPI.getBrowserToolbarState()')).url, expectedUrl);
    assert.equal(await inPanel(id, '!!document.querySelector(\'#orderCover, [data-order="reveal"]\')'), false);
    let visible;
    for (let i = 0; i < 80; i++) {
      visible = await app.evaluate(async ({ webContents }, url) => {
        const wc = webContents.getAllWebContents().find(w => w.getURL() === url);
        const hit = await wc.executeJavaScript(`['#contact','iframe'].every(selector => {
          const el = document.querySelector(selector);
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return el === document.elementFromPoint(r.left + 3, r.top + 3) && getComputedStyle(el).visibility === 'visible';
        }) && document.querySelector('iframe').contentDocument === null`);
        const frame = wc.mainFrame.frames.find(f => f.url.startsWith('data:'));
        const frameValue = await frame?.executeJavaScript('document.querySelector("input")?.value');
        return { hit, frameValue };
      }, expectedUrl);
      if (visible.hit && visible.frameValue === 'Frame field') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.deepEqual(visible, { hit: true, frameValue: 'Frame field' });
  }
  await command('C','select','B');
  await verifyCheckout('B', origin + '/checkout/private');
  const stopped = (await states(rows => rows[1].atCheckout && !rows[1].busy))[1];
  assert.equal(stopped.phase, 'checkout');
  // Sample the exported bitmap in the test renderer. The live page stays in view.
  await inPanel('B', `const originalEncode = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function (...args) {
      const r = document.querySelector('#shopViewport').getBoundingClientRect();
      window.exportedShopPixel = [...this.getContext('2d').getImageData(
        (r.x + r.width / 2) * this.width / innerWidth, (r.y + r.height / 2) * this.height / innerHeight, 1, 1).data];
      return originalEncode.apply(this, args);
    }; void 0`);
  const exported = await inPanel('B', 'sniperAPI.exportErrorReport({flowType:"normal"})');
  assert.ok(exported.testMode && exported.screenshotBytes > 0);
  assert.ok(exported.logCount > 0);
  assert.deepEqual(await inPanel('B','window.exportedShopPixel'), [17, 24, 39, 255]);
  await verifyCheckout('B', origin + '/checkout/private');
  // A manual edit remains on the same checkout document after a round trip.
  await app.evaluate(async ({webContents}, url) => {
    const wc = webContents.getAllWebContents().find(w => w.getURL() === url);
    wc.focus();
    await wc.executeJavaScript('document.querySelector("#contact").select()');
    await wc.insertText('Manually edited');
  }, origin + '/checkout/private');
  await command('B','select','A'); await command('A','select','B');
  await verifyCheckout('B', origin + '/checkout/private');
  assert.equal(await app.evaluate(async ({webContents}, url) => {
    const wc = webContents.getAllWebContents().find(w => w.getURL() === url);
    return wc.executeJavaScript('document.querySelector("#contact").value');
  }, origin + '/checkout/private'), 'Manually edited');
  const next = {...scheduled, items:['Changed exact title'], siteUrl:origin + '/view-restart'};
  await inPanel('B', 'sniperAPI.start(' + JSON.stringify(next) + ')');
  await states(rows => rows[1].busy && rows[1].runId === stopped.runId + 1);
  assert.equal((await inPanel('B','sniperAPI.getBrowserInfo()')).url, origin + '/checkout/private');
  const cookie = await app.evaluate(async ({webContents}, url) => {
    const wc = webContents.getAllWebContents().find(w => w.getURL() === url);
    return (await wc.session.cookies.get({name:'example'}))[0]?.value;
  }, origin + '/checkout/private');
  assert.equal(cookie, 'B');
  await inPanel('B','sniperAPI.stop()');
  await states(rows => !rows[1].busy);
  await inPanel('B','sniperAPI.start(' + JSON.stringify(next) + ')');
  await states(rows => rows[1].busy && rows[1].runId === stopped.runId + 2);
  await inPanel('B','sniperAPI.stop()');
  await states(rows => !rows[1].busy);
  // These inert pages have no cart data. A rerun must read both cart sources
  // and stop before dispatch when neither one proves the contents.
  const beforeRead = cartReads;
  const beforePage = cartPages;
  await inPanel('B', 'sniperAPI.start(' + JSON.stringify({...next, scheduledAt:null}) + ')');
  await states(rows => !rows[1].busy && rows[1].phase === 'error' && rows[1].runId === stopped.runId + 3);
  assert.ok(cartReads > beforeRead && cartPages > beforePage);
  assert.equal(cartWrites, 0);
  // An obsolete IPC request must not reset a persistent session or open a prompt.
  await command('B','renew');
  assert.equal(await inPanel('B','document.querySelector("#orderPrompt").open'), false);
  await command('B','select','A');
  await command('A','close','B');
  await states(rows => !rows.some(row => row.id === 'B'));
  await command('A','add');
  await waitPanel('B');
  await checkCard('B',nextCard);
  await inPanel('B','sniperAPI.clearCardDetails()');
  for (const id of ['A','B','C']) await checkCard(id,clearedCard);
  await inPanel('B','sniperAPI.browserGo('+JSON.stringify(origin+'/view-new')+')');
  const reopenedCookie = await app.evaluate(async ({webContents}, url) => {
    const wc = webContents.getAllWebContents().find(w => w.getURL() === url);
    return (await wc.session.cookies.get({url, name:'example'}))[0]?.value;
  }, origin + '/view-new');
  assert.equal(reopenedCookie, 'B');
  await inPanel('A','sniperAPI.browserGo(' + JSON.stringify(origin+'/view-A') + ')');
  await inPanel('C','sniperAPI.browserGo(' + JSON.stringify(origin+'/view-C') + ')');
  await command('B','select','A');
  // A missing read locks only the requester. Use proven collision here to
  // exercise the group hold and the existing login audit.
  evidenceMode = 'shared';
  await app.evaluate(async ({webContents}, url) => {
    await webContents.getAllWebContents().find(w=>w.getURL().endsWith('/view-new')).loadURL(url);
  },origin+'/account/login');
  const auth = await states(rows=>rows.every(row=>row.blocked));
  await page.locator('#orderNotice [data-order=recheck]').waitFor({ state: 'visible' });
  assert.ok((await page.locator('#orderNotice').innerText()).includes(auth.find(row => row.id === 'A').blocked));
  assert.ok(auth.every(row=>row.count===null && !row.busy));
  assert.equal((await inPanel('A','sniperAPI.slotState()')).selected,'A');
  await app.evaluate(async ({webContents},url)=>{
    await webContents.getAllWebContents().find(w=>w.getURL().endsWith('/account/login')).loadURL(url);
  },origin+'/account');
  await states(rows=>rows.every(row=>row.blocked));
  assert.equal(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().length),1);
  await inPanel('A', 'sniperAPI.browserGo(' + JSON.stringify(origin + '/checkout/direct') + ')');
  await verifyCheckout('A', origin + '/checkout/direct');
  // The login audit above left all three panels blocked. Exercise the same
  // restart IPC as F8 with deterministic read-only evidence and a future timer.
  await command('A', 'select', 'C');
  const slotC = rows => rows.find(row => row.id === 'C');
  const previous = slotC((await inPanel('C','sniperAPI.slotState()')).slots).runId;
  const retry = 'sniperAPI.start(' + JSON.stringify({...next, siteUrl: origin + '/view-C'}) + ')';
  evidenceMode = 'shared';
  await inPanel('C', retry);
  await states(rows => !slotC(rows).busy && slotC(rows).blocked.includes('相同購物車'));
  assert.equal(slotC((await inPanel('C','sniperAPI.slotState()')).slots).runId, previous);

  evidenceMode = 'separate';
  await inPanel('C', retry);
  await states(rows => slotC(rows).phase === 'rechecking');
  await inPanel('C','document.querySelector("#stopBtn").click()');
  await states(rows => !slotC(rows).busy && slotC(rows).runId === previous && !!slotC(rows).blocked);

  await inPanel('C', retry + ';' + retry);
  await states(rows => slotC(rows).busy && slotC(rows).phase === 'running' &&
    slotC(rows).runId === previous + 1 && !slotC(rows).blocked && rows.every(row => row.id === 'C' || !row.busy));
  await inPanel('C','sniperAPI.stop()');
  await states(rows => !slotC(rows).busy);
  // Closing another tab must not switch focus or erase its session.
  assert.equal(await inPanel('C','document.querySelector(\'[data-order=close][data-slot=A]\') === null'), true);
  await inPanel('C','document.querySelector(\'[data-order=close][data-slot=B]\').click()');
  await states(rows => rows.length === 2 && rows.every(s => s.id !== 'B'));
  assert.equal((await inPanel('C','sniperAPI.slotState()')).selected, 'C');
  await inPanel('C', retry);
  await states(rows => slotC(rows)?.busy && slotC(rows).phase === 'running');
  await inPanel('C','setTimeout(() => document.querySelector(\'[data-order=close][data-slot=C]\').click(), 0); void 0');
  await states(rows => rows.length === 1 && rows[0].id === 'A');
  assert.equal((await inPanel('A','sniperAPI.slotState()')).selected, 'A');
  await command('A','add'); await waitPanel('B'); await command('B','add'); await waitPanel('C');
  for (const id of ['B','C']) await checkTimer(id,updated);
  for (const id of ['B','C']) await checkCard(id,clearedCard);
  assert.equal((await inPanel('C','sniperAPI.slotState()')).slots.find(s=>s.id==='C').busy, false);
  await inPanel('C','sniperAPI.browserGo('+JSON.stringify(origin+'/view-reopened-C')+')');
  const kept = await app.evaluate(async ({webContents},url) => {
    const store = webContents.getAllWebContents().find(w=>w.getURL()===url).session;
    return (await store.cookies.get({url,name:'example'}))[0]?.value;
  },origin+'/view-reopened-C');
  assert.equal(kept,'C');
  await inPanel('C', retry);
  await inPanel('B', retry);
  await states(rows => rows.filter(row => row.busy && row.phase === 'running').length === 2);
  const activeRun = slotC((await page.evaluate(() => sniperAPI.slotState())).slots).runId;
  await command('C','close','B');
  await states(rows => rows.length === 2 && slotC(rows).busy && slotC(rows).runId === activeRun);
  await inPanel('C','sniperAPI.stop()');
  await states(rows => !slotC(rows).busy);
  await t.test('the real open-shop IPC settles verification and releases its operation lock',async () => {
    await inPanel('C','sniperAPI.openShop(' + JSON.stringify(origin+'/verification-fixture') + ')');
    await states(rows=>rows.find(s=>s.id==='C').phase==='captcha');
    await states(rows=>rows.find(s=>s.id==='C').phase==='idle');
    await inPanel('C','sniperAPI.openShop(' + JSON.stringify(origin+'/after-verification') + ')');
    let landed = false;
    for (let i=0;i<40;i++) {
      const info = await inPanel('C','sniperAPI.getBrowserInfo()');
      if (info.url.endsWith('/after-verification')) { landed = true; break; }
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.equal(landed,true);
  });
  await t.test('checkout retries after a modal, delayed fields and remount, confirms live values and supports manual fill', async () => {
    const native = 'https://chiikawamarket.jp/checkouts/cn/electron-fixture';
    const shopPay = 'https://shop.app/checkout/electron-fixture';
    const pci = 'https://checkout.pci.shopifyinc.com/fixture/';
    await command('C','select','A'); await command('A','add'); await waitPanel('B');
    await inPanel('A','sniperAPI.saveCardDetails({number:"4111111111111111",expiry:"1229",cardholder:"Test Only"})');
    await app.evaluate(({session},{native,shopPay,pci}) => {
      for (const [slot, route] of [['persist:chiikawa-storefront',shopPay],['persist:chiikawa-storefront-slot-2',native]]) {
        session.fromPartition(slot).protocol.interceptStringProtocol('https', (request, respond) => {
          const {url} = request;
          const htmlResponse = data => respond({data,mimeType:'text/html',charset:'utf-8'});
          if (url === route) {
            const fields = url === native ? '<label for="num">カード番号</label><input id="num" disabled><iframe src="' + pci +
              'expiry-ltr.html"></iframe><label>カードの名義人<input id="holder"></label>' :
              '<input id="num" autocomplete="cc-number"><input id="holder" autocomplete="cc-name">';
            const html = '<form onsubmit="document.body.dataset.submitted=1;return false">' + fields +
              '<label>セキュリティコード<input id="cvv" autocomplete="cc-csc"></label><button>今すぐ支払う</button></form>';
            const remount = url === native ? '<div role="dialog" aria-modal="true" id="prompt">準備中</div><script>' +
              'setTimeout(()=>{prompt = document.getElementById("prompt");prompt.remove()},250);' +
              'const numberField=document.getElementById("num");setTimeout(()=>numberField.disabled=false,550);' +
              'numberField.addEventListener("input",()=>setTimeout(()=>{' +
              'const replacement=numberField.cloneNode();replacement.value="";numberField.replaceWith(replacement);' +
              'document.body.dataset.remounted="1"},80),{once:true});</script>' : '';
            return htmlResponse(html + remount);
          }
          if (url === pci + 'expiry-ltr.html') return htmlResponse('<label>有効期限 (月/年)<input id="expiry"></label>' +
            '<script>expiry.addEventListener("input",()=>{if(!window.allowExpiry)setTimeout(()=>expiry.value="",70)})</script>');
          respond({statusCode:404,data:''});
        });
      }
    },{native,shopPay,pci});
    await command('B','select','A');
    await inPanel('A','sniperAPI.browserGo(' + JSON.stringify(shopPay) + ')');
    await states(rows=>rows.find(s=>s.id==='A').phase === 'checkout');
    assert.equal(await inPanel('A','document.querySelector("#checkoutCardStatus span").textContent'),'已進入 Shop Pay 結帳');
    assert.equal(await inPanel('A','document.querySelector("[data-order=fillCard]")'),null);
    await inPanel('A','document.getElementById("cardSettingsBtn").click(); document.getElementById("fillCurrentCardBtn").click()');
    for (let i=0;i<15;i++) {
      if (await inPanel('A','document.getElementById("cardSavedStatus").textContent.includes("Shop Pay")')) break;
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    assert.match(await inPanel('A','document.getElementById("cardSavedStatus").textContent'),/Shop Pay/);
    assert.equal(await app.evaluate(({webContents},url)=>webContents.getAllWebContents().find(w=>w.getURL()===url)
      .executeJavaScript('document.querySelector("#num").value'),shopPay),'');
    await command('A','select','B');
    const run = (await inPanel('B','sniperAPI.slotState()')).slots.find(s=>s.id==='B').runId;
    await command('B','drop',{id:'B',runId:run,clientX:420,clientY:490});
    await states(rows=>rows.find(s=>s.id==='B').detached);
    await inPanel('B','sniperAPI.browserGo(' + JSON.stringify(native) + ')');
    await states(rows=>rows.find(s=>s.id==='B').phase === 'checkout');
    assert.equal(await inPanel('B','document.querySelector("[data-order=fillCard]")'),null);
    let confirmed = false;
    for (let i=0;i<180;i++) {
      confirmed = await inPanel('B','document.getElementById("logs").innerText.includes("已自動填入本機保存的卡片欄位（2/3）")');
      if (confirmed) break;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.equal(confirmed,true);
    const inspect = () => app.evaluate(async ({webContents},url)=>{
      const w = webContents.getAllWebContents().find(p=>p.getURL()===url);
      const frame = w.mainFrame.framesInSubtree.find(f=>f.url.endsWith('expiry-ltr.html'));
      return [...await w.executeJavaScript('["num","holder","cvv"].map(id=>document.getElementById(id).value).concat(document.body.dataset.submitted||"")'),
        await frame.executeJavaScript('document.querySelector("#expiry").value')];
    },native);
    assert.deepEqual(await inspect(),['4111111111111111','Test Only','','','']);
    await app.evaluate(async ({webContents},url)=>{
      const w = webContents.getAllWebContents().find(w=>w.getURL()===url);
      const remounted = await w.executeJavaScript('document.body.dataset.remounted');
      await w.executeJavaScript('document.querySelector("#holder").value="Manual edit"');
      await w.mainFrame.framesInSubtree.find(f=>f.url.endsWith('expiry-ltr.html'))
        .executeJavaScript('window.allowExpiry=true');
      if (remounted !== '1') throw Error('Payment form did not remount');
    },native);
    assert.equal(await inPanel('B','!!document.querySelector("#detachedCardTools #cardSettingsBtn")'),true);
    await inPanel('B','document.getElementById("cardSettingsBtn").click(); document.getElementById("fillCurrentCardBtn").click()');
    let manual = false;
    for (let i=0;i<100;i++) {
      manual = await inPanel('B','document.getElementById("cardSavedStatus").textContent.includes("已填入 1/3 欄")');
      if (manual) break;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.equal(manual,true);
    assert.deepEqual(await inspect(),['4111111111111111','Manual edit','','','12/29']);
    await command('B','dock');
    await command('B','select','C'); await command('C','select','B');
    await app.evaluate(({webContents},url)=>webContents.getAllWebContents().find(w=>w.getURL()===url)
      .executeJavaScript('document.querySelector("#num").value=""; history.replaceState(null,"","#payment")'),native);
    await new Promise(resolve=>setTimeout(resolve,350));
    assert.equal(await app.evaluate(({webContents},url)=>webContents.getAllWebContents().find(w=>w.getURL()===url+'#payment')
      .executeJavaScript('[document.querySelector("#num").value,document.querySelector("#holder").value].join(":")'),native),':Manual edit');
    await inPanel('B','sniperAPI.browserGo(' + JSON.stringify(native) + ')');
    await new Promise(resolve=>setTimeout(resolve,350));
    assert.deepEqual(await inspect(),['','','','','']);
  });
  await t.test('clear all reads B draft and opens its persistent Pocket cart before the delete confirmation', async () => {
    const pocket = 'https://chiikawa-pocket-goods-store.com';
    await app.evaluate(async ({session,webContents},pocket) => {
      const storeSession = session.fromPartition('persist:chiikawa-storefront-slot-2');
      storeSession.protocol.uninterceptProtocol('https');
      storeSession.protocol.interceptStringProtocol('https',(request,respond)=>{
        const body = '<main><div><a href="/products/item/">Fixture</a><input value="2"><button ' +
          'onclick="document.querySelector(\'main\').textContent=\'カートに商品がありません\'">削除する</button></div></main>' +
          '<script>localStorage.setItem("app:cartId","gid://shopify/Cart/read-only-then-clear")</script>';
        respond({statusCode:request.url === pocket + '/cart/' ? 200 : 404,data:body,mimeType:'text/html',charset:'utf-8'});
      });
      const store = webContents.getAllWebContents().find(w=>w.session===storeSession);
      await store.loadURL('about:blank');
    },pocket);
    for (const id of ['A','C']) await inPanel(id,'document.getElementById("siteUrl").value=""');
    await inPanel('B','orderDraft.apply({siteUrl:' + JSON.stringify(pocket + '/pre-registration/') + ',items:"",targetQty:1})');
    const clearing = command('B','clearAll');
    const waitPrompt = async mode => {
      for (let i=0;i<120;i++) {
        const state = await inPanel('B','(()=>{const p=document.getElementById("orderPrompt");return p.open&&[p.dataset.mode,p.innerText]})()');
        if (state?.[0] === mode) return state[1];
        await new Promise(resolve=>setTimeout(resolve,50));
      }
      throw Error('Missing cart dialog ' + mode);
    };
    assert.match(await waitPrompt('clear'),/槽位 B[\s\S]*將移除全部 2 件/);
    assert.equal((await inPanel('B','sniperAPI.getBrowserInfo()')).url,pocket + '/cart/');
    await respond('B','confirm');
    assert.match(await waitPrompt('result'),/已清空 2 件，重新讀取為 0 件/);
    await respond('B','confirm');
    await clearing;
  });
  assert.equal(cartWrites, 0);
  assert.equal(checkoutSubmissions, 0);
});

test('persistent storefront partitions keep separate login cookies across Electron restarts', {timeout:45000}, async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(),'shopping-reopen-'));
  const env = {...process.env,HARRISON_TEST_USER_DATA:profile};
  delete env.ELECTRON_RUN_AS_NODE;
  t.after(() => fs.rmSync(profile,{recursive:true,force:true,maxRetries:6,retryDelay:200}));
  const partitions = ['A','B','C','D','E'].map(require('./slot-safety').partitionFor);
  for (const seed of [true,false]) {
    const app = await _electron.launch({executablePath:require('electron'),args:[seed ? '.' : 'main.js'],cwd:__dirname,env});
    try {
      const panel = await app.firstWindow();
      await panel.locator('#startBtn').waitFor();
      const legacyTimer = {enabled:true, date:'2099-10-15', time:'18:12:05'};
      if (seed) {
        await panel.evaluate(()=>sniperAPI.saveCardDetails({number:'4111111111111111',expiry:'1229',cardholder:'Restart Test'}));
        await panel.evaluate(value=>localStorage.setItem('chiikawa-sniper-timer-settings-v1', JSON.stringify(value)), legacyTimer);
      } else {
        await panel.waitForFunction(()=>document.getElementById('cardBadge').textContent === '•••• 1111');
        await panel.evaluate(()=>sniperAPI.clearCardDetails());
        assert.equal(fs.existsSync(path.join(profile,'payment-card.enc')),false);
        assert.deepEqual(await panel.evaluate(()=>readTimerSettings()),legacyTimer);
      }
      const values = await app.evaluate(async ({session},{partitions,seed}) => {
        const url='https://example.invalid/';
        const values=[];
        for (const [index,key] of partitions.entries()) {
          const cookies = session.fromPartition(key).cookies;
          if (seed) {
            await cookies.set({url,name:'login-test',value:String(index),expirationDate:Date.now()/1000 + 3600});
            await cookies.flushStore();
          }
          values.push((await cookies.get({url,name:'login-test'}))[0]?.value);
        }
        return values;
      },{partitions,seed});
      assert.deepEqual(values,['0','1','2','3','4']);
      await panel.evaluate(() => sniperAPI.start({siteUrl:'https://example.invalid/', items:[], targetQty:1}));
      await panel.locator('#logs').getByText('請至少輸入一個商品關鍵字。', {exact:false}).waitFor();
    } finally {await app.close();}
  }
  const logDir = path.join(profile,'logs');
  const journals = fs.readdirSync(logDir).filter(file=>file.startsWith('flow-'));
  assert.equal(journals.length, 2);
  for (const file of journals) {
    const events = fs.readFileSync(path.join(logDir,file),'utf8').trimEnd().split('\n').map(line=>JSON.parse(line));
    assert.equal(events[0].type, 'startup');
    assert.equal(events[0].version, require('./package.json').version);
    assert.ok(events.some(row=>row.slotId==='A' && row.level==='error' && row.message==='請至少輸入一個商品關鍵字。'));
  }
});
