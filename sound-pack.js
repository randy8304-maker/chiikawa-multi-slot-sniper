'use strict';
(function (root) {
  const files = Object.freeze({
    pre10: Object.freeze(['pre_10s_1.wav', 'pre_10s_2.wav', 'pre_10s_3.wav']),
    count5: 'count_5.wav',
    count4: 'count_4.wav',
    count3: 'count_3.wav',
    count2: 'count_2.wav',
    count1: 'count_1.wav',
    start: Object.freeze(['start_1.wav', 'start_2.wav', 'start_3.wav']),
    timer_set: Object.freeze(['timer_set_1.wav', 'timer_set_2.wav', 'timer_set_3.wav']),
    error: Object.freeze(['error_1.wav', 'error_2.wav', 'error_3.wav']),
    captcha: Object.freeze(['captcha_1.wav', 'captcha_2.wav', 'captcha_3.wav']),
    checkout: Object.freeze(['checkout_1.wav', 'checkout_2.wav', 'checkout_3.wav'])
  });

  function createSoundPack({ AudioCtor = root.Audio, storage = root.localStorage, basePath = 'assets/sounds/anime/', enabled = false, volume = 0.8, rng = Math.random, onNotice = () => {} } = {}) {
    let on = enabled;
    let level = Math.max(0, Math.min(1, Number(volume) || 0));
    let current = null;
    let terminalCue = null;
    let protectedAudio = null;
    const pool = new Map();
    const reported = new Set();
    const lastByEvent = new Map();
    function notice(message) { try { onNotice(message); } catch (_) {} }
    function reportOnce(file, message) { if (reported.has(file)) return; reported.add(file); notice(message); }
    function choicesFor(name) {
      const entry = files[name];
      return Array.isArray(entry) ? entry : entry ? [entry] : [];
    }
    function chooseFile(name) {
      const choices = choicesFor(name);
      if (!choices.length) return '';
      const previous = lastByEvent.get(name);
      const candidates = choices.length > 1 ? choices.filter((file) => file !== previous) : choices;
      let sample = 0;
      try { sample = Number(rng()); } catch (_) {}
      const index = Math.min(candidates.length - 1, Math.max(0, Math.floor((Number.isFinite(sample) ? sample : 0) * candidates.length)));
      const file = candidates[index];
      lastByEvent.set(name, file);
      return file;
    }
    function getAudio(file) {
      if (!file || typeof AudioCtor !== 'function') return null;
      if (pool.has(file)) return pool.get(file);
      try {
        const audio = new AudioCtor(basePath + file);
        audio.preload = 'auto'; audio.volume = level;
        audio.addEventListener?.('error', () => reportOnce(file, `音效檔載入失敗：${file}`), { once: true });
        pool.set(file, audio); return audio;
      } catch (_) { reportOnce(file, `音效無法初始化：${file}`); return null; }
    }
    function preload() {
      if (!on) return;
      for (const entry of Object.values(files)) {
        for (const file of Array.isArray(entry) ? entry : [entry]) getAudio(file);
      }
    }
    function setEnabled(value) {
      on = Boolean(value);
      try { storage?.setItem('chiikawa-sound-enabled', on ? '1' : '0'); } catch (_) {}
      if (on) preload();
      else if (current) {
        protectedAudio = null;
        try { current.pause(); current.currentTime = 0; } catch (_) {}
        current = null;
      }
      return on;
    }
    function setVolume(value) { level = Math.max(0, Math.min(1, Number(value) / 100)); try { storage?.setItem('chiikawa-sound-volume', String(Math.round(level * 100))); } catch (_) {} for (const audio of pool.values()) audio.volume = level; return Math.round(level * 100); }
    function play(name, protect = false) {
      if (protectedAudio && !protectedAudio.ended && !protectedAudio.error) return false;
      protectedAudio = null;
      if (!on || !choicesFor(name).length) return false;
      if (typeof AudioCtor !== 'function') { notice('目前環境無法播放音效（音訊裝置或 Audio API 不可用）。'); return false; }
      const file = chooseFile(name);
      try {
        if (current) { current.pause(); current.currentTime = 0; }
        const audio = getAudio(file); if (!audio) return false;
        audio.volume = level; audio.currentTime = 0;
        current = audio;
        if (protect) protectedAudio = audio;
        const result = audio.play();
        if (result?.catch) result.catch((error) => { if (current !== audio) return; protectedAudio = null; if (error?.name === 'AbortError') return; notice(`音效播放遭瀏覽器或系統阻擋：${file}；請點「試聽」解除限制並檢查音量。`); });
        return true;
      } catch (_) { protectedAudio = null; notice(`音效播放失敗：${file}；請確認音檔與系統音量。`); return false; }
    }
    function countdown(seconds) { return seconds === 10 ? play('pre10') : seconds >= 1 && seconds <= 5 ? play(`count${seconds}`) : false; }
    function onStatus({ phase } = {}) { if (phase === 'waiting-captcha') play('captcha'); else if (phase === 'waiting-manual' || phase === 'error') play('error'); }
    function beginRun() { terminalCue = null; protectedAudio = null; }
    function onSlots(slots) {
      const cue = slots.some(s => s.status === '已開啟結帳頁') ? 'checkout'
        : slots.some(s => s.status === '需要手動登入') ? 'error' : null;
      if (!cue || terminalCue === cue) return;
      terminalCue = cue;
      play(cue, true);
    }
    return { play, countdown, onStatus, onSlots, beginRun, setEnabled, isEnabled: () => on, preload, setVolume, getVolume: () => Math.round(level * 100), basePath };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { createSoundPack, files };
  else root.SoundPack = { createSoundPack, files };
})(typeof window !== 'undefined' ? window : globalThis);
