'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildReportMessage, createDiscordErrorReporter, createRunHistory, initErrorReportUI, redactText } = require('./discord-error-reporter');

test('permanent export button sits beside sound control and preserves activity layout', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const toolbar = html.slice(html.indexOf('<div class="settings-toolbar"'), html.indexOf('</div>', html.indexOf('<div class="settings-toolbar"')));
  assert.match(toolbar, /id="soundToggleBtn"[\s\S]*?id="exportErrorBtn" class="error-export-button"/);
  assert.doesNotMatch(toolbar, /error-export-button[^>]*hidden/);
  assert.match(html, /<div id="slotsGrid" class="slots-grid"><\/div>\s*<label id="liveLogsLabel">即時執行紀錄<\/label>/);
  assert.doesNotMatch(html, /class="error-export-row"/);
});

test('diagnostic formatting redacts credentials and caps Discord message size', () => {
  const message = buildReportMessage({
    url: 'https://shop.example/cart?session=private&step=shipping',
    target: 'Target person@example.test 4111 1111 1111 1111',
    error: 'Bearer abc.def and sk-abcdefghijklmnop',
    logs: Array.from({ length: 100 }, (_, index) => `[12:00:${index}] log ${index}`)
  }, new Date('2026-11-29T00:00:00.000Z'));
  assert.match(message, /session=%5BREDACTED%5D/);
  assert.match(message, /\[EMAIL REDACTED\]/);
  assert.match(message, /\[CARD NUMBER REDACTED\]/);
  assert.match(message, /\[API KEY REDACTED\]/);
  assert.match(message, /最近一次正常流程紀錄/);
  assert.ok(message.length <= 1950);
  assert.doesNotMatch(redactText('https://shop.app/checkout/private-ref/value?key=secret'), /private-ref|secret/);
  assert.doesNotMatch(redactText('gid://shopify/Cart/private-cart?key=secret'), /private-cart|secret/);
  assert.match(redactText('password=hunter2'), /password=\[REDACTED\]/);
});

test('reporter only sends when explicitly called and includes text plus PNG multipart parts', async () => {
  let requests = 0;
  let captured;
  const reporter = createDiscordErrorReporter({
    webhookUrl: 'https://discord.example/api/webhooks/test',
    fetchImpl: async (url, options) => { requests++; captured = { url, options }; return { ok: true, status: 204 }; }
  });
  assert.equal(requests, 0, 'reporter must not send merely by being constructed');
  await reporter.send({ report: { error: 'test error', logs: ['step one'] }, png: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) });
  assert.equal(requests, 1);
  assert.equal(captured.options.method, 'POST');
  assert.match(captured.options.body.get('payload_json'), /test error/);
  assert.equal(captured.options.body.get('files[0]').type, 'image/png');
});

test('run history prefers the latest error; otherwise it selects latest normal flow, or none', () => {
  const history = createRunHistory({ now: () => new Date('2026-11-29T00:00:00.000Z') });
  assert.equal(history.select(), null, 'empty app should have no selectable flow');
  history.onStatus({ phase: 'running' }, { url: 'https://shop.example/collection', target: 'older target' });
  history.onLog({ ts: '12:00:00', msg: 'older failure', level: 'error' });
  history.onStatus({ phase: 'idle' });
  history.onStatus({ phase: 'running' }, { url: 'https://shop.example/newer', target: 'newer target' });
  history.onLog({ ts: '12:01:00', msg: 'normal flow succeeded', level: 'success' });
  history.onStatus({ phase: 'idle' });
  assert.equal(history.select().flowType, 'error', 'latest error flow should outrank a newer normal flow');
  assert.equal(history.select().target, 'older target');

  const normalOnly = createRunHistory();
  normalOnly.onStatus({ phase: 'waiting' }, { target: 'normal target' });
  normalOnly.onLog({ msg: 'flow completed', level: 'success' });
  normalOnly.onStatus({ phase: 'idle' });
  assert.equal(normalOnly.select().flowType, 'normal');
  assert.equal(normalOnly.select().target, 'normal target');
});

test('export button is permanent; empty-flow confirmation shows notice without IPC', async () => {
  class Element {
    constructor(id) { this.id = id; this.listeners = {}; this.value = ''; this.textContent = ''; this.hidden = false; this.disabled = false; this.open = false; }
    addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback); }
    dispatch(type, event = {}) { for (const listener of this.listeners[type] || []) listener({ target: this, ...event }); }
    click() { for (const listener of this.listeners.click || []) listener({ target: this }); }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatch('close'); }
  }
  const ids = ['exportErrorBtn', 'errorExportDialog', 'errorExportNoticeDialog', 'closeErrorExportNoticeBtn', 'confirmErrorExportBtn', 'cancelErrorExportBtn', 'items', 'siteUrl', 'statusPill', 'aiSettingsBtn'];
  const elements = Object.fromEntries(ids.map((id) => [id, new Element(id)]));
  elements.items.value = 'target'; elements.statusPill.textContent = '待命中'; elements.aiSettingsBtn.textContent = 'AI 輔助：關';
  const document = { getElementById: (id) => elements[id] };
  let sendCount = 0; let browserReads = 0; let notices = []; const visibility = [];
  const api = {
    onLog(callback) { this.logCallback = callback; },
    onStatus(callback) { this.statusCallback = callback; },
    async setErrorExportDialogOpen(open) { visibility.push(open); },
    async getBrowserInfo() { browserReads++; return { url: 'https://shop.example/products/item' }; },
    async exportErrorReport() { sendCount++; return { ok: true }; }
  };
  initErrorReportUI({ document, api, onNotice: (message) => notices.push(message) });
  assert.equal(elements.exportErrorBtn.hidden, false, 'export control should be visible before any flow or error');
  await elements.exportErrorBtn.click();
  await new Promise(setImmediate);
  assert.equal(elements.errorExportDialog.open, true, 'export click should show confirmation first');
  elements.cancelErrorExportBtn.click();
  await new Promise(setImmediate);
  assert.deepEqual(visibility.slice(0, 2), [true, false], 'cancel should hide and then restore storefront view');
  assert.equal(sendCount, 0, 'cancel must not call IPC or send');
  elements.exportErrorBtn.click();
  await new Promise(setImmediate);
  elements.errorExportDialog.dispatch('cancel');
  await new Promise(setImmediate);
  assert.deepEqual(visibility.slice(2, 4), [true, false], 'Escape close should restore storefront view');
  elements.exportErrorBtn.click();
  await new Promise(setImmediate);
  elements.confirmErrorExportBtn.click();
  await new Promise(setImmediate);
  assert.equal(sendCount, 0, 'empty history must not export');
  assert.equal(browserReads, 0, 'empty history must not capture current browser context');
  assert.equal(elements.errorExportNoticeDialog.open, true, 'empty history should show the no-flow notice');
  assert.match(notices.at(-1), /無錯誤流程可匯出/);
});

test('confirmed export uses error flow before newer normal flow; normal-only selection is labelled normal', async () => {
  class Element {
    constructor(id) { this.id = id; this.listeners = {}; this.value = ''; this.textContent = ''; this.hidden = false; this.disabled = false; this.open = false; }
    addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback); }
    dispatch(type, event = {}) { for (const listener of this.listeners[type] || []) listener({ target: this, ...event }); }
    click() { for (const listener of this.listeners.click || []) listener({ target: this }); }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatch('close'); }
  }
  const ids = ['exportErrorBtn', 'errorExportDialog', 'errorExportNoticeDialog', 'closeErrorExportNoticeBtn', 'confirmErrorExportBtn', 'cancelErrorExportBtn', 'items', 'siteUrl', 'statusPill', 'aiSettingsBtn'];
  const elements = Object.fromEntries(ids.map((id) => [id, new Element(id)]));
  elements.items.value = 'currently edited target'; elements.siteUrl.value = 'https://shop.example/current';
  elements.statusPill.textContent = '待命中'; elements.aiSettingsBtn.textContent = 'AI 輔助：關';
  const document = { getElementById: (id) => elements[id] };
  let sentReport; const notices = []; const visibility = [];
  const api = {
    onLog(callback) { this.logCallback = callback; },
    onStatus(callback) { this.statusCallback = callback; },
    async setErrorExportDialogOpen(open) { visibility.push(open); },
    async getBrowserInfo() { return { url: 'https://shop.example/live' }; },
    async exportErrorReport(report) { sentReport = report; return { ok: true }; }
  };
  initErrorReportUI({ document, api, onNotice: (message) => notices.push(message) });
  api.statusCallback({ phase: 'running' });
  api.logCallback({ ts: '12:00:00', msg: 'error-flow-target started', level: 'info' });
  api.logCallback({ ts: '12:00:01', msg: '加購停止：synthetic error', level: 'error' });
  api.statusCallback({ phase: 'idle' });
  api.statusCallback({ phase: 'running' });
  api.logCallback({ ts: '12:01:00', msg: 'normal-flow-target completed', level: 'success' });
  api.statusCallback({ phase: 'idle' });
  elements.exportErrorBtn.click();
  await new Promise(setImmediate);
  elements.confirmErrorExportBtn.click();
  await new Promise(setImmediate);
  assert.deepEqual(visibility.slice(-2), [true, false], 'confirm should hide the storefront for the modal and restore it on close');
  assert.equal(sentReport.flowType, 'error');
  assert.match(sentReport.error, /synthetic error/);
  assert.match(sentReport.logs.join('\n'), /error-flow-target/);
  assert.doesNotMatch(sentReport.logs.join('\n'), /normal-flow-target/, 'diagnostic should contain the selected run only');
  assert.match(notices.at(-1), /錯誤流程.*已傳送/);
});
