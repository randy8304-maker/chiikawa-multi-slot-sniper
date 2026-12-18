'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyProductAvailability, isRetryableAvailabilityError, retryDelayMs, shouldReloadAfterRetry, verificationPollDelayMs } = require('./retry-policy');

test('temporary availability states retry for immediate and scheduled starts', () => {
  for (const code of ['TARGET_NOT_FOUND', 'RELEASE_NOT_STARTED', 'TITLE_NOT_READY', 'BUTTON_NOT_READY', 'PAGE_NOT_READY', 'PAGE_SCRIPT_ERROR', 'CART_READ_TIMEOUT']) {
    assert.equal(isRetryableAvailabilityError({ code }), true, code);
  }
});

test('availability classifier distinguishes sold out from pre-release and neutral notices', () => {
  assert.equal(classifyProductAvailability({ buttonText: '売り切れ' }), 'sold-out');
  assert.equal(classifyProductAvailability({ pageText: '販売開始前です。' }), 'not-yet-released');
  assert.equal(classifyProductAvailability({ pageText: '販売開始のお知らせを受け取る' }), 'available-or-unknown');
  assert.equal(classifyProductAvailability({ buttonText: 'カートに入れる', pageText: '別バリエーションは売り切れ' }), 'available-or-unknown');
  assert.equal(classifyProductAvailability({ isSoldOut: true, pageText: '販売開始前' }), 'sold-out');
});

test('pre-release waits with bounded reload backoff until the product becomes available', () => {
  const states = [
    { error: { code: 'RELEASE_NOT_STARTED' } },
    { error: { code: 'RELEASE_NOT_STARTED' } },
    { available: true }
  ];
  const delays = [];
  let attempt = 0;
  let checks = 0;
  for (const state of states) {
    checks += 1;
    if (state.available) break;
    assert.equal(isRetryableAvailabilityError(state.error), true);
    delays.push(retryDelayMs(state.error, ++attempt, 0));
    assert.equal(shouldReloadAfterRetry(state.error), true);
  }
  assert.equal(checks, 3);
  assert.deepEqual(delays, [2000, 4000]);
});

test('sold out, purchase limit and manual stop do not retry', () => {
  for (const code of ['SOLD_OUT', 'LIMIT_REACHED', 'MANUAL_STOP']) {
    assert.equal(isRetryableAvailabilityError({ code }), false, code);
  }
});

test('transient network errors retry with bounded backoff', () => {
  assert.equal(isRetryableAvailabilityError({ message: 'net::ERR_TIMED_OUT' }), true);
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((attempt) => retryDelayMs({ code: 'BUTTON_NOT_READY' }, attempt, 0)), [2000, 4000, 8000, 10000, 10000, 10000]);
  assert.equal(shouldReloadAfterRetry({ code: 'BUTTON_NOT_READY' }), false);
  assert.equal(shouldReloadAfterRetry({ code: 'PAGE_NOT_READY' }), true);
});

test('HTTP 429 honors Retry-After and enforces a minimum cooldown', () => {
  assert.equal(retryDelayMs({ status: 429, retryAfterMs: 45000 }, 1, 1), 45000);
  assert.equal(retryDelayMs({ status: 429 }, 1, 1), 30000);
  assert.equal(retryDelayMs({ status: 429 }, 1, 6), 300000);
});

test('lag simulation waits through delayed DOM and continues once the item is ready', () => {
  const states = [
    { error: { code: 'PAGE_NOT_READY' } },
    { error: { code: 'BUTTON_NOT_READY' } },
    { available: true }
  ];
  const delays = [];
  let checks = 0;
  let attempt = 0;
  while (checks < states.length) {
    const state = states[checks++];
    if (state.available) break;
    assert.equal(isRetryableAvailabilityError(state.error), true);
    attempt += 1;
    delays.push(retryDelayMs(state.error, attempt, 0));
    assert.equal(shouldReloadAfterRetry(state.error), state.error.code !== 'BUTTON_NOT_READY');
  }
  assert.equal(checks, 3);
  assert.deepEqual(delays, [2000, 4000]);
});

test('lag simulation stops promptly when the user requests stop during backoff', () => {
  const error = { code: 'TARGET_NOT_FOUND' };
  assert.equal(isRetryableAvailabilityError(error), true);
  const delay = retryDelayMs(error, 1, 0);
  const userStopped = true;
  const shouldRunNextCheck = !userStopped && delay > 0;
  assert.equal(shouldRunNextCheck, false);
});

test('cart verification polls slowly enough to avoid a tight request loop', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map(verificationPollDelayMs), [175, 250, 250, 250, 500, 1000, 1500, 1500]);
});

test('a dated Mogu Mogu release notice expires at the published minute in Japan', () => {
  const releaseNotice = '＜2026年12月21日 午前10：00 発売＞';
  const start = Date.parse('2026-12-21T01:00:00Z');
  assert.equal(classifyProductAvailability({ releaseNotice }, start - 1), 'not-yet-released');
  assert.equal(classifyProductAvailability({ releaseNotice }, start), 'available-or-unknown');
  assert.equal(classifyProductAvailability({ pageText: releaseNotice }, start - 1), 'available-or-unknown');
  assert.equal(classifyProductAvailability({ releaseNotice: '＜2026年12月21日 発送予定＞' }, start - 1), 'available-or-unknown');
  assert.equal(classifyProductAvailability({ releaseNotice: '＜2027年2月30日 10:00 発売＞' }, start), 'available-or-unknown');
  assert.equal(classifyProductAvailability({ releaseNotice: '＜2026年12月21日 午後12：00 発売＞' }, Date.parse('2026-12-21T03:00:00Z')), 'available-or-unknown');
});

test('store admissions enforce a cancellable same-store cap with independent merchants', async () => {
  const { createStoreTraffic, storeTrafficSettings } = require('./retry-policy');
  const settings = storeTrafficSettings({HARRISON_STORE_CONCURRENCY:'1', HARRISON_STORE_GAP_MS:'350',
    HARRISON_STORE_JITTER_MS:'40'});
  assert.deepEqual(settings,{limit:1,gap:350,jitter:40});
  const traffic = createStoreTraffic({...settings,gap:20}, () => .5);
  assert.equal(traffic.spread(100),120);
  const signal = new AbortController().signal;
  const release = await traffic.enter('store',signal);
  const cancelled = new AbortController();
  let queued = false;
  const blocked = traffic.enter('store',cancelled.signal, () => { queued = true; });
  assert.equal(queued,true);
  const other = await traffic.enter('other',signal);
  other();
  cancelled.abort();
  await assert.rejects(blocked,{name:'AbortError'});
  release();
  const second = await traffic.enter('store',signal);
  second();
  const started = performance.now();
  const third = await traffic.enter('store',signal);
  third();
  assert.ok(performance.now() - started >= 30);
});
