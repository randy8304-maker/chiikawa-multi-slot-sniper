const { WebContentsView } = require('electron');
const path = require('node:path');

// A sibling of the storefront view stays above it without resizing the page.
function createZoomPopover(win, registerShortcuts, changeZoom) {
  let view;
  let viewport;
  let open = false;
  let ready = false;
  let factor = 1;
  let revision = 0;

  function position() {
    if (!view || !viewport) return;
    const width = Math.min(224, viewport.width);
    const inset = Math.min(6, viewport.width - width);
    view.setBounds({ x: viewport.x + viewport.width - width - inset, y: viewport.y + 4,
      width, height: Math.min(54, Math.max(0, viewport.height - 4)) });
  }
  function display() {
    if (!open || !ready || !viewport?.width || viewport.height < 5) return;
    position();
    view.setVisible(true);
    view.webContents.send('zoom:show', factor, revision);
  }
  function hide() {
    if (!open) return;
    open = false;
    ++revision;
    view?.setVisible(false);
    if (view) win.contentView.removeChildView(view);
  }
  function show(value) {
    factor = value;
    ++revision;
    if (!view) {
      view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true,
        preload: path.join(__dirname, 'zoom-popover-preload.js') } });
      view.setBackgroundColor('#00000000');
      view.setVisible(false);
      const contents = view.webContents;
      registerShortcuts(contents);
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.on('will-navigate', event => event.preventDefault());
      contents.on('ipc-message', (_event, channel, action, version) => {
        if (!open) return;
        if (channel === 'zoom:dismiss' && version === revision) hide();
        if (channel === 'zoom:action' && ['in', 'out', 'reset'].includes(action)) changeZoom(action);
      });
      contents.on('did-finish-load', () => { ready = true; display(); });
      contents.loadFile(path.join(__dirname, 'zoom-popover.html')).catch(hide);
    }
    if (!open) win.contentView.addChildView(view);
    open = true;
    display();
  }
  win.on('blur', hide);
  function dispose() {
    win.removeListener('blur', hide);
    win.removeListener('closed', dispose);
    hide();
    open = false;
    if (view && !view.webContents.isDestroyed()) view.webContents.close();
  }
  win.once('closed', dispose);
  function setHost(next) {
    hide();
    win.off('blur', hide);
    win.off('closed', dispose);
    win = next;
    win.on('blur', hide);
    win.once('closed', dispose);
  }
  return { show, hide, dispose, setHost, setViewport(bounds) {
    const first = !viewport?.width;
    viewport = bounds;
    if (!bounds.width || !bounds.height) hide();
    else if (open && first) display();
    else if (open) position();
  } };
}
module.exports = { createZoomPopover };
