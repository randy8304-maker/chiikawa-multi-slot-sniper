'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { rankProductCandidates, selectMatchingProduct, productInspectionSkip, sameProductTitle } = require('./product-match');

const prefix = '【予約・数量限定】ちいかわ ちいかわクリニック ';
const suffix = '【2027年3月下旬以降、入荷次第の順次発送（発送延期の場合もキャンセル不可）】【通常商品と同時購入・配送希望日指定不可】【キャンペーン対象】';
const clinicTitles = [
  ...['ちいかわ', 'ハチワレ', 'うさぎ', 'モモンガ', 'くりまんじゅう', 'ラッコ', 'ポシェットの鎧さん'].map(role => '歯なみんなのマスコット（' + role + '）'),
  ...['ちいかわ/ラッコ/カブトムシ', 'ハチワレ/モモンガ/古本屋', 'うさぎ/くりまんじゅう/シーサー'].map(group => 'ないぞういろいろチャームマーカー（' + group + '）'),
  'ポケッタブルエコバッグ（ないぞういろいろ）',
  'レントゲンなレンチキュラーキーホルダー（ちいかわ）',
  'レントゲンなレンチキュラーキーホルダー（うさぎ）'
].map(name => prefix + name + suffix);

test('all 13 clinic preorders resolve uniquely despite shared prefixes, notes and neighbouring card text', () => {
  const origin = 'https://chiikawamarket.jp';
  const cards = clinicTitles.flatMap((title, i) => [
    {href: '/products/pre-' + i, title, cardText: clinicTitles.join(' ')},
    {href: '/collections/clinic/products/pre-' + i + '?ref=search', title},
    {href: '/products/regular-' + i, title: title.replace(/【[^】]*】/g, '')},
    {href: '/products/later-' + i, title: title.replace('3月下旬', '4月上旬')}
  ]);
  for (const [i, title] of clinicTitles.entries()) {
    assert.equal(selectMatchingProduct(cards, title, origin).href, '/products/pre-' + i);
    assert.equal(selectMatchingProduct(cards, title.replace('キャンペーン対象', '対象外'), origin), null);
  }
  assert.equal(selectMatchingProduct(cards, clinicTitles[7].replace('ちいかわ/ラッコ','ラッコ/ちいかわ'), origin), null);
  assert.equal(selectMatchingProduct(cards, clinicTitles[0].slice(0, 100), origin), null);
});

test('only leading and trailing whitespace may differ in any title source', () => {
  const title = clinicTitles[0];
  assert.ok(sameProductTitle('\r\n' + title + '  ', title));
  assert.equal(sameProductTitle('', '  '), false);
  for (const other of [title.replace('（ちいかわ）', '(ちいかわ)'), title.replace(' ', '　'),
    title.replace(' ', '  '), title.replace(' ', '\n'), title.replace(' ', ''), title + '【再販】',
    title.replace('キャンペーン', 'キャンペーン'), title.replace(/【[^】]*】/g, '')]) {
    assert.equal(sameProductTitle(other, title), false, other);
    assert.equal(rankProductCandidates([{title: other, searchText: title, cardText: title}], title).candidate, null);
  }
  for (const other of ['AB（M）', 'Ab(M)', 'Ab', 'Ab （M）']) assert.equal(sameProductTitle('Ab（M）', other), false);
});

test('duplicates at genuinely different URLs are target-scoped; following target still resolves', () => {
  const cards = [clinicTitles[0], clinicTitles[0], clinicTitles[1]].map((title, i) => ({title,href:'/products/' + i}));
  assert.throws(() => selectMatchingProduct(cards, clinicTitles[0], 'https://chiikawamarket.jp'), {code:'AMBIGUOUS_PRODUCT'});
  assert.equal(selectMatchingProduct(cards, clinicTitles[1], 'https://chiikawamarket.jp').href, '/products/2');
});

test('when a search page lists separate character products, select the exact requested style', () => {
  const base = '伏見店限定 稲荷だるまぬいぐるみ';
  const candidates = ['ちいかわ', 'モモンガ', 'ハチワレ', '古本屋'].map((style) => ({
    href: `https://chiikawamogumogu.shop/products/${style}`,
    title: `${base}（${style}）`,
    searchText: `${base} ${style}`,
    imageText: `${base} ${style} 正面`
  }));
  assert.equal(rankProductCandidates(candidates, `${base}(ちいかわ)`).candidate, null);
  const result = rankProductCandidates(candidates, `${base}（ちいかわ）`);
  assert.equal(result.ambiguous, false);
  assert.equal(result.candidate.href, candidates[0].href);
});

test('an exact product title wins over broad parent-card text containing sibling variants', () => {
  const base = '伏見店限定 稲荷だるまぬいぐるみ';
  const exact = { href: '/products/chikawa', title: `${base}(ちいかわ)`, imageText: `${base} ちいかわ` };
  const noisySibling = { href: '/products/momonga', title: `${base}(モモンガ)`, cardText: `${base}(ちいかわ) ${base}(モモンガ)` };
  const result = rankProductCandidates([noisySibling, exact], `${base}(ちいかわ)`);
  assert.equal(result.candidate, exact);
  assert.equal(result.ambiguous, false);
});

test('different URLs remain ambiguous when their exact target titles are equally specific', () => {
  const title = '伏見店限定 稲荷だるまぬいぐるみ(ちいかわ)';
  const result = rankProductCandidates([
    { href: '/products/a', title },
    { href: '/products/b', title }
  ], title);
  assert.equal(result.candidate, null);
  assert.equal(result.ambiguous, true);
});

test('batch inspection skips only the affected target and honours scheduled and global stops', () => {
  const policy = (code, failedPageReads = 0, scheduled = false) =>
    productInspectionSkip({code}, {scheduled, failedPageReads, batchSize: 13});
  for (const code of ['AMBIGUOUS_PRODUCT','TITLE_MISMATCH','TARGET_NOT_FOUND']) assert.ok(policy(code));
  assert.equal(policy('NOTICE_UNCONFIRMED'), '注意事項未確認跳過');
  assert.equal(productInspectionSkip({code:'NOTICE_UNCONFIRMED'}, {batchSize:1}), '');
  assert.equal(policy('PAGE_SCRIPT_ERROR', 2), '');
  assert.ok(policy('PAGE_SCRIPT_ERROR', 3));
  assert.ok(policy('RELEASE_NOT_STARTED'));
  for (const code of ['RELEASE_NOT_STARTED','TERMINAL_PAGE','MANUAL_STOP','CART_READ_TIMEOUT']) assert.equal(policy(code, 3, true), '');
});
