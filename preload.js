const { contextBridge, ipcRenderer } = require('electron');

let activeAiRequest;
async function invokeAiProbe(channel, payload) {
  if (activeAiRequest) throw new Error('本槽已有驗證進行中。');
  const id = crypto.randomUUID();
  activeAiRequest = id;
  let timer;
  try {
    const watchdog = new Promise((_, reject) => {
      timer = setTimeout(() => {
        ipcRenderer.send('ai:cancel-probe', id);
        reject(new Error('主程序未在 19 秒內完成回覆，請重新測試。'));
      }, 19000);
    });
    return await Promise.race([watchdog, ipcRenderer.invoke(channel, {apiKey:payload?.apiKey}, id)]);
  } finally {
    clearTimeout(timer);
    activeAiRequest = undefined;
  }
}

contextBridge.exposeInMainWorld('sniperAPI', {
  version: process.argv.find(arg => arg.startsWith('--helper-version='))?.slice('--helper-version='.length),
  slotId: process.argv.find(arg => arg.startsWith('--order-slot='))?.slice('--order-slot='.length) || 'A',
  syncSlotSound: (value, initializing) => ipcRenderer.invoke('slots:sound', value, initializing),
  onSlotSound: cb => ipcRenderer.on('slots:sound', (_event, data) => cb(data)),
  syncTimer: (value, initializing = false) => ipcRenderer.send('slots:timer', value, initializing),
  onTimer: cb => ipcRenderer.on('slots:timer', (_event, value) => cb(value)),
  slotState: () => ipcRenderer.invoke('slots:state'),
  slotCommand: (action, arg) => ipcRenderer.invoke('slots:command', action, arg),
  onSlotState: cb => ipcRenderer.on('slots:update', (_event, data) => cb(data)),
  openShop: (url) => ipcRenderer.send('sniper:open-shop', url),
  toggleBrowser: () => ipcRenderer.send('sniper:browser-toggle'),
  getBrowserState: () => ipcRenderer.invoke('sniper:browser-state'),
  getBrowserInfo: () => ipcRenderer.invoke('sniper:browser-info'),
  getBrowserToolbarState: () => ipcRenderer.invoke('sniper:browser-toolbar-state'),
  browserGo: (url) => ipcRenderer.invoke('sniper:browser-go', url),
  browserBack: () => ipcRenderer.invoke('sniper:browser-back'),
  browserForward: () => ipcRenderer.invoke('sniper:browser-forward'),
  browserReload: () => ipcRenderer.invoke('sniper:browser-reload'),
  browserZoom: (value) => ipcRenderer.invoke('sniper:browser-zoom', value),
  showZoomPopover: () => ipcRenderer.send('sniper:show-zoom'),
  hideZoomPopover: () => ipcRenderer.send('sniper:hide-zoom'),
  browserToggleBookmark: () => ipcRenderer.invoke('sniper:browser-bookmark-toggle'),
  browserRemoveBookmark: (id) => ipcRenderer.invoke('sniper:browser-bookmark-remove', id),
  setHelpDialogOpen: (open) => ipcRenderer.invoke('sniper:help-dialog', Boolean(open)),
  setErrorExportDialogOpen: (open) => ipcRenderer.invoke('sniper:error-export-dialog', Boolean(open)),
  layoutChanged: () => ipcRenderer.send('sniper:layout-changed'),
  start: (payload) => ipcRenderer.send('sniper:start', payload),
  stop: () => ipcRenderer.send('sniper:stop'),
  getCardSummary: () => ipcRenderer.invoke('card:summary'),
  onCardChanged: cb => ipcRenderer.on('card:changed', (_event, summary) => cb(summary)),
  saveCardDetails: (payload) => ipcRenderer.invoke('card:save', payload),
  clearCardDetails: () => ipcRenderer.invoke('card:clear'),
  getAiSettings: () => ipcRenderer.invoke('ai:summary'),
  testAiSettings: payload => invokeAiProbe('ai:test', payload),
  onAiProgress: cb => ipcRenderer.on('ai:progress', (_event, id, message) => {
    if (activeAiRequest === id) cb(message);
  }),
  onAiSettings: cb => ipcRenderer.on('ai:changed', (_event, summary) => cb(summary)),
  saveAiSettings: (payload) => invokeAiProbe('ai:save', payload),
  toggleAiSettings: enabled => ipcRenderer.invoke('ai:toggle', enabled === true),
  clearAiSettings: () => ipcRenderer.invoke('ai:clear'),
  exportErrorReport: (report) => ipcRenderer.invoke('diagnostics:export-error', report),
  onLog: (cb) => ipcRenderer.on('sniper:log', (_e, d) => cb(d)),
  onStatus: (cb) => ipcRenderer.on('sniper:status', (_e, d) => cb(d)),
  onSlots: (cb) => ipcRenderer.on('sniper:slots', (_e, d) => cb(d)),
  onShortcut: (cb) => ipcRenderer.on('sniper:shortcut', (_e, key) => cb(key)),
  onBrowserState: (cb) => ipcRenderer.on('sniper:browser-state', (_e, visible) => cb(visible)),
  onBrowserToolbarState: (cb) => ipcRenderer.on('sniper:browser-toolbar-state', (_e, state) => cb(state)),
  onSettingsDismiss: (cb) => ipcRenderer.on('sniper:dismiss-settings', () => cb())
});
