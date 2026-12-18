'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { advanceCartToCheckout, confirmStoreConsents, inspectStoreVerification, prepareRecoveredAddPoint, readConsentFields, loadStoreDocument, terminalPage, prepareStoreButton, dispatchStoreClick, requiredCartQuantity, cartItemMatchesExpected, newCartSignal } = require('./store-interaction');
const { sameProductTitle } = require('./product-match');

// Render cart controls in Chromium and drive the production checkout entry point.
async function exerciseCartTerms(contents) {
  const protocol = contents.session.protocol;
  let html;
  protocol.handle('http', () => new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
  const js = source => contents.executeJavaScript(source);
  const go = (active = () => true) => advanceCartToCheckout(contents, active);
  async function open(markup, script = '', route = '/cart') {
    html = '<main>' + markup + '<button type="button" name="checkout" onclick="window.entries++">レジに進む</button>' +
      '<button type="button" onclick="window.orders++">注文を確定する</button></main><script>window.entries=window.orders=window.changes=0;' + script + '</script>';
    await contents.loadURL('http://cart-controls.invalid' + route);
  }
  const styled = '<p>利用規約・プライバシーポリシーへの同意</p><input type="checkbox" id="terms" hidden><label for="terms">□ 同意しました</label>';
  try {
    await open('<h1>Test item</h1><form action="/cart/add"><input name="id" value="7"><input name="quantity" value="1"><button>カートに入れる</button></form>', '', '/products/fixture');
    const verification = () => js('(' + inspectStoreVerification + ')(()=>false)');
    await js('document.title="Verify your browser"');
    assert.equal((await verification()).isCaptcha,true);
    await js('document.title="Test item"');
    assert.equal((await verification()).isCaptcha,false);
    // A sticky banner covers the centered button. Changing the alignment
    // exposes the very same button without dismissing or clicking the banner.
    await js(`(() => {
      document.body.style.paddingBlock='150vh';
      const banner=document.createElement('div');
      banner.style.cssText='position:fixed;inset:40% 0;z-index:99';
      document.body.append(banner);
    })()`);
    const blocked = await js('(' + prepareStoreButton + ')(document.querySelector("form button"),1,false,true)');
    assert.equal(blocked.issue,'not-reachable');
    assert.equal(blocked.ok,false);
    const plan = {url:contents.getURL(), title:'Test item', variant:'7', quantity:1, pointAttempt:'fixture', consentKeys:[]};
    await js('document.querySelector("form button").__sniperAddAttempt="fixture"');
    const recover = () => js('(' + prepareRecoveredAddPoint + ')(' + JSON.stringify(plan) +
      ',"end",1,true,' + prepareStoreButton + ',' + readConsentFields + ',()=>({isCaptcha:window.challenge}))');
    const recovered = await recover();
    assert.ok(recovered.ok, recovered.reason);
    await js('document.querySelector("[name=quantity]").value="2"');
    assert.equal(await js('window.__sniperCheckAddPoint()'),false);
    assert.equal((await recover()).ok,false);
    await js('document.querySelector("[name=quantity]").value="1"; window.challenge=true');
    assert.equal((await recover()).ok,false);
    await js('window.challenge=false;const btn=document.querySelector("form button");btn.before(btn.cloneNode(true));void 0');
    assert.equal((await recover()).ok,false);
    await open(styled + '<label><input id="news" type="checkbox">メールマガジンの利用規約に同意します</label>' +
      '<label><input id="decline" type="checkbox">利用規約に同意しません</label>',
      `const checkout=document.querySelector('[name=checkout]');checkout.disabled=true;
      document.querySelector('#terms').onchange=e=>{
        changes++;
        const replacement=e.target.cloneNode();replacement.checked=false;e.target.replaceWith(replacement);
        setTimeout(()=>replacement.checked=true,160);setTimeout(()=>checkout.disabled=false,340);
      };`);
    assert.equal((await go()).ok, true);
    assert.deepEqual(await js('[terms.checked,news.checked,decline.checked,changes,entries,orders]'), [true,false,false,1,1,0]);
    await open(styled.replace('id="terms" hidden', 'id="terms" checked hidden'), 'terms.onchange=()=>changes++');
    assert.equal((await go()).ok, true);
    assert.deepEqual(await js('[terms.checked,changes,entries,orders]'), [true,0,1,0]);

    // The theme mounts its real consent field after the first successful read.
    // Exercise both a newly introduced field and replacement of a checked one.
    contents.setZoomFactor(0.7);
    for (const initial of ['', styled.replace('id="terms" hidden', 'id="terms" checked hidden')]) {
      await open(initial, `
        const entry = document.querySelector('[name=checkout]');
        entry.scrollIntoView = function(options) {
          delete this.scrollIntoView;
          this.scrollIntoView(options);
          document.querySelector('#terms')?.remove();
          document.querySelector('label[for=terms]')?.remove();
          entry.insertAdjacentHTML('beforebegin', ${JSON.stringify(styled)});
          entry.disabled = true;
          terms.onchange = () => { changes++; setTimeout(() => {entry.disabled=false}, 450); };
        };`);
      assert.equal((await go()).ok, true);
      assert.deepEqual(await js('[terms.checked,changes,entries,orders]'), [true,1,1,0]);
    }

    await open('<button type="button" id="custom" role="checkbox" aria-checked="false" aria-label="同意しました" ' +
      `onclick="changes++;setTimeout(()=>this.setAttribute('aria-checked','true'),90)"></button>`);
    assert.equal((await go()).ok, true);
    assert.deepEqual(await js('[custom.getAttribute("aria-checked"),changes,entries,orders]'), ['true',1,1,0]);

    for (const failure of ['disabled', 'covered', 'removed']) {
      await open(styled, failure === 'disabled' ? 'terms.disabled=true' : failure === 'removed' ?
        'terms.onchange=()=>{changes++;terms.remove()}' :
        'let cover=document.createElement("div");cover.style="position:fixed;inset:0;z-index:10";document.body.append(cover)');
      assert.equal((await go()).ok, false, failure);
      assert.deepEqual(await js('[entries,orders]'), [0,0], failure);
    }
    await open(styled, `const entry=document.querySelector('[name=checkout]');
      entry.scrollIntoView=function(options){Element.prototype.scrollIntoView.call(this,options);terms.checked=false};`);
    assert.equal((await go()).ok, false, 'recheck a changed checkbox immediately before dispatch');
    assert.deepEqual(await js('[entries,orders]'), [0,0]);
    await open(styled, 'terms.onchange=()=>changes++');
    await assert.rejects(advanceCartToCheckout(contents, () => false), /停止/);
    assert.deepEqual(await js('[changes,entries,orders]'), [0,0,0]);
    contents.setZoomFactor(0.8);
    await open(styled.replace('hidden','checked hidden'), `
      const old=document.querySelector('[name=checkout]');
      const cover=document.createElement('div');
      cover.style='position:fixed;inset:0;z-index:99';
      document.body.append(cover);
      const clone=old.cloneNode(true);
      old.scrollIntoView=()=>{old.replaceWith(clone); setTimeout(()=>cover.remove(),260)};
    `);
    assert.equal((await go()).ok, true, '80% zoom: re-find the replacement button after its temporary cover clears');
    assert.deepEqual(await js('[changes,entries,orders]'), [0,1,0]);
    await open(styled.replace('hidden','checked hidden'), `
      const real=document.querySelector('[name=checkout]');
      const decoy=real.cloneNode(true);decoy.style.pointerEvents='none';real.before(decoy);
    `);
    assert.equal((await go()).ok, true, 'covered duplicate entry does not hide an accessible one');
    assert.deepEqual(await js('[entries,orders]'), [1,0]);
    await open('');
    assert.equal((await go()).ok, true, 'cart without a consent field');
    await open(styled, '', '/checkout');
    await assert.rejects(go(), /停止/);
    assert.deepEqual(await js('[terms.checked,entries,orders]'), [false,0,0]);
  } finally {
    protocol.unhandle('http');
  }
}

// Exercise real Chromium layout, scrolling, native input and hover hit testing
// without clicking a merchant's add button once per test case.
async function exerciseNativeInput() {
  const { app, BrowserWindow, WebContentsView } = require('electron');
  app.commandLine.appendSwitch('force-device-scale-factor', process.env.CLICK_TEST_DPI);
  app.setPath('userData', process.env.CLICK_TEST_PROFILE);
  await app.whenReady();
  const win = new BrowserWindow({ width: 850, height: 640, show: true });
  const view = new WebContentsView({ webPreferences: { backgroundThrottling: false } });
  win.contentView.addChildView(view);
  view.setBounds({ x: 230, y: 64, width: 560, height: 470 });
  const contents = view.webContents;
  const html = '<style>body{height:2200px}button{position:absolute;top:1300.25px;left:85.75px;width:138px;height:30px}#cover{position:fixed;inset:0;z-index:2}</style><button><span>Target</span></button><div id="cover" hidden></div>';
  await contents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  const url = contents.getURL();
  const js = code => contents.executeJavaScript(code);
  await js("window.received=[];document.addEventListener('click',e=>received.push([e.target.closest('button')?.textContent,e.isTrusted]))");
  // sendInputEvent queues native input; executing JS may beat the click IPC.
  const receivedClick = () => js("received.length ? received : new Promise(resolve => { const timer=setTimeout(() => resolve(received),700); document.addEventListener('click', () => {clearTimeout(timer);resolve(received)}, {once:true}); })");
  const prepare = zoom => js('(' + prepareStoreButton.toString() + ')(document.querySelector("button"),' + zoom + ')');
  async function click(zoom) {
    const target = await prepare(zoom);
    assert.ok(target.ok);
    return dispatchStoreClick(contents, target, url, zoom, () => false);
  }
  for (const zoom of [0.8, 1, 1.1, 1.25, 1.5]) {
    contents.setZoomFactor(zoom);
    await js('window.scrollTo(0,0);received.length=0');
    assert.ok((await click(contents.getZoomFactor())).ok, 'dispatch at ' + zoom);
    assert.deepEqual(await receivedClick(), [['Target', true]], 'trusted click at ' + zoom);
  }
  const zoom = contents.getZoomFactor();
  // The card is only partially covered; its exposed edge is still clickable.
  await js("const r=document.querySelector('button').getBoundingClientRect();cover.hidden=false;Object.assign(cover.style,{inset:'auto',left:r.left+r.width/3+'px',top:r.top+'px',width:r.width/3+'px',height:r.height+'px'});received.length=0");
  assert.ok((await click(zoom)).ok);
  assert.deepEqual(await receivedClick(), [['Target', true]]);
  await js("cover.hidden=true;cover.removeAttribute('style');received.length=0");
  const pending = await prepare(zoom);
  assert.equal((await dispatchStoreClick(contents, pending, url, zoom, () => true)).ok, false, 'F9 cancels pending click');
  await js('received.length=0;cover.hidden=false');
  assert.equal((await prepare(zoom)).ok, false, 'fully covered');
  await js('cover.hidden=true;document.querySelector("button").disabled=true');
  assert.equal((await prepare(zoom)).ok, false, 'disabled');
  await js('document.querySelector("button").disabled=false');
  const stale = await prepare(zoom);
  contents.setZoomFactor(1.1);
  assert.equal((await dispatchStoreClick(contents, stale, url, zoom, () => false)).ok, false);
  const guarded = await prepare(contents.getZoomFactor());
  await js("document.addEventListener('mousemove',()=>cover.hidden=false,{once:true})");
  assert.equal((await dispatchStoreClick(contents, guarded, url, contents.getZoomFactor(), () => false)).ok, false, 'hover opened overlay');
  assert.deepEqual(await js('received'), []);
  const noticesHtml = `<main><h1>Test item</h1><form>
    <input id="notice" style="display:none" type="checkbox"><label for="notice">商品に関する注意事項に同意します</label>
    <fieldset><legend>購入時の注意事項</legend><button id="custom" type="button" role="checkbox" aria-checked="false"
      onclick="this.setAttribute('aria-checked','true')">確認しました</button></fieldset>
    <label><input type="checkbox" id="mail">メルマガの利用規約に同意する</label>
    <label><input type="checkbox" id="decline">注意事項に同意しない</label>
    <button id="add" type="submit">カートに入れる</button></form>
    <aside><label><input type="checkbox">別商品の注意事項に同意する</label></aside></main>`;
  await contents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(noticesHtml));
  await js("window.changes=0; notice.onchange=()=>changes++;document.forms[0].onsubmit=e=>{e.preventDefault();changes+=100}; void 0");
  const agree = title => confirmStoreConsents(contents, {title, url:contents.getURL(), expected:['notice','custom']}, () => true);
  assert.equal((await agree('Other item')).ok, false);
  assert.equal(await js('changes'),0);
  assert.equal((await agree('Test item')).ok, true);
  assert.equal((await agree('Test item')).ok, true);
  assert.deepEqual(await js("[notice.checked,custom.getAttribute('aria-checked'),mail.checked,decline.checked,changes]"), [true,'true',false,false,1]);
  // Some widgets reject script-origin clicks. Only the consent control may
  // receive the bounded native fallback; the adjacent form must never submit.
  await js(`notice.checked=false;window.trustedLabel=[];
    document.querySelector('label[for=notice]').onclick=e=>{trustedLabel.push(e.isTrusted);if(!e.isTrusted)e.preventDefault()};
    void 0`);
  assert.equal((await agree('Test item')).ok, true);
  assert.deepEqual(await js('[trustedLabel,notice.checked,changes]'), [[false,true],true,2]);
  for (const [width, height, factor] of [[350,230,0.8],[700,450,1],[480,260,1.25]]) {
    const markup = `<header><h1>Store</h1></header><main><h1>Test item</h1><div style="height:1400px"></div>
      <label style="display:inline-block;padding:12px"><input id="notice" type="checkbox">注意事項に同意します</label>
      <button id="add" disabled>カートに入れる</button></main>`;
    await contents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(markup));
    view.setBounds({x:-width-32, y:0, width,height});
    contents.setZoomFactor(factor);
    await js(`window.trusted=[];notice.disabled=true;setTimeout(()=>notice.disabled=false,180);
      notice.onchange=e=>{trusted.push(e.isTrusted);const clone=notice.cloneNode();clone.checked=false;notice.replaceWith(clone);
      setTimeout(()=>{clone.checked=true;add.disabled=false},700)}; void 0`);
    const result = await confirmStoreConsents(contents, {title:'Test item',url:contents.getURL(),expected:['notice']}, () => true);
    assert.ok(result.ok, JSON.stringify({width,height,factor,result,dom:await js('[trusted, notice.checked, innerWidth, innerHeight]')}));
    assert.deepEqual(await js('[trusted.length,notice.checked,add.disabled]'), [1,true,false]);
  }
  // Match the offscreen position used for a running storefront after switching slots.
  view.setBounds({ x:230, y:64, width:560, height:470 });
  if (process.env.CLICK_TEST_DPI === '1.5') view.setBounds({ x: -592, y: 0, width: 560, height: 470 });
  await exerciseCartTerms(contents);
  win.destroy();
}

if (process.versions.electron) {
  exerciseNativeInput().then(() => require('electron').app.exit(0)).catch(error => {
    console.error(error);
    require('electron').app.exit(1);
  });
} else {
  const test = require('node:test');
  test('post-consent reads tolerate late controls, but reject stale runs, changed variants and permanently disabled buttons', async t => {
    const {waitForConsentedProduct} = require('./store-interaction');
    t.mock.timers.enable({apis:['Date'], now:1000});
    const product = {url:'https://example.test/products/a', title:'A', variantId:'1'};
    const ready = {...product, notices:[{key:'notice',checked:true}], buttonText:'カートに入れる', buttonDisabled:false};
    const messages = [];
    const options = {product, expected:['notice'], active:()=>true, reconfirm:assert.fail,
      wait:async ms=>{t.mock.timers.tick(ms); return true;}, onDelay:message=>messages.push(message)};
    const start = Date.now();
    const inspect = async () => {
      const elapsed = Date.now() - start;
      if (elapsed < 500) throw Object.assign(new Error(), {code:'PAGE_NOT_READY'});
      return {...ready, buttonDisabled:elapsed < 4800};
    };
    assert.deepEqual(await waitForConsentedProduct({...options, inspect}), ready);
    assert.equal(messages.length, 1);
    await assert.rejects(waitForConsentedProduct({...options, inspect:async()=>({...ready, buttonDisabled:true})}), err => err.buttonOnly && err.expected.includes('notice') && /加購按鈕仍停用.*逾時/.test(err.message));
    await assert.rejects(waitForConsentedProduct({...options, inspect:async()=>({...ready, variantId:'2'})}), /款式已變更/);
    let active = true;
    await assert.rejects(waitForConsentedProduct({...options, active:()=>active, inspect:async()=>{active=false; return ready;}}), /流程已切換/);
  });
  test('navigation waits for the new document, releases on DOM readiness and cleans listeners on stop and failure', async () => {
    const { EventEmitter } = require('node:events');
    const contents = new EventEmitter();
    contents.isDestroyed = () => false;
    contents.loadURL = () => new Promise(() => {});
    let ready = false;
    const loading = loadStoreDocument(contents, 'https://example.test/cart', () => false).then(() => { ready = true; });
    contents.emit('dom-ready');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ready, false);
    contents.emit('did-navigate');
    contents.emit('dom-ready');
    await loading;
    await assert.rejects(loadStoreDocument(contents, 'https://example.test/cart', () => true), /停止/);
    contents.loadURL = async () => { throw new Error('navigation failed'); };
    await assert.rejects(loadStoreDocument(contents, 'https://example.test/cart', () => false), /navigation failed/);
    assert.equal(contents.listenerCount('dom-ready'), 0);
    assert.equal(contents.listenerCount('did-navigate'), 0);
  });
  for (const dpi of ['1', '1.5']) test('Native clicks at 80/100/110/125/150% and verified cart consent before checkout, display scale ' + dpi, () => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'chiikawa-native-input-'));
    try {
      const result = require('node:child_process').spawnSync(require('electron'), [__filename], {
        encoding: 'utf8', timeout: 65000, env: { ...process.env, CLICK_TEST_PROFILE: profile, CLICK_TEST_DPI: dpi }
      });
      assert.equal(result.status, 0, [result.error, result.stdout, result.stderr].filter(Boolean).join('\n'));
    } finally {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
    }
  });
  test('terminal routes include localized carts and checkout redirects, but not product titles or query strings', () => {
    for (const host of ['chiikawamarket.jp','chiikawa-pocket-goods-store.com','chiikawamogumogu.shop','nagano-market.jp','example.org']) {
      const base = 'https://' + host;
      for (const route of ['/cart', '/cart/', '/zh-hant/cart?x=1']) assert.equal(terminalPage(base + route), 'cart');
      for (const route of ['/checkout', '/ja/checkouts/cn/xyz', '/cart/c/xyz']) assert.equal(terminalPage(base + route), 'checkout');
      for (const route of ['/products/cart','/products/checkout','/search?q=/checkout','/cart.js']) assert.equal(terminalPage(base + route), '');
    }
    assert.equal(terminalPage('https://shop.app/checkout/123'), 'checkout');
  });
  test('exact title, selected variant and new versus existing quantities', () => {
    assert.equal(sameProductTitle('シャツ', 'シャツ（M）'), false);
    const plan = { title: 'シャツ', quantity: 2, variantId: '12' };
    assert.equal(cartItemMatchesExpected({ productTitle: 'シャツ', variantId: '13' },plan), false);
    assert.ok(cartItemMatchesExpected({ variantId: 12, productTitle: 'シャツ' },plan));
    assert.equal(cartItemMatchesExpected({ variantId: 12, productTitle: 'シャ ツ' },plan), false);
    assert.equal(cartItemMatchesExpected({ variantId: 12 },plan), false);
    assert.equal(cartItemMatchesExpected({ title: 'シャツ(M)' }, { title: 'シャツ（M）' }), false);
    assert.equal(requiredCartQuantity(plan), 2);
    assert.equal(requiredCartQuantity({ ...plan, baselineQuantity: 1 }), 1);
  });
  test('generic add feedback needs a changed notice for the target or an increased quantity', () => {
    const notice = (text, titles = []) => ({count: 1, notices: [{text, titles}]});
    const before = notice('ステッカーを追加しました');
    assert.equal(newCartSignal(before, before,'ステッカー'), false);
    assert.equal(newCartSignal(before, notice('シャツを追加しました'),'ステッカー'), false);
    assert.ok(newCartSignal({ count: 1 },before,'ステッカー'));
    assert.equal(newCartSignal({ count: 1 },before,'カー'), false);
    assert.equal(newCartSignal({ count: 1 },notice('シャツ(M)を追加しました'),'シャツ（M）'), false);
    assert.ok(newCartSignal({}, notice('カートに追加しました', ['シャツ（M）']), 'シャツ（M）'));
    const other = notice('シャツ(M)を追加しました');
    assert.equal(newCartSignal(before, {notices: [...before.notices, ...other.notices]}, 'ステッカー'), false);
    assert.ok(newCartSignal(before,{ count: 2 },'ステッカー'));
  });
}

require('node:test')('card filling recognizes exact Shop Pay and the four native merchant checkout routes', () => {
  const { checkoutCardRoute, nativeCheckoutIdentity, pciCardField } = require('./store-interaction');
  assert.equal(checkoutCardRoute('https://shop.app/checkout/fixture'),'shop-pay');
  for (const host of ['chiikawamarket.jp','chiikawa-pocket-goods-store.com','chiikawamogumogu.shop','nagano-market.jp']) {
    assert.equal(checkoutCardRoute('https://' + host + '/checkouts/cn/fixture'),'native');
  }
  for (const url of ['https://shop.app.example/checkout/fixture', 'https://chiikawamarket.jp.evil.test/checkouts/cn/fixture',
    'http://chiikawamarket.jp/checkouts/cn/fixture','https://chiikawamarket.jp/products/item?next=/checkout/']) {
    assert.equal(checkoutCardRoute(url),'');
  }
  const checkout = 'https://chiikawamarket.jp/checkouts/cn/fixture';
  assert.equal(nativeCheckoutIdentity(checkout), nativeCheckoutIdentity(checkout + '/payment?a=1#card'));
  assert.notEqual(nativeCheckoutIdentity(checkout), nativeCheckoutIdentity(checkout.replace('fixture','another')));
  assert.equal(nativeCheckoutIdentity('https://shop.app/checkout/fixture'),'');
  assert.equal(nativeCheckoutIdentity('https://shop.chiikawa-pocket-goods-store.com/cart/c/fixture'),
    nativeCheckoutIdentity('https://shop.chiikawa-pocket-goods-store.com/checkouts/cn/fixture'));
  const pci = 'https://checkout.pci.shopifyinc.com/hosted/';
  assert.equal(pciCardField(pci + 'number-ltr.html'),'number');
  assert.equal(pciCardField(pci + 'expiry-rtl.html'),'expiry');
  assert.equal(pciCardField(pci + 'name.html'),'cardholder');
  assert.equal(pciCardField(pci + 'verification_value-ltr.html'),'');
  assert.equal(pciCardField('https://checkout.pci.shopifyinc.com.example/name.html'),'');
});

require('node:test')('payment writes count only when matching values survive a later read', () => {
  const { confirmedCheckoutCardFields } = require('./store-interaction');
  const before = new Map([['number','matching'],['expiry','matching'],['cardholder','preserved']]);
  const after = new Map([['number','matching'],['expiry','empty'],['cardholder','preserved']]);
  const writes = new Map([['number',2],['expiry',3]]);
  assert.deepEqual(confirmedCheckoutCardFields(before,after,writes),{filled:1,preserved:1});
  assert.deepEqual(confirmedCheckoutCardFields(after,before,writes),{filled:1,preserved:1});
  assert.deepEqual(confirmedCheckoutCardFields(before,before,writes),{filled:2,preserved:1});
});

require('node:test')('Pocket dispatch uses only the validated button in its bound product renderer', async () => {
  const url = 'https://chiikawa-pocket-goods-store.com/products/test/';
  let marks = 0, calls = 0;
  const contents = {getURL:()=>url, getZoomFactor:()=>1, isDestroyed:()=>false, isLoadingMainFrame:()=>false,
    sendInputEvent(){assert.fail('must not send a second or focus-dependent native click');},
    mainFrame:{async executeJavaScript(code){calls++;assert.match(code,/__sniperActivatePocketAdd/);return true;}}
  };
  const target = {ok:true,point:{x:100,y:80}};
  assert.equal((await dispatchStoreClick(contents,target,url,1,()=>false,()=>marks++,false,true)).submitMode,'scoped-button');
  assert.equal((await dispatchStoreClick(contents,target,url,1,()=>true,()=>marks++,false,true)).ok,false);
  assert.equal(marks,1);
  assert.equal(calls,1);
});
