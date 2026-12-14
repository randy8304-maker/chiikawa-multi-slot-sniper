'use strict';

function sameProductTitle(title, target) {
  return typeof title === 'string' && typeof target === 'string' && target.trim() !== '' &&
    title.trim() === target.trim();
}

function rankProductCandidates(candidates, keyword) {
  const matches = candidates.filter(candidate =>
    (candidate.titles || [candidate.title]).some(title => sameProductTitle(title, keyword)));
  return { candidate: matches.length === 1 ? matches[0] : null, ambiguous: matches.length > 1, matches };
}


// Runs in the storefront renderer. Keep each title source separate and stop
// climbing the DOM at the first wrapper shared with another product.
function extractProductCardsFromDocument() {
  const heading = 'h1,h2,h3,h4,[itemprop="name"],[data-product-title],[class*="product-title" i],[class*="card__heading" i],[class*="product-item__title" i],[class*="item-name" i],[class*="goods-name" i]';
  const selector = 'a[href*="/product"]';
  const cards = [];
  for (const anchor of document.querySelectorAll(selector)) {
    if (anchor.origin !== location.origin || !/\/products?\/[^/]+\/?$/.test(anchor.pathname)) continue;
    let card = anchor;
    for (let node = anchor.parentElement, depth = 0; node && depth < 5; node = node.parentElement, depth++) {
      const links = Array.from(node.querySelectorAll(selector));
      if (links.some(link => link.origin !== anchor.origin || link.pathname !== anchor.pathname)) break;
      if (node.querySelector(heading) && node.querySelector('img')) {
        card = node;
        break;
      }
      if (node.matches('article,li,[data-product-id],.card-wrapper,.product-card')) {
        card = node;
        break;
      }
    }
    const headings = [...card.querySelectorAll(heading)].map(node => node.textContent.trim()).filter(Boolean);
    const imageTitles = [...card.querySelectorAll('img[alt]')].map(img => img.alt.trim()).filter(Boolean);
    const linkNames = [anchor.getAttribute('title'), anchor.getAttribute('aria-label'), anchor.textContent];
    const titles = [...new Set((headings.length ? headings : [...linkNames, ...imageTitles]).map(t => t?.trim()).filter(Boolean))];
    cards.push({ href: anchor.href, title: titles[0] || '', titles, imageText: imageTitles.join(' '),
      cardText: (card.innerText || card.textContent || '').trim() });
  }
  return cards;
}

function uniqueProductCandidate(candidates, keyword) {
  const ranking = rankProductCandidates(candidates, keyword);
  if (ranking.ambiguous) {
    const urls = ranking.matches.slice(0, 5).map(item => item.href).join('、');
    const error = new Error('完整品名「' + keyword + '」對應多個商品網址：' + urls + '。');
    error.code = 'AMBIGUOUS_PRODUCT';
    throw error;
  }
  return ranking.candidate;
}

function selectMatchingProduct(cards, keyword, origin) {
  const products = new Map();
  for (const card of cards) {
    let url;
    try { url = new URL(card.href, origin); } catch { continue; }
    if (url.origin !== origin || !/\/products?\/[^/]+\/?$/.test(url.pathname)) continue;
    const path = url.pathname.replace(/\/collections\/[^/]+\/products\//, '/products/').replace(/\/$/, '');
    const identity = path + (url.searchParams.has('variant') ? '?variant=' + url.searchParams.get('variant') : '');
    const entry = products.get(identity);
    if (entry) {
      entry.titles.push(...(card.titles || [card.title]));
      if (card.cardText && !entry.cardText.includes(card.cardText)) entry.cardText += ' ' + card.cardText;
    } else {
      products.set(identity, { ...card, titles: [...(card.titles || [card.title])], cardText: card.cardText || '' });
    }
  }
  return uniqueProductCandidate([...products.values()], keyword);
}


function productInspectionSkip(error, { scheduled, failedPageReads, batchSize }) {
  switch (error.code) {
    case 'TARGET_NOT_FOUND': return '未找到跳過';
    case 'TITLE_MISMATCH':
    case 'AMBIGUOUS_PRODUCT': return '核對不符跳過';
    case 'RELEASE_NOT_STARTED': return scheduled ? '' : '尚未開賣跳過';
    case 'NOTICE_UNCONFIRMED': return batchSize > 1 ? '注意事項未確認跳過' : '';
    case 'LIMIT_REACHED': return batchSize > 1 ? '限購跳過' : '';
    case 'BUTTON_NOT_READY':
    case 'TITLE_NOT_READY':
    case 'PAGE_NOT_READY':
    case 'PAGE_SCRIPT_ERROR': return batchSize > 1 && failedPageReads >= 3 ? '頁面無法核對跳過' : '';
    default: return '';
  }
}

module.exports = { extractProductCardsFromDocument, productInspectionSkip, selectMatchingProduct, rankProductCandidates, sameProductTitle };
