'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeSearchText, splitTargetKeyword, targetTextMatches } = require('./product-match');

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
