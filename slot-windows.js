'use strict';

const { BaseWindow, WebContentsView, screen } = require('electron');

function placeWindow(point, area, size) {
  const width = Math.min(size.width, area.width);
  const height = Math.min(size.height, area.height);
  const x = Math.max(area.x, Math.min(point.x - 90, area.x + area.width - width));
  const y = Math.max(area.y, Math.min(point.y - 140, area.y + area.height - height));
  return { x, y, width, height };
}

// Only the native shell changes. Keep the original control panel, storefront,
// child views, and their IPC handlers together for the lifetime of the slot.
function createSlotWindows(main, slots, selected, select, publish) {
  let gesture;
  let highlighted;
  function indicate(panel, active, arrived = false) {
    if (panel && !panel.isDestroyed()) panel.executeJavaScript(
      'window.orderDockHint?.(' + active + ',' + arrived + ')').catch(() => {});
  }
  function cancel(source) {
    if (!gesture || (source && source !== gesture.source && source !== gesture.target)) return;
    const { preview, shell } = gesture;
    gesture = undefined;
    indicate(highlighted, false);
    highlighted = undefined;
    if (preview && !preview.webContents.isDestroyed()) preview.webContents.close();
    if (shell && !shell.isDestroyed()) shell.destroy();
  }
  function pointFor(source, data) {
    if (!Number.isFinite(data?.clientX) || !Number.isFinite(data?.clientY)) return null;
    const bounds = (source.host || main).getContentBounds();
    const zoom = source.panel.getZoomFactor();
    return { x: Math.round(bounds.x + data.clientX * zoom), y: Math.round(bounds.y + data.clientY * zoom) };
  }
  function inDockZone(point, zone) {
    return zone && !main.isMinimized() && point.x >= zone.left && point.x < zone.right &&
      point.y >= zone.top && point.y <= zone.bottom;
  }
  async function dockZone(active) {
    const strip = await active.panel.executeJavaScript(
      'document.getElementById("orderBar").getBoundingClientRect().toJSON()');
    if (main.isDestroyed() || active !== slots.get(selected())) return null;
    const bounds = main.getContentBounds(), zoom = active.panel.getZoomFactor();
    return {left:bounds.x, right:bounds.x + bounds.width,
      top:bounds.y + strip.top * zoom - 20, bottom:bounds.y + strip.bottom * zoom + 20};
  }

  function previewPosition(drag, point) {
    const area = screen.getDisplayNearestPoint(point).workArea;
    const over = !!drag.target.host && inDockZone(point, drag.zone);
    if (drag.panel !== highlighted || over !== drag.over) {
      if (drag.panel !== highlighted) indicate(highlighted, false);
      highlighted = drag.panel;
      drag.over = over;
      indicate(highlighted, over);
    }
    if (drag.shell) {
      const size = {width:Math.min(235, area.width), height:Math.min(66, area.height)};
      const x = Math.max(area.x, Math.min(point.x + 12, area.x + area.width - size.width));
      const y = Math.max(area.y, Math.min(point.y + 14, area.y + area.height - size.height));
      drag.shell.setBounds({x,y,...size});
    } else if (!drag.target.host.isMaximized() && !over) {
      drag.target.host.setBounds(placeWindow(point, area, drag.target.host.getBounds()));
    }
  }

  function dragSlot(source, action, data) {
    if (action === 'dragCancel') return cancel(source);
    const target = slots.get(data?.id);
    const point = pointFor(source, data);
    if (!target?.view || !point || source.host !== target.host || target.state.runId !== data.runId) {
      cancel(source);
      return;
    }
    if (action === 'dragBegin') {
      cancel();
      const drag = {source, target, runId:data.runId, originalHost:target.host, point};
      gesture = drag;
      if (!target.host) {
        // Keep pointer capture in the original renderer until release. The
        // actual native shell opens now and is reused for the detached slot.
        drag.shell = new BaseWindow({show:false, focusable:false,
          skipTaskbar:true, alwaysOnTop:true, backgroundColor:'#152435'});
        drag.shell.setTitle("槽位 " + target.state.id);
        drag.shell.setMenu(null);
        drag.shell.setIgnoreMouseEvents(true);
        drag.preview = new WebContentsView({ webPreferences:{ sandbox:true, contextIsolation:true } });
        drag.preview.setBackgroundColor("#152435");
        drag.shell.contentView.addChildView(drag.preview);
        drag.preview.setBounds({x:0,y:0,width:235,height:66});
        drag.preview.webContents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
          '<body style="margin:0;padding:20px;color:#d6f9ff;background:#152435;font:18px system-ui">' +
          '<style>@media(prefers-reduced-motion:no-preference){body{animation:enter 120ms ease-out} @keyframes enter{from{opacity:0;transform:scale(.93)}}}</style>' +
          '槽位 ' + target.state.id)).catch(() => {});
        previewPosition(drag, point);
        drag.shell.showInactive();
      } else {
        const active = slots.get(selected());
        drag.panel = active.panel;
        dockZone(active).then(zone => {
          if (gesture !== drag) return;
          drag.zone = zone;
          previewPosition(drag, drag.point);
        }).catch(() => {});
      }
    } else if (!gesture || gesture.source !== source || gesture.target !== target ||
        gesture.runId !== data.runId || gesture.originalHost !== target.host) {
      return;
    }
    if (!gesture) return;
    const drag = gesture;
    drag.point = point;
    if (action === 'dragMove') previewPosition(drag, point);
    if (action === 'dragEnd') {
      const host = drag.shell;
      if (host) {
        drag.preview.webContents.close();
        drag.shell = null;
        drag.preview = null;
      }
      cancel();
      return drop(source, data, host);
    }
  }

  function layout(entry) {
    if (!entry.view) return;
    const [width, height] = (entry.host || main).getContentSize();
    entry.view.setBounds({ x:0, y:0, width, height });
  }

  function move(entry, host) {
    const previous = entry.host || main;
    const next = host || main;
    previous.contentView.removeChildView(entry.view);
    entry.host = host;
    next.contentView.addChildView(entry.view);
    layout(entry);
    entry.runtime.moveTo(next);
  }

  function dock(entry) {
    const host = entry.host;
    if (!host || main.isDestroyed()) return;
    cancel(entry);
    entry.view.setVisible(false);
    move(entry, null);
    host.destroy();
    select(entry.state.id);
    if (main.isMinimized()) main.restore();
    main.focus();
    entry.panel.focus();
    indicate(entry.panel, false, true);
  }

  function detach(entry, point, shell) {
    if (entry.host) return;
    const area = screen.getDisplayNearestPoint(point).workArea;
    const bounds = placeWindow(point, area, {width:1180,height:820});
    const host = shell || new BaseWindow({
      ...bounds, minWidth:Math.min(980, area.width), minHeight:Math.min(620, area.height),
      show:false, backgroundColor:'#090d16', title:'駭客龍購物幫手 · 槽位 ' + entry.state.id
    });
    host.setMenu(null);
    if (shell) {
      host.setIgnoreMouseEvents(false);
      host.setFocusable(true);
      host.setAlwaysOnTop(false);
      host.setSkipTaskbar(false);
      host.setTitle('駭客龍購物幫手 · 槽位 ' + entry.state.id);
      host.setMinimumSize(Math.min(980, area.width), Math.min(620, area.height));
      host.setBounds(bounds);
    }
    if (selected() === entry.state.id) select('A');
    move(entry, host);
    entry.view.setVisible(true);
    host.on('resize', () => { if (entry.host === host) layout(entry); });
    host.on('close', event => {
      if (entry.host !== host) return;
      event.preventDefault();
      dock(entry);
    });
    host.show();
    entry.runtime.activate();
    entry.panel.focus();
    publish();
  }

  async function drop(source, data, shell) {
    const target = slots.get(data?.id);
    const point = pointFor(source, data);
    if (!target?.view || target.state.runId !== data.runId || source.host !== target.host || !point) {
      shell?.destroy();
      return;
    }
    if (!target.host) return detach(target, point, shell);
    const host = target.host;
    const active = slots.get(selected());
    const zone = await dockZone(active);
    if (slots.get(data.id) !== target || target.host !== host || target.state.runId !== data.runId ||
        active !== slots.get(selected())) return;
    if (inDockZone(point, zone)) return dock(target);
    const area = screen.getDisplayNearestPoint(point).workArea;
    if (!host.isMaximized()) host.setBounds(placeWindow(point, area, host.getBounds()));
  }

  return { layout, drop, dock, dragSlot, cancel };
}

module.exports = { createSlotWindows };
