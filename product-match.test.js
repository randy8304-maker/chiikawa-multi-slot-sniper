'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeSearchText, rankProductCandidates, splitTargetKeyword, targetTextMatches } = require('./product-match');

const keyword = '【予約・数量限定】ちいかわ ちいかわクリニック おだいじにね・マスコット（ナースなちいかわ）【2026年12月中旬以降、入荷次第の順次発送（発送延期の場合もキャンセル不可）】【通常商品と同時購入・配送希望日指定不可】【キャンペーン対象】';
const cardTitle = '【予約・数量限定】ちいかわ ちいかわクリニック おだいじにね・マスコット（ナースなちいかわ）【2026年12月中旬以降、入荷次第の順次発送（発送延期の場合もキャンセル不可）】【通常商品と同時購入・配送希望日指定不可】【キャンペーン対象】';

test('collection matcher extracts a style before trailing multi-part metadata', () => {
  const parts = splitTargetKeyword(keyword);
  assert.equal(parts.variant, 'ナースなちいかわ');
  assert.match(parts.main, /ちいかわクリニック/);
  assert.doesNotMatch(parts.main, /予約|2026年|キャンペーン/);
  assert.equal(targetTextMatches(cardTitle, keyword), true);
});

test('collection matcher normalizes whitespace, full-width punctuation, link text and image alt fragments', () => {
  const fragments = '【予約・数量限定】ちいかわ\nちいかわクリニック おだいじにね・マスコット（ナースなちいかわ）【通常商品と同時購入不可】';
  assert.equal(targetTextMatches(fragments, keyword), true);
  assert.equal(normalizeSearchText(' 商品（ナース）　\n商品 '), '商品(ナース)商品');
});

test('style in keyword must match the candidate style as well as core product name', () => {
  assert.equal(targetTextMatches('ちいかわ ちいかわクリニック おだいじにね・マスコット（うさぎ）', keyword), false);
});

test('when a search page lists separate character products, select the exact requested style', () => {
  const base = '伏見店限定 稲荷だるまぬいぐるみ';
  const candidates = ['ちいかわ', 'モモンガ', 'ハチワレ', '古本屋'].map((style) => ({
    href: `https://chiikawamogumogu.shop/products/${style}`,
    title: `${base}（${style}）`,
    searchText: `${base} ${style}`,
    imageText: `${base} ${style} 正面`
  }));
  const result = rankProductCandidates(candidates, `${base}(ちいかわ)`);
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
