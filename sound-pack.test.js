'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createSoundPack, files } = require('./sound-pack');

const variants = {
  captcha: ['captcha_1.wav', 'captcha_2.wav', 'captcha_3.wav'],
  checkout: ['checkout_1.wav', 'checkout_2.wav', 'checkout_3.wav'],
  error: ['error_1.wav', 'error_2.wav', 'error_3.wav'],
  pre10: ['pre_10s_1.wav', 'pre_10s_2.wav', 'pre_10s_3.wav'],
  start: ['start_1.wav', 'start_2.wav', 'start_3.wav'],
  timer_set: ['timer_set_1.wav', 'timer_set_2.wav', 'timer_set_3.wav']
};

test('all six three-variant events map to present anime voice assets', () => {
  for (const [event, expected] of Object.entries(variants)) {
    assert.deepEqual(files[event], expected);
    for (const file of expected) assert.equal(fs.existsSync(path.join(__dirname, 'assets', 'sounds', 'anime', file)), true, `${file} is missing`);
  }
});

test('multi-variant events select randomly and avoid repeating the previous clip', () => {
  const played = [];
  class FakeAudio {
    constructor(src) { this.src = src; played.push(src.split('/').at(-1)); }
    addEventListener() {}
    pause() {}
    play() { return Promise.resolve(); }
  }
  const pack = createSoundPack({ AudioCtor: FakeAudio, storage: null, basePath: 'test/', enabled: true, rng: () => 0 });
  for (const event of Object.keys(variants)) {
    const start = played.length;
    assert.equal(pack.play(event), true);
    assert.equal(pack.play(event), true);
    assert.ok(variants[event].includes(played[start]));
    assert.ok(variants[event].includes(played[start + 1]));
    assert.notEqual(played[start], played[start + 1], `${event} repeated the same variant consecutively`);
  }
});

test('preview uses the randomized start variants', () => {
  const played = [];
  class FakeAudio {
    constructor(src) { this.src = src; played.push(src.split('/').at(-1)); }
    addEventListener() {}
    pause() {}
    play() { return Promise.resolve(); }
  }
  const samples = [0, 0.99, 0.99];
  const pack = createSoundPack({ AudioCtor: FakeAudio, storage: null, basePath: 'test/', enabled: true, rng: () => samples.shift() ?? 0.99 });
  for (let i = 0; i < 3; i++) assert.equal(pack.play('start'), true);
  assert.deepEqual(played, ['start_1.wav', 'start_3.wav', 'start_2.wav']);
  assert.ok(played.every((file) => variants.start.includes(file)));
});

test('countdown keeps exact second-to-clip mapping and rejects other seconds', () => {
  const played = [];
  class FakeAudio {
    constructor(src) { this.src = src; played.push(src.split('/').at(-1)); }
    addEventListener() {}
    pause() {}
    play() { return Promise.resolve(); }
  }
  const pack = createSoundPack({ AudioCtor: FakeAudio, storage: null, basePath: 'test/', enabled: true, rng: () => 0 });
  assert.equal(pack.countdown(10), true);
  for (const n of [5, 4, 3, 2, 1]) assert.equal(pack.countdown(n), true);
  assert.equal(pack.countdown(0), false);
  assert.equal(pack.countdown(6), false);
  assert.deepEqual(played, ['pre_10s_1.wav', 'count_5.wav', 'count_4.wav', 'count_3.wav', 'count_2.wav', 'count_1.wav']);
  assert.equal(files.count5, 'count_5.wav');
  for (const n of [1, 2, 3, 4, 5]) assert.equal(files[`count${n}`], `count_${n}.wav`);
});

test('new playback pauses and rewinds the previous clip; rejected play is swallowed', () => {
  const made = [];
  class FakeAudio {
    constructor(src) { this.src = src; this.currentTime = 2; this.paused = false; made.push(this); }
    addEventListener() {}
    pause() { this.paused = true; }
    play() { return Promise.reject(new Error('no audio device')); }
  }
  const pack = createSoundPack({ AudioCtor: FakeAudio, storage: null, basePath: 'test/', enabled: true, rng: () => 0 });
  assert.equal(pack.play('start'), true);
  const first = made.at(-1);
  pack.play('captcha');
  assert.equal(first.paused, true);
  assert.equal(first.currentTime, 0);
});

test('disabled or unavailable audio is a silent no-op and setting persists', () => {
  const values = new Map();
  const pack = createSoundPack({ AudioCtor: null, storage: { setItem: (k,v) => values.set(k,v) } });
  assert.equal(pack.play('start'), false);
  assert.equal(pack.setEnabled(true), true);
  assert.equal(values.get('chiikawa-sound-enabled'), '1');
  assert.equal(pack.play('start'), false);
  assert.equal(pack.setEnabled(false), false);
  assert.equal(values.get('chiikawa-sound-enabled'), '0');
});

test('volume is clamped, persisted and applied to loaded clips; asset paths target sounds/anime', () => {
  const saved = new Map(); const audio = [];
  class FakeAudio { constructor(src) { this.src = src; audio.push(this); } addEventListener() {} pause() {} play() { return Promise.resolve(); } }
  const pack = createSoundPack({ AudioCtor: FakeAudio, storage: { setItem: (k,v) => saved.set(k,v) }, enabled: true, basePath: 'file:///app/assets/sounds/anime/' });
  pack.setVolume(160); pack.play('start');
  assert.equal(pack.getVolume(), 100); assert.equal(saved.get('chiikawa-sound-volume'), '100');
  assert.ok(audio.some((clip) => /\/assets\/sounds\/anime\/start_[1-3]\.wav$/.test(clip.src) && clip.volume === 1));
  pack.setVolume(-5); assert.equal(pack.getVolume(), 0);
});

test('audio load errors notify renderer without throwing', () => {
  const notices = [];
  class BrokenAudio { constructor() { this.volume = 1; } addEventListener(_name, callback) { callback(); } pause() {} play() { return Promise.resolve(); } }
  const pack = createSoundPack({ AudioCtor: BrokenAudio, storage: null, enabled: true, onNotice: (message) => notices.push(message) });
  assert.doesNotThrow(() => pack.play('captcha'));
  assert.match(notices.join(' '), /音效檔載入失敗/);
});

test('checkout and login stops play once, survive idle and lower priority events, and respect mute', () => {
  const played = [];
  class Audio {
    constructor(src) { this.src = src; }
    play() { played.push(this); }
    pause() { this.stopped = true; }
  }
  const pack = createSoundPack({AudioCtor: Audio, storage: null});
  const checkout = [{status: '已開啟結帳頁'}];
  pack.onSlots(checkout);
  assert.equal(played.length, 0);
  pack.setEnabled(true);
  pack.beginRun();
  pack.onSlots(checkout);
  pack.onStatus({phase: 'idle'});
  pack.onSlots(checkout);
  pack.play('error');
  assert.equal(played.length, 1);
  assert.match(played[0].src, /checkout_[123]\.wav$/);
  assert.ok(!played[0].stopped);
  pack.setEnabled(false);
  assert.ok(played[0].stopped);
  pack.beginRun();
  pack.setEnabled(true);
  pack.onSlots([{status: '需要手動登入'}]);
  assert.match(played[1].src, /error_[123]\.wav$/);
});
