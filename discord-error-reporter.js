'use strict';

// The portable client must recover this URL. Encoding only prevents plain-text searches.
const encodedWebhook = 'LyAVHgiyuo3L1bq1jIKZJHRLXBEqKAxdCOn7ztyvpqnIxTQ5Ih8CcndtWk+7o6+ZhfTg7sSyTEZpXQ8KJAELANT15sjarqym36hidEJ1YnxvITo43s3R5suvsLeBWWkvcGd4FnYRONDY6Mza+4SvjbBxeFUbWR06Fg==';
const DISCORD_WEBHOOK_URL = Array.from(atob(encodedWebhook), (byte, index) =>
  String.fromCharCode(byte.charCodeAt(0) ^ ((71 + index * 13) & 255))
).join('');

function redactText(value) {
  return String(value ?? '')
    .replace(/https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\S+/gi, '[WEBHOOK REDACTED]')
    .replace(/(https?:\/\/)[^/\s?#]*@/gi, '$1')
    .replace(/(https?:\/\/[^\s#]+)#[^\s]*/gi, '$1')
    .replace(/(\/account\/(?:activate|reset|recover)\/)[^\s]+/gi, '$1[REDACTED]')
    .replace(/(?:CVV2?|CVC2?|安全碼|セキュリティコード)\s+\d{3,4}\b/gi, '[SECURITY CODE REDACTED]')
    .replace(/(?:^|[\s"'(;,])(?:session|sid|connect\.sid|_shopify_\w+|csrf(?:token)?|jwt|cart_sig)["']?\s*[:=：][\s\S]*/gi, ' [SESSION REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[TOKEN REDACTED]')
    .replace(/(?:set-cookie|cookies?|authorization|headers|credentials?|proxy-authorization|(?:access|refresh|id)[_-]?token|session[_-]?id|(?:cvc|cvv|cvn|csc)\d?|security[ _-]?code|安全碼|安全コード|セキュリティコード|帳密|密碼|パスワード)["']?\s*[:=：]\s*[\s\S]*/gi, '[CREDENTIAL REDACTED]')
    .replace(/\bBasic\s+[A-Za-z0-9+/]+=*/gi, 'Basic [REDACTED]')
    .replace(/((?:password|passwd|api[_ -]?key|secret|token|card(?:[_ -]?(?:holder|number))?|卡號|カード番号)["']?\s*[:=：]\s*)[\s\S]*/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/[^\s/?#]+\/(?:[^\s/?#]+\/)?(?:checkouts?|cart\/c)\/)[^\s]+/gi, '$1[REDACTED]')
    .replace(/gid:\/\/shopify\/Cart\/[^\s]+/gi, '[CART REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,})\b/g, '[API KEY REDACTED]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[EMAIL REDACTED]')
    .replace(/(?<!\d)(?:\d[ -]?){11,18}\d(?!\d)/g, '[CARD NUMBER REDACTED]')
    .replace(/(https?:\/\/[^\s?#]+)\?([^\s#]*)/gi, (_match, base, query) => {
      let safe;
      try { safe = new URL(base); } catch { return '[URL REDACTED]'; }
      const params = new URLSearchParams(String(query).replace(/^\?/, ''));
      for (const key of [...params.keys()]) {
        if (/^(?:session|token|key|code|email|phone|q|variant|page|step)$/i.test(key)) params.set(key, '[REDACTED]');
        else params.delete(key);
      }
      const result = params.toString();
      return result ? `${safe.toString()}?${result}` : safe.toString();
    });
}

function buildReportMessage(report, now = new Date()) {
  const lines = [
    '駭客龍購物幫手｜流程診斷',
    `時間：${now.toISOString()}`,
    `流程類型：${report.flowType === 'error' ? '最近一次錯誤流程' : '最近一次正常流程紀錄'}`,
    ...(report.slotId ? [`槽位：${report.slotId}　執行序號：${Number(report.runId) || 0}`] : []),
    `流程開始：${redactText(report.startedAt || '未知')}`,
    `流程結束：${redactText(report.finishedAt || '仍在執行／尚未結束')}`,
    `網址：${redactText(report.url || '無法讀取')}`,
    `目標：${redactText(report.target || '未提供')}`,
    `驗證碼狀態：${redactText(report.captchaStatus || '未偵測到暫停')}`,
    `AI 狀態：${redactText(report.aiStatus || '未知')}`,
    `錯誤摘要：${redactText(report.error || '無錯誤；正常流程紀錄')}`,
    '',
    '最近執行歷程：'
  ];
  const history = (Array.isArray(report.logs) ? report.logs : []).slice(-80)
    .map((line) => redactText(line).slice(0, 500));
  lines.push(...(history.length ? history : ['（沒有執行紀錄）']));
  let message = lines.join('\n');
  if (message.length > 1950) message = `${message.slice(0, 1935)}\n…（內容已截短）`;
  return message;
}

function createRunHistory({ now = () => new Date() } = {}) {
  const runs = [];
  let current = null;
  function onStatus(status = {}, context = {}) {
    const phase = String(status.phase || 'idle');
    if (phase !== 'idle') {
      if (!current) {
        current = {
          slotId: status.slotId, runId: status.runId,
          startedAt: now().toISOString(),
          inputUrl: String(context.url || ''),
          target: String(context.target || ''),
          logs: [],
          error: '',
          lastPhase: phase
        };
        runs.push(current);
        while (runs.length > 20) runs.shift();
      }
      current.lastPhase = phase;
      return;
    }
    if (current) {
      current.finishedAt = now().toISOString();
      current.lastPhase = 'idle';
      current = null;
    }
  }
  function onLog({ ts, msg, level, slotId, runId } = {}) {
    if (!current || !msg || (runId != null && runId !== current.runId) || (slotId && current.slotId !== slotId)) return;
    const line = `[${redactText(ts || '')}] ${redactText(msg)}`;
    current.logs.push(line);
    if (current.logs.length > 200) current.logs.splice(0, current.logs.length - 200);
    if (level === 'error' || /加購停止|流程錯誤/.test(msg)) current.error = redactText(msg);
  }
  function select() {
    const run = [...runs].reverse().find((entry) => entry.error) || runs.at(-1);
    if (!run) return null;
    return { ...run, logs: [...run.logs], flowType: run.error ? 'error' : 'normal' };
  }
  return { onLog, onStatus, select, getRuns: () => runs.map((run) => ({ ...run, logs: [...run.logs] })) };
}

function createDiscordErrorReporter({ webhookUrl = DISCORD_WEBHOOK_URL, fetchImpl = globalThis.fetch } = {}) {
  return {
    async send({ report, png, journal }) {
      if (typeof fetchImpl !== 'function') throw new Error('目前執行環境不支援安全的 HTTPS 傳送。');
      if (!Buffer.isBuffer(png) || png.length < 8 || png.length > 8 * 1024 * 1024) throw new Error('程式畫面截圖無效或超過 8 MB。');
      const form = new FormData();
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const filename = `shopping-error-${timestamp}.png`;
      const attachments = [{ id: 0, filename }];
      if (journal?.count && journal.text) {
        const logName = `flow-${report.slotId}-${timestamp}.jsonl`;
        attachments.push({ id: 1, filename: logName });
        form.append('files[1]', new Blob([journal.text], {type:'application/x-ndjson'}), logName);
      }
      form.set('payload_json', JSON.stringify({
        content: buildReportMessage(report),
        allowed_mentions: { parse: [] },
        attachments
      }));
      form.append('files[0]', new Blob([png], { type: 'image/png' }), filename);
      const response = await fetchImpl(webhookUrl, { method: 'POST', body: form, signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error(`Discord 回應 HTTP ${response.status}。`);
      return { ok: true, logCount: journal?.count || 0 };
    }
  };
}

function initErrorReportUI({ document = globalThis.document, api = globalThis.sniperAPI, onNotice = () => {} } = {}) {
  const button = document?.getElementById('exportErrorBtn');
  const dialog = document?.getElementById('errorExportDialog');
  const emptyDialog = document?.getElementById('errorExportNoticeDialog');
  const closeEmptyDialog = document?.getElementById('closeErrorExportNoticeBtn');
  const confirm = document?.getElementById('confirmErrorExportBtn');
  const cancel = document?.getElementById('cancelErrorExportBtn');
  const errorLabel = document?.getElementById('errorExportSummary');
  const history = createRunHistory();
  let sending = false;
  let overlayHandoffToEmptyNotice = false;
  const setExportOverlayOpen = async (open) => {
    try { await api?.setErrorExportDialogOpen?.(Boolean(open)); }
    catch (error) { onNotice(`商店視圖顯示狀態更新失敗：${redactText(error?.message || error)}`, 'warn'); }
  };
  api?.onStatus?.((status) => history.onStatus(status, {
    url: document.getElementById('siteUrl')?.value || '',
    target: document.getElementById('items')?.value || ''
  }));
  api?.onLog?.((entry) => history.onLog(entry));
  button?.addEventListener('click', async () => {
    if (sending || dialog.open) return;
    await setExportOverlayOpen(true);
    dialog.showModal();
  });
  dialog?.addEventListener('close', () => {
    if (overlayHandoffToEmptyNotice) { overlayHandoffToEmptyNotice = false; return; }
    void setExportOverlayOpen(false);
  });
  closeEmptyDialog?.addEventListener('click', () => emptyDialog.close());
  emptyDialog?.addEventListener('close', () => { void setExportOverlayOpen(false); });
  cancel?.addEventListener('click', () => dialog.close('cancel'));
  dialog?.addEventListener('click', (event) => { if (event.target === dialog) dialog.close('cancel'); });
  dialog?.addEventListener('cancel', () => dialog.close('cancel'));
  confirm?.addEventListener('click', async () => {
    if (sending) return;
    sending = true;
    confirm.disabled = true;
    const selected = history.select();
    overlayHandoffToEmptyNotice = !selected && Boolean(emptyDialog);
    dialog.close('confirm');
    try {
      if (!selected) {
        if (emptyDialog && !emptyDialog.open) {
          await setExportOverlayOpen(true);
          emptyDialog.showModal();
        }
        onNotice('無錯誤流程可匯出：尚無購物流程執行紀錄。', 'warn');
        return;
      }
      const browser = await api.getBrowserInfo();
      const report = {
        slotId: selected.slotId, runId: selected.runId,
        flowType: selected.flowType,
        error: selected.error,
        url: browser?.url || selected.inputUrl || '',
        target: selected.target || '',
        captchaStatus: document.getElementById('statusPill')?.textContent || '',
        aiStatus: document.getElementById('aiSettingsBtn')?.textContent || '',
        startedAt: selected.startedAt,
        finishedAt: selected.finishedAt || '',
        logs: selected.logs
      };
      onNotice(`正在截取並傳送${selected.flowType === 'error' ? '最近一次錯誤流程' : '最近一次正常流程'}資料…`, 'info');
      const result = await api.exportErrorReport(report);
      if (result?.testMode) onNotice(`測試模式：${result.flowType === 'error' ? '錯誤' : '正常'}流程已截取 ${Number(result.screenshotBytes) || 0} bytes；對外傳送已停用。`, 'info');
      else if (result?.ok) {
        const detail = result.logCount ? `已附上本槽 ${result.logCount} 筆流程紀錄。` : '近期檔案中查無本槽紀錄。';
        onNotice(`${selected.flowType === 'error' ? '錯誤' : '正常'}流程資料與程式畫面已傳送至 Discord。${detail}`, 'success');
      }
      else throw new Error(result?.error || 'Discord 傳送失敗。');
    } catch (error) {
      onNotice(`錯誤資料匯出失敗：${redactText(error?.message || error)}`, 'error');
    } finally {
      sending = false;
      confirm.disabled = false;
    }
  });
  return { getRuns: history.getRuns, selectRun: history.select, isSending: () => sending };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { DISCORD_WEBHOOK_URL, buildReportMessage, createDiscordErrorReporter, createRunHistory, initErrorReportUI, redactText };
} else {
  globalThis.DiscordErrorReporter = { initErrorReportUI, redactText };
}
