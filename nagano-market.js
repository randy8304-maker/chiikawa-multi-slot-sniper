'use strict';

function isNaganoMarketHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'nagano-market.jp' || host.endsWith('.nagano-market.jp');
}

function isNaganoMarketCartPage(hostname, pathname, pageText = '') {
  if (!isNaganoMarketHost(hostname) || !/(?:^|\/)cart\/?$/i.test(String(pathname || ''))) return false;
  return /(?:カート|cart|購物車|购物车)/i.test(String(pageText || ''));
}

function isNaganoMarketTermsCheckbox(hostname, pathname, id, label = '') {
  if (!isNaganoMarketHost(hostname) || !/(?:^|\/)cart\/?$/i.test(String(pathname || ''))) return false;
  return String(id || '') === 'termsCheck' || /同意.{0,30}(?:規約|條款|条款|隱私|隐私|terms|policy)/i.test(String(label || ''));
}

function isNaganoMarketCheckoutControl(hostname, pathname, id, name, label = '') {
  if (!isNaganoMarketHost(hostname) || !/(?:^|\/)cart\/?$/i.test(String(pathname || ''))) return false;
  return String(id || '') === 'checkout' || String(name || '') === 'checkout' || /^(?:レジに進む|レジへ進む|結帳|前往結帳)$/i.test(String(label || '').replace(/\s+/g, ' ').trim());
}

module.exports = {
  isNaganoMarketHost,
  isNaganoMarketCartPage,
  isNaganoMarketTermsCheckbox,
  isNaganoMarketCheckoutControl
};
