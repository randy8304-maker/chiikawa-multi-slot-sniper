'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { addMutation, mutationOutcome, newFeedback, matchingQuantity, prepareAddTarget } = require('./pocket-cart');

const plan = { title: 'ステッカー（サンタさん）', productUrl: 'https://chiikawa-pocket-goods-store.com/products/santa/', quantity: 1 };
const graphql = 'https://chiikawa-pocket-goods-store.myshopify.com/api/2026-10/graphql.json';

test('only line-bearing Pocket Storefront mutations are observed', () => {
  const request = (query, variables) => ({ method: 'POST', url: graphql, postData: JSON.stringify({ query, variables }) });
  const add = request('mutation cartLinesAdd($lines:...)', { lines: [{ quantity: 1 }] });
  assert.equal(addMutation(add), 'cartLinesAdd');
  assert.equal(addMutation({ ...add, url: 'https://other.example/graphql.json' }), null);
  assert.equal(addMutation(request('query cart', {})), null);
  assert.equal(addMutation(request('mutation cartCreate', { input: {} })), null);
  assert.equal(addMutation(request('mutation cartCreate', { input: { lines: [{ quantity: 1 }] } })), 'cartCreate');
});

test('mutation receipt requires HTTP success, no GraphQL errors and the requested cart line', () => {
  const product = { handle: 'santa', title: 'ステッカー(サンタさん)' };
  const result = { cart: { lines: { nodes: [{ quantity: 1, merchandise: { product } }] } }, userErrors: [] };
  const outcome = (status, extra = {}) => mutationOutcome('cartLinesAdd', status, { data: { cartLinesAdd: result }, ...extra }, plan);
  assert.deepEqual(outcome(200), {});
  product.title = plan.title;
  assert.ok(outcome(200).signal);
  assert.ok(outcome(422).error);
  assert.ok(outcome(200, { errors: [{}] }).error);
  result.userErrors.push({ code: 'INVALID' });
  assert.ok(outcome(200).error);
  result.userErrors = [];
  product.handle = 'another';
  assert.deepEqual(outcome(200), {});
});

test('stale DOM feedback and unchanged counts do not acknowledge a click', () => {
  const before = { notice: false, viewCart: false, count: 1 };
  for (const after of [{ notice: true }, { viewCart: true }, { count: 2 }]) {
    const state = { ...before, ...after };
    assert.ok(newFeedback(before, state));
    assert.equal(newFeedback(state, state), '');
  }
});

test('cart verification checks exact product path, full title and quantity', () => {
  const item = { href: '/products/santa/', title: plan.title, quantity: 1 };
  assert.equal(matchingQuantity([{ ...item, title: 'ステッカー(サンタさん)' }], plan), 0);
  assert.equal(matchingQuantity([item, { ...item, quantity: 2 }], plan), 3);
  assert.equal(matchingQuantity([{ ...item, href: '/products/other/' }, { ...item, title: 'ステッカー（サンタさんのおてつだい）' }], plan), 0);
});

test('Pocket re-reads a replaced add control and refuses a stale title or quantity before dispatch', async () => {
  const first = {}, second = {};
  let button = first, valid = true, qty = 1, samples = 0;
  const read = () => prepareAddTarget(() => button, () => valid, () => qty === 1, async (el, guard) => {
    samples++;
    if (el === first) button = second;
    return { ok: true, guard };
  }, 300);
  const result = await read();
  assert.equal(samples, 2);
  assert.equal(result.guard(), true);
  qty = 2;
  assert.equal(result.guard(), false);
  assert.equal((await read()).ok, false);
  valid = false;
  assert.equal((await read()).ok, false);
});
