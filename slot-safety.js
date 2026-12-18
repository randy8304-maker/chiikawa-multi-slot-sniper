'use strict';

const { randomBytes, createHmac } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const salt = randomBytes(32);
const digest = value => createHmac('sha256', salt).update(value).digest('hex');

const SLOT_IDS = Object.freeze(['A', 'B', 'C', 'D', 'E']);
const STORES = Object.freeze(['chiikawamarket.jp', 'chiikawa-pocket-goods-store.com', 'chiikawamogumogu.shop', 'nagano-market.jp']);

function partitionFor(id) {
  const index = SLOT_IDS.indexOf(id);
  if (index < 0) throw new Error('無效槽位');
  return index === 0 ? 'persist:chiikawa-storefront' : 'persist:chiikawa-storefront-slot-' + (index + 1);
}

function supportedStore(raw) {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && STORES.includes(merchantKey(url.origin));
  } catch { return false; }
}

function loginPage(raw) {
  try {
    const url = new URL(raw);
    return /\/(?:log[-_]?in|sign[-_]?in|customer_authentication|authentication)(?:\/|$)/i.test(url.pathname) ||
      /^(?:accounts?|login)\./i.test(url.hostname);
  } catch { return false; }
}

// Never pass an actionable cart identifier, URL or account detail to a peer or UI.
function cartEvidence(cart) {
  if (!cart || !Array.isArray(cart.items) || !Number.isSafeInteger(cart.item_count) ||
      cart.item_count < 0 || cart.items.some(i => !i.variant_id || !Number.isSafeInteger(i.quantity) || i.quantity < 1) ||
      cart.items.reduce((n, i) => n + i.quantity, 0) !== cart.item_count) return null;
  const lines = cart.items.map(i => [String(i.variant_id), i.quantity]).sort();
  const amounts = new Map();
  for (const [variant, quantity] of lines) {
    const key = digest(variant);
    amounts.set(key, (amounts.get(key) || 0) + quantity);
  }
  const token = typeof cart.token === 'string' && cart.token.split('?')[0];
  return { identity: token ? digest(token) : null, lines: digest(JSON.stringify(lines)), amounts, count: cart.item_count };
}

// Runs inside the storefront. Inspect visible form structure, never read field values.
function visibleLoginWall() {
  const visible = node => !!node && node.getBoundingClientRect().width > 0 && node.getBoundingClientRect().height > 0 && node.checkVisibility();
  return [...document.forms].some(form => visible(form.querySelector('input[type="password"]')) &&
    !form.querySelector('input[autocomplete="new-password"]') &&
    [...form.querySelectorAll('button,input[type="submit"]')].some(button => visible(button) &&
      /^(?:ログイン|サインイン|登入|登錄|log in|sign in)$/i.test((button.textContent || button.getAttribute('value') || '').trim())));
}

function shareableUrl(raw) {
  try {
    const url = new URL(raw);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password &&
      !/\/(?:carts?|checkouts?|account|login|authentication)(?:\/|$)/i.test(url.pathname) &&
      !/^(?:checkout|accounts?)\./i.test(url.hostname) && ![...url.searchParams.keys()].some(k => /cart|checkout|token|key|password|code|session/i.test(k));
  } catch { return false; }
}

function newOrderState(id) {
  return { id, partition: partitionFor(id), runId: 0, phase: 'idle', matched: 0, total: 0,
    count: null, ai: 0, pending: [], origin: '', stores: new Set(), blocked: '', isolationHolds: new Map(), writeRevisions: new Map(), atCheckout: false };
}

function recordDispatch(order, runId, plans) {
  if (!order.busy || order.runId !== runId || order.blocked) throw new Error('此任務已停止或已更換');
  const identity = plan => plan.variantId || plan.productUrl;
  const keys = new Set(order.pending.map(identity));
  for (const plan of plans) {
    const key = identity(plan);
    if (!key || keys.has(key)) throw new Error('此款已送出，請先重新核對');
    keys.add(key);
  }
  order.pending.push(...plans);
  const shop = merchantKey(order.origin);
  order.writeRevisions.set(shop, (order.writeRevisions.get(shop) || 0) + 1);
}

function settleDispatch(order, runId, cart, quantityFor, required) {
  if (order.runId !== runId || !cart || !Number.isSafeInteger(cart.itemCount) || !Array.isArray(cart.items) ||
      cart.mode === 'unavailable' || order.pending.some(p => quantityFor(cart.items, p) < required(p)))
    throw new Error('送出後仍無法確認目標品項與數量，保留待重新核對');
  order.count = cart.itemCount;
  order.pending = [];
}

function canStart(order) {
  return canRequestStart(order) && !order.pending.length && !order.blocked;
}

function canRequestStart(order) {
  return !order.clearing && !order.busy && !order.rechecking && !['login', 'manual', 'captcha'].includes(order.phase);
}

function editable(order) {
  return canStart(order) && !order.atCheckout && order.phase !== 'checkout';
}

function merchantKey(origin) {
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return STORES
      .find(root => host === root || host === 'www.' + root) || new URL(origin).origin;
  } catch { return origin; }
}

// Compare item/quantity changes without sharing raw variant or cart identifiers.
function cartChanges(before, after) {
  if (!before || !after || before.lines === after.lines) return '';
  const variants = new Set([...before.amounts.keys(), ...after.amounts.keys()]);
  const delta = [...variants].sort().map(id => [id, (after.amounts.get(id) || 0) - (before.amounts.get(id) || 0)]);
  return JSON.stringify(delta.filter(([, quantity]) => quantity !== 0));
}

// Shopify may replace an anonymous empty cart's token on its first write.
// A change of both token and contents needs an exact local receipt, not just
// a different token from the other slots. Never use this for login audits.
function expectedOwnerChange(state, prior, sample) {
  if (sample.writeRevision !== prior.writeRevision + 1) return false;
  if (state.clearing) return prior.count > 0 && sample.count === 0 && !state.pending.length;
  if (!state.busy || state.blocked || prior.count !== 0 || !state.pending.length) return false;
  const items = state.pending.map(plan => ({ variant_id:plan.variantId, quantity:plan.quantity }));
  if (cartEvidence({ items, item_count:sample.count })?.lines === sample.lines) return true;
  if (!prior.pocketUnbound || !sample.identity || state.pending.length !== 1) return false;
  const [plan] = state.pending;
  try {
    const path = new URL(plan.productUrl).pathname.replace(/\/$/, '');
    return /^\/products\/[^/]+$/i.test(path) &&
      cartEvidence({items:[{variant_id:path, quantity:plan.quantity}], item_count:sample.count})?.lines === sample.lines;
  } catch { return false; }
}

function stillUnboundEmpty(prior, sample) {
  return prior.provisionalEmpty && sample.provisionalEmpty && prior.count === 0 && sample.count === 0 &&
    prior.lines === sample.lines && prior.writeRevision === sample.writeRevision;
}

function selectCartMerchant(state, origin) {
  if (!origin) return;
  const key = merchantKey(origin);
  if (state.cartMerchant !== key) state.count = null;
  state.cartMerchant = key;
  state.stores = new Set([origin]);
  refreshCartHold(state);
}

function refreshCartHold(state) {
  const key = state.pending.length ? merchantKey(state.origin) : state.cartMerchant;
  state.blocked = state.isolationHolds.get(key)?.reason || '';
  if (state.blocked && !['login','captcha','manual'].includes(state.phase)) state.phase = 'blocked';
  else if (!state.blocked && state.phase === 'blocked') state.phase = state.pending.length ? 'pending' : 'idle';
}

function createCartGuard(peers, closedOrders = () => []) {
  const locks = new Map();
  const suspectedSync = new Map();
  function pause(group, origin, reason) {
    for (const peer of group) peer.pause(reason, origin);
    throw new Error(reason);
  }
  async function inspect(owner, origin, before = new Map(), { requireIdentity = false, confirmOwnerRotation = false, loginAudit = false, retryUnavailable = false } = {}) {
    const key = merchantKey(origin);
    const localOrigin = p => [...p.state.stores].find(site => merchantKey(site) === key);
    const group = peers().filter(localOrigin);
    if (!group.includes(owner)) throw new Error('本槽尚未開啟要核對的商店購物車。');
    if (group.length < 2 && !requireIdentity && !before.size) return new Map();
    const samples = await Promise.all(group.map(async p => {
      let timeout;
      try {
        return await Promise.race([p.probe(localOrigin(p)), new Promise(resolve => { timeout = setTimeout(resolve, key === 'chiikawa-pocket-goods-store.com' ? 10000 : 4500, null); })]);
      } catch (error) { if (error.status === 429) throw error; return null; } finally { clearTimeout(timeout); }
    }));
    const current = peers().filter(localOrigin);
    if (!current.includes(owner) || current.some(p => !group.includes(p)))
      throw new Error('同店槽位已變更，請重新核對');
    const result = new Map();
    for (const peer of current) {
      const sample = samples[group.indexOf(peer)];
      result.set(peer, sample && { ...sample, writeRevision: peer.state.writeRevisions.get(key) || 0 });
    }
    const identities = new Map();
    for (const [peer, sample] of result) {
      if (key === 'chiikawa-pocket-goods-store.com' && sample?.pocketUnbound &&
          sample.count === 0 && !sample.identity && !peer.state.pending.length) continue;
      if (!sample?.identity) {
        const reason = '槽位 ' + peer.state.id + ' 的同店購物車隔離尚未確認。請先在該槽開啟原商店購物車，完成必要登入，再重新核對。';
        if (retryUnavailable) throw Object.assign(new Error(reason), {code:'CART_EVIDENCE_UNAVAILABLE', peer:peer.state.id});
        pause([owner], origin, reason);
      }
      const other = identities.get(sample.identity);
      if (other) pause(group, origin, '槽位 ' + other.state.id + ' 與 ' + peer.state.id + ' 回傳相同購物車，可能已合車。請先分開兩槽的購物車再啟動。');
      identities.set(sample.identity, peer);
    }

    // Stable but distinct tokens do not disprove a witnessed change in a peer's lines.
    const conflict = suspectedSync.get(key);
    if (conflict && conflict.ids.every(id => identities.has(id))) {
      const involved = conflict.ids.map(id => identities.get(id));
      const lines = involved.map(p => result.get(p).lines);
      const separated = conflict.lines && lines[0] !== lines[1] &&
        lines.filter((hash, i) => hash !== conflict.lines[i]).length === 1;
      if (involved.includes(owner) && (!requireIdentity || !separated))
        pause(involved, origin, '槽位 ' + involved.map(p => p.state.id).join('、') + ' 先前出現車況連動。請核對並分開兩台購物車後按啟動。');
    }
    for (const [peer, prior] of before) {
      const successor = identities.get(prior.identity);
      if (successor && successor !== peer) {
        suspectedSync.set(key, { ids:[prior.identity, result.get(peer)?.identity].filter(Boolean) });
        pause(group, origin, '偵測到購物車識別轉移至另一槽，可能已合車。請分開各槽購物車再核對。');
      }
      const sample = result.get(peer);
      if (sample && peer !== owner && prior.lines !== sample.lines) {
        const ownerDelta = cartChanges(before.get(owner), result.get(owner));
        const peerDispatched = prior.writeRevision !== sample.writeRevision;
        // A login comparison may span another slot's entire shopping run.
        // No owner change and independent line sets provide no mirrored delta.
        const own = result.get(owner);
        if (loginAudit && !ownerDelta && sample.identity === prior.identity &&
            (peerDispatched || own.lines !== sample.lines)) continue;
        if (ownerDelta && ownerDelta === cartChanges(prior, sample) && !peerDispatched) {
          suspectedSync.set(key, { ids:[result.get(owner).identity, sample.identity], lines:[result.get(owner).lines, sample.lines] });
          pause([owner, peer], origin, '本槽與另一槽 ' + peer.state.id + ' 出現相同的品項數量變化，可能同步。請先分開兩槽購物車。');
        }
        pause([owner, peer], origin, '另一槽 ' + peer.state.id + ' 的車況在核對期間改變（' + prior.count + ' → ' + sample.count + ' 件）。請待車況穩定後按啟動，程式會重新讀取。');
      }
    }
    const previousOwner = before.get(owner), currentOwner = result.get(owner);
    if (confirmOwnerRotation && previousOwner && previousOwner.identity !== currentOwner.identity &&
        sameMembers(before, result) && [...result].every(([peer, sample]) => {
          const prior = before.get(peer);
          if (peer === owner) return prior.lines === sample.lines || expectedOwnerChange(peer.state, prior, sample);
          return stillUnboundEmpty(prior, sample) ||
            (prior.lines === sample.lines && prior.identity === sample.identity && prior.writeRevision === sample.writeRevision);
        })) {
      // Require a second stable observation before advancing the write lease.
      const confirmed = await inspect(owner, origin, result, {retryUnavailable});
      if (!sameMembers(result, confirmed) || currentOwner.lines !== confirmed.get(owner)?.lines)
        pause(group, origin, '購物車識別更換後車況仍在變動，請再按啟動執行唯讀核對。');
      return confirmed;
    }
    for (const [peer, sample] of result) {
      const prior = before.get(peer);
      if (prior && prior.identity !== sample.identity && (loginAudit || !stillUnboundEmpty(prior, sample)))
        pause(group, origin, '槽位 ' + peer.state.id + ' 的購物車識別已更換。按啟動可唯讀核對；若每次均更換，請先在該槽確認商店已建立購物車。');
    }
    return result;
  }

  function sameMembers(first, next) {
    return first.size === next.size && [...first.keys()].every(peer => next.has(peer));
  }

  function unresolvedPeer(owner, origin) {
    const key = merchantKey(origin);
    return [...peers().map(p => p.state), ...closedOrders()].find(s => s !== owner.state && s.pending.length && merchantKey(s.origin) === key);
  }
  function pendingReason(peer) {
    return '槽位 ' + peer.id + ' 已送出但尚未核對，請開啟該槽並按「唯讀重新核對」。';
  }
  async function lock(origin, signal) {
    const key = merchantKey(origin);
    while (locks.has(key)) {
      const prior = locks.get(key);
      await new Promise((resolve, reject) => {
        const abort = () => { cleanup(); reject(new Error('已取消等待購物車')); };
        const cleanup = () => { prior.delete(done); signal.removeEventListener('abort', abort); };
        const done = () => { cleanup(); resolve(); };
        if (signal.aborted) return abort();
        prior.add(done);
        signal.addEventListener('abort', abort, { once: true });
      });
    }
    signal.throwIfAborted();
    const waiting = new Set();
    locks.set(key, waiting);
    return () => {
      if (locks.get(key) !== waiting) return;
      locks.delete(key);
      for (const notify of [...waiting]) notify();
    };
  }

  // Serialize the whole read-only reconciliation against other slots' writes.
  async function reconcile(owner, origin, signal, readPending, requireIdentity = true) {
    const release = await lock(origin, signal);
    try {
      const first = await inspect(owner, origin, new Map(), { requireIdentity });
      signal.throwIfAborted();
      const cart = await readPending?.();
      signal.throwIfAborted();
      const last = await inspect(owner, origin, first, { requireIdentity });
      signal.throwIfAborted();
      if ([...last.keys()].some(peer => !first.has(peer)))
        throw new Error('核對期間新增同店槽位，請重新啟動核對。');
      if (first.get(owner)?.lines !== last.get(owner)?.lines)
        throw new Error('核對期間本槽購物車內容已變更，請待車況穩定後再啟動。');
      // Both reads have now confirmed ownership and stability. Only resolve a
      // previous mirror when its two live carts provided evidence of divergence.
      const key = merchantKey(origin), conflict = suspectedSync.get(key);
      if (conflict?.lines && conflict.ids.includes(last.get(owner)?.identity) && conflict.ids.every(id => [...last.values()].some(s => s.identity === id)))
        suspectedSync.delete(key);
      return { cart, count: last.get(owner)?.count ?? cart?.itemCount };
    } finally { release(); }
  }

  async function acquire(owner, origin, signal, { waitForEvidenceMs = 0, onWait } = {}) {
    const release = await lock(origin, signal);
    const checkPending = () => {
      const unresolved = unresolvedPeer(owner, origin);
      if (unresolved) pause([owner], origin, pendingReason(unresolved));
    };
    async function stableRead(before, options) {
      const deadline = Date.now() + waitForEvidenceMs;
      let announced = false;
      for (;;) {
        signal.throwIfAborted();
        checkPending();
        try {
          const result = await inspect(owner, origin, before, { ...options, retryUnavailable: waitForEvidenceMs > 0 });
          signal.throwIfAborted();
          return result;
        } catch (error) {
          signal.throwIfAborted();
          if (error.code !== 'CART_EVIDENCE_UNAVAILABLE') throw error;
          if (Date.now() >= deadline) pause([owner], origin, error.message);
          if (!announced) {
            onWait?.(error.peer);
            announced = true;
          }
          await delay(Math.min(450, Math.max(0, deadline - Date.now())), undefined, {signal});
        }
      }
    }
    try {
      let samples = await stableRead();
      return { release, async check() {
        const next = await stableRead(samples, {confirmOwnerRotation:true});
        if ([...next.keys()].some(peer => !samples.has(peer)))
          pause([...next.keys()], origin, '購物車操作期間新增同店槽位，請重新核對隔離狀態。');
        samples = next;
        signal.throwIfAborted();
      } };
    } catch (error) { release(); throw error; }
  }
  return { acquire, inspect, reconcile, pendingPeerReason(owner, origin) {
    const peer = unresolvedPeer(owner, origin);
    return peer ? pendingReason(peer) : '';
  } };
}

module.exports = { selectCartMerchant, refreshCartHold, SLOT_IDS, supportedStore, partitionFor, loginPage, visibleLoginWall, shareableUrl, cartEvidence, newOrderState, canStart, canRequestStart, editable, merchantKey, createCartGuard, recordDispatch, settleDispatch };
