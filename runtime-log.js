'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { redactText } = require('./discord-error-reporter');

function safeMessage(message) {
  // Private checkout links, signed URLs and webhook tokens may include secrets
  // in the path as well as in the query. Keep only the origin and route family.
  const text = String(message).replace(/https?:\/\/[^\s「」；，。<>"]+/gi, raw => {
    try {
      const url = new URL(raw);
      const route = url.pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(cart\/(?:add|change|update|clear)\.js|cart(?:\.js)?|checkouts?|products|collections|search|account)(?:\/|$)/i);
      return url.origin + (route ? '/' + route[1] : '');
    } catch { return '[URL]'; }
  });
  return redactText(text);
}

function createRuntimeLog(directory) {
  const start = new Date();
  const localDate = new Date(start.getTime() - start.getTimezoneOffset() * 60000).toISOString().slice(0, -1);
  const file = path.join(directory, 'flow-' + localDate.replace(/:/g, '-') + '-' + process.pid + '.jsonl');
  let queue = Promise.resolve();
  let pending = 0;

  function write(event, date = new Date()) {
    let line;
    try {
      line = JSON.stringify({ time:date.toISOString(), localTime:date.toTimeString().slice(0, 8) + '.' +
        String(date.getMilliseconds()).padStart(3, '0'), ...event,
        ...(event.message === undefined ? {} : {message:safeMessage(event.message)}) }) + '\n';
    } catch {
      line = JSON.stringify({time:date.toISOString(), type:event.type, slotId:event.slotId,
        runId:event.runId, level:event.level, message:'無法安全記錄訊息內容'}) + '\n';
    }
    pending++;
    queue = queue.then(async () => {
      await fs.mkdir(directory, {recursive:true});
      await fs.appendFile(file, line, 'utf8');
    }).catch(error => {
      // start.bat captures stderr as a fallback. The next event retries the file.
      console.error('[流程紀錄寫入失敗]', error.code || 'IO', line.trimEnd());
    }).finally(() => { pending--; });
  }

  async function recentSlotLog(slotId) {
    if (!require('./slot-safety').SLOT_IDS.includes(slotId)) throw new Error('無效的紀錄槽位。');
    await queue;
    let entries;
    try { entries = await fs.readdir(directory, {withFileTypes:true}); }
    catch (error) { if (error.code === 'ENOENT') return {text:'', count:0}; throw error; }
    const names = entries.filter(entry => entry.isFile() &&
      /^flow-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}-\d+\.jsonl$/.test(entry.name))
      .map(entry => entry.name).sort().slice(-3);
    const rows = [];
    for (const name of names) {
      const handle = await fs.open(path.join(directory, name), 'r');
      try {
        const {size} = await handle.stat();
        const buffer = Buffer.alloc(Math.min(size, 256 * 1024));
        const offset = size - buffer.length;
        const {bytesRead} = await handle.read(buffer, 0, buffer.length, offset);
        const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
        if (offset) lines.shift(); // The tail can begin in the middle of a record.
        for (const line of lines) {
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          if (row?.slotId !== slotId || !Number.isSafeInteger(row.runId) ||
              !['run-start','log','status','slot-closed'].includes(row.type) ||
              typeof row.time !== 'string' || !Number.isFinite(Date.parse(row.time))) continue;
          const record = {source:name, time:new Date(row.time).toISOString(), slotId, runId:row.runId, type:row.type};
          for (const key of ['targetCount','quantity','remainingTarget','totalTarget','completedSlots']) {
            if (Number.isSafeInteger(row[key])) record[key] = row[key];
          }
          for (const key of ['phase','slotPhase','level']) {
            if (typeof row[key] === 'string' && /^[a-z-]{1,32}$/.test(row[key])) record[key] = row[key];
          }
          if (typeof row.message === 'string') record.message = safeMessage(row.message).slice(0, 2000);
          rows.push(JSON.stringify(record));
        }
      } finally { await handle.close(); }
    }
    const latest = rows.slice(-300);
    return {text:latest.length ? latest.join('\n') + '\n' : '', count:latest.length};
  }
  return { write, flush:() => queue, recentSlotLog, get pending() { return pending; } };
}

module.exports = { createRuntimeLog };
