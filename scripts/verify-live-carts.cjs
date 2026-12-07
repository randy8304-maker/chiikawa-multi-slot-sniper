'use strict';
// Explicit opt-in. Each case uses a new test profile and submits at most one
// real add. Captchas, unavailable products and failed checks end that case.
const { _electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { terminalPage, prepareStoreButton } = require('../store-interaction');
const { dismissProductDialog } = require('../pocket-cart');
const root = path.resolve(__dirname, '..');
const stores = [
  ['market', 'https://chiikawamarket.jp/products/4550432130357', 1, 1.1],
  ['pocket', 'https://chiikawa-pocket-goods-store.com/products/bbe1b29ce24c3f99510b4ba3bfb91f89/', 1, 1.25],
  ['mogumogu', 'https://chiikawamogumogu.shop/products/chgs-0318', 2, 1],
  ['nagano', 'https://nagano-market.jp/products/4571609420118?variant=50783164006592', 1, 1.5]
];

async function verify([name, url, quantity, zoom]) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'chiikawa-live-cart-'));
  let app;
  let navigationTimer;
  try {
    app = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root,
      env: { ...process.env, HARRISON_TEST_USER_DATA: profile } });
    const page = await app.firstWindow();
    const navigation = page.evaluate(async ({ url, zoom }) => {
      await window.sniperAPI.browserGo(url);
      await window.sniperAPI.browserZoom(zoom);
    }, { url, zoom });
    await Promise.race([navigation, new Promise((_, reject) => {
      navigationTimer = setTimeout(() => reject(new Error('Product navigation did not finish within 30 seconds; no add submitted')), 30000);
    })]);
    clearTimeout(navigationTimer);
    const host = new URL(url).host;
    const shop = (fn, arg) => app.evaluate(async ({ webContents }, { host, source, arg }) => {
      const contents = webContents.getAllWebContents().find(w => new URL(w.getURL() || 'about:blank').host === host);
      if (!contents) throw new Error('Expected storefront is not open');
      return contents.executeJavaScript('(' + source + ')(' + JSON.stringify(arg) + ')');
    }, { host, source: fn.toString(), arg });
    const product = await shop(async () => {
      for (let i = 0; i < 30; i++) {
        if (/checkpoint|captcha|challenge/i.test(location.pathname) || document.querySelector('iframe[src*="hcaptcha"],.g-recaptcha'))
          throw new Error('Store requests manual verification');
        const title = document.querySelector('h1')?.innerText.trim();
        const controls = [...document.querySelectorAll('button,input[type=submit]')];
        const available = controls.some(el => el.checkVisibility() && !el.matches(':disabled,[aria-disabled=true]') &&
          /カート[にへ]入れる|加入購物車|add to cart/i.test(el.innerText || el.value));
        if (available && title) return { title, path: location.pathname };
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      throw new Error('No enabled add control on the specified product');
    });
    assert.equal(product.path.split('/').filter(Boolean).pop(), new URL(url).pathname.split('/').filter(Boolean).pop());
    const hitTestZooms = process.argv.includes('--geometry-only') ? [0.8, 1, 1.1, 1.25, 1.5] : [];
    for (const factor of hitTestZooms) {
      await page.evaluate(z => window.sniperAPI.browserZoom(z), factor);
      const hit = await app.evaluate(async ({ webContents }, {host, factor, prepare, dismiss}) => {
        const wc = webContents.getAllWebContents().find(w => new URL(w.getURL() || 'about:blank').host === host);
        if (!wc || Math.abs(wc.getZoomFactor() - factor) > 0.00001) return {ok:false, reason:'requested zoom not applied'};
        if (dismiss) await wc.executeJavaScript('(' + dismiss + ')(' + factor + ',' + prepare + ')');
        const button = "[...document.querySelectorAll('button,input[type=submit]')].find(el => el.checkVisibility() && !el.matches(':disabled,[aria-disabled=true]') && /カート[にへ]入れる|加入購物車|add to cart/i.test(el.innerText || el.value))";
        for (let attempt = 0; attempt < 3; attempt++) {
          const result = await wc.executeJavaScript('(' + prepare + ')(' + button + ',' + wc.getZoomFactor() + ')');
          if (result.ok && await wc.executeJavaScript('window.__sniperCheckAddPoint?.()')) return {ok:true};
          await new Promise(resolve => setTimeout(resolve, 200));
        }
        return wc.executeJavaScript('((b) => { if(!b) return {ok:false,reason:"button missing"}; const r=b.getBoundingClientRect(), h=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {ok:false, button:b.tagName, label:b.innerText.slice(0,60),width:r.width,height:r.height,hit:h?.tagName,hitClass:h?.className?.toString().slice(0,100),visibility:document.visibilityState}; })(' + button + ')');
      }, {host, factor, prepare: prepareStoreButton.toString(), dismiss: name === 'pocket' ? dismissProductDialog.toString() : null});
      assert.ok(hit.ok, name + ': visible add control not hit at ' + factor + ' ' + JSON.stringify(hit));
    }
    if (process.argv.includes('--geometry-only')) return {name, hitTestZooms, writes: []};
    await page.evaluate(z => window.sniperAPI.browserZoom(z), zoom);
    await app.evaluate(({ webContents }, host) => {
      const wc = webContents.getAllWebContents().find(w => new URL(w.getURL() || 'about:blank').host === host);
      const audit = { adds: [], checkouts: 0 };
      global.liveCartAudit = audit;
      wc.on('did-start-navigation', (_e,url,_inPlace,main) => {
        if (main && /\/checkouts?(\/|$)/i.test(new URL(url).pathname)) audit.checkouts++;
      });
      const web = wc.session.webRequest;
      web.onBeforeRequest({ urls: ['https://' + host + '/*','https://chiikawa-pocket-goods-store.myshopify.com/api/*/graphql.json'] }, (d, next) => {
        try {
          if (d.method === 'POST') {
            const pathname = new URL(d.url).pathname;
            if (/\/cart\/add(?:\.js)?\/?$/.test(pathname)) audit.adds.push('cart/add');
            if (pathname.endsWith('/graphql.json')) {
              const data = JSON.parse(d.uploadData?.[0]?.bytes?.toString() || '{}');
              const operation = /\bmutation\s+(cartCreate|cartLinesAdd)\b/.exec(data.query)?.[1];
              if (operation && (data.variables?.input?.lines ?? data.variables?.lines)?.length) audit.adds.push(operation);
            }
          }
        } catch { audit.unreadablePost = true; } finally { next({}); }
      });
    }, host);
    await page.fill('#items', product.title);
    await page.fill('#siteUrl', name === 'pocket' ? 'https://chiikawa-pocket-goods-store.com/pre-registration/' : url);
    if (name === 'pocket') await page.evaluate(() => window.sniperAPI.browserGo('https://chiikawa-pocket-goods-store.com/pre-registration/'));
    await page.fill('#targetQty', String(quantity));
    const verifySound = process.argv.includes('--sound');
    if (verifySound) {
      await page.evaluate(() => {
        window.soundEvidence = [];
        const play = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = function (...args) {
          const file = new URL(this.src).pathname.split('/').pop();
          for (const event of ['playing', 'ended']) this.addEventListener(event, () => {
            window.soundEvidence.push({file, event, at:new Date().toISOString(), seconds:this.currentTime, volume:this.volume, muted:this.muted});
          }, {once:true});
          return play.apply(this, args);
        };
      });
      await page.click('#soundToggleBtn');
      await page.click('#soundEnabledToggle');
      await page.click('#soundToggleBtn');
    }
    await page.click('#startBtn');
    await page.waitForFunction(() => /已停在.*購物車|加購停止|限流停止|偵測到驗證碼|已抵達結帳頁|已手動停止|流程已停止在登入頁/.test(document.querySelector('#logs').innerText), null, {timeout: 35000}).catch(() => {});
    const logs = await page.locator('#logs').innerText();
    const audit = await app.evaluate(() => global.liveCartAudit);
    const steps = logs.split('\n').filter(line => /購物車已核對|已送出|加購 API 回應|已點選|已抵達|加購停止|限流停止|驗證碼|購物車核對未通過|流程已停止在登入頁/.test(line))
      .map(line => line.replace(/https?:\/\/[^\s；]+/g, '[URL]'));
    const destination = await app.evaluate(async ({webContents}) => {
      const pages = webContents.getAllWebContents().filter(w => /^https?:/.test(w.getURL()) && !w.isDestroyed());
      return Promise.all(pages.map(async w => {
        const u = new URL(w.getURL());
        const kind = await w.executeJavaScript(`(() => {
          const text = document.body?.innerText || '';
          if (/Captchaを解決|verify you are human/i.test(text)) return 'challenge';
          if (document.querySelector('input[type=password]') && !document.querySelector('[autocomplete=shipping]')) return 'login';
          return text.trim() ? 'rendered' : 'empty';
        })()`).catch(() => 'unreadable');
        return {origin:u.origin, path:u.pathname.replace(/(\/checkouts?)(\/.*)?$/i,'$1'), kind};
      }));
    });
    const proof = {name, title:product.title, quantity, writes:audit.adds, destination, steps};
    if (verifySound) {
      const cue = logs.includes('已抵達結帳頁') ? 'checkout_' : 'error_';
      await page.waitForFunction(cue => window.soundEvidence.some(e => e.file.startsWith(cue) && e.event === 'ended'), cue, {timeout:20000}).catch(() => {});
      proof.audio = await page.evaluate(() => window.soundEvidence);
      console.log(JSON.stringify(proof));
      const events = proof.audio.filter(e => e.file.startsWith(cue));
      assert.deepEqual(events.map(e => e.event), ['playing','ended']);
      assert.ok(events.every(e => !e.muted && e.volume > 0) && events[1].seconds > 0);
    } else console.log(JSON.stringify(proof));
    assert.match(logs, /購物車已核對/);
    if (verifySound && process.argv.includes('--expect-login')) {
      assert.match(logs, /流程已停止在登入頁/);
      assert.equal(audit.adds.length, 1);
      assert.ok(destination.some(p => p.kind === 'login'));
      return {name, result:'verified login stop and audio'};
    }
    assert.ok(logs.includes('已抵達結帳頁') && !/加購停止|限流停止/.test(logs), 'Flow did not confirm checkout');
    assert.equal(audit.adds.length, 1);
    assert.ok(destination.some(p => terminalPage(p.origin + p.path) === 'checkout' && p.kind === 'rendered'), 'No rendered checkout document');
    return {name, result:'verified checkout'};
  } finally {
    clearTimeout(navigationTimer);
    await app?.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
  }
}
(async () => {
  const selected = process.argv[2];
  const cases = stores.filter(([name]) => selected === '--all' || selected === name);
  if (!cases.length) throw new Error('Select --all, market, pocket, mogumogu or nagano to run real cart additions.');
  for (const one of cases) {
    try { console.log(JSON.stringify(await verify(one))); }
    catch (error) { console.error(one[0], error.message); process.exitCode = 1; }
  }
})().catch(e=>{ console.error(e.message); process.exitCode = 1; });
