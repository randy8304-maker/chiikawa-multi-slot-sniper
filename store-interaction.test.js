'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { terminalPage, prepareStoreButton, dispatchStoreClick, requiredCartQuantity, cartItemMatchesExpected, newCartSignal } = require('./store-interaction');
const { sameProductTitle, matchesSelectedVariant } = require('./product-match');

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
  win.destroy();
}

if (process.versions.electron) {
  exerciseNativeInput().then(() => require('electron').app.exit(0)).catch(error => {
    console.error(error);
    require('electron').app.exit(1);
  });
} else {
  const test = require('node:test');
  for (const dpi of ['1', '1.5']) test('Native click and overlay guard at 80/100/110/125/150% with display scale ' + dpi, () => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'chiikawa-native-input-'));
    try {
      const result = require('node:child_process').spawnSync(require('electron'), [__filename], {
        encoding: 'utf8', timeout: 25000, env: { ...process.env, CLICK_TEST_PROFILE: profile, CLICK_TEST_DPI: dpi }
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
    assert.ok(sameProductTitle('ぬいぐるみ（ちいかわ）','ぬいぐるみ (ちいかわ)'));
    assert.equal(sameProductTitle('ぬいぐるみ（ちいかわ）限定セット','ぬいぐるみ（ちいかわ）'), false);
    const hint = { id: '12', title: 'M' };
    assert.ok(matchesSelectedVariant('シャツ','シャツ（M）',hint,'https://nagano-market.jp/products/x?variant=12',12));
    assert.equal(matchesSelectedVariant('シャツ','シャツ（L）',hint,'https://nagano-market.jp/products/x?variant=12',12), false);
    assert.equal(matchesSelectedVariant('シャツ','シャツ（M）',hint,'https://nagano-market.jp/products/x?variant=12',13), false);
    const plan = { title: 'シャツ', quantity: 2, variantId: '12' };
    assert.equal(cartItemMatchesExpected({ productTitle: 'シャツ', variantId: '13' },plan), false);
    assert.ok(cartItemMatchesExpected({ variantId: 12 },plan));
    assert.equal(requiredCartQuantity(plan), 2);
    assert.equal(requiredCartQuantity({ ...plan, baselineQuantity: 1 }), 1);
  });
  test('generic add feedback needs a changed notice for the target or an increased quantity', () => {
    const before = { count: 1, noticeText: 'ステッカーを追加しました' };
    assert.equal(newCartSignal(before, before,'ステッカー'), false);
    assert.equal(newCartSignal(before, { count: 1, noticeText: 'シャツを追加しました' },'ステッカー'), false);
    assert.ok(newCartSignal({ count: 1 },before,'ステッカー'));
    assert.ok(newCartSignal(before,{ count: 2 },'ステッカー'));
  });
}
