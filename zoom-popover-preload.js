const { ipcRenderer } = require('electron');

window.addEventListener('DOMContentLoaded', () => {
  const panel = document.querySelector('[role=group]');
  const value = panel.querySelector('output');
  let revision;
  let idleTimer;
  let fadeTimer;
  function cancelTimers() {
    clearTimeout(idleTimer);
    clearTimeout(fadeTimer);
    panel.classList.remove('fading');
  }
  function scheduleHide() {
    cancelTimers();
    if (panel.matches(':hover')) return;
    idleTimer = setTimeout(() => {
      if (panel.matches(':hover')) return;
      panel.classList.add('fading');
      fadeTimer = setTimeout(() => ipcRenderer.send('zoom:dismiss', null, revision), 140);
    }, 2700);
  }
  ipcRenderer.on('zoom:show', (_event, factor, version) => {
    revision = version;
    value.textContent = Math.round(factor * 100) + '%';
    scheduleHide();
  });
  panel.addEventListener('pointerenter', cancelTimers);
  panel.addEventListener('pointerleave', scheduleHide);
  panel.addEventListener('click', event => {
    const action = event.target.closest('button')?.dataset.action;
    if (action) ipcRenderer.send('zoom:action', action);
  });
  panel.addEventListener('wheel', event => {
    if (!(event.ctrlKey || event.metaKey) || !event.deltaY) return;
    event.preventDefault();
    ipcRenderer.send('zoom:action', event.deltaY < 0 ? 'in' : 'out');
  }, { passive:false });
});
