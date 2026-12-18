const { app, BrowserWindow, WebContentsView, ipcMain, session, safeStorage, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { URL } = require('url');
const { classifyProductAvailability, isRetryableAvailabilityError, retryDelayMs, shouldReloadAfterRetry, verificationPollDelayMs, createStoreTraffic } = require('./retry-policy');
const { extractProductCardsFromDocument, selectMatchingProduct, productInspectionSkip, sameProductTitle } = require('./product-match');
const { createAiAssistant, createInteractionRecovery, publicProductPreview } = require('./ai-assistant');
const { createZoomPopover } = require('./zoom-popover');
const pocketCart = require('./pocket-cart');
const { pocketCheckout, currentCartReference, pocketStorageUnbound, readPocketEvidence, storefrontEndpoint } = require('./pocket-isolation');
const { checkoutCardRoute, nativeCheckoutIdentity, pciCardField, applyCheckoutCardField, checkoutCardVisibility, confirmedCheckoutCardFields, advanceCartToCheckout, cartTermsConfirmed, inspectStoreVerification, storefrontProductTitle, readConsentFields, confirmStoreConsents, waitForConsentedProduct, loadStoreDocument, terminalPage, prepareStoreButton, prepareRecoveredAddPoint, dispatchStoreClick, requiredCartQuantity, cartItemMatchesExpected, newCartSignal } = require('./store-interaction');
const { createDiscordErrorReporter } = require('./discord-error-reporter');
const { createRuntimeLog } = require('./runtime-log');
const { isNaganoMarketHost, isNaganoMarketCartPage } = require('./nagano-market');

const APP_DISPLAY_NAME = '駭客龍購物幫手';
const discordErrorReporter = createDiscordErrorReporter();
const storeTraffic = createStoreTraffic();
const runtimeLog = createRuntimeLog(path.join(process.env.HARRISON_TEST_USER_DATA || __dirname, 'logs'));
app.setName(APP_DISPLAY_NAME);
// Keep the existing data directory stable so saved bookmarks, zoom and the
// encrypted card are not lost when only the visible app name changes.
// The test override keeps fake-card data inside the disposable E2E profile.
app.setPath('userData', process.env.HARRISON_TEST_USER_DATA
  ? path.resolve(process.env.HARRISON_TEST_USER_DATA)
  : path.join(app.getPath('appData'), 'Harrison Shopping Assistant'));

const { manageSlots } = require('./slot-manager');
const { selectCartMerchant, refreshCartHold, supportedStore, loginPage, visibleLoginWall, cartEvidence, shareableUrl, merchantKey, recordDispatch, settleDispatch } = require('./slot-safety');
let browserBookmarks = [];
let savedCardData = null;
let cardRevision = 0;
const checkoutAttemptsBySlot = new Map();
let aiAssistant = null;
let storeZoomFactor = 1;
function appConfigPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

function normalizeZoomFactor(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return storeZoomFactor;
  return Math.min(2, Math.max(0.5, Math.round(number * 100) / 100));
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
    console.warn(`縮放設定無法保存：${error.message}`);
  }
}

function savedCardPath() {
  return path.join(app.getPath('userData'), 'payment-card.enc');
}

function getSavedCardSummary() {
  if (!savedCardData) return { saved: false, revision: cardRevision };
  return { saved: true, revision: cardRevision, lastFour: savedCardData.number.slice(-4), expiry: savedCardData.expiry, cardholder: savedCardData.cardholder };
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

function saveCardDetails(payload) {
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
}
function clearCardDetails() {
  fs.rmSync(savedCardPath(), { force: true });
  savedCardData = null;
}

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

function makeAiTestSample() {
  const channel = crypto.randomInt(3);
  const pixel = Buffer.from([0,0,0,255]); // Electron bitmap channels on Windows: BGRA.
  pixel[channel] = 255;
  const image = nativeImage.createFromBitmap(Buffer.alloc(64 * 64 * 4, pixel), {width:64,height:64});
  return {color:['blue','green','red'][channel], url:image.toDataURL()};
}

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

function createWindow() {
  const mainWindow = new BrowserWindow({
    title: APP_DISPLAY_NAME,
    width: 1560,
    height: 960,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#090d16',
    autoHideMenuBar: true,
    webPreferences: {
      additionalArguments: ['--helper-version=' + require('./package.json').version],
      backgroundThrottling: false,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  manageSlots(mainWindow, createSlotRuntime);
}

app.whenReady().then(() => {
  runtimeLog.write({ type:'startup', version:require('./package.json').version });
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
let drainingLog = false;
app.on('will-quit', event => {
  if (!runtimeLog.pending) return;
  event.preventDefault();
  if (drainingLog) return;
  drainingLog = true;
  runtimeLog.flush().then(() => { drainingLog = false; app.quit(); });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createSlotRuntime({ win: mainWindow, panel, state, guard, publish, isSelected, batchAllowed, scheduledTime, notifySettingsChanged }) {
  panel.ipc.handle('ai:summary', () => getAiAssistant().getSummary());
  function broadcastAi(summary) {
    notifySettingsChanged('ai:changed', summary, panel);
    return summary;
  }
  panel.ipc.handle('ai:toggle', (_event, enabled) => broadcastAi(getAiAssistant().setEnabled(enabled)));
  panel.ipc.handle('ai:clear', () => broadcastAi(getAiAssistant().clear()));
  let panelProbe;
  panel.ipc.on('ai:cancel-probe', (_event, id) => {
    if (panelProbe?.id === id) panelProbe.controller.abort();
  });
  for (const action of ['save','test']) panel.ipc.handle('ai:'+action, async (_event, payload, id) => {
    if (!isSelected()) throw new Error('請在目前槽位操作 AI 設定。');
    const controller = new AbortController();
    panelProbe = {id, controller};
    const log = message => runtimeLog.write({type:'ai-probe', slotId:state.id, message});
    const onProgress = message => {
      log(message);
      if (!panel.isDestroyed()) panel.send('ai:progress', id, message);
    };
    const disposed = () => controller.abort();
    panel.once('destroyed', disposed);
    try {
      const assistant = getAiAssistant();
      const options = {signal:controller.signal, onProgress};
      if (action === 'save') {
        const summary = await assistant.save(payload, makeAiTestSample(), options);
        log('AI 驗證通過，設定已保存。');
        return broadcastAi(summary);
      }
      const result = await assistant.testConnection(payload, makeAiTestSample(), options);
      log(result.reason);
      if (result.ok) broadcastAi(result.summary);
      return result;
    } catch (error) {
      // Probe failures carry only fixed diagnostics, never the provider body or the key.
      log(error.code === 'AI_PROBE_FAILED' ? error.message : 'AI 設定驗證未完成。');
      throw error;
    } finally {
      panel.removeListener('destroyed', disposed);
      if (panelProbe?.controller === controller) panelProbe = null;
    }
  });
  panel.ipc.handle('card:summary', getSavedCardSummary);
  for (const [channel, change] of [['card:save', saveCardDetails], ['card:clear', clearCardDetails]]) {
    panel.ipc.handle(channel, (_event, payload) => {
      change(payload);
      cardRevision++;
      const summary = getSavedCardSummary();
      notifySettingsChanged('card:changed', summary);
      return summary;
    });
  }
let shopWindow;
let shopView;
let zoomPopover;
let shopViewVisible = true;
let lastShopSize = null;
let shopSession;
let browserPaneVisible = true;
let helpDialogOpen = false;
let errorExportDialogOpen = false;
let orderDialogOpen = false;
let activeShopOrigin = '';
let lastShop429 = null;
const slotCooldown = new Map();
state.stopRevision = 0;
let isRunning = false;
let isOpeningShop = false;
let stopFlag = false;
let runTerminal = '';
let aiRescueUsedThisRun = false;
let cardFillTask;
// A checkout stays consumed for this slot until the app exits, even if the
// same checkout is reopened with a new run. Run revisions scope work in flight.
const checkoutAttempts = checkoutAttemptsBySlot.get(state.id) || new Map();
checkoutAttemptsBySlot.set(state.id, checkoutAttempts);
let shopDocumentRevision = 0;
let selectionRevision = 0;
let interactionRecovery;
let shopNavigationLoading = false;
let shopBoundsUpdateInProgress = false;
let shopBoundsUpdatePending = false;
let shopBoundsRevision = 0;

  let rootView;
  const children = new Map();
  let controller, lease, loginBaseline, loginOrigin;
  let disposed = false;
  let recoveryController;
  const isolationHolds = state.isolationHolds;
  let authRevision = 0;
  let currentRow, pocketEndpoint, pocketCheckoutCart;
  let pocketPreflight, pocketEmptyProof;

  async function readPocketBaseline(origin, generation) {
    const url = origin + '/cart/';
    await navigateShop(url, {start:true});
    const wc = shopContents();
    const snapshot = await require('./cart-clear').readPocketPage(wc, AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]));
    const page = await readCartPageSnapshot([], true);
    if (stopFlag || state.runId !== generation || wc !== shopContents() ||
        new URL(wc.getURL()).origin !== origin || terminalPage(wc.getURL()) !== 'cart' ||
        !snapshot || snapshot.evidence.count !== page.itemCount) {
      throw new Error('無法確認口袋商店原分頁的購物車，尚未送出加購。');
    }
    if (!snapshot.evidence.identity && page.itemCount === 0 &&
        await wc.mainFrame.executeJavaScript('(' + pocketStorageUnbound + ')()')) {
      pocketEmptyProof = {origin, generation, wc, evidence:{...snapshot.evidence,pocketUnbound:true}};
    }
    return page;
  }
  // Only the cart page verified by this exact run can supply a reference
  // after Pocket navigates away from its storefront localStorage origin.
  function checkoutRef() {
    const ref = pocketCheckoutCart;
    if (!ref || disposed || state.runId !== ref.run || shopContents() !== ref.contents ||
        !pocketCheckout(ref.contents.getURL()) || !state.atCheckout) return null;
    return ref.id;
  }
  const cartEndpoints = new Map();
  let authenticationCheck = Promise.resolve();

  function rememberLimit(origin, retryAfterMs = 0) {
    const key = merchantKey(origin);
    slotCooldown.set(key, Math.max(slotCooldown.get(key) || 0,
      Date.now() + storeTraffic.spread(Math.max(30000, retryAfterMs))));
  }

  const pendingProbes = new Map();
  function probe(origin) {
    // Coalesce simultaneous requests for the same read only. A document
    // transition, new run, or local write always starts a fresh observation.
    const key = JSON.stringify([origin,state.runId,shopDocumentRevision,state.clearing,
      state.writeRevisions.get(merchantKey(origin))]);
    if (!pendingProbes.has(key)) {
      pendingProbes.set(key, readEvidence(origin).finally(()=>pendingProbes.delete(key)));
    }
    return pendingProbes.get(key);
  }

  async function readEvidence(origin) {
    // Use this slot's session, including when its visible view is on an identity provider.
    if (disposed || !state.stores.has(origin)) return null;
    if ((slotCooldown.get(merchantKey(origin)) || 0) > Date.now())
      throw Object.assign(new Error('同站購物車回讀正在退讓，稍後再試。'), { status:429 });
    if (pocketCart.isPocketHost(new URL(origin).hostname)) {
      if (pocketPreflight) await pocketPreflight.promise;
      for (let attempt = 0; attempt < 5 && !disposed && state.stores.has(origin); attempt++) {
        if ((slotCooldown.get(merchantKey(origin)) || 0) > Date.now())
          throw Object.assign(new Error('口袋商店購物車回讀正在退讓。'), {status:429});
        const contents = shopContents();
        const url = contents?.getURL();
        const onCart = url && new URL(url).origin === origin && terminalPage(url) === 'cart';
        // Checkout stops shopping at navigation start, before the cart
        // document has been replaced. Never sample that outgoing document as
        // evidence for a sibling's write lease.
        if (!state.clearing && state.atCheckout &&
            (!pocketCheckout(url) || contents?.isLoadingMainFrame() || !checkoutRef())) {
          await sleep(350 + 120 * attempt);
          continue;
        }
        if (!state.clearing && !contents?.isLoadingMainFrame()) {
          // Prefer one representation across the cart-to-checkout handoff.
          // The parked DOM can still show its last count while checkout loads.
          const apiEvidence = await readPocketEvidence(contents, pocketEndpoint, checkoutRef).catch(() => null);
          if (apiEvidence?.identity) return apiEvidence;
          const proof = pocketEmptyProof;
          if (proof && proof.origin === origin && proof.generation === state.runId && proof.wc === contents &&
              !state.pending.length && url && new URL(url).origin === origin && !loginPage(url)) {
            const empty = await contents.mainFrame.executeJavaScript('(() => { const v = ' + verificationScript +
              '; return !v.isCaptcha && !v.loginWall && (' + pocketStorageUnbound + ')(); })()').catch(() => false);
            if (empty && !state.pending.length && contents === shopContents() && contents.getURL() === url) return proof.evidence;
          }
        }
        if (onCart) {
          const evidence = (await require('./cart-clear').readPocketPage(contents, AbortSignal.timeout(2400))
            .catch(() => null))?.evidence;
          if (evidence?.identity || state.clearing) return evidence;
        }
        if (state.clearing) break;
        await sleep(250 + 120 * attempt);
      }
      return null;
    }
    const endpoint = cartEndpoints.get(origin) || new URL('/cart.js', origin).href;
    const storeSession = session.fromPartition(state.partition);
    const response = await storeSession.fetch(endpoint,
      { credentials: 'include', cache: 'no-store', redirect: 'error', headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(3500) });
    if (response.status === 429) {
      const after = retryAfterFromHeaders({ 'retry-after': [response.headers.get('retry-after') || ''] });
      rememberLimit(origin, after);
      emitLog('商店限流（HTTP 429），本槽購物車回讀暫停。', 'warn');
      throw Object.assign(new Error('商店限流（HTTP 429），無法核對同店購物車，已暫停本次操作。'), { status:429 });
    }
    if (!response.ok) return null;
    const evidence = cartEvidence(await response.json());
    // Until Shopify sets a cart cookie, a fresh empty /cart.js can have a
    // different token on every GET. Keep the real identity for collision tests.
    if (evidence?.identity && evidence.count === 0 && supportedStore(origin) &&
        new URL(endpoint).origin === origin && /\/cart\.js$/.test(new URL(endpoint).pathname)) {
      const cookies = await storeSession.cookies.get({ url:endpoint, name:'cart' });
      evidence.provisionalEmpty = cookies.length === 0;
    }
    return evidence;
  }

  function pause(reason, origin) {
    if (disposed) return;
    const key = merchantKey(origin);
    const localOrigin = [...state.stores].find(site => merchantKey(site) === key);
    const hold = isolationHolds.get(key);
    if (!hold || hold.reason !== reason) isolationHolds.set(key, { origin: localOrigin || origin, reason });
    if (!state.cartMerchant) state.cartMerchant = key;
    refreshCartHold(state);
    if (key !== state.cartMerchant && !(state.pending.length && key === merchantKey(state.origin))) return;
    if (isRunning) { stopFlag = true; controller?.abort(); }
    if (!state.rechecking) emitLog(reason, 'warn');
    publish();
  }

  async function ensureLease() {
    const generation = state.runId;
    await authenticationCheck;
    if (stopFlag || state.blocked || disposed || state.runId !== generation) throw new Error(state.blocked || '已停止');
    if (!lease) {
      const pocket = pocketCart.isPocketHost(new URL(state.origin).hostname);
      lease = await guard.acquire(runtime, state.origin, controller.signal, pocket ? {
        waitForEvidenceMs: 22000,
        onWait: id => emitLog('槽位 ' + id + ' 正在切換頁面或回讀購物車，本槽會等候並自動重新核對。', 'info')
      } : undefined);
    }
    else await lease.check();
    if (stopFlag || state.blocked || disposed || state.runId !== generation) throw new Error(state.blocked || '已停止');
    if (new URL(shopContents().getURL()).origin !== state.origin) throw new Error('槽位已離開本單商店，取消購物車操作。');
  }

  function markDispatched(runId, plans) {
    if (stopFlag || disposed) throw new Error('已停止送出');
    recordDispatch(state, runId, plans);
    publish();
  }

  async function verified(cart) {
    const generation = state.runId;
    if (lease) await lease.check();
    settleDispatch(state, generation, cart, cartQuantityForExpected, requiredCartQuantity);
    publish();
  }

  async function recheck() {
    if (state.clearing || isRunning || isOpeningShop || recoveryController || disposed) return false;
    recoveryController = new AbortController();
    const { signal } = recoveryController;
    state.rechecking = true;
    emitStatus({ phase: 'rechecking' });
    try {
      if (loginBaseline || state.phase === 'login' || loginPage(shopContents()?.getURL())) {
        const wc = shopContents(), url = wc?.getURL();
        if (!wc || loginPage(url)) throw new Error('請先在本槽完成登入。');
        const form = await wc.mainFrame.executeJavaScript('(' + visibleLoginWall.toString() + ')()');
        if (form || wc.getURL() !== url) throw new Error('請先在本槽完成登入。');
        protectPage(url);
      }
      await authenticationCheck;
      signal.throwIfAborted();
      const origin = state.pending.length ? state.origin : activeShopOrigin || state.origin;
      const key = merchantKey(origin);
      const holds = new Map([...isolationHolds].filter(([merchant]) => merchant === key));
      if (!holds.size || state.pending.length) {
        if (!origin) throw new Error('請先在本槽開啟原商店購物車，再重新核對。');
        if (!holds.has(merchantKey(origin))) holds.set(merchantKey(origin), { origin });
      }
      for (const [key, hold] of holds) {
        const hasPending = state.pending.length > 0 && key === merchantKey(state.origin);
        if (supportedStore(hold.origin) && pocketCart.isPocketHost(new URL(hold.origin).hostname) &&
            terminalPage(shopContents()?.getURL()) !== 'cart') {
          const prepared = await require('./cart-clear').prepareCartPage(runtime, hold.origin, signal, {recovery:true});
          if (!prepared.context) throw new Error(prepared.reason);
        }
        const wc = shopContents(), url = wc?.getURL();
        if (hasPending && (!url || new URL(url).origin !== state.origin || state.atCheckout || loginPage(url)))
          throw new Error('前次送出仍待核對。請回到本槽原商店購物車，再按「唯讀重新核對」。');
        const readPending = async () => {
          if (!url || new URL(url).origin !== state.origin || state.atCheckout || loginPage(url))
            throw new Error('請在本槽開啟原商店購物車，再按「唯讀重新核對」。');
          return terminalPage(url) === 'cart' ? readCartPageSnapshot(state.pending) : readCartSnapshot(state.pending);
        };
        const result = await guard.reconcile(runtime, hold.origin, signal, hasPending ? readPending : undefined,
          isolationHolds.has(key) || !hasPending);
        signal.throwIfAborted();
        if (isolationHolds.has(key) && isolationHolds.get(key) !== hold)
          throw new Error('核對期間出現新的隔離提醒，請先查看最新車況。');
        if (hasPending) {
          if (wc !== shopContents() || url !== wc?.getURL()) throw new Error('購物車頁已變更，請重新核對。');
          settleDispatch(state, state.runId, result.cart, cartQuantityForExpected, requiredCartQuantity);
        }
        if (key === merchantKey(origin)) state.count = result.count;
        const reason = guard.pendingPeerReason(runtime, hold.origin);
        if (reason) { pause(reason, hold.origin); throw new Error(reason); }
        isolationHolds.delete(key);
        refreshCartHold(state);
      }
      if (state.blocked || state.pending.length) throw new Error(state.blocked || '仍有待核對的送出。');
      state.phase = state.atCheckout ? 'checkout' : loginPage(shopContents()?.getURL()) ? 'login' : 'idle';
      emitLog('唯讀核對完成，本槽購物車狀態已更新。', 'success');
      return true;
    } catch (error) {
      if (!signal.aborted) emitLog(error.message, 'warn');
      return false;
    } finally {
      recoveryController = undefined;
      state.rechecking = false;
      emitStatus({ phase: 'idle' });
    }
  }

  function protectPage(url, provisional = false, formLogin = false) {
    const shopPay = checkoutCardRoute(url) === 'shop-pay';
    const checkout = terminalPage(url) === 'checkout';
    const login = formLogin || loginPage(url);
    if (checkout || login) {
      if (recoveryController && (login || !state.atCheckout)) recoveryController.abort();
      if (checkout) state.atCheckout = true;
      if (login && !loginBaseline && activeShopOrigin) {
        loginOrigin = isRunning || state.pending.length ? state.origin : activeShopOrigin;
        loginBaseline = Promise.all([probe(loginOrigin).catch(() => null), guard.inspect(runtime, loginOrigin).catch(() => new Map())]);
      }
      state.phase = login ? 'login' : 'checkout';
      if (isRunning && !stopFlag) {
        stopFlag = true;
        controller?.abort();
        if (currentRow) {
          currentRow.status = login ? '需要手動登入' : shopPay ? '已進入 Shop Pay 結帳' : '已開啟結帳頁';
          emitSlots([currentRow]);
        }
        emitLog(login ? '需要手動登入，購物流程已停止。' : shopPay ? '已進入 Shop Pay 結帳，購物流程已停止。' : '已抵達結帳頁，購物流程已停止。', 'info');
      }
    }
    if (!provisional) {
      if (!checkout) state.atCheckout = false;
      if (!login && loginBaseline) {
        const baseline = loginBaseline, origin = loginOrigin, epoch = ++authRevision;
        loginBaseline = null;
        authenticationCheck = baseline.then(async ([, evidence]) => {
          if (disposed || epoch !== authRevision) return;
          const sample = await probe(origin).catch(() => null);
          if (disposed || epoch !== authRevision) return;
          state.count = sample?.count ?? null; publish();
          await guard.inspect(runtime, origin, evidence, { loginAudit: true });
          const key = merchantKey(origin);
          const hold = isolationHolds.get(key);
          if (!hold || state.pending.length || disposed || epoch !== authRevision) return;
          await guard.reconcile(runtime, origin, AbortSignal.timeout(10000));
          if (!disposed && epoch === authRevision && isolationHolds.get(key) === hold) {
            isolationHolds.delete(key);
            refreshCartHold(state);
            publish();
          }
        }).catch(() => {});
      }
      if (!checkout && !login && !isRunning && ['login','checkout'].includes(state.phase))
        state.phase = state.blocked ? 'blocked' : state.pending.length ? 'pending' : 'idle';
    }
    publish();
  }

  const runtime = { state, probe, pause, stop, recheck,
    warn(message) { emitLog(message, 'warn'); },
    deactivate() { ++selectionRevision; setShopViewVisibility(false); zoomPopover.hide(); },
    moveTo(host) {
      ++shopBoundsRevision;

      zoomPopover.setHost(host);
      for (const view of [rootView, ...children.keys()]) {
        if (!view || view.webContents.isDestroyed()) continue;
        mainWindow.contentView.removeChildView(view);
        host.contentView.addChildView(view);
      }
      mainWindow = host;
      updateShopViewBounds();
    },
    openCartView(origin) {
      if (disposed || isRunning || isOpeningShop || !supportedStore(origin)) return null;
      return ensureShopWindow(origin, {focus:false}).webContents;
    },
    cartContext(recovery = false) {
      const contents = shopContents();
      if (!contents || disposed || isRunning || isOpeningShop || (!recovery && recoveryController) || loginBaseline ||
          contents.isLoadingMainFrame() || !shopSession || contents.session !== shopSession) return null;
      const url = contents.getURL();
      const origin = supportedStore(url) ? new URL(url).origin : terminalPage(url) === 'checkout' ? activeShopOrigin : '';
      if (!supportedStore(origin) || !state.stores.has(origin) || loginPage(url)) return null;
      return { origin, session:shopSession, contents, endpoint:pocketEndpoint, revision:shopDocumentRevision };
    },
    cartResult(detail, count) {
      if (count !== undefined) state.count = count;
      emitLog('清空購物車：' + detail, count === 0 ? 'success' : 'warn');
      publish();
    },
    async confirmAction(message, detail, mode = 'copy') {
      orderDialogOpen = true; setShopViewVisibility(false);
      try {
        return await panel.executeJavaScript('window.orderPrompt.show(' + JSON.stringify(message) + ',' + JSON.stringify(detail) + ',' + JSON.stringify(mode) + ')');
      } finally { orderDialogOpen = false; updateShopViewBounds(); }
    },
    ready() { if (!shopView) ensureShopWindow(''); },
    activate() {
      ++selectionRevision;
      if (shopContents() && shopContents().getZoomFactor() !== storeZoomFactor) shopContents().setZoomFactor(storeZoomFactor);
      updateShopViewBounds(); emitBrowserToolbarState();
    },
    fillCard() { return requestCheckoutCardFill(true); },
    dispose() {
      if (state.busy || state.rechecking) runtimeLog.write({type:'slot-closed', slotId:state.id, runId:state.runId, phase:state.phase});
      disposed = true; stopFlag = true; recoveryController?.abort(); controller?.abort(); ++authRevision;
      shopSession?.webRequest.onBeforeRequest(null);
      shopSession?.webRequest.onHeadersReceived(null);
      zoomPopover.dispose();
      for (const view of [...children.keys(), rootView].filter(Boolean)) {
        if (!view.webContents.isDestroyed()) { mainWindow.contentView.removeChildView(view); view.webContents.close(); }
      }
    }
  };
  zoomPopover = createZoomPopover(mainWindow, registerShortcutKeys, action => {
    setStoreZoom(action === 'reset' ? 1 : storeZoomFactor + (action === 'in' ? 0.1 : -0.1));
  });
  registerShortcutKeys(panel);

function setStoreZoom(value) {
  storeZoomFactor = normalizeZoomFactor(value);
  for (const contents of [shopView?.webContents]) {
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
  if (isSelected() && !orderDialogOpen && browserPaneVisible && !helpDialogOpen && !errorExportDialogOpen) zoomPopover?.show(storeZoomFactor);
}

function handleZoomCommand(commandUrl) {
  const command = new URL(commandUrl);
  if (command.hostname === 'set') setStoreZoom(command.searchParams.get('value'));
  else if (command.hostname === 'step') setStoreZoom(storeZoomFactor + Number(command.searchParams.get('delta')));
  else if (command.hostname === 'reset') setStoreZoom(1);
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
    checkoutCardRoute: checkoutCardRoute(url),
    title: contents && !contents.isDestroyed() ? contents.getTitle() : '',
    canGoBack,
    canGoForward,
    loading: shopNavigationLoading,
    zoomFactor: storeZoomFactor,
    bookmarks: browserBookmarks.filter(item => shareableUrl(item.url)),
    currentBookmarked: browserBookmarks.some((item) => item.url === url)
  };
}

function emitBrowserToolbarState() {
  if (!mainWindow || mainWindow.isDestroyed() || panel.isDestroyed()) return;
  panel.send('sniper:browser-toolbar-state', getBrowserToolbarState());
}

function watchShopNavigation(contents) {
  if (!contents || contents.isDestroyed()) return;
  async function checkLoginForm() {
    if (disposed || contents !== shopContents() || state.atCheckout) return;
    const url = contents.getURL(), runId = state.runId;
    const found = await contents.mainFrame.executeJavaScript('(' + visibleLoginWall.toString() + ')()').catch(() => false);
    if (found && !disposed && runId === state.runId && contents === shopContents() && contents.getURL() === url)
      protectPage(url, false, true);
  }
  contents.on('dom-ready', checkLoginForm);
  contents.on('did-navigate-in-page', checkLoginForm);
  contents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (!isMainFrame || contents !== shopContents()) return;
    ++shopDocumentRevision;
    // Pocket can make a same-document /cart/ update before its /cart/c/ handoff.
    if (!pocketCheckout(_url) && !(isInPlace && terminalPage(_url) === 'cart')) pocketCheckoutCart = null;

    protectPage(_url, true);
    if (!isRunning && !terminalPage(_url)) runTerminal = '';
    if (isRunning) {
      const terminal = terminalPage(_url);
      if (!runTerminal || terminal === 'checkout') runTerminal = terminal;
    }
    shopNavigationLoading = true;
    emitBrowserToolbarState();
  });
  contents.on('did-redirect-navigation', (_event, url, _inPlace, main) => {
    if (main && contents === shopContents()) protectPage(url, true);
    if (isRunning && main && terminalPage(url) === 'checkout') runTerminal = 'checkout';
  });
  for (const eventName of ['did-navigate', 'did-navigate-in-page', 'did-stop-loading', 'page-title-updated']) {
    contents.on(eventName, () => {
      if (contents !== shopContents()) return;
      if (eventName === 'did-navigate' || eventName === 'did-navigate-in-page') {
        const url = contents.getURL();
        if (!isRunning && supportedStore(url) && !loginPage(url) && terminalPage(url) !== 'checkout') {
          const origin = new URL(url).origin;
          if (activeShopOrigin && merchantKey(activeShopOrigin) !== merchantKey(origin)) {
            ++authRevision;
            loginBaseline = null;
            authenticationCheck = Promise.resolve();
          }
          activeShopOrigin = origin;
          selectCartMerchant(state, origin);
        }
        protectPage(url);
      }
      if (eventName === 'did-stop-loading') shopNavigationLoading = false;
      if (eventName === 'did-navigate' || eventName === 'did-stop-loading' || eventName === 'did-navigate-in-page') {
        queueCheckoutAutofill();
      }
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
    if (!shareableUrl(pageUrl.href) || pageUrl.href !== current.href) return;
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

function emitLog(msg, level = 'info', diskMessage = msg) {
  const d = new Date();
  runtimeLog.write({type:'log', slotId:state.id, runId:state.runId, level, message:diskMessage}, d);
  if (disposed || panel.isDestroyed() || mainWindow.isDestroyed()) return;
  const ts = `${d.toTimeString().split(' ')[0]}.${String(d.getMilliseconds()).padStart(3, '0')}`;
  panel.send('sniper:log', { ts, msg, level, slotId: state.id, runId: state.runId });
}

function emitStatus(payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (panel.isDestroyed() || disposed) return;
  if (payload.phase === 'waiting-captcha' && state.phase === 'captcha') return;
  if (payload.phase === 'waiting-captcha') state.phase = 'captcha';
  else if (payload.phase === 'idle' && state.phase === 'captcha') {
    // Opening a shop outside a run also enters the manual verification wait.
    if (state.blocked) state.phase = 'blocked';
    else if (state.pending.length) state.phase = 'pending';
    else state.phase = stopFlag ? 'stopped' : 'idle';
  }
  else if (payload.phase === 'waiting-manual') state.phase = 'manual';
  else if (payload.phase !== 'idle' && payload.phase !== 'rechecking' && !state.atCheckout && !state.blocked && state.phase !== 'login') state.phase = 'running';
  runtimeLog.write({type:'status', slotId:state.id, runId:state.runId, phase:payload.phase,
    slotPhase:state.phase, remainingTarget:payload.remainingTarget, totalTarget:payload.totalTarget,
    completedSlots:payload.completedSlots});
  publish();
  panel.send('sniper:status', { ...payload, slotId: state.id, runId: state.runId });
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
      const bounds = await panel.executeJavaScript(`(() => {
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
      // Chromium suspends paint callbacks on a hidden native view. Park inactive
      // storefronts outside the client area so their DOM and zoom hit tests still paint.
      if (bounds.width > 0 && bounds.height > 0) lastShopSize = {width:bounds.width, height:bounds.height};
      const size = lastShopSize || {width:Math.max(1, Math.round(mainWindow.getContentSize()[0] / 2)), height:Math.max(1, mainWindow.getContentSize()[1])};
      const position = isSelected() && browserPaneVisible && bounds.width > 0 && bounds.height > 0 ? bounds : { ...size, x: -size.width - 32, y: 0 };
      const current = shopView.getBounds();
      if (Object.keys(position).some(key => current[key] !== position[key])) shopView.setBounds(position);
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
  const nextVisible = Boolean(visible && !orderDialogOpen && isSelected());
  shopViewVisible = nextVisible;
  if ((!isSelected() || !browserPaneVisible) && !disposed) {
    const bounds = shopView.getBounds();
    shopView.setBounds({ ...bounds, x: -bounds.width - 32, y: 0 });
    shopView.setVisible(true);
  } else shopView.setVisible(nextVisible);
}

function setBrowserPaneVisible(visible) {
  browserPaneVisible = Boolean(visible);
  if (!browserPaneVisible) zoomPopover?.hide();
  if (shopView && !shopView.webContents.isDestroyed()) {
    if (!browserPaneVisible) setShopViewVisibility(false);
    else updateShopViewBounds();
  }
  if (mainWindow && !mainWindow.isDestroyed()) panel.send('sniper:browser-state', browserPaneVisible);
}

function toggleBrowserPane() {
  setBrowserPaneVisible(!browserPaneVisible);
}

function registerShortcutKeys(contents) {
  contents.on('before-input-event', (event, input) => {
    if (!isSelected() || input.type !== 'keyDown') return;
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
    if (input.control || input.meta || input.alt || (input.shift && key === 'F10')) return;
    event.preventDefault();
    if (input.isAutoRepeat) return;
    if (key === 'F10') toggleBrowserPane();
    else if (mainWindow && !mainWindow.isDestroyed()) panel.send('sniper:shortcut', (input.shift ? 'Shift+' : '') + key);
  });
}

panel.ipc.on('sniper:browser-toggle', toggleBrowserPane);
panel.ipc.on('sniper:layout-changed', updateShopViewBounds);
panel.ipc.handle('sniper:help-dialog', async (_event, open) => {
  helpDialogOpen = Boolean(open);
  if (helpDialogOpen) setShopViewVisibility(false);
  else await updateShopViewBounds();
  return { open: helpDialogOpen, browserViewVisible: shopViewVisible };
});
panel.ipc.handle('sniper:error-export-dialog', async (_event, open) => {
  errorExportDialogOpen = Boolean(open);
  if (errorExportDialogOpen) setShopViewVisibility(false);
  else await updateShopViewBounds();
  return { open: errorExportDialogOpen, browserViewVisible: shopViewVisible };
});
panel.ipc.handle('sniper:browser-state', () => browserPaneVisible);
panel.ipc.handle('sniper:browser-info', () => ({
  visible: browserPaneVisible,
  viewVisible: shopViewVisible,
  url: shopWindow && !shopWindow.isDestroyed() ? shopWindow.webContents.getURL() : '',
  viewAlive: Boolean(shopView && !shopView.webContents.isDestroyed()),
  bounds: shopView && !shopView.webContents.isDestroyed() ? shopView.getBounds() : null,
  slotId: state.id, runId: state.runId, partitionPersistent: Boolean(shopWindow && !shopWindow.isDestroyed() && shopWindow.webContents.session.isPersistent()),
  zoomFactor: storeZoomFactor
}));
panel.ipc.handle('sniper:browser-toolbar-state', () => getBrowserToolbarState());
panel.ipc.handle('sniper:browser-go', async (_event, rawUrl) => {
  const url = validateSiteUrl(rawUrl);
  const win = ensureShopWindow(terminalPage(url.href) === 'checkout' || loginPage(url.href) ? '' : url.origin);
  await win.loadURL(url.href);
  return { url: url.href };
});
panel.ipc.handle('sniper:browser-back', () => {
  const contents = shopContents();
  if (contents?.navigationHistory?.canGoBack()) contents.navigationHistory.goBack();
  return getBrowserToolbarState();
});
panel.ipc.handle('sniper:browser-forward', () => {
  const contents = shopContents();
  if (contents?.navigationHistory?.canGoForward()) contents.navigationHistory.goForward();
  return getBrowserToolbarState();
});
panel.ipc.handle('sniper:browser-reload', () => {
  shopContents()?.reload();
  return true;
});
panel.ipc.handle('sniper:browser-zoom', (_event, value) => setStoreZoom(value));
panel.ipc.on('sniper:show-zoom', event => {
  if (event.sender === panel) showZoomPopover();
});
panel.ipc.on('sniper:hide-zoom', event => {
  if (event.sender === panel) zoomPopover?.hide();
});
panel.ipc.handle('sniper:browser-bookmark-toggle', () => {
  const contents = shopContents();
  const url = contents?.getURL() || '';
  if (!shareableUrl(url)) return getBrowserToolbarState();
  const existing = browserBookmarks.find((item) => item.url === url);
  if (existing) browserBookmarks = browserBookmarks.filter((item) => item.id !== existing.id);
  else browserBookmarks.unshift({ id: crypto.randomUUID(), title: contents.getTitle() || new URL(url).hostname, url });
  persistBrowserBookmarks();
  pushBookmarkUpdate();
  return getBrowserToolbarState();
});
panel.ipc.handle('sniper:browser-bookmark-remove', (_event, id) => {
  browserBookmarks = browserBookmarks.filter((item) => item.id !== String(id));
  persistBrowserBookmarks();
  pushBookmarkUpdate();
  return getBrowserToolbarState();
});
panel.ipc.handle('sniper:zoom-state', () => storeZoomFactor);
panel.ipc.on('sniper:zoom-set', (_event, value) => setStoreZoom(value));

async function captureDiagnosticScreenshot() {
  if (!mainWindow || mainWindow.isDestroyed()) throw new Error('主視窗已關閉，無法截圖。');

  // Read geometry only. Redactions are painted onto the export bitmap; the live
  // storefront, including embedded frames, is never restyled or hidden for capture.
  function measure(selector) {
    const rect = el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return { x, y, width, height };
    };
    return {
      width: innerWidth, height: innerHeight, documentTime: performance.timeOrigin,
      fields: Array.from(document.querySelectorAll(selector), rect).filter(r => r.width > 0 && r.height > 0)
    };
  }
  const readLayout = (wc, selector) => wc.executeJavaScript('(' + measure.toString() + ')(' + JSON.stringify(selector) + ')');
  const panelFields = 'input,textarea,#logs,#slotsGrid,#cardBadge,#cardSavedStatus,#urlBookmarksMenu,#shopToolPanel';
  const panelLayout = await readLayout(panel, panelFields);
  const viewport = await readLayout(panel, '#shopViewport');
  const uiImage = await panel.capturePage();
  if (uiImage.isEmpty()) throw new Error('無法截取控制台畫面。');
  const view = shopView;
  const wc = view?.webContents;
  const url = wc && !wc.isDestroyed() ? wc.getURL() : '';
  const canIncludeShop = () => shopViewVisible && isSelected() && view === shopView && url && !wc.isDestroyed() &&
    !wc.isLoadingMainFrame() && wc.getURL() === url && !state.atCheckout && state.phase !== 'login' &&
    !loginPage(url) && terminalPage(url) !== 'checkout';
  const storeBounds = viewport.fields[0];
  let store = null;
  if (storeBounds && canIncludeShop()) {
    const fields = 'input,textarea,select,[contenteditable],iframe,frame';
    try {
      const before = await readLayout(wc, fields);
      const image = await wc.capturePage();
      const after = await readLayout(wc, fields);
      if (canIncludeShop() && !image.isEmpty() && JSON.stringify(before) === JSON.stringify(after)) {
        store = { png: image.toPNG().toString('base64'), layout: after };
      }
    } catch { /* Navigation can discard the captured document. Omit it from the export. */ }
  }
  if (!isSelected() || JSON.stringify(panelLayout) !== JSON.stringify(await readLayout(panel, panelFields)) ||
      JSON.stringify(viewport) !== JSON.stringify(await readLayout(panel, '#shopViewport'))) {
    throw new Error('截圖期間介面已變更，請重新確認匯出。');
  }
  async function compose(panelPng, layout, bounds, shop) {
    const load = async png => {
      const img = new Image();
      img.src = 'data:image/png;base64,' + png;
      await img.decode();
      return img;
    };
    const base = await load(panelPng);
    const canvas = document.createElement('canvas');
    canvas.width = base.naturalWidth;
    canvas.height = base.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.scale(canvas.width / layout.width, canvas.height / layout.height);
    ctx.drawImage(base, 0, 0, layout.width, layout.height);
    ctx.fillStyle = '#111827';
    const redact = r => ctx.fillRect(Math.floor(r.x) - 1, Math.floor(r.y) - 1, Math.ceil(r.width) + 3, Math.ceil(r.height) + 3);
    layout.fields.forEach(redact);
    if (bounds) redact(bounds);
    if (shop && bounds) {
      ctx.beginPath();
      ctx.rect(bounds.x, bounds.y, bounds.width, bounds.height);
      ctx.clip();
      ctx.translate(bounds.x, bounds.y);
      ctx.scale(bounds.width / shop.layout.width, bounds.height / shop.layout.height);
      ctx.drawImage(await load(shop.png), 0, 0, shop.layout.width, shop.layout.height);
      shop.layout.fields.forEach(redact);
    }
    return canvas.toDataURL('image/png').split(',')[1];
  }
  const args = [uiImage.toPNG().toString('base64'), panelLayout, storeBounds, canIncludeShop() ? store : null];
  const encoded = await panel.executeJavaScript('(' + compose.toString() + ')(...' + JSON.stringify(args) + ')');
  if (!encoded) throw new Error('無法合併控制台與商店畫面。');
  return Buffer.from(encoded, 'base64');
}

panel.ipc.handle('diagnostics:export-error', async (event, report) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== panel) throw new Error('診斷匯出來源無效。');
  if (!isSelected()) throw new Error('請切回此槽後匯出');
  const [png, journal] = await Promise.all([captureDiagnosticScreenshot(), runtimeLog.recentSlotLog(state.id)]);
  if (!isSelected()) throw new Error('切槽期間已取消匯出');
  if (process.env.HARRISON_TEST_USER_DATA) return { ok: false, testMode: true, screenshotBytes: png.length, logCount: journal.count, flowType: report?.flowType || 'normal' };
  return discordErrorReporter.send({ report: { ...report, slotId:state.id }, png, journal });
});

function emitSlots(slots) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (panel.isDestroyed() || disposed) return;
  const label = slots[0]?.status;
  if (label === '需要手動登入') state.phase = 'login';
  else if (label === '購物車已核對') state.phase = 'cart';
  else if (label === '已開啟結帳頁') state.phase = 'checkout';
  publish();
  panel.send('sniper:slots', slots.map(row => ({ ...row, slotId: state.id, runId: state.runId })));
}

function productSearchDiagnostics(keyword, cards, catalogCache) {
  const candidates = [...(Array.isArray(cards) ? cards : []), ...(Array.isArray(catalogCache?.cards) ? catalogCache.cards : [])];
  const names = [...new Set(candidates.map((card) => String(card.title || card.searchText || '').trim()).filter(Boolean))].slice(0, 5);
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

function cartQuantityForExpected(items, expected) {
  if (!Array.isArray(items)) return 0;
  return items.reduce((sum, item) => cartItemMatchesExpected(item, expected) ? sum + (Number(item.quantity) || 0) : sum, 0);
}

function formatCartItemDiagnostics(items, limit = 8) {
  if (!Array.isArray(items) || !items.length) return '購物車未讀到品項';
  return items.slice(0, limit).map((item) => {
    const title = String(item.productTitle || item.title || '未命名商品').trim();
    const variant = String(item.variantTitle || (item.options || []).filter(Boolean).join('/') || '').trim();
    const detail = variant && variant !== title ? `／${variant}` : '';
    const id = item.variantId ? ` [款式ID ${String(item.variantId)}]` : '';
    return `${title}${detail} ×${Number(item.quantity) || 0}${id}`;
  }).join('；') + (items.length > limit ? `；另有 ${items.length - limit} 項` : '');
}

function formatShopifyAddResponseItems(items) {
  if (!Array.isArray(items) || !items.length) return '回應未提供品項明細';
  return items.slice(0, 8).map((item) => {
    const title = String(item.product_title || item.title || '未命名商品').trim();
    const variant = String(item.variant_title || item.options_with_values?.map?.((option) => option.value || option.name).filter(Boolean).join('/') || '').trim();
    const detail = variant && variant !== title ? `／${variant}` : '';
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

function buttonPreparation() {
  const source = prepareStoreButton.toString();
  return isSelected() && browserPaneVisible ? source : '((button, zoom, auxiliary) => (' + source + ')(button, zoom, auxiliary, true))';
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
  return { action: 'allow', overrideBrowserWindowOptions: { webPreferences: {
    session: session.fromPartition(state.partition), contextIsolation: true, nodeIntegration: false, sandbox: true
  } }, createWindow(options) {
    const parent = shopView;
    const child = new WebContentsView({ webContents: options.webContents, webPreferences: {
      ...options.webPreferences, partition: state.partition, session: parent.webContents.session,
      sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false
    } });
    children.set(child, parent);
    parent.setVisible(false);
    shopView = child;
    shopViewVisible = false;
    child.setVisible(false);
    mainWindow.contentView.addChildView(child);
    const wc = child.webContents;
    wc.setZoomFactor(storeZoomFactor);
    wc.setWindowOpenHandler(handleShopWindowOpen);
    registerShortcutKeys(wc);
    watchShopNavigation(wc);
    wc.on('dom-ready', () => installNavigationLayerFix(wc));
    wc.once('destroyed', () => {
      children.delete(child);
      if (shopView !== child || disposed || parent.webContents.isDestroyed()) return;
      shopView = parent; shopViewVisible = false;
      protectPage(parent.webContents.getURL());
      updateShopViewBounds();
    });
    protectPage(url, true);
    updateShopViewBounds();
    return wc;
  } };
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

function ensureShopWindow(origin, {focus = true} = {}) {
  if (disposed) throw new Error('槽位已關閉');
  if (origin) {
    if (activeShopOrigin && merchantKey(activeShopOrigin) !== merchantKey(origin)) {
      ++authRevision;
      loginBaseline = null;
      authenticationCheck = Promise.resolve();
      lastShop429 = null;
    }
    selectCartMerchant(state, origin);
    activeShopOrigin = origin;
  }

  if (!shopWindow || shopWindow.isDestroyed()) {
    shopView = new WebContentsView({
      webPreferences: {
        partition: state.partition, backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
    shopViewVisible = isSelected() && browserPaneVisible && !helpDialogOpen && !errorExportDialogOpen && !orderDialogOpen;
    shopView.webContents.setZoomFactor(storeZoomFactor);
    shopView.setVisible(shopViewVisible);
    mainWindow.contentView.addChildView(shopView);
    shopView.webContents.on('focus', () => {
      if (mainWindow && !mainWindow.isDestroyed()) panel.send('sniper:dismiss-settings');
    });
    shopView.webContents.on('input-event', (_event, input) => {
      if (input.type === 'mouseDown' || input.type === 'touchStart') zoomPopover?.hide();
    });
    shopView.webContents.on('did-start-navigation', event => {
      if (event.isMainFrame) zoomPopover?.hide();
    });
    shopWindow = {
      get webContents() {
        return shopView?.webContents;
      },
      isDestroyed() { return !this.webContents || this.webContents.isDestroyed(); },
      loadURL(url) { return this.webContents.loadURL(url); },
      show() { if (isSelected()) mainWindow?.show(); },
      focus() { if (isSelected() && shopViewVisible) this.webContents?.focus(); }
    };
    updateShopViewBounds();
    shopWindow.webContents.setWindowOpenHandler(handleShopWindowOpen);
    watchShopNavigation(shopView.webContents);
    shopView.webContents.on('dom-ready', () => installNavigationLayerFix(shopView?.webContents));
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
    rootView = shopView;
    shopWindow.webContents.on('destroyed', () => {
      shopView = null;
      shopWindow = null;
    });
  } else {
    if (focus && !isRunning) { shopWindow.show(); shopWindow.focus(); }
  }

  const storeSession = shopWindow.webContents.session;
  if (shopSession !== storeSession) {
    shopSession = storeSession;
    shopSession.webRequest.onBeforeRequest({ urls: ['https://chiikawa-pocket-goods-store.myshopify.com/api/*/graphql.json'] }, (details, callback) => {
      pocketEndpoint = storefrontEndpoint(details.url) || pocketEndpoint;
      callback({});
    });
    shopSession.webRequest.onHeadersReceived({ urls: ['*://*/*'] }, (details, callback) => {
      if (details.statusCode === 429) {
        try {
          if (new URL(details.url).origin === activeShopOrigin) {
            lastShop429 = { url: details.url, retryAfterMs: retryAfterFromHeaders(details.responseHeaders) };
            rememberLimit(activeShopOrigin, lastShop429.retryAfterMs);
          }
        } catch (_) {}
      }
      callback({ responseHeaders: details.responseHeaders });
    });
  }

  return shopWindow;
}

async function checkShopResponse(read) {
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
  const pageText = await (read || (script => shopWindow.webContents.executeJavaScript(script)))(
    '(document.body ? document.body.innerText : "").slice(0, 2000)'
  );
  if (/too many requests|http\s*429|請求過多/i.test(pageText)) {
    const err = new Error('商店頁面回報 HTTP 429');
    err.status = 429;
    throw err;
  }
}

const verificationScript = '(' + inspectStoreVerification.toString() + ')(' + visibleLoginWall.toString() + ')';

async function inspectCaptchaPage(read) {
  const contents = shopContents();
  if (!contents) return { unreadable: true };
  try {
    return await (read || (script => contents.executeJavaScript(script)))(verificationScript);
  } catch (error) {
    if (read) throw error;
    return { unreadable: true };
  }
}

async function waitForCaptchaToClear(read, onPause) {
  let announced = false;
  let failedReads = 0;
  while (!stopFlag) {
    let captcha;
    try { captcha = await inspectCaptchaPage(read); }
    catch (error) { if (!announced) throw error; captcha = {unreadable:true}; }
    if (captcha.unreadable) {
      if (++failedReads >= 4) throw new Error('頁面暫時無法讀取，無法確認驗證狀態，請手動檢查。');
      if (!await waitWithStop(750)) break;
      continue;
    }
    failedReads = 0;
    if (captcha.loginWall) {
      protectPage(shopContents().getURL(), false, true);
      throw new Error('商店要求手動登入。');
    }
    if (!captcha.isCaptcha) {
      if (announced) {
        emitLog('驗證頁已解除，接續原購物流程。', 'success');
        state.phase = state.blocked ? 'blocked' :
          isRunning && !stopFlag ? 'running' : state.pending.length ? 'pending' : 'idle';
        // An open-shop command still completes its navigation and queue checks
        // before advertising that the UI is available again.
        if (!isOpeningShop) emitStatus({ phase: isRunning && !stopFlag ? 'running' : 'idle' });
      }
      return true;
    }
    if (!announced) {
      announced = true;
      onPause?.();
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

async function inspectQueuePage(read) {
  if (!shopWindow || shopWindow.isDestroyed()) return { isQueue: false };
  try {
    return await (read || (script => shopWindow.webContents.executeJavaScript(script)))(`(() => {
      const text = (document.body?.innerText || '').slice(0, 12000);
      const title = document.title || '';
      const haystack = (title + '\\n' + text).normalize('NFKC').toLocaleLowerCase();
      const signals = ['you are in the queue', 'you are now in the queue', 'waiting room', 'virtual waiting room', 'queue status', 'your estimated wait', 'line position', 'アクセスが集中', '順番待ち', '順番にご案内', '順番が来るまで', 'ただいま混雑', 'ただいまアクセスが集中', '混雑緩和のため', '待合室'];
      const routeHint = location.pathname.toLocaleLowerCase().split('/').some((part) => ['queue', 'waiting-room', 'waiting_room', 'line'].includes(part));
      const isQueue = signals.some((signal) => haystack.includes(signal)) || (routeHint && ['please wait', 'お待ち', '順番', 'queue', 'waiting'].some((signal) => haystack.includes(signal)));
      return { isQueue, title, url: location.href, excerpt: isQueue ? text.slice(0, 180) : '' };
    })()`);
  } catch (error) {
    if (read) throw error;
    return { isQueue: false };
  }
}

async function waitForQueueToClear(read, onPause) {
  let announced = false;
  while (!stopFlag) {
    await waitForCaptchaToClear(read, onPause);
    const queue = await inspectQueuePage(read);
    if (!queue.isQueue) {
      if (announced) {
        emitLog('商店排隊已結束，接續核對商品。', 'success');
        if (isRunning) emitStatus({ phase: 'running' });
      }
      return true;
    }
    if (!announced) {
      announced = true;
      onPause?.();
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

function requireShoppingPage() {
  const displayed = terminalPage(shopContents()?.getURL());
  const terminal = displayed === 'checkout' ? displayed : runTerminal || displayed;
  if (terminal) throw Object.assign(new Error('已抵達' + (terminal === 'cart' ? '購物車' : '結帳頁') + '，購物操作已停止。'), { code: 'TERMINAL_PAGE', terminal });
}

// Read the committed main frame directly. webContents.executeJavaScript may wait
// for the load event, including unrelated scripts and images.
async function readProductFrame(contents, script, timeoutMs = 4000) {
  requireShoppingPage();
  if (stopFlag) throw new Error('商品頁核對已手動停止。');
  let timer;
  try {
    const deadline = Date.now() + timeoutMs;
    return await Promise.race([
      contents.mainFrame.executeJavaScript(script),
      new Promise((_, reject) => {
        timer = setInterval(() => {
          if (stopFlag || contents.isDestroyed() || Date.now() >= deadline) {
            const error = new Error(stopFlag ? '商品頁核對已手動停止。' : '商品頁 DOM 讀取逾時或視窗已關閉。');
            if (!stopFlag && !contents.isDestroyed()) error.code = 'PAGE_NOT_READY';
            reject(error);
          }
        }, 150);
      })
    ]);
  } finally { clearInterval(timer); }
}

async function openMatchedProduct(url, forceReload = false) {
  const target = new URL(url);
  const contents = shopContents();
  const read = script => readProductFrame(contents, script);
  const reuse = !forceReload && contents.getURL() === target.href;
  emitLog('商品頁導航：' + (reuse ? '沿用相同網址' : '開啟目標網址') + '，等待商品標題或表單。', 'info');
  await waitForQueueToClear(read); // Includes the CAPTCHA guard before leaving the current page.
  requireShoppingPage();
  if (stopFlag) throw new Error('商品頁核對已手動停止。');
  const previousTimeOrigin = forceReload && contents.getURL() === target.href ? await read('performance.timeOrigin') : null;
  let failure;
  if (!reuse) {
    lastShop429 = null;
    contents.loadURL(target.href).catch(error => { failure = error; });
  }
  const started = Date.now();
  let deadline = started + 20000;
  let nextLog = started + 3000;
  let stage = '等待目標頁提交';
  const productPath = pathname => pathname.replace(/^\/(?:[a-z]{2}(?:-[a-z]{2,4})?)\/(?=products?\/)/i, '/').replace(/\/$/, '');
  while (Date.now() < deadline && !stopFlag) {
    requireShoppingPage();
    if (lastShop429) await checkShopResponse(read);
    if (failure && failure.code !== 'ERR_ABORTED' && failure.errno !== -3) throw failure;
    try {
      const state = await read(`(() => ({
        href: location.href,
        timeOrigin: performance.timeOrigin,
        ready: Boolean(document.querySelector('h1,[itemprop="name"]')?.textContent.trim() ||
          document.querySelector('form[action*="/cart/add"] [name="id"]'))
      }))()`);
      const current = new URL(state.href);
      const hit = current.origin === target.origin && productPath(current.pathname) === productPath(target.pathname) &&
        (!target.searchParams.has('variant') || current.searchParams.get('variant') === target.searchParams.get('variant'));
      stage = hit ? '已抵達目標網址，等待商品 DOM' : '等待目標網址或商店重新導向';
      // Queue and CAPTCHA waits may be intentionally long. Charge only normal
      // navigation time to the deadline while those guards wait for a person.
      const beforeGuard = Date.now();
      let paused = false;
      await waitForQueueToClear(read, () => { paused = true; });
      if (paused) deadline += Date.now() - beforeGuard;
      if (hit && state.ready && previousTimeOrigin !== state.timeOrigin && contents.getURL() === state.href && !paused) {
        await checkShopResponse(read);
        requireShoppingPage();
        emitLog('商品頁 DOM 已就緒（' + (Date.now() - started) + ' ms），開始核對。', 'success');
        return;
      }
    } catch (error) {
      // A redirect may dispose the old frame between the URL check and the read.
      if (!/disposed|destroyed|detached|context.*gone|navigation/i.test(error.message) || contents.isDestroyed()) throw error;
    }
    if (Date.now() >= nextLog) {
      emitLog('商品頁導航：' + stage + '（' + Math.round((Date.now() - started) / 1000) + ' 秒）。', 'info');
      nextLog = Date.now() + 3000;
    }
    await waitWithStop(200);
  }
  throw new Error(stopFlag ? '商品頁核對已手動停止。' : '商品頁導航逾時：' + stage + '。');
}

async function navigateShop(url, { forceReload = false, start = false } = {}) {
  const win = ensureShopWindow(new URL(url).origin);
  const collection = isRunning && new URL(url).pathname.includes('/collections/');
  const useDomReady = isOpeningShop || collection || (isRunning && terminalPage(url) === 'cart');
  const contents = win.webContents;
  const read = useDomReady ? script => contents.mainFrame.executeJavaScript(script) : undefined;
  // Do not replace a queue page that is already holding this storefront's
  // session token. Wait for the merchant queue to release it first.
  if (win.webContents.getURL() && !win.webContents.getURL().startsWith('about:')) {
    await waitForQueueToClear(read);
  }
  let currentUrl = '';
  try { currentUrl = new URL(win.webContents.getURL()).toString(); } catch (_) {}
  const targetUrl = new URL(url).toString();
  if (isRunning && !start && (runTerminal || terminalPage(currentUrl))) {
    if (terminalPage(currentUrl) === 'cart' && terminalPage(targetUrl) === 'cart') return win;
    requireShoppingPage();
  }
  if (forceReload || currentUrl !== targetUrl) {
    lastShop429 = null;
    try {
      if (useDomReady) await loadStoreDocument(contents, targetUrl, () => stopFlag);
      else await win.loadURL(targetUrl);
    } catch (error) {
      if (lastShop429) await checkShopResponse();
      throw error;
    }
  }
  await checkShopResponse(read);
  await waitForQueueToClear(read);
  if (collection && new URL(contents.getURL()).origin !== new URL(targetUrl).origin) throw new Error('系列頁導向其他網站，已停止核對。');
  if (isRunning && terminalPage(targetUrl) !== 'cart') requireShoppingPage();
  return win;
}

async function extractProductCards() {
  if (!shopWindow || shopWindow.isDestroyed()) throw new Error('商店視窗已關閉');
  return readProductFrame(shopWindow.webContents, `(${extractProductCardsFromDocument.toString()})()`);
}

async function inspectProductPage(keyword, retryCount = 0, bounded = false, finalRead = false) {
  const read = script => bounded ? readProductFrame(shopContents(), script) : shopContents().executeJavaScript(script);
  requireShoppingPage();
  if (!shopWindow || shopWindow.isDestroyed()) throw new Error('商店視窗已關閉');
  const pageHost = new URL(shopWindow.webContents.getURL()).hostname.toLowerCase();
  const isPocketStore = pageHost === 'chiikawa-pocket-goods-store.com' || pageHost.endsWith('.chiikawa-pocket-goods-store.com');
  let product;
  try {
    if (isPocketStore) {
      // This store is a Next.js storefront, not a Shopify theme. Keep its
      // inspection scoped to the actual product page; walking every node,
      // iframe and shadow root can fail on its client-rendered component tree.
      product = await read(`(() => {
        try {
        const clean = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
        const visible = (el) => {
          try { const r = el.getBoundingClientRect(); const s = el.ownerDocument.defaultView.getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0; }
          catch (_) { return false; }
        };
        const titleHeading = document.querySelector('main h1') || document.querySelector('h1') || document.querySelector('[itemprop="name"]');
        const title = (${storefrontProductTitle.toString()})();
        const notices = (${readConsentFields.toString()})('product');
        const buttons = Array.from(document.querySelectorAll('button,[role="button"],input[type="submit"]')).filter(visible);
        const label = (el) => clean(el?.innerText || el?.value || el?.getAttribute?.('aria-label') || el?.getAttribute?.('title') || el?.textContent);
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
          notices: notices.map(({key,checked}) => ({key,checked})),
          requiredChecks: notices.filter(field => !field.checked).length,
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
      product = await read(`(() => {
    try {
    const title = (${storefrontProductTitle.toString()})();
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
    const notices = (${readConsentFields.toString()})('product').map(({key,checked}) => ({key,checked}));
    const requiredChecks = notices.filter(field => !field.checked).length;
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
      releaseNotice: location.hostname === 'chiikawamogumogu.shop' ?
        heading?.closest('product-info')?.querySelector('.product__note')?.innerText || '' : '',
      limitReached,
      requiredChecks, notices,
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
    if (isPocketStore && !finalRead && retryCount < 5 && shopWindow && !shopWindow.isDestroyed()) {
      await sleep(200 * (retryCount + 1));
      return inspectProductPage(keyword, retryCount + 1, bounded);
    }
    const detail = String(error?.message || error || '').split('\\n')[0].slice(0, 240);
    const wrapped = new Error(`商品頁檢查腳本執行失敗：${detail || '商店頁暫時無法回應'}。請重新整理商品頁後再試。`);
    wrapped.code = error.code === 'PAGE_NOT_READY' ? error.code : 'PAGE_SCRIPT_ERROR';
    throw wrapped;
  }

  if (product?.scriptError) {
    if (isPocketStore && !finalRead && retryCount < 5 && shopWindow && !shopWindow.isDestroyed()) {
      await sleep(200 * (retryCount + 1));
      return inspectProductPage(keyword, retryCount + 1, bounded);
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
    pageText: product.availabilityText || product.localStockText,
    releaseNotice: product.buttonDisabled ? product.releaseNotice : ''
  });
  product.isSoldOut = availability === 'sold-out';
  product.notYetReleased = availability === 'not-yet-released';

  const requestedId = new URL(product.url).searchParams.get('variant');
  if ((requestedId && String(product.variantId) !== requestedId) || !sameProductTitle(product.title, keyword)) {
    if (isPocketStore && !finalRead && retryCount < 5 && shopWindow && !shopWindow.isDestroyed()) {
      await sleep(200 * (retryCount + 1));
      return inspectProductPage(keyword, retryCount + 1, bounded);
    }
    const error = new Error(`商品頁標題「${product.title || '讀取不到'}」與關鍵字「${keyword}」或選定款式未能完全吻合。`);
    error.code = product.title ? 'TITLE_MISMATCH' : 'PAGE_NOT_READY';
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
  if (isPocketStore && (product.buttonDisabled || !product.buttonText) && !product.requiredChecks && !finalRead && retryCount < 5) {
    // The Pocket product page can expose its title before the purchase controls
    // hydrate. Re-read the same document briefly instead of treating that race
    // as a permanent error or reloading the page immediately.
    await sleep(250 * (retryCount + 1));
    return inspectProductPage(keyword, retryCount + 1, bounded);
  }
  // If the terms checkbox is already present while the storefront is still
  // hydrating the add button, return this partial state so the caller can check
  // consent and wait for the button without reloading away the delayed DOM.
  if (!product.buttonText && product.notices.length) return product;
  if (!product.buttonText && !finalRead && retryCount < 1) {
    await waitForProductButtonEnabled(1000, read);
    return inspectProductPage(keyword, retryCount + 1, bounded);
  }
  if (!product.buttonText) {
    const error = new Error(`「${product.title}」頁面尚未出現可用的加購按鈕。`);
    error.code = 'BUTTON_NOT_READY';
    error.productTitle = product.title;
    throw error;
  }
  if (product.buttonDisabled && product.notices.length) return product;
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
    requireShoppingPage();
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

async function verifyProductConsent(product, keyword) {
  const contents = shopContents(), generation = state.runId;
  const active = () => !stopFlag && generation === state.runId && contents === shopContents() &&
    !runTerminal && !contents.isDestroyed() && contents.getURL() === product.url;
  const scope = interactionScope(product.url);
  const allowNative = () => shopViewVisible && isSelected();
  const result = await confirmStoreConsents(contents, {
    url:product.url, title:product.title, expected:product.notices.map(field => field.key)
  }, active, allowNative);
  if (!result.ok) throw Object.assign(new Error('商品注意事項未能確認：' + result.reason + '，未送出此品項。'), {code:'NOTICE_UNCONFIRMED'});
  emitLog('商品注意事項已確認勾選，正在核對該商品的加購按鈕。', 'info');
  return waitForConsentedProduct({
    product, expected: result.expected, active,
    inspect: () => inspectProductPage(keyword, 0, true),
    reconfirm: (expected, deadline) => confirmStoreConsents(contents, {
      url: product.url, title: product.title, expected, rereadFirst: true, deadline
    }, active, allowNative),
    wait: waitWithStop,
    onDelay: reason => emitLog(`槽位 ${state.id}：${reason}，繼續回讀本槽商品頁。`, 'info')
  }).catch(async error => {
    if (!error.buttonOnly || !getAiAssistant().isEnabled()) throw error;
    const fresh = await rereadProductControls(keyword, scope);
    if (fresh.url !== product.url || fresh.title !== product.title ||
        (product.variantId && fresh.variantId !== product.variantId) || fresh.needsManualSelection ||
        fresh.buttonDisabled || !fresh.buttonText || !cartTermsConfirmed(fresh.notices, error.expected)) throw scope.manual();
    return fresh;
  });
}

async function supportsShopifyBatchCart() {
  if (!shopWindow || shopWindow.isDestroyed()) return false;
  return readProductFrame(shopWindow.webContents, `Boolean(window.Shopify && window.Shopify.routes && window.Shopify.routes.root)`);
}

async function addShopifyBatch(plans, generation) {
  requireShoppingPage();
  if (!shopWindow || shopWindow.isDestroyed()) throw new Error('商店視窗已關閉');
  const items = plans.map((plan) => ({ id: plan.variantId, quantity: plan.quantity }));
  const payload = JSON.stringify({ items });
  const contents = shopWindow.webContents;
  const read = script => readProductFrame(contents, script, 10000);
  await waitForQueueToClear(read);
  await ensureLease();
  requireShoppingPage();
  markDispatched(generation, plans);
  const result = await read(`(async () => {
    if (location.origin !== ${JSON.stringify(activeShopOrigin)} || location.href !== ${JSON.stringify(contents.getURL())}) throw new Error('商品頁已切換，未送出批次。');
    const root = window.Shopify.routes.root || '/';
    const endpoint = new URL(root.replace(/\\/?$/, '/') + 'cart/add.js', location.origin).toString();
    const response = await fetch(endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: ${JSON.stringify(payload)}
    });
    let data = null;
    try { data = await response.json(); } catch (_) {}
    return { ok: response.ok, status: response.status, url: endpoint, data };
  })()`);
  await checkShopResponse(read);
  if (!result.ok) {
    const detail = result.data?.description || result.data?.message || result.data?.errors || '';
    const err = new Error(`Shopify 批次加入失敗（HTTP ${result.status}）${detail ? `：${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
    if (result.status === 429) err.status = 429;
    throw err;
  }
  return { ...result.data, _httpStatus: result.status, _endpoint: result.url, _responseBody: result.data };
}

function interactionScope(url) {
  const contents = shopContents(), run = state.runId, slotId = state.id;
  const documentRevision = shopDocumentRevision, selection = selectionRevision;
  const signal = controller.signal, attempt = interactionRecovery;
  const current = () => isRunning && !disposed && !stopFlag && !runTerminal && !state.blocked &&
    !state.pending.length && !state.atCheckout && run === state.runId && slotId === state.id &&
    selection === selectionRevision && documentRevision === shopDocumentRevision &&
    contents === shopContents() && !contents.isDestroyed() && contents.getURL() === url &&
    !contents.isLoadingMainFrame() && !terminalPage(url) && !loginPage(url);
  const manual = () => new Error('加購按鈕未能安全核對，已停止。請手動檢查本槽商品頁與購物車。');
  async function advise(issue) {
    const action = await attempt({issue, current, signal, assistant:getAiAssistant(),
      inspect: () => inspectCaptchaPage(script => readProductFrame(contents, script, 1000)),
      onAttempt: () => {
        emitLog('商品加購控制項卡住，嘗試本輪唯一一次 AI 互動救援。', 'info');
        emitStatus({phase:'ai-rescue'});
      }});
    if (action === 'captcha' && current()) {
      await waitForCaptchaToClear();
      // The human completed verification. Discard any AI suggestion and recheck locally.
      if (current()) return issue === 'not-ready' ? 'reread' : 'center';
    }
    if (action === 'manual' && current()) {
      await waitForCaptchaToClear(script => readProductFrame(contents, script, 1000));
    }
    if (!current() || action === 'manual' || action === 'captcha') throw manual();
    return action;
  }
  return {current, advise, manual};
}

async function inspectProductControls(keyword, bounded) {
  const contents = shopContents();
  const scope = interactionScope(contents.getURL());
  try {
    return await inspectProductPage(keyword, 0, bounded);
  } catch (error) {
    if (error.code !== 'BUTTON_NOT_READY' || !getAiAssistant().isEnabled()) throw error;
    return rereadProductControls(keyword, scope);
  }
}

async function rereadProductControls(keyword, scope) {
  const contents = shopContents();
  if (await scope.advise('not-ready') !== 'reread') throw scope.manual();
  const ready = await waitForProductButtonEnabled(1000, script => readProductFrame(contents, script, 1300));
  if (!ready || !scope.current()) throw scope.manual();
  const product = await inspectProductPage(keyword, 0, true, true).catch(error => {
    if (error.code === 'BUTTON_NOT_READY') throw scope.manual();
    throw error;
  });
  if (!scope.current()) throw scope.manual();
  emitLog('互動救援已重新核對商品控制項。', 'info');
  emitStatus({phase:'running'});
  return product;
}

async function clickAddToCart(quantity, onDispatch, { expectedTitle, expectedUrl, expectedVariant = '', consentKeys = [] }) {
  requireShoppingPage();
  if (!shopWindow || shopWindow.isDestroyed()) throw new Error('商店視窗已關閉');
  const host = new URL(shopWindow.webContents.getURL()).hostname.toLowerCase();
  if (expectedUrl && shopWindow.webContents.getURL() !== expectedUrl) return { ok: false, reason: '商品頁已切換，沒有送出商品' };
  const contents = shopWindow.webContents;
  const zoom = contents.getZoomFactor();
  const stopped = () => stopFlag || Boolean(runTerminal) || contents !== shopContents();
  const scope = interactionScope(expectedUrl);
  const pointAttempt = crypto.randomUUID();
  async function dispatch(target) {
    let rescued = false;
    if (!target.ok && target.issue === 'not-reachable' && getAiAssistant().isEnabled()) {
      const alignment = await scope.advise(target.issue);
      if (!['start','end','center'].includes(alignment)) throw scope.manual();
      const plan = {url:expectedUrl, title:expectedTitle, variant:expectedVariant, quantity, consentKeys, pointAttempt};
      target = await readProductFrame(contents, '(' + prepareRecoveredAddPoint.toString() + ')(' +
        [JSON.stringify(plan), JSON.stringify(alignment), zoom, !isSelected() || !browserPaneVisible,
          prepareStoreButton.toString(), readConsentFields.toString(), '() => ' + verificationScript].join(',') + ')', 1200);
      if (!scope.current() || !target.ok) throw scope.manual();
      emitLog('已重新定位原加購按鈕，送出前會再次核對。', 'info');
      emitStatus({phase:'running'});
      rescued = true;
    }
    if (target.ok) await ensureLease();
    return dispatchStoreClick(contents, target, expectedUrl, zoom,
      () => stopped() || (rescued && (!scope.current() || !getAiAssistant().isEnabled())), onDispatch, false, pocketCart.isPocketHost(host));
  }
  if (pocketCart.isPocketHost(host)) {
    const target = await contents.executeJavaScript(`(async () => {
      const clean = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
      const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      await (${pocketCart.dismissProductDialog.toString()})(${zoom}, ${buttonPreparation()});
      const label = (el) => clean(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent);
      const heading = () => document.querySelector('main h1') || document.querySelector('h1') || document.querySelector('[itemprop="name"]');
      const validProduct = () => location.href === ${JSON.stringify(expectedUrl)} && location.pathname.startsWith('/products/') &&
        (${sameProductTitle.toString()})(heading()?.textContent, ${JSON.stringify(expectedTitle)});
      if (!validProduct()) return { ok: false, reason: '商品頁完整名稱已改變，已取消點擊' };
      const distanceTo = (first, second) => {
        const ancestors = new Map(); let depth = 0;
        for (let node = first; node; node = node.parentElement) ancestors.set(node, depth++);
        depth = 0;
        for (let node = second; node; node = node.parentElement) { if (ancestors.has(node)) return ancestors.get(node) + depth; depth += 1; }
        return Number.MAX_SAFE_INTEGER;
      };
      const findButton = () => {
        const titleHeading = heading();
        const buttons = [...document.querySelectorAll('button,[role="button"],input[type="submit"]')];
        return buttons.filter(el => visible(el) && /カートに入れる/.test(label(el)))
          .sort((a, b) => distanceTo(a, titleHeading) - distanceTo(b, titleHeading))[0];
      };
      const button = findButton();
      if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return { ok: false, reason: '商品頁的「カートに入れる」按鈕目前未啟用；沒有送出商品' };
      const quantitySelector = 'input[type="number"],input[inputmode="numeric"],input[name*="quantity" i],input[aria-label*="quantity" i],input[aria-label*="数量"],select[name*="quantity" i],select[aria-label*="数量"]';
      const quantityOf = el => el.closest('form')?.querySelector(quantitySelector) || document.querySelector(quantitySelector);
      const quantityField = quantityOf(button);
      const wanted = String(${Number(quantity)});
      if (quantityField && quantityField.tagName === 'SELECT' && !Array.from(quantityField.options).some((o) => o.value === wanted)) return { ok: false, reason: '商店沒有提供指定的數量選項' };
      const quantityButtons = Array.from(document.querySelectorAll('button,[role="button"]')).filter(visible);
      const increase = quantityButtons.find((el) => /数量を増やす|増やす|increase quantity|quantity.*plus/i.test(label(el)));
      const decrease = quantityButtons.find((el) => /数量を減らす|減らす|decrease quantity|quantity.*minus/i.test(label(el)));
      if (quantityField && quantityField.tagName !== 'SELECT' && increase && decrease) {
        let current = Number(quantityField.value);
        let turns = 0;
        while (Number.isFinite(current) && current < Number(wanted) && !increase.disabled && increase.getAttribute('aria-disabled') !== 'true' && turns < 100) {
          if (!(await (${buttonPreparation()})(increase, ${zoom}, true)).ok) return { ok: false, reason: '數量調整按鈕被遮擋，沒有送出商品' };
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          current = Number(quantityField.value);
          turns += 1;
        }
        while (Number.isFinite(current) && current > Number(wanted) && !decrease.disabled && decrease.getAttribute('aria-disabled') !== 'true' && turns < 200) {
          if (!(await (${buttonPreparation()})(decrease, ${zoom}, true)).ok) return { ok: false, reason: '數量調整按鈕被遮擋，沒有送出商品' };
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
      return (${pocketCart.prepareAddTarget.toString()})(findButton, validProduct,
        el => String(quantityOf(el)?.value ?? '1') === wanted,
        (el, guard) => {
          el.__sniperAddAttempt = ${JSON.stringify(pointAttempt)};
          return (${prepareStoreButton.toString()})(el, ${zoom}, false, ${!isSelected() || !browserPaneVisible}, guard);
        });
    })()`);
    return dispatch(target);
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
          if (!(await (${buttonPreparation()})(increaseButton, ${zoom}, true)).ok) return { ok: false, reason: '數量調整按鈕被遮擋，沒有送出商品' };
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
    const variantId = form?.querySelector('[name="id"]')?.value || '';
    if (!(${sameProductTitle.toString()})(heading?.textContent, ${JSON.stringify(expectedTitle)})) return { ok: false, reason: '商品標題已改變，沒有送出商品' };
    if (${JSON.stringify(expectedVariant)} && String(variantId) !== ${JSON.stringify(expectedVariant)}) return { ok: false, reason: '商品款式已改變，沒有送出商品' };
    button.__sniperAddAttempt = ${JSON.stringify(pointAttempt)};
    return await (${buttonPreparation()})(button, ${zoom});
    } catch (error) {
      return { ok: false, reason: '商品頁操作錯誤：' + (error?.message || String(error)) };
    }
  })()`);
  return dispatch(target);
}

async function submitPocketItem(plan, generation) {
  const contents = shopContents();
  const feedback = () => contents.executeJavaScript('(' + pocketCart.readFeedback.toString() + ')()');
  await waitForCaptchaToClear();
  const before = await feedback();
  const monitor = await pocketCart.observeAddNetwork(contents, plan);
  try {
    const result = await clickAddToCart(plan.quantity, () => markDispatched(generation, [plan]), { expectedTitle: plan.title, expectedUrl: plan.productUrl, consentKeys: plan.consentKeys });
    if (!result.ok) throw new Error(result.reason);
    emitLog(`已點選本槽加購按鈕「${plan.title}」×${plan.quantity}，等待口袋商店回應。`, 'info');
    const deadline = Date.now() + 6000;
    let apiConfirmedAt = 0;
    do {
      if (stopFlag) break;
      const url = new URL(contents.getURL());
      if (runTerminal || terminalPage(url.href)) return { terminal: true, ...monitor.outcome };
      if (url.origin !== new URL(plan.productUrl).origin) throw new Error('商店已導向其他網站，請手動確認購物車。');
      await waitForCaptchaToClear();
      if (monitor.outcome.error) return monitor.outcome;
      // The product document can disappear as the store opens its cart.
      const after = await feedback().catch(() => null);
      if (!after) continue;
      const signal = pocketCart.newFeedback(before, after);
      // A search/product page can render its existing cart badge only after
      // hydration. A badge alone must not cut short the current native write.
      if (signal && !signal.startsWith('商店購物車數量') && monitor.outcome.signal)
        return { signal: [monitor.outcome.signal, signal].join('；') };
      if (signal && !signal.startsWith('商店購物車數量') && !apiConfirmedAt) apiConfirmedAt = Date.now();
      // Let the site's mutation handler persist the cart before navigation.
      if (monitor.outcome.signal) {
        if (!apiConfirmedAt) apiConfirmedAt = Date.now();
        if (Date.now() - apiConfirmedAt >= 350) return monitor.outcome;
      } else if (apiConfirmedAt && Date.now() - apiConfirmedAt >= 900) {
        return {signal:'商店顯示「カートに追加しました」'};
      }
    } while (await waitWithStop(120) && Date.now() < deadline);
    return monitor.outcome;
  } finally {
    monitor.close();
  }
}

async function readCartFeedback() {
  if (!shopWindow || shopWindow.isDestroyed()) throw new Error('商店視窗已關閉');
  const result = await shopWindow.webContents.executeJavaScript(`(() => {
    try {
    const countNode = document.querySelector('#cart-icon-bubble .cart-count-bubble span[aria-hidden="true"], #cart-icon-bubble .cart-count-bubble, [data-cart-count]');
    const countText = (countNode?.innerText || countNode?.textContent || '').trim();
    const match = countText.match(/\\d+/);
    const notices = [...document.querySelectorAll('cart-notification, #cart-notification, [role="dialog"], [role="alert"], [role="status"], [aria-live="polite"], [class*="toast"], [class*="snackbar"]')].filter(el => el.checkVisibility());
    const cartLink = Array.from(document.querySelectorAll('a[href]')).find((a) => {
      try { const path = new URL(a.href, location.href).pathname; return path === '/cart' || path === '/cart/'; }
      catch (_) { return false; }
    });
    const cartBadge = cartLink?.querySelector('[class*="count"], [class*="badge"], [aria-label]');
    const badgeMatch = ((cartBadge?.innerText || '') + ' ' + (cartBadge?.getAttribute('aria-label') || '') + ' ' + (cartLink?.getAttribute('aria-label') || '')).match(/\\d+/);
    return {
      count: match ? Number(match[0]) : (badgeMatch ? Number(badgeMatch[0]) : null),
      notices: notices.map(el => ({ text: el.textContent.trim(), titles: [...el.querySelectorAll('[data-product-title],[itemprop="name"],a[href*="/products/"]')]
        .map(node => node.getAttribute('data-product-title') || node.textContent) }))
    };
    } catch (error) {
      return { scriptError: String(error?.stack || error?.message || error) };
    }
  })()`);
  if (result?.scriptError) throw new Error(`購物車狀態檢查：${String(result.scriptError).split('\n').slice(0, 3).join(' | ').slice(0, 300)}`);
  return result;
}

async function waitForCartResponse(title, before, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (stopFlag || runTerminal || terminalPage(shopContents()?.getURL())) return false;
    const after = await readCartFeedback().catch(() => null);
    if (after && newCartSignal(before, after, title)) return true;
  } while (Date.now() < deadline && await waitWithStop(175));
  return false;
}

async function waitForProductButtonEnabled(timeoutMs = 350, read = script => shopContents().executeJavaScript(script)) {
  if (!shopWindow || shopWindow.isDestroyed()) return false;
  return read(`new Promise((resolve) => {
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

async function readCartSnapshot(expectedItems = [], timeoutMs = 12000) {
  if (!shopContents()) throw new Error('商店視窗已關閉');
  const contents = shopContents();
  const read = script => contents.mainFrame.executeJavaScript(script);
  const result = await read(`(async () => {
    const root = window.Shopify?.routes?.root || '/';
    const endpoint = new URL(root.replace(/\\/?$/, '/') + 'cart.js', location.origin).toString();
    const controller = new AbortController();
    window.__sniperCartReadController = controller;
    const timeout = setTimeout(() => controller.abort(), ${timeoutMs});
    let response;
    try {
      response = await fetch(endpoint, { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' }, signal: controller.signal });
    } catch (error) {
      return { ok: false, status: 0, endpoint, timedOut: controller.signal.aborted, error: String(error?.message || error) };
    } finally {
      clearTimeout(timeout);
      if (window.__sniperCartReadController === controller) delete window.__sniperCartReadController;
    }
    if (!response.ok) return { ok: false, status: response.status, endpoint };
    let cart;
    try { cart = await response.json(); } catch { return { ok: false, unreadable: true }; }
    if (!Array.isArray(cart?.items) || !Number.isSafeInteger(cart.item_count) || cart.item_count < 0) return { ok: false, status: 404 };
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
  await checkShopResponse(read);
  if (!result.ok) {
    if (result.unreadable) throw Object.assign(new Error('購物車 API 回應無法讀取。'), { code: 'CART_NOT_JSON' });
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
  const endpoint = new URL(result.endpoint);
  if (endpoint.origin === new URL(contents.getURL()).origin && /\/cart\.js$/.test(endpoint.pathname)) cartEndpoints.set(endpoint.origin, endpoint.href);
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
      const delayMs = storeTraffic.spread(retryDelayMs(error, retryAttempt, rateLimitAttempt));
      emitLog(`購物車暫時無法核對${Number(error.status) === 429 ? '（HTTP 429 限流）' : ''}；${Math.ceil(delayMs / 1000)} 秒後重試。按「停止」可取消。`, 'warn');
      if (!await waitWithStop(delayMs)) break;
    }
  }
  const stopped = new Error('已手動停止購物車核對。');
  stopped.code = 'MANUAL_STOP';
  throw stopped;
}

async function readCartPageSnapshot(expectedItems = [], requireBaseline = false) {
  if (!shopContents()) throw new Error('商店視窗已關閉');
  const currentUrl = new URL(shopContents().getURL());
  const naganoCartRoute = isNaganoMarketCartPage(currentUrl.hostname, currentUrl.pathname, '購物車');
  const snapshot = await shopContents().mainFrame.executeJavaScript(`(async () => {
      const isNaganoMarketHost = ${isNaganoMarketHost.toString()};
      const isNaganoMarketCartPage = ${isNaganoMarketCartPage.toString()};
      const expected = ${JSON.stringify(expectedItems.map((item) => ({ title: item.title || item.keyword || '', quantity: (Number(item.baselineQuantity) || 0) + (Number(item.quantity) || 0) })))};
      const bodyText = (document.body?.innerText || '').trim();
      const sameProductTitle = ${sameProductTitle.toString()};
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
          if (!sameProductTitle(link.textContent?.trim() || link.getAttribute('aria-label'), item.title)) return false;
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
        const title = (link.textContent?.trim() || link.getAttribute('aria-label') || '').trim();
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
        if (seen.has(row)) continue;
        seen.add(row);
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
      if (${requireBaseline} && Array.from(document.querySelectorAll('main input[type="number"],input[name*="quantity" i],input[aria-label*="数量"]')).some(el =>
        el.checkVisibility() && !el.closest('product-recommendations,[data-product-recommendations]') && !Array.from(seen).some(row => row.contains(el)))) {
        return { ok: false };
      }
      const empty = isEmptyCart();
      const cartPage = /カート|cart/i.test(document.title + ' ' + bodyText.slice(0, 400)) ||
        (isNaganoMarketCartPage(location.hostname, location.pathname, document.title + ' ' + bodyText.slice(0, 400)) && ${naganoCartRoute});
      return { ok: cartPage, empty, itemCount: items.reduce((sum, item) => sum + item.quantity, 0), items, bodyText: bodyText.slice(0, 2500) };
    })()`);
  if (!snapshot.ok || (!snapshot.items.length && !snapshot.empty)) throw new Error('商店購物車頁無法讀取，請確認登入狀態或手動查看購物車。');
  return snapshot;
}

async function readStartingCart(inputUrl, rerun) {
  const cart = await readCartSnapshotWithRetry().catch(error => {
    if (rerun && error.code === 'CART_NOT_JSON') return { mode: 'unavailable' };
    throw error;
  });
  if (rerun && cart.mode !== 'unavailable' && (cart.items.some(item => !item.title || !Number.isSafeInteger(item.quantity) || item.quantity < 1) ||
      cart.items.reduce((sum, item) => sum + item.quantity, 0) !== cart.itemCount)) throw new Error('重跑時購物車數量無法核對，未送出商品。');
  if (!rerun || cart.mode !== 'unavailable') return cart;
  // Some stores expose line items only on their rendered cart. A new run must
  // establish this baseline before treating any previously submitted item as absent.
  const url = new URL(await getShopCartUrl(inputUrl.origin));
  if (url.origin !== inputUrl.origin || terminalPage(url.href) !== 'cart') throw new Error('無法辨識本槽購物車網址，重跑未送出商品。');
  await navigateShop(url.href);
  const contents = shopContents();
  const landed = new URL(contents.getURL());
  if (stopFlag || landed.origin !== inputUrl.origin || terminalPage(landed.href) !== 'cart') {
    throw new Error('重跑未能開啟本槽購物車，未送出商品。');
  }
  const snapshot = await readCartPageSnapshot([], true);
  if (stopFlag || contents.getURL() !== landed.href || runTerminal !== 'cart') throw new Error('購物車核對期間頁面已變更，未送出商品。');
  runTerminal = '';
  await navigateShop(inputUrl.href, { start: true });
  return { ...snapshot, mode: 'page' };
}

async function confirmCartPreflight() {
  emitLog('此商店無法預先讀取購物車，依設定自動繼續；全部商品處理後會開啟購物車供你核對，核對成功後前往結帳頁。', 'warn');
  return true;
}

async function getShopCartUrl(origin) {
  if (!shopContents()) return `${origin}/cart/`;
  return shopContents().mainFrame.executeJavaScript(`(() => {
    const root = window.Shopify?.routes?.root;
    if (root) return new URL('cart', new URL(root, location.origin)).href;
    const link = Array.from(document.links).find(a => a.origin === location.origin && /\\/cart\\/?$/i.test(a.pathname));
    return link ? link.href : new URL('/cart/', location.origin).href;
  })()`);
}

async function verifyCartItems(expectedItems) {
  const matchesExpected = (cart) => expectedItems.filter((expected) => {
    return cartQuantityForExpected(cart.items, expected) < requiredCartQuantity(expected);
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
    cart = await readCartSnapshot(expectedItems);
    missing = matchesExpected(cart);
    if (!missing.length) return cart;
    if (cart.mode === 'ajax' && terminalPage(shopContents()?.getURL()) === 'cart') {
      const rendered = await readCartPageSnapshot(expectedItems);
      if (!matchesExpected(rendered).length) return rendered;
    }
    if (Date.now() >= deadline) break;
    await sleep(Math.min(storeTraffic.spread(Math.max(storeTraffic.settings.gap, verificationPollDelayMs(++pollAttempt))), Math.max(0, deadline - Date.now())));
  } while (Date.now() < deadline);
  if (missing.length) {
    const expectedSummary = missing.map((item) => `${item.keyword || item.title}（購物車需至少有 ${requiredCartQuantity(item)} 件）`).join('、');
    const error = new Error(`購物車核對未通過：目標 ${expectedSummary}；實際購物車：${formatCartItemDiagnostics(cart.items)}。請確認商品與款式。`);
    error.code = 'CART_VERIFY_MISMATCH';
    throw error;
  }
}

async function confirmAddedQuantityFromCartApi(product, expectedQuantity, expectedKeyword = product.title) {
  const snapshot = await readCartSnapshot();
  if (snapshot.mode !== 'ajax') return false;
  return cartQuantityForExpected(snapshot.items, { title: product.title, keyword: expectedKeyword, variantId: product.variantId }) >= expectedQuantity;
}

async function finishVerifiedCart(hasTarget, slots, slot) {
  if (!hasTarget || stopFlag) {
    if (!stopFlag) emitLog('購物車沒有已核對的目標，流程已停止。', 'info');
    return;
  }
  emitLog('購物車已核對，準備前往結帳。', 'info');
  await waitForCaptchaToClear(script => shopContents().mainFrame.executeJavaScript(script));
  await ensureLease();
  const contents = shopContents();
  const generation = state.runId;
  const result = await advanceCartToCheckout(contents,
    () => !stopFlag && !state.blocked && runTerminal !== 'checkout' && state.runId === generation && contents === shopContents(),
    () => emitLog('購物車條款已確認勾選，準備前往結帳。', 'info'), () => shopViewVisible && isSelected());
  if (!result.ok) throw new Error(result.reason);
  emitLog('已點選購物車結帳入口「' + result.label + '」。', 'info');
  const deadline = Date.now() + 15000;
  while (!stopFlag && Date.now() < deadline) {
    const contents = shopContents();
    const url = contents?.getURL();
    if (url && /\/(?:account(?:s)?\/)?(?:login|sign-in)(?:\/|$)/i.test(new URL(url).pathname)) {
      slot.status = '需要手動登入';
      emitSlots(slots);
      emitLog('商店要求手動登入，流程已停止在登入頁。', 'warn');
      return;
    }
    if (terminalPage(url) === 'checkout' && !contents.isLoadingMainFrame()) {
      slot.status = '已開啟結帳頁';
      emitSlots(slots);
      emitLog('已抵達結帳頁，購物流程已停止。', 'success');
      return;
    }
    await waitForCaptchaToClear(script => shopContents().mainFrame.executeJavaScript(script));
    if (!await waitWithStop(180)) return;
  }
  if (!stopFlag) throw new Error('尚未確認抵達結帳頁，請查看商店是否要求登入或人工確認。');
}

function queueCheckoutAutofill() {
  if (!cardFillTask && state.atCheckout) void requestCheckoutCardFill(false);
}

function requestCheckoutCardFill(manual) {
  const unavailable = reason => Promise.resolve({filled:0, preserved:0, reason});
  const contents = shopContents();
  const checkoutUrl = contents?.getURL();
  const route = checkoutCardRoute(checkoutUrl);
  if (route === 'shop-pay') return unavailable('已進入 Shop Pay，請在商店頁操作。');
  if (route !== 'native') return unavailable('目前槽位未開啟商店原生結帳頁。');
  if (disposed || isRunning || !state.atCheckout || state.phase !== 'checkout' || contents.isLoadingMainFrame())
    return unavailable('結帳頁尚未就緒，請稍後再試。');
  if (!savedCardData) return unavailable('尚未儲存付款卡片。');
  const identity = nativeCheckoutIdentity(checkoutUrl);
  if (!identity) return unavailable('無法確認目前槽位的結帳頁。');

  const runId = state.runId;
  const documentRevision = shopDocumentRevision;
  if (cardFillTask) {
    return cardFillTask.identity === identity && cardFillTask.documentRevision === documentRevision
      ? cardFillTask.promise : unavailable('前一次填入仍在結束，請稍後再試。');
  }
  const previous = checkoutAttempts.get(identity);
  if (!manual && previous) return unavailable('此結帳頁已執行自動填入。');
  // A manual retry can fill still-empty fields. Navigation and render events
  // cannot repeatedly start automatic jobs on the same checkout identity.
  checkoutAttempts.set(identity, runId);
  const stopRevision = state.stopRevision;
  const requestedCard = cardRevision;
  const stillRequested = () => !disposed && !isRunning && state.atCheckout && state.phase === 'checkout' &&
    runId === state.runId && stopRevision === state.stopRevision && requestedCard === cardRevision &&
    documentRevision === shopDocumentRevision && shopContents() === contents &&
    !contents.isDestroyed() && contents.getURL() === checkoutUrl;

  const promise = autofillSavedCardData(contents, checkoutUrl, stillRequested, manual).then(result => {
    if (!stillRequested()) return unavailable('槽位、結帳頁或卡片設定已變更，已停止填入。');
    const reason = result.filled || result.preserved ? '' :
      '信用卡欄位尚未就緒，或付款區目前被提示窗遮住。請確認付款區後再試。';
    const caption = manual ? '手動填入' : '自動填入';
    emitLog(reason || '已' + caption + '本機保存的卡片欄位（' + result.filled + '/3）' +
      (result.preserved ? '，保留原有欄位 ' + result.preserved + ' 個' : '') + '，請自行核對。', 'info');
    return {...result, reason};
  }).catch(() => unavailable('未能確認卡片欄位，請手動核對。')).finally(() => {
    cardFillTask = undefined;
    if (contents !== shopContents() || documentRevision !== shopDocumentRevision) queueCheckoutAutofill();
  });
  cardFillTask = {identity, documentRevision, promise};
  return promise;
}

async function autofillSavedCardData(contents, checkoutUrl, stillRequested, manual) {
  const values = {
    number: savedCardData.number,
    expiry: savedCardData.expiry.replace(/\/(\d{4})$/, (_match, year) => '/' + year.slice(-2)),
    cardholder: savedCardData.cardholder
  };
  const start = Date.now();
  const deadline = start + 7200;
  const verifyAfter = start + (manual ? 750 : 3200);
  const writes = new Map();
  let previous = new Map(), latest = new Map();
  async function evaluate(frame, fn, args) {
    const limit = Math.min(deadline, Date.now() + 700);
    if (!stillRequested() || limit <= Date.now()) return null;
    let timer;
    try {
      return await Promise.race([
        frame.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')').catch(() => null),
        new Promise(resolve => { timer = setTimeout(resolve, limit - Date.now(), null); })
      ]);
    } finally { clearTimeout(timer); }
  }
  while (stillRequested() && Date.now() < deadline - 200) {
    previous = latest;
    latest = new Map();
    const root = contents.mainFrame;
    const visibleFrames = await evaluate(root, checkoutCardVisibility, [checkoutUrl]);
    if (Array.isArray(visibleFrames)) {
      const frames = root.framesInSubtree.filter(frame => frame !== root && !frame.isDestroyed());
      for (const [kind, value] of Object.entries(values)) {
        if (!stillRequested() || Date.now() >= deadline) break;
        const candidates = frames.filter(frame => pciCardField(frame.url) === kind && visibleFrames.includes(frame.url));
        if (candidates.length > 1) continue;
        const frame = candidates[0] || root;
        const frameUrl = frame.url;
        const pci = frame !== root;
        if (pci ? pciCardField(frameUrl) !== kind : frameUrl !== checkoutUrl) continue;
        const fieldDeadline = Math.min(deadline, Date.now() + 700);
        const canWrite = (writes.get(kind) || 0) < 3 && Date.now() < deadline - 700;
        const status = await evaluate(frame, applyCheckoutCardField, [frameUrl, kind, value, pci, fieldDeadline, canWrite]);
        if (status === 'dispatched') writes.set(kind, (writes.get(kind) || 0) + 1);
        if (status === 'matching' || status === 'preserved') latest.set(kind, status);
      }
    }
    if (Date.now() >= verifyAfter && latest.size === 3 &&
        [...latest].every(([kind, value]) => previous.get(kind) === value)) break;
    if (stillRequested() && Date.now() < deadline) await sleep(Math.min(350, deadline - Date.now()));
  }
  // The event callback is not evidence. Count only fields whose current
  // contents survived two separate reads after any DOM or iframe replacement.
  return confirmedCheckoutCardFields(previous, latest, writes);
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
    if (control) (${buttonPreparation()})(control, ${shopContents().getZoomFactor()}, true).catch(() => finish(null));
    const immediate = readSearch();
    if (immediate) finish(immediate);
  })`);
}

async function attemptAiProductRescue({ origin, keyword, cards, catalogCache, reason }) {
  const assistant = getAiAssistant();
  if (!assistant.isEnabled() || aiRescueUsedThisRun || stopFlag) return null;
  const contents = shopContents();
  if (!contents || contents.isDestroyed()) return null;
  const run = state.runId, revision = shopDocumentRevision, url = contents.getURL();
  const current = () => !disposed && isRunning && !stopFlag && !runTerminal && !state.blocked && !state.atCheckout &&
    run === state.runId && contents === shopContents() && !contents.isDestroyed() &&
    revision === shopDocumentRevision && contents.getURL() === url && !terminalPage(url) && !loginPage(url);
  if (!current()) return null;
  await waitForCaptchaToClear();
  if (!current() || !assistant.isEnabled()) return null;
  aiRescueUsedThisRun = true;
  state.ai = 1; publish();
  emitLog(`[偵測到意外狀況，調用AI輔助功能] ${reason}；最多嘗試一次，只協助商品定位。`, 'warn');
  emitStatus({ phase: 'ai-rescue' });
  const restoreStatus = () => { if (isRunning && !stopFlag) emitStatus({ phase: 'running' }); };
  const safeCandidates = (cards || []).slice(0, 12);
  let image = null;
  if (safeCandidates.length) {
    let timer;
    try {
      const code = '(' + publicProductPreview.toString() + ')(' + JSON.stringify(safeCandidates.map(c=>c.href)) + ')';
      image = await Promise.race([contents.executeJavaScriptInIsolatedWorld(1001,[{code}]),
        new Promise(resolve=>{timer=setTimeout(()=>resolve(null),450);})]);
    } catch { /* Unsupported or replaced document: retain text rescue. */ }
    finally { clearTimeout(timer); }
  }
  if (!current() || !assistant.isEnabled()) return null;
  if (image) emitLog('AI 商品定位附帶本槽公開商品縮圖。', 'info');
  const result = await assistant.rescue({ keyword, candidates:safeCandidates, image, signal:controller?.signal });
  if (!current() || !assistant.isEnabled()) return null;
  await waitForCaptchaToClear();
  if (!current()) return null;
  if (!result.ok) {
    emitLog(`AI 安全降級：${result.reason}；回到原購物流程。`, 'warn');
    if (isRunning) emitStatus({ phase: 'ai-degraded' });
    restoreStatus();
    return null;
  }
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
    if (!current()) return null;
    emitLog(`AI 接手救援：以簡化關鍵字「${query.slice(0, 80)}」查詢商品索引，結果仍需原流程核對。`, 'info');
    try {
      const found = await findShopifyProductJson(origin, keyword, catalogCache, query);
      if (!current()) return null;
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
  if (directProduct) {
    // Preserve the storefront's locale redirect and the variant that was just
    // inspected. Reloading the unlocalized input can change the visible title.
    const current = new URL(shopContents().getURL());
    const currentHandle = current.pathname.match(/\/products\/([^/]+)/i)?.[1];
    if (current.origin === origin && currentHandle === directProduct[1] &&
        current.searchParams.get('variant') === inputUrl.searchParams.get('variant')) return current.href;
    return inputUrl.toString();
  }

  const currentMatch = await currentProductPageMatch(keyword, origin, catalogCache.matchedProductUrls.size > 0);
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
      if (shopWindow.webContents.getURL() !== inputUrl.toString()) await navigateShop(inputUrl.toString());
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
      catalogCache.matchedProductUrls.add(collectionMatch.href);
      return collectionMatch.href;
    }

  // Shopify's Predictive Search and product JSON are much lighter than
  // loading a collection/search result page (which also waits for images and
  // theme hydration). Treat this only as a locator: the product page DOM is
  // still inspected before any add request is made.
    const shopifyProduct = await findShopifyProductJson(origin, keyword, catalogCache);
  if (shopifyProduct) {
    emitLog(`已由 Shopify 商品 JSON 找到「${shopifyProduct.title || keyword}」；仍會開啟商品頁核對後才加購。`, 'info');
    return shopifyProduct.href;
  }

  let match = cards?.length ? selectMatchingProduct(cards, keyword, origin) : null;
  if (!cards?.length) {
    if (shopWindow.webContents.getURL() !== inputUrl.toString()) await navigateShop(inputUrl.toString());
    cards = await extractProductCards();
    if (catalogCache) Object.assign(catalogCache, { origin, url: inputUrl.toString(), cards });
    match = selectMatchingProduct(cards, keyword, origin);
  }
  const pocketCatalog = pocketCart.isPocketHost(new URL(origin).hostname);
  if (!match && pocketCatalog) {
    // The Pocket storefront streams its product cards after Electron's loadURL
    // resolves. Give its client render a short, bounded chance to finish before
    // falling back to its /search/?q= results page.
    for (let attempt = 0; attempt < 7 && !match && !stopFlag; attempt += 1) {
      await sleep(300);
      cards = await extractProductCards();
      if (catalogCache) Object.assign(catalogCache, { origin, url: inputUrl.toString(), cards });
      match = selectMatchingProduct(cards, keyword, origin);
    }
  }
  let matchSource = cards === catalogCache?.cards ? '已掃描商品清單' : '目前商品頁';
  if (!match) {
    const search = pocketCatalog
      ? { action: new URL('/search/', origin).href, name: 'q' }
      : await openStoreSearchForm();
    if (search) {
      const searchUrl = new URL(search.action);
      searchUrl.searchParams.set(search.name, keyword);
      emitLog(`目前頁面沒有找到「${keyword}」，正在使用商店自己的搜尋欄再找一次。`, 'info');
      await navigateShop(searchUrl.toString());
      cards = await extractProductCards();
      match = selectMatchingProduct(cards, keyword, origin);
      if (pocketCatalog) {
        for (let i = 0; !match && !stopFlag && i < 7; i++) {
          if (!await waitWithStop(300)) break;
          cards = await extractProductCards();
          match = selectMatchingProduct(cards, keyword, origin);
        }
      }
      matchSource = '商店搜尋結果';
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

async function findShopifyProductJson(origin, keyword, catalogCache, searchQuery = keyword) {
  if (!shopContents() || shopWindow.isDestroyed()) return null;
  if (!keyword.trim()) return null;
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
      suggestUrl.searchParams.set('q', ${JSON.stringify(searchQuery)});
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

  // Confirm the unique exact suggestion against its product JSON when available.
  const candidate = selectMatchingProduct(result.products, keyword, origin);
  if (!candidate) return null;
  let productData;
  try {
    productData = await shopContents().executeJavaScript(`(async () => {
      const handle = ${JSON.stringify(candidate.handle)};
      const endpoint = new URL((window.Shopify?.routes?.root || '/').replace(/\\/?$/, '/') + 'products/' + encodeURIComponent(handle) + '.js', location.origin);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1600);
      try {
        const response = await fetch(endpoint, { credentials: 'same-origin', headers: { Accept: 'application/json' }, signal: controller.signal });
        if (!response.ok) return null;
        const product = await response.json();
        return { title: String(product.title || '') };
      } catch (_) { return null; } finally { clearTimeout(timer); }
    })()`);
  } catch (_) { productData = null; }
  await checkShopResponse();
  const productTitle = productData?.title ?? candidate.title;
  if (!sameProductTitle(productTitle, keyword)) return null;
  const product = { ...candidate, title: productTitle };
  if (catalogCache) {
    catalogCache.origin = origin;
    catalogCache.jsonProducts = [...(catalogCache.jsonProducts || []).filter((item) => new URL(item.href).pathname !== new URL(product.href).pathname), product];
  }
  return product;
}

async function currentProductPageMatch(keyword, origin, bounded = false) {
  if (!shopContents()) return null;
  let current;
  try { current = new URL(shopContents().getURL()); } catch (_) { return null; }
  if (current.origin !== origin || !/\/products\/[^/]+/i.test(current.pathname)) return null;
  const read = script => bounded ? readProductFrame(shopContents(), script) : shopContents().executeJavaScript(script);
  const title = await read('(document.querySelector("h1")?.textContent || document.title || "").trim()');
  return sameProductTitle(title, keyword) ? current.toString() : null;
}

function ensureMainWindowUrl(raw) {
  try {
    return validateSiteUrl(raw);
  } catch (err) {
    emitLog(`請輸入有效的商品或系列頁網址：${err.message}`, 'error');
    return null;
  }
}

panel.ipc.on('sniper:open-shop', async (_event, rawUrl) => {
  if (state.clearing) return;
  if (isRunning || isOpeningShop || recoveryController) {
    emitLog('目前正在執行商店操作，請等這一步完成後再切換頁面。', 'warn');
    return;
  }
  const url = ensureMainWindowUrl(rawUrl);
  if (!url) return;
  isOpeningShop = true;
  stopFlag = false;
  try {
    setBrowserPaneVisible(true);
    emitLog('正在開啟商店視窗；若需要會員登入，請在此視窗登入。登入狀態會保存在本程式的商店視窗。', 'info');
    await navigateShop(url.toString());
    isOpeningShop = false;
    emitLog('商店頁已開啟。登入完成後即可回到控制台啟動加購。', 'success');
  } catch (err) {
    emitLog(err.message, err.status === 429 ? 'warn' : 'error');
  } finally {
    isOpeningShop = false;
    if (!['login','checkout','blocked'].includes(state.phase)) emitStatus({ phase: 'idle' });
  }
});

function stop() {
  state.stopRevision++;
  if (recoveryController) {
    recoveryController.abort();
    emitLog('已取消唯讀核對與本次啟動。', 'warn');
    return;
  }
  if (!isRunning && !isOpeningShop) return;
  controller?.abort();
  stopFlag = true;
  const contents = shopContents();
  if (contents?.isLoading()) contents.stop();
  contents?.executeJavaScript('window.__sniperCartReadController?.abort()').catch(() => {});
  emitLog('收到停止指令；完成目前頁面後停止。', 'warn');
}
panel.ipc.on('sniper:stop', stop);

panel.ipc.on('sniper:start', async (_event, cfg) => {
  const requestedRevision = state.stopRevision;
  if (cfg?.stopRevision != null && cfg.stopRevision !== requestedRevision) return;
  if (cfg?.batchTicket != null && !batchAllowed(cfg.batchTicket)) return;
  if (state.clearing) { emitLog('正在核對清車，請稍後啟動。', 'warn'); return; }
  if (isRunning || recoveryController || disposed) return;
  if (loginPage(shopContents()?.getURL()) || (state.phase === 'login' && !state.blocked && !state.pending.length)) { emitLog('已停在登入頁，請先完成本槽人工登入。', 'warn'); return; }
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
    if (!repeatCounts.has(keyword)) {
      repeatCounts.set(keyword, 1);
      items.push(keyword);
    } else {
      repeatCounts.set(keyword, repeatCounts.get(keyword) + 1);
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
  const scheduledAt = cfg.useGlobalTimer ? scheduledTime() : (cfg.scheduledAt == null ? null : Number(cfg.scheduledAt));
  if (scheduledAt !== null && !Number.isFinite(scheduledAt)) {
    emitLog('定時日期或時間無效，請重新設定。', 'error');
    return;
  }
  const fromCheckout = state.atCheckout || terminalPage(shopContents()?.getURL()) === 'checkout';
  if (terminalPage(inputUrl.href) || loginPage(inputUrl.href) || (fromCheckout && !shareableUrl(inputUrl.href))) {
    emitLog('請輸入商品、系列頁或商店首頁網址後啟動。', 'warn'); return;
  }
  if (!state.pending.length && activeShopOrigin && merchantKey(activeShopOrigin) !== merchantKey(inputUrl.origin))
    ensureShopWindow(inputUrl.origin, {focus:false});
  if (state.blocked || state.pending.length) {
    const hadPending = state.pending.length > 0;
    emitLog('啟動前先唯讀核對同店各槽購物車。');
    if (!await recheck()) return;
    if (hadPending) {
      emitLog('前次送出已核對，這次按鍵只完成核對。如要另跑一單，請再按啟動。', 'success');
      return;
    }
    if (requestedRevision !== state.stopRevision || state.clearing || disposed || isRunning || isOpeningShop || state.blocked || state.pending.length ||
        loginPage(shopContents()?.getURL()) || ['login', 'captcha', 'manual'].includes(state.phase) ||
        (cfg.batchTicket != null && !batchAllowed(cfg.batchTicket))) return;
  }
  const origin = inputUrl.origin;
  const pocketStore = pocketCart.isPocketHost(inputUrl.hostname);
  const repeatedLines = submittedItems.length - items.length;
  state.origin = origin;
  selectCartMerchant(state, origin);
  state.runId++;
  pocketEmptyProof = undefined;
  if (pocketStore) {
    let finish;
    const promise = new Promise(resolve => { finish = resolve; });
    pocketPreflight = {promise,finish};
  }
  Object.assign(state, { busy: true, phase: 'running', matched: 0, ai: 0, count: null, total: items.length });
  const generation = state.runId;
  controller = new AbortController();
  runtimeLog.write({type:'run-start', slotId:state.id, runId:generation, store:inputUrl.hostname,
    targetCount:items.length, quantity});
  activeShopOrigin = origin;
  aiRescueUsedThisRun = false;
  interactionRecovery = createInteractionRecovery();
  runTerminal = '';
  isRunning = true;
  stopFlag = false;

  const slot = {
    id: 1,
    currentItem: items[0],
    latencyMs: 0,
    status: '待命',
    addedItems: []
  };
  currentRow = slot;
  const slots = [slot];
  let remainingTarget = items.length;
  let completedSlots = 0;

  emitSlots(slots);
  const isWaitingForSchedule = scheduledAt !== null && scheduledAt > Date.now();
  emitStatus({ phase: isWaitingForSchedule ? 'waiting' : 'running', scheduledAt, remainingTarget, totalTarget: items.length, completedSlots });
  emitLog(`本批共 ${items.length} 個不同目標；每個關鍵字設定 ${quantity} 件，使用同一個商店購物車。`, 'success');
  if (repeatedLines > 0) {
    emitLog(`已合併 ${repeatedLines} 行重複關鍵字；同一商品會按重複行數累計數量，並遵守商店單筆上限。`, 'info');
  }

  let releaseTraffic;
  try {
    if (!await waitForScheduledStart(scheduledAt)) {
      const error = new Error('已手動停止，沒有送出商品。');
      error.code = 'MANUAL_STOP';
      throw error;
    }
    emitStatus({ phase: 'running', remainingTarget, totalTarget: items.length, completedSlots });
    const key = merchantKey(origin);
    const cooldown = (slotCooldown.get(key) || 0) - Date.now();
    if (cooldown > 0) {
      emitLog('本槽仍在限流退讓，約 ' + Math.ceil(cooldown / 1000) + ' 秒後再試。', 'warn');
      if (!await waitWithStop(cooldown)) return;
    }
    const enterTraffic = () => storeTraffic.enter(key, controller.signal,
      () => emitLog('等待同站流量空位（上限 ' + storeTraffic.settings.limit + ' 槽）。', 'info'));
    releaseTraffic = await enterTraffic();
    let pocketBaseline;
    if (pocketStore) {
      try {
        pocketBaseline = await readPocketBaseline(origin, generation);
        emitLog('已從本槽原分頁核對口袋商店購物車 ' + pocketBaseline.itemCount + ' 件。', 'info');
      } finally {
        pocketPreflight?.finish();
        pocketPreflight = undefined;
        releaseTraffic();
        releaseTraffic = undefined;
      }
      // Return the loading permit before requesting a shopping permit so
      // siblings already queued can obtain their own cart samples first.
      releaseTraffic = await enterTraffic();
      runTerminal = '';
    }
    controller.signal.throwIfAborted();
    if (fromCheckout) {

      await navigateShop(inputUrl.href, { start: true, forceReload: true });
    }
    const storeWindow = ensureShopWindow(origin);
    storeWindow.show();
    storeWindow.focus();
    const alreadyOnFirstTarget = await currentProductPageMatch(items[0], origin);
    if (alreadyOnFirstTarget) {
      emitLog('目前已在第一個目標商品頁，略過系列頁載入以節省時間。', 'info');
    } else {
      await navigateShop(inputUrl.toString(), { start: true });
    }
    requireShoppingPage();
    // Nagano's localized theme can acknowledge bare batch JSON without persisting a line.
    // Use its product form as the sole write, including the theme's fields and handlers.
    let batchMode = !pocketStore && !isNaganoMarketHost(inputUrl.hostname) && await supportsShopifyBatchCart();
    if (batchMode) emitLog('已辨識 Shopify 商店：先核對所有目標款式，再以單一批次加入購物車。', 'info');
    const initialCart = pocketBaseline || await readStartingCart(inputUrl, generation > 1 || fromCheckout || state.id !== 'A');
    state.count = initialCart.itemCount; publish();
    if (batchMode && initialCart.mode !== 'ajax') {
      batchMode = false;
      emitLog('此商店不支援可用的 Shopify cart.js，已改用商品頁原生加購按鈕。', 'warn');
    }
    if (initialCart.mode === 'unavailable') {
      const confirmed = await confirmCartPreflight();
      if (!confirmed) throw new Error('你取消了購物車確認；沒有送出任何商品。');
    }
    const processedProducts = new Set();
    const batchPlans = [];
    const expectedCartItems = [];
    const pocketSubmissions = [];
    const catalogCache = { origin: '', url: '', cards: null, matchedProductUrls: new Set() };
    for (const keyword of items) {
      if (stopFlag) break;
      requireShoppingPage();
      slot.currentItem = keyword;
      slot.status = '搜尋商品';
      emitSlots(slots);
      const startedAt = performance.now();

      let productUrl = null;
      let product;
      const requestedItemQuantity = quantity * repeatCounts.get(keyword);
      if (!Number.isSafeInteger(requestedItemQuantity)) {
        throw new Error(`「${keyword}」累計數量超出安全範圍，沒有送出商品。`);
      }
      let retryAttempt = 0;
      let failedPageReads = 0;
      let rateLimitAttempt = 0;
      let lastWaitReason = '';
      let refreshBeforeNextAttempt = false;
      let productSkipped = false;
      while (!stopFlag) {
        try {
          if (refreshBeforeNextAttempt) {
            if (!productUrl) catalogCache.cards = null;
            if (!catalogCache.matchedProductUrls.has(productUrl)) await navigateShop(productUrl || inputUrl.toString(), { forceReload: true });
          }
          if (!productUrl) productUrl = await resolveProductPage(inputUrl, keyword, origin, catalogCache);
          if (stopFlag) break;
          const collectionHit = catalogCache.matchedProductUrls.has(productUrl);
          if (collectionHit) {
            await openMatchedProduct(productUrl, refreshBeforeNextAttempt);
          } else if (new URL(shopWindow.webContents.getURL()).toString() !== new URL(productUrl).toString()) {
            await navigateShop(productUrl);
          }
          refreshBeforeNextAttempt = false;
          emitLog(`已開啟商品頁，正在核對標題、款式與加購按鈕：「${keyword}」。`, 'info');
          product = await inspectProductControls(keyword, collectionHit);
          if (product.needsManualSelection) {
            slot.currentItem = product.title || keyword;
            slot.status = '等待手動選款';
            emitSlots(slots);
            emitStatus({ phase: 'waiting-manual', remainingTarget, totalTarget: items.length, completedSlots });
            if (!await waitForManualProductSelection(keyword)) {
              if (stopFlag) break;
              throw new Error('商店視窗已關閉，無法確認商品款式。');
            }
            product = await inspectProductControls(keyword, collectionHit);
          }
          if (product.notices.length) product = await verifyProductConsent(product, keyword);
          break;
        } catch (err) {
          if (stopFlag) break;
          requireShoppingPage();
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
          if (['BUTTON_NOT_READY', 'TITLE_NOT_READY', 'PAGE_NOT_READY', 'PAGE_SCRIPT_ERROR'].includes(err.code)) failedPageReads++;
          const skipStatus = productInspectionSkip(err, { scheduled: scheduledAt !== null, failedPageReads, batchSize: items.length });
          if (skipStatus) {
            productSkipped = true;
            slot.currentItem = keyword;
            slot.status = skipStatus;
            remainingTarget = Math.max(0, remainingTarget - 1);
            emitSlots(slots);
            emitStatus({ phase: 'running', remainingTarget, totalTarget: items.length, completedSlots });
            const reason = err.code === 'TARGET_NOT_FOUND' ? `找不到目標商品「${keyword}」`
              : err.code === 'RELEASE_NOT_STARTED' ? `「${keyword}」尚未開賣且未啟用定時功能` : err.message;
            emitLog(`${reason}，已略過並繼續下一項。`, 'warn');
            break;
          }
          if (err.code === 'TERMINAL_PAGE') throw err;
          const canWaitForStock = isRetryableAvailabilityError(err);
          if (!canWaitForStock) throw new Error(`「${keyword}」商品頁核對中止：${err.message}`);
          retryAttempt += 1;
          const rateLimited = err.status === 429;
          if (rateLimited) rateLimitAttempt += 1;
          const delayMs = storeTraffic.spread(retryDelayMs(err, retryAttempt, rateLimitAttempt));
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
      const productKey = product.variantId ? 'variant:' + product.variantId : new URL(product.url).pathname;
      if (initialCart.mode === 'page' && product.variantId && initialCart.items.some(item => !item.variantId &&
          cartItemMatchesExpected(item, { title: product.title, productUrl: product.url }))) {
        throw new Error('購物車已有同名商品，但無法核對款式，未重複加購。');
      }
      const baselineQuantity = initialCart.items.reduce((sum, item) => {
        return cartItemMatchesExpected(item, { title: product.title, keyword, variantId: product.variantId, productUrl: product.url })
          ? sum + item.quantity : sum;
      }, 0);
      if (processedProducts.has(productKey)) {
        remainingTarget = Math.max(0, remainingTarget - 1);
        slot.status = '重複款式跳過';
        emitSlots(slots);
        emitStatus({ phase: 'running', remainingTarget, totalTarget: items.length, completedSlots });
        emitLog(`「${keyword}」對應已處理的同一商品款式，已略過並繼續下一項。`, 'warn');
        continue;
      }
      processedProducts.add(productKey);
      state.matched++; publish();
      const targetPlan = { title: product.title, keyword, variantId: String(product.variantId || ''), quantity: addQuantity, baselineQuantity, productUrl: product.url, consentKeys:product.notices.map(field=>field.key) };
      if (baselineQuantity > 0) {
        if (batchMode) {
          if (!product.variantId) throw new Error(`「${product.title}」購物車已有同名品項，但頁面款式編號無法確認；請先手動核對款式。`);
          batchPlans.push(targetPlan);
        } else {
          expectedCartItems.push(targetPlan);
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
      if (pocketStore) {
        const receipt = await submitPocketItem(targetPlan, generation);
        if (stopFlag) break;
        pocketSubmissions.push({ plan: targetPlan, receipt });
        if (receipt.signal) emitLog(`口袋商店：${receipt.signal}。`, 'success');
        if (receipt.error || !receipt.signal) emitLog(`${receipt.error || '尚未取得明確的加購回應'}，直接開啟購物車核對，不會重送。`, 'warn');
        if (receipt.terminal || !receipt.signal) break;
        continue;
      }
      let cartBefore;
      try { cartBefore = await readCartFeedback(); }
      catch (error) { throw new Error(`讀取加購前頁面狀態失敗：${String(error?.message || error).slice(0, 260)}`); }
      lastShop429 = null;
      let addResult;
      try { addResult = await clickAddToCart(addQuantity, () => markDispatched(generation, [targetPlan]), { expectedTitle: product.title, expectedUrl: product.url, expectedVariant: product.variantId, consentKeys:targetPlan.consentKeys }); }
      catch (error) { throw new Error(`執行商品頁加購按鈕失敗：${String(error?.message || error).slice(0, 260)}`); }
      if (!addResult.ok) throw new Error(`${addResult.reason}${addResult.available ? `（可選：${addResult.available.join(', ')}）` : ''}`);
      emitLog(`已送出「${product.title}」${addQuantity} 件（${addResult.submitMode}），等待頁面確認，不開啟購物車。`, 'info');
      let confirmed = await waitForCartResponse(product.title, cartBefore, 8000);
      if (stopFlag) break;
      if (!confirmed && initialCart.mode === 'ajax' && !runTerminal && !terminalPage(shopContents()?.getURL())) {
        confirmed = await confirmAddedQuantityFromCartApi(product, addQuantity, keyword);
      }
      await checkShopResponse();


      if (confirmed && isNaganoMarketHost(inputUrl.hostname) && initialCart.mode === 'ajax') {
        // The drawer may update optimistically. Keep the product document alive
        // while its own add handler finishes, then check the actual cart page.
        const deadline = Date.now() + 2500;
        let quantitySeen = 0;
        while (!stopFlag && !runTerminal && Date.now() < deadline) {
          const cart = await readCartSnapshot([], Math.max(1, deadline - Date.now())).catch(error => {
            if (error.code === 'CART_READ_TIMEOUT') return null;
            throw error;
          });
          quantitySeen = cartQuantityForExpected(cart?.items || [], targetPlan);
          if (quantitySeen >= addQuantity || !await waitWithStop(200)) break;
        }
        emitLog(`ナガノ：加購提示後，商品頁唯讀購物車查到指定款式 ${quantitySeen} 件；接著核對購物車頁。`, 'info');
      }
      expectedCartItems.push(targetPlan);
      if (!confirmed || runTerminal || terminalPage(shopContents()?.getURL())) {
        emitLog('加購已送出，停止後續點擊並核對購物車。', 'info');
        break;
      }
      slot.status = '已送出，待購物車核對';
      slot.latencyMs = Math.round(performance.now() - startedAt);
      emitSlots(slots);
      emitLog(`商店頁已確認「${product.title}」${addQuantity} 件送出；購物車視窗會在全部商品處理完後才開啟。`, 'success');
    }

    if (stopFlag && !['login','checkout'].includes(state.phase)) {
      slot.status = state.blocked ? '購物車隔離待核對' : '手動停止';
      emitSlots(slots);
    }

    const plansToAdd = batchPlans.filter((plan) => Number(plan.baselineQuantity) <= 0);
    if (batchMode && !stopFlag && plansToAdd.length > 0) {
      slot.status = '批次加入購物車';
      emitSlots(slots);
      lastShop429 = null;
      const batchResult = await addShopifyBatch(plansToAdd, generation);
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
      // This POST is the only cart write. The final cart check also handles
      // a stale Ajax snapshot without replaying the request.
    }

    if (!stopFlag && pocketStore) {
      if (terminalPage(shopContents().getURL()) !== 'checkout') {
        await navigateShop(new URL('/cart/', origin).href);
      }
      if (terminalPage(shopContents().getURL()) === 'checkout') {
        slot.status = '已開啟結帳頁';
        emitSlots(slots);
        emitLog('商店已導向結帳頁，流程已停止。', 'info');
        return;
      }
      const landed = new URL(shopContents().getURL());
      if (landed.origin !== origin || landed.pathname.replace(/\/$/, '') !== '/cart') throw new Error('商店未開啟購物車，請查看目前頁面。');
      const existing = expectedCartItems.filter(plan => plan.baselineQuantity > 0);
      const cart = await readCartPageSnapshot([...existing, ...pocketSubmissions.map(submission => submission.plan)]);
      if (existing.some(plan => cartQuantityForExpected(cart.items, plan) < requiredCartQuantity(plan)))
        throw new Error('購物車未能重新確認既有目標品項，停止前往結帳。');
      if (stopFlag) throw new Error('已手動停止購物車核對');
      for (const { plan, receipt } of pocketSubmissions) {
        const actual = pocketCart.matchingQuantity(cart.items, plan);
        if (receipt.error || actual < plan.quantity) throw new Error(`「${plan.title}」購物車核對：${actual} 件（本次要求 ${plan.quantity} 件）${receipt.error ? '；' + receipt.error : ''}。已停在購物車，不會重送`);
        const confirmedAdd = receipt.signal || (initialCart.mode !== 'unavailable' && actual > plan.baselineQuantity);
        emitLog(`購物車已核對「${plan.title}」×${actual}${confirmedAdd ? '' : '；僅確認現有數量，無法判斷本次增量'}。`, 'success');
        if (confirmedAdd) slot.addedItems.push(plan.title);
        completedSlots++;
        remainingTarget--;
      }
      slot.status = cart.itemCount ? '購物車已核對' : '沒有可結帳商品';
      emitSlots(slots);
      await verified(cart);
      const contents = shopContents();
      const id = await contents.mainFrame.executeJavaScript('(' + currentCartReference.toString() + ')()').catch(() => null);
      if (stopFlag || generation !== state.runId || contents !== shopContents() || contents.getURL() !== landed.href) return;
      if (id) pocketCheckoutCart = { run:generation, contents, id };
      await finishVerifiedCart((existing.length > 0 || pocketSubmissions.length > 0) && cart.itemCount > 0, slots, slot);
      return;
    }
    if (!stopFlag) {
      const cartUrl = await getShopCartUrl(origin);
      emitLog('正在開啟商店購物車核對 ' + (batchMode ? batchPlans.length : expectedCartItems.length) + ' 個目標款式。', 'info');
      await navigateShop(cartUrl);
      if (terminalPage(shopContents().getURL()) !== 'cart') {
        requireShoppingPage();
        throw new Error('未抵達可核對的購物車頁，已停止。');
      }
      const cart = await verifyCartItems(batchMode ? batchPlans : expectedCartItems);
      const verifiedAdds = batchMode ? plansToAdd : expectedCartItems.filter(plan => !plan.baselineQuantity);
      slot.addedItems.push(...verifiedAdds.map(plan => plan.title));
      remainingTarget -= verifiedAdds.length;
      completedSlots += verifiedAdds.length;
      slot.status = cart.itemCount ? '購物車已核對' : '沒有可結帳商品';
      emitSlots(slots);
      await verified(cart);
      await finishVerifiedCart((batchMode ? batchPlans : expectedCartItems).length > 0 && cart.itemCount > 0, slots, slot);
    }
  } catch (err) {
    if (['login','checkout'].includes(state.phase)) return;
    if (!stopFlag && err.code === 'TERMINAL_PAGE') {
      slot.status = err.terminal === 'cart' ? '已抵達購物車' : '已開啟結帳頁';
      emitSlots(slots);
      emitLog(err.message, 'info');
      return;
    }
    if (state.blocked) {
      slot.status = '購物車隔離待核對';
      emitSlots(slots);
      return;
    }
    const manuallyStopped = stopFlag || err.code === 'MANUAL_STOP';
    if (!manuallyStopped) state.phase = 'error';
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
      emitLog(`加購停止：${reason}${originalReason.length > maxReasonLength ? '…' : ''}。請依原因處理後再重試。`, 'error',
        `加購停止：${originalReason}。請依原因處理後再重試。`);
    }
  } finally {
    if (lease) {
      try { if (!disposed && !stopFlag) await lease.check(); } catch (error) { if (!stopFlag) emitLog(error.message, 'warn'); }
      lease.release(); lease = null;
    }
    releaseTraffic?.();
    pocketPreflight?.finish();
    pocketPreflight = undefined;
    if (state.blocked) state.phase = 'blocked';
    else if (state.atCheckout && terminalPage(shopContents()?.getURL()) === 'checkout' && state.phase !== 'login') state.phase = 'checkout';
    else if (state.pending.length && !['login','checkout'].includes(state.phase)) state.phase = 'pending';
    else if (stopFlag && !['login','checkout'].includes(state.phase)) state.phase = 'stopped';
    else if (state.phase === 'running') state.phase = 'idle';
    state.busy = false;
    isRunning = false;
    queueCheckoutAutofill();
    emitBrowserToolbarState();
    emitStatus({
      phase: 'idle',
      remainingTarget,
      totalTarget: items.length,
      completedSlots
    });
  }
});

return runtime;
}
