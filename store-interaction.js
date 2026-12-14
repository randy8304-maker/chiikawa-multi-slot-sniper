'use strict';

const { sameProductTitle } = require('./product-match');

function terminalPage(rawUrl) {
  try {
    const { hostname, pathname } = new URL(rawUrl);
    if (/^(checkout|checkouts)\./i.test(hostname) || /\/(checkouts?|cart\/c)(\/|$)/i.test(pathname) && !/\/products?\//i.test(pathname)) return 'checkout';
    if (/^\/(?:[a-z]{2}(?:-[a-z]+)?\/)?cart\/?$/i.test(pathname)) return 'cart';
  } catch { /* No storefront document yet. */ }
  return '';
}

// Executed in the top storefront document. DOM rectangles and hit tests use
// CSS pixels. Only the point sent to WebContents uses view-local DIPs.
async function prepareStoreButton(button, zoom, auxiliary = false) {
  const blocked = { ok: false, reason: '加購按鈕不在可操作區域、已停用或被遮住，沒有送出商品' };
  if (!button || button.ownerDocument !== document || !Number.isFinite(zoom) || zoom <= 0) return blocked;
  button.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  button.focus({ preventScroll: true });
  const painted = () => new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), 500);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve(true);
    }));
  });
  if (!await painted()) return blocked;
  const hits = point => {
    if (!button.isConnected || button.matches(':disabled,[aria-disabled="true"]') || button.closest('[inert]')) return false;
    const x = point.x / zoom, y = point.y / zoom;
    let hit = document.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const child = hit.shadowRoot.elementFromPoint(x, y);
      if (!child || child === hit) break;
      hit = child;
    }
    for (let el = hit; el; el = el.parentElement || el.getRootNode()?.host) if (el === button) return true;
    return false;
  };
  const rect = button.getBoundingClientRect();
  const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
  const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
  if (right <= left || bottom <= top) return blocked;
  for (const fy of [0.5, 0.15, 0.85]) {
    for (const fx of [0.5, 0.15, 0.85]) {
      const point = { x: Math.round((left + (right - left) * fx) * zoom), y: Math.round((top + (bottom - top) * fy) * zoom) };
      if (!hits(point)) continue;
      if (auxiliary) {
        button.click();
        return { ok: true };
      }
      window.__sniperCheckAddPoint = async () => {
        delete window.__sniperCheckAddPoint;
        return await painted() && hits(point);
      };
      return { ok: true, point };
    }
  }
  return blocked;
}

async function dispatchStoreClick(contents, target, url, zoom, stopped) {
  if (!target.ok) return target;
  const valid = () => !stopped() && !contents.isDestroyed() && !contents.isLoadingMainFrame() &&
    contents.getURL() === url && !terminalPage(url) && contents.getZoomFactor() === zoom;
  const cancelled = { ok: false, reason: '頁面、縮放或按鈕位置已改變，沒有送出商品' };
  if (!valid()) return cancelled;
  contents.sendInputEvent({ type: 'mouseMove', ...target.point });
  const hit = await contents.executeJavaScript('window.__sniperCheckAddPoint?.()').catch(() => false);
  if (!hit || !valid()) return cancelled;
  contents.sendInputEvent({ type: 'mouseDown', ...target.point, button: 'left', clickCount: 1 });
  contents.sendInputEvent({ type: 'mouseUp', ...target.point, button: 'left', clickCount: 1 });
  return { ...target, submitMode: 'native-click' };
}

function requiredCartQuantity(plan) {
  // An existing matching variant is deliberately kept at its original quantity.
  return plan.baselineQuantity > 0 ? 1 : plan.quantity;
}

function cartItemMatchesExpected(item, expected) {
  if (expected.variantId && String(item.variantId || '') !== String(expected.variantId)) return false;
  if (expected.productUrl && item.href && new URL(expected.productUrl).pathname.replace(/\/$/, '') !== item.href.replace(/\/$/, '')) return false;
  return sameProductTitle(item.productTitle || item.title, expected.title || expected.keyword);
}

function newCartSignal(before, after, title) {
  if (after.count != null && after.count > (before.count ?? 0)) return true;
  const name = title?.trim();
  if (!name) return false;
  const messages = [name + 'を追加しました', name + 'をカートに追加しました', name + 'をカートに入れました',
    name + ' added to cart', '已加入購物車：' + name];
  return (after.notices || []).some(({ text, titles }) => {
    if (before.notices?.some(previous => previous.text === text)) return false;
    return messages.includes(text) || (/追加しました|入れました|added|已加入/i.test(text) &&
      titles.some(candidate => sameProductTitle(candidate, name)));
  });
}

// Electron's loadURL waits for subresources. Only a committed main document
// from this navigation can make its DOM ready for the next storefront check.
async function loadStoreDocument(contents, url, stopped) {
  let timer, onReady;
  let committed = false;
  const onCommit = () => { committed = true; };
  contents.on('did-navigate', onCommit);
  const dom = new Promise((resolve, reject) => {
    onReady = () => { if (committed) resolve(); };
    contents.on('dom-ready', onReady);
    const deadline = Date.now() + 30000;
    timer = setInterval(() => {
      if (stopped() || contents.isDestroyed() || Date.now() >= deadline) reject(new Error('商店頁載入已停止或逾時。'));
    }, 150);
  });
  try {
    await Promise.race([contents.loadURL(url), dom]);
  } finally {
    clearInterval(timer);
    contents.removeListener('dom-ready', onReady);
    contents.removeListener('did-navigate', onCommit);
  }
}

module.exports = { loadStoreDocument, terminalPage, prepareStoreButton, dispatchStoreClick, requiredCartQuantity, cartItemMatchesExpected, newCartSignal };
