'use strict';

const { WebContentsView } = require('electron');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { createSlotWindows } = require('./slot-windows');
const { storeTrafficSettings } = require("./retry-policy");
const { clearSlotCarts } = require('./cart-clear');
const { SLOT_IDS, newOrderState, canRequestStart, editable, createCartGuard, shareableUrl } = require('./slot-safety');

function manageSlots(win, createRuntime) {
  const slots = new Map();
  const closedOrders = new Map();
  let selected = 'A';
  let revision = 0;
  let dialogOwner;
  let clearing;
  let queuedSelection;
  const windows = createSlotWindows(win, slots, () => selected, select, publish);
  let voice;
  let timer;
  function scheduledTime() {
    if (!timer) return NaN;
    return timer.enabled ? Date.parse(timer.date + 'T' + timer.time) : null;
  }
  const guard = createCartGuard(() => [...slots.values()].map(entry => entry.runtime), () => closedOrders.values());
  const traffic = storeTrafficSettings();
  function snapshot() {
    return { selected, ids:SLOT_IDS, traffic, clearing:!!clearing,
      slots: [...slots.values()].sort((a,b) => a.state.id.localeCompare(b.state.id)).map(({ state: s, host }) => ({
      detached:!!host,
      id: s.id, runId: s.runId, phase: s.rechecking ? 'rechecking' : s.phase, count: s.count, matched: s.matched, total: s.total,
      ai: s.ai, pending: s.pending.length, blocked: s.blocked, busy: !!s.busy || !!s.rechecking,
      atCheckout: s.atCheckout
    })) };
  }
  function publish() {
    if (win.isDestroyed()) return;
    const data = snapshot();
    for (const { panel } of slots.values()) if (!panel.isDestroyed()) panel.send('slots:update', data);
  }
  function notifySettingsChanged(channel, summary, sourcePanel) {
    for (const { panel } of slots.values()) {
      if (panel !== sourcePanel && !panel.isDestroyed()) panel.send(channel, summary);
    }
  }
  function select(id) {
    if (!slots.has(id) || selected === id) return;
    const host = slots.get(id).host;
    if (host) {
      if (host.isMinimized()) host.restore();
      host.show();
      host.focus();
      return;
    }
    const old = slots.get(selected);
    windows?.cancel(old);
    selected = id;
    // Park the outgoing storefront while it is still drawable. Hiding it first
    // delivers a spurious visibility change to a purchase already in progress.
    old?.runtime.deactivate();
    old?.view?.setVisible(false);
    const next = slots.get(id);
    next.view?.setVisible(true);
    next.panel.focus();
    next.runtime.activate();
    publish();
  }
  function layout() {
    for (const entry of slots.values()) if (!entry.host) windows.layout(entry);
  }
  function dispose(entry) {
    windows.cancel(entry);
    entry.runtime.dispose();
    if (entry.view) {
      const host = entry.host;
      (host || win).contentView.removeChildView(entry.view);
      entry.host = null;
      entry.panel.close();
      host?.destroy();
    }
    slots.delete(entry.state.id);
  }
  function closeSlot(entry) {
    if (!entry || entry.state.id === 'A') return;
    const s = entry.state;
    entry.runtime.stop();
    if (selected === s.id) select('A');
    // A pending request belongs to this persistent cart even while its tab is closed.
    closedOrders.set(s.id, { id:s.id, runId:s.runId, origin:s.origin, stores:new Set(s.stores),
      pending:[...s.pending], blocked:s.blocked, isolationHolds:new Map(s.isolationHolds) });
    dispose(entry);
    publish();
  }
  async function command(entry, action, arg) {
    if (action === 'dragCancel') return windows.cancel(entry);
    if (slots.get(entry.state.id) !== entry || (!entry.host && entry !== slots.get(selected))) return;
    if (action === 'stopAll') {
      ++revision;
      windows.cancel();
      clearing?.abort();
      if (dialogOwner) dialogOwner.panel.executeJavaScript('window.orderPrompt.cancel()').catch(() => {});
      for (const { runtime } of slots.values()) runtime.stop();
      return;
    }
    if (dialogOwner) {
      if (action === 'select' && !entry.host) queuedSelection = arg;
      return;
    }
    if (['dragBegin','dragMove','dragEnd'].includes(action)) return windows.dragSlot(entry, action, arg);
    if (action === 'drop') return windows.drop(entry, arg);
    if (entry.host && ['copy','startAll','clearAll'].includes(action)) return;
    if (action === 'dock' && entry.host) return windows.dock(entry);
    if (entry.host && (action === 'add' || (action === 'close' && arg !== entry.state.id))) return;
    if (action === 'select') return select(arg);
    if (action === 'close') return closeSlot(slots.get(arg));
    if (action === 'add') {
      const id = SLOT_IDS.slice(1).find(key => !slots.has(key));
      if (id) { install(id); select(id); }
      return;
    }
    if (action === 'recheck') return entry.runtime.recheck();
    if (action === 'fillCard') return entry.runtime.fillCard();
    if (!['copy','startAll','clearAll'].includes(action)) return;
    windows.cancel();
    dialogOwner = entry;
    try {
      if (action === 'clearAll') {
        clearing = new AbortController();
        for (const { state } of slots.values()) state.clearing = true;
        publish();
        const { signal } = clearing;
        const entries = [...slots.values()];
        const storeUrls = new Map(await Promise.all(entries.map(async t =>
          [t.state.id, await t.panel.executeJavaScript('window.orderDraft.read().siteUrl').catch(() => '')])));
        const rows = await clearSlotCarts(entries.map(t => t.runtime), guard, signal,
          (rows, mode = 'clear') => entry.runtime.confirmAction(
            mode === 'navigate' ? '開啟原分頁的商店購物車？' : '確定清空以下購物車？此操作無法復原', rows, mode), storeUrls);
        if (rows && !signal.aborted) await entry.runtime.confirmAction('各槽購物車處理結果', rows, 'result');
        return;
      }
      if (action === 'startAll') {
        const generation = revision;
        const scheduledAt = scheduledTime();
        const targets = [...slots.values()].filter(t => canRequestStart(t.state));
        const stopRevisions = targets.map(t => t.state.stopRevision || 0);
        const drafts = await Promise.all(targets.map(t => t.panel.executeJavaScript('window.orderDraft.read()')));
        await Promise.all(targets.map(async (t, i) => {
          const d = drafts[i];
          if (generation !== revision || stopRevisions[i] !== (t.state.stopRevision || 0) || !canRequestStart(t.state) || !d.items.trim()) return;
          if (!shareableUrl(d.siteUrl) || !Number.isSafeInteger(Number(d.targetQty)) || Number(d.targetQty) < 1 ||
              Number.isNaN(scheduledAt)) {
            t.runtime.warn('全部啟動略過本槽：請檢查商店網址、件數與定時。');
            return;
          }
          await t.panel.executeJavaScript('window.orderDraft.start(' + JSON.stringify(d) + ',' + generation + ',' + JSON.stringify(scheduledAt) + ',' + stopRevisions[i] + ')');
        }));
        return;
      }
      const targets = [...slots.values()].filter(t => t !== entry && editable(t.state));
      if (!targets.length) return;
      const generation = revision;
      const source = await entry.panel.executeJavaScript('window.orderDraft.read()');
      if (!shareableUrl(source.siteUrl)) throw new Error('請選擇商店、商品或系列頁網址後再複製。');
      const targetIds = targets.map(t => t.state.id);
      if (generation !== revision || !await entry.runtime.confirmAction('從槽位 ' + entry.state.id + ' 複製設定', targetIds)) return;
      await Promise.all(targets.map(t => {
        if (generation !== revision || !editable(t.state)) return;
        return t.panel.executeJavaScript('window.orderDraft.apply(' + JSON.stringify(source) + ')');
      }));
    } finally {
      if (clearing) {
        for (const { state } of slots.values()) state.clearing = false;
        clearing = null;
      }
      dialogOwner = null;
      if (queuedSelection && !win.isDestroyed()) select(queuedSelection);
      queuedSelection = null;
      publish();
    }
  }
  function install(id) {
    const state = newOrderState(id);
    const previous = closedOrders.get(id);
    if (previous) {
      state.runId = previous.runId;
      state.isolationHolds = previous.isolationHolds;
      if (previous.pending.length) Object.assign(state, previous);
      state.phase = state.pending.length ? 'pending' : 'idle';
      closedOrders.delete(id);
    }
    let view;
    if (id !== 'A') {
      view = new WebContentsView({ webPreferences: { partition: 'controls-' + randomUUID(),
        preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, backgroundThrottling: false,
        additionalArguments: ['--helper-version=' + require('./package.json').version, '--order-slot=' + id] } });
      view.setVisible(false);
      win.contentView.addChildView(view);
    }
    const panel = view?.webContents || win.webContents;
    const runtime = createRuntime({ win, panel, state, guard, publish, scheduledTime, notifySettingsChanged, isSelected: () => selected === id || !!slots.get(id)?.host,
      batchAllowed: value => value === revision });
    const entry = { state, runtime, panel, view, host:null };
    slots.set(id, entry);
    panel.ipc.handle('slots:state', snapshot);
    panel.ipc.on('slots:timer', (_event, value, initializing) => {
      // Only A boots from persistent control-panel storage. A new secondary slot asks
      // for the current value without seeding it from an empty partition.
      if (initializing && (timer || id !== 'A')) {
        if (timer) panel.send('slots:timer', timer);
        return;
      }
      if ((!initializing && selected !== id && !entry.host) || typeof value?.enabled !== 'boolean' ||
          typeof value.date !== 'string' || typeof value.time !== 'string') return;
      timer = {enabled:value.enabled, date:value.date, time:value.time};
      for (const sibling of slots.values()) {
        if (sibling !== entry && !sibling.panel.isDestroyed()) sibling.panel.send('slots:timer', timer);
      }
    });
    panel.ipc.handle('slots:sound', (_event, value, initializing) => {
      if (!voice || !initializing) {
        if (!value || typeof value.enabled !== 'boolean' || !Number.isFinite(value.volume)) return voice;
        voice = { enabled: value.enabled, volume: Math.max(0, Math.min(100, value.volume)) };
        for (const sibling of slots.values()) {
          if (sibling !== entry && !sibling.panel.isDestroyed()) sibling.panel.send('slots:sound', voice);
        }
      }
      return voice;
    });
    panel.ipc.handle('slots:command', (_event, action, arg) => command(entry, action, arg));
    panel.on('did-finish-load', () => { runtime.ready(); publish(); if (selected === id) runtime.activate(); });
    layout();
    panel.loadFile(path.join(__dirname, 'index.html')).catch(() => {});
  }
  install('A');
  win.on('resize', layout);
  win.on('close', () => { ++revision; clearing?.abort(); for (const entry of [...slots.values()]) dispose(entry); });
}
module.exports = { manageSlots };
