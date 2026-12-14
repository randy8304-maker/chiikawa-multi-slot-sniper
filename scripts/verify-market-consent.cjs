'use strict';
// Opt-in real storefront test. Each round has a disposable profile and each
// slot starts once. Leave browser verification to the person at the window.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { terminalPage, readConsentFields, storefrontProductTitle } = require('../store-interaction');
const root = path.resolve(__dirname, '..');
const productUrl = 'https://chiikawamarket.jp/products/4571609408598-01';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const output = path.join(root, 'logs', 'market-consent-' + Date.now() + '.jsonl');
function record(entry) {
  const line = JSON.stringify({time:new Date().toISOString(), ...entry});
  fs.appendFileSync(output, line + '\n');
  console.log(line);
}

async function round(roundNumber, cases) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'market-consent-'));
  let app;
  try {
    const env = {...process.env, HARRISON_TEST_USER_DATA:profile};
    delete env.ELECTRON_RUN_AS_NODE;
    app = await _electron.launch({executablePath:require('electron'), args:[root], cwd:root, env});
    const window = await app.firstWindow();
    await window.locator('[data-order=add]').waitFor();
    const panel = (id, script) => app.evaluate(async ({webContents}, {id,script}) => {
      for (const wc of webContents.getAllWebContents().filter(w => w.getURL().endsWith('/index.html'))) {
        if (await wc.executeJavaScript('window.sniperAPI.slotId') === id) return wc.executeJavaScript(script);
      }
      throw Error('找不到槽位 ' + id);
    }, {id,script});
    let selected = 'A';
    for (const [slot,width,height,zoom,collapsed] of cases) {
      const meta = {round:roundNumber,slot,width,height,zoom,collapsed};
      if (slot !== selected) await panel(selected, 'sniperAPI.slotCommand("add")');
      selected = slot;
      await app.evaluate(({BrowserWindow}, {width,height,slot}) => {
        const win = BrowserWindow.getAllWindows()[0];
        win.setSize(width,height);
        win.setTitle('購物條款實測｜槽位 ' + slot);
        win.show();
      }, {width,height,slot});
      for (let i=0;i<80;i++) {
        if (await panel(slot,'Boolean(window.orderDraft)').catch(()=>false)) break;
        await sleep(100);
      }
      await panel(slot,'sniperAPI.browserZoom(' + zoom + ')');
      await panel(slot,'sniperAPI.browserGo(' + JSON.stringify(productUrl) + ')');
      const wcId = await app.evaluate(({webContents},url) => {
        const list = webContents.getAllWebContents().filter(w => w.getURL() === url);
        if (list.length !== 1) throw Error('無法唯一辨識目前商品頁');
        return list[0].id;
      },productUrl);
      const inspect = () => app.evaluate(async ({webContents},{wcId,source,heading}) => {
        const wc=webContents.fromId(wcId);
        return wc.mainFrame.executeJavaScript('('+function(read,title) {
          const challenge = /verify your browser|quick security check|verifying your connection|verify you are human|Captchaを解決|須驗證您的連線/i.test(document.title+' '+document.querySelector('h1')?.innerText+' '+(document.body?.innerText || '').slice(0,400)) ||
            /checkpoint|challenge|captcha/.test(location.pathname) || !!document.querySelector('.g-recaptcha,.h-captcha,iframe[src*="challenge-platform"]');
          if (challenge) return {challenge:true};
          if (!location.pathname.startsWith('/products/')) return {product:false};
          const fields=read('product');
          return {product:true, name:title(), notices:fields.length, pending:fields.filter(f=>!f.checked).length};
        }.toString()+')('+source+','+heading+')');
      },{wcId,source:readConsentFields.toString(),heading:storefrontProductTitle.toString()});
      let info = await inspect();
      if (info.challenge) {
        record({...meta,stage:'等待人工完成商品頁驗證'});
        do { await sleep(2000); info = await inspect(); } while (info.challenge);
      }
      for (let i=0;i<40 && !info.notices;i++) { await sleep(150); info = await inspect(); }
      if (!info.pending) throw Error('商品頁沒有可驗證的未勾選注意事項，未送出加購');
      const draft={siteUrl:productUrl,items:info.name,targetQty:'1',timerEnabled:false,date:'',time:''};
      if (collapsed) await panel(slot,'sniperAPI.toggleBrowser()');
      record({...meta,stage:'商品頁已找到待勾選欄位',count:info.pending});
      await panel(slot,'orderDraft.apply('+JSON.stringify(draft)+');document.querySelector("#startBtn").click();void 0');
      let paused=false, spent=0;
      while (spent < 90000) {
        await sleep(500);
        const state=await panel(slot,'sniperAPI.slotState()');
        const row=state.slots.find(r=>r.id===slot);
        const manual=/captcha|verification|challenge/.test(row.phase);
        if (manual && !paused) {
          record({...meta,stage:'等待人工完成流程中驗證'});
          if (!await panel(slot,'sniperAPI.getBrowserState()')) await panel(slot,'sniperAPI.toggleBrowser()');
        }
        paused=manual;
        if (!manual) spent+=500;
        if (!row.runId || row.busy) continue;
        const logs=await panel(slot,'document.querySelector("#logs").innerText');
        const browser=await panel(slot,'sniperAPI.getBrowserInfo()');
        const evidence={productConsent:logs.includes('商品注意事項已確認勾選'),cartVerified:logs.includes('購物車已核對'),
          cartConsent:logs.includes('購物車條款已確認勾選'),checkoutClick:logs.includes('已點選購物車結帳入口'),
          checkout:terminalPage(browser.url)==='checkout' && row.phase==='checkout',phase:row.phase};
        record({...meta,stage:'流程已停止',...evidence});
        if (!evidence.productConsent || !evidence.cartVerified || !evidence.cartConsent || !evidence.checkout) throw Error('本次流程未完成兩次勾選與結帳停止');
        break;
      }
      if (spent>=90000) throw Error('本輪逾時，停止測試');
    }
  } finally {
    await app?.close();
    if (path.dirname(profile)===os.tmpdir() && path.basename(profile).startsWith('market-consent-'))
      fs.rmSync(profile,{recursive:true,force:true,maxRetries:4,retryDelay:200});
  }
}

(async()=>{
  fs.mkdirSync(path.dirname(output),{recursive:true});
  await round(1,[['A',1440,900,0.8,false],['B',1190,780,1,false],['C',1500,920,1.25,true]]);
  await round(2,[['A',1100,760,1.25,true],['B',1440,900,0.8,false],['C',1280,800,1,false]]);
})().catch(error=>{record({stage:'實測中止',reason:error.message.split('\n')[0].replace(/https?:\/\/\S+/g,'[URL]')});process.exitCode=1;});
