'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { partitionFor, cartEvidence, createCartGuard, newOrderState, canStart, canRequestStart, editable, recordDispatch, settleDispatch, loginPage, shareableUrl } = require('./slot-safety');
const { storefrontEndpoint, currentCartReference, readPocketEvidence } = require('./pocket-isolation');
const { requiredCartQuantity, cartItemMatchesExpected } = require('./store-interaction');
const vm = require('node:vm');

test('each slot has a stable dedicated persistent storefront partition', () => {
  const keys = ['A','B','C'].map(partitionFor);
  assert.deepEqual(keys, ['persist:chiikawa-storefront','persist:chiikawa-storefront-slot-2','persist:chiikawa-storefront-slot-3']);
  assert.deepEqual(['A','B','C'].map(partitionFor), keys);
  assert.throws(() => partitionFor('D'));
});

const shops = ['chiikawamarket.jp', 'chiikawa-pocket-goods-store.com', 'chiikawamogumogu.shop', 'nagano-market.jp'];
const sample = (token, qty = 0) => cartEvidence({ token, item_count: qty, items: qty ? [{ variant_id: '445', quantity: qty }] : [] });
function peer(id, origin, token) {
  const state = newOrderState(id);
  state.stores.add(origin);
  return { state, sample: sample(token), async probe() { return this.sample; }, pause(reason) { state.blocked = reason; } };
}

for (const host of shops) test(host + ': separate carts, shared identity, unconfirmed cart, cross-slot mutation', async () => {
  const origin = 'https://' + host;
  const a = peer('A', origin, 'alpha?key=secret'), b = peer('B', origin, 'beta');
  const other = peer('C', 'https://other.invalid', 'gamma');
  const guard = createCartGuard(() => [a,b,other]);
  const before = await guard.inspect(a, origin);
  assert.equal(before.size, 2);
  assert.ok(!JSON.stringify([...before.values()]).includes('secret'));
  b.sample = sample('beta', 1);
  await assert.rejects(guard.inspect(a, origin, before), /另一槽/);
  b.sample = sample('alpha?key=another');
  await assert.rejects(guard.inspect(a, origin), /合車/);
  b.sample = null;
  await assert.rejects(guard.inspect(a, origin), /尚未確認/);
  assert.ok(a.state.blocked && b.state.blocked && !other.state.blocked);
});

test('same-store checkout/write lease serializes contenders, F9 cancels wait, independent origin progresses', async () => {
  const a = peer('A','one','alpha'), b = peer('B','one','beta'), c = peer('C','two','gamma');
  const guard = createCartGuard(() => [a,b,c]);
  const first = await guard.acquire(a, 'one', new AbortController().signal);
  const cancelled = new AbortController();
  const blocked = guard.acquire(b, 'one', cancelled.signal);
  cancelled.abort(); await assert.rejects(blocked);
  const parallel = await guard.acquire(c, 'two', new AbortController().signal);
  parallel.release(); first.release();
  (await guard.acquire(b, 'one', new AbortController().signal)).release();
});

test('stale run, duplicate POST and uncertain or wrong-variant rereads cannot clear the pending line', () => {
  const a = newOrderState('A'), b = newOrderState('B');
  a.busy = true; a.runId = 2;
  const p = { title: 'マスコット（ちいかわ）', variantId: '1', quantity: 2 };
  const count = (rows, plan) => rows.filter(i => cartItemMatchesExpected(i, plan)).reduce((n,i) => n+i.quantity,0);
  assert.throws(() => recordDispatch(a, 1, [p]));
  recordDispatch(a, 2, [p]); assert.throws(() => recordDispatch(a, 2, [p]));
  assert.equal(b.pending.length, 0);
  const row = { title: p.title, variantId: '1', quantity: 2 };
  const settle = (epoch, rows) => settleDispatch(a,epoch,{ mode:'ajax', itemCount:2, items:rows },count,requiredCartQuantity);
  assert.throws(() => settle(1,[row]));
  assert.throws(() => settle(2,[{ ...row, variantId: '2' }]));
  assert.throws(() => settle(2,[{ ...row, quantity: 1 }]));
  assert.throws(() => settleDispatch(a,2,{mode:'unavailable',items:[],itemCount:null},count,requiredCartQuantity));
  assert.equal(a.pending.length,1);
  settle(2,[row]); assert.deepEqual(a.pending,[]);
});

test('private links and protected slots are excluded from setting copies', () => {
  for (const phase of ['login','checkout','manual','captcha']) assert.equal(editable({phase,pending:[]}), false);
  const ended = { ...newOrderState('B'), phase:'checkout', atCheckout:true };
  assert.ok(canStart(ended));
  assert.equal(editable(ended), false);
  for (const lock of [{busy:true},{pending:[{}]},{blocked:'車況未明'},{phase:'login'},{phase:'captcha'}]) {
    assert.equal(canStart({...ended,...lock}), false);
  }
  for (const path of ['/checkout/key','/cart/c/key','/account/login','/products/1?cartId=key']) assert.equal(shareableUrl('https://example.com'+path),false);
  assert.equal(shareableUrl('https://nagano-market.jp/collections/all'),true);
  assert.equal(loginPage('https://accounts.example.org/authorize'),true);
});

test('Pocket only uses its own observed Storefront API with current, unambiguous cart reference', async () => {
  assert.equal(storefrontEndpoint('https://elsewhere.invalid/api/2026-10/graphql.json'),null);
  const endpoint = 'https://chiikawa-pocket-goods-store.myshopify.com/api/2026-10/graphql.json';
  const id = 'gid://shopify/Cart/abc?key=private';
  function ref(values) { return vm.runInNewContext('('+currentCartReference+')()', {localStorage:{getItem:k=>values[k]}}); }
  assert.equal(ref({cartId:id}),id);
  assert.equal(ref({cartId:id,cart_id:'gid://shopify/Cart/different'}),null);
  const contents = {getURL:()=> 'https://chiikawa-pocket-goods-store.com/cart/',mainFrame:{executeJavaScript:async()=>id},
    session:{fetch:async (url,opts)=>{assert.equal(url,endpoint); assert.doesNotMatch(opts.body,/mutation/);
      return {ok:true,json:async()=>({data:{cart:{id,totalQuantity:0,lines:{pageInfo:{hasNextPage:false},nodes:[]}}}})};}}};
  assert.equal((await readPocketEvidence(contents,endpoint)).count,0);
  contents.mainFrame.executeJavaScript=async()=>null;
  assert.equal(await readPocketEvidence(contents,endpoint),null);
  assert.equal(cartEvidence({item_count:0}),null);
});

test('blocked B/C are eligible for a recovery start; stable independent carts pass fresh read-only evidence', async () => {
  const origin = 'https://chiikawamarket.jp';
  const b = peer('B', origin, 'before'), c = peer('C', origin, 'independent');
  const guard = createCartGuard(() => [b, c]);
  const before = await guard.inspect(b, origin);
  b.sample = sample('after');
  await assert.rejects(guard.inspect(b, origin, before), /識別已更換/);
  for (const p of [b,c]) {
    assert.equal(canRequestStart(p.state), true);
    assert.equal(editable(p.state), false);
    assert.equal(canRequestStart({...p.state, rechecking:true}), false);
  }
  let reads = 0;
  for (const p of [b,c]) p.probe = async () => { reads++; return p.sample; };
  assert.equal((await guard.reconcile(b, origin, new AbortController().signal)).count, 0);
  assert.equal(reads, 4);
  assert.equal(c.state.runId, 0);
});

test('readonly recovery permits a sibling closing, rejects new participants, unstable identities and unreadable carts', async () => {
  const origin = 'one', b = peer('B', origin, 'b'), c = peer('C', origin, 'c');
  let group = [b,c];
  const guard = createCartGuard(() => group);
  const verify = during => guard.reconcile(b, origin, new AbortController().signal, during);
  await assert.rejects(verify(() => { c.sample = sample('other'); }), /識別已更換/);
  await assert.rejects(verify(() => { b.sample = sample('b', 1); }), /本槽購物車內容已變更/);
  assert.equal((await verify(() => { group = [b]; })).count, 1);
  await assert.rejects(verify(() => { group = [b,c]; }), /新增同店槽位/);
  group = [b];
  b.sample = null;
  await assert.rejects(verify(), /尚未確認/);
  await assert.rejects(guard.reconcile(c, origin, new AbortController().signal), /尚未開啟/);
});

test('duplicate or transferred cart IDs and peer line changes cannot be cleared by pressing start repeatedly', async () => {
  for (const conflict of ['duplicate','transfer','sync']) {
    const b = peer('B','one','b'), c = peer('C','one','c');
    const guard = createCartGuard(() => [b,c]);
    const before = await guard.inspect(b,'one');
    if (conflict === 'duplicate') c.sample = sample('b');
    if (conflict === 'transfer') { c.sample = sample('b'); b.sample = sample('d'); }
    if (conflict === 'sync') { b.sample = sample('new',1); c.sample = sample('c',1); }
    const retry = () => guard.reconcile(b, 'one', new AbortController().signal);
    await assert.rejects(guard.inspect(b,'one',before), /合車|同步/);
    await assert.rejects(retry(), /合車|連動/);
    await assert.rejects(retry(), /合車|連動/);
    c.sample = sample('independent');
    await retry();
  }
});

test('F9 cancels waiting/active read-only recovery; unresolved peer is identified without clearing its pending plans', async () => {
  const b = peer('B','one','b'), c = peer('C','one','c');
  const guard = createCartGuard(() => [b,c]);
  const held = await guard.acquire(c,'one',new AbortController().signal);
  const cancel = new AbortController();
  const recovery = guard.reconcile(b,'one',cancel.signal,()=>assert.fail('started after F9'));
  cancel.abort(); await assert.rejects(recovery); held.release();
  const active = new AbortController();
  await assert.rejects(guard.reconcile(b,'one',active.signal,()=>active.abort()));
  c.state.origin = 'one'; c.state.pending.push({variantId:'42'});
  assert.match(guard.pendingPeerReason(b, 'one'), /槽位 C/);
  assert.equal(guard.pendingPeerReason(c, 'one'), '');
  assert.equal(c.state.pending.length, 1);
});

test('a write lease can adopt a stable owner-only rotation with identical lines, but not a rotating peer', async () => {
  const b = peer('B','one','b'), c = peer('C','one','c');
  const guard = createCartGuard(() => [b,c]);
  const lease = await guard.acquire(b, 'one', new AbortController().signal);
  try {
    let reads = 0;
    b.probe = async () => { reads++; return b.sample; };
    b.sample = sample('new');
    await lease.check();
    assert.equal(reads, 2);
    assert.equal(b.state.blocked, '');
    c.sample = sample('changed');
    await assert.rejects(lease.check(), /識別已更換/);
  } finally { lease.release(); }
});

test('one slot with pending lines can still verify its cart page when the store exposes no token', async () => {
  const b = peer('B', 'one', null);
  b.sample = null;
  const guard = createCartGuard(() => [b]);
  const result = await guard.reconcile(b, 'one', new AbortController().signal, () => ({itemCount:2}), false);
  assert.equal(result.count, 2);
});

test('a standalone peer change does not pin three slots to unchanged cart IDs', async () => {
  const a = peer('A','one','a'), b = peer('B','one','b'), c = peer('C','one','c');
  const guard = createCartGuard(() => [a,b,c]);
  const baseline = await guard.inspect(b, 'one');
  a.sample = sample('a', 1);
  await assert.rejects(guard.inspect(b, 'one', baseline), /唯讀|重新讀取/);
  assert.equal(c.state.blocked, '');
  assert.equal((await guard.reconcile(b, 'one', new AbortController().signal)).count, 0);
  assert.equal((await guard.reconcile(a, 'one', new AbortController().signal)).count, 1);
  a.state.blocked = ''; // Runtime clears its own hold after successful reconciliation.
  a.state.origin = 'one'; a.state.busy = true;
  const loginBaseline = await guard.inspect(c, 'one');
  recordDispatch(a.state, 0, [{variantId:'445',quantity:1}]);
  a.sample = sample('a', 2);
  await guard.inspect(c, 'one', loginBaseline, {loginAudit:true});
  assert.equal(c.state.blocked, '');
});

test('a witnessed mirror requires separation; two stable divergent reads can confirm the original IDs', async () => {
  const a = peer('A','one','a'), b = peer('B','one','b');
  const guard = createCartGuard(() => [a,b]);
  const before = await guard.inspect(a,'one');
  a.sample = sample('a',1); b.sample = sample('b',1);
  await assert.rejects(guard.inspect(a,'one',before), /同步/);
  const recover = () => guard.reconcile(a,'one',new AbortController().signal);
  await assert.rejects(recover(), /連動/);
  a.sample = sample('a',2);
  await recover();
  (await guard.acquire(a,'one',new AbortController().signal)).release();
});

test('closing a pending slot still blocks writes for its merchant until reopened and verified', async () => {
  const a = peer('A','https://chiikawamarket.jp','a');
  const b = newOrderState('B');
  b.origin = 'https://www.chiikawamarket.jp';
  b.pending.push({variantId:'445', quantity:1});
  const guard = createCartGuard(() => [a], () => [b]);
  await assert.rejects(guard.acquire(a,'https://chiikawamarket.jp',new AbortController().signal), /槽位 B/);
  assert.equal(b.pending.length, 1);
});
