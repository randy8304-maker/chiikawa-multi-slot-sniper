'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createUrlBookmarks, normalizeEntry, STORAGE_KEY } = require('./url-bookmarks');

test('URL bookmark validation accepts HTTP(S) and rejects malformed or unsafe schemes', () => {
  assert.equal(normalizeEntry({ name: 'Market', url: 'https://example.test/collections/all' }).url, 'https://example.test/collections/all');
  assert.equal(normalizeEntry({ name: 'Local', url: 'http://localhost:3000/' }).name, 'Local');
  assert.equal(normalizeEntry({ name: 'Bad', url: 'javascript:alert(1)' }), null);
  assert.equal(normalizeEntry({ name: '', url: 'https://example.test' }), null);
  assert.equal(normalizeEntry({ name: 'Bad', url: 'not a URL' }), null);
});

test('bookmark storage uses an app-specific persistent local key', () => {
  assert.equal(STORAGE_KEY, 'chiikawa-url-bookmarks-v1');
});

test('plus button reveals bookmark form, save collapses it, and selection fills URL', () => {
  class Element {
    constructor(id = '') { this.id = id; this.hidden = false; this.value = ''; this.children = []; this.listeners = {}; this.attributes = {}; }
    addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback); }
    dispatchEvent(event) { for (const callback of this.listeners[event.type] || []) callback(event); }
    click() { this.dispatchEvent({ type: 'click', target: this }); }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; }
    setAttribute(name, value) { this.attributes[name] = value; }
    setCustomValidity(value) { this.validity = value; }
    reportValidity() {}
    focus() { this.focused = true; }
  }
  const ids = ['urlBookmarks', 'urlBookmarksToggle', 'urlBookmarksMenu', 'urlBookmarksList', 'urlBookmarkOpenAdd', 'urlBookmarkAddForm', 'urlBookmarkName', 'urlBookmarkUrl', 'urlBookmarkAdd', 'siteUrl'];
  const elements = Object.fromEntries(ids.map((id) => [id, new Element(id)]));
  elements.urlBookmarksMenu.hidden = true;
  elements.urlBookmarkAddForm.hidden = true;
  elements.siteUrl.value = 'https://example.test/collections/all';
  const document = {
    getElementById: (id) => elements[id],
    createElement: () => new Element(),
    addEventListener() {}
  };
  const values = new Map();
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  createUrlBookmarks({ storage, document });

  elements.urlBookmarksToggle.click();
  assert.equal(elements.urlBookmarksMenu.hidden, false);
  assert.equal(elements.urlBookmarkAddForm.hidden, true, 'form should not consume dropdown space by default');
  elements.urlBookmarkOpenAdd.click();
  assert.equal(elements.urlBookmarkAddForm.hidden, false, 'plus should reveal the add form');
  assert.equal(elements.urlBookmarkUrl.value, elements.siteUrl.value, 'current URL should prefill the add form');
  elements.urlBookmarkName.value = 'Market';
  elements.urlBookmarkAdd.click();
  assert.equal(elements.urlBookmarkAddForm.hidden, true, 'successful save should collapse the form and preserve room for plus');
  assert.equal(JSON.parse(values.get(STORAGE_KEY)).length, 1, 'bookmark should persist locally');
  elements.urlBookmarksList.children[0].children[0].click();
  assert.equal(elements.siteUrl.value, 'https://example.test/collections/all');
  assert.equal(elements.urlBookmarksMenu.hidden, true, 'selecting bookmark should close dropdown');
});
