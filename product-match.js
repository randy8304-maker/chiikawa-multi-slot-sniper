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

function sameProductTitle(title, keyword) {
  const expected = normalizeSearchText(keyword);
  return Boolean(expected) && normalizeSearchText(title) === expected;
}

function matchesSelectedVariant(title, keyword, hint, url, selectedId) {
  if (!hint?.id || !hint.title) return false;
  const { main, variant } = splitTargetKeyword(keyword);
  return sameProductTitle(title, main) && sameProductTitle(variant, hint.title) &&
    new URL(url).searchParams.get('variant') === String(hint.id) && String(selectedId) === String(hint.id);
}

function rankProductCandidates(candidates, keyword) {
  const parts = splitTargetKeyword(keyword);
  const full = normalizeSearchText(parts.full);
  const main = normalizeSearchText(parts.main);
  const variant = normalizeSearchText(parts.variant);
  const ranked = [];

  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const title = String(candidate?.title || '').trim();
    const titleParts = splitTargetKeyword(title);
    const normalizedTitleMain = normalizeSearchText(titleParts.main);
    const normalizedTitleVariant = normalizeSearchText(titleParts.variant);
    // Search pages often return one product URL per character. A broad card
    // wrapper can mention the requested character elsewhere; reject a card
    // whose own title clearly identifies a different character variant.
    const sameProductFamily = main && normalizedTitleMain &&
      (normalizedTitleMain.includes(main) || main.includes(normalizedTitleMain));
    if (variant && titleParts.variant && sameProductFamily && normalizedTitleVariant !== variant) continue;

    const searchText = String(candidate?.searchText || '');
    const imageText = String(candidate?.imageText || '');
    const cardText = String(candidate?.cardText || '');
    const titleText = normalizeSearchText(title);
    const score = sameProductTitle(title, keyword) ? 110 : full && titleText.includes(full) ? 100
      : targetTextMatches(title, keyword) ? 90
        : targetTextMatches(imageText, keyword) ? 80
          : targetTextMatches(cardText, keyword) ? 70
            : targetTextMatches(searchText, keyword) ? 60
              : targetTextMatches(`${title} ${imageText} ${cardText} ${searchText}`, keyword) ? 50
                : 0;
    if (score) ranked.push({ candidate, score });
  }

  if (!ranked.length) return { candidate: null, ambiguous: false, matches: [] };
  const bestScore = Math.max(...ranked.map((item) => item.score));
  const matches = ranked.filter((item) => item.score === bestScore).map((item) => item.candidate);
  return { candidate: matches.length === 1 ? matches[0] : null, ambiguous: matches.length > 1, matches };
}

module.exports = { normalizeSearchText, rankProductCandidates, splitTargetKeyword, targetTextMatches, sameProductTitle, matchesSelectedVariant };
