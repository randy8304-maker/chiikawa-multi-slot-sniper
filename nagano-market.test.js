'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isNaganoMarketCartPage,
  isNaganoMarketTermsCheckbox,
  isNaganoMarketCheckoutControl
} = require('./nagano-market');

test('Nagano Traditional Chinese cart document is recognized only on its cart route', () => {
  assert.equal(isNaganoMarketCartPage('nagano-market.jp', '/zh-hant/cart', '您的購物車'), true);
  assert.equal(isNaganoMarketCartPage('nagano-market.jp', '/zh-hant/products/item', '您的購物車'), false);
  assert.equal(isNaganoMarketCartPage('chiikawamarket.jp', '/cart', '您的購物車'), false);
});

test('Nagano terms checkbox fallback is scoped to #termsCheck on its cart route', () => {
  assert.equal(isNaganoMarketTermsCheckbox('nagano-market.jp', '/zh-hant/cart', 'termsCheck', '同意'), true);
  assert.equal(isNaganoMarketTermsCheckbox('nagano-market.jp', '/zh-hant/products/item', 'termsCheck', '同意'), false);
  assert.equal(isNaganoMarketTermsCheckbox('chiikawamarket.jp', '/cart', 'termsCheck', '同意'), false);
});

test('Nagano checkout locator accepts the cart checkout control without changing other hosts', () => {
  assert.equal(isNaganoMarketCheckoutControl('nagano-market.jp', '/zh-hant/cart', 'checkout', '', '結帳'), true);
  assert.equal(isNaganoMarketCheckoutControl('nagano-market.jp', '/zh-hant/cart', '', '', 'レジに進む'), true);
  assert.equal(isNaganoMarketCheckoutControl('chiikawamarket.jp', '/cart', 'checkout', '', '結帳'), false);
});
