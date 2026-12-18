'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { partitionFor, cartEvidence, createCartGuard, newOrderState, canStart, canRequestStart, editable, recordDispatch, settleDispatch, loginPage, shareableUrl } = require('./slot-safety');
const { storefrontEndpoint, currentCartReference, readPocketEvidence } = require('./pocket-isolation');
const { requiredCartQuantity, cartItemMatchesExpected } = require('./store-interaction');
const vm = require('node:vm');

test('each slot has a stable dedicated persistent storefront partition', () => {
  const keys = ['A','B','C','D','E'].map(partitionFor);
  assert.deepEqual(keys, ['persist:chiikawa-storefront','persist:chiikawa-storefront-slot-2','persist:chiikawa-storefront-slot-3','persist:chiikawa-storefront-slot-4','persist:chiikawa-storefront-slot-5']);
  assert.deepEqual(['A','B','C','D','E'].map(partitionFor), keys);
  assert.throws(() => partitionFor('F'));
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
  assert.equal(ref({'app:cartId':JSON.stringify(id)}),id);
  const {pocketCheckout} = require('./pocket-isolation');
  assert.ok(pocketCheckout('https://shop.chiikawa-pocket-goods-store.com/checkouts/cn/id'));
  assert.ok(pocketCheckout('https://shop.chiikawa-pocket-goods-store.com/cart/c/id'));
  assert.ok(!pocketCheckout('https://shop.chiikawa-pocket-goods-store.com.invalid/checkouts/cn/id'));
  assert.ok(!pocketCheckout('https://shop.chiikawa-pocket-goods-store.com/products/product'));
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

test('first add can rotate an empty cart only for the exact recorded variants, stable peers and a second stable read', async () => {
  const origin = 'https://chiikawamogumogu.shop';
  for (const scenario of ['first', 'wrong variant', 'wrong quantity', 'no dispatch', 'changed again', 'mirrored', 'same cart']) {
    const c = peer('C', origin, 'c'), e = peer('E', origin, 'e');
    Object.assign(c.state, { busy:true, origin, runId:1 });
    const guard = createCartGuard(() => [c,e]);
    const lease = await guard.acquire(c, origin, new AbortController().signal);
    try {
      if (scenario !== 'no dispatch') recordDispatch(c.state, 1, [{
        variantId:scenario === 'wrong variant' ? '446' : '445', quantity:scenario === 'wrong quantity' ? 2 : 1
      }]);
      if (scenario === 'mirrored') e.sample = sample('e', 1);
      let reads = 0;
      c.probe = async () => {
        reads++;
        return sample(scenario === 'same cart' ? 'e' : 'rotated', scenario === 'changed again' && reads > 1 ? 2 : 1);
      };
      if (scenario === 'first') {
        await lease.check();
        assert.equal(reads, 2);
        assert.equal(c.state.pending.length, 1);
        assert.equal(e.state.blocked, '');
      } else {
        await assert.rejects(lease.check(), /識別已更換|仍在變動|同步|合車/, scenario);
        assert.ok(c.state.blocked && e.state.blocked, scenario);
      }
    } finally { lease.release(); }
  }
});

test('Mogu first add while a cookie-less empty peer receives a new token on each GET', async () => {
  const origin = 'https://chiikawamogumogu.shop';
  const c = peer('C', origin, 'c'), e = peer('E', origin, 'e');
  const empty = token => ({ ...sample(token), provisionalEmpty:true });
  c.sample = empty('c0');
  let reads = 0;
  e.probe = async () => empty('e' + (++reads));
  Object.assign(c.state, { busy:true, origin, runId:1 });
  const guard = createCartGuard(() => [c,e]);
  const lease = await guard.acquire(c, origin, new AbortController().signal);
  try {
    recordDispatch(c.state, 1, [{ variantId:'445', quantity:1 }]);
    c.sample = sample('c-bound', 1);
    await lease.check();
    assert.equal(reads, 3);
    await lease.check();
    assert.equal(c.state.blocked + e.state.blocked, '');
  } finally { lease.release(); }
});

test('temporary empty tokens cannot excuse shared IDs, login, missing proof, a peer write or a change in quantity', async () => {
  const origin = 'https://chiikawamogumogu.shop';
  for (const scenario of ['shared','login','cookie','write','items','no proof','transfer']) {
    const c = peer('C', origin, 'c'), e = peer('E', origin, 'e');
    const guard = createCartGuard(() => [c,e]);
    e.sample.provisionalEmpty = true;
    const before = await guard.inspect(c, origin);
    e.sample = { ...sample('changed', scenario === 'items' ? 1 : 0), provisionalEmpty:scenario !== 'cookie' };
    if (scenario === 'shared') e.sample.identity = c.sample.identity;
    if (scenario === 'write') e.state.writeRevisions.set('chiikawamogumogu.shop', 1);
    if (scenario === 'no proof') e.sample = null;
    if (scenario === 'transfer') c.sample = sample('e');
    await assert.rejects(guard.inspect(c, origin, before, { loginAudit:scenario === 'login' }), /合車|識別已更換|車況|尚未確認/, scenario);
  }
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

const { clearSlotCarts } = require('./cart-clear');
function clearSubject(id, token = id) {
  const state = newOrderState(id);
  const origin = 'https://chiikawamarket.jp';
  state.stores.add(origin);
  const cart = {token, item_count:1, items:[{variant_id:445, key:'445:key', quantity:1}]};
  const context = { origin, revision:0, session:{ async fetch(url, request) {
    if (request.method === 'POST') {
      owner.writes.push([url,JSON.parse(request.body)]);
      if (owner.fail) throw Error('Response lost');
      cart.items = [];
      cart.item_count = 0;
      if (owner.rotateOnClear) cart.token += '-empty';
    }
    return {ok:true, json:async()=>cart};
  }} };
  const owner = { state, cart, context, writes:[], cartContext:()=>owner.context,
    pause(reason) {state.blocked=reason;}, probe:async()=>cartEvidence(cart),
    cartResult(message, count) {owner.result = {message,count};} };
  return owner;
}
const clear = (group, confirm = async()=>true, signal = new AbortController().signal) =>
  clearSlotCarts(group, createCartGuard(()=>group), signal, confirm);

test('clear only confirmed stable line keys and verify each independent cart, never retry uncertain writes', async () => {
  const group = ['A','B','C','D','E'].map(id=>clearSubject(id));
  group[0].state.busy=true;
  group[1].state.pending.push({variantId:'445'});
  await clear(group);
  assert.ok(group.every(p=>p.writes.length===0));
  group[0].state.busy=false;
  group[1].state.pending=[];
  assert.equal(await clear(group,async()=>false),null);
  assert.ok(group.every(p=>p.writes.length===0));
  const controller = new AbortController();
  await clear(group,async()=>{controller.abort();return true;},controller.signal);
  assert.ok(group.every(p=>p.writes.length===0));
  group[3].fail=true;
  await clear(group,async rows=>{
    assert.equal(rows.length,5);
    assert.doesNotMatch(JSON.stringify(rows), /445:key|token/);
    group[1].cart.items[0].key='different';
    group[2].context = {...group[2].context, revision:1};
    return true;
  });
  assert.deepEqual(group.map(p=>p.writes.length),[1,0,0,1,1]);
  assert.match(group[3].result.message,/未重送/);
  assert.equal(group[4].result.count,0);
  assert.deepEqual(group[4].writes[0],['https://chiikawamarket.jp/cart/update.js',{updates:{'445:key':0}}]);
});

test('confirmed empty cart token rotation does not block clearing a separate peer', async () => {
  const group = ['C','E'].map(id => clearSubject(id));
  for (const owner of group) {
    owner.state.clearing = true;
    owner.rotateOnClear = true;
  }
  await clear(group);
  assert.ok(group.every(p => p.writes.length === 1 && p.result.count === 0 && !p.state.blocked));
});

test('shared, unrecognized, or unreadable carts cannot be cleared',async()=>{
  const group=[clearSubject('A','shared'),clearSubject('D','shared')];
  await clear(group);
  assert.ok(group.every(p=>!p.writes.length && p.state.blocked));
  const e=clearSubject('E');
  e.cart.token=null;
  await clear([e]);
  e.cart.token='hello';
  e.context.origin='https://chiikawamarket.jp.invalid';
  await clear([e]);
  assert.equal(e.writes.length,0);
});

test('Pocket verifies original tab, cart and quantities on the page, and cancels before leaving checkout',async()=>{
  const owner=clearSubject('E');
  const origin='https://chiikawa-pocket-goods-store.com';
  const id='gid://shopify/Cart/example?key=secret';
  let removed=0, qty=2, challenge=false, navigations=0;
  const location=new URL(origin+'/cart/');
  const row={querySelectorAll:()=>[{}],querySelector:s=>s==='input'?{value:String(qty)}:new URL(origin+'/products/one/')};
  const button={innerText:'削除する',checkVisibility:()=>true,closest:()=>null,getAttribute:()=>null,parentElement:row,click:()=>removed++};
  const main={querySelectorAll:()=>removed?[]:[button],get innerText(){return removed?'カートに商品がありません。':'商品';}};
  const action=vm.runInNewContext('('+require('./cart-clear').pocketPageAction+')',
    {document:{querySelector:()=>main},location});
  const {samePocketItems}=require('./cart-clear');
  const run=expected=>action(()=>id,()=>({isCaptcha:challenge}),()=>false,expected,samePocketItems);
  const preview=run();
  assert.equal(preview.item_count,2);
  qty=1;
  assert.equal(run(preview),null);
  qty=2;
  challenge=true;
  assert.ok(run(preview).manual);
  challenge=false;
  assert.equal(run({...preview,token:'other'}),null);
  assert.equal(removed,0);
  const contents={getURL:()=>location.href, loadURL:async url=>{
    navigations++;
    setTimeout(()=>{location.href=url;},60);
    throw Error('First navigation replaced');
  },
    mainFrame:{executeJavaScript:async script=>{
      if (script.startsWith('(function inspectStoreVerification')) return {};
      const match=script.match(/,(null|\{"token".*\}),function samePocketItems/);
      const data=run(JSON.parse(match[1]));
      if (data?.items) data.items=data.items.map(({quantity,variant_id})=>({quantity,variant_id}));
      return data;
    }}};
  owner.state.stores=new Set([origin]);
  owner.context={origin,contents};
  location.href=origin+'/products/one/';
  assert.equal(run(preview),null);
  await clear([owner],async(rows,mode)=>{assert.equal(mode,'navigate');return false;});
  assert.equal(navigations,0);
  await clear([owner],async(rows,mode)=>{
    assert.doesNotMatch(JSON.stringify(rows),/secret|gid:/);
    if(!mode)assert.match(rows[0].detail,/2 件/);
    return true;
  });
  assert.equal(navigations,1);
  assert.equal(removed,1);
  assert.equal(owner.result.count,0);
});

test('only allow closing a specific LINE promotion, never login or verification dialogs',()=>{
  const {marketPromoClose}=require('./store-interaction');
  const origin='https://chiikawamarket.jp';
  const link={href:origin+'/pages/lineid'},close={getAttribute:()=> '閉じる'};
  let input=false;
  const dialog={querySelector:s=>s==='a'?link:input,querySelectorAll:()=>[close]};
  const doc={querySelectorAll:()=>[{shadowRoot:{querySelector:()=>dialog}}]};
  assert.equal(marketPromoClose(doc,origin),close);
  assert.equal(marketPromoClose(doc,'https://nagano-market.jp'),null);
  input=true;
  assert.equal(marketPromoClose(doc,origin),null);
  input=false;
  link.href=origin+'/account/login';
  assert.equal(marketPromoClose(doc,origin),null);
});

test('a rate-limited peer read interrupts the current cart operation without marking peers as merged', async () => {
  const a = peer('A','store','a'), b = peer('B','store','b');
  const guard = createCartGuard(() => [a,b]);
  b.probe = async () => { throw Object.assign(new Error('HTTP 429'), {status:429}); };
  await assert.rejects(guard.acquire(a,'store',new AbortController().signal),{status:429});
  assert.equal(a.state.blocked + b.state.blocked,'');
  b.probe = async () => b.sample;
  const lease = await guard.acquire(a,'store',new AbortController().signal);
  lease.release();
});

test('clear opens the configured merchant in the existing blank slot and waits before confirming removal', async () => {
  const owner = clearSubject('B');
  const store = owner.context.origin;
  const existing = owner.context;
  owner.context = null;
  let url = 'about:blank', loaded = false;
  const contents = {
    session:existing.session,
    getURL:()=>url,
    async loadURL(target) {
      assert.equal(target,store + '/cart/');
      setTimeout(() => {
        loaded = true;
        url = target;
        owner.context = {...existing, contents};
      },60);
    },
    mainFrame:{executeJavaScript:async()=>({})}
  };
  owner.openCartView = target => { assert.equal(target,store); return contents; };
  const options = new Map([['B',store + '/collections/test']]);
  await clearSlotCarts([owner],createCartGuard(()=>[owner]),new AbortController().signal,async rows=>{
    assert.equal(loaded,true);
    assert.match(rows[0].detail,/將移除全部 1 件/);
    assert.equal(owner.writes.length,0);
    return true;
  }, options);
  assert.equal(owner.writes.length,1);
  assert.equal(owner.result.count,0);
});

test('cart preparation reports CAPTCHA, login and page timeout separately without writes', async () => {
  const {prepareCartPage} = require('./cart-clear');
  const origin = 'https://chiikawamarket.jp';
  for (const [kind,reason] of [['captcha',/CAPTCHA/],['login',/人工登入/],['timeout',/逾時/]]) {
    const owner = clearSubject('B');
    let url = 'about:blank';
    const contents = {getURL:()=>url, loadURL:async target=>{ url = kind==='login' ? origin+'/account/login' : target; },
      mainFrame:{executeJavaScript:async()=>({isCaptcha:kind==='captcha' && url !== 'about:blank'})}};
    owner.openCartView = () => contents;
    owner.context = null;
    const result = await prepareCartPage(owner,origin,new AbortController().signal,{timeout:45});
    assert.match(result.reason,reason);
    assert.equal(owner.writes.length,0);
  }
});

test('cart holds follow the current merchant and return on revisit without discarding uncertain writes', () => {
  const {selectCartMerchant} = require('./slot-safety');
  const a = newOrderState('B'), one = 'https://chiikawamarket.jp', two = 'https://chiikawamogumogu.shop';
  a.isolationHolds.set('chiikawamarket.jp',{origin:one,reason:'核對本舖'});
  selectCartMerchant(a,one);
  assert.equal(a.phase,'blocked');
  selectCartMerchant(a,two);
  assert.deepEqual([...a.stores],[two]);
  assert.equal(a.blocked,'');
  selectCartMerchant(a,one);
  assert.equal(a.blocked,'核對本舖');
  a.pending.push({variantId:'10'});
  a.origin = one;
  selectCartMerchant(a,two);
  assert.equal(a.pending.length,1);
  assert.equal(a.blocked,'核對本舖');
});

test('unreadable peer stops this operation without freezing idle peers, and can be reconciled', async () => {
  const a = peer('A','one','a'), b = peer('B','one','b'), c = peer('C','one','c');
  a.sample = null;
  const guard = createCartGuard(()=>[a,b,c]);
  const signal = new AbortController().signal;
  await assert.rejects(guard.acquire(b,'one',signal),/槽位 A/);
  assert.match(b.state.blocked,/槽位 A/);
  assert.equal(a.state.blocked + c.state.blocked,'');
  a.sample = sample('a');
  assert.equal((await guard.reconcile(b,'one',signal)).count,0);
});

test('Pocket allows only positively checked empty startup carts and verifies first real cart before another writer', async () => {
  const origin = 'https://chiikawa-pocket-goods-store.com';
  const a = peer('A',origin,'a'), b = peer('B',origin,'b');
  const empty = {...cartEvidence({items:[],item_count:0}),pocketUnbound:true};
  a.sample = b.sample = empty;
  Object.assign(a.state,{busy:true,origin,runId:1});
  const guard = createCartGuard(() => [a,b]);
  const signal = new AbortController().signal;
  const lease = await guard.acquire(a,origin,signal);
  try {
    recordDispatch(a.state,1,[{productUrl:origin+'/products/fixture/',quantity:1}]);
    // No verified cart after dispatch yet. A blank or unreadable page cannot
    // be treated as a successfully bound cart.
    b.sample = null;
    a.sample = cartEvidence({token:'a',items:[{variant_id:'/products/fixture',quantity:1}],item_count:1});
    await assert.rejects(lease.check(),/槽位 B/);
    a.state.blocked = '';
    b.sample = empty;
    await lease.check();
    b.sample = a.sample;
    await assert.rejects(lease.check(),/相同購物車/);
  } finally { lease.release(); }
});

test('Pocket waits for a sibling checkout read and resumes the same lease without setting a hold', async () => {
  const origin = 'https://chiikawa-pocket-goods-store.com';
  const c = peer('C',origin,'c'), d = peer('D',origin,'d');
  let samples = 0;
  c.probe = async () => ++samples <= 2 ? null : c.sample;
  const waits = [];
  const guard = createCartGuard(() => [c,d]);
  const lease = await guard.acquire(d,origin,new AbortController().signal,
    {waitForEvidenceMs:1600,onWait:id=>waits.push(id)});
  assert.deepEqual(waits,['C']);
  assert.equal(d.state.blocked,'');
  assert.equal(c.state.blocked,'');
  try {
    c.probe = async () => ++samples === 4 ? null : d.sample;
    await assert.rejects(lease.check(),/回傳相同購物車/);
    assert.ok(c.state.blocked && d.state.blocked);
  } finally { lease.release(); }
});

test('stopping a Pocket wait during an unreadable checkout releases its lease', async () => {
  const origin = 'https://chiikawa-pocket-goods-store.com';
  const c = peer('C',origin,'c'), d = peer('D',origin,'d');
  c.sample = null;
  const guard = createCartGuard(() => [c,d]);
  const stop = new AbortController();
  await assert.rejects(guard.acquire(d,origin,stop.signal,
    {waitForEvidenceMs:1600,onWait:()=>stop.abort()}), {name:'AbortError'});
  assert.equal(d.state.blocked,'');
  c.sample = sample('c');
  const lease = await guard.acquire(d,origin,new AbortController().signal);
  lease.release();
});
