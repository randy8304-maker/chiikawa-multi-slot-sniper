'use strict';

function normalizeSearchText(value) {
  return String(value || '')
    .normalize('NFKC')
    .replace(/[（）]/g, (character) => character === '（' ? '(' : ')')
    .replace(/【[^】]*】/g, ' ')
    .toLocaleLowerCase()
    .replace(/[\s\u3000]+/g, '');
}

function splitTargetKeyword(value) {
  const full = String(value || '').replace(/【[^】]*】/g, ' ').replace(/\s+/g, ' ').trim();
  const match = full.match(/[（(]\s*([^（）()]+?)\s*[）)]/);
  if (!match) return { full, main: full, variant: '' };
  const main = `${full.slice(0, match.index)} ${full.slice(match.index + match[0].length)}`.replace(/\s+/g, ' ').trim();
  return { full, main, variant: match[1].trim() };
}

function targetTextMatches(text, keyword) {
  const parts = splitTargetKeyword(keyword);
  const actual = normalizeSearchText(text);
  const full = normalizeSearchText(parts.full);
  if (full && actual.includes(full)) return true;
  const main = normalizeSearchText(parts.main);
  if (main && actual.includes(main) && (!parts.variant || actual.includes(normalizeSearchText(parts.variant)))) return true;
  return Boolean(parts.variant && main && actual.includes(main) && actual.includes(normalizeSearchText(parts.variant)));
}

module.exports = { normalizeSearchText, splitTargetKeyword, targetTextMatches };
