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

  return { write, flush:() => queue, get pending() { return pending; } };
}

module.exports = { createRuntimeLog };
