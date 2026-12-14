'use strict';

const { cartEvidence } = require('./slot-safety');
const { isPocketHost } = require('./pocket-cart');

function storefrontEndpoint(raw) {
  try {
    const url = new URL(raw);
    return url.origin === 'https://chiikawa-pocket-goods-store.myshopify.com' &&
      /^\/api\/\d{4}-\d{2}\/graphql\.json$/.test(url.pathname) ? url.origin + url.pathname : null;
  } catch { return null; }
}

// Executed in the owning storefront only. Read explicit cart references, never enumerate storage.
function currentCartReference() {
  const refs = new Set();
  for (const key of ['cartId', 'cart_id', 'cart-id', 'shopifyCartId']) {
    const value = localStorage.getItem(key);
    if (!value) continue;
    let id = value;
    try { id = JSON.parse(value); } catch {}
    if (typeof id === 'string' && /^gid:\/\/shopify\/Cart\/[A-Za-z0-9_=-]+(?:\?key=[A-Za-z0-9_-]+)?$/.test(id)) refs.add(id);
  }
  return refs.size === 1 ? [...refs][0] : null;
}

async function readPocketEvidence(contents, endpoint) {
  if (!contents || !endpoint || !storefrontEndpoint(endpoint) || !isPocketHost(new URL(contents.getURL()).hostname)) return null;
  const frame = contents.mainFrame;
  const getId = () => frame.executeJavaScript('(' + currentCartReference.toString() + ')()');
  const id = await getId();
  if (!id) return null;
  const result = await contents.session.fetch(endpoint, { method: 'POST', redirect: 'error', cache: 'no-store',
    signal: AbortSignal.timeout(3000), headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: 'query SlotCart($id: ID!) { cart(id: $id) { id totalQuantity lines(first: 250) { pageInfo { hasNextPage } nodes { quantity merchandise { ... on ProductVariant { id } } } } } }', variables: { id } }) });
  if (!result.ok) return null;
  const data = await result.json(), cart = data?.data?.cart;
  if (data.errors?.length || !cart || cart.id.split('?')[0] !== id.split('?')[0] || cart.lines?.pageInfo?.hasNextPage !== false ||
      !Array.isArray(cart.lines.nodes) || contents.mainFrame !== frame || id !== await getId()) return null;
  return cartEvidence({ token: cart.id, item_count: cart.totalQuantity,
    items: cart.lines.nodes.map(l => ({ quantity: l.quantity, variant_id: l.merchandise?.id })) });
}

module.exports = { storefrontEndpoint, currentCartReference, readPocketEvidence };
