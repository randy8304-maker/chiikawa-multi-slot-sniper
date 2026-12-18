'use strict';

const RETRYABLE_CODES = new Set([
  'TARGET_NOT_FOUND',
  'RELEASE_NOT_STARTED',
  'TITLE_NOT_READY',
  'BUTTON_NOT_READY',
  'PAGE_NOT_READY',
  'PAGE_SCRIPT_ERROR',
  'CART_READ_TIMEOUT'
]);

const TRANSIENT_NETWORK_ERROR = /ERR_(?:TIMED_OUT|CONNECTION_RESET|CONNECTION_CLOSED|CONNECTION_REFUSED|NAME_NOT_RESOLVED|INTERNET_DISCONNECTED)/i;
const SOLD_OUT_TEXT = /sold out|売り切れ|売切|品切れ|在庫切れ|在庫なし|售完|缺貨|完売/i;
const NOT_YET_RELEASED_TEXT = /販売開始前|販売開始まで(?:お待ち|待ち)|発売前|発売開始前|販売前|発売予定|尚未開賣|尚未開售|即將開賣|即將開售|未開放(?:購買|加購)|開賣前|coming soon|not yet available|available soon/i;

// The Mogu Mogu theme publishes this notice above the selected product's controls in JST.
function futureReleaseNotice(notice, now) {
  const match = String(notice).normalize('NFKC').match(/<\s*(\d{4})年\s*(\d{1,2})月\s*(\d{1,2})日\s*(午前|午後)?\s*(\d{1,2}):(\d{2})\s*発売\s*>/u);
  if (!match) return false;
  const [, year, month, day, period, hour, minute] = match;
  const h = Number(hour);
  if (h > (period ? 12 : 23) || +minute > 59) return false;
  const localHour = period ? h % 12 + (period === '午後' ? 12 : 0) : h;
  const local = new Date(Date.UTC(+year, +month - 1, +day, localHour, +minute));
  if (local.getUTCMonth() !== +month - 1 || local.getUTCDate() !== +day) return false;
  return now < local.getTime() - 9 * 60 * 60 * 1000;
}

function classifyProductAvailability({ isSoldOut = false, buttonText = '', stockText = '', pageText = '', releaseNotice = '' } = {}, now = Date.now()) {
  // Sold-out evidence must be scoped to this product's own button/form. The
  // wider page often contains sold-out sibling variants and must not skip an
  // available selected variant.
  if (isSoldOut || SOLD_OUT_TEXT.test(`${buttonText} ${stockText}`)) return 'sold-out';
  if (NOT_YET_RELEASED_TEXT.test(`${buttonText} ${pageText}`) || (releaseNotice && futureReleaseNotice(releaseNotice, now))) return 'not-yet-released';
  return 'available-or-unknown';
}

function isRetryableAvailabilityError(error) {
  if (!error || error.code === 'MANUAL_STOP' || error.code === 'LIMIT_REACHED' || error.code === 'SOLD_OUT') return false;
  if (Number(error.status) === 429 || RETRYABLE_CODES.has(error.code)) return true;
  return TRANSIENT_NETWORK_ERROR.test(String(error.message || ''));
}

function retryDelayMs(error, retryAttempt, rateLimitAttempt) {
  if (Number(error?.status) === 429) {
    const exponential = Math.min(300000, 30000 * (2 ** Math.max(0, Math.min(rateLimitAttempt - 1, 4))));
    return Math.max(Number(error.retryAfterMs) || 0, exponential);
  }
  return Math.min(10000, 2000 * (2 ** Math.max(0, Math.min(retryAttempt - 1, 4))));
}

function shouldReloadAfterRetry(error) {
  if (!error) return false;
  // A missing/disabled add button is usually a client-rendering race. Keep the
  // same product document alive so late DOM hydration and consent state persist.
  if (error.code === 'BUTTON_NOT_READY') return false;
  return Number(error.status) === 429 || RETRYABLE_CODES.has(error.code) || TRANSIENT_NETWORK_ERROR.test(String(error.message || ''));
}

function verificationPollDelayMs(attempt) {
  // The first cart read is immediate; if Shopify has not committed the cart
  // yet, do one short follow-up and then stay at 250 ms before backing off.
  // This keeps normal purchases responsive without creating a tight request loop.
  if (attempt <= 1) return 175;
  if (attempt <= 4) return 250;
  return Math.min(1500, 500 * (2 ** Math.min(attempt - 5, 2)));
}

const { setTimeout: delay } = require('node:timers/promises');

function storeTrafficSettings(env = process.env) {
  const integer = (key, fallback, min, max) => {
    const raw = env[key];
    const value = Number(raw);
    return raw?.trim() && Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;
  };
  return {
    limit: integer('HARRISON_STORE_CONCURRENCY', 2, 1, 5),
    gap: integer('HARRISON_STORE_GAP_MS', 650, 200, 5000),
    jitter: integer('HARRISON_STORE_JITTER_MS', 350, 0, 2000)
  };
}

function createStoreTraffic(settings = storeTrafficSettings(), random = Math.random) {
  const stores = new Map();
  const spread = milliseconds => milliseconds + Math.floor(random() * (settings.jitter + 1));

  async function enter(key, signal, onWait) {
    signal.throwIfAborted();
    const store = stores.get(key) || { active:0, next:0, pending:[] };
    stores.set(key, store);
    const ticket = {};
    store.pending.push(ticket);
    let notified = false;
    try {
      while (true) {
        signal.throwIfAborted();
        const wait = store.next - Date.now();
        if (store.pending[0] === ticket && store.active < settings.limit && wait <= 0) {
          store.active++;
          store.next = Date.now() + spread(settings.gap);
          let released = false;
          return () => {
            if (released) return;
            released = true;
            store.active--;
          };
        }
        if (!notified) {
          notified = true;
          onWait?.();
        }
        await delay(wait > 0 ? Math.min(wait, 100) : 100, undefined, {signal});
      }
    } finally {
      store.pending.splice(store.pending.indexOf(ticket), 1);
    }
  }

  return { settings, enter, spread };
}

module.exports = { classifyProductAvailability, isRetryableAvailabilityError, retryDelayMs, shouldReloadAfterRetry, verificationPollDelayMs, storeTrafficSettings, createStoreTraffic };
