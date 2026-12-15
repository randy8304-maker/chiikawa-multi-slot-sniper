'use strict';

(() => {
  const api = window.sniperAPI;
  if (!api?.slotState) return;
  // Other slots receive only the public detection result. Preserve any key being edited here.
  api.onAiSettings?.(showAiSummary);
  api.onAiProgress?.(message => { if (aiProbeBusy) aiSavedStatus.textContent = message; });
  const id = api.slotId;
  const el = name => document.getElementById(name);
  const phases = { idle: '○ 待命', running: '◉ 進行中', cart: '✓ 已入車', login: '! 待登入',
    manual: '! 待人工操作', captcha: '! 待過驗證', checkout: '◆ 結帳已停', stopped: '■ 手動停止',
    rechecking: '◉ 唯讀核對中', blocked: '! 隔離待核對', pending: '! 待重新核對', error: '! 流程異常' };
  const ids = ['A', 'B', 'C'];
  const prompt = document.createElement('dialog');
  prompt.id = 'orderPrompt';
  prompt.setAttribute('aria-labelledby', 'orderPromptTitle');
  prompt.innerHTML = `<form method="dialog">
    <h2 id="orderPromptTitle"></h2>
    <ul aria-label="將覆寫設定的槽位"></ul>
    <div class="prompt-actions">
      <button value="cancel" autofocus>取消</button>
      <button value="confirm">確認</button>
    </div>
  </form>`;
  document.body.append(prompt);
  window.orderPrompt = {
    cancel() { if (prompt.open) prompt.close('cancel'); },
    show(message, targetIds) {
      if (prompt.open) return Promise.resolve(false);
      prompt.querySelector('h2').textContent = message;
      prompt.querySelector('ul').replaceChildren(...targetIds.map(targetId => {
        const row = document.createElement('li');
        const slot = document.createElement('strong');
        slot.textContent = '槽位 ' + targetId;
        const detail = document.createElement('span');
        detail.textContent = '覆寫商店、網址、品名與件數';
        row.append(slot, detail);
        return row;
      }));
      prompt.returnValue = 'cancel';
      return new Promise(resolve => {
        prompt.addEventListener('close', () => resolve(prompt.returnValue === 'confirm'), {once:true});
        prompt.showModal();
      });
    }
  };
  el('mainLayout').insertAdjacentHTML('beforebegin', `<nav id="orderBar" aria-label="訂單槽位">
    <div id="orderTabs" role="tablist" aria-label="切換訂單"></div>
    <button data-order="add">＋ 新增槽位</button>
    <button data-order="copy" class="order-copy">複製設定至其他槽</button>
    <button data-order="startAll" class="start"><span aria-hidden="true">▶</span> 全部啟動</button>
    <button data-order="stopAll" class="stop"><span aria-hidden="true">■</span> 全部停止</button></nav>`);
  el('mainLayout').insertAdjacentHTML('afterend', `<footer id="ordersFooter"><span id="ordersSummary"></span>
    <span>F8／F9 本槽啟停 · F10 收合 · Shift+F8／F9 全部啟停</span></footer>`);
  el('urlBookmarks').insertAdjacentHTML('afterbegin', `<select id="orderStore" aria-label="選擇商店">
    <option value="">自訂網址</option><option value="https://chiikawamarket.jp/">吉伊卡哇本舖</option>
    <option value="https://chiikawa-pocket-goods-store.com/pre-registration/">吉伊卡哇口袋</option>
    <option value="https://chiikawamogumogu.shop/">もぐもぐ本舗</option><option value="https://nagano-market.jp/">ナガノマーケット</option></select>`);
  el('slotsGrid').insertAdjacentHTML('beforebegin', `<div id="orderNotice" hidden>
    <span role="status"></span><button type="button" data-order="recheck" hidden>唯讀重新核對</button>
  </div>`);
  const notice = el('orderNotice');
  const noticeText = notice.querySelector('span');
  const recheck = notice.querySelector('button');
  el('startBtn').firstChild.textContent = '啟動 ' + id + ' ';
  el('stopBtn').firstChild.textContent = '停止 ' + id + ' ';
  const cmd = (action, arg) => api.slotCommand(action, arg).catch(error => {
    noticeText.textContent = error.message;
    notice.hidden = false;
  });
  document.addEventListener('click', event => {
    const button = event.target.closest('button[data-order]');
    if (button) cmd(button.dataset.order, button.dataset.slot);
  });
  el('orderStore').onchange = () => {
    if (!el('orderStore').value) return el('siteUrl').focus();
    el('siteUrl').value = el('orderStore').value;
    el('siteUrl').dispatchEvent(new Event('input'));
  };
  function syncStore() {
    let host;
    try { host = new URL(el('siteUrl').value).hostname; } catch {}
    const option = [...el('orderStore').options].find(o => o.value && new URL(o.value).hostname === host);
    el('orderStore').value = option?.value || '';
  }
  el('siteUrl').addEventListener('input', syncStore);
  syncStore();

  function render({ slots }) {
    const self = slots.find(s => s.id === id);
    if (!self) return;
    const tabs = el('orderTabs');
    for (const s of slots) {
      let btn = tabs.querySelector('[data-order="select"][data-slot="' + s.id + '"]');
      if (!btn) {
        btn = document.createElement('button');
        btn.dataset.order = 'select'; btn.dataset.slot = s.id;
        btn.setAttribute('role', 'tab');
        const group = document.createElement('span');
        group.className = 'orderTab';
        group.dataset.slot = s.id;
        tabs.append(group);
        group.append(btn);
        if (s.id !== 'A') {
          const close = document.createElement('button');
          close.dataset.order = 'close'; close.dataset.slot = s.id;
          close.textContent = '×';
          close.title = '關閉槽位 ' + s.id + '（保留登入）';
          close.setAttribute('aria-label', close.title);
          group.append(close);
        }
      }
      btn.dataset.phase = s.phase;
      btn.textContent = '槽位 ' + s.id + (s.id === 'A' ? ' 本機' : '') + '　' + phases[s.phase];
      btn.setAttribute('aria-selected', String(id === s.id));
    }
    for (const group of tabs.querySelectorAll('.orderTab')) {
      if (!slots.some(s => s.id === group.dataset.slot)) group.remove();
    }
    const button = action => document.querySelector('[data-order="' + action + '"]');
    button('add').textContent = '＋ 新增槽位 ' + slots.length + '/3';
    button('add').disabled = slots.length === 3;
    el('orderStore').disabled = self.busy;
    const needsManual = self.phase === 'captcha' || self.phase === 'login';
    const message = [self.blocked, self.pending && '已送出／待重新核對',
      needsManual && '請在本槽商店視窗手動處理'].filter(Boolean).join('　');
    noticeText.textContent = message;
    recheck.hidden = self.busy || !(self.pending || self.blocked || self.phase === 'login');
    notice.hidden = !message && recheck.hidden;
    el('ordersSummary').textContent = ids.map(key => key + ' ' + (phases[slots.find(s => s.id === key)?.phase] || '未建立')).join('　');
  }
  const updateManualFill = toolbar => {
    document.querySelector('[data-order="fillCard"]').hidden = !toolbar.canManuallyFillCard;
  };
  api.onBrowserToolbarState(updateManualFill);
  api.getBrowserToolbarState().then(updateManualFill);
  api.onSlotState(render);
  api.slotState().then(render);
})();
