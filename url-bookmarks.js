'use strict';
(function (root) {
  const STORAGE_KEY = 'chiikawa-url-bookmarks-v1';
  function normalizeEntry(entry) {
    if (!entry || typeof entry.name !== 'string' || typeof entry.url !== 'string') return null;
    const name = entry.name.trim().slice(0, 60); const url = entry.url.trim();
    try { const parsed = new URL(url); if (!name || !['http:', 'https:'].includes(parsed.protocol)) return null; return { id: String(entry.id || `${Date.now()}-${Math.random()}`), name, url: parsed.toString() }; } catch (_) { return null; }
  }
  function createUrlBookmarks({ storage = root.localStorage, document = root.document, onSelect = () => {} } = {}) {
    let entries = [];
    const rootEl = document?.getElementById('urlBookmarks');
    const toggle = document?.getElementById('urlBookmarksToggle');
    const menu = document?.getElementById('urlBookmarksMenu');
    const list = document?.getElementById('urlBookmarksList');
    const openAdd = document?.getElementById('urlBookmarkOpenAdd');
    const addForm = document?.getElementById('urlBookmarkAddForm');
    const nameInput = document?.getElementById('urlBookmarkName');
    const urlInput = document?.getElementById('urlBookmarkUrl');
    const input = document?.getElementById('siteUrl');
    function persist() { try { storage?.setItem(STORAGE_KEY, JSON.stringify(entries)); } catch (_) {} }
    function render() {
      if (!list) return;
      list.replaceChildren();
      for (const entry of entries) {
        const row = document.createElement('div'); row.className = 'url-bookmark-row';
        const select = document.createElement('button'); select.type = 'button'; select.className = 'url-bookmark-select'; select.textContent = entry.name; select.title = entry.url;
        select.addEventListener('click', () => { input.value = entry.url; input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); onSelect(entry); close(); });
        const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'url-bookmark-delete'; remove.textContent = '刪除'; remove.setAttribute('aria-label', `刪除書籤 ${entry.name}`);
        remove.addEventListener('click', () => { entries = entries.filter((item) => item.id !== entry.id); persist(); render(); });
        row.append(select, remove); list.append(row);
      }
      if (!entries.length) { const empty = document.createElement('div'); empty.className = 'url-bookmark-empty'; empty.textContent = '尚無書籤'; list.append(empty); }
    }
    function open() { menu.hidden = false; toggle.setAttribute('aria-expanded', 'true'); if (urlInput && !urlInput.value) urlInput.value = input.value; }
    function close() { menu.hidden = true; toggle?.setAttribute('aria-expanded', 'false'); }
    function add(name, url) { const entry = normalizeEntry({ id: `${Date.now()}-${Math.random()}`, name, url }); if (!entry) return false; entries.push(entry); persist(); render(); return true; }
    try { const saved = JSON.parse(storage?.getItem(STORAGE_KEY) || '[]'); entries = Array.isArray(saved) ? saved.map(normalizeEntry).filter(Boolean) : []; } catch (_) { entries = []; }
    render();
    toggle?.addEventListener('click', () => menu.hidden ? open() : close());
    openAdd?.addEventListener('click', () => {
      addForm.hidden = false;
      if (!urlInput.value) urlInput.value = input.value;
      nameInput.focus();
    });
    document?.getElementById('urlBookmarkAdd')?.addEventListener('click', () => { const ok = add(nameInput.value, urlInput.value); if (!ok) { nameInput.setCustomValidity('請輸入名稱與有效的 http／https 網址'); nameInput.reportValidity(); return; } nameInput.setCustomValidity(''); nameInput.value = ''; urlInput.value = ''; addForm.hidden = true; openAdd.focus(); });
    nameInput?.addEventListener('input', () => nameInput.setCustomValidity(''));
    document?.addEventListener('pointerdown', (event) => { if (rootEl && !rootEl.contains(event.target)) close(); });
    document?.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !menu.hidden) { close(); event.stopPropagation(); } }, true);
    return { add, close, open, getAll: () => entries.map((entry) => ({ ...entry })) };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { createUrlBookmarks, normalizeEntry, STORAGE_KEY };
  else root.UrlBookmarks = { createUrlBookmarks, normalizeEntry, STORAGE_KEY };
})(typeof window !== 'undefined' ? window : globalThis);
