'use strict';

// Local-only Electron integration test. All shop endpoints are served by this
// process; no request is made to a real store and checkout is a dummy page.
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const products = [
  { id: '501001', slug: 'demo-bento-mascot', title: 'Demo Bento Mascot' },
  { id: '501002', slug: 'demo-pocket-mascot', title: 'Demo Pocket Mascot' },
  { id: '501003', slug: 'legacy-soldout-mascot', title: 'Legacy Sold Out Mascot' },
  { id: '501004', slug: 'clinic-nurse-chii', title: 'ちいかわ ちいかわクリニック おだいじにね・マスコット（ナースなちいかわ）' }
];
const extendedNurseTitle = '【予約・数量限定】ちいかわ ちいかわクリニック おだいじにね・マスコット（ナースなちいかわ）【2026年12月中旬以降、入荷次第の順次発送（発送延期の場合もキャンセル不可）】【通常商品と同時購入・配送希望日指定不可】【キャンペーン対象】';
const cart = new Map();
const events = [];
const nativeFormFieldSets = [];
const productLoads = new Map();
let server;
let electron;
let browser;
let tempProfile;
let baseUrl;
let electronOutput = '';
let activeScenario = '';
let checkoutDirectBlocked = false;
let collectionLoads = 0;
let devtoolsPort;

function send(res, status, body, type = 'text/html; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

function cartJson() {
  const items = [...cart.entries()].map(([id, quantity]) => {
    const product = products.find((item) => item.id === id);
    return { id: Number(id), key: `${id}:default`, variant_id: Number(id), product_title: product.title, title: product.title, quantity };
  });
  return JSON.stringify({ item_count: items.reduce((sum, item) => sum + item.quantity, 0), items });
}

function shopPage(pathname, mode, scenario, productLoadCount = 0) {
  const shopifyScript = mode === 'single' ? 'window.Shopify={}' : "window.Shopify={routes:{root:'/'}}";
  if (pathname === '/toolbar-test') return '<!doctype html><html><head><title>Toolbar Navigation Test</title><style>html,body{margin:0}#mock-top-banner{height:54px;box-sizing:border-box;background:#ffe67a;padding:16px;font-weight:bold}</style></head><body><div id="mock-top-banner">MOCK TOP BANNER</div><a id="toolbar-next" href="/toolbar-destination">NEXT_PAGE</a></body></html>';
  if (pathname === '/toolbar-destination') return '<!doctype html><html><head><title>Toolbar Destination</title><style>html,body{margin:0}#mock-top-banner{height:54px;box-sizing:border-box;background:#ffe67a;padding:16px;font-weight:bold}</style></head><body><div id="mock-top-banner">DESTINATION TOP BANNER</div><p id="destination-content">DESTINATION_LOADED</p></body></html>';
  if (pathname === '/collections/all') {
    const query = new URLSearchParams();
    if (mode === 'single') query.set('mode', 'single');
    if (scenario) query.set('scenario', scenario);
    const suffix = query.size ? `?${query}` : '';
    const cards = products.filter((product) => !(scenario === 'incremental-card' || scenario === 'incremental-never') || product.id !== '501004').map((product) => {
      const prelaunchBadge = (scenario === 'card-prelaunch-stuck' || (scenario === 'card-prelaunch' && collectionLoads < 3)) && product.id === '501004' ? '<span>販売開始前</span>' : '';
      const title = scenario === 'long-collection-title' && product.id === '501004' ? extendedNurseTitle : product.title;
      return `<article><a href="/products/${product.slug}${suffix}" title="${title}"><img src="/pixel.png" alt="${title}"></a><div class="product-copy"><h2>${title}</h2>${prelaunchBadge}</div></article>`;
    }).join('');
    const delayedCard = scenario === 'incremental-card'
      ? `<script>setTimeout(()=>{const card=document.createElement('article');card.innerHTML=${JSON.stringify(`<a href="/products/${products[3].slug}${suffix}" title="${products[3].title}"><img src="/pixel.png" alt="${products[3].title}"></a><div class="product-copy"><h2>${products[3].title}</h2></div>`)};document.querySelector('main').append(card)},450)</script>`
      : '';
    if (scenario === 'queue') {
      return `<!doctype html><html><head><title>Queue Waiting Room</title><script>${shopifyScript}</script></head><body><main><section id="queue"><h1>順番待ち</h1><p>現在アクセスが集中しています。順番にご案内します。ページを閉じずにお待ちください。</p></section><section id="catalog" hidden><h1>Products</h1>${cards}</section></main><script>setTimeout(()=>{document.querySelector('#queue').remove();document.querySelector('#catalog').hidden=false;document.title='Local Mock Store'},1800)</script></body></html>`;
    }
    return `<!doctype html><html><head><title>Local Mock Store</title><script>${shopifyScript}</script></head><body><main><h1>Products</h1>${cards}</main>${delayedCard}</body></html>`;
  }
  const product = products.find((item) => pathname === `/products/${item.slug}`);
  if (product) {
    const isPrelaunch = scenario === 'prelaunch' && product.id === products[0].id && productLoadCount < 3;
    const isSoldOut = scenario === 'soldout' && product.id === products[0].id;
    const statusNotice = isPrelaunch ? '<p>販売開始前です。販売開始までお待ちください。</p>' : isSoldOut ? '<p>売り切れ</p>' : '';
    const shouldShowButton = !isPrelaunch && !isSoldOut;
    const successModalMarkup = "const modal=document.createElement('div');modal.setAttribute('role','dialog');modal.textContent='カートに追加しました';document.body.append(modal);";
    const reloadedSuccessScript = scenario === 'observer-reject' && productLoadCount > 1 ? `setTimeout(()=>{${successModalMarkup}},1800);` : '';
    const clickSuccessScript = scenario === 'late-success'
      ? `setTimeout(()=>{${successModalMarkup}},1800);`
      : 'location.reload();';
    const recommendationMarkup = scenario === 'recommendation-before-product'
      ? `<aside><h2>おすすめ商品</h2><form action="/cart/add.js"><input type="hidden" name="id" value="${products.find((item) => item.id !== product.id).id}"><button type="submit" name="add">カートに入れる</button></form></aside>`
      : '';
    const overlayMarkup = scenario === 'accepted-but-not-persisted-overlay'
      ? '<div id="mock-click-blocker" style="position:fixed;inset:0;z-index:99999;background:transparent;pointer-events:auto"></div>'
      : '';
    // The button is inserted after a deliberate delay and remains disabled
    // until the terms checkbox is checked. The merchant limit is two units.
    const directFallbackMarker = scenario === 'accepted-but-not-persisted-direct' ? 'data-sniper-direct-button-shop="chiikawamarket"' : '';
    return `<!doctype html><html ${directFallbackMarker}><head><title>${product.title}</title><script>${shopifyScript}</script></head><body>${recommendationMarkup}<main><h1>${product.title}</h1><section><p>1会計につき各2個まで</p>${statusNotice}<form action="/cart/add.js" method="post"><input type="hidden" name="form_type" value="product"><input type="hidden" name="id" value="${product.id}"><input type="hidden" name="properties[form-proof]" value="preserved"><label><input id="terms" type="checkbox">商品に関する注意事項に同意します</label><label>數量 <input name="quantity" type="number" value="1" min="1" max="2"></label><div id="delayed-button">${isSoldOut ? '<button type="button" disabled>売り切れ</button>' : ''}</div></form></section></main>${overlayMarkup}<script>${reloadedSuccessScript}window.mockButtonInserted=false;if(${shouldShowButton})setTimeout(()=>{const form=document.querySelector('main form');form.addEventListener('submit',e=>{e.preventDefault();const data=new FormData(form,e.submitter);const fields=[...data.keys()];fetch('/cart/add.js',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:data.get('id'),quantity:Number(data.get('quantity')),formFieldKeys:fields})}).then(r=>r.json()).then(()=>{${clickSuccessScript}})});const b=document.createElement('button');b.type='submit';b.name='add';b.textContent=${JSON.stringify(mode === 'single' ? '' : 'カートに入れる')};b.disabled=!document.querySelector('#terms').checked;b.addEventListener('click',e=>{e.preventDefault();if(${JSON.stringify(scenario)}==='accepted-but-not-persisted-dom-click'&&e.isTrusted)return;fetch('/cart/add.js',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:form.elements.id.value,quantity:Number(form.elements.quantity.value)})}).then(r=>r.json()).then(()=>{${clickSuccessScript}})});document.querySelector('#delayed-button').append(b);window.mockButtonInserted=true;document.querySelector('#terms').addEventListener('change',()=>b.disabled=!document.querySelector('#terms').checked)},650)</script></body></html>`;
  }
  if (pathname === '/cart') {
    const rows = [...cart.entries()].map(([id, quantity]) => {
      const item = products.find((product) => product.id === id);
      const soldOutNotice = id === '501003' && activeScenario === 'legacy-soldout' ? '<span>売り切れ</span>' : '';
      return `<div class="cart-item" data-variant-id="${id}"><a href="/products/${item.slug}">${item.title}</a>${soldOutNotice}<input aria-label="quantity" name="quantity" value="${quantity}"><button aria-label="remove">remove</button></div>`;
    }).join('');
    return `<!doctype html><html><head><title>Mock Cart</title><script>${shopifyScript}</script></head><body><main><h1>カート</h1>${rows || '<p>カートに何も入っていません</p>'}<label><input id="cart-terms" type="checkbox">利用規約に同意しました</label><form action="/checkout"><button name="checkout" type="submit">レジに進む</button></form></main></body></html>`;
  }
  return '<!doctype html><html><head><title>Not Found</title></head><body>404</body></html>';
}

async function startServer() {
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    events.push(`${req.method} ${url.pathname}`);
    if (req.method === 'GET' && pathname === '/collections/all') {
      activeScenario = url.searchParams.get('scenario') || '';
      checkoutDirectBlocked = false;
      collectionLoads += 1;
      if (activeScenario === 'legacy-soldout') cart.set('501003', 1);
      if (activeScenario === 'legacy-available') cart.set('501002', 1);
      if (activeScenario === 'existing-target-at-limit') cart.set('501001', 2);
    }
    if (req.method === 'GET' && pathname === '/cart.js') {
      if (activeScenario === 'late-success' || activeScenario === 'observer-reject') return send(res, 404, JSON.stringify({ error: 'mock cart API unavailable' }), 'application/json');
      return send(res, 200, cartJson(), 'application/json');
    }
    if (req.method === 'GET' && pathname === '/checkout') {
      if (['captcha-resume', 'captcha-stop'].includes(activeScenario) && url.searchParams.get('verified') !== '1') {
        return send(res, 200, '<!doctype html><html><head><title>Captcha checkpoint</title></head><body><main><h1>Captchaを解決して続行します</h1><div class="g-recaptcha"><input id="human-check" type="checkbox"><label for="human-check">私は人間です</label></div><button id="verify-human" type="button">送信</button></main><script>document.querySelector("#verify-human").addEventListener("click",()=>location.href="/checkout?verified=1")</script></body></html>');
      }
      return send(res, 200, '<!doctype html><html><head><title>Mock Checkout</title></head><body><h1>Mock Checkout</h1><p>到達結帳頁即停止；未送出訂單或付款。</p></body></html>');
    }
    if (req.method === 'GET' && pathname === '/search/suggest.json') {
      const query = String(url.searchParams.get('q') || '').toLocaleLowerCase();
      const availableProducts = activeScenario === 'unknown-skip' && query.includes('no such product') ? [] : products;
      const productsJson = availableProducts.map((item) => ({ id: Number(item.id), title: item.title, handle: item.slug, url: `/products/${item.slug}${activeScenario ? `?scenario=${encodeURIComponent(activeScenario)}` : ''}`, available: true }));
      return send(res, 200, JSON.stringify({ resources: { results: { products: productsJson } } }), 'application/json');
    }
    if (req.method === 'GET' && pathname.endsWith('.js') && pathname.startsWith('/products/')) {
      const slug = pathname.slice('/products/'.length, -'.js'.length);
      const product = products.find((item) => item.slug === slug);
      if (product) return send(res, 200, JSON.stringify({ title: product.title, variants: [{ id: Number(product.id), title: 'Default Title', options: ['Default Title'], available: true }] }), 'application/json');
    }
    if (req.method === 'POST' && pathname === '/cart/add.js') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      let payload = {};
      try { payload = JSON.parse(raw); } catch (_) {}
      if (activeScenario === 'add-rejected') return send(res, 422, JSON.stringify({ description: 'Synthetic mock add rejection' }), 'application/json');
      if (Array.isArray(payload.formFieldKeys)) nativeFormFieldSets.push(payload.formFieldKeys);
      const isBatchRequest = Array.isArray(payload.items);
      const requested = isBatchRequest ? payload.items : [payload];
      const added = [];
      for (const entry of requested) {
        const id = String(entry.id || '');
        const item = products.find((product) => product.id === id);
        if (!item) return send(res, 422, JSON.stringify({ description: 'Unknown variant' }), 'application/json');
        const quantity = Math.max(1, Math.min(2, Number(entry.quantity) || 1));
        const applyAddition = () => cart.set(id, (cart.get(id) || 0) + quantity);
        if (activeScenario === 'cart-write-delay') setTimeout(applyAddition, 1400);
        else if (!(activeScenario.startsWith('accepted-but-not-persisted') && isBatchRequest)) applyAddition();
        added.push({ id: Number(id), variant_id: Number(id), product_title: item.title, quantity });
      }
      return send(res, 200, JSON.stringify({ items: added }), 'application/json');
    }
    if (req.method === 'POST' && pathname === '/cart/change.js') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      let payload = {};
      try { payload = JSON.parse(raw); } catch (_) {}
      const id = String(payload.id || '').split(':')[0];
      if (Number(payload.quantity) === 0) cart.delete(id);
      return send(res, 200, cartJson(), 'application/json');
    }
    if (req.method === 'GET' && pathname === '/pixel.png') return send(res, 200, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/XioAAAAASUVORK5CYII=', 'base64'), 'image/png');
    const product = products.find((item) => pathname === `/products/${item.slug}`);
    const loadCount = product ? (productLoads.get(product.id) || 0) + 1 : 0;
    if (product) productLoads.set(product.id, loadCount);
    return send(res, 200, shopPage(pathname, url.searchParams.get('mode'), url.searchParams.get('scenario'), loadCount));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}`;
}

async function waitFor(predicate, description, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try { if (await predicate()) return; } catch (error) { lastError = error; }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for ${description}${lastError ? `: ${lastError.message}` : ''}`);
}

async function appPage() {
  let page;
  await waitFor(async () => {
    if (!browser) browser = await chromium.connectOverCDP(`http://127.0.0.1:${devtoolsPort}`).catch(() => null);
    if (!browser) return false;
    page = browser.contexts().flatMap((context) => context.pages()).find((candidate) => candidate.url().startsWith('file:') && candidate.url().includes('index.html'));
    return Boolean(page);
  }, 'Electron control window');
  return page;
}

async function storefrontPage() {
  let page;
  await waitFor(() => {
    page = browser?.contexts().flatMap((context) => context.pages()).find((candidate) => candidate.url().startsWith(baseUrl));
    return Boolean(page);
  }, 'embedded storefront page in Electron', 10000);
  return page;
}

async function runRejectedAddScenario(page) {
  await waitFor(() => page.locator('#startBtn').isEnabled(), 'app ready for rejected-add scenario', 15000);
  await page.locator('#clearLog').click();
  cart.clear(); events.length = 0; productLoads.clear(); collectionLoads = 0;
  await page.locator('#siteUrl').fill(`${baseUrl}/collections/all?scenario=add-rejected`);
  await page.locator('#targetQty').fill('1');
  await page.locator('#items').fill(products[0].title);
  await page.locator('#startBtn').click();
  await waitFor(async () => /加購停止/.test(await page.locator('#logs').innerText()), 'synthetic add rejection recorded as error', 45000);
  await waitFor(() => page.locator('#statusPill').innerText().then((text) => text === '待命中'), 'rejected-add flow finished', 15000);
  const logs = await page.locator('#logs').innerText();
  assert.match(logs, /Synthetic mock add rejection|HTTP 422|加購停止/, 'mock failure was not included in the diagnostic history');
  return { result: 'synthetic add rejection recorded', logs: logs.slice(-1200) };
}

async function dispatchShortcut(page, key) {
  await page.evaluate((value) => document.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true })), key);
}

async function runScenario(page, { keywords, targetQty, batch, expected, mode = 'batch', scenario, expectedProductLoads, shortcutStart = false, timerEnabled = false }) {
  await waitFor(() => page.locator('#startBtn').isEnabled(), 'app ready for next scenario', 15000);
  await page.locator('#clearLog').click();
  cart.clear();
  events.length = 0;
  nativeFormFieldSets.length = 0;
  productLoads.clear();
  collectionLoads = 0;
  const query = new URLSearchParams();
  if (mode === 'single') query.set('mode', 'single');
  if (scenario) query.set('scenario', scenario);
  const queryText = query.size ? `?${query}` : '';
  await page.locator('#siteUrl').fill(`${baseUrl}/collections/all${queryText}`);
  await page.locator('#targetQty').fill(String(targetQty));
  await page.locator('#items').fill(keywords.join('\n'));
  if (timerEnabled) {
    const enabled = await page.locator('#timerToggle').evaluate((button) => button.classList.contains('enabled'));
    await page.locator('#timerSettingsBtn').click();
    if (!enabled) await page.locator('#timerToggle').click();
    const past = await page.evaluate(() => {
      const date = new Date(Date.now() - 60000);
      const pad = (value) => String(value).padStart(2, '0');
      return { date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`, time: `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` };
    });
    await page.locator('#runDate').fill(past.date);
    await page.locator('#runTime').fill(past.time);
  }
  const triggeredAt = Date.now();
  if (shortcutStart) await dispatchShortcut(page, 'F8');
  else await page.locator('#startBtn').click();
  if (scenario === 'queue') {
    await waitFor(async () => (await page.locator('#logs').innerText()).includes('偵測到商店排隊等待畫面'), 'queue detection log', 10000);
    assert.equal(await page.locator('#statusPill').innerText(), '商店排隊等待中', 'queue status was not shown in the control panel');
  }
  await waitFor(async () => {
    const text = await page.locator('#logs').innerText();
    return /購物車已核對|購物車已確認|已核對 \d+ 個本次加購目標|沒有可結帳商品|購物車需手動處理|加購停止|流程停止/.test(text);
  }, `${batch ? 'batch' : 'single'} flow completion`, 45000);
  await waitFor(async () => /已開啟商店結帳頁/.test(await page.locator('#logs').innerText()), 'verified checkout navigation', 15000);
  const checkoutDurationMs = Date.now() - triggeredAt;
  const logs = await page.locator('#logs').innerText();
  assert.match(logs, /已自動勾選.*注意事項/, 'product terms checkbox was not automatically checked');
  assert.match(logs, /購物車已(?:核對(?:全部目標|本次目標)?商品與數量|確認本次目標款式均存在)|購物車已核對本次目標商品與數量|購物車已核對全部目標商品與數量/, 'cart verification did not pass');
  if (batch) {
    if (scenario === 'existing-target-at-limit') {
      assert.match(logs, /購物車原本已有目標款式.*×2/, 'existing target item was not recognized from the initial cart');
    } else {
      assert.match(logs, /Shopify 加購 API 回應：HTTP 200/, 'batch API response status was not logged');
      assert.match(logs, /款式ID 50100/, 'batch API response variant IDs were not logged');
    }
  }
  if (batch) {
    assert.match(logs, /已依你的設定勾選購物車中的使用條款同意框/, 'cart consent checkbox was not checked before checkout');
    assert.match(logs, /已按下「レジに進む」/, 'flow did not use the rendered cart checkout button');
    assert.ok(events.some((entry) => entry === 'GET /search/suggest.json') || /已由集合頁直接命中/.test(logs), 'neither collection matching nor Shopify JSON product discovery was used');
    assert.ok(events.some((entry) => entry === 'GET /cart' || entry === 'GET /cart/'), 'batch flow did not open the cart before checkout');
  } else {
    assert.match(logs, /已依你的設定勾選購物車中的使用條款同意框/, 'cart consent checkbox was not checked before checkout');
    assert.ok(events.some((entry) => entry === 'GET /cart' || entry === 'GET /cart/'), 'cart page was never opened');
  }
  assert.ok(events.some((entry) => entry === 'GET /checkout'), 'mock checkout was not opened after cart verification');
  assert.equal(events.some((entry) => /POST \/(?:orders?|payments?)(?:\/|$)/i.test(entry)), false, 'flow submitted an order or payment after reaching checkout');
  assert.deepEqual([...cart.entries()].sort(), expected.map(([id, qty]) => [id, qty]).sort());
  const addRequestCount = events.filter((entry) => entry === 'POST /cart/add.js').length;
  if (scenario === 'existing-target-at-limit') {
    assert.equal(addRequestCount, 0, 'existing target at the purchase limit was submitted again');
    assert.match(logs, /已確認本次目標款式均存在.*前往結帳頁/, 'existing target did not proceed through final cart verification');
  } else if (scenario?.startsWith('accepted-but-not-persisted')) {
    assert.equal(addRequestCount, 2, 'the accepted-but-not-persisted batch was not safely recovered with one native form request');
    if (scenario === 'accepted-but-not-persisted-direct') {
      assert.match(logs, /Chiikawa Market 尚未在購物車讀到目標；留在商品頁只補按一次/, 'Chiikawa Market direct button fallback was not selected');
      assert.match(logs, /已在原商品頁觸發一次加購按鈕/, 'direct button recovery did not run');
      assert.equal(events.filter((entry) => entry === 'GET /cart' || entry === 'GET /cart/').length, 1, 'the optimized recovery navigated to cart before the final cart step');
    } else {
      assert.match(logs, /API 回覆成功但 Ajax 購物車未找到.*改用商品頁原生表單/, 'native form recovery was not reported');
      assert.match(logs, /商品頁原生表單送出/, 'native form fallback was not used');
      assert.match(logs, /購物車核對第 \d+ 次：來源 ajax、HTTP 200/, 'per-attempt cart diagnostics were not logged');
    }
    if (scenario === 'accepted-but-not-persisted-overlay') {
      assert.match(logs, /requestSubmit/, 'blocked button did not use the native form requestSubmit fallback');
      const fields = nativeFormFieldSets.at(-1) || [];
      for (const name of ['form_type', 'id', 'properties[form-proof]', 'quantity']) {
        assert.ok(fields.includes(name), `native form fallback dropped hidden/control field ${name}`);
      }
    }
  } else {
    assert.equal(addRequestCount, 1, 'items were not added in one request');
  }
  if (scenario === 'soldout') {
    assert.match(logs, /已確認售完，已略過/, 'sold-out target was not skipped with a concise status');
    assert.equal(cart.has(products[0].id), false, 'sold-out product was added unexpectedly');
  }
  if (scenario === 'prelaunch' && timerEnabled) {
    assert.match(logs, /商品尚未開賣，等待開放購買/, 'pre-release state did not remain in the retry flow');
    assert.ok((productLoads.get(products[0].id) || 0) >= 3, 'pre-release product was not reloaded until it became available');
  } else if (scenario === 'prelaunch') {
    assert.match(logs, /尚未開賣且未啟用定時功能，已略過/, 'pre-release target without timer was not skipped');
  }
  const actualProductLoads = events.filter((entry) => entry.startsWith('GET /products/') && !/\.js(?:\?|$)/i.test(entry)).length;
  if (expectedProductLoads != null) assert.equal(actualProductLoads, expectedProductLoads, 'unexpected product-page reload count');
  else assert.equal(actualProductLoads, keywords.length + (batch ? 0 : 1), 'delayed controls caused a redundant product-page reload');
  if (!batch && !['late-success', 'observer-reject'].includes(scenario)) assert.match(logs, /已由購物車資料確認/, 'single-item flow did not use cart API confirmation fallback');
  if (scenario === 'late-success') {
    assert.match(logs, /已收到商店「カートに追加しました」成功提示/, 'delayed Pocket-style success modal was not recognized');
    assert.equal(actualProductLoads, 1, 'success modal flow unexpectedly reloaded and risked a duplicate add');
  }
  if (scenario === 'observer-reject') {
    assert.match(logs, /已收到商店「カートに追加しました」成功提示/, 'success modal after navigation was not recognized');
    assert.equal(actualProductLoads, 2, 'navigation-recovery case did not reload exactly once');
  }
  if (timerEnabled) {
    const enabled = await page.locator('#timerToggle').evaluate((button) => button.classList.contains('enabled'));
    if (enabled) {
      await page.locator('#timerSettingsBtn').click();
      await page.locator('#timerToggle').click();
    }
  }
  return { batch, targetQty, scenario: scenario || null, checkoutDurationMs, productPageLoads: actualProductLoads, cart: [...cart.entries()], logs: logs.split('\n').filter((line) => /集合頁|增量掃描|自動勾選|限購|購物車資料確認|批次加入成功|已核對 \d+ 個本次加購目標|購物車已核對|購物車已確認|購物車原本已有目標款式|已按下|已確認售完|尚未開賣|略過|成功提示|排隊|原生表單|完整按鈕|最後一次商品按鈕互動|最後按鈕|補送|購物車核對第|API 回覆成功|售完品項|明確標示售完|AI 輔助|AI 安全降級|調用AI/.test(line)) };
}

async function runStopDuringCardPrelaunch(page) {
  await waitFor(() => page.locator('#startBtn').isEnabled(), 'app ready before prelaunch stop test', 15000);
  await page.locator('#clearLog').click();
  cart.clear();
  events.length = 0;
  collectionLoads = 0;
  const target = 'ちいかわ ちいかわクリニック おだいじにね・マスコット（ナースなちいかわ）';
  await page.locator('#siteUrl').fill(`${baseUrl}/collections/all?scenario=card-prelaunch-stuck`);
  await page.locator('#items').fill(target);
  if (await page.locator('#timerPopover').isHidden()) await page.locator('#timerSettingsBtn').click();
  const enabled = await page.locator('#timerToggle').evaluate((button) => button.classList.contains('enabled'));
  if (!enabled) await page.locator('#timerToggle').click();
  const past = await page.evaluate(() => {
    const when = new Date(Date.now() - 60000);
    const pad = (value) => String(value).padStart(2, '0');
    return { date: `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`, time: `${pad(when.getHours())}:${pad(when.getMinutes())}:${pad(when.getSeconds())}` };
  });
  await page.locator('#runDate').fill(past.date);
  await page.locator('#runTime').fill(past.time);
  await page.locator('#startBtn').click();
  await waitFor(async () => (await page.locator('#logs').innerText()).includes('商品尚未開賣，等待開放購買'), 'scheduled collection prelaunch wait', 15000);
  assert.equal(await page.locator('#statusPill').innerText(), '等待商品可購買', 'scheduled prelaunch did not expose its waiting state');
  const requestsBeforeStop = events.filter((entry) => entry === 'GET /collections/all').length;
  assert.ok(requestsBeforeStop >= 1, 'scheduled prelaunch did not inspect its collection page');
  await dispatchShortcut(page, 'F9');
  await waitFor(() => page.locator('#statusPill').innerText().then((text) => text === '待命中'), 'F9 stop during prelaunch backoff', 5000);
  const logs = await page.locator('#logs').innerText();
  assert.match(logs, /已手動停止|收到停止指令/, 'F9 stop during prelaunch was not logged');
  assert.equal(events.some((entry) => entry === 'POST /cart/add.js'), false, 'prelaunch stop sent an add-to-cart request');
  assert.equal(cart.size, 0, 'prelaunch stop changed the mock cart');
  await new Promise((resolve) => setTimeout(resolve, 2300));
  assert.equal(events.filter((entry) => entry === 'GET /collections/all').length, requestsBeforeStop, 'collection polling continued after F9');
  const timerEnabled = await page.locator('#timerToggle').evaluate((button) => button.classList.contains('enabled'));
  if (timerEnabled) {
    if (await page.locator('#timerPopover').isHidden()) await page.locator('#timerSettingsBtn').click();
    await page.locator('#timerToggle').click();
  }
  return { stoppedInWait: true, collectionChecksBeforeStop: requestsBeforeStop, cartUnchanged: cart.size === 0 };
}

async function runStopDuringCollectionIncrementalScan(page) {
  await waitFor(() => page.locator('#startBtn').isEnabled(), 'app ready before collection scan stop test', 15000);
  await page.locator('#clearLog').click();
  cart.clear();
  events.length = 0;
  collectionLoads = 0;
  const target = 'ちいかわ ちいかわクリニック おだいじにね・マスコット（ナースなちいかわ）';
  await page.locator('#siteUrl').fill(`${baseUrl}/collections/all?scenario=incremental-never`);
  await page.locator('#items').fill(target);
  await page.locator('#startBtn').click();
  await waitFor(async () => (await page.locator('#logs').innerText()).includes('進行第 1 次短間隔增量掃描'), 'first collection incremental scan');
  await dispatchShortcut(page, 'F9');
  await waitFor(() => page.locator('#statusPill').innerText().then((text) => text === '待命中'), 'F9 stop during collection incremental scan', 5000);
  const requestsAfterStop = events.length;
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(events.length, requestsAfterStop, 'collection discovery continued after F9');
  assert.equal(events.some((entry) => entry === 'POST /cart/add.js'), false, 'stopped collection discovery added an item');
  assert.equal(events.some((entry) => entry === 'GET /search/suggest.json'), false, 'stopped collection discovery fell through to store search');
  return { stoppedDuringIncrementalScan: true, requestCountAfterStop: requestsAfterStop };
}

async function prepareCaptchaScenario(page, scenario) {
  await waitFor(() => page.locator('#startBtn').isEnabled(), 'app ready before CAPTCHA scenario', 15000);
  await page.locator('#clearLog').click();
  cart.clear();
  events.length = 0;
  productLoads.clear();
  collectionLoads = 0;
  await page.locator('#siteUrl').fill(`${baseUrl}/collections/all?scenario=${scenario}`);
  await page.locator('#targetQty').fill('1');
  await page.locator('#items').fill(products[0].title);
  await page.locator('#startBtn').click();
}

async function runCaptchaResumeScenario(page) {
  await prepareCaptchaScenario(page, 'captcha-resume');
  await waitFor(async () => (await page.locator('#logs').innerText()).includes('偵測到驗證碼'), 'CAPTCHA pause prompt', 45000);
  assert.equal(await page.locator('#statusPill').innerText(), '驗證碼暫停中', 'CAPTCHA pause status was not shown');
  const store = await storefrontPage();
  assert.match(await store.locator('body').innerText(), /Captchaを解決して続行します/, 'mock checkpoint page was not left open for the user');
  const before = events.filter((entry) => entry === 'GET /checkout').length;
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(events.filter((entry) => entry === 'GET /checkout').length, before, 'automation repeatedly navigated or refreshed the CAPTCHA page');
  // This click is the test user manually completing the mock challenge. The
  // automation itself must never interact with CAPTCHA controls.
  await store.locator('#human-check').check();
  await store.locator('#verify-human').click();
  await waitFor(async () => /已開啟商店結帳頁/.test(await page.locator('#logs').innerText()), 'flow continuation after manual CAPTCHA completion', 15000);
  const logs = await page.locator('#logs').innerText();
  assert.match(logs, /驗證頁已解除，接續原購物流程/, 'flow did not resume after challenge completion');
  assert.deepEqual([...cart.entries()], [[products[0].id, 1]], 'product was not in the cart after CAPTCHA resume');
  assert.equal(events.some((entry) => /POST \/(?:orders?|payments?)(?:\/|$)/i.test(entry)), false, 'flow submitted order/payment after CAPTCHA');
  return { prompt: 'shown', status: 'waiting-captcha', pagePreserved: true, manualCompletion: 'resumed checkout', cart: [...cart.entries()], noOrderOrPayment: true };
}

async function runCaptchaStopScenario(page) {
  await prepareCaptchaScenario(page, 'captcha-stop');
  await waitFor(async () => (await page.locator('#logs').innerText()).includes('偵測到驗證碼'), 'CAPTCHA pause before F9 stop', 45000);
  assert.equal(await page.locator('#statusPill').innerText(), '驗證碼暫停中', 'CAPTCHA status was not active before F9');
  await dispatchShortcut(page, 'F9');
  await waitFor(() => page.locator('#statusPill').innerText().then((text) => text === '待命中'), 'F9 stop during CAPTCHA pause', 5000);
  assert.match(await page.locator('#logs').innerText(), /已手動停止|收到停止指令/, 'F9 stop was not recorded during CAPTCHA pause');
  const store = await storefrontPage();
  assert.match(await store.locator('body').innerText(), /Captchaを解決して続行します/, 'F9 unexpectedly navigated away from the checkpoint');
  assert.equal(events.some((entry) => /POST \/(?:orders?|payments?)(?:\/|$)/i.test(entry)), false, 'F9-stop CAPTCHA scenario submitted order/payment');
  // Clear the local fixture after confirming stop so the test can exit cleanly.
  await store.locator('#human-check').check();
  await store.locator('#verify-human').click();
  return { prompt: 'shown', F9: 'stopped promptly', pagePreserved: true, noOrderOrPayment: true };
}

async function main() {
  await startServer();
  devtoolsPort = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close((error) => error ? reject(error) : resolve(port));
    });
  });
  const electronBin = require('electron');
  tempProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'harrison-mock-e2e-'));
  fs.mkdirSync(path.join(tempProfile, 'appData'), { recursive: true });
  electron = spawn(electronBin, [`--remote-debugging-port=${devtoolsPort}`, `--user-data-dir=${tempProfile}`, '.'], {
    cwd: __dirname,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: '0', HARRISON_TEST_USER_DATA: path.join(tempProfile, 'appData') }
  });
  electron.stdout.on('data', (chunk) => { electronOutput += chunk.toString(); });
  electron.stderr.on('data', (chunk) => { electronOutput += chunk.toString(); });
  const page = await appPage();
  assert.equal(await page.title(), '駭客龍購物幫手', 'window/document title was not updated');
  assert.equal(await page.locator('header h1').innerText(), '駭客龍購物幫手', 'main heading was not updated');
  await page.evaluate((url) => window.sniperAPI.openShop(url), `${baseUrl}/toolbar-test`);
  await waitFor(async () => (await page.locator('#logs').innerText()).includes('商店頁已開啟'), 'local storefront before export overlay checks', 10000);
  assert.equal(await page.locator('#shopToolbar').isVisible(), true, 'native browser toolbar should be visible in the app before navigation');
  const storeForToolbar = await storefrontPage();
  await waitFor(() => page.locator('#shopAddress').inputValue().then((value) => value.includes('/toolbar-test')), 'native address bar reflects initial store URL');
  const toolbarGeometry = await page.evaluate(async () => {
    const toolbar = document.querySelector('#shopToolbar').getBoundingClientRect();
    const viewport = document.querySelector('#shopViewport').getBoundingClientRect();
    const info = await window.sniperAPI.getBrowserInfo();
    return { toolbarBottom: toolbar.bottom, viewportTop: viewport.top, bounds: info.bounds, viewport: { x: Math.round(viewport.x), y: Math.round(viewport.y), width: Math.round(viewport.width), height: Math.round(viewport.height) } };
  });
  assert.ok(toolbarGeometry.viewportTop >= toolbarGeometry.toolbarBottom - 1, 'web contents viewport overlaps the native address toolbar');
  assert.ok(toolbarGeometry.bounds && ['x','y','width','height'].every((key) => Math.abs(toolbarGeometry.bounds[key] - toolbarGeometry.viewport[key]) <= 2), 'WebContentsView bounds do not match the toolbar-separated viewport');
  assert.equal(await storeForToolbar.locator('#mock-top-banner').evaluate((element) => Math.round(element.getBoundingClientRect().top)), 0, 'store page top banner is shifted/covered by browser controls');
  const plainWheel = await storeForToolbar.evaluate(() => {
    const event = new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true });
    document.dispatchEvent(event);
    return { defaultPrevented: event.defaultPrevented, zoom: window.devicePixelRatio };
  });
  assert.equal(plainWheel.defaultPrevented, false, 'ordinary wheel scrolling was intercepted by the zoom handler');
  assert.equal((await page.evaluate(() => window.sniperAPI.getBrowserInfo())).zoomFactor, 1, 'ordinary wheel scrolling changed page zoom');
  const ctrlWheel = await storeForToolbar.evaluate(() => {
    const event = new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, bubbles: true, cancelable: true });
    document.dispatchEvent(event);
    return event.defaultPrevented;
  });
  assert.equal(ctrlWheel, true, 'Ctrl+wheel event was not captured by the browser zoom handler');
  await waitFor(async () => (await page.evaluate(() => window.sniperAPI.getBrowserInfo())).zoomFactor === 1.1, 'Ctrl+wheel zoom-in updates embedded webContents');
  await page.evaluate(() => window.sniperAPI.browserZoom(1));
  await waitFor(async () => (await page.evaluate(() => window.sniperAPI.getBrowserInfo())).zoomFactor === 1, 'reset embedded zoom after the Ctrl+wheel test');
  await storeForToolbar.locator('#toolbar-next').click();
  assert.equal(await page.locator('#shopToolbar').isVisible(), true, 'native browser toolbar disappeared during page navigation');
  await waitFor(async () => (await page.locator('#shopAddress').inputValue()).includes('/toolbar-destination'), 'address bar stays present and updates after navigation');
  await storeForToolbar.locator('#destination-content').waitFor({ state: 'visible' });
  assert.equal(await storeForToolbar.locator('#mock-top-banner').evaluate((element) => Math.round(element.getBoundingClientRect().top)), 0, 'destination page top banner is shifted/covered by browser controls');
  await page.locator('#shopAddress').fill(`${baseUrl}/collections/all`);
  await page.locator('#shopGoBtn').click();
  await waitFor(async () => (await page.locator('#shopAddress').inputValue()).includes('/collections/all'), 'native address entry navigates the embedded store');
  await page.locator('#exportErrorBtn').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#exportErrorBtn').isVisible(), true, 'error export button should always be visible');
  const exportPlacement = await page.evaluate(() => {
    const toolbar = document.querySelector('#settingsToolbar').getBoundingClientRect();
    const button = document.querySelector('#exportErrorBtn').getBoundingClientRect();
    const slots = document.querySelector('#slotsGrid');
    const logsLabel = document.querySelector('#liveLogsLabel');
    return {
      insideToolbar: button.left >= toolbar.left && button.right <= toolbar.right && button.top >= toolbar.top && button.bottom <= toolbar.bottom,
      afterSoundButton: document.querySelector('#soundToggleBtn').nextElementSibling === document.querySelector('#exportErrorBtn'),
      redStyle: getComputedStyle(document.querySelector('#exportErrorBtn')).backgroundColor === 'rgb(127, 29, 29)',
      originalActivityFlow: slots.nextElementSibling === logsLabel
    };
  });
  assert.deepEqual(exportPlacement, { insideToolbar: true, afterSoundButton: true, redStyle: true, originalActivityFlow: true }, 'export button should follow the sound control in the toolbar, preserving activity layout');
  await page.locator('#exportErrorBtn').click();
  assert.equal(await page.locator('#errorExportDialog').evaluate((dialog) => dialog.open), true, 'export button did not show the centered confirmation dialog');
  assert.ok(await page.locator('#errorExportDialog').evaluate((dialog) => { const r = dialog.getBoundingClientRect(); return Math.abs((r.left + r.width / 2) - innerWidth / 2) < 3 && Math.abs((r.top + r.height / 2) - innerHeight / 2) < 3; }), 'export confirmation was not centered');
  await waitFor(async () => (await page.evaluate(() => window.sniperAPI.getBrowserInfo())).viewVisible === false, 'store view hidden while export confirmation is open', 5000);
  await page.locator('#cancelErrorExportBtn').click();
  await waitFor(async () => (await page.evaluate(() => window.sniperAPI.getBrowserInfo())).viewVisible === true, 'store view restored after export cancel', 5000);
  assert.doesNotMatch(await page.locator('#logs').innerText(), /\[診斷匯出\] 正在截取/, 'cancel unexpectedly reached the export IPC');
  await page.locator('#exportErrorBtn').click();
  await page.locator('#errorExportDialog').waitFor({ state: 'visible' });
  await waitFor(async () => (await page.evaluate(() => window.sniperAPI.getBrowserInfo())).viewVisible === false, 'store view hidden during Esc confirmation', 5000);
  await page.keyboard.press('Escape');
  await waitFor(async () => !(await page.locator('#errorExportDialog').evaluate((dialog) => dialog.open)), 'confirmation closed with Escape');
  await waitFor(async () => (await page.evaluate(() => window.sniperAPI.getBrowserInfo())).viewVisible === true, 'store view restored after Esc', 5000);
  await page.locator('#exportErrorBtn').click();
  await page.locator('#confirmErrorExportBtn').click();
  await waitFor(() => page.locator('#errorExportNoticeDialog').evaluate((dialog) => dialog.open), 'empty flow export notice');
  await waitFor(async () => (await page.evaluate(() => window.sniperAPI.getBrowserInfo())).viewVisible === false, 'store view hidden behind empty-history notice');
  assert.match(await page.locator('#errorExportNoticeDialog').innerText(), /無錯誤流程可匯出/);
  assert.doesNotMatch(await page.locator('#logs').innerText(), /正在截取並傳送/, 'empty run history unexpectedly reached screenshot IPC');
  await page.locator('#closeErrorExportNoticeBtn').click();
  await waitFor(async () => (await page.evaluate(() => window.sniperAPI.getBrowserInfo())).viewVisible === true, 'store view restored after empty-history notice', 5000);
  assert.equal(await page.locator('#timerPopover').isVisible(), false, 'timer settings should start collapsed');
  assert.equal(await page.locator('#cardPopover').isVisible(), false, 'card settings should start collapsed');
  const originalSiteUrl = await page.locator('#siteUrl').inputValue();
  await page.locator('#urlBookmarksToggle').click();
  assert.equal(await page.locator('#urlBookmarksMenu').isVisible(), true, 'URL bookmark menu did not open');
  assert.equal(await page.locator('#urlBookmarkOpenAdd').isVisible(), true, 'add bookmark button is not visible independently of the list');
  assert.equal(await page.locator('#urlBookmarkAddForm').isHidden(), true, 'bookmark form should stay collapsed until plus is selected');
  const bookmarkFit = await page.evaluate(() => {
    const panel = document.querySelector('.control-panel').getBoundingClientRect();
    const menu = document.querySelector('#urlBookmarksMenu').getBoundingClientRect();
    const plus = document.querySelector('#urlBookmarkOpenAdd').getBoundingClientRect();
    return menu.left >= panel.left && menu.right <= panel.right && plus.bottom <= menu.bottom;
  });
  assert.equal(bookmarkFit, true, 'bookmark dropdown or fixed add button exceeded the control column');
  await page.locator('#urlBookmarkOpenAdd').click();
  assert.equal(await page.locator('#urlBookmarkAddForm').isVisible(), true, 'plus button did not reveal the bookmark form');
  assert.equal(await page.locator('#urlBookmarkUrl').inputValue(), originalSiteUrl, 'new bookmark did not prefill current URL');
  await page.locator('#urlBookmarkName').fill('Mock store');
  await page.locator('#urlBookmarkUrl').fill(`${baseUrl}/collections/all`);
  await page.locator('#urlBookmarkAdd').click();
  assert.equal(await page.locator('#urlBookmarksList .url-bookmark-row').count(), 1, 'saved bookmark was not rendered');
  assert.equal(await page.locator('#urlBookmarkAddForm').isHidden(), true, 'bookmark form did not collapse after saving');
  assert.equal(await page.locator('#urlBookmarkOpenAdd').isVisible(), true, 'plus button disappeared after saving');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('chiikawa-url-bookmarks-v1')).length), 1, 'bookmark was not persisted locally');
  await page.locator('#urlBookmarksList .url-bookmark-select').click();
  assert.equal(await page.locator('#siteUrl').inputValue(), `${baseUrl}/collections/all`, 'bookmark selection did not fill site URL');
  assert.equal(await page.locator('#urlBookmarksMenu').isHidden(), true, 'bookmark menu did not close after selection');
  await page.locator('#siteUrl').fill('https://manual.example/products/item');
  assert.equal(await page.locator('#siteUrl').inputValue(), 'https://manual.example/products/item', 'manual URL editing was restricted');
  await page.locator('#siteUrl').fill(`${baseUrl}/collections/all`);
  await page.locator('#openShopBtn').click();
  await waitFor(async () => (await page.locator('#logs').innerText()).includes('商店頁已開啟'), 'local storefront before sound overlay check', 10000);
  await page.locator('#soundToggleBtn').click();
  assert.equal(await page.locator('#soundPopover').isVisible(), true, 'sound volume/test panel did not open from toolbar toggle');
  assert.equal((await page.evaluate(() => window.sniperAPI.getBrowserInfo())).viewVisible, true, 'sound panel must not hide storefront');
  assert.ok(await page.locator('#soundPopover').evaluate((el) => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; }), 'sound panel exceeded viewport in side-by-side layout');
  assert.equal(await page.locator('#soundVolume').getAttribute('type'), 'range', 'sound volume slider is missing');
  await page.locator('#soundVolume').fill('35');
  assert.equal(await page.locator('#soundVolumeValue').innerText(), '35%', 'sound volume UI did not update');
  await page.locator('#soundEnabledToggle').click();
  assert.equal(await page.locator('#soundToggleBtn').evaluate((button) => button.classList.contains('enabled')), true, 'sound enabled state is not green');
  assert.match(await page.locator('#soundEnabledToggle').innerText(), /開啟/, 'panel switch did not sync enabled state');
  const requiredVoiceFiles = [
    'captcha_1.wav','captcha_2.wav','captcha_3.wav','checkout_1.wav','checkout_2.wav','checkout_3.wav',
    'error_1.wav','error_2.wav','error_3.wav','pre_10s_1.wav','pre_10s_2.wav','pre_10s_3.wav',
    'start_1.wav','start_2.wav','start_3.wav','timer_set_1.wav','timer_set_2.wav','timer_set_3.wav',
    'count_1.wav','count_2.wav','count_3.wav','count_4.wav','count_5.wav'
  ];
  assert.ok(requiredVoiceFiles.every((file) => fs.existsSync(path.join(__dirname, 'assets', 'sounds', 'anime', file))), 'one or more configured voice assets are missing');
  await page.evaluate(() => {
    window.__soundPreviewFiles = [];
    HTMLMediaElement.prototype.play = function () { window.__soundPreviewFiles.push(String(this.src).split('/').pop()); return Promise.resolve(); };
  });
  await page.locator('#soundPreviewBtn').click();
  const previewFile = await page.evaluate(() => window.__soundPreviewFiles.at(-1));
  assert.match(previewFile || '', /^start_[1-3]\.wav$/, `preview did not play a randomized start voice: ${previewFile}`);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#soundPopover').isVisible(), false, 'sound panel did not collapse');
  assert.equal((await page.evaluate(() => window.sniperAPI.getBrowserInfo())).viewVisible, true, 'closing sound panel changed storefront visibility');
  await page.locator('#layoutToggleBtn').click();
  await page.locator('#urlBookmarksToggle').click();
  assert.equal(await page.locator('#urlBookmarkOpenAdd').isVisible(), true, 'bookmark add button is clipped in stacked layout');
  assert.ok(await page.evaluate(() => { const panel = document.querySelector('.control-panel').getBoundingClientRect(); const menu = document.querySelector('#urlBookmarksMenu').getBoundingClientRect(); return menu.left >= panel.left && menu.right <= panel.right; }), 'bookmark dropdown exceeded control column in stacked layout');
  await page.locator('#urlBookmarkOpenAdd').click();
  assert.ok(await page.locator('#urlBookmarkName').evaluate((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.bottom <= innerHeight; }), 'bookmark form was clipped in stacked layout');
  await page.locator('#urlBookmarksToggle').click();
  await page.locator('#soundToggleBtn').click();
  assert.equal((await page.evaluate(() => window.sniperAPI.getBrowserInfo())).viewVisible, true, 'sound panel hid storefront in stacked layout');
  assert.ok(await page.locator('#soundPopover').evaluate((el) => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; }), 'sound panel exceeded viewport in stacked layout');
  await page.locator('#soundToggleBtn').click();
  await page.locator('#layoutToggleBtn').click();
  assert.equal(await page.locator('#aiPopover').isVisible(), false, 'AI settings should start collapsed');
  assert.equal(await page.locator('#aiSettingsBtn').innerText(), 'AI 輔助：關', 'AI assistance must default off');
  assert.equal(fs.existsSync(path.join(__dirname, 'assets', 'shopping-flow.png')), true, 'shopping flow image is missing from the app assets');
  await page.locator('#helpBtn').click();
  assert.equal(await page.locator('#helpDialog').evaluate((dialog) => dialog.open), true, 'help panel did not open');
  await waitFor(async () => (await page.evaluate(() => window.sniperAPI.getBrowserInfo())).viewVisible === false, 'embedded storefront hidden above help modal', 5000);
  const flowImage = await page.locator('.flow-figure img').evaluate((img) => ({ src: img.getAttribute('src'), loaded: img.complete && img.naturalWidth > 0, width: img.naturalWidth, contentScrolls: getComputedStyle(img.closest('.dialog-content')).overflowY === 'auto' }));
  assert.equal(flowImage.src, 'assets/shopping-flow.png', 'help flowchart did not use a portable relative asset path');
  assert.equal(flowImage.loaded, true, 'shopping flowchart image did not load inside help');
  assert.equal(flowImage.contentScrolls, true, 'help content cannot scroll to inspect the full-height flowchart');
  await page.locator('#closeHelpBtn').click();
  await waitFor(async () => (await page.evaluate(() => window.sniperAPI.getBrowserInfo())).viewVisible === true, 'storefront restored after closing help', 5000);
  await page.locator('#timerSettingsBtn').click();
  assert.equal(await page.locator('#timerPopover').isVisible(), true, 'timer popover did not open');
  const settingsGeometry = await page.evaluate(() => ({
    popoverRight: document.querySelector('#timerPopover').getBoundingClientRect().right,
    storeLeft: document.querySelector('#shopPane').getBoundingClientRect().left
  }));
  assert.ok(settingsGeometry.popoverRight < settingsGeometry.storeLeft, 'settings popover overlaps the embedded store view');
  await page.locator('#timerToggle').click();
  const timerValues = await page.evaluate(() => {
    const when = new Date(Date.now() + 120000);
    const pad = (n) => String(n).padStart(2, '0');
    return { date: `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`, time: `${pad(when.getHours())}:${pad(when.getMinutes())}:${pad(when.getSeconds())}` };
  });
  await page.locator('#runDate').fill(timerValues.date);
  await page.locator('#runTime').fill(timerValues.time);
  await page.locator('#cardSettingsBtn').click();
  assert.equal(await page.locator('#timerPopover').isVisible(), false, 'opening card settings did not close timer settings');
  assert.equal(await page.locator('#cardPopover').isVisible(), true, 'card popover did not open');
  await page.locator('#timerSettingsBtn').click();
  assert.equal(await page.locator('#runDate').inputValue(), timerValues.date, 'switching popovers lost the timer date');
  assert.equal(await page.locator('#runTime').inputValue(), timerValues.time, 'switching popovers lost the timer time');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#timerPopover').isVisible(), false, 'Escape did not close settings popover');
  await page.reload();
  await waitFor(() => page.locator('#startBtn').isEnabled(), 'app ready after settings persistence reload', 15000);
  assert.equal(await page.locator('#timerToggle').getAttribute('aria-pressed'), 'true', 'timer enabled state did not persist after reload');
  assert.equal(await page.locator('#runDate').inputValue(), timerValues.date, 'timer date did not persist after reload');
  assert.equal(await page.locator('#runTime').inputValue(), timerValues.time, 'timer time did not persist after reload');
  await page.locator('#timerSettingsBtn').click();
  await page.locator('#timerToggle').click();

  await page.locator('#cardSettingsBtn').click();
  await page.locator('#cardNumber').fill('4111111111111111');
  await page.locator('#cardExpiry').fill('12/29');
  await page.locator('#cardholder').fill('E2E TEST CARD');
  await page.locator('#saveCardBtn').click();
  await waitFor(async () => (await page.locator('#cardSavedStatus').innerText()).includes('1111'), 'encrypted dummy card save');
  assert.equal(await page.locator('#cardNumber').inputValue(), '', 'card number was left visible after save');
  const encryptedCardPath = path.join(tempProfile, 'appData', 'payment-card.enc');
  assert.equal(fs.existsSync(encryptedCardPath), true, 'encrypted test card file was not written to the isolated profile');
  const encryptedCardContents = fs.readFileSync(encryptedCardPath);
  assert.equal(encryptedCardContents.includes(Buffer.from('4111111111111111')), false, 'card number appeared as plaintext in the stored file');
  assert.equal(encryptedCardContents.includes(Buffer.from('E2E TEST CARD')), false, 'cardholder appeared as plaintext in the stored file');
  await page.locator('#cardNumber').fill('5555555555554444');
  await page.locator('#cardExpiry').fill('01/30');
  await page.locator('#cardholder').fill('E2E UPDATED CARD');
  await page.locator('#saveCardBtn').click();
  await waitFor(async () => (await page.locator('#cardSavedStatus').innerText()).includes('4444'), 'encrypted dummy card update');
  await page.reload();
  await waitFor(async () => (await page.locator('#cardSavedStatus').innerText()).includes('4444'), 'encrypted dummy card reload');
  assert.equal(await page.locator('#cardNumber').inputValue(), '', 'reload exposed saved card number');
  assert.equal(await page.locator('#cardExpiry').inputValue(), '01/30', 'saved expiry did not reload');
  assert.equal(await page.locator('#cardholder').inputValue(), 'E2E UPDATED CARD', 'saved cardholder did not reload');
  await page.locator('#cardSettingsBtn').click();
  await page.locator('#helpBtn').click();
  assert.equal(await page.locator('#cardPopover').isVisible(), false, 'outside click did not close card settings');
  await page.locator('#closeHelpBtn').click();
  for (const id of ['#openShopBtn', '#startBtn', '#stopBtn']) {
    assert.equal(await page.locator(id).isVisible(), true, `${id} is not visible in the main action bar`);
  }
  assert.equal(await page.locator('#actionBar').evaluate((bar) => bar.getBoundingClientRect().bottom <= window.innerHeight), true, 'main action bar is below the visible app area');
  assert.equal(await page.locator('#stopBtn').evaluate((button) => {
    const bounds = button.getBoundingClientRect();
    const badge = button.querySelector('kbd').getBoundingClientRect();
    return badge.left >= bounds.left && badge.right <= bounds.right && badge.top >= bounds.top && badge.bottom <= bounds.bottom;
  }), true, 'F9 badge is outside the Stop button border');
  const splitBefore = await page.evaluate(() => {
    const keyword = document.querySelector('#items').getBoundingClientRect();
    const splitter = document.querySelector('#verticalSplitter').getBoundingClientRect();
    return { console: document.querySelector('.control-panel').getBoundingClientRect().width, input: document.querySelector('.control-scroll').getBoundingClientRect().height, keywordHeight: keyword.height, keywordWidth: keyword.width, keywordToSplitterGap: splitter.top - keyword.bottom };
  });
  assert.equal(await page.evaluate(() => document.body.classList.contains('stacked-layout')), false, 'default layout is not side-by-side');
  const h = await page.locator('#horizontalSplitter').boundingBox();
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2); await page.mouse.down();
  await page.mouse.move(h.x + h.width / 2 + 45, h.y + h.height / 2, { steps: 5 }); await page.mouse.up();
  const v = await page.locator('#verticalSplitter').boundingBox();
  await page.mouse.move(v.x + v.width / 2, v.y + v.height / 2); await page.mouse.down();
  await page.mouse.move(v.x + v.width / 2, v.y + v.height / 2 + 35, { steps: 5 }); await page.mouse.up();
  const splitAfter = await page.evaluate(() => {
    const keyword = document.querySelector('#items').getBoundingClientRect();
    const splitter = document.querySelector('#verticalSplitter').getBoundingClientRect();
    const scroll = document.querySelector('.control-scroll').getBoundingClientRect();
    return { console: document.querySelector('.control-panel').getBoundingClientRect().width, input: scroll.height, keywordHeight: keyword.height, keywordWidth: keyword.width, keywordToSplitterGap: splitter.top - keyword.bottom, keywordWithinScroll: keyword.left >= scroll.left && keyword.right <= scroll.right };
  });
  assert.ok(Math.abs(splitAfter.console - splitBefore.console) > 20, 'horizontal splitter did not resize console/browser columns');
  assert.ok(Math.abs(splitAfter.keywordWidth - splitBefore.keywordWidth) > 20, 'keyword textarea width did not follow the console width');
  assert.ok(Math.abs(splitAfter.input - splitBefore.input) > 15, 'vertical splitter did not resize input/activity sections');
  assert.ok(Math.abs(splitAfter.keywordHeight - splitBefore.keywordHeight) > 15, 'keyword textarea did not stretch with the vertical splitter');
  assert.ok(splitAfter.keywordToSplitterGap >= 0 && splitAfter.keywordToSplitterGap <= 16, 'keyword textarea does not finish close to its splitter');
  assert.equal(splitAfter.keywordWithinScroll, true, 'keyword textarea overflowed the input area horizontally');
  await page.locator('#layoutToggleBtn').click();
  await waitFor(() => page.evaluate(() => document.body.classList.contains('stacked-layout')), 'switch to stacked layout');
  assert.equal(await page.locator('#exportErrorBtn').isVisible(), true, 'export toolbar button disappeared in stacked layout');
  assert.equal(await page.evaluate(() => { const button = document.querySelector('#exportErrorBtn').getBoundingClientRect(); const toolbar = document.querySelector('#settingsToolbar').getBoundingClientRect(); return button.left >= toolbar.left && button.right <= toolbar.right && button.top >= toolbar.top && button.bottom <= toolbar.bottom; }), true, 'export button was clipped after switching to stacked layout');
  await waitFor(async () => page.evaluate(async () => {
    const browser = await window.sniperAPI.getBrowserInfo();
    const rect = document.querySelector('#shopViewport').getBoundingClientRect();
    const expected = { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
    return browser.bounds && ['x', 'y', 'width', 'height'].every((key) => Math.abs(browser.bounds[key] - expected[key]) <= 2);
  }), 'embedded browser bounds synced before stacked splitter drag', 5000);
  const stackedBefore = await page.evaluate(() => ({ console: document.querySelector('.control-panel').getBoundingClientRect().height, browser: document.querySelector('#shopPane').getBoundingClientRect().height }));
  assert.ok(stackedBefore.console < stackedBefore.browser + stackedBefore.console, 'stacked layout browser area has no height');
  const stackedSplitter = await page.locator('#horizontalSplitter').boundingBox();
  await page.mouse.move(stackedSplitter.x + stackedSplitter.width / 2, stackedSplitter.y + stackedSplitter.height / 2); await page.mouse.down();
  await page.mouse.move(stackedSplitter.x + stackedSplitter.width / 2, stackedSplitter.y + stackedSplitter.height / 2 + 45, { steps: 5 }); await page.mouse.up();
  const stackedAfter = await page.evaluate(() => ({ console: document.querySelector('.control-panel').getBoundingClientRect().height, browser: document.querySelector('#shopPane').getBoundingClientRect().height }));
  assert.ok(Math.abs(stackedAfter.console - stackedBefore.console) > 20, `stacked splitter did not resize console/browser rows: ${JSON.stringify({ stackedBefore, stackedAfter, splitter: stackedSplitter })}`);
  await page.locator('#layoutToggleBtn').click();
  await waitFor(() => page.evaluate(() => !document.body.classList.contains('stacked-layout')), 'switch back to side-by-side layout');

  const batchResult = await runScenario(page, {
    keywords: [products[0].title, products[1].title], targetQty: 3, batch: true,
    expected: [[products[0].id, 2], [products[1].id, 2]]
  });
  assert.ok(batchResult.checkoutDurationMs < 5000, `optimized local Shopify batch flow exceeded 5 seconds (${batchResult.checkoutDurationMs} ms)`);
  await page.locator('#exportErrorBtn').click();
  await page.locator('#errorExportDialog').waitFor({ state: 'visible' });
  await waitFor(async () => (await page.evaluate(() => window.sniperAPI.getBrowserInfo())).viewVisible === false, 'store view hidden during confirmed normal export');
  await page.locator('#confirmErrorExportBtn').click();
  await waitFor(async () => /測試模式：正常流程已截取 [1-9]\d* bytes/.test(await page.locator('#logs').innerText()), 'normal-flow screenshot captured locally while external send stayed disabled', 10000);
  await waitFor(async () => (await page.evaluate(() => window.sniperAPI.getBrowserInfo())).viewVisible === true, 'store view restored after normal export confirmation');
  const checkoutWithSavedCardLogs = await page.locator('#logs').innerText();
  assert.match(checkoutWithSavedCardLogs, /已開啟商店結帳頁/, 'checkout flow stalled while a card was saved');
  assert.doesNotMatch(checkoutWithSavedCardLogs, /已在結帳頁填入加密保存的卡片資料/, 'saved card data was sent to a non-supported mock checkout host');
  await page.locator('#layoutToggleBtn').click();
  const liveBoundsBefore = (await page.evaluate(() => window.sniperAPI.getBrowserInfo())).bounds;
  const liveStackedSplitter = await page.locator('#horizontalSplitter').boundingBox();
  await page.mouse.move(liveStackedSplitter.x + liveStackedSplitter.width / 2, liveStackedSplitter.y + liveStackedSplitter.height / 2); await page.mouse.down();
  await page.mouse.move(liveStackedSplitter.x + liveStackedSplitter.width / 2, liveStackedSplitter.y + liveStackedSplitter.height / 2 + 35, { steps: 4 }); await page.mouse.up();
  await waitFor(async () => {
    const bounds = (await page.evaluate(() => window.sniperAPI.getBrowserInfo())).bounds;
    return bounds?.height > 0 && liveBoundsBefore?.height !== bounds.height;
  }, 'embedded browser bounds follow stacked splitter', 5000);
  await page.locator('#layoutToggleBtn').click();
  const longCollectionTitleResult = await runScenario(page, {
    keywords: [extendedNurseTitle], targetQty: 1, batch: true, scenario: 'long-collection-title',
    expected: [[products[3].id, 1]], expectedProductLoads: 1
  });
  assert.match(longCollectionTitleResult.logs.join(' '), /已由集合頁直接命中/, 'extended collection title did not match before search');
  assert.equal(events.some((entry) => entry === 'GET /search/suggest.json'), false, 'matched long collection title incorrectly fell back to search');
  const incrementalCollectionResult = await runScenario(page, {
    keywords: [products[3].title], targetQty: 1, batch: true, scenario: 'incremental-card',
    expected: [[products[3].id, 1]], expectedProductLoads: 1
  });
  assert.match(incrementalCollectionResult.logs.join(' '), /增量掃描第 \d+ 次命中/, 'incrementally inserted collection card was not discovered');
  assert.equal(events.some((entry) => entry === 'GET /search/suggest.json'), false, 'incremental collection match incorrectly fell back to search');
  const collectionScanStopResult = await runStopDuringCollectionIncrementalScan(page);
  await page.locator('#cardSettingsBtn').click();
  await page.locator('#clearCardBtn').click();
  await waitFor(async () => (await page.locator('#cardBadge').innerText()) === '未保存', 'encrypted dummy card delete');
  assert.match(await page.locator('#cardSavedStatus').innerText(), /已刪除保存資料/, 'card delete feedback was not shown');
  assert.equal(await page.locator('#cardNumber').isEnabled(), true, 'card field was not editable after deletion');
  const delayedCartWriteResult = await runScenario(page, {
    keywords: [products[0].title, products[1].title], targetQty: 1, batch: true, scenario: 'cart-write-delay',
    expected: [[products[0].id, 1], [products[1].id, 1]]
  });
  assert.match(delayedCartWriteResult.logs.join(' '), /已核對 2 個本次加購目標/, 'verification did not wait for delayed cart persistence');
  const recommendationResult = await runScenario(page, {
    keywords: [products[0].title], targetQty: 1, batch: true, scenario: 'recommendation-before-product',
    expected: [[products[0].id, 1]]
  });
  assert.equal(cart.has(products[1].id), false, 'recommendation add button was mistaken for the current product form');
  const existingTargetAtLimitResult = await runScenario(page, {
    keywords: [products[0].title], targetQty: 1, batch: true, scenario: 'existing-target-at-limit',
    expected: [[products[0].id, 2]]
  });
  assert.equal(existingTargetAtLimitResult.cart[0]?.[1], 2, 'existing target quantity changed despite purchase-limit skip');
  const acceptedButNotPersistedResult = await runScenario(page, {
    keywords: [products[0].title], targetQty: 1, batch: true, scenario: 'accepted-but-not-persisted',
    expected: [[products[0].id, 1]], expectedProductLoads: 3
  });
  const blockedButtonFallbackResult = await runScenario(page, {
    keywords: [products[0].title], targetQty: 1, batch: true, scenario: 'accepted-but-not-persisted-overlay',
    expected: [[products[0].id, 1]], expectedProductLoads: 3
  });
  const realButtonRecoveryResult = await runScenario(page, {
    keywords: [products[0].title], targetQty: 1, batch: true, scenario: 'accepted-but-not-persisted-dom-click',
    expected: [[products[0].id, 1]], expectedProductLoads: 4
  });
  assert.match(realButtonRecoveryResult.logs.join(' '), /最後一次商品按鈕互動已排程.*pointer\/mouse/, 'last-resort focused pointer/mouse/click path was not scheduled');
  assert.match(realButtonRecoveryResult.logs.join(' '), /最後按鈕互動回饋：click=已觸發/, 'last-resort button click event was not observed');
  const fastChiikawaRecoveryResult = await runScenario(page, {
    keywords: [products[0].title], targetQty: 1, batch: true, scenario: 'accepted-but-not-persisted-direct',
    expected: [[products[0].id, 1]], expectedProductLoads: 2
  });
  assert.ok(fastChiikawaRecoveryResult.checkoutDurationMs < 12000, `optimized local recovery took too long (${fastChiikawaRecoveryResult.checkoutDurationMs} ms)`);
  const browserInfoBeforeToggle = await page.evaluate(() => window.sniperAPI.getBrowserInfo());
  assert.equal(browserInfoBeforeToggle.viewAlive, true, 'embedded browser view was not created');
  assert.equal(browserInfoBeforeToggle.partitionPersistent, true, 'embedded browser did not keep the persistent storefront partition');
  const requestsBeforeToggle = events.length;
  await page.locator('#browserToggleBtn').click();
  await waitFor(() => page.evaluate(() => document.body.classList.contains('browser-collapsed')), 'browser pane collapse');
  const browserInfoCollapsed = await page.evaluate(() => window.sniperAPI.getBrowserInfo());
  assert.equal(browserInfoCollapsed.viewAlive, true, 'collapsing destroyed the embedded browser');
  assert.equal(browserInfoCollapsed.url, browserInfoBeforeToggle.url, 'collapsing navigated or reloaded the browser');
  assert.equal(browserInfoCollapsed.partitionPersistent, true, 'collapsing changed the storefront session partition');
  await dispatchShortcut(page, 'F10');
  await waitFor(() => page.evaluate(() => !document.body.classList.contains('browser-collapsed')), 'browser pane expand by F10');
  const browserInfoExpanded = await page.evaluate(() => window.sniperAPI.getBrowserInfo());
  assert.equal(browserInfoExpanded.viewAlive, true, 'expanding recreated the embedded browser');
  assert.equal(browserInfoExpanded.url, browserInfoBeforeToggle.url, 'expanding navigated or reloaded the browser');
  assert.equal(events.length, requestsBeforeToggle, 'collapsing or expanding caused a shop network request or reload');
  const singleResult = await runScenario(page, {
    keywords: [products[0].title], targetQty: 2, batch: false,
    expected: [[products[0].id, 2]], mode: 'single'
  });
  const soldOutResult = await runScenario(page, {
    keywords: [products[0].title, products[1].title], targetQty: 1, batch: true, scenario: 'soldout',
    expected: [[products[1].id, 1]], expectedProductLoads: 2
  });
  const unscheduledPrelaunchSkipResult = await runScenario(page, {
    keywords: [products[0].title, products[1].title], targetQty: 1, batch: true, scenario: 'prelaunch',
    expected: [[products[1].id, 1]], expectedProductLoads: 2
  });
  assert.match(unscheduledPrelaunchSkipResult.logs.join(' '), /尚未開賣且未啟用定時功能，已略過/, 'unscheduled pre-release item did not skip');
  assert.equal(cart.has(products[0].id), false, 'unscheduled pre-release target was incorrectly purchased');
  await page.locator('#aiSettingsBtn').click();
  await page.locator('#aiEnabledToggle').click();
  assert.equal(await page.locator('#aiSettingsBtn').innerText(), 'AI 輔助：開', 'AI enable state was not reflected in the toolbar');
  assert.equal(await page.locator('#aiSettingsBtn').evaluate((button) => button.classList.contains('enabled')), true, 'enabled AI toolbar button was not styled green');
  assert.match(await page.locator('#aiSavedStatus').innerText(), /API Key 尚未設定/, 'missing API key was not clearly shown in settings');
  await page.locator('#aiSettingsBtn').click();
  const missingTargetSkipResult = await runScenario(page, {
    keywords: ['No Such Product', products[1].title], targetQty: 1, batch: true, scenario: 'unknown-skip',
    expected: [[products[1].id, 1]], expectedProductLoads: 1
  });
  assert.match(missingTargetSkipResult.logs.join(' '), /找不到目標商品「No Such Product」，已略過/, 'missing target was not skipped');
  assert.match(missingTargetSkipResult.logs.join(' '), /偵測到意外狀況，調用AI輔助功能.*AI 安全降級：API 未輸入／或填錯/, 'AI missing-key failure did not safely downgrade with a clear log');
  assert.equal(events.some((entry) => entry.includes('/ai')), false, 'AI request was sent without an API key');
  await page.locator('#aiSettingsBtn').click();
  await page.locator('#aiEnabledToggle').click();
  assert.equal(await page.locator('#aiSettingsBtn').evaluate((button) => button.classList.contains('enabled')), false, 'disabled AI toolbar button retained enabled styling');
  await page.locator('#aiSettingsBtn').click();
  const prelaunchResult = await runScenario(page, {
    keywords: [products[0].title], targetQty: 1, batch: false, scenario: 'prelaunch', mode: 'single',
    expected: [[products[0].id, 1]], expectedProductLoads: 4, timerEnabled: true
  });
  const queueResult = await runScenario(page, {
    keywords: [products[0].title], targetQty: 1, batch: true, scenario: 'queue',
    expected: [[products[0].id, 1]], expectedProductLoads: 1, shortcutStart: true
  });
  assert.match(queueResult.logs.join(' '), /偵測到商店排隊等待畫面/, 'queue state was not detected');
  assert.match(queueResult.logs.join(' '), /商店排隊已結束/, 'queue release was not detected');
  assert.equal(events.filter((entry) => entry === 'GET /collections/all').length, 1, 'queue page was reloaded instead of held in place');
  const oldCartItemResult = await runScenario(page, {
    keywords: [products[0].title], targetQty: 1, batch: true, scenario: 'legacy-available',
    expected: [[products[0].id, 1], [products[1].id, 1]], expectedProductLoads: 1
  });
  assert.equal(cart.has(products[1].id), true, 'non-sold-out pre-existing cart item was not preserved');
  const staleSoldOutCartResult = await runScenario(page, {
    keywords: [products[0].title], targetQty: 1, batch: true, scenario: 'legacy-soldout',
    expected: [[products[0].id, 1]], expectedProductLoads: 1
  });
  assert.equal(cart.has('501003'), false, 'explicitly sold-out existing cart line was not removed');
  assert.ok(events.some((entry) => entry === 'POST /cart/change.js'), 'sold-out line cleanup did not use targeted cart change route');
  assert.match(staleSoldOutCartResult.logs.join(' '), /已從購物車移除明確標示售完的品項/, 'sold-out cleanup was not logged');
  const cardPrelaunchResult = await runScenario(page, {
    keywords: ['ちいかわ ちいかわクリニック おだいじにね・マスコット（ナースなちいかわ）'],
    targetQty: 1, batch: true, scenario: 'card-prelaunch', timerEnabled: true,
    expected: [[products[3].id, 1]], expectedProductLoads: 1
  });
  assert.match(cardPrelaunchResult.logs.join(' '), /商品尚未開賣，等待開放購買/, 'prelaunch card status was not classified as waitable');
  assert.ok(events.filter((entry) => entry === 'GET /collections/all').length >= 3, 'scheduled prelaunch did not stay on and recheck the collection page');
  const prelaunchStopResult = await runStopDuringCardPrelaunch(page);
  const scheduled = await page.evaluate(() => {
    const when = new Date(Date.now() + 120000);
    const pad = (n) => String(n).padStart(2, '0');
    return { date: `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`, time: `${pad(when.getHours())}:${pad(when.getMinutes())}:${pad(when.getSeconds())}` };
  });
  if (await page.locator('#timerPopover').isHidden()) await page.locator('#timerSettingsBtn').click();
  await page.locator('#timerToggle').click();
  await page.locator('#runDate').fill(scheduled.date);
  await page.locator('#runTime').fill(scheduled.time);
  await page.locator('#siteUrl').fill(`${baseUrl}/collections/all`);
  await page.locator('#items').fill(products[0].title);
  await waitFor(() => page.locator('#startBtn').isEnabled(), 'start button enabled before F8 shortcut');
  events.length = 0;
  await dispatchShortcut(page, 'F8');
  await waitFor(() => page.locator('#statusPill').innerText().then((text) => text === '倒數等待中'), 'scheduled flow start with F8');
  await dispatchShortcut(page, 'F9');
  await waitFor(() => page.locator('#statusPill').innerText().then((text) => text === '待命中'), 'scheduled flow stop with F9');
  assert.equal(events.some((entry) => entry.startsWith('GET /products/') || entry.startsWith('POST /cart/add')), false, 'F9 did not stop the scheduled flow before shop requests');
  await page.locator('#timerToggle').click();
  await page.locator('#timerToggle').click();
  const pastSchedule = await page.evaluate(() => {
    const when = new Date(Date.now() - 60000);
    const pad = (n) => String(n).padStart(2, '0');
    return { date: `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`, time: `${pad(when.getHours())}:${pad(when.getMinutes())}:${pad(when.getSeconds())}` };
  });
  await page.locator('#runDate').fill(pastSchedule.date);
  await page.locator('#runTime').fill(pastSchedule.time);
  cart.clear();
  events.length = 0;
  await page.locator('#clearLog').click();
  await page.locator('#siteUrl').fill(`${baseUrl}/collections/all`);
  await page.locator('#items').fill(products[0].title);
  await page.locator('#startBtn').click();
  await waitFor(async () => /購物車已核對|購物車已確認/.test(await page.locator('#logs').innerText()), 'past scheduled time immediate start', 45000);
  const pastScheduleLogs = await page.locator('#logs').innerText();
  assert.match(pastScheduleLogs, /設定時間已到或已過，立即開始本批商品/, 'past scheduled time did not start immediately');
  assert.deepEqual([...cart.entries()], [[products[0].id, 1]], 'past scheduled time did not add the mock product');
  await page.locator('#timerSettingsBtn').click();
  await page.locator('#timerToggle').click();
  const delayedSuccessResult = await runScenario(page, {
    keywords: [products[0].title], targetQty: 1, batch: false, scenario: 'late-success', mode: 'single',
    expected: [[products[0].id, 1]], expectedProductLoads: 1
  });
  const navigationRecoveryResult = await runScenario(page, {
    keywords: [products[0].title], targetQty: 1, batch: false, scenario: 'observer-reject', mode: 'single',
    expected: [[products[0].id, 1]], expectedProductLoads: 2
  });
  const captchaResumeResult = await runCaptchaResumeScenario(page);
  const captchaStopResult = await runCaptchaStopScenario(page);
  const failedFlow = await runRejectedAddScenario(page);
  const newerNormalFlow = await runScenario(page, { keywords: [products[1].title], targetQty: 1, batch: true, expected: [[products[1].id, 1]] });
  await page.locator('#exportErrorBtn').click();
  await waitFor(async () => (await page.evaluate(() => window.sniperAPI.getBrowserInfo())).viewVisible === false, 'store view hidden during confirmed error export');
  await page.locator('#confirmErrorExportBtn').click();
  await waitFor(async () => /測試模式：錯誤流程已截取 [1-9]\d* bytes/.test(await page.locator('#logs').innerText()), 'latest error flow chosen before newer normal flow', 10000);
  await waitFor(async () => (await page.evaluate(() => window.sniperAPI.getBrowserInfo())).viewVisible === true, 'store view restored after error export confirmation');
  console.log(JSON.stringify({ ok: true, uiResult: { errorExport: 'permanent button; centered confirmation; cancel did not invoke IPC; no history showed notice without capture; normal fallback and error-priority PNG capture verified locally, external Discord send disabled', helpDialog: 'opened and closed above embedded browser', flowchart: 'relative image loaded, content scrollable', AI: 'off by default; enabled missing-key rescue safely downgraded', actionBarVisible: true, F9BadgeContained: true, splitters: 'horizontal, vertical, and stacked resized', layouts: 'side default, stacked toggle, browser bounds updated', embeddedBrowserPreserved: true, F8: 'started queue scenario', F9: 'stopped scheduled run, prelaunch polling, collection incremental scan, and CAPTCHA pause', F10: 'collapsed and expanded without navigation' }, batchResult, failedFlow, newerNormalFlow, longCollectionTitleResult, incrementalCollectionResult, collectionScanStopResult, singleResult, soldOutResult, unscheduledPrelaunchSkipResult, missingTargetSkipResult, prelaunchResult, queueResult, oldCartItemResult, staleSoldOutCartResult, cardPrelaunchResult, prelaunchStopResult, delayedSuccessResult, navigationRecoveryResult, acceptedButNotPersistedResult, blockedButtonFallbackResult, realButtonRecoveryResult, captchaResumeResult, captchaStopResult }));
  await browser.close();
}

main().catch(async (error) => {
  console.error(error.stack || error);
  if (electronOutput) console.error(`Electron output: ${electronOutput.slice(-4000)}`);
  if (events.length) console.error(`Mock requests: ${JSON.stringify(events)}`);
  if (browser) {
    const pages = browser.contexts().flatMap((context) => context.pages());
    for (const page of pages) {
      if (page.url().startsWith('file:')) {
        try { console.error(`App log: ${(await page.locator('#logs').innerText()).slice(-4000)}`); } catch (_) {}
      }
    }
  }
  if (electron) electron.kill();
  process.exitCode = 1;
}).finally(() => {
  if (browser) browser.close().catch(() => {});
  if (server) server.close();
  if (tempProfile) {
    try { fs.rmSync(tempProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (_) {}
  }
  if (electron && electron.exitCode == null) electron.kill();
});
