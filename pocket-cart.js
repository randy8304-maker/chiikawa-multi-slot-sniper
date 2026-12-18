'use strict';

const { sameProductTitle } = require('./product-match');

const STORE = 'chiikawa-pocket-goods-store.com';
const API = 'chiikawa-pocket-goods-store.myshopify.com';

function isPocketHost(host) {
  return host === STORE || host.endsWith('.' + STORE);
}

function addMutation(request) {
  const url = new URL(request.url);
  if (request.method !== 'POST' || url.origin !== 'https://' + API || !/^\/api\/[^/]+\/graphql\.json$/.test(url.pathname)) return null;
  try {
    const { query, variables } = JSON.parse(request.postData);
    const operation = /\bmutation\s+(cartCreate|cartLinesAdd)\b/.exec(query)?.[1];
    const lines = operation === 'cartCreate' ? variables?.input?.lines : variables?.lines;
    return operation && Array.isArray(lines) && lines.length ? operation : null;
  } catch { return null; }
}

function mutationOutcome(operation, status, reply, plan) {
  if (status !== 200) return { error: operation + ' HTTP ' + status };
  const result = reply?.data?.[operation];
  if (reply?.errors?.length || result?.userErrors?.length) return { error: operation + ' HTTP 200，商店回報加購錯誤' };
  const item = result?.cart?.lines?.nodes?.find(line => {
    const product = line.merchandise?.product;
    return sameProductTitle(product?.title, plan.title) && product.handle === new URL(plan.productUrl).pathname.split('/')[2] &&
      Number(line.quantity) >= plan.quantity;
  });
  return item ? { signal: operation + ' HTTP 200，目標品項 ×' + item.quantity } : {};
}

// Listen only during the single native click. Read response bodies solely for
// this storefront's cart mutations, never log request payloads or cart tokens.
async function observeAddNetwork(contents, plan) {
  const debuggerClient = contents.debugger;
  const pending = new Map();
  const monitor = { outcome: {}, close() {} };
  if (debuggerClient.isAttached()) return monitor;
  try { debuggerClient.attach(); } catch { return monitor; }
  let active = true;
  async function message(_event, method, params) {
    try {
      const id = params.requestId;
      if (method === 'Network.requestWillBeSent' && ['Fetch', 'XHR'].includes(params.type)) {
        const operation = addMutation(params.request);
        if (operation) pending.set(id, { operation });
        return;
      }
      const entry = pending.get(id);
      if (!entry) return;
      if (method === 'Network.responseReceived') entry.status = params.response.status;
      if (method === 'Network.loadingFailed') {
        pending.delete(id);
        monitor.outcome = { error: entry.operation + ' 連線未完成' };
      }
      if (method !== 'Network.loadingFinished') return;
      pending.delete(id);
      if (entry.status !== 200) {
        monitor.outcome = mutationOutcome(entry.operation, entry.status, null, plan);
        return;
      }
      const { body, base64Encoded } = await debuggerClient.sendCommand('Network.getResponseBody', { requestId: id });
      if (active) monitor.outcome = mutationOutcome(entry.operation, entry.status,
        JSON.parse(base64Encoded ? Buffer.from(body, 'base64').toString() : body), plan);
    } catch { /* Document replaced or response unavailable. Use DOM/cart verification. */ }
  }
  monitor.close = () => {
    if (!active) return;
    active = false;
    debuggerClient.removeListener('message', message);
    if (!contents.isDestroyed() && debuggerClient.isAttached()) debuggerClient.detach();
  };
  debuggerClient.on('message', message);
  try { await debuggerClient.sendCommand('Network.enable'); } catch { monitor.close(); }
  return monitor;
}

// Runs in the storefront document. Count only visible controls. A permanent
// header cart link is not the success dialog's newly displayed "view cart".
function readFeedback() {
  const visible = el => el.checkVisibility() && el.getBoundingClientRect().width > 0;
  const links = Array.from(document.querySelectorAll('a[href]')).filter(el =>
    el.origin === location.origin && /^\/cart\/?$/.test(el.pathname) && visible(el));
  const badge = links.find(el => /^カート/.test(el.getAttribute('aria-label') || ''));
  const countText = badge && (badge.innerText + ' ' + badge.getAttribute('aria-label')).match(/\d+/);
  const notice = Array.from(document.querySelectorAll('[role="dialog"],[role="alert"],[role="status"],[aria-live]'))
    .some(el => visible(el) && /カートに(?:追加しました|入れました)/.test(el.innerText));
  return { notice, viewCart: links.some(el => /^カートを見る$/.test(el.innerText.trim())),
    count: countText ? Number(countText[0]) : null };
}

function newFeedback(before, after) {
  if (after.notice && !before.notice) return '商店顯示「カートに追加しました」';
  if (after.viewCart && !before.viewCart) return '商店顯示「カートを見る」';
  if (after.count != null && after.count > (before.count ?? 0)) return '商店購物車數量變為 ' + after.count;
  return '';
}

// Only dismiss the store's documented image / install dialog, never a challenge.
async function dismissProductDialog(zoom, activate) {
  const dialogs = document.querySelectorAll('[role="dialog"],[aria-modal="true"]');
  for (const dialog of dialogs) {
    if (!dialog.checkVisibility() || !/ホーム画面への追加|商品画像|画像を拡大/.test(dialog.getAttribute('aria-label') || '')) continue;
    const close = dialog.querySelector('[aria-label="モーダルを閉じる"]');
    if (close && (await activate(close, zoom, true)).ok) {
      await new Promise(resolve => setTimeout(resolve, 180));
      return true;
    }
  }
  return false;
}

// Re-read the live control during hydration. Preparing a point never sends the add.
async function prepareAddTarget(findButton, validProduct, validQuantity, preparePoint, timeoutMs = 1200) {
  const deadline = Date.now() + timeoutMs;
  let issue;
  do {
    issue = undefined;
    if (!validProduct()) return { ok: false, reason: '商品頁完整名稱或網址已改變，已取消點擊' };
    const button = findButton();
    if (button && validQuantity(button)) {
      const stillMatches = () => validProduct() && findButton() === button && validQuantity(button);
      const target = await preparePoint(button, stillMatches);
      if (stillMatches()) {
        if (target.ok) return target;
        issue = target.issue;
      }
    }
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, 80));
  } while (Date.now() <= deadline);
  return { ok: false, issue, reason: '加購按鈕、遮擋狀態或件數未穩定，沒有送出商品' };
}

function matchingQuantity(items, plan) {
  const path = new URL(plan.productUrl).pathname.replace(/\/$/, '');
  return items.filter(item => item.href?.replace(/\/$/, '') === path && sameProductTitle(item.title, plan.title))
    .reduce((sum, item) => sum + Number(item.quantity || 0), 0);
}

module.exports = { isPocketHost, observeAddNetwork, readFeedback, newFeedback, dismissProductDialog, prepareAddTarget,
  addMutation, mutationOutcome, matchingQuantity };
