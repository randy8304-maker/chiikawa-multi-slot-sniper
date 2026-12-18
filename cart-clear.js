'use strict';

const { cartEvidence, merchantKey, supportedStore, visibleLoginWall, loginPage } = require('./slot-safety');
const { currentCartReference } = require('./pocket-isolation');
const { inspectStoreVerification, terminalPage } = require('./store-interaction');
const { setTimeout:delay } = require('node:timers/promises');
const { isPocketHost } = require('./pocket-cart');

function requestOptions(signal) {
  return { credentials:'include', cache:'no-store', redirect:'error',
    signal:AbortSignal.any([signal, AbortSignal.timeout(4500)]),
    headers:{ Accept:'application/json', 'Content-Type':'application/json' } };
}

async function readCart(context, signal) {
  const {session, origin, contents} = context;
  if (isPocketHost(new URL(origin).hostname)) return readPocketPage(contents, signal);
  const response = await session.fetch(origin + '/cart.js', requestOptions(signal));
  if (!response.ok) {
    const status = response.status;
    throw Error(status === 429 ? '商店限流（HTTP 429）' :
      status === 401 || status === 403 ? '商店拒絕購物車讀取（HTTP ' + status + '），請檢查登入或驗證狀態' :
        '商店購物車回讀失敗（HTTP ' + status + '）');
  }
  const cart = await response.json();
  const evidence = cartEvidence(cart);
  return evidence && { evidence, keys:cart.items.map(item => item.key) };
}

// Limit the mutation to the confirmed line keys. Never clear by sweeping an
// unverified cart or retry a write whose response was lost.
// Pocket can report zero through a generic Storefront query even when its
// original tab shows items. Use the actual cart UI, never a second tab.
function samePocketItems(actual, expected) {
  return Array.isArray(actual) && Array.isArray(expected) && actual.length === expected.length &&
    actual.every((line,i) => line.variant_id === expected[i].variant_id && line.quantity === expected[i].quantity);
}

function pocketPageAction(reference, verify, login, expected, matches) {
  if (location.origin !== 'https://chiikawa-pocket-goods-store.com' || !/^\/cart\/?$/.test(location.pathname)) return null;
  const state = verify(login);
  if (state.isCaptcha || state.loginWall) return { manual:true };
  const main = document.querySelector('main');
  if (!main || document.readyState === 'loading') return null;
  const controls = [...main.querySelectorAll('button')].filter(b => b.innerText.trim() === '削除する' && b.checkVisibility());
  const token = reference();
  if (!controls.length) return !expected && main.innerText.includes('カートに商品がありません') ?
    {token,items:[],item_count:0} : null;
  if (!token || main.innerText.includes('カートに商品がありません')) return null;
  const items = [];
  for (const button of controls) {
    if (button.disabled || button.getAttribute('aria-disabled') === 'true' || button.closest('form, [inert]')) return null;
    let row = button.parentElement;
    while (row && row !== main && !row.querySelector('a[href*="/products/"]')) row=row.parentElement;
    if (!row || row===main || row.querySelectorAll('input').length!==1) return null;
    const link = row.querySelector('a[href*="/products/"]');
    const quantity = Number(row.querySelector('input').value);
    if (link.origin!==location.origin || !/^\/products\/[a-z0-9_-]+\/?$/i.test(link.pathname) ||
        !Number.isSafeInteger(quantity) || quantity<1 || items.some(i=>i.variant_id===link.pathname.replace(/\/$/, ''))) return null;
    items.push({variant_id:link.pathname.replace(/\/$/, ''), quantity});
  }
  if (expected) {
    if (expected.token !== token || !matches(items,expected.items)) return null;
    controls[0].click();
    return {clicked:true};
  }
  return {token,items,item_count:items.reduce((sum,item)=>sum+item.quantity,0)};
}

function runPocketPage(contents, expected = null) {
  const args = [currentCartReference, inspectStoreVerification, visibleLoginWall, JSON.stringify(expected), samePocketItems];
  return contents.mainFrame.executeJavaScript('(' + pocketPageAction + ')(' + args.join(',') + ')');
}

async function readPocketPage(contents, signal) {
  const until = Date.now()+5000;
  let previous;
  do {
    signal.throwIfAborted();
    const data = await runPocketPage(contents);
    if (data?.manual) throw Error('Manual verification');
    const evidence = cartEvidence(data);
    if (evidence && previous && evidence.lines===previous.lines && evidence.identity===previous.identity) {
      return {evidence, keys:data.items.map(i=>i.variant_id), id:data.token, items:data.items};
    }
    previous=evidence;
    await delay(140,undefined,{signal});
  } while (Date.now()<until);
  return null;
}

async function removePocketLines(contents, cart, signal, current) {
  const remaining=cart.items.slice();
  while (remaining.length) {
    signal.throwIfAborted();
    if (!current()) throw Error('Changed page');
    const result=await runPocketPage(contents,{token:cart.id,items:remaining});
    if (!result?.clicked) throw Error('Changed cart');
    remaining.shift();
    const until=Date.now()+5000;
    while (true) {
      await delay(200,undefined,{signal});
      if (!current() || Date.now()>=until) throw Error('Unconfirmed');
      const now=await runPocketPage(contents);
      if (now?.manual) throw Error('Manual verification');
      if (now && samePocketItems(now.items,remaining)) break;
    }
  }
}

async function removeLines({session, origin, contents}, cart, signal, current) {
  if (isPocketHost(new URL(origin).hostname)) return removePocketLines(contents,cart,signal,current);
  const body = {updates:Object.fromEntries(cart.keys.map(key => [key, 0]))};
  const result = await session.fetch(origin + '/cart/update.js',
    {...requestOptions(signal), method:'POST', body:JSON.stringify(body)});
  if (!result.ok) throw Error('Cart update failed');
}

function available(s) {
  return !s.busy && !s.rechecking && !s.blocked && !s.pending.length && !['login','manual','captcha'].includes(s.phase);
}

async function cartPageProblem(contents, signal, budget = 500) {
  const url = contents?.getURL();
  if (!url) return '';
  if (loginPage(url)) return '商店要求人工登入';
  if (!contents.mainFrame) return '';
  const verification = '(' + inspectStoreVerification + ')(' + visibleLoginWall + ')';
  const result = await Promise.race([
    contents.mainFrame.executeJavaScript(verification).catch(() => null),
    delay(budget, null, {signal})
  ]);
  if (contents.getURL() !== url) return '';
  if (result?.isCaptcha) return '商店要求人工處理 CAPTCHA 驗證';
  if (result?.loginWall) return '商店要求人工登入';
  return result ? '' : '無法讀取商店頁驗證狀態';
}

async function prepareCartPage(owner, origin, signal, {timeout = 10000, recovery = false} = {}) {
  signal.throwIfAborted();
  const contents = owner.openCartView?.(origin) || owner.cartContext()?.contents;
  if (!contents) return {reason:'本槽商店視圖無法開啟'};
  const ownSession = contents.session;
  const run = owner.state.runId;
  const deadline = Date.now() + timeout;
  const url = origin + '/cart/';
  let failure;
  let reachedStore = false;
  const startUrl = contents.getURL();
  const existingProblem = await cartPageProblem(contents, signal);
  if (/CAPTCHA|登入/.test(existingProblem)) return {reason:existingProblem};
  signal.throwIfAborted();
  if (terminalPage(startUrl) !== 'cart' || !startUrl.startsWith(origin + '/')) {
    // Start exactly one navigation. Merchant hydration may replace it.
    contents.loadURL(url).catch(error => {
      if (!/ERR_ABORTED|navigation replaced/i.test(error.message)) failure = true;
    });
  }
  while (!signal.aborted && Date.now() < deadline && !contents.isDestroyed?.() &&
      owner.state.runId === run && contents.session === ownSession) {
    const landed = contents.getURL();
    const problem = await cartPageProblem(contents, signal, Math.min(450, Math.max(1, deadline - Date.now())));
    if (/CAPTCHA|登入/.test(problem)) return {reason:problem};
    const c = owner.cartContext(recovery);
    if (landed?.startsWith(origin + '/')) reachedStore = true;
    if (!problem && terminalPage(landed) === 'cart' && landed.startsWith(origin + '/') &&
        c?.origin === origin && c.contents === contents && c.session === ownSession) return {context:c};
    await delay(Math.min(120, Math.max(1, deadline - Date.now())), undefined, {signal});
  }
  signal.throwIfAborted();
  return {reason:failure && !reachedStore ? '開啟購物車時商店導向失敗' : '等待商店購物車就緒逾時'};
}

async function clearSlotCarts(runtimes, guard, signal, confirm, storeUrls = new Map()) {
  const plans = runtimes.map(owner => ({ owner, id:owner.state.id, run:owner.state.runId,
    eligible:available(owner.state) }));
  function current(plan) {
    const {owner, context:c} = plan;
    const now = owner.cartContext();
    return !signal.aborted && plan.eligible && available(owner.state) && owner.state.runId === plan.run &&
      now?.origin === c.origin && now.session === c.session && now.contents === c.contents &&
      now.revision === c.revision && now.endpoint === c.endpoint && !runtimes.some(p =>
        p !== owner && !available(p.state) && [...p.state.stores].some(site => merchantKey(site) === merchantKey(c.origin)));
  }
  const navigate = [];
  for (const plan of plans) {
    const {owner} = plan;
    plan.context = owner.cartContext();
    if (!plan.eligible) {
      plan.detail = owner.state.phase === 'captcha' ? '略過，請先人工處理 CAPTCHA 驗證' :
        owner.state.phase === 'login' ? '略過，請先在本槽完成登入' :
        owner.state.blocked ? '略過，本槽購物車需先執行唯讀隔離核對' : '略過，執行中或有待核對事項';
      continue;
    }
    const draft = storeUrls.get(plan.id);
    const c = plan.context;
    const displayed = c?.contents?.getURL();
    const configuredOrigin = supportedStore(draft) ? new URL(draft).origin : '';
    const origin = displayed && terminalPage(displayed) === 'checkout' ? configuredOrigin || c.origin :
      c?.origin || configuredOrigin;
    if (!origin || !supportedStore(origin)) {
      plan.detail = draft ? '略過，設定的網址不是支援的商店' : '略過，未設定商店網址';
      continue;
    }
    if (!c || displayed && (!displayed.startsWith(origin + '/') ||
        (isPocketHost(new URL(origin).hostname) && terminalPage(displayed) !== 'cart'))) {
      navigate.push({plan,origin, confirmLeave: displayed?.startsWith(origin + '/') && terminalPage(displayed) !== 'checkout'});
    }
  }
  const confirmLeave = navigate.filter(item => item.confirmLeave);
  if (confirmLeave.length && !await confirm(confirmLeave.map(({plan,origin})=>({
    id:plan.id, detail:'將在原分頁開啟 ' + merchantKey(origin) + ' 的購物車。尚不會刪除商品。'
  })), 'navigate')) return null;
  await Promise.all(navigate.map(async ({plan,origin}) => {
    if (signal.aborted || !available(plan.owner.state) || plan.owner.state.runId !== plan.run) return;
    const result = await prepareCartPage(plan.owner, origin, signal).catch(() => ({
      reason:signal.aborted ? '已取消' : '無法開啟本槽的商店購物車'
    }));
    plan.context = result.context;
    if (!result.context) plan.detail = '略過，' + result.reason;
  }));
  await Promise.all(plans.map(async plan => {
    const {owner} = plan;
    if (plan.detail) return;
    plan.detail = '略過，執行中或有待核對事項';
    if (!plan.eligible || !available(owner.state)) return;
    const c = plan.context;
    if (!c || !supportedStore(c.origin)) { plan.detail = '略過，未開啟可核對的商店'; return; }
    if (!current(plan)) return;
    const problem = await cartPageProblem(c.contents, signal).catch(() => '購物車頁讀取中斷');
    if (problem) { plan.detail = '略過，' + problem; return; }
    const label = merchantKey(c.origin);
    let cart;
    try { cart = await readCart(c, signal); }
    catch (error) {
      plan.detail = '略過，' + (error.name === 'TimeoutError' ? '購物車回讀逾時' :
        /^商店/.test(error.message) ? error.message : '商店購物車讀取中斷或回應無法解析');
      return;
    }
    if (!cart || !current(plan)) { plan.detail = label + ' 無法核對購物車'; return; }
    plan.count = cart.evidence.count;
    if (!plan.count) { plan.detail = label + ' 已是空車'; return; }
    if (!cart.evidence.identity || !cart.keys.length || new Set(cart.keys).size !== cart.keys.length ||
        cart.keys.some(key => typeof key !== 'string' || !key)) {
      plan.detail = label + ' 無法確認購物車或品項識別';
      return;
    }
    plan.detail = label + ' · 將移除全部 ' + plan.count + ' 件';
    plan.cart = cart;
  }));
  // Neither cart tokens nor line IDs cross the IPC boundary.
  const rows = () => plans.map(({id,detail}) => ({id,detail}));
  if (signal.aborted || (plans.some(p => p.cart) && !await confirm(rows()))) return null;
  for (const plan of plans) {
    if (signal.aborted) break;
    const {owner, context:c, cart} = plan;
    if (!cart) continue;
    let lease, dispatched = false;
    plan.detail = '略過，車況、頁面或槽位已變動';
    plan.count = undefined;
    try {
      if (!current(plan)) continue;
      lease = await guard.acquire(owner, c.origin, signal);
      const problem = await cartPageProblem(c.contents, signal);
      if (problem) { plan.detail = '略過，' + problem; continue; }
      const fresh = await readCart(c, signal);
      if (!fresh || fresh.evidence.identity !== cart.evidence.identity || cart.id !== fresh.id ||
          cart.evidence.lines !== fresh.evidence.lines || JSON.stringify(fresh.keys) !== JSON.stringify(cart.keys)) continue;
      await lease.check();
      if (!current(plan)) continue;
      dispatched = true;
      const key = merchantKey(c.origin);
      owner.state.writeRevisions.set(key, (owner.state.writeRevisions.get(key) || 0) + 1);
      plan.count = null;
      await removeLines(c, fresh, signal, () => current(plan));
      const after = await readCart(c, signal);
      if (!after || !current(plan) || after.evidence.count !== 0) throw Error('Unconfirmed');
      await lease.check();
      plan.detail = key + ' 已清空 ' + cart.evidence.count + ' 件，重新讀取為 0 件，請重新整理商店頁';
      plan.count = 0;
    } catch {
      plan.detail = dispatched ? '已嘗試清空，結果未確認，請手動核對，未重送' : '略過，購物車讀取或隔離核對失敗';
    } finally { lease?.release(); }
  }
  for (const p of plans) {
    if (signal.aborted && p.detail.includes('將移除')) p.detail = '已取消，未清空';
    p.owner.cartResult(p.detail, p.count);
  }
  return rows();
}

module.exports = { clearSlotCarts, prepareCartPage, pocketPageAction, readPocketPage, samePocketItems };
