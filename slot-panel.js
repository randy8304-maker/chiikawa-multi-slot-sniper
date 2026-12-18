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
    show(message, targetIds, mode) {
      if (prompt.open) return Promise.resolve(false);
      prompt.querySelector('h2').textContent = message;
      prompt.querySelector('ul').setAttribute('aria-label', mode ? '購物車明細' : '將覆寫設定的槽位');
      prompt.querySelector('[value=cancel]').hidden = mode === 'result';
      prompt.querySelector('[value=confirm]').textContent = mode === 'result' ? '知道了' : mode === 'navigate' ? '返回購物車' : mode === 'clear' ? '確認清空' : '確認';
      prompt.dataset.mode = mode || 'copy';
      prompt.querySelector('ul').replaceChildren(...targetIds.map(targetId => {
        const row = document.createElement('li');
        const slot = document.createElement('strong');
        slot.textContent = '槽位 ' + (targetId.id || targetId);
        const detail = document.createElement('span');
        detail.textContent = targetId.detail || '覆寫商店、網址、品名與件數';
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
    <button data-order="stopSlot" class="stop" hidden>停止 <kbd>F9</kbd></button>
    <button data-order="dock" hidden>↙ 併回主視窗</button>
    <button data-order="add">＋ 新增槽位</button>
    <button data-order="copy" class="order-copy">複製設定至其他槽</button>
    <button data-order="startAll" class="start"><span aria-hidden="true">▶</span> 全部啟動</button>
    <button data-order="stopAll" class="stop"><span aria-hidden="true">■</span> 全部停止</button>
    <button data-order="clearAll" class="order-copy" title="先核對各槽商店與件數，確認後才清空">清空所有槽位購物車</button><small id="orderTraffic"></small></nav>`);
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
    if (button?.dataset.order === 'stopSlot') api.stop();
    else if (button) cmd(button.dataset.order, button.dataset.slot);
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

  const strip = el('orderBar');
  strip.insertAdjacentHTML('beforeend', '<div id="checkoutCardStatus" hidden><span role="status"></span></div>');
  const checkoutCardStatus = el('checkoutCardStatus');
  strip.insertAdjacentHTML('beforeend', '<div id="detachedCardTools" hidden></div>');
  const cardTools = el('detachedCardTools');
  const cardElements = [el('cardSettingsBtn'),el('cardPopover')].map(node =>
    ({node, home:node.parentElement, next:node.nextElementSibling}));
  function placeCardSettings(detached) {
    cardTools.hidden = !detached;
    for (const {node,home,next} of cardElements) {
      if (detached && node.parentElement !== cardTools) cardTools.append(node);
      else if (!detached && node.parentElement === cardTools) home.insertBefore(node,next);
    }
  }

  window.orderDockHint = (active, arrived) => {
    strip.classList.toggle('dock-target', active);
    if (arrived && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      strip.animate([{opacity:.72, transform:'scale(.986)'}, {opacity:1, transform:'scale(1)'}],
        {duration:150, easing:'ease-out'});
    }
  };
  let drag;
  strip.addEventListener('pointerdown', event => {
    const tab = event.target.closest('[role=tab]');
    if (event.button || !tab || tab.dataset.slot === 'A' || tab.dataset.floating === 'other') return;
    tab.setPointerCapture(event.pointerId);
    drag = {tab, pointer:event.pointerId, id:tab.dataset.slot, runId:Number(tab.dataset.runId),
      floating:tab.dataset.floating === 'self', x:event.clientX, y:event.clientY, last:0};
  });
  const point = (gesture, event) => ({id:gesture.id, runId:gesture.runId, clientX:event.clientX, clientY:event.clientY});
  document.addEventListener('pointermove', event => {
    if (!drag || drag.pointer !== event.pointerId) return;
    if (!drag.started) {
      const rect = strip.getBoundingClientRect();
      const outside = event.clientY < rect.top - 10 || event.clientY > rect.bottom + 10 ||
        event.clientX < 0 || event.clientX >= innerWidth;
      if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 10 || (!drag.floating && !outside)) return;
      drag.started = true;
      drag.tab.classList.add('dragging');
      cmd('dragBegin', point(drag, event));
    } else if (performance.now() - drag.last >= 16) {
      drag.last = performance.now();
      cmd('dragMove', point(drag, event));
    }
  });
  function endDrag(event) {
    if (!drag || drag.pointer !== event.pointerId ||
        (event.type === 'lostpointercapture' && drag.tab !== event.target)) return;
    const gesture = drag;
    drag = null;
    if (!gesture.started) return;
    gesture.tab.classList.remove('dragging');
    const suppress = click => click.stopImmediatePropagation();
    gesture.tab.addEventListener('click', suppress, {once:true});
    setTimeout(() => gesture.tab.removeEventListener('click', suppress), 0);
    const rect = strip.getBoundingClientRect();
    const returned = !gesture.floating && event.clientY >= rect.top && event.clientY <= rect.bottom &&
      event.clientX >= 0 && event.clientX < innerWidth;
    cmd(event.type === 'pointerup' && !returned ? 'dragEnd' : 'dragCancel', point(gesture, event));
  }
  for (const event of ['pointerup','pointercancel','lostpointercapture']) document.addEventListener(event, endDrag);

  function render({ slots, ids, traffic, clearing }) {
    const self = slots.find(s => s.id === id);
    if (!self) return;
    document.body.classList.toggle('slot-detached', self.detached);
    placeCardSettings(self.detached);
    el('orderTraffic').textContent = '同站最多 ' + traffic.limit + ' 槽';
    el('orderTraffic').title = '同站啟動間隔至少 ' + traffic.gap + ' ms，另加 0–' + traffic.jitter + ' ms 隨機間隔';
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
        tabs.insertBefore(group, [...tabs.children].find(other => other.dataset.slot > s.id) || null);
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
      btn.parentElement.hidden = self.detached && s !== self;
      btn.dataset.runId = s.runId;
      btn.dataset.floating = s.detached ? s === self ? 'self' : 'other' : '';
      btn.title = s.id === 'A' ? '固定於主視窗' : !s.detached ? '拖出分頁列，獨立操作' :
        s === self ? '拖回主視窗分頁列即可併回' : '切換到獨立視窗';
      btn.dataset.phase = s.phase;
      btn.textContent = '槽位 ' + s.id + (s.id === 'A' ? ' 本機' : s.detached ? ' ↗' : '') + '　' + phases[s.phase];
      btn.setAttribute('aria-selected', String(id === s.id));
    }
    for (const group of tabs.querySelectorAll('.orderTab')) {
      if (!slots.some(s => s.id === group.dataset.slot)) group.remove();
    }
    const button = action => document.querySelector('[data-order="' + action + '"]');
    button('add').textContent = '＋ 新增槽位 ' + slots.length + '/' + ids.length;
    button('add').hidden = self.detached;
    button('dock').hidden = !self.detached;
    button('stopSlot').hidden = !self.detached;
    button('stopSlot').disabled = !self.busy;
    button('add').disabled = clearing || slots.length >= ids.length;
    for (const name of ['clearAll','copy','startAll']) button(name).disabled = clearing;
    button('clearAll').textContent = clearing ? '核對購物車中…' : '清空所有槽位購物車';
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
    const route = toolbar.checkoutCardRoute;
    checkoutCardStatus.hidden = !route;
    checkoutCardStatus.firstElementChild.textContent = route === 'shop-pay' ? '已進入 Shop Pay 結帳' : '商店結帳';
  };
  api.onBrowserToolbarState(updateManualFill);
  api.getBrowserToolbarState().then(updateManualFill);
  api.onSlotState(render);
  api.slotState().then(render);
})();
