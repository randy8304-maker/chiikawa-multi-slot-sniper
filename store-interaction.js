'use strict';

const { sameProductTitle } = require('./product-match');
const { isNaganoMarketHost, isNaganoMarketCartPage, isNaganoMarketTermsCheckbox, isNaganoMarketCheckoutControl } = require('./nagano-market');

function inspectStoreVerification(loginWallVisible) {
  const title = document.title || '';
  const url = location.href;
  const text = (document.body?.innerText || '').slice(0, 12000);
  const haystack = (title + '\n' + url + '\n' + text).normalize('NFKC').toLocaleLowerCase();
  const hasChallengeToken = Array.from(document.querySelectorAll('textarea[name="g-recaptcha-response"],textarea[name="h-captcha-response"],input[name="cf-turnstile-response"]'))
    .some((field) => String(field.value || '').trim().length >= 20);
  const providerFrame = Array.from(document.querySelectorAll('iframe[src]')).some((frame) => /recaptcha|hcaptcha|turnstile|challenge-platform/i.test(frame.src || ''));
  const widget = Boolean(document.querySelector('.g-recaptcha,[data-sitekey],.h-captcha,[data-hcaptcha-widget-id],.cf-turnstile,[data-turnstile-sitekey]'));
  const challengeText = /captcha.{0,50}(?:solve|解決|解いて|続行|continue)|(?:solve|解決).{0,50}captcha|verify.{0,40}(?:human|人間)|human.{0,30}verification|私は人間|私はロボットではありません|人間であることを確認|画像認証|驗證碼|驗證您是人類/i.test(haystack);
  const challengeRoute = /captcha|challenge|verify-human|checkpoint/i.test(new URL(url).pathname + ' ' + new URL(url).hostname);
  const browserVerification = /^verify your browser[.!…]?$/i.test(title.trim());
  const isCaptcha = browserVerification || !hasChallengeToken && (challengeText || providerFrame || widget || challengeRoute);
  return { isCaptcha, loginWall: !isCaptcha && loginWallVisible(), title, url, excerpt: isCaptcha ? text.slice(0, 180) : '' };
}

function terminalPage(rawUrl) {
  try {
    const { hostname, pathname } = new URL(rawUrl);
    if (/^(checkout|checkouts)\./i.test(hostname) || /\/(checkouts?|cart\/c)(\/|$)/i.test(pathname) && !/\/products?\//i.test(pathname)) return 'checkout';
    if (/^\/(?:[a-z]{2}(?:-[a-z]+)?\/)?cart\/?$/i.test(pathname)) return 'cart';
  } catch { /* No storefront document yet. */ }
  return '';
}

function checkoutCardRoute(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return '';
    if (url.origin === 'https://shop.app' && /^\/checkout(?:\/|$)/.test(url.pathname)) return 'shop-pay';
    if (require('./pocket-isolation').pocketCheckout(url.href)) return 'native';
    if (require('./slot-safety').supportedStore(url.href) &&
        /^\/(?:[a-z]{2}(?:-[a-z]{2,4})?\/)?checkouts?\/[^/]+/i.test(url.pathname)) return 'native';
  } catch { /* No checkout document. */ }
  return '';
}

function nativeCheckoutIdentity(rawUrl) {
  if (checkoutCardRoute(rawUrl) !== 'native') return '';
  const {origin, pathname} = new URL(rawUrl);
  const path = pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]{2,4})?\/)?(?:checkouts?|cart\/c)\/(.+)$/i);
  if (!path) return '';
  const parts = path[1].split('/').filter(Boolean);
  if (parts.length > 1 && /^[a-z]{2}(?:-[a-z]{2,4})?$/i.test(parts[0])) parts.shift();
  return parts[0] ? origin + '/' + parts[0] : '';
}

function pciCardField(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.origin !== 'https://checkout.pci.shopifyinc.com' || url.username || url.password) return '';
    const kind = /\/(number|expiry|name)(?:-(?:ltr|rtl))?\.html$/i.exec(url.pathname)?.[1]?.toLowerCase();
    return kind === 'name' ? 'cardholder' : kind || '';
  } catch { return ''; }
}

function confirmedCheckoutCardFields(previous, latest, writes) {
  let filled = 0, preserved = 0;
  for (const [kind, status] of latest) {
    if (previous.get(kind) !== status) continue;
    if (status === 'matching' && writes.has(kind)) filled++;
    else if (status === 'matching' || status === 'preserved') preserved++;
  }
  return {filled, preserved};
}

function checkoutCardVisibility(expectedUrl) {
  if (location.href !== expectedUrl) return null;
  const visible = node => !node.closest('[hidden],[inert],[aria-hidden="true"]') &&
    node.getClientRects().length > 0 && node.checkVisibility({checkVisibilityCSS:true,checkOpacity:true});
  // Leave visible challenges and modal prompts untouched. Fields below the
  // fold are okay, but hidden or superseded PCI frames are not.
  if ([...document.querySelectorAll('dialog[open],[role="dialog"][aria-modal="true"]')].some(visible)) return null;
  return [...document.querySelectorAll('iframe[src]')].filter(visible).map(frame => frame.src);
}

// This function runs in the exact checkout document or PCI frame selected by
// the main process. Return a status only and leave prefilled fields alone.
function applyCheckoutCardField(expectedUrl, kind, value, pci, deadline, write) {
  if (location.href !== expectedUrl || Date.now() >= deadline) return '';
  const normalize = text => (text || '').normalize('NFKC').trim().replace(/\s+/g, ' ');
  const classify = field => {
    const autocomplete = normalize(field.autocomplete).toLowerCase().split(' ').at(-1);
    const labels = [...(field.labels || [])].map(label => label.textContent);
    const named = (field.getAttribute('aria-labelledby') || '').split(/\s+/)
      .map(id => document.getElementById(id)?.textContent).filter(Boolean);
    const hints = [...labels, ...named, field.getAttribute('aria-label'), field.placeholder]
      .map(text => normalize(text).replace(/\s*[*＊]$/, ''));
    const identity = (field.id + ' ' + field.name).toLowerCase();
    if (autocomplete === 'cc-csc' || /cvv|cvc|security.?code|verification.?value|cc.?csc/i.test(identity) ||
        hints.some(hint => /セキュリティ\s*コード|暗証番号|security\s*code|\b(?:cvv|cvc|csc)\b/i.test(hint))) return 'protected';
    const matches = new Set();
    if (autocomplete === 'cc-number' || hints.some(h => /^(?:カード番号|クレジットカード番号|card number)[*＊]?$/i.test(h))) matches.add('number');
    if (autocomplete === 'cc-exp' || hints.some(h => /^(?:有効期限(?:\s*\(月\s*\/\s*年\))?|expiration date(?:\s*\(mm\s*\/\s*yy\))?|mm\s*\/\s*yy)[*＊]?$/i.test(h))) matches.add('expiry');
    if (autocomplete === 'cc-name' || hints.some(h => /^(?:カード(?:の)?名義人(?:氏名)?|カード名義|name on card|cardholder name)[*＊]?$/i.test(h))) matches.add('cardholder');
    if (autocomplete.startsWith('cc-') && matches.size === 0) return 'protected';
    return matches.size === 1 ? [...matches][0] : matches.size > 1 || (autocomplete && !['on','off'].includes(autocomplete)) ? 'protected' : '';
  };

  const fields = [...document.querySelectorAll('input')].filter(field =>
    ['text','tel'].includes(field.type) && !field.matches(':disabled,[readonly]') &&
    !field.closest('[inert],[hidden],[aria-hidden="true"]') &&
    field.checkVisibility({checkVisibilityCSS:true,checkOpacity:true}) && field.getClientRects().length > 0);
  const identified = fields.filter(field => classify(field) === kind);
  const field = identified.length === 1 ? identified[0] :
    pci && fields.length === 1 && classify(fields[0]) === '' ? fields[0] : null;
  if (!field) return '';
  const comparable = v => kind === 'cardholder' ? v : v.replace(/[\s/-]/g, '');
  if (field.value.trim()) return comparable(field.value) === comparable(value) ? 'matching' : 'preserved';
  if (!write) return 'empty';
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(field, value);
  field.dispatchEvent(new InputEvent('input', {bubbles:true, inputType:'insertText', data:value}));
  field.dispatchEvent(new Event('change', {bubbles:true}));
  return 'dispatched';
}

// Executed in the top storefront document. DOM rectangles and hit tests use
// CSS pixels. Only the point sent to WebContents uses view-local DIPs.
async function prepareStoreButton(button, zoom, auxiliary = false, background = false, beforeClick = null, consentBox = null, alignment = 'center') {
  const blocked = { ok: false, issue: 'not-reachable', reason: '加購按鈕不在可操作區域、已停用或被遮住，沒有送出商品' };
  if (!button || button.ownerDocument !== document || !Number.isFinite(zoom) || zoom <= 0) return blocked;
  button.scrollIntoView({ block: alignment, inline: 'center', behavior: 'instant' });
  button.focus({ preventScroll: true });
  const painted = () => new Promise(resolve => {
    if (background) {
      // Chromium can suspend animation frames for a parked view. Require two
      // stable layout samples; the same shadow-DOM hit test still precedes dispatch.
      const before = button.getBoundingClientRect();
      setTimeout(() => {
        const after = button.getBoundingClientRect();
        resolve(button.isConnected && ['x', 'y', 'width', 'height'].every(key => after[key] === before[key]));
      }, 32);
      return;
    }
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
    if (consentBox) {
      const control = hit?.closest('a,button,input,select,textarea,[role="button"],[role="checkbox"]');
      if (control && control !== consentBox && control !== button) return false;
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
      if (auxiliary === 'checkout') {
        window.__sniperEnterCheckout = () => {
          if (!hits(point) || !beforeClick()) return false;
          button.click();
          return true;
        };
        return { ok: true };
      }
      if (auxiliary) {
        if (beforeClick && !beforeClick()) return blocked;
        button.click();
        return { ok: true };
      }
      const guardName = consentBox ? '__sniperCheckConsentPoint' : '__sniperCheckAddPoint';
      window[guardName] = async () => {
        delete window[guardName];
        return await painted() && hits(point) && (!beforeClick || beforeClick());
      };
      if (!consentBox) {
        window.__sniperActivatePocketAdd = (expectedUrl, expires) => {
          delete window.__sniperActivatePocketAdd;
          delete window[guardName];
          if (Date.now() >= expires || location.href !== expectedUrl ||
              location.origin !== 'https://chiikawa-pocket-goods-store.com' ||
              !location.pathname.startsWith('/products/') || !hits(point) || (beforeClick && !beforeClick())) return false;
          button.click();
          return true;
        };
      }
      return { ok:true, point };
    }
  }
  return blocked;
}

// Only the alignment comes from AI. Resolve a unique, enabled add control and
// repeat the same local checks immediately before Electron's native click.
async function prepareRecoveredAddPoint(plan, alignment, zoom, background, prepare, notices, verification) {
  const failed = {ok:false, reason:'無法唯一核對可操作的加購按鈕，請手動確認。'};
  if (!['start','end','center'].includes(alignment) || !plan.pointAttempt) return failed;
  function locate() {
    if (location.href !== plan.url || !/^\/(?:[a-z]{2}\/)?products?\/[^/]+\/?$/.test(location.pathname)) return null;
    const page = verification();
    if (page.isCaptcha || page.loginWall) return null;
    const root = document.querySelector('main, [role="main"]');
    if (!root || root.querySelector('h1')?.textContent.trim() !== plan.title.trim()) return null;
    const fieldsNow = notices('product');
    if (fieldsNow.some(field => !field.checked) || plan.consentKeys.some(key => !fieldsNow.some(field => field.key === key))) return null;
    const controls = [...root.querySelectorAll('button,input[type=submit]')].filter(el => {
      const label = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim();
      return el.checkVisibility() && /^(カートに入れる|カートに追加|add to cart|add to bag|加入購物車)$/i.test(label);
    });
    if (controls.length !== 1) return null;
    const button = controls[0], form = button.form;
    if (button.__sniperAddAttempt !== plan.pointAttempt) return null;
    if (form) {
      const action = new URL(button.getAttribute('formaction') || form.action, location.href);
      if (action.origin !== location.origin || !/\/cart\/add(?:\.js)?\/?$/.test(action.pathname)) return null;
    } else if (location.hostname !== 'chiikawa-pocket-goods-store.com') return null;
    if (plan.variant && form?.querySelector('[name=id]')?.value !== plan.variant) return null;
    const fields = (form || root).querySelectorAll('[name=quantity], input[type=number], input[inputmode=numeric]');
    if ((!fields.length && plan.quantity !== 1) || [...fields].some(el => el.value !== String(plan.quantity))) return null;
    return button;
  }
  const button = locate();
  if (!button) return failed;
  return prepare(button, zoom, false, background, () => locate() === button, null, alignment);
}

async function dispatchStoreClick(contents, target, url, zoom, stopped, onDispatch, consent = false, pocket = false) {
  if (!target.ok) return target;
  const valid = () => !stopped() && !contents.isDestroyed() && !contents.isLoadingMainFrame() &&
    contents.getURL() === url && (!terminalPage(url) || (consent && terminalPage(url) === 'cart')) && contents.getZoomFactor() === zoom;
  const cancelled = { ok: false, reason: '頁面、縮放或按鈕位置已改變，沒有送出商品' };
  if (!valid()) return cancelled;
  if (pocket && !consent) {
    // Activate the already validated product button inside its bound view.
    // Mouse events sent to a parked WebContents can be dropped silently.
    const code = 'window.__sniperActivatePocketAdd?.(' + JSON.stringify(url) + ',' + (Date.now() + 600) + ')';
    onDispatch?.();
    const activated = await contents.mainFrame.executeJavaScript(code).catch(() => false);
    return activated ? {...target, submitMode:'scoped-button'} :
      {ok:false, reason:'口袋商店按鈕未回報觸發，請唯讀核對。本次不會重送。'};
  }
  contents.sendInputEvent({ type: 'mouseMove', ...target.point });
  const hit = consent ? await contents.mainFrame.executeJavaScript('window.__sniperCheckConsentPoint?.()').catch(() => false) :
    await contents.executeJavaScript('window.__sniperCheckAddPoint?.()').catch(() => false);
  if (!hit || !valid()) return cancelled;
  onDispatch?.();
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

function storefrontProductTitle() {
  const heading = document.querySelector('main h1,[role="main"] h1') || document.querySelector('h1,[itemprop="name"]');
  return (heading?.textContent || document.querySelector('meta[property="og:title"]')?.content || document.title).trim();
}

function readConsentFields(mode, siteTerms = () => false) {
  const product = mode === 'product';
  const root = product ? document.querySelector('main,[role="main"]') || document.body : document;
  const selector = 'input[type="checkbox"],[role="checkbox"][aria-checked]';
  const fields = [];
  const excluded = 'nav,footer[role="contentinfo"],[hidden],[inert],[aria-hidden="true"],form[action*="/account"],form[action*="/contact"]' +
    (product ? ',aside,footer,product-recommendations,.product-recommendations,[data-product-recommendations],.product-card' : '');
  const visible = el => el && el.checkVisibility({ checkOpacity:true, checkVisibilityCSS:true }) && el.getClientRects().length > 0;
  function collect(scope) {
    for (const box of scope.querySelectorAll(selector)) {
      const native = box.matches('input[type="checkbox"]');
      if (box.parentElement?.closest(excluded) || scope.host?.closest(excluded) || box.closest('[inert]')) continue;
      if (!native && (box.closest('a,button:not([type="button"])') || box.matches('input') || box.querySelector(selector))) continue;
      const labels = Array.from(box.labels || []).filter(el => el.control === box);
      const referred = attr => (box.getAttribute(attr) || '').split(/\s+/).map(id => box.getRootNode().getElementById(id)?.textContent || '').join(' ').trim();
      const caption = box.getAttribute('aria-label')?.trim() || referred('aria-labelledby') ||
        labels.map(el => el.textContent.trim()).join(' ') || (!native && box.textContent.trim()) || '';
      const parent = box.parentElement;
      const nearby = parent?.querySelectorAll(selector).length === 1 ? parent.innerText?.trim() || '' : '';
      const label = caption || (nearby.length <= 240 ? nearby : '');
      const group = box.closest('fieldset,[role="group"]')?.querySelector('legend')?.textContent || '';
      const context = [label, group, referred('aria-describedby'), box.getAttribute('aria-description'), box.name, box.id].join(' ');
      if (/不同意|同意し(?:ない|ません)|disagree|(?:do not|don['’]t) (?:agree|accept)|newsletter|marketing|メルマガ|メールマガジン|配信希望|メール配信|訂閱/i.test(context)) continue;
      const agreement = /同意|了承|承諾|確認し|確認済|読みました|已確認|agree|acknowledge|accept|consent/i.test(context);
      const policy = /規約|條款|条款|プライバシー|隱私|隐私|terms|privacy|policy|agreement/i.test(context) ||
        (product && /注意事項|注意点|購入条件|商品説明|ご注意|購買須知|購物須知|product notice|purchase conditions/i.test(context));
      const explicit = /^[□☐☑✓✔\s]*(?:同意しました|同意する|同意します|同意|I agree|I accept)[。!！]?$/iu.test(label);
      const productForm = box.closest('form[action*="/cart/add"]') || box.form?.getAttribute('action')?.includes('/cart/add');
      if (!(policy && agreement) && !(explicit && (!product || productForm)) && !siteTerms(box.id, label)) continue;
      const surfaces = [...labels, box].filter(visible);
      if (!surfaces.length && !visible(parent)) continue;
      fields.push({ key: box.id || box.name || label, box, surfaces,
        checked: native ? box.checked && !box.indeterminate : box.getAttribute('aria-checked') === 'true' });
    }
    for (const el of scope.querySelectorAll('*')) if (el.shadowRoot && !el.closest(excluded)) collect(el.shadowRoot);
  }
  if (root) collect(root);
  return fields;
}

// The Japanese storefront presents a LINE promotion inside a zero-sized
// shadow host. Only dismiss its dedicated close button, never a login form.
function marketPromoClose(doc, origin) {
  if (origin !== 'https://chiikawamarket.jp') return null;
  for (const host of doc.querySelectorAll('body > div')) {
    const dialog = host.shadowRoot?.querySelector('[role="dialog"]');
    if (!dialog || dialog.querySelector('iframe,form,input') ||
        dialog.querySelector('a')?.href !== origin + '/pages/lineid') continue;
    const buttons = dialog.querySelectorAll('button');
    if (buttons.length === 1 && buttons[0].getAttribute('aria-label') === '閉じる') return buttons[0];
  }
  return null;
}

function consentDocumentTools(url, title) {
  const cart = title === undefined;
  return `
    const samePage = () => location.href === ${JSON.stringify(url)} ${cart ? '' : '&& (' + storefrontProductTitle.toString() + ')() === ' + JSON.stringify(title)};
    const isNaganoMarketHost = ${isNaganoMarketHost.toString()};
    const isNaganoMarketTermsCheckbox = ${isNaganoMarketTermsCheckbox.toString()};
    const fields = () => (${readConsentFields.toString()})(${JSON.stringify(cart ? 'cart' : 'product')},
      (id, label) => ${cart} && isNaganoMarketTermsCheckbox(location.hostname, location.pathname, id, label));
    const confirmed = ${cartTermsConfirmed.toString()};`;
}

function cartTermsConfirmed(fields, expected) {
  if (fields.some(field => !field.checked)) return false;
  // Preserve multiplicity if equivalent controls appear in more than one cart section.
  const remaining = fields.map(field => field.key);
  return expected.every(key => {
    const index = remaining.indexOf(key);
    if (index < 0) return false;
    remaining.splice(index, 1);
    return true;
  });
}

function includeConsentKeys(expected, observed) {
  const remaining = expected.slice();
  const merged = expected.slice();
  for (const key of observed) {
    const index = remaining.indexOf(key);
    if (index < 0) merged.push(key);
    else remaining.splice(index, 1);
  }
  return merged;
}

async function confirmStoreConsents(contents, {url, title, expected = [], rereadFirst = false, deadline = Date.now() + 4000}, active, allowNative = () => true) {
  const tools = consentDocumentTools(url, title);
  const sent = new Map();
  let previousReady = false;
  let promoDismissed = false;
  let reason = '條款欄位尚未回讀';
  let attempt = 0;
  const current = () => active() && !contents.isDestroyed() && contents.getURL() === url &&
    (title === undefined ? terminalPage(url) === 'cart' : !terminalPage(url));
  do {
    if (!current()) return {ok:false, reason:'頁面已切換或流程已停止'};
    const zoom = contents.getZoomFactor();
    const result = await contents.mainFrame.executeJavaScript(`(async () => {
      ${tools}
      if (!samePage()) return {stale:true};
      const promo = ${marketPromoClose.toString()};
      const close = ${title !== undefined} && promo(document, location.origin);
      if (close) {
        const valid = () => samePage() && close.isConnected && close === promo(document, location.origin);
        const hit = !${promoDismissed} && await (${prepareStoreButton.toString()})(close, ${zoom}, true, true, valid);
        return {dismissed:hit?.ok, reason:'等待 LINE 宣傳視窗關閉'};
      }
      const live = fields();
      const expected = ${JSON.stringify(expected)};
      if (confirmed(live, expected)) return {ready:true, keys:live.map(f => f.key)};
      if (${rereadFirst && attempt < 2}) return {keys:live.map(f => f.key), reason:'等待重繪後的條款狀態'};
      const sent = new Map(${JSON.stringify([...sent])});
      for (const [index, field] of live.entries()) {
        if (field.checked) continue;
        const occurrence = live.slice(0,index).filter(f => f.key === field.key).length;
        const key = JSON.stringify([field.key, occurrence]);
        const previous = sent.get(key);
        if (previous && (previous.native || !${allowNative()} || Date.now() - previous.at < 2200)) continue;
        const canClick = () => samePage() && field.box.isConnected &&
          !field.box.matches(':disabled,[aria-disabled="true"]') &&
          !(field.box.matches('input') ? field.box.checked && !field.box.indeterminate : field.box.getAttribute('aria-checked') === 'true');
        if (!canClick()) return {reason:'條款欄位仍停用', keys:live.map(f => f.key)};
        for (const surface of field.surfaces) {
          const point = await (${prepareStoreButton.toString()})(surface, ${zoom}, !previous, true, canClick,
            field.box, ${JSON.stringify(['center','start','end'][attempt % 3])});
          if (point.ok) return {point:previous ? point : null, activated:!previous, key, keys:live.map(f => f.key)};
        }
        return {reason:'條款欄位或關聯標籤尚未能命中', keys:live.map(f => f.key)};
      }
      return {reason:live.length ? '已點選條款，尚未回讀到已勾選狀態' : '條款正在重繪，尚未回讀到原欄位'};
    })()`);
    if (result.dismissed) promoDismissed = true;
    if (result.stale || !current()) return {ok:false, reason:'頁面或商品名稱已變更'};
    const known = expected.length;
    if (result.keys) expected = includeConsentKeys(expected, result.keys);
    if (result.ready && previousReady && known === expected.length) return {ok:true, expected};
    previousReady = !!result.ready;
    if (result.activated) {
      sent.set(result.key, {at:Date.now(), native:false});
      reason = '已點選條款，尚未回讀到已勾選狀態';
    } else if (result.point && allowNative()) {
      const clicked = await dispatchStoreClick(contents, result.point, url, zoom, () => !current(), undefined, true);
      if (clicked.ok) sent.set(result.key, {at:Date.now(), native:true});
      reason = clicked.ok ? '已點選條款，尚未回讀到已勾選狀態' : '條款位置已變動';
    } else if (result.reason) reason = result.reason;
    attempt++;
    await new Promise(resolve => setTimeout(resolve, 90));
  } while (Date.now() < deadline);
  return {ok:false, reason};
}

async function waitForConsentedProduct({product, expected, active, inspect, reconfirm, wait, onDelay}) {
  const start = Date.now();
  const deadline = start + 10000;
  let rechecked = false;
  let reportedDelay = false;
  let reason = '商品頁尚未就緒';
  let buttonOnly = false;
  function guard() {
    if (!active()) throw new Error('頁面或流程已切換，未送出此品項。');
  }
  do {
    guard();
    let fresh;
    buttonOnly = false;
    try {
      fresh = await inspect();
    } catch (error) {
      guard();
      if (!['BUTTON_NOT_READY', 'PAGE_NOT_READY'].includes(error.code)) throw error;
      reason = error.code === 'BUTTON_NOT_READY' ? '尚未讀到可用的加購按鈕' : '商品頁尚未就緒';
    }
    guard();
    if (fresh) {
      if (fresh.url !== product.url || fresh.title !== product.title ||
          (product.variantId && fresh.variantId && product.variantId !== fresh.variantId)) {
        throw new Error('商品頁或款式已變更，未送出此品項。');
      }
      expected = includeConsentKeys(expected, fresh.notices.map(field => field.key));
      if (!cartTermsConfirmed(fresh.notices, expected)) {
        reason = '商品頁更新後尚未確認原注意事項';
        if (!rechecked) {
          rechecked = true;
          const result = await reconfirm(expected, deadline);
          guard();
          if (!result.ok) throw Object.assign(new Error('商品注意事項重新核對失敗：' + result.reason + '，未送出此品項。'), {code:'NOTICE_UNCONFIRMED'});
          expected = result.expected;
        }
      } else if (fresh.needsManualSelection || (product.variantId && !fresh.variantId)) {
        reason = '商品款式尚未就緒';
      } else if (fresh.buttonText && !fresh.buttonDisabled) {
        return fresh;
      } else {
        buttonOnly = true;
        reason = fresh.buttonText ? '商品注意事項已勾選，但加購按鈕仍停用' : '商品注意事項已勾選，但尚未讀到加購按鈕';
      }
    }
    if (!reportedDelay && Date.now() - start >= 2000) {
      reportedDelay = true;
      onDelay(reason);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    if (!await wait(Math.min(reportedDelay ? 350 : 150, remaining))) throw new Error('已停止，未送出此品項。');
  } while (Date.now() <= deadline);
  throw Object.assign(new Error(reason + '；回讀逾時，未送出此品項。'), {code:'NOTICE_UNCONFIRMED', buttonOnly, expected});
}

async function advanceCartToCheckout(contents, active, onConfirmed, allowNative) {
  if (!contents) return { ok: false, reason: '商店視窗已關閉' };
  const cartUrl = new URL(contents.getURL());
  const guard = () => {
    if (!active() || contents.isDestroyed() || contents.getURL() !== cartUrl.href || terminalPage(cartUrl.href) !== 'cart') throw new Error('購物車頁面或流程已切換，停止操作');
  };
  guard();
  const naganoCartRoute = isNaganoMarketCartPage(cartUrl.hostname, cartUrl.pathname, '購物車');
  const cartTools = consentDocumentTools(cartUrl.href);
  let consent = await confirmStoreConsents(contents, {url:cartUrl.href}, active, allowNative);
  if (!consent.ok) return consent;
  guard();
  const attempt = alignment => {
    guard();
    return contents.mainFrame.executeJavaScript(`(async () => {
      ${cartTools}
      const activate = ${prepareStoreButton.toString()};
      const ready = () => samePage() && confirmed(fields(), ${JSON.stringify(consent.expected)});
      delete window.__sniperEnterCheckout;
      const live = fields();
      if (!confirmed(live, ${JSON.stringify(consent.expected)})) return {
        ok:false, recheck:live.map(f => f.key), reason:'購物車條款尚未回讀為已勾選'
      };
      const zoom = ${contents.getZoomFactor()};
      const isNaganoMarketCheckoutControl = ${isNaganoMarketCheckoutControl.toString()};
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      };
      const selectors = 'button[name="checkout"],input[name="checkout"],button[data-testid*="checkout" i],a[href*="/checkout" i],form[action*="/checkout" i] button[type="submit"],form[action*="/checkout" i] input[type="submit"]';
      const controls = Array.from(document.querySelectorAll(selectors)).filter(visible);
      if (${naganoCartRoute}) {
        controls.push(...Array.from(document.querySelectorAll('button#checkout,input#checkout,button[name="checkout"],input[name="checkout"]')).filter(visible));
      }
      const textMatch = Array.from(document.querySelectorAll('button,[role="button"],a')).filter(visible).filter((el) => /^(レジに進む|レジへ進む|チェックアウト|ご購入手続きへ|購入手続きへ|ご注文手続きへ|checkout|結帳|前往結帳)$/i.test((el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim()));
      const pocketGuestCheckout = location.hostname.toLowerCase().endsWith('chiikawa-pocket-goods-store.com')
        ? Array.from(document.querySelectorAll('button,[role="button"],a')).filter(visible).filter((el) => /^ゲスト購入する(?:$|\\s|※)/i.test((el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim()))
        : [];
      const pocketCartPurchase = location.hostname.toLowerCase().endsWith('chiikawa-pocket-goods-store.com') && /\\/cart\\/?$/i.test(location.pathname)
        ? Array.from(document.querySelectorAll('button,[role="button"],a')).filter(visible).filter((el) => /^購入する$/i.test((el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim()))
        : [];
      const naganoCheckout = ${naganoCartRoute}
        ? Array.from(document.querySelectorAll('button,input[type="submit"],[role="button"]')).filter(visible).filter((el) =>
            isNaganoMarketCheckoutControl(location.hostname, location.pathname, el.id, el.name, (el.innerText || el.value || el.getAttribute('aria-label') || '').trim()))
        : [];
      const candidates = [...new Set([...textMatch, ...pocketGuestCheckout, ...pocketCartPurchase, ...naganoCheckout, ...controls])];
      const enabled = el => !el.matches(':disabled,[aria-disabled="true"]') && !el.closest('[inert]');
      const safeEntry = el => enabled(el) && !/今すぐ支払|支払いを確定|注文を確定|pay now|place order|確認付款|送出訂單/i.test(el.innerText || el.value || el.getAttribute('aria-label') || '');
      const identity = el => [el.getAttribute('name'), el.getAttribute('href'), el.formAction, el.form?.action,
        (el.innerText || el.value || el.getAttribute('aria-label') || '').trim()].join('|');
      for (const control of candidates.filter(safeEntry)) {
        const entry = identity(control);
        const stillReady = () => ready() && safeEntry(control) && control.isConnected && identity(control) === entry;
        if ((await activate(control, zoom, 'checkout', true, stillReady, null, ${JSON.stringify(alignment)})).ok) {
          return {prepared:true, label:(control.innerText || control.value || control.getAttribute('aria-label') || '前往結帳').trim()};
        }
      }
      return {ok:false, reason:candidates.some(safeEntry) ? '結帳入口尚未能命中，請檢查是否有彈窗遮擋' :
        candidates.length ? '結帳按鈕仍未啟用或還有必填項目' : '找不到明確的結帳按鈕'};
    })()`);
  };
  const deadline = Date.now() + 4000;
  let result, pass = 0, rechecked = false;
  do {
    const zoom = contents.getZoomFactor();
    result = await attempt(['center','end','start'][pass++ % 3]);
    guard();
    if (result.recheck && !rechecked) {
      rechecked = true;
      consent = await confirmStoreConsents(contents, {url:cartUrl.href,
        expected:includeConsentKeys(consent.expected, result.recheck), rereadFirst:true, deadline}, active, allowNative);
      if (!consent.ok) return consent;
      continue;
    }
    if (result.prepared && !contents.isLoadingMainFrame() && contents.getZoomFactor() === zoom) {
      // Consume the prepared entry once. Retry only a proven pre-click miss.
      const clicked = await contents.mainFrame.executeJavaScript(`(() => {
        const enter = window.__sniperEnterCheckout;
        delete window.__sniperEnterCheckout;
        return location.href === ${JSON.stringify(cartUrl.href)} && enter?.() === true;
      })()`);
      if (clicked) {
        if (consent.expected.length) onConfirmed?.();
        return {ok:true, label:result.label};
      }
      result = {ok:false, reason:'結帳入口或條款已在點擊前重新繪製'};
    }
    if (result.prepared) result = {ok:false, reason:'頁面或縮放正在變動，尚未點擊結帳入口'};
    await new Promise(resolve => setTimeout(resolve, 120));
  } while (Date.now() < deadline);
  return result;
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

module.exports = { checkoutCardRoute, nativeCheckoutIdentity, pciCardField, applyCheckoutCardField, checkoutCardVisibility, confirmedCheckoutCardFields, marketPromoClose, inspectStoreVerification, prepareRecoveredAddPoint, advanceCartToCheckout, cartTermsConfirmed, includeConsentKeys, readConsentFields, storefrontProductTitle, confirmStoreConsents, waitForConsentedProduct, loadStoreDocument, terminalPage, prepareStoreButton, dispatchStoreClick, requiredCartQuantity, cartItemMatchesExpected, newCartSignal };
