'use strict';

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
  if (expected.variantId) return Boolean(item.variantId) && String(item.variantId) === String(expected.variantId);
  const normalized = s => String(s || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
  const title = normalized(expected.title || expected.keyword);
  if (expected.productUrl && item.href && new URL(expected.productUrl).pathname.replace(/\/$/, '') !== item.href.replace(/\/$/, '')) return false;
  return Boolean(title) && normalized(item.productTitle || item.title) === title;
}

function newCartSignal(before, after, title) {
  if (after.count != null && after.count > (before.count ?? 0)) return true;
  const normalized = s => String(s || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
  const notice = normalized(after.noticeText);
  return Boolean(notice && notice !== normalized(before.noticeText) && notice.includes(normalized(title)) &&
    /追加しました|入れました|added|已加入/.test(notice));
}

module.exports = { terminalPage, prepareStoreButton, dispatchStoreClick, requiredCartQuantity, cartItemMatchesExpected, newCartSignal };
