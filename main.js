const { app, BrowserWindow, WebContentsView, ipcMain, session, safeStorage, desktopCapturer } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { URL } = require('url');
const { classifyProductAvailability, isRetryableAvailabilityError, retryDelayMs, shouldReloadAfterRetry, verificationPollDelayMs } = require('./retry-policy');
const { rankProductCandidates, splitTargetKeyword, targetTextMatches } = require('./product-match');
const { createAiAssistant } = require('./ai-assistant');
const { createZoomPopover } = require('./zoom-popover');
const { createDiscordErrorReporter } = require('./discord-error-reporter');
const { isNaganoMarketHost, isNaganoMarketCartPage, isNaganoMarketTermsCheckbox, isNaganoMarketCheckoutControl } = require('./nagano-market');

const APP_DISPLAY_NAME = '駭客龍購物幫手';
const discordErrorReporter = createDiscordErrorReporter();
app.setName(APP_DISPLAY_NAME);
// Keep the existing data directory stable so saved bookmarks, zoom and the
// encrypted card are not lost when only the visible app name changes.
// The test override keeps fake-card data inside the disposable E2E profile.
app.setPath('userData', process.env.HARRISON_TEST_USER_DATA
  ? path.resolve(process.env.HARRISON_TEST_USER_DATA)
  : path.join(app.getPath('appData'), 'Harrison Shopping Assistant'));

const SHOP_PARTITION = 'persist:chiikawa-storefront';
let mainWindow;
let shopWindow;
let shopView;
let zoomPopover;
let shopViewVisible = true;
let shopPopupWindow;
let shopSession;
let browserPaneVisible = true;
let helpDialogOpen = false;
let errorExportDialogOpen = false;
let activeShopOrigin = '';
let lastShop429 = null;
let isRunning = false;
let isOpeningShop = false;
let stopFlag = false;
let browserBookmarks = [];
let savedCardData = null;
let aiAssistant = null;
let aiRescueUsedThisRun = false;
let cardAutofillInProgress = false;
let storeZoomFactor = 1;
let shopNavigationLoading = false;
let shopBoundsUpdateInProgress = false;
let shopBoundsUpdatePending = false;
let shopBoundsRevision = 0;

function appConfigPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

function normalizeZoomFactor(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return storeZoomFactor;
  return Math.min(2, Math.max(0.5, Math.round((number + Number.EPSILON) * 10) / 10));
}

function loadAppConfig() {
  if (!fs.existsSync(appConfigPath())) {
    storeZoomFactor = 1;
    persistAppConfig();
    return;
  }
  try {
    const config = JSON.parse(fs.readFileSync(appConfigPath(), 'utf8'));
    storeZoomFactor = normalizeZoomFactor(config.storeZoomFactor ?? 1);
  } catch (_) {
    storeZoomFactor = 1;
  }
}

function persistAppConfig() {
  try {
    fs.writeFileSync(appConfigPath(), JSON.stringify({ storeZoomFactor }, null, 2), 'utf8');
  } catch (error) {
    emitLog(`縮放設定無法保存：${error.message}`, 'warn');
  }
}

function setStoreZoom(value) {
  storeZoomFactor = normalizeZoomFactor(value);
  for (const contents of [shopView?.webContents, shopPopupWindow?.webContents]) {
    if (!contents || contents.isDestroyed()) continue;
    try {
      contents.setZoomFactor(storeZoomFactor);
    } catch (_) {}
  }
  persistAppConfig();
  emitBrowserToolbarState();
  showZoomPopover();
  return storeZoomFactor;
}

function showZoomPopover() {
  if (browserPaneVisible && !helpDialogOpen && !errorExportDialogOpen) zoomPopover?.show(storeZoomFactor);
}

function handleZoomCommand(commandUrl) {
  const command = new URL(commandUrl);
  if (command.hostname === 'set') setStoreZoom(command.searchParams.get('value'));
  else if (command.hostname === 'step') setStoreZoom(storeZoomFactor + Number(command.searchParams.get('delta')));
  else if (command.hostname === 'reset') setStoreZoom(1);
}

function savedCardPath() {
  return path.join(app.getPath('userData'), 'payment-card.enc');
}

function getSavedCardSummary() {
  if (!savedCardData) return { saved: false };
  return { saved: true, lastFour: savedCardData.number.slice(-4), expiry: savedCardData.expiry, cardholder: savedCardData.cardholder };
}

function normalizeCardExpiry(value) {
  const raw = String(value || '').trim();
  if (/^(0[1-9]|1[0-2])\/(\d{2}|\d{4})$/.test(raw)) return raw;
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 4 && /^(0[1-9]|1[0-2])/.test(digits)) return `${digits.slice(0, 2)}/${digits.slice(2)}`;
  if (digits.length === 6 && /^(0[1-9]|1[0-2])/.test(digits)) return `${digits.slice(0, 2)}/${digits.slice(2)}`;
  return '';
}

function loadSavedCardData() {
  try {
    if (!safeStorage.isEncryptionAvailable()) return;
    const encrypted = fs.readFileSync(savedCardPath());
    const data = JSON.parse(safeStorage.decryptString(encrypted));
    const number = String(data.number || '').replace(/\D/g, '');
    const expiry = String(data.expiry || '').trim();
    const cardholder = String(data.cardholder || '').trim();
    if (/^\d{12,19}$/.test(number) && /^(0[1-9]|1[0-2])\/(\d{2}|\d{4})$/.test(expiry) && cardholder) {
      savedCardData = { number, expiry, cardholder };
    }
  } catch (_) { savedCardData = null; }
}

ipcMain.handle('card:summary', () => getSavedCardSummary());
ipcMain.handle('card:save', (_event, payload) => {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('此電腦未提供系統加密功能，不能安全保存卡片資料。');
  const number = String(payload?.number || '').replace(/[\s-]/g, '') || savedCardData?.number || '';
  const expiry = normalizeCardExpiry(payload?.expiry) || (!String(payload?.expiry || '').trim() ? savedCardData?.expiry : '');
  const cardholder = String(payload?.cardholder || '').trim().slice(0, 100) || savedCardData?.cardholder || '';
  if (!/^\d{12,19}$/.test(number)) throw new Error('卡號格式不正確，請輸入 12 至 19 位數字。');
  if (!expiry) throw new Error('效期請輸入 MMYY、MMYYYY、MM/YY 或 MM/YYYY，例如 1229 或 12/29。');
  if (!cardholder) throw new Error('請輸入卡片名義人。');
  const encrypted = safeStorage.encryptString(JSON.stringify({ number, expiry, cardholder }));
  fs.writeFileSync(savedCardPath(), encrypted, { mode: 0o600 });
  savedCardData = { number, expiry, cardholder };
  return getSavedCardSummary();
});
ipcMain.handle('card:clear', () => {
  savedCardData = null;
  try { fs.rmSync(savedCardPath(), { force: true }); } catch (_) {}
  return { saved: false };
});

function aiAssistantPath() {
  return path.join(app.getPath('userData'), 'ai-assistant.enc');
}

function getAiAssistant() {
  if (!aiAssistant) {
    aiAssistant = createAiAssistant({ safeStorage, filePath: aiAssistantPath() });
    aiAssistant.load();
  }
  return aiAssistant;
}

ipcMain.handle('ai:summary', () => getAiAssistant().getSummary());
ipcMain.handle('ai:save', (_event, payload) => getAiAssistant().save(payload));
ipcMain.handle('ai:clear', () => getAiAssistant().clear());

function bookmarkStorePath() {
  return path.join(app.getPath('userData'), 'browser-bookmarks.json');
}

function loadBrowserBookmarks() {
  try {
    const rows = JSON.parse(fs.readFileSync(bookmarkStorePath(), 'utf8'));
    browserBookmarks = Array.isArray(rows) ? rows.filter((item) =>
      item && typeof item.id === 'string' && typeof item.title === 'string' && typeof item.url === 'string' &&
      /^https?:\/\//i.test(item.url)
    ).slice(0, 500) : [];
  } catch (_) {
    browserBookmarks = [];
  }
}

function persistBrowserBookmarks() {
  fs.writeFileSync(bookmarkStorePath(), JSON.stringify(browserBookmarks, null, 2), 'utf8');
}

function pushBookmarkUpdate() {
  emitBrowserToolbarState();
}

function getBrowserToolbarState() {
  const contents = shopContents();
  let canGoBack = false;
  let canGoForward = false;
  try {
    canGoBack = Boolean(contents?.navigationHistory?.canGoBack());
    canGoForward = Boolean(contents?.navigationHistory?.canGoForward());
  } catch (_) {}
  const url = contents && !contents.isDestroyed() ? contents.getURL() : '';
  return {
    url,
    title: contents && !contents.isDestroyed() ? contents.getTitle() : '',
    canGoBack,
    canGoForward,
    loading: shopNavigationLoading,
    zoomFactor: storeZoomFactor,
    bookmarks: browserBookmarks,
    currentBookmarked: browserBookmarks.some((item) => item.url === url)
  };
}

function emitBrowserToolbarState() {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
  mainWindow.webContents.send('sniper:browser-toolbar-state', getBrowserToolbarState());
}

function watchShopNavigation(contents) {
  if (!contents || contents.isDestroyed()) return;
  contents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (!isMainFrame) return;
    shopNavigationLoading = true;
    emitBrowserToolbarState();
  });
  for (const eventName of ['did-navigate', 'did-navigate-in-page', 'did-stop-loading', 'page-title-updated']) {
    contents.on(eventName, () => {
      if (eventName === 'did-stop-loading') shopNavigationLoading = false;
      emitBrowserToolbarState();
    });
  }
  contents.on('did-fail-load', (_event, errorCode, _description, _url, isMainFrame) => {
    if (isMainFrame && errorCode !== -3) shopNavigationLoading = false;
    emitBrowserToolbarState();
  });
}

function handleBookmarkCommand(commandUrl) {
  const command = new URL(commandUrl);
  if (command.hostname === 'add') {
    const rawUrl = command.searchParams.get('url') || '';
    const title = (command.searchParams.get('title') || rawUrl).trim().slice(0, 200);
    const pageUrl = new URL(rawUrl);
    const current = new URL(shopContents()?.getURL() || 'about:blank');
    if (!['http:', 'https:'].includes(pageUrl.protocol) || pageUrl.href !== current.href) return;
    if (!browserBookmarks.some((item) => item.url === pageUrl.href)) {
      browserBookmarks.unshift({ id: crypto.randomUUID(), title: title || pageUrl.hostname, url: pageUrl.href });
      browserBookmarks = browserBookmarks.slice(0, 500);
      persistBrowserBookmarks();
      emitLog(`已將「${title || pageUrl.hostname}」加入書籤。`, 'success');
    }
    pushBookmarkUpdate();
  } else if (command.hostname === 'remove') {
    const id = command.searchParams.get('id');
    const before = browserBookmarks.length;
    browserBookmarks = browserBookmarks.filter((item) => item.id !== id);
    if (browserBookmarks.length !== before) {
      persistBrowserBookmarks();
      emitLog('已刪除一個書籤。', 'info');
    }
    pushBookmarkUpdate();
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    title: APP_DISPLAY_NAME,
    width: 1560,
    height: 960,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#090d16',
    autoHideMenuBar: true,
    webPreferences: {
      additionalArguments: ['--helper-version=' + require('./package.json').version],
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  zoomPopover = createZoomPopover(mainWindow, registerShortcutKeys, action => {
    setStoreZoom(action === 'reset' ? 1 : storeZoomFactor + (action === 'in' ? 0.1 : -0.1));
  });
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.webContents.on('did-finish-load', updateShopViewBounds);
  mainWindow.on('closed', () => {
    zoomPopover = null;
    shopPopupWindow = null;
    shopView = null;
    shopWindow = null;
    mainWindow = null;
  });
  registerShortcutKeys(mainWindow.webContents);
}

app.whenReady().then(() => {
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  loadAppConfig();
  loadBrowserBookmarks();
  loadSavedCardData();
  getAiAssistant();
  createWindow();
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitWithStop(ms) {
  const deadline = Date.now() + Math.max(0, ms);
  while (!stopFlag && Date.now() < deadline) {
    await sleep(Math.min(250, deadline - Date.now()));
  }
  return !stopFlag;
}

function retryAfterFromHeaders(headers) {
  const entry = Object.entries(headers || {}).find(([name]) => name.toLowerCase() === 'retry-after');
  const raw = Array.isArray(entry?.[1]) ? entry[1][0] : entry?.[1];
  if (!raw) return 0;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

async function waitForScheduledStart(scheduledAt) {
  if (scheduledAt === null) return !stopFlag;
  if (scheduledAt <= Date.now()) {
    emitLog('設定時間已到或已過，立即開始本批商品。', 'info');
    return !stopFlag;
  }
  emitLog(`已排定於 ${new Date(scheduledAt).toLocaleString()}（電腦本地時間）開始；本批商品會一起等待。`, 'info');
  while (Date.now() < scheduledAt) {
    if (stopFlag) return false;
    if (!await waitWithStop(Math.min(250, Math.max(25, scheduledAt - Date.now())))) return false;
  }
  if (stopFlag) return false;
  emitLog('定時時間已到，開始核對本批商品。', 'success');
  return true;
}

function emitLog(msg, level = 'info') {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const d = new Date();
  const ts = `${d.toTimeString().split(' ')[0]}.${String(d.getMilliseconds()).padStart(3, '0')}`;
  mainWindow.webContents.send('sniper:log', { ts, msg, level });
}

function emitStatus(payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('sniper:status', payload);
}

async function updateShopViewBounds() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  shopBoundsRevision += 1;
  if (shopBoundsUpdateInProgress) {
    shopBoundsUpdatePending = true;
    return;
  }
  shopBoundsUpdateInProgress = true;
  try {
    do {
      shopBoundsUpdatePending = false;
      const revision = shopBoundsRevision;
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const bounds = await mainWindow.webContents.executeJavaScript(`(() => {
        const pane = document.getElementById('shopViewport');
        if (!pane) return null;
        const rect = pane.getBoundingClientRect();
        const style = getComputedStyle(pane);
        const left = parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
        const top = parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop);
        const right = parseFloat(style.borderRightWidth) + parseFloat(style.paddingRight);
        const bottom = parseFloat(style.borderBottomWidth) + parseFloat(style.paddingBottom);
        return { x: Math.round(rect.left + left), y: Math.round(rect.top + top), width: Math.max(0, Math.round(rect.width - left - right)), height: Math.max(0, Math.round(rect.height - top - bottom)) };
      })()`);
      if (revision !== shopBoundsRevision) {
        shopBoundsUpdatePending = true;
        continue;
      }
      if (!bounds) continue;
      zoomPopover?.setViewport(bounds);
      if (!shopView || shopView.webContents.isDestroyed()) continue;
      const current = shopView.getBounds();
      if (current.x !== bounds.x || current.y !== bounds.y || current.width !== bounds.width || current.height !== bounds.height) {
        shopView.setBounds(bounds);
      }
      setShopViewVisibility(browserPaneVisible && !helpDialogOpen && !errorExportDialogOpen && bounds.width > 0 && bounds.height > 0);
    } while (shopBoundsUpdatePending);
  } catch (_) {
  } finally {
    shopBoundsUpdateInProgress = false;
    if (shopBoundsUpdatePending) updateShopViewBounds();
  }
}

function setShopViewVisibility(visible) {
  if (!visible) zoomPopover?.hide();
  if (!shopView || shopView.webContents.isDestroyed()) return;
  const nextVisible = Boolean(visible);
  if (shopViewVisible === nextVisible) return;
  shopViewVisible = nextVisible;
  shopView.setVisible(nextVisible);
}

function setBrowserPaneVisible(visible) {
  browserPaneVisible = Boolean(visible);
  if (!browserPaneVisible) zoomPopover?.hide();
  if (shopView && !shopView.webContents.isDestroyed()) {
    if (!browserPaneVisible) setShopViewVisibility(false);
    else updateShopViewBounds();
  }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('sniper:browser-state', browserPaneVisible);
}

function toggleBrowserPane() {
  setBrowserPaneVisible(!browserPaneVisible);
}

function registerShortcutKeys(contents) {
  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const rawKey = String(input.key || '');
    const keyLower = rawKey.toLowerCase();
    if (keyLower === 'escape') zoomPopover?.hide();
    if ((input.control || input.meta) && !input.alt && ['=', '+', '-', '0'].includes(keyLower)) {
      event.preventDefault();
      if (input.isAutoRepeat) return;
      if (keyLower === '0') setStoreZoom(1);
      else setStoreZoom(storeZoomFactor + (keyLower === '-' ? -0.1 : 0.1));
      return;
    }
    const key = String(input.key || '').toUpperCase();
    if (!['F8', 'F9', 'F10'].includes(key)) return;
    if (input.control || input.meta || input.alt || input.shift) return;
    event.preventDefault();
    if (input.isAutoRepeat) return;
    if (key === 'F10') toggleBrowserPane();
    else if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('sniper:shortcut', key);
  });
}

ipcMain.on('sniper:browser-toggle', toggleBrowserPane);
ipcMain.on('sniper:layout-changed', updateShopViewBounds);
ipcMain.handle('sniper:help-dialog', async (_event, open) => {
  helpDialogOpen = Boolean(open);
  if (helpDialogOpen) setShopViewVisibility(false);
  else await updateShopViewBounds();
  return { open: helpDialogOpen, browserViewVisible: shopViewVisible };
});
ipcMain.handle('sniper:error-export-dialog', async (_event, open) => {
  errorExportDialogOpen = Boolean(open);
  if (errorExportDialogOpen) setShopViewVisibility(false);
  else await updateShopViewBounds();
  return { open: errorExportDialogOpen, browserViewVisible: shopViewVisible };
});
ipcMain.handle('sniper:browser-state', () => browserPaneVisible);
ipcMain.handle('sniper:browser-info', () => ({
  visible: browserPaneVisible,
  viewVisible: shopViewVisible,
  url: shopWindow && !shopWindow.isDestroyed() ? shopWindow.webContents.getURL() : '',
  viewAlive: Boolean(shopView && !shopView.webContents.isDestroyed()),
  bounds: shopView && !shopView.webContents.isDestroyed() ? shopView.getBounds() : null,
  partitionPersistent: Boolean(shopWindow && !shopWindow.isDestroyed() && shopWindow.webContents.session === session.fromPartition(SHOP_PARTITION)),
  zoomFactor: storeZoomFactor
}));
ipcMain.handle('sniper:browser-toolbar-state', () => getBrowserToolbarState());
ipcMain.handle('sniper:browser-go', async (_event, rawUrl) => {
  const url = validateSiteUrl(rawUrl);
  const win = ensureShopWindow(url.origin);
  await win.loadURL(url.href);
  return { url: url.href };
});
ipcMain.handle('sniper:browser-back', () => {
  const contents = shopContents();
  if (contents?.navigationHistory?.canGoBack()) contents.navigationHistory.goBack();
  return getBrowserToolbarState();
});
ipcMain.handle('sniper:browser-forward', () => {
  const contents = shopContents();
  if (contents?.navigationHistory?.canGoForward()) contents.navigationHistory.goForward();
  return getBrowserToolbarState();
});
ipcMain.handle('sniper:browser-reload', () => {
  shopContents()?.reload();
  return true;
});
ipcMain.handle('sniper:browser-zoom', (_event, value) => setStoreZoom(value));
ipcMain.on('sniper:show-zoom', event => {
  if (event.sender === mainWindow?.webContents) showZoomPopover();
});
ipcMain.on('sniper:hide-zoom', event => {
  if (event.sender === mainWindow?.webContents) zoomPopover?.hide();
});
ipcMain.handle('sniper:browser-bookmark-toggle', () => {
  const contents = shopContents();
  const url = contents?.getURL() || '';
  if (!/^https?:\/\//i.test(url)) return getBrowserToolbarState();
  const existing = browserBookmarks.find((item) => item.url === url);
  if (existing) browserBookmarks = browserBookmarks.filter((item) => item.id !== existing.id);
  else browserBookmarks.unshift({ id: crypto.randomUUID(), title: contents.getTitle() || new URL(url).hostname, url });
  persistBrowserBookmarks();
  pushBookmarkUpdate();
  return getBrowserToolbarState();
});
ipcMain.handle('sniper:browser-bookmark-remove', (_event, id) => {
  browserBookmarks = browserBookmarks.filter((item) => item.id !== String(id));
  persistBrowserBookmarks();
  pushBookmarkUpdate();
  return getBrowserToolbarState();
});
ipcMain.handle('sniper:zoom-state', () => storeZoomFactor);
ipcMain.on('sniper:zoom-set', (_event, value) => setStoreZoom(value));

async function captureDiagnosticScreenshot() {
  if (!mainWindow || mainWindow.isDestroyed()) throw new Error('主視窗已關閉，無法截圖。');
  const renderer = mainWindow.webContents;
  const maskId = `diagnostic-mask-${Date.now()}`;
  await renderer.executeJavaScript(`(() => {
    const style = document.createElement('style');
    style.id = ${JSON.stringify(maskId)};
    style.textContent = '#cardNumber,#cardExpiry,#cardholder,#aiApiKey,#cardBadge,#cardSavedStatus { visibility:hidden !important; }';
    document.head.appendChild(style);
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  })()`);
  const storeContents = shopView && !shopView.webContents.isDestroyed() && shopViewVisible ? shopView.webContents : null;
  const storeMaskId = `diagnostic-store-mask-${Date.now()}`;
  let uiImage;
  try {
    await renderer.executeJavaScript(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
    if (storeContents) await storeContents.executeJavaScript(`(() => {
      const style = document.createElement('style');
      style.id = ${JSON.stringify(storeMaskId)};
      style.textContent = 'input,textarea,select,[contenteditable="true"] { color:transparent !important; -webkit-text-fill-color:transparent !important; text-shadow:none !important; }';
      document.head.appendChild(style);
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    })()`);
    // A window thumbnail is composed by the OS and includes the child WebContentsView.
    // This avoids exporting only the parent renderer surface.
    try {
      const bounds = mainWindow.getBounds();
      const sources = await desktopCapturer.getSources({
        types: ['window'],
        thumbnailSize: { width: Math.max(1, bounds.width * 2), height: Math.max(1, bounds.height * 2) },
        fetchWindowIcons: false
      });
      const source = sources.find((item) => item.name === mainWindow.getTitle());
      if (source?.thumbnail && !source.thumbnail.isEmpty()) uiImage = source.thumbnail;
    } catch (_) {}
    if (uiImage) return uiImage.toPNG();

    uiImage = await renderer.capturePage();
    if (!uiImage || uiImage.isEmpty()) throw new Error('無法截取控制台畫面。');
    if (!storeContents) return uiImage.toPNG();
    const storeImage = await storeContents.capturePage();
    if (!storeImage || storeImage.isEmpty()) return uiImage.toPNG();
    const uiSize = uiImage.getSize();
    const contentBounds = mainWindow.getContentBounds();
    const viewBounds = shopView.getBounds();
    const scaleX = uiSize.width / Math.max(1, contentBounds.width);
    const scaleY = uiSize.height / Math.max(1, contentBounds.height);
    const targetX = Math.round(viewBounds.x * scaleX);
    const targetY = Math.round(viewBounds.y * scaleY);
    const targetWidth = Math.round(viewBounds.width * scaleX);
    const targetHeight = Math.round(viewBounds.height * scaleY);
    const uiData = `data:image/png;base64,${uiImage.toPNG().toString('base64')}`;
    const shopData = `data:image/png;base64,${storeImage.toPNG().toString('base64')}`;
    const compositeData = await renderer.executeJavaScript(`(async () => {
      const load = (src) => new Promise((resolve, reject) => { const image = new Image(); image.onload = () => resolve(image); image.onerror = reject; image.src = src; });
      const [base, store] = await Promise.all([load(${JSON.stringify(uiData)}), load(${JSON.stringify(shopData)})]);
      const canvas = document.createElement('canvas');
      canvas.width = ${uiSize.width}; canvas.height = ${uiSize.height};
      const context = canvas.getContext('2d');
      context.drawImage(base, 0, 0, canvas.width, canvas.height);
      context.drawImage(store, ${targetX}, ${targetY}, ${targetWidth}, ${targetHeight});
      return canvas.toDataURL('image/png');
    })()`);
    const encoded = String(compositeData || '').match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/)?.[1];
    if (!encoded) throw new Error('無法合併控制台與商店畫面。');
    return Buffer.from(encoded, 'base64');
  } finally {
    renderer.executeJavaScript(`document.getElementById(${JSON.stringify(maskId)})?.remove()`).catch(() => {});
    storeContents?.executeJavaScript(`document.getElementById(${JSON.stringify(storeMaskId)})?.remove()`).catch(() => {});
  }
}

ipcMain.handle('diagnostics:export-error', async (event, report) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) throw new Error('診斷匯出來源無效。');
  const png = await captureDiagnosticScreenshot();
  if (process.env.HARRISON_TEST_USER_DATA) return { ok: false, testMode: true, screenshotBytes: png.length, flowType: report?.flowType || 'normal' };
  return discordErrorReporter.send({ report: report && typeof report === 'object' ? report : {}, png });
});

function emitSlots(slots) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('sniper:slots', slots);
}

function normalizeText(value) {
  return String(value || '')
    .normalize('NFKC')
    .replace(/[（）]/g, (character) => character === '（' ? '(' : ')')
    .toLocaleLowerCase()
    .replace(/[\s\u3000]+/g, '');
}

function productSearchDiagnostics(keyword, cards, catalogCache) {
  const candidates = [...(Array.isArray(cards) ? cards : []), ...(Array.isArray(catalogCache?.cards) ? catalogCache.cards : [])];
  const names = [...new Set(candidates.map((card) => String(card.title || card.searchText || '').replace(/\s+/g, ' ').trim()).filter(Boolean))].slice(0, 5);
  let pageUrl = '網址無法讀取';
  try { pageUrl = shopWindow?.webContents.getURL() || pageUrl; } catch (_) {}
  return `找不到「${keyword}」；目前頁面：${pageUrl}；候選商品：${names.length ? names.join('｜') : '目前頁面沒有擷取到商品卡片'}。`;
}

function normalizeVariantId(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const digits = raw.match(/\d+/g)?.join('') || '';
  return digits || raw.toLowerCase();
}

function cartItemSearchText(item) {
  return [
    item?.title,
    item?.productTitle,
    item?.variantTitle,
    ...(Array.isArray(item?.options) ? item.options : []),
    item?.searchText
  ].filter(Boolean).join(' ');
}

function expectedCartTextTerms(expected) {
  const keyword = normalizeText(expected?.keyword || expected?.title || '');
  const title = normalizeText(expected?.title || '');
  const bareKeyword = keyword.replace(/[\p{P}\p{S}]+/gu, '');
  const suffix = title && keyword.startsWith(title)
    ? keyword.slice(title.length).replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, '')
    : '';
  return [...new Set([keyword, bareKeyword, suffix].filter((term) => term.length >= 2))];
}

function cartItemMatchesExpected(item, expected) {
  const expectedId = normalizeVariantId(expected?.variantId);
  const actualId = normalizeVariantId(item?.variantId);
  if (expectedId && actualId && expectedId === actualId) return true;

  const productTitle = normalizeText(item?.productTitle || '');
  const derivedVariantTerms = [expected?.keyword, expected?.title]
    .map((value) => normalizeText(value || ''))
    .filter((value) => productTitle && value.startsWith(productTitle))
    .map((value) => value.slice(productTitle.length).replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, ''));
  const terms = [...new Set([...expectedCartTextTerms(expected), ...derivedVariantTerms].filter((term) => term.length >= 2))];
  if (!terms.length) return false;
  const variantText = normalizeText([
    item?.variantTitle,
    ...(Array.isArray(item?.options) ? item.options : []),
    item?.title && item?.productTitle && normalizeText(item.title) !== normalizeText(item.productTitle) ? item.title : ''
  ].filter(Boolean).join(' '));
  const expectedText = normalizeText(expected?.keyword || expected?.title || '');
  const variantLabels = [item?.variantTitle, ...(Array.isArray(item?.options) ? item.options : [])]
    .filter(Boolean)
    .flatMap((value) => String(value).split(/[:：]/).map((part) => normalizeText(part)))
    .filter((value) => value.length >= 2);

  // If both IDs exist but differ, only a variant-specific name/option can
  // serve as fallback; a shared product title alone must not match siblings.
  if (expectedId && actualId) {
    return terms.some((term) => variantText.includes(term)) || variantLabels.some((label) => expectedText.includes(label));
  }
  const fullText = normalizeText(cartItemSearchText(item));
  return terms.some((term) => fullText.includes(term));
}

function cartQuantityForExpected(items, expected) {
  if (!Array.isArray(items)) return 0;
  return items.reduce((sum, item) => cartItemMatchesExpected(item, expected) ? sum + (Number(item.quantity) || 0) : sum, 0);
}

function formatCartItemDiagnostics(items, limit = 8) {
  if (!Array.isArray(items) || !items.length) return '購物車未讀到品項';
  return items.slice(0, limit).map((item) => {
    const title = String(item.productTitle || item.title || '未命名商品').trim();
    const variant = String(item.variantTitle || (item.options || []).filter(Boolean).join('/') || '').trim();
    const detail = variant && normalizeText(variant) !== normalizeText(title) ? `／${variant}` : '';
    const id = item.variantId ? ` [款式ID ${String(item.variantId)}]` : '';
    return `${title}${detail} ×${Number(item.quantity) || 0}${id}`;
  }).join('；') + (items.length > limit ? `；另有 ${items.length - limit} 項` : '');
}

function formatShopifyAddResponseItems(items) {
  if (!Array.isArray(items) || !items.length) return '回應未提供品項明細';
  return items.slice(0, 8).map((item) => {
    const title = String(item.product_title || item.title || '未命名商品').trim();
    const variant = String(item.variant_title || item.options_with_values?.map?.((option) => option.value || option.name).filter(Boolean).join('/') || '').trim();
    const detail = variant && normalizeText(variant) !== normalizeText(title) ? `／${variant}` : '';
    const id = item.variant_id ?? item.id ?? '未知';
    return `${title}${detail} ×${Number(item.quantity) || 0} [款式ID ${String(id)}]`;
  }).join('；') + (items.length > 8 ? `；另有 ${items.length - 8} 項` : '');
}

function validateSiteUrl(raw) {
  const url = new URL(String(raw || '').trim());
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('網址必須使用 http 或 https');
  }
  url.hash = '';
  return url;
}

function shopContents() {
  return shopWindow && !shopWindow.isDestroyed() ? shopWindow.webContents : null;
}

function handleShopWindowOpen({ url }) {
  if (url.startsWith('harrison-zoom://')) {
    try { handleZoomCommand(url); } catch (_) {}
    return { action: 'deny' };
  }
  if (url.startsWith('harrison-bookmark://')) {
    try { handleBookmarkCommand(url); } catch (error) { emitLog(`書籤操作失敗：${error.message}`, 'error'); pushBookmarkUpdate(); }
    return { action: 'deny' };
  }
  if (url.startsWith('harrison-navigation://')) {
    const action = new URL(url).hostname;
    const history = shopContents()?.navigationHistory;
    if (action === 'back' && history?.canGoBack()) history.goBack();
    if (action === 'forward' && history?.canGoForward()) history.goForward();
    return { action: 'deny' };
  }
  return { action: 'allow' };
}

function installNavigationLayerFix(contents) {
  if (!contents || contents.isDestroyed()) return;
  contents.executeJavaScript(`(() => {
    if (window.__sniperNavigationLayerFix) return;
    window.__sniperNavigationLayerFix = true;
    let lastZoomWheelAt = 0;
    document.addEventListener('wheel', (event) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const now = Date.now();
      if (now - lastZoomWheelAt < 65) return;
      lastZoomWheelAt = now;
      const delta = event.deltaY < 0 ? 0.1 : -0.1;
      try { window.open('harrison-zoom://step?delta=' + encodeURIComponent(String(delta))); } catch (_) {}
    }, { capture: true, passive: false });
    const active = new Map();
    const read = (element, property) => ({ value: element.style.getPropertyValue(property), priority: element.style.getPropertyPriority(property) });
    const restore = (element, property, saved) => saved.value ? element.style.setProperty(property, saved.value, saved.priority) : element.style.removeProperty(property);
    const refresh = () => {
      const selector = '[role="menu"],[role="listbox"],[class*="dropdown"],[class*="submenu"],[class*="sub-menu"],[class*="mega-menu"],li:hover > ul,li:hover > div';
      const next = new Set();
      for (const root of document.querySelectorAll('header,[role="banner"],nav,[class*="header"],[id*="header"],[class*="gnav"],[class*="global-nav"]')) {
        const rect = root.getBoundingClientRect();
        if (rect.width < Math.min(240, innerWidth * .45) || rect.top > innerHeight * .45) continue;
        const expanded = root.querySelector('[aria-expanded="true"]');
        const openMenu = [...root.querySelectorAll(selector)].some((item) => {
          const style = getComputedStyle(item), box = item.getBoundingClientRect();
          return style.display !== 'none' && style.visibility !== 'hidden' && box.width > 80 && box.height > 20;
        });
        if (!expanded && !(root.matches(':hover') && openMenu)) continue;
        const host = root.closest('header,[role="banner"],[class*="header"],[id*="header"]') || root;
        next.add(host);
      }
      for (const [element, saved] of active) {
        if (element.isConnected && next.has(element)) continue;
        restore(element, 'position', saved.position); restore(element, 'z-index', saved.zIndex); restore(element, 'isolation', saved.isolation);
        active.delete(element);
      }
      for (const element of next) {
        if (!active.has(element)) active.set(element, { position:read(element,'position'), zIndex:read(element,'z-index'), isolation:read(element,'isolation') });
        if (getComputedStyle(element).position === 'static') element.style.setProperty('position','relative','important');
        element.style.setProperty('z-index','2147483000','important');
        element.style.setProperty('isolation','isolate','important');
      }
    };
    let queued = false;
    const schedule = () => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; refresh(); }); };
    for (const type of ['pointerover','pointerout','focusin','click']) document.addEventListener(type, schedule, true);
    schedule();
  })()`).catch(() => {});
}

function ensureShopWindow(origin) {
  if (activeShopOrigin !== origin) lastShop429 = null;
  activeShopOrigin = origin;

  if (!shopWindow || shopWindow.isDestroyed()) {
    shopView = new WebContentsView({
      webPreferences: {
        partition: SHOP_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
    shopViewVisible = !helpDialogOpen && !errorExportDialogOpen;
    shopView.webContents.setZoomFactor(storeZoomFactor);
    mainWindow.contentView.addChildView(shopView);
    shopView.setVisible(shopViewVisible);
    shopView.webContents.on('focus', () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('sniper:dismiss-settings');
    });
    shopView.webContents.on('input-event', (_event, input) => {
      if (input.type === 'mouseDown' || input.type === 'touchStart') zoomPopover?.hide();
    });
    shopView.webContents.on('did-start-navigation', event => {
      if (event.isMainFrame) zoomPopover?.hide();
    });
    shopWindow = {
      get webContents() {
        return shopPopupWindow && !shopPopupWindow.isDestroyed() ? shopPopupWindow.webContents : shopView?.webContents;
      },
      isDestroyed() { return !this.webContents || this.webContents.isDestroyed(); },
      loadURL(url) { return this.webContents.loadURL(url); },
      show() { mainWindow?.show(); shopPopupWindow?.show(); },
      focus() { this.webContents?.focus(); }
    };
    updateShopViewBounds();
    shopWindow.webContents.setWindowOpenHandler(handleShopWindowOpen);
    watchShopNavigation(shopView.webContents);
    shopView.webContents.on('dom-ready', () => installNavigationLayerFix(shopView?.webContents));
    shopWindow.webContents.on('did-create-window', (childWindow, details) => {
      let popupUrl;
      try { popupUrl = new URL(details.url); } catch (_) { return; }
      if (!/checkout|checkouts/i.test(popupUrl.pathname) && !/checkout/i.test(popupUrl.hostname)) return;
      shopPopupWindow = childWindow;
      childWindow.on('closed', () => { if (shopPopupWindow === childWindow) shopPopupWindow = null; });
      registerShortcutKeys(childWindow.webContents);
      childWindow.webContents.setWindowOpenHandler(handleShopWindowOpen);
      childWindow.webContents.setZoomFactor(storeZoomFactor);
      watchShopNavigation(childWindow.webContents);
      childWindow.webContents.on('dom-ready', () => installNavigationLayerFix(childWindow.webContents));
      childWindow.webContents.on('focus', () => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('sniper:dismiss-settings');
      });
      childWindow.webContents.on('did-navigate', scheduleCardAutofill);
      childWindow.webContents.on('did-navigate-in-page', scheduleCardAutofill);
    });
    shopWindow.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const key = String(input.key || '').toLowerCase();
      const reloadKey = key === 'f5' || (key === 'r' && input.control);
      const backKey = key === 'arrowleft' && input.alt;
      const forwardKey = key === 'arrowright' && input.alt;
      if (reloadKey) {
        event.preventDefault();
        shopWindow?.webContents.reload();
      } else if (backKey && shopWindow?.webContents.navigationHistory.canGoBack()) {
        event.preventDefault();
        shopWindow.webContents.navigationHistory.goBack();
      } else if (forwardKey && shopWindow?.webContents.navigationHistory.canGoForward()) {
        event.preventDefault();
        shopWindow.webContents.navigationHistory.goForward();
      }
    });
    registerShortcutKeys(shopView.webContents);
    const scheduleCardAutofill = (_event, url) => {
      if (!savedCardData || !/checkout|checkouts/i.test(String(url || ''))) return;
      setTimeout(async () => {
        const result = await autofillSavedCardData();
        if (!result.saved || !result.filled.length) return;
        emitLog(result.filled.length === 3
          ? '已在結帳頁填入加密保存的卡片資料；安全碼仍需手動輸入。'
          : `結帳頁已填入部分卡片資料（${result.filled.length}/3）；請檢查並手動補齊。`, result.filled.length === 3 ? 'success' : 'warn');
      }, 300);
    };
    shopWindow.webContents.on('did-navigate', scheduleCardAutofill);
    shopWindow.webContents.on('did-navigate-in-page', scheduleCardAutofill);
    shopWindow.webContents.on('destroyed', () => {
      if (shopPopupWindow) shopPopupWindow = null;
      shopView = null;
      shopWindow = null;
    });
  } else {
    shopWindow.show();
    if (!isRunning) shopWindow.focus();
  }

  const storeSession = shopWindow.webContents.session;
  if (shopSession !== storeSession) {
    shopSession = storeSession;
    shopSession.webRequest.onHeadersReceived({ urls: ['*://*/*'] }, (details, callback) => {
      if (details.statusCode === 429) {
        try {
          if (new URL(details.url).origin === activeShopOrigin) {
            lastShop429 = { url: details.url, retryAfterMs: retryAfterFromHeaders(details.responseHeaders) };
          }
        } catch (_) {}
      }
      callback({ responseHeaders: details.responseHeaders });
    });
  }

  return shopWindow;
}

async function checkShopResponse() {
  if (lastShop429) {
    const response = lastShop429;
    lastShop429 = null;
    const err = new Error('商店暫時限流（HTTP 429）');
    err.status = 429;
    err.url = typeof response === 'string' ? response : response.url;
    err.retryAfterMs = typeof response === 'string' ? 0 : response.retryAfterMs;
    throw err;
  }
  if (!shopWindow || shopWindow.isDestroyed()) throw new Error('商店視窗已關閉');
  const pageText = await shopWindow.webContents.executeJavaScript(
    '(document.body ? document.body.innerText : "").slice(0, 2000)'
  );
  if (/too many requests|http\s*429|請求過多/i.test(pageText)) {
    const err = new Error('商店頁面回報 HTTP 429');
    err.status = 429;
    throw err;
  }
}

async function inspectCaptchaPage() {
  const contents = shopContents();
  if (!contents) return { isCaptcha: false };
  try {
    return await contents.executeJavaScript(`(() => {
      const title = document.title || '';
      const url = location.href;
      const text = (document.body?.innerText || '').slice(0, 12000);
      const haystack = (title + '\\n' + url + '\\n' + text).normalize('NFKC').toLocaleLowerCase();
      const hasChallengeToken = Array.from(document.querySelectorAll('textarea[name="g-recaptcha-response"],textarea[name="h-captcha-response"],input[name="cf-turnstile-response"]'))
        .some((field) => String(field.value || '').trim().length >= 20);
      const providerFrame = Array.from(document.querySelectorAll('iframe[src]')).some((frame) => /recaptcha|hcaptcha|turnstile|challenge-platform/i.test(frame.src || ''));
      const widget = Boolean(document.querySelector('.g-recaptcha,[data-sitekey],.h-captcha,[data-hcaptcha-widget-id],.cf-turnstile,[data-turnstile-sitekey]'));
      const challengeText = /captcha.{0,50}(?:solve|解決|解いて|続行|continue)|(?:solve|解決).{0,50}captcha|verify.{0,40}(?:human|人間)|human.{0,30}verification|私は人間|私はロボットではありません|人間であることを確認|画像認証|驗證碼|驗證您是人類/i.test(haystack);
      const challengeRoute = /captcha|challenge|verify-human|checkpoint/i.test(new URL(url).pathname + ' ' + new URL(url).hostname);
      const isCaptcha = !hasChallengeToken && (challengeText || providerFrame || widget || challengeRoute);
      return { isCaptcha, title, url, excerpt: isCaptcha ? text.slice(0, 180) : '' };
    })()`);
  } catch (_) {
    return { isCaptcha: false };
  }
}

async function waitForCaptchaToClear() {
  let announced = false;
  while (!stopFlag) {
    const captcha = await inspectCaptchaPage();
    if (!captcha.isCaptcha) {
      if (announced) {
        emitLog('驗證頁已解除，接續原購物流程。', 'success');
        emitStatus({ phase: isRunning ? 'running' : 'idle' });
      }
      return true;
    }
    if (!announced) {
      announced = true;
      emitLog('偵測到驗證碼，請手動完成驗證；程式已安全暫停，不會點擊驗證或其他頁面按鈕。完成後會自動接續，按 F9 可停止。', 'warn');
      emitStatus({ phase: 'waiting-captcha' });
    }
    // Keep the challenge page and its session untouched. Only observe it until
    // the user completes the challenge or presses F9.
    if (!await waitWithStop(750)) break;
  }
  const error = new Error('已手動停止驗證碼等待，未送出訂單或付款。');
  error.code = 'MANUAL_STOP';
  throw error;
}

async function inspectQueuePage() {
  if (!shopWindow || shopWindow.isDestroyed()) return { isQueue: false };
  try {
    return await shopWindow.webContents.executeJavaScript(`(() => {
      const text = (document.body?.innerText || '').slice(0, 12000);
      const title = document.title || '';
      const haystack = (title + '\\n' + text).normalize('NFKC').toLocaleLowerCase();
      const signals = ['you are in the queue', 'you are now in the queue', 'waiting room', 'virtual waiting room', 'queue status', 'your estimated wait', 'line position', 'アクセスが集中', '順番待ち', '順番にご案内', '順番が来るまで', 'ただいま混雑', 'ただいまアクセスが集中', '混雑緩和のため', '待合室'];
      const routeHint = location.pathname.toLocaleLowerCase().split('/').some((part) => ['queue', 'waiting-room', 'waiting_room', 'line'].includes(part));
      const isQueue = signals.some((signal) => haystack.includes(signal)) || (routeHint && ['please wait', 'お待ち', '順番', 'queue', 'waiting'].some((signal) => haystack.includes(signal)));
      return { isQueue, title, url: location.href, excerpt: isQueue ? text.slice(0, 180) : '' };
    })()`);
  } catch (_) {
    return { isQueue: false };
  }
}

async function waitForQueueToClear() {
  let announced = false;
  while (!stopFlag) {
    await waitForCaptchaToClear();
    const queue = await inspectQueuePage();
    if (!queue.isQueue) {
      if (announced) {
        emitLog('商店排隊已結束，接續核對商品。', 'success');
        if (isRunning) emitStatus({ phase: 'running' });
      }
      return true;
    }
    if (!announced) {
      announced = true;
      emitLog('偵測到商店排隊等待畫面；保留目前頁面、不重新整理，等待商店放行。按「停止」可取消。', 'warn');
      if (isRunning) emitStatus({ phase: 'waiting-queue' });
    }
    // Queue pages often advance themselves when a place is available. Poll the
    // rendered page only; never reload or navigate while the queue is active.
    if (!await waitWithStop(1000)) break;
  }
  const error = new Error('已手動停止排隊等待。');
  error.code = 'MANUAL_STOP';
  throw error;
}

async function navigateShop(url, { forceReload = false } = {}) {
  const win = ensureShopWindow(new URL(url).origin);
  // Do not replace a queue page that is already holding this storefront's
  // session token. Wait for the merchant queue to release it first.
  if (win.webContents.getURL() && !win.webContents.getURL().startsWith('about:')) {
    await waitForCaptchaToClear();
    await waitForQueueToClear();
  }
  let currentUrl = '';
  try { currentUrl = new URL(win.webContents.getURL()).toString(); } catch (_) {}
  const targetUrl = new URL(url).toString();
  if (forceReload || currentUrl !== targetUrl) {
    lastShop429 = null;
    try {
      await win.loadURL(targetUrl);
    } catch (error) {
      if (lastShop429) await checkShopResponse();
      throw error;
    }
  }
  await checkShopResponse();
  await waitForCaptchaToClear();
  await waitForQueueToClear();
  return win;
}

async function extractProductCards() {
  if (!shopWindow || shopWindow.isDestroyed()) throw new Error('商店視窗已關閉');
  return shopWindow.webContents.executeJavaScript(`(() => {
    const anchors = Array.from(document.querySelectorAll('a[href]'))
      .filter((a) => {
        try {
          const url = new URL(a.href);
          const path = url.pathname.toLowerCase();
          return url.origin === location.origin && /\\/products?\\/[^/?#]+/.test(path);
        }
        catch (_) { return false; }
      });
    const output = [];
    for (const a of anchors) {
      let best = a;
      for (let node = a, depth = 0; node && depth < 6; node = node.parentElement, depth += 1) {
        const text = String(node.innerText || node.textContent || '').trim();
        const productLinks = Array.from(node.querySelectorAll('a[href]')).filter((link) => {
          try { return new URL(link.href).pathname.toLowerCase().includes('/product'); } catch (_) { return false; }
        }).length + (node.matches('a[href]') ? 1 : 0);
        const hasTitleNode = node.querySelector('h1,h2,h3,h4,[itemprop="name"],[class*="product-title" i],[class*="card__heading" i],[class*="product-item__title" i],[data-product-title]');
        if (text && text.length < 1800 && productLinks <= 1 && node.querySelector('img')) {
          best = node;
          if (hasTitleNode || text.length > 80) break;
        }
      }
      const titleSelector = 'h1,h2,h3,h4,[itemprop="name"],[class*="product-title" i],[class*="card__heading" i],[class*="product-item__title" i],[class*="item-name" i],[class*="goods-name" i],[data-product-title]';
      const relatedAnchors = Array.from(best.querySelectorAll('a[href]')).filter((link) => {
        try { return new URL(link.href).pathname === new URL(a.href).pathname; } catch (_) { return false; }
      });
      if (best.matches('a[href]')) relatedAnchors.unshift(best);
      const titleParts = [
        ...Array.from(best.querySelectorAll(titleSelector)).map((node) => node.innerText || node.textContent || ''),
        ...relatedAnchors.map((link) => link.innerText || link.textContent || link.getAttribute('title') || ''),
        a.getAttribute('title') || '',
        ...Array.from(best.querySelectorAll('img[alt]')).map((img) => img.alt || '')
      ].map((value) => String(value).replace(/\\s+/g, ' ').trim()).filter(Boolean);
      const title = [...new Set(titleParts)].sort((left, right) => right.length - left.length).join(' ').replace(/\\s+/g, ' ').trim();
      const imageText = Array.from(best.querySelectorAll('img')).map((img) => img.alt || '').join(' ');
      const cardText = String(best.innerText || best.textContent || '').trim().replace(/\\s+/g, ' ');
      output.push({ href: a.href, title, imageText, cardText });
    }
    return output;
  })()`);
}

function selectMatchingProduct(cards, keyword, origin) {
  const needle = normalizeText(keyword);
  const byPath = new Map();
  for (const card of cards) {
    let parsed;
    try {
      parsed = new URL(card.href);
    } catch (_) {
      continue;
    }
    if (parsed.origin !== origin || /\/(?:cart|account|login|register|search|wishlist|favorites?|pages|blogs|collections)(?:\/|$)/i.test(parsed.pathname)) continue;
    const item = byPath.get(parsed.pathname) || { href: parsed.href, title: '', imageText: '', cardText: '', searchText: '' };
    const mergeText = (left, right) => [...new Set([left, right].map((value) => String(value || '').trim()).filter(Boolean))].join(' ');
    if (!item.title || String(card.title || '').length > item.title.length) item.title = String(card.title || '').trim();
    item.imageText = mergeText(item.imageText, card.imageText);
    item.cardText = mergeText(item.cardText, card.cardText);
    item.searchText = mergeText(item.searchText, `${card.title || ''} ${card.imageText || ''} ${card.cardText || ''} ${card.searchText || ''}`);
    byPath.set(parsed.pathname, item);
  }

  const ranking = rankProductCandidates(Array.from(byPath.values()), keyword);
  if (!ranking.candidate && ranking.ambiguous) {
    const choices = ranking.matches.slice(0, 5).map((card) => `${card.title || card.searchText} (${card.href})`).join('；');
    throw new Error(`找到多個同等符合「${keyword}」的商品：${choices}。請補上款式或更完整名稱；程式沒有加購任何商品。`);
  }
  return ranking.candidate;
}

async function inspectProductPage(keyword, retryCount = 0, variantHint = null) {
  if (!shopWindow || shopWindow.isDestroyed()) throw new Error('商店視窗已關閉');
  const pageHost = new URL(shopWindow.webContents.getURL()).hostname.toLowerCase();
  const isPocketStore = pageHost === 'chiikawa-pocket-goods-store.com' || pageHost.endsWith('.chiikawa-pocket-goods-store.com');
  let product;
  try {
    if (isPocketStore) {
      // This store is a Next.js storefront, not a Shopify theme. Keep its
      // inspection scoped to the actual product page; walking every node,
      // iframe and shadow root can fail on its client-rendered component tree.
      product = await shopWindow.webContents.executeJavaScript(`(() => {
        try {
        const clean = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
        const normalized = (value) => clean(value).normalize('NFKC').toLocaleLowerCase();
        const keyword = ${JSON.stringify(keyword)};
        const visible = (el) => {
          try { const r = el.getBoundingClientRect(); const s = el.ownerDocument.defaultView.getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0; }
          catch (_) { return false; }
        };
        const heading = Array.from(document.querySelectorAll('h1,[itemprop="name"]'))
          .map((el) => clean(el?.textContent)).filter(Boolean);
        const metaTitle = clean(document.querySelector('meta[property="og:title"]')?.getAttribute('content'));
        const titleCandidates = [...heading, metaTitle, clean(document.title)].filter(Boolean);
        const title = titleCandidates.find((candidate) => normalized(candidate).includes(normalized(keyword))) ||
          titleCandidates.find((candidate) => !/最近見た商品|おすすめ商品|関連商品|recently viewed|recommended/i.test(candidate)) || titleCandidates[0] || '';
        const buttons = Array.from(document.querySelectorAll('button,[role="button"],input[type="submit"]')).filter(visible);
        const label = (el) => clean(el?.innerText || el?.value || el?.getAttribute?.('aria-label') || el?.getAttribute?.('title') || el?.textContent);
        const titleHeading = Array.from(document.querySelectorAll('h1,[itemprop="name"]')).find((el) => normalized(el.textContent).includes(normalized(keyword)));
        const distanceTo = (first, second) => {
          const ancestors = new Map(); let depth = 0;
          for (let node = first; node; node = node.parentElement) ancestors.set(node, depth++);
          depth = 0;
          for (let node = second; node; node = node.parentElement) { if (ancestors.has(node)) return ancestors.get(node) + depth; depth += 1; }
          return Number.MAX_SAFE_INTEGER;
        };
        const addButtons = buttons.filter((el) => /カートに入れる/.test(label(el)));
        const button = titleHeading && addButtons.length
          ? addButtons.sort((a, b) => distanceTo(a, titleHeading) - distanceTo(b, titleHeading))[0]
          : addButtons[0];
        const context = button?.closest('form') || button?.parentElement?.parentElement?.parentElement || document.querySelector('main') || document.body;
        const quantitySelector = 'input[type="number"],input[inputmode="numeric"],input[name*="quantity" i],input[aria-label*="quantity" i],input[aria-label*="数量"],select[name*="quantity" i],select[aria-label*="数量"]';
        const quantity = context?.querySelector(quantitySelector) || document.querySelector(quantitySelector);
        const pageText = clean((context?.textContent || document.body?.textContent || '').slice(0, 12000));
        const checkbox = Array.from((context || document).querySelectorAll('input[type="checkbox"]')).filter((el) => {
          const text = clean(el?.getAttribute?.('aria-label') || el?.parentElement?.textContent || '');
          return /同意|注意事項|規約|agree|consent/i.test(text);
        });
        const limitMatch = pageText.match(/(?:1|一)会計につき各?\\s*(\\d[\\d,]*)\\s*(?:個|点)/i);
        const rawLimit = limitMatch ? Number(limitMatch[1].replace(/,/g, '')) : NaN;
        return {
          title, url: location.href, buttonText: button ? label(button) : '', buttonId: button?.id || '',
          buttonDisabled: !button || !!button.disabled || button.getAttribute('aria-disabled') === 'true',
          // The page also shows sold-out sibling character variants. Only use
          // the selected product's own add button or its heading block as stock
          // evidence; scanning the surrounding page produces false sold-outs.
          isSoldOut: button
            ? /売り切れ|品切れ|在庫切れ|sold out/i.test(label(button))
            : /売り切れ|品切れ|在庫切れ|sold out/i.test(clean(document.querySelector('h1')?.parentElement?.parentElement?.textContent)),
          limitReached: /購入上限に達|購入制限に達|上限に達しました/i.test(pageText),
          availabilityText: pageText,
          requiredChecks: checkbox.filter((el) => !el.checked).map((el) => clean(el.getAttribute('aria-label') || el.parentElement?.textContent || '')),
          needsManualSelection: false, candidateButtons: buttons.slice(0, 30).map((el) => ({ text: label(el), disabled: !!el.disabled })),
          quantityTag: quantity?.tagName?.toLowerCase() || '', quantityValue: quantity?.value || '', quantityMax: quantity?.getAttribute('max') || '',
          quantityOptions: quantity?.tagName === 'SELECT' ? Array.from(quantity.options).map((o) => o.value) : [],
          purchaseLimit: Number.isSafeInteger(rawLimit) && rawLimit > 0 ? rawLimit : null,
          variantId: '', localStockText: clean(button?.closest('form')?.textContent || '')
        };
        } catch (error) {
          return { scriptError: String(error?.stack || error?.message || error) };
        }
      })()`);
    } else {
      product = await shopWindow.webContents.executeJavaScript(`(() => {
    try {
    const title = (document.querySelector('h1')?.innerText || document.title || '').trim();
    const addPattern = /カート.{0,8}(?:入れる|追加)|(?:入れる|追加).{0,8}カート|add to cart|add to bag|加入購物車|加入購物袋/i;
    const all = [];
    const visitedRoots = new Set();
    const visit = (root) => {
      if (!root?.querySelectorAll || visitedRoots.has(root)) return;
      visitedRoots.add(root);
      for (const el of root.querySelectorAll('*')) {
        all.push(el);
        if (el.shadowRoot) visit(el.shadowRoot);
        if (el.tagName === 'IFRAME') {
          try { if (el.contentDocument) visit(el.contentDocument); } catch (_) {}
        }
      }
    };
    visit(document);
    const labelOf = (el) => {
      const labelledBy = (el.getAttribute('aria-labelledby') || '').split(/\\s+/).filter(Boolean)
        .map((id) => el.getRootNode()?.getElementById?.(id) || document.getElementById(id))
        .map((node) => node?.innerText || node?.textContent || '').join(' ');
      return [el.innerText, el.textContent, el.value, el.getAttribute('aria-label'), labelledBy, el.getAttribute('title')]
        .filter(Boolean).join(' ').trim().replace(/\\s+/g, ' ');
    };
    const forms = all.filter((el) => el.tagName === 'FORM');
    const heading = document.querySelector('main h1, [role="main"] h1, h1');
    const mainProductRoot = heading?.closest('main,[role="main"]') || null;
    const allProductForms = forms.filter((f) => /cart\\/add/i.test(f.getAttribute('action') || '') || f.querySelector('[name="id"]'));
    const productForms = mainProductRoot ? allProductForms.filter((form) => mainProductRoot.contains(form)) : allProductForms;
    const controls = all.filter((el) => el.matches('button,input[type="submit"],input[type="button"],[role="button"],a[role="button"],[tabindex="0"]'));
    const isVisible = (el) => {
      const style = el.ownerDocument.defaultView.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
    };
    const soldOutPattern = /sold out|売り切れ|品切れ|在庫切れ|售完|缺貨|在庫なし/i;
    const distanceTo = (first, second) => {
      if (!first || !second) return Number.MAX_SAFE_INTEGER;
      const ancestors = new Map(); let depth = 0;
      for (let node = first; node; node = node.parentElement) ancestors.set(node, depth++);
      depth = 0;
      for (let node = second; node; node = node.parentElement) { if (ancestors.has(node)) return ancestors.get(node) + depth; depth += 1; }
      return Number.MAX_SAFE_INTEGER;
    };
    const addCandidates = controls.filter((el) => isVisible(el) && (!mainProductRoot || mainProductRoot.contains(el)) && (addPattern.test(labelOf(el)) || /(?:add.to.cart|addtocart|cart.*add|add.*cart)/i.test(String(el.id || '') + ' ' + String(el.className || '') + ' ' + (el.getAttribute('data-testid') || ''))));
    // Product pages can contain recommendation cards with their own add buttons.
    // Rank by proximity to the page's main product title and a matching variant
    // form, instead of taking the first add button anywhere in the document.
    const button = addCandidates.sort((a, b) => {
      const score = (el) => {
        const candidateForm = el.closest('form');
        const hasVariantForm = !!candidateForm?.querySelector('[name="id"]');
        const isProductInfo = !!el.closest('product-info,[data-product-information],.product__info-wrapper');
        return (hasVariantForm ? 0 : 100000) + (isProductInfo ? 0 : 10000) + distanceTo(el, heading);
      };
      return score(a) - score(b);
    })[0];
    // Some storefronts use icon-only submit controls, so their button has no
    // readable label. Only fall back to a submit inside a Shopify product form
    // (/cart/add or a form carrying a variant id) to avoid clicking unrelated
    // newsletter, search, or checkout controls.
    const productFormSubmit = productForms
      .map((candidate) => candidate.querySelector('[name="add"],button[type="submit"],input[type="submit"]'))
      .filter((el) => el && isVisible(el) && !soldOutPattern.test(labelOf(el)) && !/checkout|購入手続|レジに進む|結帳/i.test(labelOf(el)))
      .sort((a, b) => distanceTo(a, heading) - distanceTo(b, heading))[0];
    const form = button?.closest('form') || productFormSubmit?.closest('form') || null;
    const selectedButton = button || productFormSubmit;
    const nearestProductForm = productForms
      .filter((candidate) => candidate.querySelector('[name="id"]'))
      .sort((a, b) => distanceTo(a, heading) - distanceTo(b, heading))[0] || null;
    const productForm = form?.querySelector('[name="id"]') ? form : nearestProductForm || form;
    const scope = button?.getRootNode() || document;
    const productScope = button?.closest('product-info') || form || scope.querySelector?.('product-info') || scope;
    const quantity = form?.querySelector('[name="quantity"]') || productScope.querySelector?.('select[name="quantity"],input[name="quantity"],input[type="number"],input[inputmode="numeric"],[name="quantity"],input[aria-label*="quantity" i],input[aria-label*="数量"],select[aria-label*="数量"]');
    const variant = form?.querySelector('[name="id"]') || nearestProductForm?.querySelector('[name="id"]') || productScope.querySelector?.('[name="id"]');
    const requiredChecks = all.filter((el) => el.matches?.('input[type="checkbox"]') && !el.checked)
      .map((el) => {
        const label = el.labels?.[0] || el.closest('label') || el.parentElement;
        return (label?.innerText || label?.textContent || el.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ');
      })
      .filter((text) => /同意|agree|consent|注意事項|規約/i.test(text));
    const optionRoot = productForm || productScope;
    const requiredOptionSelects = Array.from(optionRoot?.querySelectorAll?.('select[required],select[name^="options["],select[name*="variant" i]') || [])
      .filter((select) => !/quantity|数量/i.test((select.name || '') + ' ' + (select.id || '')) && isVisible(select));
    const needsManualSelection = requiredOptionSelects.some((select) => {
      const selected = select.selectedOptions?.[0];
      return !select.value || /選択|選んで|select|choose/i.test((selected?.textContent || '') + ' ' + (selected?.value || ''));
    }) || (() => {
      const radioGroups = Array.from(optionRoot?.querySelectorAll?.('fieldset,[role="radiogroup"]') || [])
        .filter(isVisible);
      return radioGroups.some((group) => {
        const radios = Array.from(group.querySelectorAll('input[type="radio"],[role="radio"]'));
        if (!radios.length) return false;
        return !radios.some((radio) => radio.checked || radio.getAttribute('aria-checked') === 'true');
      });
    })();
    const buttonText = selectedButton ? (labelOf(selectedButton) || '商品表單送出按鈕') : '';
    const productFormText = productForm?.innerText || '';
    const soldOutControls = controls.filter((el) => isVisible(el) && soldOutPattern.test(labelOf(el)) &&
      (productForm?.contains(el) || el.closest('product-info'))).map(labelOf);
    const isSoldOut = soldOutPattern.test(buttonText + ' ' + productFormText + ' ' + soldOutControls.join(' '));
    const productContext = selectedButton?.closest('product-info') || selectedButton?.closest('form')?.closest('section') ||
      selectedButton?.closest('form')?.parentElement?.parentElement || document.querySelector('main') || document.body;
    const pageText = productContext?.innerText || document.body?.innerText || '';
    const limitReached = /(?:購入|注文|購入数).{0,24}(?:上限|制限).{0,12}(?:達|超|到)|(?:limit|maximum).{0,24}(?:reached|exceeded)|(?:限購|購買).{0,16}(?:上限|超過|達到)/i.test(pageText);
    const purchaseLimitPatterns = [
      /(?:1|一)会計につき各?\s*(\d[\d,]*)\s*(?:個|点)/i,
      /(?:お一人様|お一人さま|おひとり様)(?:につき)?[^\d]{0,18}(\d[\d,]*)\s*(?:個|点)/i,
      /(?:購入可能数|購入可能数量|購入制限(?:数)?|購入上限(?:数)?|限購(?:數量)?)[^\d]{0,12}(\d[\d,]*)/i,
      /(?:limit(?:ed)?\s+to|maximum(?:\s+of)?|max(?:imum)?\s+per\s+(?:order|customer))[^\d]{0,12}(\d[\d,]*)/i,
      /(?:每人限購|每筆限購|每單限購|單筆限購)[^\d]{0,8}(\d[\d,]*)/i
    ];
    let purchaseLimit = null;
    for (const pattern of purchaseLimitPatterns) {
      const match = pageText.match(pattern);
      const value = match ? Number(match[1].replace(/,/g, '')) : NaN;
      if (Number.isSafeInteger(value) && value > 0) { purchaseLimit = value; break; }
    }
    const quantityChoices = quantity?.tagName === 'SELECT'
      ? Array.from(quantity.options).map((option) => Number(option.value)).filter((value) => Number.isSafeInteger(value) && value > 0)
      : [];
    const controlLimits = [
      ...(quantityChoices.length ? [Math.max(...quantityChoices)] : []),
      ...(Number.isSafeInteger(Number(quantity?.getAttribute('max'))) && Number(quantity?.getAttribute('max')) > 0 ? [Number(quantity.getAttribute('max'))] : [])
    ];
    if (controlLimits.length) purchaseLimit = purchaseLimit ? Math.min(purchaseLimit, ...controlLimits) : Math.min(...controlLimits);
    return {
      title,
      url: location.href,
      buttonText,
      buttonId: selectedButton?.id || '',
      buttonDisabled: !selectedButton || !!selectedButton.disabled || selectedButton.getAttribute('aria-disabled') === 'true',
      isSoldOut,
      availabilityText: pageText,
      limitReached,
      requiredChecks,
      needsManualSelection,
      candidateButtons: controls.map((el) => ({ text: labelOf(el), id: el.id || '', name: el.getAttribute('name') || '', className: typeof el.className === 'string' ? el.className.slice(0, 100) : '', disabled: !!el.disabled, formAction: el.closest('form')?.getAttribute('action') || '' })).filter((el) => el.text || el.id || el.name || el.className).slice(0, 60),
      quantityTag: quantity ? quantity.tagName.toLowerCase() : '',
      quantityValue: quantity ? quantity.value : '',
      quantityOptions: quantity && quantity.tagName === 'SELECT' ? Array.from(quantity.options).map(o => o.value) : [],
      quantityMax: quantity?.getAttribute('max') || '',
      purchaseLimit,
      variantId: variant?.value || '',
      localStockText: button && button.closest('form') ? button.closest('form').innerText : ''
    };
    } catch (error) {
      return { scriptError: error?.stack || error?.message || String(error) };
    }
      })()`);
    }
  } catch (error) {
    if (isPocketStore && retryCount < 5 && shopWindow && !shopWindow.isDestroyed()) {
      await sleep(200 * (retryCount + 1));
      return inspectProductPage(keyword, retryCount + 1, variantHint);
    }
    const detail = String(error?.message || error || '').split('\\n')[0].slice(0, 240);
    const wrapped = new Error(`商品頁檢查腳本執行失敗：${detail || '商店頁暫時無法回應'}。請重新整理商品頁後再試。`);
    wrapped.code = 'PAGE_SCRIPT_ERROR';
    throw wrapped;
  }

  if (product?.scriptError) {
    if (isPocketStore && retryCount < 5 && shopWindow && !shopWindow.isDestroyed()) {
      await sleep(200 * (retryCount + 1));
      return inspectProductPage(keyword, retryCount + 1, variantHint);
    }
    const detail = String(product.scriptError).split('\n').slice(0, 3).join(' | ').slice(0, 360);
    const error = new Error(`商品頁檢查失敗：${detail || '頁面尚未就緒'}。請重新整理後再試。`);
    error.code = 'PAGE_SCRIPT_ERROR';
    error.details = detail;
    throw error;
  }

  const availability = classifyProductAvailability({
    isSoldOut: product.isSoldOut,
    buttonText: product.buttonText,
    stockText: product.localStockText,
    pageText: product.availabilityText || product.localStockText
  });
  product.isSoldOut = availability === 'sold-out';
  product.notYetReleased = availability === 'not-yet-released';

  const expectedVariantMatches = Boolean(variantHint?.id && variantHint?.title &&
    normalizeText(variantHint.title).includes(normalizeText(keyword)) &&
    new URL(shopWindow.webContents.getURL()).searchParams.get('variant') === String(variantHint.id) &&
    String(product.variantId || '') === String(variantHint.id));
  if (!targetTextMatches(product.title, keyword) && !expectedVariantMatches) {
    if (isPocketStore && retryCount < 5 && shopWindow && !shopWindow.isDestroyed()) {
      await sleep(200 * (retryCount + 1));
      return inspectProductPage(keyword, retryCount + 1, variantHint);
    }
    const error = new Error(`商品頁標題「${product.title || '讀取不到'}」與關鍵字「${keyword}」尚未吻合；等待頁面載入並重新核對。`);
    error.code = product.title ? 'TITLE_NOT_READY' : 'PAGE_NOT_READY';
    throw error;
  }
  if (product.isSoldOut) {
    const error = new Error(`「${product.title}」目前顯示售完，沒有加入購物車。`);
    error.code = 'SOLD_OUT';
    error.productTitle = product.title;
    throw error;
  }
  if (product.notYetReleased) {
    const error = new Error(`「${product.title}」尚未開賣／尚未開放購買，將持續重新檢查。`);
    error.code = 'RELEASE_NOT_STARTED';
    error.productTitle = product.title;
    throw error;
  }
  if (product.limitReached) {
    const error = new Error(`「${product.title}」商店已顯示購買上限，請先確認商店規則或購物車。`);
    error.code = 'LIMIT_REACHED';
    error.productTitle = product.title;
    throw error;
  }
  if (product.needsManualSelection) return product;
  if (isPocketStore && (product.buttonDisabled || !product.buttonText) && !product.requiredChecks?.length && retryCount < 5) {
    // The Pocket product page can expose its title before the purchase controls
    // hydrate. Re-read the same document briefly instead of treating that race
    // as a permanent error or reloading the page immediately.
    await sleep(250 * (retryCount + 1));
    return inspectProductPage(keyword, retryCount + 1, variantHint);
  }
  // If the terms checkbox is already present while the storefront is still
  // hydrating the add button, return this partial state so the caller can check
  // consent and wait for the button without reloading away the delayed DOM.
  if (!product.buttonText && product.requiredChecks?.length) return product;
  if (!product.buttonText && retryCount < 1) {
    await waitForProductButtonEnabled(1000);
    return inspectProductPage(keyword, retryCount + 1);
  }
  if (!product.buttonText) {
    const error = new Error(`「${product.title}」頁面尚未出現可用的加購按鈕。`);
    error.code = 'BUTTON_NOT_READY';
    error.productTitle = product.title;
    throw error;
  }
  if (product.buttonDisabled && product.requiredChecks?.length) return product;
  const soldOutText = `${product.buttonText || ''} ${product.localStockText || ''}`;
  if (/sold out|売り切れ|品切れ|在庫切れ|售完|缺貨|在庫なし/i.test(soldOutText)) {
    throw new Error(`「${product.title}」商品目前售完，還不能加入購物車。`);
  }
  if (product.buttonDisabled) {
    const error = new Error(`「${product.title}」加購按鈕目前尚未啟用。`);
    error.code = 'BUTTON_NOT_READY';
    error.productTitle = product.title;
    throw error;
  }
  return product;
}

async function waitForManualProductSelection(keyword) {
  emitLog(`「${keyword}」需要先在商店頁選擇必要款式；選好後程式會接續核對，按「停止」可取消。`, 'warn');
  while (!stopFlag) {
    if (!shopContents()) return false;
    const needsSelection = await shopContents().executeJavaScript(`(() => {
      const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const root = document.querySelector('product-info') || document.querySelector('form[action*="/cart/add"],form[action*="/cart"]') || document.querySelector('main') || document;
      const missingSelect = Array.from(root.querySelectorAll('select[required],select[name^="options["],select[name*="variant" i]')).some((select) => {
        if (!visible(select) || /quantity|数量/i.test((select.name || '') + ' ' + (select.id || ''))) return false;
        const selected = select.selectedOptions?.[0];
        return !select.value || /選択|選んで|select|choose/i.test((selected?.textContent || '') + ' ' + (selected?.value || ''));
      });
      const radioGroups = Array.from(root.querySelectorAll('fieldset,[role="radiogroup"]')).filter(visible);
      const missingRadio = radioGroups.some((group) => {
        const radios = Array.from(group.querySelectorAll('input[type="radio"],[role="radio"]'));
        return radios.length > 0 && !radios.some((radio) => radio.checked || radio.getAttribute('aria-checked') === 'true');
      });
      return missingSelect || missingRadio;
    })()`);
    if (!needsSelection) return true;
    if (!await waitWithStop(500)) return false;
  }
  return false;
}

async function waitForManualNoticeConsent(keyword) {
  emitLog(`「${keyword}」需要同意商品注意事項；請在商店頁手動勾選，程式會接續檢查。按「停止」可取消。`, 'warn');
  while (!stopFlag) {
    if (!shopContents()) return false;
    const unchecked = await shopContents().executeJavaScript(`(() => {
      const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const labelOf = (box) => Array.from(box.labels || []).map((label) => label.innerText || label.textContent || '').join(' ') || box.closest('label')?.innerText || box.parentElement?.innerText || '';
      return Array.from(document.querySelectorAll('input[type="checkbox"]')).some((box) => visible(box) && !box.checked && /注意事項|規約|terms|policy/i.test(labelOf(box)) && /同意|agree|consent/i.test(labelOf(box)));
    })()`);
    if (!unchecked) return true;
    if (!await waitWithStop(500)) return false;
  }
  return false;
}

async function checkProductNoticeConsent() {
  if (!shopWindow || shopWindow.isDestroyed()) throw new Error('商店視窗已關閉');
  return shopWindow.webContents.executeJavaScript(`(() => {
    const visible = (el) => {
      const style = el.ownerDocument.defaultView.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const labelOf = (checkbox) => {
      const labels = Array.from(checkbox.labels || []);
      if (!labels.length && checkbox.closest('label')) labels.push(checkbox.closest('label'));
      if (!labels.length && checkbox.parentElement) labels.push(checkbox.parentElement);
      return labels.map((label) => (label.innerText || label.textContent || '').trim().replace(/\\s+/g, ' ')).join(' ');
    };
    const checkboxes = [];
    const visited = new Set();
    const visit = (root) => {
      if (!root?.querySelectorAll || visited.has(root)) return;
      visited.add(root);
      for (const node of root.querySelectorAll('*')) {
        if (node.matches('input[type="checkbox"]')) checkboxes.push(node);
        if (node.shadowRoot) visit(node.shadowRoot);
        if (node.tagName === 'IFRAME') {
          try { if (node.contentDocument) visit(node.contentDocument); } catch (_) {}
        }
      }
    };
    visit(document);
    const targets = checkboxes.filter((checkbox) => {
      const label = labelOf(checkbox);
      return visible(checkbox) && !checkbox.checked && /注意事項|規約|terms|policy/i.test(label) && /同意|agree|consent/i.test(label);
    });
    targets.forEach((checkbox) => checkbox.click());
    return { checked: targets.length > 0 && targets.every((checkbox) => checkbox.checked), labels: targets.map(labelOf) };
  })()`);
}

async function supportsShopifyBatchCart() {
  if (!shopWindow || shopWindow.isDestroyed()) return false;
  return shopWindow.webContents.executeJavaScript(`Boolean(window.Shopify && window.Shopify.routes && window.Shopify.routes.root)`);
}

async function addShopifyBatch(plans) {
  if (!shopWindow || shopWindow.isDestroyed()) throw new Error('商店視窗已關閉');
  const items = plans.map((plan) => ({ id: plan.variantId, quantity: plan.quantity }));
  const payload = JSON.stringify({ items });
  const result = await shopWindow.webContents.executeJavaScript(`(async () => {
    const root = window.Shopify.routes.root || '/';
    const endpoint = new URL(root.replace(/\\/?$/, '/') + 'cart/add.js', location.origin).toString();
    const response = await fetch(endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: ${JSON.stringify(payload)}
    });
    let data = null;
    try { data = await response.json(); } catch (_) {}
    return { ok: response.ok, status: response.status, url: endpoint, data };
  })()`);
  await checkShopResponse();
  if (!result.ok) {
    const detail = result.data?.description || result.data?.message || result.data?.errors || '';
    const err = new Error(`Shopify 批次加入失敗（HTTP ${result.status}）${detail ? `：${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
    if (result.status === 429) err.status = 429;
    throw err;
  }
  return { ...result.data, _httpStatus: result.status, _endpoint: result.url, _responseBody: result.data };
}

async function clickAddToCart(quantity, { interaction = 'physical' } = {}) {
  if (!shopWindow || shopWindow.isDestroyed()) throw new Error('商店視窗已關閉');
  const host = new URL(shopWindow.webContents.getURL()).hostname.toLowerCase();
  if (host === 'chiikawa-pocket-goods-store.com' || host.endsWith('.chiikawa-pocket-goods-store.com')) {
    const target = await shopWindow.webContents.executeJavaScript(`(async () => {
      const clean = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
      const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const galleryDialog = Array.from(document.querySelectorAll('[role="dialog"],[aria-modal="true"]')).find(visible);
      const galleryClose = galleryDialog?.querySelector('[aria-label="モーダルを閉じる"]');
      if (galleryClose && visible(galleryClose)) {
        galleryClose.click();
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }
      const buttons = Array.from(document.querySelectorAll('button,[role="button"],input[type="submit"]')).filter(visible);
      const label = (el) => clean(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent);
      const keyword = ${JSON.stringify(shopWindow.webContents.getTitle())};
      const normalize = (value) => clean(value).normalize('NFKC').toLocaleLowerCase();
      const titleHeading = Array.from(document.querySelectorAll('h1,[itemprop="name"]')).find((el) => normalize(el.textContent).includes(normalize(keyword.split(' | ')[0])));
      const distanceTo = (first, second) => {
        const ancestors = new Map(); let depth = 0;
        for (let node = first; node; node = node.parentElement) ancestors.set(node, depth++);
        depth = 0;
        for (let node = second; node; node = node.parentElement) { if (ancestors.has(node)) return ancestors.get(node) + depth; depth += 1; }
        return Number.MAX_SAFE_INTEGER;
      };
      const addButtons = buttons.filter((el) => /カートに入れる/.test(label(el)));
      const button = titleHeading && addButtons.length
        ? addButtons.sort((a, b) => distanceTo(a, titleHeading) - distanceTo(b, titleHeading))[0]
        : addButtons[0];
      if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return { ok: false, reason: '商品頁的「カートに入れる」按鈕目前未啟用；沒有送出商品' };
      const quantitySelector = 'input[type="number"],input[inputmode="numeric"],input[name*="quantity" i],input[aria-label*="quantity" i],input[aria-label*="数量"],select[name*="quantity" i],select[aria-label*="数量"]';
      const quantityField = button.closest('form')?.querySelector(quantitySelector) || document.querySelector(quantitySelector);
      const wanted = String(${Number(quantity)});
      if (quantityField && quantityField.tagName === 'SELECT' && !Array.from(quantityField.options).some((o) => o.value === wanted)) return { ok: false, reason: '商店沒有提供指定的數量選項' };
      const quantityButtons = Array.from(document.querySelectorAll('button,[role="button"]')).filter(visible);
      const increase = quantityButtons.find((el) => /数量を増やす|増やす|increase quantity|quantity.*plus/i.test(label(el)));
      const decrease = quantityButtons.find((el) => /数量を減らす|減らす|decrease quantity|quantity.*minus/i.test(label(el)));
      if (quantityField && quantityField.tagName !== 'SELECT' && increase && decrease) {
        let current = Number(quantityField.value);
        let turns = 0;
        while (Number.isFinite(current) && current < Number(wanted) && !increase.disabled && increase.getAttribute('aria-disabled') !== 'true' && turns < 100) {
          increase.click();
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          current = Number(quantityField.value);
          turns += 1;
        }
        while (Number.isFinite(current) && current > Number(wanted) && !decrease.disabled && decrease.getAttribute('aria-disabled') !== 'true' && turns < 200) {
          decrease.click();
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          current = Number(quantityField.value);
          turns += 1;
        }
      }
      if (quantityField && String(quantityField.value) !== wanted) {
        const proto = quantityField.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        setter ? setter.call(quantityField, wanted) : quantityField.value = wanted;
        quantityField.dispatchEvent(new Event('input', { bubbles: true }));
        quantityField.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }
      if (quantityField && String(quantityField.value) !== wanted) return { ok: false, reason: '商店頁無法確認指定數量' };
      if (!quantityField && wanted !== '1') return { ok: false, reason: '商品頁沒有數量欄位，無法確認指定數量' };
      button.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const r = button.getBoundingClientRect(), x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      const hit = document.elementFromPoint(x, y);
      if (!hit || (hit !== button && !button.contains(hit))) {
        const blocker = hit ? String(hit.tagName || '').toLowerCase() + (hit.id ? '#' + hit.id : '') : '頁面空白';
        return { ok: false, reason: '加購按鈕目前被頁面元素遮住（' + blocker + '）；沒有送出商品' };
      }
      return { ok: true, buttonText: label(button), submitMode: 'native-click', quantity: quantityField?.value || '1', x, y };
    })()`);
    if (!target.ok) return target;
    shopWindow.webContents.sendInputEvent({ type: 'mouseDown', x: target.x, y: target.y, button: 'left', clickCount: 1 });
    shopWindow.webContents.sendInputEvent({ type: 'mouseUp', x: target.x, y: target.y, button: 'left', clickCount: 1 });
    return target;
  }
  const target = await shopWindow.webContents.executeJavaScript(`(async () => {
    try {
    const addPattern = /カート.{0,8}(?:入れる|追加)|(?:入れる|追加).{0,8}カート|add to cart|add to bag|加入購物車|加入購物袋/i;
    const all = [];
    const visitedRoots = new Set();
    const visit = (root) => {
      if (!root?.querySelectorAll || visitedRoots.has(root)) return;
      visitedRoots.add(root);
      for (const el of root.querySelectorAll('*')) {
        all.push(el);
        if (el.shadowRoot) visit(el.shadowRoot);
        if (el.tagName === 'IFRAME') {
          try { if (el.contentDocument) visit(el.contentDocument); } catch (_) {}
        }
      }
    };
    visit(document);
    const labelOf = (el) => {
      const labelledBy = (el.getAttribute('aria-labelledby') || '').split(/\\s+/).filter(Boolean)
        .map((id) => el.getRootNode()?.getElementById?.(id) || document.getElementById(id))
        .map((node) => node?.innerText || node?.textContent || '').join(' ');
      return [el.innerText, el.textContent, el.value, el.getAttribute('aria-label'), labelledBy, el.getAttribute('title')]
        .filter(Boolean).join(' ').trim().replace(/\\s+/g, ' ');
    };
    const pageHeading = document.querySelector('main h1,[role="main"] h1,h1');
    const mainProductRoot = pageHeading?.closest('main,[role="main"]') || document.querySelector('product-info') || document;
    const forms = all.filter((el) => el.tagName === 'FORM');
    const productForms = forms.filter((candidate) => mainProductRoot.contains(candidate) && (/cart\\/add/i.test(candidate.getAttribute('action') || '') || candidate.querySelector('[name="id"]')));
    const controls = all.filter((el) => mainProductRoot.contains(el) && el.matches('button,input[type="submit"],input[type="button"],[role="button"],a[role="button"],[tabindex="0"]'));
    const isVisible = (el) => {
      const style = el.ownerDocument.defaultView.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
    };
    const heading = mainProductRoot.querySelector('h1') || document.querySelector('h1');
    const distanceTo = (first, second) => {
      if (!first || !second) return Number.MAX_SAFE_INTEGER;
      const ancestors = new Map(); let depth = 0;
      for (let node = first; node; node = node.parentElement) ancestors.set(node, depth++);
      depth = 0;
      for (let node = second; node; node = node.parentElement) { if (ancestors.has(node)) return ancestors.get(node) + depth; depth += 1; }
      return Number.MAX_SAFE_INTEGER;
    };
    const textButton = controls.filter((el) => isVisible(el) && (addPattern.test(labelOf(el)) || /(?:add.to.cart|addtocart|cart.*add|add.*cart)/i.test(String(el.id || '') + ' ' + String(el.className || '') + ' ' + (el.getAttribute('data-testid') || ''))))
      .sort((a, b) => distanceTo(a, heading) - distanceTo(b, heading))[0];
    const productFormSubmit = productForms
      .map((candidate) => candidate.querySelector('[name="add"],button[type="submit"],input[type="submit"]'))
      .filter((el) => el && isVisible(el) && !/sold out|売り切れ|品切れ|在庫切れ|售完|缺貨|在庫なし|checkout|購入手続|レジに進む|結帳/i.test(labelOf(el)))
      .sort((a, b) => distanceTo(a, heading) - distanceTo(b, heading))[0];
    const button = textButton || productFormSubmit;
    if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') {
      return { ok: false, reason: '找不到可用的加入購物車按鈕', buttons: controls.map((el) => ({ text: labelOf(el), id: el.id || '', className: typeof el.className === 'string' ? el.className.slice(0, 100) : '', disabled: !!el.disabled })).filter((el) => el.text || el.id || el.className).slice(0, 60) };
    }
    const form = button.closest('form') || productForms.slice().sort((a, b) => distanceTo(a, heading) - distanceTo(b, heading))[0] || null;
    const PageFormData = form?.ownerDocument.defaultView.FormData;
    const scope = button.getRootNode() || document;
    const productScope = button.closest('product-info') || scope.querySelector?.('product-info') || scope;
    // Some Shopify themes render the quantity selector beside (rather than
    // inside) the product form, so searching only within form misses it.
    const field = form?.querySelector('[name="quantity"]') || productScope.querySelector?.('select[name="quantity"],input[name="quantity"],input[type="number"],input[inputmode="numeric"],[name="quantity"]');
    const increaseButton = controls.find((el) => /数量を増やす|増やす|increase quantity|quantity.*plus/i.test(labelOf(el)));
    if (field) {
      const wanted = String(${Number(quantity)});
      if (field.tagName === 'SELECT' && !Array.from(field.options).some((o) => o.value === wanted)) {
        return { ok: false, reason: '商店未提供所需數量選項', available: Array.from(field.options).map((o) => o.value) };
      }
      if (increaseButton && field.tagName !== 'SELECT' && Number(field.value) > 0 && Number(field.value) < Number(wanted)) {
        for (let i = Number(field.value); i < Number(wanted); i += 1) {
          if (increaseButton.disabled || increaseButton.getAttribute('aria-disabled') === 'true') break;
          increaseButton.click();
        }
      }
      if (String(field.value) !== wanted) {
        const prototype = field.tagName === 'SELECT'
          ? field.ownerDocument.defaultView.HTMLSelectElement.prototype
          : field.ownerDocument.defaultView.HTMLInputElement.prototype;
        const valueSetter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
        if (valueSetter) valueSetter.call(field, wanted);
        else field.value = wanted;
        const PageEvent = field.ownerDocument.defaultView.Event;
        field.dispatchEvent(new PageEvent('input', { bubbles: true }));
        field.dispatchEvent(new PageEvent('change', { bubbles: true }));
      }
      if (String(field.value) !== wanted) return { ok: false, reason: '商店頁無法設定所需數量' };
    } else if (${Number(quantity)} !== 1) {
      return { ok: false, reason: '商品頁沒有數量欄位，無法確認所需數量' };
    }
    const wantedQuantity = String(${Number(quantity)});
    if (form && wantedQuantity !== '1') {
      const submittedQuantity = new PageFormData(form).get('quantity');
      if (String(submittedQuantity || '') !== wantedQuantity) {
        // Keep the selected value in the actual add-to-cart request even when
        // a theme places its visible selector outside the form element.
        let formQuantity = form.querySelector('[name="quantity"]');
        if (!formQuantity) {
          formQuantity = form.ownerDocument.createElement('input');
          formQuantity.type = 'hidden';
          formQuantity.name = 'quantity';
          form.appendChild(formQuantity);
        }
        formQuantity.value = wantedQuantity;
      }
      const confirmedQuantity = new PageFormData(form).get('quantity');
      if (String(confirmedQuantity || '') !== wantedQuantity) {
        return { ok: false, reason: '商店表單無法確認數量 ' + wantedQuantity };
      }
    } else if (form && field && !form.contains(field)) {
      let formQuantity = form.querySelector('[name="quantity"]');
      if (!formQuantity) {
        formQuantity = form.ownerDocument.createElement('input');
        formQuantity.type = 'hidden';
        formQuantity.name = 'quantity';
        form.appendChild(formQuantity);
      }
      formQuantity.value = wantedQuantity;
    }
    const variantId = form?.querySelector('[name="id"]')?.value || forms.map((candidate) => candidate.querySelector('[name="id"]')?.value).find(Boolean) || '';
    // Scroll below sticky headers/above floating footers, then try several
    // points inside the actual button instead of falsely rejecting it because
    // only its center is covered by an overlay.
    button.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const rect = button.getBoundingClientRect();
    const insetX = Math.max(1, Math.min(8, rect.width * 0.2));
    const insetY = Math.max(1, Math.min(8, rect.height * 0.2));
    const points = [
      [rect.left + rect.width / 2, rect.top + rect.height / 2],
      [rect.left + insetX, rect.top + insetY], [rect.right - insetX, rect.top + insetY],
      [rect.left + insetX, rect.bottom - insetY], [rect.right - insetX, rect.bottom - insetY],
      [rect.left + rect.width / 2, rect.top + insetY], [rect.left + rect.width / 2, rect.bottom - insetY]
    ].filter(([px, py]) => px >= 0 && py >= 0 && px < innerWidth && py < innerHeight);
    const clickablePoint = points.find(([px, py]) => {
      const hit = button.ownerDocument.elementFromPoint(px, py);
      return hit && (hit === button || button.contains(hit));
    });
    const common = {
      ok: true,
      buttonText: labelOf(button),
      formAction: form?.getAttribute('action') || '',
      variantId,
      quantity: form ? new PageFormData(form).get('quantity') : (field?.value || '1')
    };
    button.focus({ preventScroll: true });
    if (${JSON.stringify(interaction)} === 'dom-click') {
      const pointer = (type, bubbles = true) => {
        try { button.dispatchEvent(new PointerEvent(type, { bubbles, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: type === 'pointerdown' ? 1 : 0 })); } catch (_) {}
      };
      const mouse = (type, bubbles = true) => {
        try { button.dispatchEvent(new MouseEvent(type, { bubbles, cancelable: true, view: window, button: 0, buttons: type === 'mousedown' ? 1 : 0 })); } catch (_) {}
      };
      pointer('pointerover'); pointer('pointerenter', false); mouse('mouseover'); mouse('mouseenter', false);
      pointer('pointermove'); mouse('mousemove');
      let clickObserved = false;
      let submitObserved = false;
      const clickStateKey = '__sniperFinalAddClick';
      const writeClickState = (patch) => {
        try { sessionStorage.setItem(clickStateKey, JSON.stringify({ ...(JSON.parse(sessionStorage.getItem(clickStateKey) || '{}')), ...patch })); } catch (_) {}
      };
      writeClickState({ scheduled: true, clicked: false, submitted: false, trusted: null, at: Date.now() });
      button.addEventListener('click', (event) => { clickObserved = true; writeClickState({ clicked: true, trusted: Boolean(event.isTrusted), at: Date.now() }); }, { once: true, capture: true });
      form?.addEventListener('submit', () => { submitObserved = true; writeClickState({ submitted: true, at: Date.now() }); }, { once: true, capture: true });
      // Run click after this executeJavaScript call has returned. Some themes
      // navigate immediately from their click handler, which otherwise leaves
      // Electron waiting on a renderer context that has already been replaced.
      setTimeout(() => { if (button.isConnected) button.click(); }, 0);
      return { ...common, submitMode: 'dom-click', focused: document.activeElement === button, pointerMouseDispatched: true, clickObserved, submitObserved, clickScheduled: true, trustedClick: false };
    }
    if (clickablePoint) {
      return { ...common, submitMode: 'native-click', x: Math.round(clickablePoint[0]), y: Math.round(clickablePoint[1]) };
    }
    if (!form || !/cart\\/add/i.test(form.getAttribute('action') || '') || !form.querySelector('[name="id"]')) {
      return { ok: false, reason: '加入購物車按鈕被遮住，且找不到含款式編號的主商品加購表單；沒有送出商品' };
    }
    if (typeof form.requestSubmit !== 'function') return { ok: false, reason: '按鈕被遮住，且瀏覽器不支援原生表單送出；沒有送出商品' };
    if (!form.checkValidity()) return { ok: false, reason: '商品表單欄位驗證未通過；沒有送出商品' };
    const submitToken = 'sniper-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
    form.setAttribute('data-sniper-submit-token', submitToken);
    const submitterIsValid = (button.tagName === 'BUTTON' && (!button.type || button.type === 'submit')) || (button.tagName === 'INPUT' && button.type === 'submit');
    const formData = submitterIsValid ? new PageFormData(form, button) : new PageFormData(form);
    return { ...common, submitMode: 'requestSubmit', submitToken, fieldNames: [...new Set(Array.from(formData.keys()))] };
    } catch (error) {
      return { ok: false, reason: '商品頁操作錯誤：' + (error?.message || String(error)) };
    }
  })()`);
  if (!target.ok) return target;
  if (!shopWindow || shopWindow.isDestroyed()) throw new Error('商店視窗已關閉');
  if (target.submitMode === 'dom-click') return target;
  if (target.submitMode === 'requestSubmit') {
    const token = JSON.stringify(target.submitToken);
    const scheduled = await shopWindow.webContents.executeJavaScript(`(() => {
      const form = document.querySelector('form[data-sniper-submit-token="' + ${token} + '"]');
      if (!form || typeof form.requestSubmit !== 'function') return false;
      const text = (el) => String(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').replace(/\\s+/g, ' ').trim();
      const submitter = Array.from(form.querySelectorAll('button,input[type="submit"]')).find((el) => !el.disabled && /カート.{0,8}(?:入れる|追加)|(?:入れる|追加).{0,8}カート|add to cart|add to bag|加入購物車|加入購物袋/i.test(text(el)));
      setTimeout(() => {
        try { if (form.isConnected) submitter ? form.requestSubmit(submitter) : form.requestSubmit(); }
        catch (error) { console.error('Native product form submit failed', error); }
      }, 0);
      return true;
    })()`);
    if (!scheduled) return { ok: false, reason: '找不到已核對的商品表單，沒有送出商品' };
    return target;
  }
  shopWindow.webContents.sendInputEvent({ type: 'mouseMove', x: target.x, y: target.y });
  shopWindow.webContents.sendInputEvent({ type: 'mouseDown', x: target.x, y: target.y, button: 'left', clickCount: 1 });
  shopWindow.webContents.sendInputEvent({ type: 'mouseUp', x: target.x, y: target.y, button: 'left', clickCount: 1 });
  return target;
}

async function readCartFeedback() {
  if (!shopWindow || shopWindow.isDestroyed()) throw new Error('商店視窗已關閉');
  const result = await shopWindow.webContents.executeJavaScript(`(() => {
    try {
    const countNode = document.querySelector('#cart-icon-bubble .cart-count-bubble span[aria-hidden="true"], #cart-icon-bubble .cart-count-bubble, [data-cart-count]');
    const countText = (countNode?.innerText || countNode?.textContent || '').trim();
    const match = countText.match(/\\d+/);
    const notice = document.querySelector('cart-notification, #cart-notification, cart-drawer, [id*="cart-notification"], [role="alert"], [aria-live="polite"], [class*="toast"], [class*="snackbar"]');
    const cartLink = Array.from(document.querySelectorAll('a[href]')).find((a) => {
      try { const path = new URL(a.href, location.href).pathname; return path === '/cart' || path === '/cart/'; }
      catch (_) { return false; }
    });
    const cartBadge = cartLink?.querySelector('[class*="count"], [class*="badge"], [aria-label]');
    const badgeMatch = ((cartBadge?.innerText || '') + ' ' + (cartBadge?.getAttribute('aria-label') || '') + ' ' + (cartLink?.getAttribute('aria-label') || '')).match(/\d+/);
    const rows = Array.from(document.querySelectorAll('#main-cart-items .cart-item, #main-cart-items tr, cart-items .cart-item, cart-items tr, .cart__items .cart-item, .cart__items tr, form[action*="/cart"] .cart-item, form[action*="/cart"] tr, [data-cart-item-key], [id^="CartItem-"]'))
      .map((el) => (el.innerText || '').trim()).filter(Boolean);
    const bodyText = document.body?.innerText || '';
    const pocketAdded = /カートに追加しました|カートに入れました/.test(bodyText);
    return {
      url: location.href,
      count: match ? Number(match[0]) : (badgeMatch ? Number(badgeMatch[0]) : null),
      countText,
      noticeText: ((notice?.innerText || '').trim() || (pocketAdded ? bodyText.slice(-700) : '')).slice(0, 700),
      rows,
      pageText: (location.pathname === '/cart' || location.pathname === '/cart/') ? bodyText.slice(0, 3000) : '',
      pocketAdded
    };
    } catch (error) {
      return { scriptError: String(error?.stack || error?.message || error) };
    }
  })()`);
  if (result?.scriptError) throw new Error(`購物車狀態檢查：${String(result.scriptError).split('\n').slice(0, 3).join(' | ').slice(0, 300)}`);
  return result;
}

function cartFeedbackConfirmsAdd(feedback, normalizedKeyword, baselineCount) {
  if (!feedback) return false;
  const pathName = new URL(feedback.url || 'about:blank').pathname.replace(/\/$/, '');
  const cartIsEmpty = /カートに何も入っていません|your cart is empty|購物車.*(?:空|沒有商品)|購物車是空的/i.test(feedback.pageText || '');
  return feedback.rows?.some((row) => normalizeText(row).includes(normalizedKeyword)) ||
    (feedback.count !== null && feedback.count > baselineCount) ||
    (pathName === '/cart' && !cartIsEmpty && normalizeText(feedback.pageText).includes(normalizedKeyword)) ||
    (normalizeText(feedback.noticeText).includes(normalizedKeyword) && /追加|入れました|added|cart/i.test(feedback.noticeText)) ||
    Boolean(feedback.pocketAdded);
}

async function waitForCartResponse(keyword, baselineCount, timeoutMs = 6000) {
  if (!shopWindow || shopWindow.isDestroyed()) throw new Error('商店視窗已關閉');
  const needle = normalizeText(keyword);
  try {
    const observed = await Promise.race([
      shopWindow.webContents.executeJavaScript(`new Promise((resolve) => {
      const needle = ${JSON.stringify(needle)};
      const baselineCount = ${Number(baselineCount)};
      let observer;
      let timer;
      let finished = false;
      const normalize = (value) => String(value || '').normalize('NFKC').toLowerCase().replace(/[\\s　]+/g, ' ').trim();
      const finish = (value) => {
        if (finished) return;
        finished = true;
        observer?.disconnect();
        clearTimeout(timer);
        resolve(value);
      };
      const inspect = () => {
        const countNode = document.querySelector('#cart-icon-bubble .cart-count-bubble span[aria-hidden="true"], #cart-icon-bubble .cart-count-bubble, [data-cart-count]');
        const countText = (countNode?.innerText || countNode?.textContent || '').trim();
        const countMatch = countText.match(/\\d+/);
        const cartLink = Array.from(document.querySelectorAll('a[href]')).find((a) => {
          try { return new URL(a.href).pathname.replace(/\\/$/, '') === '/cart'; } catch (_) { return false; }
        });
        const badge = cartLink?.querySelector('[class*="count"], [class*="badge"], [aria-label]');
        const badgeMatch = ((badge?.innerText || '') + ' ' + (badge?.getAttribute('aria-label') || '') + ' ' + (cartLink?.getAttribute('aria-label') || '')).match(/\\d+/);
        const count = countMatch ? Number(countMatch[0]) : (badgeMatch ? Number(badgeMatch[0]) : null);
        const notice = document.querySelector('cart-notification, #cart-notification, cart-drawer, [id*="cart-notification"], [role="alert"], [aria-live="polite"], [class*="toast"], [class*="snackbar"]');
        const noticeText = (notice?.innerText || '').trim().slice(0, 500);
        const bodyText = document.body?.innerText || '';
        const pocketAdded = /カートに追加しました|カートに入れました/.test(bodyText);
        const rows = Array.from(document.querySelectorAll('#main-cart-items .cart-item, #main-cart-items tr, cart-items .cart-item, cart-items tr, .cart__items .cart-item, .cart__items tr, form[action*="/cart"] .cart-item, form[action*="/cart"] tr, [data-cart-item-key], [id^="CartItem-"]')).map((el) => (el.innerText || '').trim()).filter(Boolean);
        const pageText = location.pathname.replace(/\\/$/, '') === '/cart' && document.body ? document.body.innerText.slice(0, 3000) : '';
        const empty = /カートに何も入っていません|your cart is empty|購物車.*(?:空|沒有商品)|購物車是空的/i.test(pageText);
        const confirmed = rows.some((row) => normalize(row).includes(needle)) || (count !== null && count > baselineCount) ||
          (location.pathname.replace(/\\/$/, '') === '/cart' && !empty && normalize(pageText).includes(needle)) ||
          (normalize(noticeText).includes(needle) && /追加|入れました|added|cart/i.test(noticeText)) || pocketAdded;
        return { url: location.href, count, countText, noticeText: pocketAdded && !noticeText ? bodyText.slice(-700) : noticeText, rows, pageText, pocketAdded, confirmed };
      };
      const check = () => { const result = inspect(); if (result.confirmed) finish(result); };
      check();
      if (finished) return;
      observer = new MutationObserver(check);
      observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'aria-label', 'data-cart-count', 'value'] });
      timer = setTimeout(() => finish(inspect()), ${Math.max(0, Number(timeoutMs) || 0)});
    })`),
      sleep(Math.max(0, Number(timeoutMs) || 0) + 300).then(() => null)
    ]);
    if (observed) return observed;
    throw new Error('商品頁切換期間購物車狀態觀察逾時');
  } catch (err) {
    if (!shopWindow || shopWindow.isDestroyed()) throw new Error('商店視窗已關閉');
    // Navigation can destroy the document-side MutationObserver before the
    // storefront's success modal appears. Continue checking the current page
    // within the same bounded confirmation window instead of failing on one
    // immediate read of the newly loading document.
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    let latest = null;
    let lastReadError = err;
    while (!stopFlag && Date.now() <= deadline) {
      try {
        latest = await readCartFeedback();
        if (cartFeedbackConfirmsAdd(latest, needle, baselineCount)) return { ...latest, confirmed: true };
      } catch (readError) {
        lastReadError = readError;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(200, remaining));
    }
    if (latest) return { ...latest, confirmed: false };
    if (stopFlag) return { url: shopWindow.webContents.getURL(), count: null, noticeText: '', rows: [], pageText: '', pocketAdded: false, confirmed: false };
    throw new Error(`購物車成功提示暫時無法讀取：${String(lastReadError?.message || lastReadError).slice(0, 220)}`);
  }
}

async function waitForProductButtonEnabled(timeoutMs = 350) {
  if (!shopWindow || shopWindow.isDestroyed()) return false;
  return shopWindow.webContents.executeJavaScript(`new Promise((resolve) => {
    const isVisible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = element.ownerDocument.defaultView.getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const isEnabled = () => {
      const controls = document.querySelectorAll('button,input[type="submit"],[role="button"]');
      for (const button of controls) {
        const text = [button.innerText, button.textContent, button.value, button.getAttribute('aria-label')].filter(Boolean).join(' ');
        const isAdd = /カート.{0,8}(?:入れる|追加)|(?:入れる|追加).{0,8}カート|add to cart|add to bag|加入購物車|加入購物袋/i.test(text);
        if (isAdd && isVisible(button) && !button.disabled && button.getAttribute('aria-disabled') !== 'true') return true;
      }
      for (const form of document.querySelectorAll('form')) {
        if (!/\\/cart\\/add/i.test(form.getAttribute('action') || '') && !form.querySelector('[name="id"]')) continue;
        const submit = form.querySelector('[name="add"],button[type="submit"],input[type="submit"]');
        if (submit && isVisible(submit) && !submit.disabled && submit.getAttribute('aria-disabled') !== 'true') return true;
      }
      return false;
    };
    if (isEnabled()) return resolve(true);
    let observer;
    const timer = setTimeout(() => { observer?.disconnect(); resolve(isEnabled()); }, ${Math.max(0, Number(timeoutMs) || 0)});
    observer = new MutationObserver(() => {
      if (!isEnabled()) return;
      clearTimeout(timer);
      observer.disconnect();
      resolve(true);
    });
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['disabled', 'aria-disabled', 'class'] });
  })`);
}

async function readCartSnapshot(expectedItems = []) {
  if (!shopContents()) throw new Error('商店視窗已關閉');
  const result = await shopContents().executeJavaScript(`(async () => {
    const root = window.Shopify?.routes?.root || '/';
    const endpoint = new URL(root.replace(/\\/?$/, '/') + 'cart.js', location.origin).toString();
    const controller = new AbortController();
    window.__sniperCartReadController = controller;
    const timeout = setTimeout(() => controller.abort(), 12000);
    let response;
    try {
      response = await fetch(endpoint, { credentials: 'same-origin', headers: { Accept: 'application/json' }, signal: controller.signal });
    } catch (error) {
      return { ok: false, status: 0, endpoint, timedOut: controller.signal.aborted, error: String(error?.message || error) };
    } finally {
      clearTimeout(timeout);
      if (window.__sniperCartReadController === controller) delete window.__sniperCartReadController;
    }
    if (!response.ok) return { ok: false, status: response.status, endpoint };
    const cart = await response.json();
    return {
      ok: true,
      status: response.status,
      endpoint,
      itemCount: Number(cart.item_count) || 0,
      items: (cart.items || []).map((item) => {
        const title = String(item.title || '');
        const productTitle = String(item.product_title || '');
        const variantTitle = String(item.variant_title || '');
        const rawOptions = [item.options_with_values, item.variant_options]
          .flatMap((value) => Array.isArray(value) ? value : value == null ? [] : [value]);
        const options = rawOptions.map((option) => {
          if (option && typeof option === 'object') {
            const name = String(option.name ?? option.key ?? '').trim();
            const value = String(option.value ?? option.label ?? '').trim();
            return name && value ? name + ':' + value : value || name;
          }
          return String(option ?? '');
        }).filter(Boolean);
        const searchText = [...new Set([title, productTitle, variantTitle, ...options].filter(Boolean))].join(' ');
        return {
          title: productTitle || title,
          rawTitle: title,
          productTitle,
          variantTitle,
          options,
          searchText,
          quantity: Number(item.quantity) || 0,
          variantId: String(item.variant_id ?? item.id ?? ''),
          key: String(item.key || '')
        };
      })
    };
  })()`);
  await checkShopResponse();
  if (!result.ok) {
    if (result.status === 0) {
      const currentPath = new URL(shopContents().getURL()).pathname;
      if (/\/cart\/?$/i.test(currentPath)) {
        const pageSnapshot = await readCartPageSnapshot(expectedItems);
        return { ...pageSnapshot, mode: 'page' };
      }
      const err = new Error('讀取購物車狀態逾時');
      err.code = 'CART_READ_TIMEOUT';
      throw err;
    }
    if (result.status === 404) {
      const currentPath = new URL(shopContents().getURL()).pathname;
      if (/\/cart\/?$/i.test(currentPath)) {
        const pageSnapshot = await readCartPageSnapshot(expectedItems);
        return { ...pageSnapshot, mode: 'page' };
      }
      return { ok: false, mode: 'unavailable', itemCount: null, items: [], empty: false };
    }
    const err = new Error(`無法讀取商店購物車確認資料（HTTP ${result.status}）`);
    if (result.status === 429) err.status = 429;
    throw err;
  }
  const ajaxSnapshot = { ...result, mode: 'ajax' };
  const currentPath = new URL(shopContents().getURL()).pathname;
  // A rendered Shopify cart can contain the line item even if the theme's
  // localized Ajax endpoint returned a stale/empty snapshot. Cross-check the
  // visible cart before treating an HTTP 200 add response as a failed write.
  if (/\/cart\/?$/i.test(currentPath) && ajaxSnapshot.itemCount === 0) {
    const rendered = await readCartPageSnapshot(expectedItems);
    if (rendered.items.length) return { ...rendered, mode: 'page', status: ajaxSnapshot.status, ajaxItemCount: 0, ajaxStatus: ajaxSnapshot.status, endpoint: ajaxSnapshot.endpoint };
  }
  return ajaxSnapshot;
}

async function readCartSnapshotWithRetry(expectedItems = []) {
  let retryAttempt = 0;
  let rateLimitAttempt = 0;
  while (!stopFlag) {
    try {
      return await readCartSnapshot(expectedItems);
    } catch (error) {
      if (!isRetryableAvailabilityError(error)) throw error;
      retryAttempt += 1;
      if (Number(error.status) === 429) rateLimitAttempt += 1;
      const delayMs = retryDelayMs(error, retryAttempt, rateLimitAttempt);
      emitLog(`購物車暫時無法核對${Number(error.status) === 429 ? '（HTTP 429 限流）' : ''}；${Math.ceil(delayMs / 1000)} 秒後重試。按「停止」可取消。`, 'warn');
      if (!await waitWithStop(delayMs)) break;
    }
  }
  const stopped = new Error('已手動停止購物車核對。');
  stopped.code = 'MANUAL_STOP';
  throw stopped;
}

async function readCartPageSnapshot(expectedItems = []) {
  if (!shopContents()) throw new Error('商店視窗已關閉');
  const currentUrl = new URL(shopContents().getURL());
  const naganoCartRoute = isNaganoMarketCartPage(currentUrl.hostname, currentUrl.pathname, '購物車');
  const snapshot = await shopContents().executeJavaScript(`(async () => {
      const isNaganoMarketHost = ${isNaganoMarketHost.toString()};
      const isNaganoMarketCartPage = ${isNaganoMarketCartPage.toString()};
      const expected = ${JSON.stringify(expectedItems.map((item) => ({ title: item.title || item.keyword || '', quantity: (Number(item.baselineQuantity) || 0) + (Number(item.quantity) || 0) })))};
      const bodyText = (document.body?.innerText || '').trim();
      const normalize = (value) => String(value || '').normalize('NFKC').toLocaleLowerCase().replace(/[\\s\\u3000]+/g, '');
      const rowForLink = (link) => {
        for (let node = link.parentElement, depth = 0; node && depth < 12; node = node.parentElement, depth += 1) {
          const text = node.innerText || '';
          const quantityField = node.querySelector('input[type="number"],input[aria-label*="quantity" i],input[aria-label*="数量"],input[name*="quantity" i]');
          const hasRemoveAction = !!node.querySelector('button[aria-label*="削除"],button[aria-label*="remove" i],button[name="remove"],a[href*="cart/change"],a[href*="remove" i],[data-testid*="remove" i],[data-cart-remove]') || /削除する|削除|remove/i.test(text);
          if (quantityField && hasRemoveAction && text.length < 900 && node.querySelectorAll('a[href*="/products/"]').length <= 1) return node;
        }
        return null;
      };
      const hasCartRow = () => Array.from(document.querySelectorAll('a[href*="/products/"]')).some((link) => {
        return Boolean(rowForLink(link));
      });
      const hasExpectedQuantity = () => {
        if (!expected.length) return hasCartRow();
        return expected.every((item) => Array.from(document.querySelectorAll('a[href*="/products/"]')).some((link) => {
          if (!normalize(link.innerText || link.getAttribute('aria-label')).includes(normalize(item.title))) return false;
          const row = rowForLink(link);
          const quantityField = row?.querySelector('input[type="number"],input[aria-label*="quantity" i],input[aria-label*="数量"],input[name*="quantity" i]');
          return Number(quantityField?.value || 0) >= item.quantity;
        }));
      };
      const isEmptyCart = () => /カート(?:には?|の中に).{0,30}(?:商品が?ありません|商品はありません|何も入っていません)|カートは空|カートに何も入っていません|your cart is empty|購物車.*(?:空|沒有商品)/i.test(document.body?.innerText || '');
      // The cart route has already completed its top-level navigation. Give
      // client-rendered line items a short hydration window, but do not leave
      // the purchase run stuck for 15 seconds when the cart is plainly empty
      // or its theme cannot be parsed.
      const waitUntil = Date.now() + 2500;
      while (!hasExpectedQuantity() && !isEmptyCart() && Date.now() < waitUntil) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const links = Array.from(document.querySelectorAll('a[href*="/products/"]'));
      const items = [];
      const seen = new Set();
      for (const link of links) {
        const title = (link.innerText || link.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ');
        if (!title) continue;
        let row = null;
        for (let node = link.parentElement, depth = 0; node && depth < 12; node = node.parentElement, depth += 1) {
          const text = (node.innerText || '').trim();
          const productLinks = node.querySelectorAll('a[href*="/products/"]').length + (node.matches('a[href*="/products/"]') ? 1 : 0);
          const className = typeof node.className === 'string' ? node.className : '';
          const quantityField = node.querySelector('input[type="number"],input[aria-label*="quantity" i],input[aria-label*="数量"],input[name*="quantity" i]');
          const hasRemoveAction = !!node.querySelector('button[aria-label*="削除"],button[aria-label*="remove" i],button[name="remove"],a[href*="cart/change"],a[href*="remove" i],[data-testid*="remove" i],[data-cart-remove]') || /削除する|削除|remove/i.test(text);
          const looksLikeCartLine = /cart[-_ ]?(item|line)|line[-_ ]?item/i.test(className) ||
            node.matches('li, article, tr, [role="listitem"]') || !!quantityField;
          if (text && text.length < 900 && productLinks <= 1 && looksLikeCartLine && quantityField && hasRemoveAction) { row = node; break; }
        }
        // Some storefronts render recommendations as product links beside the cart rows.
        // Only count a product link when its ancestor also contains the cart quantity control and remove action.
        if (!row) continue;
        const href = new URL(link.href, location.href);
        const key = href.pathname + '|' + title;
        if (seen.has(key)) continue;
        seen.add(key);
        const quantityField = row.querySelector('input[type="number"],input[name*="quantity" i],input[aria-label*="quantity" i],input[aria-label*="数量"]');
        const rowText = (row.innerText || title).trim().replace(/\\s+/g, ' ');
        const quantityMatch = rowText.match(/(?:数量|quantity)\\s*[:：]?\\s*(\\d+)/i);
        const variantId = row.getAttribute('data-variant-id') || row.querySelector('[name="id"],input[name*="variant" i]')?.value || href.searchParams.get('variant') || '';
        const variantTitle = Array.from(row.querySelectorAll('.cart-item__details dd,.product-option,[class*="variant" i],[data-variant-title]'))
          .map((node) => (node.innerText || node.textContent || '').trim().replace(/\s+/g, ' ')).filter(Boolean).join(' / ');
        const soldOut = /売り切れ|売切れ|品切れ|在庫切れ|在庫なし|完売|sold\s*out|out\s*of\s*stock|售完|缺貨|無庫存/i.test(rowText);
        const cartLineKey = row.getAttribute('data-key') || row.getAttribute('data-line-key') || row.querySelector('[name="id"][data-key]')?.getAttribute('data-key') || '';
        const removeSelector = 'button[aria-label*="削除"],button[aria-label*="remove" i],button[name="remove"],a[href*="cart/change"],a[href*="remove" i],[data-testid*="remove" i],[data-cart-remove]';
        const removeAction = row.querySelector(removeSelector);
        items.push({ title, productTitle: title, variantTitle, options: variantTitle ? [variantTitle] : [], searchText: rowText, quantity: Number(quantityField?.value || quantityMatch?.[1] || 1), variantId: String(variantId), href: href.pathname, key: String(cartLineKey), explicitSoldOut: soldOut, hasRemoveAction: Boolean(removeAction), removeActionLabel: removeAction?.getAttribute('aria-label') || removeAction?.innerText || '' });
      }
      const empty = /カート(?:には?|の中に).{0,30}(?:商品が?ありません|商品はありません|何も入っていません)|カートは空|カートに何も入っていません|your cart is empty|購物車.*(?:空|沒有商品)/i.test(bodyText);
      const cartPage = /カート|cart/i.test(document.title + ' ' + bodyText.slice(0, 400)) ||
        (isNaganoMarketCartPage(location.hostname, location.pathname, document.title + ' ' + bodyText.slice(0, 400)) && ${naganoCartRoute});
      return { ok: cartPage, empty, itemCount: items.reduce((sum, item) => sum + item.quantity, 0), items, bodyText: bodyText.slice(0, 2500) };
    })()`);
  if (!snapshot.ok) throw new Error('商店購物車頁無法讀取，請確認登入狀態或手動查看購物車。');
  return snapshot;
}

async function removeExplicitlySoldOutCartLines() {
  const pageCart = await readCartPageSnapshot();
  const soldOutLines = pageCart.items.filter((item) => item.explicitSoldOut);
  if (!soldOutLines.length) return { removed: [], remaining: [] };
  const ajaxCart = await readCartSnapshotWithRetry();
  const removed = [];
  const remaining = [];
  for (const line of soldOutLines) {
    const normalizedTitle = normalizeText(line.title || '');
    const matches = ajaxCart.items.filter((item) => {
      if (line.variantId && item.variantId && String(line.variantId) === String(item.variantId)) return true;
      const itemTitle = normalizeText(item.title || item.productTitle || '');
      return itemTitle && normalizedTitle && (itemTitle.includes(normalizedTitle) || normalizedTitle.includes(itemTitle));
    });
    if (matches.length !== 1) {
      remaining.push(line.title);
      emitLog(`購物車品項「${line.title}」標示售完，但無法唯一對應購物車資料；保留該品項並停止自動結帳。`, 'warn');
      continue;
    }
    const ajaxLine = matches[0];
    if (ajaxLine.key && ajaxCart.mode === 'ajax') {
      const result = await shopContents().executeJavaScript(`(async () => {
        const root = window.Shopify?.routes?.root || '/';
        const url = new URL(root.replace(/\\/?$/, '/') + 'cart/change.js', location.origin);
        const response = await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ id: ${JSON.stringify(ajaxLine.key)}, quantity: 0 }) });
        return { ok: response.ok, status: response.status, body: (await response.text()).slice(0, 300) };
      })()`);
      await checkShopResponse();
      if (!result.ok) {
        remaining.push(line.title);
        emitLog(`移除售完品項「${line.title}」失敗（HTTP ${result.status}）；保留購物車並停止自動結帳。`, 'warn');
      } else {
        removed.push(line.title);
        emitLog(`已從購物車移除明確標示售完的品項「${line.title}」。`, 'warn');
      }
    } else if (line.hasRemoveAction) {
      const clicked = await shopContents().executeJavaScript(`(() => {
        const links = Array.from(document.querySelectorAll('a[href*="/products/"]'));
        const normalize = (value) => String(value || '').normalize('NFKC').toLocaleLowerCase().replace(/[\\s\\u3000]+/g, '');
        const link = links.find((node) => normalize(node.innerText || node.getAttribute('aria-label')).includes(${JSON.stringify(normalizedTitle)}));
        if (!link) return false;
        for (let row = link.parentElement, depth = 0; row && depth < 12; row = row.parentElement, depth++) {
          const qty = row.querySelector('input[type="number"],input[name*="quantity" i],input[aria-label*="quantity" i],input[aria-label*="数量"]');
          const remove = row.querySelector('button[aria-label*="削除"],button[aria-label*="remove" i],button[name="remove"],a[href*="cart/change"],a[href*="remove" i],[data-testid*="remove" i],[data-cart-remove]');
          if (qty && remove && /売り切れ|売切れ|品切れ|在庫切れ|在庫なし|完売|sold\\s*out|out\\s*of\\s*stock|售完|缺貨|無庫存/i.test(row.innerText || '')) { remove.click(); return true; }
        }
        return false;
      })()`);
      if (!clicked) remaining.push(line.title);
      else { removed.push(line.title); emitLog(`已要求商店移除售完品項「${line.title}」。`, 'warn'); }
    } else {
      remaining.push(line.title);
    }
  }
  if (removed.length) {
    await sleep(250);
    const cartUrl = await getShopCartUrl(new URL(shopContents().getURL()).origin);
    await navigateShop(cartUrl, { forceReload: true });
  }
  const confirmed = await readCartPageSnapshot();
  const stillSoldOut = confirmed.items.filter((item) => item.explicitSoldOut).map((item) => item.title);
  return { removed, remaining: [...new Set([...remaining, ...stillSoldOut])] };
}

async function confirmCartPreflight() {
  emitLog('此商店無法預先讀取購物車，依設定自動繼續；全部商品處理後會開啟購物車供你核對，不會自動結帳。', 'warn');
  return true;
}

async function getShopCartUrl(origin) {
  if (!shopContents()) return `${origin}/cart/`;
  return shopContents().executeJavaScript(`(() => {
    const link = Array.from(document.querySelectorAll('a[href]')).find((a) => /\\/cart\\/?(?:[?#]|$)/i.test(new URL(a.href, location.href).pathname));
    if (link) return new URL(link.href, location.href).toString();
    const root = window.Shopify?.routes?.root || '/';
    return new URL(root.replace(/\\/?$/, '/') + 'cart/', location.origin).toString();
  })()`);
}

function isChiikawaMarketHost(rawUrl) {
  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase();
    return hostname === 'chiikawamarket.jp' || hostname.endsWith('.chiikawamarket.jp');
  } catch (_) {
    return false;
  }
}

async function verifyCartItems(expectedItems) {
  const matchesExpected = (cart) => expectedItems.filter((expected) => {
    return cartQuantityForExpected(cart.items, expected) <= 0;
  });
  const deadline = Date.now() + 15000;
  let cart;
  let missing;
  let pollAttempt = 0;
  do {
    if (stopFlag) {
      const error = new Error('已手動停止購物車核對。');
      error.code = 'MANUAL_STOP';
      throw error;
    }
    cart = await readCartSnapshotWithRetry(expectedItems);
    missing = matchesExpected(cart);
    if (!missing.length) return cart;
    if (Date.now() >= deadline) break;
    await sleep(Math.min(verificationPollDelayMs(++pollAttempt), Math.max(0, deadline - Date.now())));
  } while (Date.now() < deadline);
  if (missing.length) {
    const expectedSummary = missing.map((item) => `${item.keyword || item.title}（購物車需至少有 1 件）`).join('、');
    const error = new Error(`購物車核對未通過：目標 ${expectedSummary}；實際購物車：${formatCartItemDiagnostics(cart.items)}。請確認商品與款式。`);
    error.code = 'CART_VERIFY_MISMATCH';
    throw error;
  }
}

async function confirmAddedQuantityFromCartApi(product, baselineQuantity, expectedQuantity, expectedKeyword = product.title) {
  const snapshot = await readCartSnapshotWithRetry();
  if (snapshot.mode !== 'ajax') return false;
  return cartQuantityForExpected(snapshot.items, { title: product.title, keyword: expectedKeyword, variantId: product.variantId }) > 0;
}

async function verifyCartVariants(plans, { timeoutMs = 5000, logEachAttempt = true, maxAttempts = Infinity } = {}) {
  const deadline = Date.now() + timeoutMs;
  let cart;
  let missing;
  let pollAttempt = 0;
  do {
    if (stopFlag) {
      const error = new Error('已手動停止購物車核對。');
      error.code = 'MANUAL_STOP';
      throw error;
    }
    cart = await readCartSnapshotWithRetry();
    pollAttempt += 1;
    missing = plans.filter((expected) => {
      return cartQuantityForExpected(cart.items, expected) <= 0;
    });
    if (logEachAttempt) {
      const httpStatus = cart.status ? `HTTP ${cart.status}` : 'HTTP 狀態未知';
      const endpoint = cart.endpoint ? ` ${cart.endpoint}` : '';
      emitLog(`購物車核對第 ${pollAttempt} 次：來源 ${cart.mode || 'ajax'}、${httpStatus}${endpoint}、總數 ${Number(cart.itemCount) || 0} 件；${formatCartItemDiagnostics(cart.items)}。${missing.length ? `尚缺目標款式 ${missing.map((item) => item.keyword || item.title).join('、')}` : '目標款式均已存在於購物車'}。`, missing.length ? 'info' : 'success');
    }
    if (!missing.length || Date.now() >= deadline || pollAttempt >= maxAttempts) break;
    await sleep(Math.min(verificationPollDelayMs(pollAttempt), Math.max(0, deadline - Date.now())));
  } while (Date.now() < deadline);
  if (missing.length) {
    const expectedSummary = missing.map((item) => `${item.keyword || item.title}（購物車需至少有 1 件）`).join('、');
    const actualSummary = `來源 ${cart.mode || '未知'}、總數 ${Number(cart.itemCount) || 0} 件：${formatCartItemDiagnostics(cart.items)}`;
    const error = new Error(`購物車核對未找到指定款式與數量：目標 ${expectedSummary}；實際購物車（${actualSummary}）。請先確認商店頁中的款式與購物車。`);
    error.code = 'CART_VERIFY_MISMATCH';
    error.missing = missing;
    error.cart = cart;
    throw error;
  }
  return cart;
}

async function retryMissingShopifyItemsWithPageForm(plans, missingPlans, { directButton = false } = {}) {
  for (const plan of missingPlans) {
    if (stopFlag) {
      const error = new Error('已手動停止商品頁加購備援。');
      error.code = 'MANUAL_STOP';
      throw error;
    }
    if (!plan.productUrl) {
      throw new Error(`「${plan.keyword || plan.title}」缺少商品頁網址，無法安全改用頁面加購表單。`);
    }
    emitLog(`「${plan.keyword || plan.title}」的加購 API 回覆成功，但購物車未讀到該款式；改由商品頁按鈕補送一次。`, 'warn');
    let currentPath = '';
    let targetPath = '';
    try { currentPath = new URL(shopContents().getURL()).pathname; targetPath = new URL(plan.productUrl).pathname; } catch (_) {}
    if (currentPath !== targetPath) await navigateShop(plan.productUrl);
    let product = await inspectProductPage(plan.keyword || plan.title);
    if (normalizeText(product.title) !== normalizeText(plan.title) || String(product.variantId || '') !== String(plan.variantId)) {
      throw new Error(`「${plan.keyword || plan.title}」頁面備援核對不符（款式ID ${product.variantId || '無'}；預期 ${plan.variantId}），為避免加錯商品已停止。`);
    }
    if (product.requiredChecks?.length) {
      const consent = await checkProductNoticeConsent();
      if (!consent.checked) {
        const continued = await waitForManualNoticeConsent(plan.keyword || plan.title);
        if (!continued || stopFlag) throw new Error('已停止等待商品注意事項確認；沒有送出表單備援。');
      }
      product = await inspectProductPage(plan.keyword || plan.title);
    }
    if (product.isSoldOut) {
      throw new Error(`「${plan.keyword || plan.title}」商品頁加購按鈕目前不可用；沒有執行表單備援，請確認庫存與款式。`);
    }
    if (!await waitForProductButtonEnabled(5000)) {
      throw new Error(`「${plan.keyword || plan.title}」頁面加購按鈕尚未啟用；沒有送出表單備援。`);
    }
    if (directButton) {
      // This storefront sometimes returns HTTP 200 from cart/add.js without
      // persisting the line. Its own product button invokes the working page
      // handler, so try that once before navigating away to /cart.
      const currentCart = await readCartSnapshotWithRetry([plan]);
      const presentBeforeClick = cartQuantityForExpected(currentCart.items, plan);
      if (presentBeforeClick > 0) {
        emitLog(`購物車已找到「${plan.keyword || plan.title}」×${presentBeforeClick}；略過按鈕備援，避免重複加購。`, 'success');
        continue;
      }
      const result = await clickAddToCart(plan.quantity, { interaction: 'dom-click' });
      if (!result.ok) throw new Error(`「${plan.keyword || plan.title}」商品頁按鈕備援失敗：${result.reason}`);
      emitLog(`已在原商品頁觸發一次加購按鈕：「${plan.keyword || plan.title}」×${plan.quantity}（款式ID ${plan.variantId}）；直接核對購物車，不切去購物車再返回。`, 'info');
      try {
        const verified = await verifyCartVariants([plan], { timeoutMs: 1200, maxAttempts: 3, logEachAttempt: false });
        emitLog(`按鈕備援成功：購物車已有「${plan.keyword || plan.title}」×${cartQuantityForExpected(verified.items, plan)}；款式ID ${plan.variantId}。`, 'success');
        continue;
      } catch (error) {
        if (error.code !== 'CART_VERIFY_MISMATCH' || stopFlag) throw error;
      }
      const cartUrl = await getShopCartUrl(new URL(plan.productUrl).origin);
      await navigateShop(cartUrl);
      const rendered = await readCartPageSnapshot([plan]);
      const presentAfterClick = cartQuantityForExpected(rendered.items, plan);
      emitLog(`商品頁按鈕後購物車確認：${rendered.empty ? '空車' : formatCartItemDiagnostics(rendered.items)}。`, presentAfterClick > 0 ? 'success' : 'warn');
      if (presentAfterClick <= 0) {
        throw new Error(`「${plan.keyword || plan.title}」API 與一次商品頁按鈕備援後仍未出現在購物車；已停止且不再重送，請手動檢查商店頁。`);
      }
      continue;
    }
    const before = await readCartFeedback();
    const baselineCount = before.count ?? (Number(plan.baselineQuantity) || 0);
    const result = await clickAddToCart(plan.quantity);
    if (!result.ok) throw new Error(`「${plan.keyword || plan.title}」頁面表單備援失敗：${result.reason}`);
    const submitMethod = result.submitMode === 'requestSubmit' ? `requestSubmit；完整表單欄位：${(result.fieldNames || []).join('、') || '未命名欄位'}` : '原生按鈕點擊';
    emitLog(`已用商品頁原生表單送出「${plan.keyword || plan.title}」×${plan.quantity}（款式ID ${plan.variantId}；${submitMethod}），正在核對購物車。`, 'info');
    const feedback = await waitForCartResponse(plan.keyword || plan.title, baselineCount, 1500);
    emitLog(`原生按鈕互動回報：方式 ${result.submitMode}、按鈕「${result.buttonText || '未讀到按鈕文字'}」、表單 ${result.formAction || '無表單'}、數量 ${result.quantity || plan.quantity}；目前頁面 ${feedback.url || '未知'}、購物車數量 ${feedback.count ?? '未顯示'}、提示 ${feedback.noticeText || '無'}。${feedback.confirmed ? '頁面有加入回饋，仍需核對購物車。' : '頁面未確認加入，仍需核對購物車。'}`, feedback.confirmed ? 'info' : 'warn');
    try {
      await verifyCartVariants([plan], { timeoutMs: 4000 });
      emitLog(`已由 Ajax 購物車確認「${plan.keyword || plan.title}」×${plan.quantity}。`, 'success');
      continue;
    } catch (error) {
      if (error.code !== 'CART_VERIFY_MISMATCH' || stopFlag) throw error;
    }
    const cartUrl = await getShopCartUrl(new URL(plan.productUrl).origin);
    await navigateShop(cartUrl);
    const rendered = await readCartPageSnapshot([plan]);
    const pageHasItem = cartQuantityForExpected(rendered.items, plan) > 0;
    emitLog(`原生表單後交叉核對購物車頁 DOM：${rendered.empty ? '明確顯示空購物車' : `${formatCartItemDiagnostics(rendered.items)}；頁面品項總數 ${rendered.itemCount} 件`}。`, pageHasItem ? 'success' : 'warn');
    if (!pageHasItem && rendered.empty && Number(rendered.itemCount) === 0) {
      if (stopFlag) { const stopped = new Error('已手動停止最後一次商品按鈕核對。'); stopped.code = 'MANUAL_STOP'; throw stopped; }
      emitLog(`Ajax 與購物車頁都明確顯示 0 件；只再嘗試一次完整商品按鈕互動，不重送批次 API。`, 'warn');
      await navigateShop(plan.productUrl);
      let finalProduct = await inspectProductPage(plan.keyword || plan.title);
      if (normalizeText(finalProduct.title) !== normalizeText(plan.title) || String(finalProduct.variantId || '') !== String(plan.variantId)) {
        throw new Error(`最後按鈕操作前商品核對不符（標題「${finalProduct.title || '未知'}」、款式ID ${finalProduct.variantId || '無'}；預期 ${plan.variantId}）；沒有再次送出。`);
      }
      if (finalProduct.requiredChecks?.length) {
        const consent = await checkProductNoticeConsent();
        if (!consent.checked) {
          const continued = await waitForManualNoticeConsent(plan.keyword || plan.title);
          if (!continued || stopFlag) { const stopped = new Error('未完成商品注意事項確認，已取消最後一次按鈕操作。'); stopped.code = 'MANUAL_STOP'; throw stopped; }
        }
        finalProduct = await inspectProductPage(plan.keyword || plan.title);
      }
      if (finalProduct.isSoldOut || !await waitForProductButtonEnabled(5000)) {
        throw new Error(`「${plan.keyword || plan.title}」最後按鈕操作前已售完或按鈕未啟用；沒有再次送出。`);
      }
      const latestCart = await readCartSnapshotWithRetry([plan]);
      const alreadyPresent = cartQuantityForExpected(latestCart.items, plan);
      if (alreadyPresent > 0) {
        emitLog(`最後按鈕操作前購物車已有目標款式（${alreadyPresent} 件）；為避免重複加購，不再點擊。`, 'success');
        continue;
      }
      const finalClick = await clickAddToCart(plan.quantity, { interaction: 'dom-click' });
      if (!finalClick.ok) throw new Error(`最後一次完整按鈕互動未執行：${finalClick.reason}。`);
      emitLog(`最後一次商品按鈕互動已排程：聚焦並捲動至中央、送出 pointer/mouse hover 與 move 事件，再呼叫 click()；按鈕「${finalClick.buttonText || '未讀到文字'}」、表單 ${finalClick.formAction || '無'}、款式 ${finalClick.variantId || '未讀到'}、數量 ${finalClick.quantity || plan.quantity}。`, 'info');
      const finalFeedback = await waitForCartResponse(plan.keyword || plan.title, baselineCount, 2500);
      let clickState = null;
      try { clickState = await shopWindow.webContents.executeJavaScript(`JSON.parse(sessionStorage.getItem('__sniperFinalAddClick') || 'null')`); } catch (_) {}
      emitLog(`最後按鈕互動回饋：click=${clickState?.clicked ? '已觸發' : '尚未觀察到'}${clickState?.trusted === false ? '（程式派送）' : clickState?.trusted === true ? '（瀏覽器輸入事件）' : ''}、submit=${clickState?.submitted ? '已觸發' : '未觸發'}；頁面 ${finalFeedback.url || '未知'}、數量 ${finalFeedback.count ?? '未顯示'}、品項列 ${finalFeedback.rows?.join('；') || '未讀到'}、提示 ${finalFeedback.noticeText || '無'}。`, finalFeedback.confirmed ? 'info' : 'warn');
      try {
        const verified = await verifyCartVariants([plan], { timeoutMs: 5000 });
        emitLog(`最後按鈕互動後購物車已確認：${formatCartItemDiagnostics(verified.items)}。`, 'success');
        continue;
      } catch (finalError) {
        if (finalError.code !== 'CART_VERIFY_MISMATCH' || stopFlag) throw finalError;
      }
      await navigateShop(cartUrl);
      const finalRendered = await readCartPageSnapshot([plan]);
      const finalPageHasItem = cartQuantityForExpected(finalRendered.items, plan) > 0;
      emitLog(`最後按鈕互動後購物車頁核對：${finalRendered.empty ? '明確顯示空購物車' : `${formatCartItemDiagnostics(finalRendered.items)}；頁面總數 ${finalRendered.itemCount} 件`}。`, finalPageHasItem ? 'success' : 'warn');
      if (!finalPageHasItem) throw new Error(`「${plan.keyword || plan.title}」批次 API、原生表單與最後一次完整按鈕互動後，Ajax／購物車頁仍未確認目標數量；流程已停止且不會再送出，請手動檢查購物車與登入狀態。`);
    } else if (!pageHasItem) {
      throw new Error(`「${plan.keyword || plan.title}」原生表單後購物車頁未找到目標款式；目前購物車非空或狀態不明，為避免重複加購已停止，請手動核對。`);
    }
  }
}

async function shouldUseChiikawaMarketButtonFallback(origin) {
  if (isChiikawaMarketHost(origin)) return true;
  // The marker is only used by the local mock shop to exercise the same
  // recovery branch without contacting the production storefront.
  try {
    return Boolean(await shopContents()?.executeJavaScript(
      `document.documentElement?.dataset?.sniperDirectButtonShop === 'chiikawamarket'`
    ));
  } catch (_) {
    return false;
  }
}

async function advanceCartToCheckout() {
  if (!shopContents()) return { ok: false, reason: '商店視窗已關閉' };
  const cartUrl = new URL(shopContents().getURL());
  const naganoCartRoute = isNaganoMarketCartPage(cartUrl.hostname, cartUrl.pathname, '購物車');
  const attempt = () => shopContents().executeJavaScript(`(() => {
    const isNaganoMarketHost = ${isNaganoMarketHost.toString()};
    const isNaganoMarketTermsCheckbox = ${isNaganoMarketTermsCheckbox.toString()};
    const isNaganoMarketCheckoutControl = ${isNaganoMarketCheckoutControl.toString()};
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const labelOf = (box) => Array.from(box.labels || []).map((label) => label.innerText || label.textContent || '').join(' ') || box.closest('label')?.innerText || box.parentElement?.innerText || '';
    const consent = Array.from(document.querySelectorAll('input[type="checkbox"]')).find((box) => {
      const label = labelOf(box);
      return visible(box) && (/同意しました/i.test(label) || (/同意の上|agree|consent/i.test(label) && /規約|利用|terms|policy|agreement/i.test(label)) ||
        (${naganoCartRoute} && isNaganoMarketTermsCheckbox(location.hostname, location.pathname, box.id, label)));
    });
    if (consent && !consent.checked) {
      consent.click();
    }
    const selectors = 'button[name="checkout"],input[name="checkout"],button[data-testid*="checkout" i],a[href*="/checkout" i],form[action*="/checkout" i] button[type="submit"],form[action*="/checkout" i] input[type="submit"]';
    const controls = Array.from(document.querySelectorAll(selectors)).filter(visible);
    if (${naganoCartRoute}) {
      controls.push(...Array.from(document.querySelectorAll('button#checkout,input#checkout,button[name="checkout"],input[name="checkout"]')).filter(visible));
    }
    const textMatch = Array.from(document.querySelectorAll('button,[role="button"],a')).filter(visible).filter((el) => /^(レジに進む|レジへ進む|チェックアウト|ご購入手続きへ|購入手続きへ|ご注文手続きへ|checkout|結帳|前往結帳)$/i.test((el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim()));
    const pocketGuestCheckout = location.hostname.toLowerCase().endsWith('chiikawa-pocket-goods-store.com')
      ? Array.from(document.querySelectorAll('button,[role="button"],a')).filter(visible).filter((el) => /^ゲスト購入する(?:$|\\s|※)/i.test((el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim()))
      : [];
    const pocketCartPurchase = location.hostname.toLowerCase().endsWith('chiikawa-pocket-goods-store.com') && /\\/cart\\/?$/i.test(location.pathname)
      ? Array.from(document.querySelectorAll('button,[role="button"],a')).filter(visible).filter((el) => /^購入する$/i.test((el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim()))
      : [];
    const naganoCheckout = ${naganoCartRoute}
      ? Array.from(document.querySelectorAll('button,input[type="submit"],[role="button"]')).filter(visible).filter((el) =>
          isNaganoMarketCheckoutControl(location.hostname, location.pathname, el.id, el.name, (el.innerText || el.value || el.getAttribute('aria-label') || '').trim()))
      : [];
    const control = [...controls, ...textMatch, ...pocketGuestCheckout, ...pocketCartPurchase, ...naganoCheckout].find((el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true');
    if (!control) {
      const disabled = [...controls, ...textMatch].length > 0;
      return { ok: false, reason: disabled ? '結帳按鈕仍未啟用或還有必填項目' : '找不到明確的結帳按鈕', consentChecked: Boolean(consent?.checked) };
    }
    const label = (control.innerText || control.value || control.getAttribute('aria-label') || '前往結帳').replace(/\\s+/g, ' ').trim();
    control.click();
    return { ok: true, label, consentChecked: Boolean(consent?.checked), url: location.href };
  })()`);
  let result = await attempt();
  if (!result.ok && result.consentChecked && /按鈕仍未啟用/.test(result.reason || '')) {
    await sleep(300);
    result = await attempt();
  }
  return result;
}

async function autofillSavedCardData() {
  if (!savedCardData || !shopWindow || shopWindow.isDestroyed()) return { saved: false, filled: [] };
  let checkoutUrl;
  try { checkoutUrl = new URL(shopWindow.webContents.getURL()); } catch (_) { return { saved: true, filled: [] }; }
  if (!/checkout|checkouts/i.test(checkoutUrl.pathname) || !/chiikawa-pocket-goods-store\.com$/i.test(checkoutUrl.hostname)) {
    return { saved: true, filled: [] };
  }
  if (cardAutofillInProgress) return { saved: true, filled: [] };
  // Do not treat a previous attempt as proof that the current checkout fields
  // still contain the data. Shopify can replace its PCI frames without changing
  // the top-level URL.
  cardAutofillInProgress = true;

  const values = {
    number: savedCardData.number,
    expiry: savedCardData.expiry.replace(/\/(\d{4})$/, (_match, year) => `/${year.slice(-2)}`),
    cardholder: savedCardData.cardholder
  };
  const filled = new Set();
  try {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && filled.size < 3) {
      const frames = shopWindow.webContents.mainFrame?.framesInSubtree || [];
      for (const frame of frames) {
        if (frame.isDestroyed()) continue;
        let frameUrl;
        try { frameUrl = new URL(frame.url); } catch (_) { continue; }
        if (frameUrl.hostname !== 'checkout.pci.shopifyinc.com') continue;
        let kind = '';
        if (/\/number-ltr\.html$/i.test(frameUrl.pathname)) kind = 'number';
        else if (/\/expiry-ltr\.html$/i.test(frameUrl.pathname)) kind = 'expiry';
        else if (/\/name-ltr\.html$/i.test(frameUrl.pathname)) kind = 'cardholder';
        if (!kind || filled.has(kind)) continue;
        try {
          const expectedFrameUrl = frameUrl.href;
          const expectedPath = frameUrl.pathname;
          const result = await frame.executeJavaScript(`(() => {
            const expectedUrl = ${JSON.stringify(expectedFrameUrl)};
            const expectedPath = ${JSON.stringify(expectedPath)};
            // A stale frame reference must never receive a different field's value.
            if (location.href !== expectedUrl || location.pathname !== expectedPath) return { ok: false, reason: 'frame-changed' };
            const kind = ${JSON.stringify(kind)};
            const selectors = {
              number: ['input[autocomplete="cc-number" i]'],
              expiry: ['input[autocomplete="cc-exp" i]'],
              cardholder: ['input[autocomplete="cc-name" i]']
            }[kind] || [];
            const inputs = Array.from(document.querySelectorAll('input'));
            const explicitInput = selectors.map((selector) => document.querySelector(selector)).find(Boolean);
            const typedInputs = inputs.filter((candidate) => ['text', 'tel'].includes((candidate.type || '').toLowerCase()));
            // Shopify PCI frames normally contain exactly one field. Only use a
            // positional fallback when the frame is unambiguous.
            const input = explicitInput || (inputs.length === 1 ? inputs[0] : typedInputs.length === 1 ? typedInputs[0] : null);
            if (!input || input.disabled || input.readOnly) return { ok: false, reason: 'field-not-ready', actualUrl: location.href };
            const value = ${JSON.stringify(values[kind])};
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
            setter ? setter.call(input, value) : input.value = value;
            input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: input.value === value, actualUrl: location.href, actualPath: location.pathname, autocomplete: input.autocomplete, name: input.name, valueMatches: input.value === value };
          })()`);
          // Confirm both the intended PCI frame and the value; never infer success
          // merely because JavaScript ran without throwing.
          if (result?.ok && result.actualPath === frameUrl.pathname && result.actualUrl === expectedFrameUrl && result.valueMatches) filled.add(kind);
        } catch (_) {}
      }
      if (filled.size < 3) await sleep(250);
    }
    const result = { saved: true, filled: Array.from(filled) };
    return result;
  } finally {
    cardAutofillInProgress = false;
  }
}

async function waitForCheckoutPage(timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (!stopFlag && Date.now() < deadline) {
    if (!shopContents()) return '';
    await waitForCaptchaToClear();
    const currentUrl = shopContents().getURL();
    try {
      const url = new URL(currentUrl);
      if (/checkout|checkouts|login|account/i.test(url.pathname) || /checkout/i.test(url.hostname)) return currentUrl;
    } catch (_) {}
    await sleep(250);
  }
  return shopContents()?.getURL() || '';
}

function isCheckoutDestination(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return /checkout|checkouts/i.test(url.pathname) || /checkout/i.test(url.hostname);
  } catch (_) {
    return false;
  }
}

async function openStoreSearchForm() {
  if (!shopContents()) return null;
  return shopContents().executeJavaScript(`new Promise((resolve) => {
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = el.ownerDocument.defaultView.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const readSearch = () => {
      const field = Array.from(document.querySelectorAll('input[type="search"],input[name="q"],input[name*="search" i],input[placeholder*="検索"],input[placeholder*="商品"]')).find(visible);
      const form = field?.closest('form');
      if (!field || !form || (form.method || 'get').toLowerCase() !== 'get') return null;
      const action = new URL(form.getAttribute('action') || location.href, location.href);
      return action.origin === location.origin ? { action: action.toString(), name: field.name || 'q' } : null;
    };
    const finish = (value) => {
      if (done) return;
      done = true;
      observer?.disconnect();
      clearTimeout(timer);
      resolve(value);
    };
    let done = false;
    let observer = null;
    let timer = null;
    const existing = readSearch();
    if (existing) return resolve(existing);
    const control = Array.from(document.querySelectorAll('button,[role="button"],a'))
      .find((el) => visible(el) && /^(?:さがす|検索|search)$/i.test((el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim()));
    observer = new MutationObserver(() => {
      const result = readSearch();
      if (result) finish(result);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    timer = setTimeout(() => finish(readSearch()), 700);
    control?.click();
    const immediate = readSearch();
    if (immediate) finish(immediate);
  })`);
}

async function attemptAiProductRescue({ origin, keyword, cards, catalogCache, reason }) {
  const assistant = getAiAssistant();
  if (!assistant.isEnabled() || aiRescueUsedThisRun || stopFlag) return null;
  aiRescueUsedThisRun = true;
  emitLog(`[偵測到意外狀況，調用AI輔助功能] ${reason}；最多嘗試一次，只協助商品定位。`, 'warn');
  emitStatus({ phase: 'ai-rescue' });
  const restoreStatus = () => { if (isRunning && !stopFlag) emitStatus({ phase: 'running' }); };
  const result = await assistant.rescue({ keyword, candidates: (cards || []).slice(0, 12), reason });
  if (!result.ok) {
    emitLog(`AI 安全降級：${result.reason}；回到原購物流程。`, 'warn');
    if (isRunning) emitStatus({ phase: 'ai-degraded' });
    restoreStatus();
    return null;
  }
  const safeCandidates = (cards || []).slice(0, 12);
  if (result.candidateIndex >= 0) {
    const selected = safeCandidates[result.candidateIndex];
    try {
      const selectedUrl = new URL(selected.href);
      if (selectedUrl.origin === origin && /\/products?\/[^/?#]+/i.test(selectedUrl.pathname)) {
        emitLog(`AI 接手救援：建議核對候選商品「${String(selected.title || keyword).slice(0, 100)}」；仍須通過原商品頁名稱、款式、庫存與按鈕檢查。`, 'info');
        restoreStatus();
        return selectedUrl.toString();
      }
    } catch (_) {}
  }
  for (const query of result.searchQueries || []) {
    if (stopFlag) break;
    emitLog(`AI 接手救援：以簡化關鍵字「${query.slice(0, 80)}」查詢商品索引，結果仍需原流程核對。`, 'info');
    try {
      const found = await findShopifyProductJson(origin, query, catalogCache);
      if (found) {
        const foundUrl = new URL(found.href);
        if (foundUrl.origin === origin && /\/products?\/[^/?#]+/i.test(foundUrl.pathname)) {
          emitLog(`AI 輔助找到候選「${String(found.title || query).slice(0, 100)}」；將由原商品頁流程驗證，未通過前不會加購。`, 'success');
          restoreStatus();
          return foundUrl.toString();
        }
      }
    } catch (_) {
      // A rescue lookup is optional; a failed suggestion must not replace the
      // established discovery/skip path or prevent later targets from running.
    }
  }
  emitLog('AI 未找到可安全核對的候選商品；依原流程略過本項並繼續。', 'warn');
  restoreStatus();
  return null;
}

async function resolveProductPage(inputUrl, keyword, origin, catalogCache) {
  const directProduct = inputUrl.pathname.match(/\/products\/([^/]+)/i);
  if (directProduct) return inputUrl.toString();

  const currentMatch = await currentProductPageMatch(keyword, origin);
  if (currentMatch) {
    emitLog(`目前商店視窗已開啟符合「${keyword}」的商品頁，直接使用該頁核對，略過重新搜尋。`, 'info');
    return currentMatch;
  }

  // A collection card can expose a pre-release badge that is absent from the
  // lightweight predictive-search result. Inspect the supplied collection
  // first so scheduled runs wait on that exact target instead of searching.
  let cards = catalogCache?.origin === origin && catalogCache.url === inputUrl.toString() && Array.isArray(catalogCache.cards)
    ? catalogCache.cards : null;
  if (!cards?.length) {
    if (shopWindow.webContents.getURL() !== inputUrl.toString()) await navigateShop(inputUrl.toString());
    cards = await extractProductCards();
    if (catalogCache) Object.assign(catalogCache, { origin, url: inputUrl.toString(), cards });
  }
  let collectionMatch = selectMatchingProduct(cards, keyword, origin);
    // Collections can hydrate in segments after load. Do a fast initial scan,
    // then a few bounded incremental reads for cards added just afterwards.
    // Re-scan only this still-unmatched target; F9 cancels before search fallback.
    if (!collectionMatch && /\/collections\//i.test(inputUrl.pathname)) {
    for (let attempt = 1; attempt <= 4 && !collectionMatch && !stopFlag; attempt += 1) {
        emitLog(`集合頁尚未命中「${keyword}」，進行第 ${attempt} 次短間隔增量掃描。`, 'info');
      if (!await waitWithStop(250)) break;
      cards = await extractProductCards();
      if (catalogCache) Object.assign(catalogCache, { origin, url: inputUrl.toString(), cards });
      collectionMatch = selectMatchingProduct(cards, keyword, origin);
      if (collectionMatch) emitLog(`集合頁增量掃描第 ${attempt} 次命中「${collectionMatch.title || keyword}」。`, 'success');
    }
  }
  // F9 must cancel discovery before it can trigger a JSON or store-search request.
  if (stopFlag) return '';
  if (collectionMatch && /販売開始前|発売前|販売前|販売開始まで|発売開始前|尚未開賣|尚未開售|coming soon/i.test(collectionMatch.cardText || '')) {
    const error = new Error(`「${collectionMatch.title || keyword}」在商品卡片標示尚未開賣。`);
    error.code = 'RELEASE_NOT_STARTED';
    error.productTitle = collectionMatch.title || keyword;
    throw error;
  }
    if (collectionMatch) {
      emitLog(`已由集合頁直接命中「${collectionMatch.title || keyword}」，略過商店搜尋並開啟商品頁核對。`, 'success');
      return collectionMatch.href;
    }

  // Shopify's Predictive Search and product JSON are much lighter than
  // loading a collection/search result page (which also waits for images and
  // theme hydration). Treat this only as a locator: the product page DOM is
  // still inspected before any add request is made.
    const shopifyProduct = await findShopifyProductJson(origin, keyword, catalogCache);
  if (shopifyProduct) {
    emitLog(`已由 Shopify 商品 JSON 找到「${shopifyProduct.title || keyword}」${shopifyProduct.variantTitle ? `／${shopifyProduct.variantTitle}` : ''}；仍會開啟商品頁核對後才加購。`, 'info');
    return shopifyProduct.href;
  }

  let match = cards?.length ? selectMatchingProduct(cards, keyword, origin) : null;
  if (!cards?.length) {
    if (shopWindow.webContents.getURL() !== inputUrl.toString()) await navigateShop(inputUrl.toString());
    cards = await extractProductCards();
    if (catalogCache) Object.assign(catalogCache, { origin, url: inputUrl.toString(), cards });
    match = selectMatchingProduct(cards, keyword, origin);
  }
  const pocketCatalog = new URL(origin).hostname.toLowerCase().endsWith('chiikawa-pocket-goods-store.com');
  if (!match && pocketCatalog) {
    // The Pocket storefront streams its product cards after Electron's loadURL
    // resolves. Give its client render a short, bounded chance to finish before
    // falling back to /search (which this storefront does not implement).
    for (let attempt = 0; attempt < 7 && !match && !stopFlag; attempt += 1) {
      await sleep(300);
      cards = await extractProductCards();
      if (catalogCache) Object.assign(catalogCache, { origin, url: inputUrl.toString(), cards });
      match = selectMatchingProduct(cards, keyword, origin);
    }
  }
  let matchSource = cards === catalogCache?.cards ? '已掃描商品清單' : '目前商品頁';
  if (!match) {
    const search = await openStoreSearchForm();
    if (search) {
      const searchUrl = new URL(search.action);
      searchUrl.searchParams.set(search.name, keyword);
      emitLog(`目前頁面沒有找到「${keyword}」，正在使用商店自己的搜尋欄再找一次。`, 'info');
      await navigateShop(searchUrl.toString());
      cards = await extractProductCards();
      match = selectMatchingProduct(cards, keyword, origin);
      matchSource = '商店搜尋結果';
    } else if (pocketCatalog) {
      // This custom storefront redirects unsupported /search requests to the
      // home page. Keep waiting on the supplied catalog instead of navigating
      // to a route that cannot return search results.
      const rescued = await attemptAiProductRescue({ origin, keyword, cards, catalogCache, reason: '口袋商店目標清單與原搜尋均未命中' });
      if (rescued) return rescued;
      const error = new Error(`目前頁面尚未出現「${keyword}」；口袋商店已留在商品清單等待更新。`);
      error.code = 'TARGET_NOT_FOUND';
      error.productTitle = keyword;
      emitLog(productSearchDiagnostics(keyword, cards, catalogCache), 'warn');
      throw error;
    } else {
      // Many Shopify themes hide their search field behind a magnifier. Their
      // standard GET search route is the least invasive fallback.
      const searchUrl = new URL('/search', origin);
      searchUrl.searchParams.set('q', keyword);
      emitLog(`沒有找到可展開的搜尋欄，正在嘗試商店的搜尋結果頁。`, 'info');
      await navigateShop(searchUrl.toString());
      cards = await extractProductCards();
      match = selectMatchingProduct(cards, keyword, origin);
      matchSource = '商店搜尋結果';
    }
  }
  if (!match) {
    const rescued = await attemptAiProductRescue({ origin, keyword, cards, catalogCache, reason: '集合頁與商店搜尋結果仍未命中目標' });
    if (rescued) return rescued;
    emitLog(productSearchDiagnostics(keyword, cards, catalogCache), 'warn');
    const error = new Error(`目前頁面尚未出現「${keyword}」。`);
    error.code = 'TARGET_NOT_FOUND';
    error.productTitle = keyword;
    throw error;
  }
  if (/販売開始前|発売前|販売前|販売開始まで|発売開始前|尚未開賣|尚未開售|coming soon/i.test(match.cardText || '')) {
    const error = new Error(`「${match.title || keyword}」在商品卡片標示尚未開賣。`);
    error.code = 'RELEASE_NOT_STARTED';
    error.productTitle = match.title || keyword;
    throw error;
  }
  emitLog(`已在${matchSource}找到「${match.title || keyword}」，正在核對商品頁。`, 'info');
  return match.href;
}

async function findShopifyProductJson(origin, keyword, catalogCache) {
  if (!shopContents() || shopWindow.isDestroyed()) return null;
  const key = normalizeText(keyword);
  const keywordParts = splitTargetKeyword(keyword);
  const mainKey = normalizeText(keywordParts.main);
  const variantKey = normalizeText(keywordParts.variant);
  if (!key) return null;
  const cached = catalogCache?.jsonProducts;
  if (catalogCache?.origin === origin && Array.isArray(cached)) {
    const cachedMatch = selectMatchingProduct(cached, keyword, origin);
    if (cachedMatch) return cachedMatch;
  }
  let result;
  try {
    result = await shopContents().executeJavaScript(`(async () => {
      if (!window.Shopify?.routes?.root) return { supported: false, products: [] };
      const root = window.Shopify.routes.root || '/';
      const suggestUrl = new URL(root.replace(/\\/?$/, '/') + 'search/suggest.json', location.origin);
      suggestUrl.searchParams.set('q', ${JSON.stringify(keyword)});
      suggestUrl.searchParams.set('resources[type]', 'product');
      suggestUrl.searchParams.set('resources[limit]', '8');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1800);
      try {
        const response = await fetch(suggestUrl, { credentials: 'same-origin', headers: { Accept: 'application/json' }, signal: controller.signal });
        if (!response.ok) return { supported: true, status: response.status, products: [] };
        const data = await response.json();
        const entries = data?.resources?.results?.products || data?.products || [];
        return { supported: true, products: entries.slice(0, 8).map((item) => ({
          href: new URL(item.url || ('/products/' + item.handle), location.origin).toString(),
          title: String(item.title || ''), searchText: [item.title, item.handle, item.vendor, item.type].filter(Boolean).join(' '),
          imageText: '', cardText: '', handle: String(item.handle || new URL(item.url || '/', location.origin).pathname.split('/').filter(Boolean).pop() || '')
        })) };
      } catch (error) { return { supported: true, error: String(error?.message || error), products: [] }; }
      finally { clearTimeout(timer); }
    })()`);
  } catch (_) { return null; }
  await checkShopResponse();
  if (!result?.supported || !Array.isArray(result.products) || !result.products.length) return null;

  // Load product.js for the strongest title/variant match. This is one small
  // same-origin request, only for the best search candidate, and is cached for
  // other keywords in the same run.
  const ranked = result.products.filter((item) => {
    const searchText = normalizeText(item.searchText);
    return searchText.includes(key) || Boolean(keywordParts.variant && mainKey && searchText.includes(mainKey));
  });
  const candidates = ranked.length ? ranked : result.products;
  const ranking = rankProductCandidates(candidates, keyword);
  if (!ranking.candidate && ranking.ambiguous) {
    const choices = ranking.matches.slice(0, 5).map((item) => `${item.title || item.handle} (${item.href})`).join('；');
    throw new Error(`Shopify 搜尋找到多個同等符合「${keyword}」的商品：${choices}。請補上款式或更完整名稱；程式沒有加購任何商品。`);
  }
  if (ranking.candidate) {
    candidates.splice(0, candidates.length, ranking.candidate);
  }
  const candidate = candidates[0];
  let productData;
  try {
    productData = await shopContents().executeJavaScript(`(async () => {
      const url = new URL(${JSON.stringify(candidate.href)}, location.origin);
      const handle = ${JSON.stringify(candidate.handle)};
      const endpoint = new URL((window.Shopify?.routes?.root || '/').replace(/\\/?$/, '/') + 'products/' + encodeURIComponent(handle) + '.js', location.origin);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1600);
      try {
        const response = await fetch(endpoint, { credentials: 'same-origin', headers: { Accept: 'application/json' }, signal: controller.signal });
        if (!response.ok) return null;
        const product = await response.json();
        return { title: String(product.title || ''), variants: (product.variants || []).map((variant) => ({ id: String(variant.id || ''), title: String(variant.title || ''), available: variant.available !== false, options: (variant.options || []).map(String) })) };
      } catch (_) { return null; } finally { clearTimeout(timer); }
    })()`);
  } catch (_) { productData = null; }
  await checkShopResponse();
  const normalizedProductTitle = normalizeText(productData?.title || candidate.title);
  let href = candidate.href;
  let variantTitle = '';
  if (!ranked.length && !productData?.variants?.length) return null;
  if (!targetTextMatches(normalizedProductTitle, keyword) && productData?.variants?.length) {
    const variants = productData.variants.filter((variant) => {
      const variantText = normalizeText([variant.title, ...variant.options].join(' '));
      const variantMatches = variantText.includes(key) || Boolean(variantKey && variantText.includes(variantKey));
      return variantMatches && (!mainKey || normalizedProductTitle.includes(mainKey) || normalizeText(candidate.title).includes(mainKey));
    });
    if (variants.length === 1) {
      variantTitle = variants[0].title;
      const variantUrl = new URL(href);
      variantUrl.searchParams.set('variant', variants[0].id);
      href = variantUrl.toString();
    } else if (!ranked.length) return null;
  }
  const product = { href, title: productData?.title || candidate.title, searchText: `${productData?.title || candidate.title} ${variantTitle}`, variantTitle, imageText: '', cardText: '' };
  if (catalogCache) {
    catalogCache.origin = origin;
    catalogCache.jsonProducts = [...(catalogCache.jsonProducts || []).filter((item) => new URL(item.href).pathname !== new URL(product.href).pathname), product];
    if (variantTitle && productData?.variants?.length) {
      const selectedVariant = productData.variants.find((variant) => normalizeText([variant.title, ...variant.options].join(' ')) === normalizeText(variantTitle));
      if (selectedVariant) {
        catalogCache.variantHints ||= Object.create(null);
        catalogCache.variantHints[new URL(product.href).pathname] = { id: selectedVariant.id, title: variantTitle };
      }
    }
  }
  return product;
}

async function currentProductPageMatch(keyword, origin) {
  if (!shopContents()) return null;
  let current;
  try { current = new URL(shopContents().getURL()); } catch (_) { return null; }
  if (current.origin !== origin || !/\/products\/[^/]+/i.test(current.pathname)) return null;
  const title = await shopContents().executeJavaScript('(document.querySelector("h1")?.innerText || document.title || "").trim()');
  return normalizeText(title).includes(normalizeText(keyword)) ? current.toString() : null;
}

function ensureMainWindowUrl(raw) {
  try {
    return validateSiteUrl(raw);
  } catch (err) {
    emitLog(`請輸入有效的商品或系列頁網址：${err.message}`, 'error');
    return null;
  }
}

ipcMain.on('sniper:open-shop', async (_event, rawUrl) => {
  if (isRunning || isOpeningShop) {
    emitLog('目前正在執行商店操作，請等這一步完成後再切換頁面。', 'warn');
    return;
  }
  const url = ensureMainWindowUrl(rawUrl);
  if (!url) return;
  isOpeningShop = true;
  try {
    setBrowserPaneVisible(true);
    emitLog('正在開啟商店視窗；若需要會員登入，請在此視窗登入。登入狀態會保存在本程式的商店視窗。', 'info');
    await navigateShop(url.toString());
    emitLog('商店頁已開啟。登入完成後即可回到控制台啟動加購。', 'success');
  } catch (err) {
    emitLog(err.message, err.status === 429 ? 'warn' : 'error');
  } finally {
    isOpeningShop = false;
  }
});

ipcMain.on('sniper:stop', () => {
  stopFlag = true;
  const contents = shopContents();
  if (contents?.isLoading()) contents.stop();
  contents?.executeJavaScript('window.__sniperCartReadController?.abort()').catch(() => {});
  emitLog('收到停止指令；完成目前頁面後停止。', 'warn');
});

ipcMain.on('sniper:start', async (_event, cfg) => {
  if (isRunning) return;
  if (isOpeningShop) {
    emitLog('商店頁仍在開啟，請稍候再開始。', 'warn');
    return;
  }
  const inputUrl = ensureMainWindowUrl(cfg.siteUrl);
  if (!inputUrl) return;

  const submittedItems = (cfg.items || []).map((item) => String(item).trim()).filter(Boolean);
  const items = [];
  const repeatCounts = new Map();
  for (const keyword of submittedItems) {
    const key = normalizeText(keyword);
    if (!repeatCounts.has(key)) {
      repeatCounts.set(key, 1);
      items.push(keyword);
    } else {
      repeatCounts.set(key, repeatCounts.get(key) + 1);
    }
  }
  if (!items.length) {
    emitLog('請至少輸入一個商品關鍵字。', 'error');
    return;
  }

  const quantity = Number(cfg.targetQty);
  if (!Number.isSafeInteger(quantity) || quantity < 1) {
    emitLog('請輸入大於 0 的整數數量。', 'error');
    return;
  }
  const scheduledAt = cfg.scheduledAt == null ? null : Number(cfg.scheduledAt);
  if (scheduledAt !== null && !Number.isFinite(scheduledAt)) {
    emitLog('定時日期或時間無效，請重新設定。', 'error');
    return;
  }
  const origin = inputUrl.origin;
  const repeatedLines = submittedItems.length - items.length;
  activeShopOrigin = origin;
  aiRescueUsedThisRun = false;
  isRunning = true;
  stopFlag = false;

  const slot = {
    id: 1,
    currentItem: items[0],
    latencyMs: 0,
    status: '待命',
    addedItems: []
  };
  const slots = [slot];
  let remainingTarget = items.length;
  let completedSlots = 0;

  emitSlots(slots);
  const isWaitingForSchedule = scheduledAt !== null && scheduledAt > Date.now();
  emitStatus({ phase: isWaitingForSchedule ? 'waiting' : 'running', remainingTarget, totalTarget: items.length, completedSlots });
  emitLog(`本批共 ${items.length} 個不同目標；每個關鍵字設定 ${quantity} 件，使用同一個商店購物車。`, 'success');
  if (repeatedLines > 0) {
    emitLog(`已合併 ${repeatedLines} 行重複關鍵字；同一商品會按重複行數累計數量，並遵守商店單筆上限。`, 'info');
  }

  try {
    if (!await waitForScheduledStart(scheduledAt)) {
      const error = new Error('已手動停止，沒有送出商品。');
      error.code = 'MANUAL_STOP';
      throw error;
    }
    emitStatus({ phase: 'running', remainingTarget, totalTarget: items.length, completedSlots });
    const storeWindow = ensureShopWindow(origin);
    storeWindow.show();
    storeWindow.focus();
    const alreadyOnFirstTarget = await currentProductPageMatch(items[0], origin);
    if (alreadyOnFirstTarget) {
      emitLog('目前已在第一個目標商品頁，略過系列頁載入以節省時間。', 'info');
    } else {
      await navigateShop(inputUrl.toString());
    }
    let batchMode = await supportsShopifyBatchCart();
    if (batchMode) emitLog('已辨識 Shopify 商店：先核對所有目標款式，再以單一批次加入購物車。', 'info');
    const initialCart = await readCartSnapshotWithRetry();
    if (batchMode && initialCart.mode !== 'ajax') {
      batchMode = false;
      emitLog('此商店不支援可用的 Shopify cart.js，已改用商品頁原生加購按鈕。', 'warn');
    }
    if (initialCart.mode === 'unavailable') {
      const confirmed = await confirmCartPreflight();
      if (!confirmed) throw new Error('你取消了購物車確認；沒有送出任何商品。');
    }
    const processedProductPaths = new Set();
    const processedVariantIds = new Set();
    const batchPlans = [];
    const expectedCartItems = [];
    const catalogCache = { origin: '', url: '', cards: null };
    for (const keyword of items) {
      if (stopFlag) break;
      slot.currentItem = keyword;
      slot.status = '搜尋商品';
      emitSlots(slots);
      const startedAt = performance.now();

      let productUrl = null;
      let product;
      const requestedItemQuantity = quantity * repeatCounts.get(normalizeText(keyword));
      if (!Number.isSafeInteger(requestedItemQuantity)) {
        throw new Error(`「${keyword}」累計數量超出安全範圍，沒有送出商品。`);
      }
      let retryAttempt = 0;
      let rateLimitAttempt = 0;
      let lastWaitReason = '';
      let refreshBeforeNextAttempt = false;
      let productSkipped = false;
      while (!stopFlag) {
        try {
          if (refreshBeforeNextAttempt) {
            if (!productUrl) catalogCache.cards = null;
            await navigateShop(productUrl || inputUrl.toString(), { forceReload: true });
            refreshBeforeNextAttempt = false;
          }
          if (!productUrl) productUrl = await resolveProductPage(inputUrl, keyword, origin, catalogCache);
          if (stopFlag) break;
          if (new URL(shopWindow.webContents.getURL()).toString() !== new URL(productUrl).toString()) {
            await navigateShop(productUrl);
          }
          emitLog(`已開啟商品頁，正在核對標題、款式與加購按鈕：「${keyword}」。`, 'info');
          const variantHint = catalogCache.variantHints?.[new URL(productUrl).pathname] || null;
          product = await inspectProductPage(keyword, 0, variantHint);
          if (product.needsManualSelection) {
            slot.currentItem = product.title || keyword;
            slot.status = '等待手動選款';
            emitSlots(slots);
            emitStatus({ phase: 'waiting-manual', remainingTarget, totalTarget: items.length, completedSlots });
            if (!await waitForManualProductSelection(keyword)) {
              if (stopFlag) break;
              throw new Error('商店視窗已關閉，無法確認商品款式。');
            }
            product = await inspectProductPage(keyword, 0, variantHint);
          }
          if (product.buttonDisabled && product.requiredChecks?.length) {
            const consentResult = await checkProductNoticeConsent();
            if (consentResult.checked) {
              emitLog(`已自動勾選「${product.title}」頁面明確標示的商品注意事項。`, 'info');
            } else {
              slot.currentItem = product.title || keyword;
              slot.status = '等待手動同意';
              emitSlots(slots);
              emitStatus({ phase: 'waiting-manual', remainingTarget, totalTarget: items.length, completedSlots });
              if (!await waitForManualNoticeConsent(keyword)) {
                if (stopFlag) break;
                throw new Error('商店視窗已關閉，無法確認注意事項同意狀態。');
              }
            }
            product = await inspectProductPage(keyword, 0, variantHint);
            if (product.buttonDisabled) {
              await waitForProductButtonEnabled(750);
              product = await inspectProductPage(keyword, 0, variantHint);
            }
            if (product.buttonDisabled) {
              const error = new Error(`「${product.title}」加購按鈕仍未啟用。`);
              error.code = 'BUTTON_NOT_READY';
              error.productTitle = product.title;
              throw error;
            }
          }
          break;
        } catch (err) {
          if (stopFlag) break;
          // Keep productUrl empty while collection discovery is still waiting.
          // A pre-release card's retryUrl is the collection itself; caching it
          // as a product URL skips resolveProductPage on the next pass and
          // inspects the collection's generic <h1> (for example "Products").
          if (err.code === 'SOLD_OUT') {
            productSkipped = true;
            slot.currentItem = err.productTitle || keyword;
            slot.status = '售完跳過';
            remainingTarget = Math.max(0, remainingTarget - 1);
            emitSlots(slots);
            emitStatus({ phase: 'running', remainingTarget, totalTarget: items.length, completedSlots });
            emitLog(`「${err.productTitle || keyword}」已確認售完，已略過且不會送出加購；繼續處理其餘目標。`, 'warn');
            break;
          }
          if (err.code === 'TARGET_NOT_FOUND' || (err.code === 'RELEASE_NOT_STARTED' && scheduledAt === null)) {
            productSkipped = true;
            slot.currentItem = err.productTitle || keyword;
            slot.status = err.code === 'TARGET_NOT_FOUND' ? '未找到跳過' : '尚未開賣跳過';
            remainingTarget = Math.max(0, remainingTarget - 1);
            emitSlots(slots);
            emitStatus({ phase: 'running', remainingTarget, totalTarget: items.length, completedSlots });
            emitLog(err.code === 'TARGET_NOT_FOUND'
              ? `找不到目標商品「${keyword}」，已略過並繼續下一項。`
              : `「${err.productTitle || keyword}」尚未開賣且未啟用定時功能，已略過並繼續下一項。`, 'warn');
            break;
          }
          const canWaitForStock = isRetryableAvailabilityError(err);
          if (!canWaitForStock) throw new Error(`「${keyword}」商品頁核對中止：${err.message}`);
          retryAttempt += 1;
          const rateLimited = err.status === 429;
          if (rateLimited) rateLimitAttempt += 1;
          const delayMs = retryDelayMs(err, retryAttempt, rateLimitAttempt);
          const reason = rateLimited ? '商店限流，進入冷卻' : err.code === 'RELEASE_NOT_STARTED' ? '商品尚未開賣，等待開放購買' : err.code === 'TARGET_NOT_FOUND' ? '頁面尚未出現目標商品' : err.code === 'TITLE_NOT_READY' ? `商品頁標題仍未吻合（${String(err.message || '').slice(0, 180)}）` : err.code === 'BUTTON_NOT_READY' ? '加購按鈕尚未可用' : err.code === 'PAGE_NOT_READY' || err.code === 'PAGE_SCRIPT_ERROR' ? '商品頁仍在載入' : '商店連線暫時中斷';
          slot.status = rateLimited ? '限流退避' : '等待可購買';
          emitSlots(slots);
          emitStatus({ phase: 'waiting-availability', remainingTarget, totalTarget: items.length, completedSlots });
          if (rateLimited || reason !== lastWaitReason || retryAttempt === 1 || retryAttempt % 5 === 0) {
            emitLog(`「${keyword}」${reason}；${Math.ceil(delayMs / 1000)} 秒後重新檢查。按「停止」可取消。`, 'warn');
          }
          lastWaitReason = reason;
          if (!await waitWithStop(delayMs)) break;
          refreshBeforeNextAttempt = shouldReloadAfterRetry(err);
        }
      }
      if (!stopFlag) emitStatus({ phase: 'running', remainingTarget, totalTarget: items.length, completedSlots });
      if (stopFlag) break;
      if (productSkipped) continue;
      const addQuantity = product.purchaseLimit ? Math.min(requestedItemQuantity, product.purchaseLimit) : requestedItemQuantity;
      if (addQuantity < requestedItemQuantity) {
        emitLog(`「${product.title}」商店頁標示／提供的單筆上限為 ${product.purchaseLimit} 件；已由 ${requestedItemQuantity} 件調整為 ${addQuantity} 件。`, 'warn');
      }
      const productPath = new URL(product.url).pathname;
      const baselineQuantity = initialCart.items.reduce((sum, item) => {
        return cartItemMatchesExpected(item, { title: product.title, keyword, variantId: product.variantId })
          ? sum + item.quantity : sum;
      }, 0);
      if (processedProductPaths.has(productPath)) {
        throw new Error(`多個關鍵字對應到同一個商品「${product.title}」，為避免重複加購，程式已停止。`);
      }
      processedProductPaths.add(productPath);
      const targetPlan = { title: product.title, keyword, variantId: String(product.variantId || ''), quantity: addQuantity, baselineQuantity, productUrl: product.url };
      if (baselineQuantity > 0) {
        if (batchMode) {
          if (!product.variantId) throw new Error(`「${product.title}」購物車已有同名品項，但頁面款式編號無法確認；請先手動核對款式。`);
          if (processedVariantIds.has(String(product.variantId))) {
            throw new Error(`多個關鍵字對應到同一個商品款式「${product.title}」，為避免重複加入，程式已停止。`);
          }
          processedVariantIds.add(String(product.variantId));
          batchPlans.push(targetPlan);
        } else {
          expectedCartItems.push({ keyword, title: product.title, variantId: product.variantId || '', quantity: addQuantity, baselineQuantity });
        }
        slot.currentItem = product.title;
        slot.status = '購物車已有目標';
        slot.latencyMs = Math.round(performance.now() - startedAt);
        completedSlots += 1;
        remainingTarget = Math.max(0, remainingTarget - 1);
        emitSlots(slots);
        emitStatus({ phase: 'running', remainingTarget, totalTarget: items.length, completedSlots });
        emitLog(`購物車原本已有目標款式「${product.title}」×${baselineQuantity}（款式ID ${product.variantId || '未讀到'}）；視為已處理，不重複加購並保留現有數量。`, 'success');
        continue;
      }
      if (batchMode) {
        if (!product.variantId) throw new Error(`「${product.title}」商品頁沒有可確認的款式編號，為避免加入錯誤款式，已停止批次。`);
        if (processedVariantIds.has(String(product.variantId))) {
          throw new Error(`多個關鍵字對應到同一個商品款式「${product.title}」，為避免重複加入，程式已停止。`);
        }
        processedVariantIds.add(String(product.variantId));
        batchPlans.push(targetPlan);
      }
      slot.currentItem = product.title;
      slot.status = '核對完成';
      slot.latencyMs = Math.round(performance.now() - startedAt);
      emitSlots(slots);

      if (batchMode) {
        slot.status = '等待批次加入';
        emitSlots(slots);
        emitLog(`已核對「${product.title}」款式；全部目標核對完後會一次送出，不會逐件打開購物車。`, 'info');
        continue;
      }

      slot.status = '加入購物車';
      emitSlots(slots);
      if (initialCart.mode === 'page' || initialCart.mode === 'unavailable') {
        let cartBefore;
        try { cartBefore = await readCartFeedback(); }
        catch (error) { throw new Error(`讀取加購前頁面狀態失敗：${String(error?.message || error).slice(0, 260)}`); }
        const baselineCount = cartBefore.count ?? initialCart.itemCount ?? 0;
        lastShop429 = null;
        let addResult;
        try { addResult = await clickAddToCart(addQuantity); }
        catch (error) { throw new Error(`執行商品頁加購按鈕失敗：${String(error?.message || error).slice(0, 260)}`); }
        if (!addResult.ok) throw new Error(`${addResult.reason}${addResult.available ? `（可選：${addResult.available.join(', ')}）` : ''}`);
        emitLog(`已用原生點擊送出「${product.title}」${addQuantity} 件，正在依序處理下一個目標；全部完成後會開啟購物車核對。`, 'info');
        // Some storefronts show a success dialog only after their client-side
        // add-to-cart request settles. Keep the observer alive long enough for
        // delayed modal/toast feedback; never resend the add request on timeout.
        const response = await waitForCartResponse(product.title, baselineCount, 8000);
        if (response.pocketAdded) emitLog(`已收到商店「カートに追加しました」成功提示，確認「${product.title}」已加入。`, 'success');
        if (!response.confirmed && initialCart.mode === 'ajax') {
          response.confirmed = await confirmAddedQuantityFromCartApi(product, baselineQuantity, addQuantity, keyword);
          if (response.confirmed) emitLog(`商店頁沒有提示訊息；已由購物車資料確認「${product.title}」數量增加 ${addQuantity} 件。`, 'info');
        }
        await checkShopResponse();
        if (!response.confirmed) {
          throw new Error(`已送出「${product.title}」，但商店頁尚未確認加入；已停止且不會自動重送，請先手動查看購物車。`);
        }
        slot.addedItems.push(product.title);
        expectedCartItems.push({ keyword, title: product.title, variantId: product.variantId || '', quantity: addQuantity, baselineQuantity });
        slot.status = '已送出，待購物車核對';
        slot.latencyMs = Math.round(performance.now() - startedAt);
        completedSlots += 1;
        remainingTarget = Math.max(0, remainingTarget - 1);
        emitSlots(slots);
        emitStatus({ phase: 'running', remainingTarget, totalTarget: items.length, completedSlots });
        continue;
      }
      let cartBefore;
      try { cartBefore = await readCartFeedback(); }
      catch (error) { throw new Error(`讀取加購前頁面狀態失敗：${String(error?.message || error).slice(0, 260)}`); }
      const baselineCount = cartBefore.count ?? 0;
      lastShop429 = null;
      let addResult;
      try { addResult = await clickAddToCart(addQuantity); }
      catch (error) { throw new Error(`執行商品頁加購按鈕失敗：${String(error?.message || error).slice(0, 260)}`); }
      if (!addResult.ok) throw new Error(`${addResult.reason}${addResult.available ? `（可選：${addResult.available.join(', ')}）` : ''}`);
      emitLog(`已送出「${product.title}」${addQuantity} 件（${addResult.submitMode}），等待頁面確認，不開啟購物車。`, 'info');
      const response = await waitForCartResponse(product.title, baselineCount, 8000);
      if (response.pocketAdded) emitLog(`已收到商店「カートに追加しました」成功提示，確認「${product.title}」已加入。`, 'success');
      if (!response.confirmed && initialCart.mode === 'ajax') {
        response.confirmed = await confirmAddedQuantityFromCartApi(product, baselineQuantity, addQuantity, keyword);
        if (response.confirmed) emitLog(`商店頁沒有提示訊息；已由購物車資料確認「${product.title}」數量增加 ${addQuantity} 件。`, 'info');
      }
      await checkShopResponse();
      if (!response.confirmed) {
        throw new Error(`商店頁暫時沒有確認「${product.title}」已加入；已停止，不會自動重送。`);
      }

      slot.addedItems.push(product.title);
      expectedCartItems.push({ keyword, title: product.title, variantId: product.variantId || '', quantity: addQuantity, baselineQuantity });
      slot.status = '已加購';
      slot.latencyMs = Math.round(performance.now() - startedAt);
      completedSlots += 1;
      remainingTarget = Math.max(0, remainingTarget - 1);
      emitSlots(slots);
      emitStatus({ phase: 'running', remainingTarget, totalTarget: items.length, completedSlots });
      emitLog(`商店頁已確認「${product.title}」${addQuantity} 件送出；購物車視窗會在全部商品處理完後才開啟。`, 'success');
    }

    if (stopFlag) {
      slot.status = '手動停止';
      emitSlots(slots);
    }

    const plansToAdd = batchPlans.filter((plan) => Number(plan.baselineQuantity) <= 0);
    if (batchMode && !stopFlag && plansToAdd.length > 0) {
      slot.status = '批次加入購物車';
      emitSlots(slots);
      lastShop429 = null;
      let recoveredThroughPageForm = false;
      const batchResult = await addShopifyBatch(plansToAdd);
      const returnedItems = Array.isArray(batchResult?.items) ? batchResult.items : [];
      emitLog(`Shopify 加購 API 回應：HTTP ${batchResult?._httpStatus ?? '未知'}${batchResult?._endpoint ? ` ${batchResult._endpoint}` : ''}；${formatShopifyAddResponseItems(returnedItems)}。`, 'info');
      if (returnedItems.length && returnedItems.length < plansToAdd.length) {
        throw new Error(`Shopify 只回覆 ${returnedItems.length}/${plansToAdd.length} 個商品，程式停止並於購物車核對結果。`);
      }
      if (returnedItems.length === plansToAdd.length) {
        const responseIds = returnedItems.map((item) => normalizeVariantId(item.variant_id ?? item.id));
        const expectedIds = plansToAdd.map((plan) => normalizeVariantId(plan.variantId));
        if (responseIds.every(Boolean) && expectedIds.some((id) => !responseIds.includes(id))) {
          throw new Error(`Shopify 加購 API 回覆的款式 ID（${responseIds.join('、')}）與送出的目標（${expectedIds.join('、')}）不同；已停止，不會自動重送，請先檢查購物車。`);
        }
      }
      const plannedSummary = plansToAdd.map((plan) => `${plan.keyword || plan.title} ×${plan.quantity} [款式ID ${plan.variantId}]`).join('；');
      emitLog(`Shopify 已回覆批次請求；目標 ${plannedSummary}。正在讀取購物車確認實際寫入。`, 'info');
      const directButtonFallback = await shouldUseChiikawaMarketButtonFallback(origin);
      try {
        await verifyCartVariants(plansToAdd, directButtonFallback
          ? { timeoutMs: 900, maxAttempts: 2, logEachAttempt: false }
          : { timeoutMs: 1800, logEachAttempt: false });
      } catch (error) {
        if (error.code !== 'CART_VERIFY_MISMATCH' || stopFlag) throw error;
        if (directButtonFallback) {
          emitLog(`Chiikawa Market 尚未在購物車讀到目標；留在商品頁只補按一次加購按鈕，不先切換到 /cart。`, 'warn');
          await retryMissingShopifyItemsWithPageForm(plansToAdd, error.missing || plansToAdd, { directButton: true });
          recoveredThroughPageForm = true;
        } else {
        const cartUrl = await getShopCartUrl(origin);
        await navigateShop(cartUrl);
        const renderedCart = await readCartPageSnapshot(plansToAdd);
        const renderedMissing = plansToAdd.filter((expected) => cartQuantityForExpected(renderedCart.items, expected) <= 0);
        emitLog(`購物車頁面 DOM 交叉核對：${renderedCart.empty ? '明確顯示空購物車' : `讀到 ${renderedCart.itemCount} 件；${formatCartItemDiagnostics(renderedCart.items)}`}。`, renderedCart.empty ? 'warn' : 'info');
        if (renderedMissing.length && !renderedCart.empty && !renderedCart.items.length) {
          throw new Error('購物車 API 顯示空白，購物車頁也未顯示明確空車或可辨識品項；為避免重複加購，已停止並保留購物車頁供手動確認。');
        }
        if (!renderedMissing.length) {
          recoveredThroughPageForm = true;
          emitLog('購物車頁 DOM 已確認全部目標款式與數量；Ajax 資料可能延遲或不同步，將以購物車頁面完成最終核對。', 'success');
        } else {
          emitLog(`API 回覆成功但 Ajax 購物車未找到 ${renderedMissing.map((item) => item.keyword || item.title).join('、')}；購物車頁 DOM 也確認缺少，改用商品頁原生表單逐項補送，不會重送批次 API。`, 'warn');
          await retryMissingShopifyItemsWithPageForm(plansToAdd, renderedMissing);
          recoveredThroughPageForm = true;
        }
        if (!recoveredThroughPageForm) await verifyCartVariants(plansToAdd, { timeoutMs: 7000 });
        }
      }
      slot.addedItems.push(...plansToAdd.map((plan) => plan.title));
      completedSlots += plansToAdd.length;
      remainingTarget = Math.max(0, remainingTarget - plansToAdd.length);
      slot.status = '已批次加入';
      emitSlots(slots);
      emitStatus({ phase: 'running', remainingTarget, totalTarget: items.length, completedSlots });
      if (recoveredThroughPageForm) {
        emitLog('缺漏項目已由商品頁按鈕備援確認；接著只開一次購物車，核對後前往結帳。', 'info');
      } else {
        emitLog(`已核對 ${plansToAdd.length} 個本次加購目標；購物車既有目標款式已保留。`, 'success');
      }
    }

    if (!stopFlag && remainingTarget === 0) {
      const itemsToVerify = batchMode
        ? batchPlans.map((plan) => ({ keyword: plan.keyword || plan.title, title: plan.title, variantId: plan.variantId, quantity: plan.quantity, baselineQuantity: plan.baselineQuantity }))
        : expectedCartItems;
      const cartUrl = await getShopCartUrl(origin);
      await navigateShop(cartUrl);
      const cleanup = await removeExplicitlySoldOutCartLines();
      if (cleanup.removed.length) emitLog(`已清理 ${cleanup.removed.length} 個售完購物車品項後重新核對。`, 'info');
      if (cleanup.remaining.length) {
        slot.status = '購物車需手動處理';
        emitSlots(slots);
        emitLog(`購物車仍有無法安全移除的售完品項：${cleanup.remaining.join('、')}；已停在購物車，請手動處理後再結帳。`, 'warn');
      } else {
        const finalCart = await verifyCartItems(itemsToVerify);
        if (finalCart.itemCount === 0) {
          slot.status = '沒有可結帳商品';
          emitSlots(slots);
          emitLog('已開啟購物車；目前沒有可結帳品項（目標可能都已略過，且購物車原本為空）。', 'warn');
        } else {
        slot.status = '購物車已核對';
        emitSlots(slots);
        emitLog(itemsToVerify.length
          ? '購物車已確認本次目標款式均存在；原有非售完品項予以保留，正在前往結帳頁。'
          : '目標商品已處理完成；購物車內原有品項保留，正在前往結帳頁。', 'success');
        const checkoutAction = await advanceCartToCheckout();
        if (!checkoutAction.ok) {
          slot.status = '購物車待手動結帳';
          emitSlots(slots);
          emitLog(`商品已在購物車，但${checkoutAction.reason}；請在商店頁自行確認後前往結帳。`, 'warn');
        } else {
          if (checkoutAction.consentChecked) emitLog('已依你的設定勾選購物車中的使用條款同意框。', 'info');
          emitLog(`已按下「${checkoutAction.label}」，正在確認結帳頁是否開啟；不會確認訂單或付款。`, 'info');
          checkoutUrl = await waitForCheckoutPage();
          const checkoutReached = isCheckoutDestination(checkoutUrl);
          let loginRequired = false;
          try { loginRequired = /login|account/i.test(new URL(checkoutUrl).pathname) && !checkoutReached; } catch (_) {}
          if (loginRequired) {
            slot.status = '結帳需登入';
            emitSlots(slots);
            emitLog('商店要求先登入；結帳頁已導向登入畫面，請在商店視窗登入後自行繼續。程式不會送出訂單或付款。', 'warn');
          } else {
            slot.status = checkoutReached ? '已開啟結帳頁' : '結帳頁待確認';
            emitSlots(slots);
            emitLog(checkoutReached
              ? '已開啟商店結帳頁，請自行檢查收件資料、運送方式與金額；程式不會送出訂單或付款。'
              : '已按下結帳按鈕，但商店未在目前視窗顯示明確結帳網址；請確認商店頁或彈出視窗。程式未送出訂單或付款。', checkoutReached ? 'success' : 'warn');
          }
        }
      }
      }
    }
    if (!stopFlag && remainingTarget === 0 && slot.status === '沒有可結帳商品') {
      emitLog('所有目標均已處理；購物車沒有可結帳商品，程式已停在購物車且不會進入付款流程。', 'warn');
    }
  } catch (err) {
    const manuallyStopped = stopFlag || err.code === 'MANUAL_STOP';
    slot.status = manuallyStopped ? '手動停止' : err.code === 'LIMIT_REACHED' ? '已達商店上限' : err.status === 429 ? '限流停止' : err.code === 'SOLD_OUT' ? '商品不可購買' : '失敗';
    emitSlots(slots);
    if (manuallyStopped) {
      emitLog('已手動停止；尚未完成的目標不會繼續送出。', 'warn');
    } else if (err.code === 'LIMIT_REACHED') {
      emitLog(`「${err.productTitle || '目標商品'}」已達商店購買上限；請確認商店規則或購物車後再決定下一步。`, 'warn');
    } else if (err.status === 429) {
      emitLog('商店限流（HTTP 429），已停止加購；請稍後再手動重試。', 'warn');
    } else if (err.code === 'SOLD_OUT') {
      emitLog(`商品目前不能購買：${err.productTitle || '目標商品'}；商店標示售完，沒有送出加購請求。`, 'warn');
    } else {
      const maxReasonLength = err.code === 'CART_VERIFY_MISMATCH' ? 900 : 220;
      const originalReason = String(err.message || '未知錯誤').replace(/\s+/g, ' ');
      const reason = originalReason.slice(0, maxReasonLength);
      emitLog(`加購停止：${reason}${originalReason.length > maxReasonLength ? '…' : ''}。請依原因處理後再重試。`, 'error');
    }
  } finally {
    isRunning = false;
    emitStatus({
      phase: 'idle',
      remainingTarget,
      totalTarget: items.length,
      completedSlots
    });
  }
});
