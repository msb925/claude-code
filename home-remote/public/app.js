'use strict';
// Home Remote client. Talks only to the local Home Remote server (server.js).

const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let state = { harmony: [], denon: [], scenes: [] };
const configs = {};          // hubId -> { version, data }
let view = localStorage.getItem('view') || 'activities';
let remoteHub = Number(localStorage.getItem('remoteHub') || 0);
const openDetails = new Set(JSON.parse(localStorage.getItem('openDetails') || '[]'));
const lastHtml = {};
let pointerDown = false;
let dragging = false;
let pendingRender = false;

// Harmony action strings are long JSON blobs; keep them in a registry and reference by key.
let actionReg = [];
const reg = (hub, action) => actionReg.push({ hub, action }) - 1;

// ---------------------------------------------------------------- API
async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
const fire = (p, body) => api(p, body).catch((e) => toast(e.message));

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove('show'), 3000);
}

// ---------------------------------------------------------------- live state
function connect() {
  const es = new EventSource('api/events');
  es.onopen = () => $('#conn').classList.add('ok');
  es.onerror = () => $('#conn').classList.remove('ok');
  es.onmessage = (ev) => {
    state = JSON.parse(ev.data);
    syncConfigs();
    scheduleRender();
  };
}

function syncConfigs() {
  for (const hub of state.harmony) {
    const c = configs[hub.id];
    if (hub.connected && hub.configVersion > 0 && (!c || c.version !== hub.configVersion) && !c?.loading) {
      configs[hub.id] = { ...(c || {}), loading: true };
      api(`api/harmony/${hub.id}/config`)
        .then((data) => { configs[hub.id] = { version: hub.configVersion, data }; scheduleRender(); })
        .catch(() => { configs[hub.id] = { ...(c || {}), loading: false }; });
    }
  }
}

function scheduleRender() {
  if (pointerDown || dragging) { pendingRender = true; return; }
  render();
}

// ---------------------------------------------------------------- render
function render() {
  pendingRender = false;
  actionReg = [];
  const renderers = { activities: renderActivities, remote: renderRemote, receivers: renderReceivers, devices: renderDevices };
  const el = $(`#view-${view}`);
  const html = renderers[view]();
  // Keys in actionReg are assigned in render order, so unchanged markup still maps correctly.
  if (lastHtml[view] !== html) { el.innerHTML = html; lastHtml[view] = html; }
  el.querySelectorAll('details[data-key]').forEach((d) => { d.open = openDetails.has(d.dataset.key); });
  document.querySelectorAll('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
}

function hubStatus(hub) {
  if (!hub.connected) return `<span class="dot"></span>`;
  if (hub.activityStatus === 1 || hub.activityStatus === 3) return `<span class="dot busy"></span>`;
  return `<span class="dot ok"></span>`;
}

function activityLabel(hub) {
  if (!hub.connected) return hub.error ? `Offline: ${esc(hub.error)}` : 'Connecting…';
  if (hub.activityStatus === 1) return 'Starting activity…';
  if (hub.activityStatus === 3) return 'Turning off…';
  if (hub.currentActivity === '-1' || hub.currentActivity == null) return 'Off';
  return esc(hub.activities.find((a) => a.id === hub.currentActivity)?.label || hub.currentActivity);
}

function renderActivities() {
  let out = '';
  if (state.scenes.length) {
    out += `<div class="card"><h2>Scenes</h2><div class="sub">Harmony + receiver, one tap</div><div class="grid">`;
    out += state.scenes.map((s) => `<button class="btn activity-btn" data-act="scene" data-id="${s.id}">${esc(s.icon ? `${s.icon} ` : '')}${esc(s.name)}</button>`).join('');
    out += `</div></div>`;
  }
  for (const hub of state.harmony) {
    const acts = hub.activities.filter((a) => a.id !== '-1');
    out += `<div class="card"><h2>${hubStatus(hub)}${esc(hub.name)}<span class="spacer"></span>
      <button class="btn small danger" data-act="activity" data-hub="${hub.id}" data-id="-1" ${hub.connected ? '' : 'disabled'}>⏻ All off</button></h2>
      <div class="sub">${activityLabel(hub)}</div>`;
    out += acts.length
      ? `<div class="grid">${acts.map((a) => `<button class="btn activity-btn ${a.id === hub.currentActivity ? 'on' : ''}" data-act="activity" data-hub="${hub.id}" data-id="${esc(a.id)}" ${hub.connected ? '' : 'disabled'}>${esc(a.label)}</button>`).join('')}</div>`
      : `<div class="empty">${hub.connected ? 'No activities set up on this hub.' : 'Waiting for hub…'}</div>`;
    out += `</div>`;
  }
  for (const rx of state.denon) {
    const on = rx.state.power === 'ON';
    out += `<div class="card"><div class="row"><span class="dot ${rx.connected ? 'ok' : ''}"></span><b>${esc(rx.name)}</b>
      <span class="sub" style="margin:0">${rx.connected ? (on ? `${esc(inputLabel(rx, rx.state.main.input))} · ${fmtVol(rx.state.main.volume)}` : 'Standby') : 'Offline'}</span>
      <span class="spacer"></span>
      <button class="btn power ${on ? 'on' : ''}" data-act="toggle" data-rx="${rx.id}" data-kind="power" ${rx.connected ? '' : 'disabled'}>⏻</button></div></div>`;
  }
  if (!state.harmony.length && !state.denon.length) out = `<div class="empty">Nothing configured yet. Add your hubs and receivers to <code>config.json</code>.</div>`;
  return out;
}

// ---- Remote
const NAMES = {
  volUp: ['VolumeUp'], volDown: ['VolumeDown'], mute: ['Mute'],
  chUp: ['ChannelUp', 'PageUp'], chDown: ['ChannelDown', 'PageDown'],
  up: ['DirectionUp'], down: ['DirectionDown'], left: ['DirectionLeft'], right: ['DirectionRight'],
  ok: ['Select', 'OK', 'Enter'], menu: ['Menu', 'Settings', 'Setup'], back: ['Back', 'Return', 'Exit'],
  home: ['Home', 'SmartHub', 'Smart Hub', 'TopMenu'], info: ['Info', 'Guide', 'Options', 'Display'],
  play: ['Play', 'PlayPause'], pause: ['Pause', 'PlayPause'], rew: ['Rewind'], ff: ['FastForward'],
  prev: ['SkipBack', 'Previous', 'PrevTrack', 'Replay'], next: ['SkipForward', 'Next', 'NextTrack', 'Advance'],
  stop: ['Stop'], rec: ['Record'], guide: ['Guide'], exit: ['Exit'],
};

function findFn(groups, names) {
  for (const n of names) {
    for (const g of groups) {
      const f = g.functions.find((fn) => fn.name.toLowerCase() === n.toLowerCase());
      if (f) return f;
    }
  }
  return null;
}

function volTarget(hub) {
  // A hub with no receiver of its own (e.g. a soundbar room) always uses Harmony volume,
  // even if an older choice for it is still stored on this phone.
  if (hub.volumeReceiver == null || !state.denon[hub.volumeReceiver]) return 'harmony';
  const saved = localStorage.getItem(`volTarget:${hub.id}`);
  if (saved != null) return saved;
  return hub.volumeReceiver != null && state.denon[hub.volumeReceiver] ? String(hub.volumeReceiver) : 'harmony';
}

function renderRemote() {
  if (!state.harmony.length) return `<div class="empty">No Harmony hubs configured.</div>`;
  if (!state.harmony[remoteHub]) remoteHub = 0;
  const hub = state.harmony[remoteHub];
  const activity = configs[hub.id]?.data?.activities?.find((a) => a.id === hub.currentActivity);
  const groups = activity?.controlGroups || [];
  const vt = volTarget(hub);
  const rx = vt !== 'harmony' ? state.denon[Number(vt)] : null;

  let out = `<div class="remote-head">`;
  if (state.harmony.length > 1) {
    out += `<select data-change="remoteHub">${state.harmony.map((h) => `<option value="${h.id}" ${h.id === hub.id ? 'selected' : ''}>${esc(h.name)}</option>`).join('')}</select>`;
  }
  out += `<div style="flex:1"><b>${hubStatus(hub)} ${activityLabel(hub)}</b></div>`;
  if (hub.volumeReceiver != null && state.denon[hub.volumeReceiver]) {
    out += `<select data-change="volTarget" data-hub="${hub.id}" title="Volume buttons control">
      <option value="harmony" ${vt === 'harmony' ? 'selected' : ''}>Vol: Harmony</option>
      ${state.denon.map((r) => `<option value="${r.id}" ${String(r.id) === vt ? 'selected' : ''}>Vol: ${esc(r.name)}</option>`).join('')}
    </select>`;
  }
  out += `</div>${intensityCard(hub)}`; // intensity sits right under the header for quick access

  if (!activity) {
    const acts = hub.activities.filter((a) => a.id !== '-1');
    return `${out}<div class="card"><div class="empty">No activity running. Start one:</div>
      <div class="grid">${acts.map((a) => `<button class="btn activity-btn" data-act="activity" data-hub="${hub.id}" data-id="${esc(a.id)}" ${hub.connected ? '' : 'disabled'}>${esc(a.label)}</button>`).join('')}</div></div>`;
  }

  const hb = (key, label, cls = '', repeat = false) => {
    const f = findFn(groups, NAMES[key]);
    if (!f) return `<button class="btn ${cls}" disabled>${label}</button>`;
    return `<button class="btn ${cls}" data-act="hcmd" data-k="${reg(hub.id, f.action)}" ${repeat ? 'data-repeat' : ''} title="${esc(f.label)}">${label}</button>`;
  };
  const volBtn = (key, label) => {
    if (!rx) return hb(key, label, '', key !== 'mute');
    if (key === 'mute') return `<button class="btn ${rx.state.main.mute ? 'on' : ''}" data-act="toggle" data-rx="${rx.id}" data-kind="mute">${label}</button>`;
    return `<button class="btn" data-act="dcmd" data-rx="${rx.id}" data-cmd="${key === 'volUp' ? 'MVUP' : 'MVDOWN'}" data-repeat>${label}</button>`;
  };

  out += `<div class="card">
    <div class="remote-main">
      <div class="rocker">${volBtn('volUp', '+')}<div class="lbl">${rx ? (rx.state.main.volume ?? '--') : 'VOL'}</div>${volBtn('volDown', '−')}</div>
      <div class="dpad">
        ${hb('menu', 'Menu', 'corner c1')}${hb('up', '▲', 'up', true)}${hb('home', 'Home', 'corner c2')}
        ${hb('left', '◀', 'left', true)}${hb('ok', 'OK', 'ok')}${hb('right', '▶', 'right', true)}
        ${hb('back', 'Back', 'corner c3')}${hb('down', '▼', 'down', true)}${hb('info', 'Info', 'corner c4')}
      </div>
      <div class="rocker">${hb('chUp', '+', '', true)}<div class="lbl">CH</div>${hb('chDown', '−', '', true)}</div>
    </div>
    <div class="row" style="justify-content:center;margin-top:12px">${volBtn('mute', '🔇 Mute')}${hb('guide', 'Guide')}${hb('exit', 'Exit')}</div>
    <div class="transport">
      ${hb('prev', '⏮\uFE0E')}${hb('rew', '⏪\uFE0E', '', true)}${hb('ff', '⏩\uFE0E', '', true)}${hb('next', '⏭\uFE0E')}
      ${hb('play', '▶')}${hb('pause', '⏸\uFE0E')}${hb('stop', '⏹\uFE0E')}${hb('rec', '⏺\uFE0E')}
    </div>`;

  const nums = [1, 2, 3, 4, 5, 6, 7, 8, 9, null, 0, null].map((n) => {
    if (n == null) return '<span></span>';
    const f = findFn(groups, [`Number${n}`, String(n)]);
    return f ? `<button class="btn" data-act="hcmd" data-k="${reg(hub.id, f.action)}">${n}</button>` : `<button class="btn" disabled>${n}</button>`;
  }).join('');
  if (/data-act/.test(nums)) out += `<details data-key="numpad"><summary>Number pad</summary><div class="numpad">${nums}</div></details>`;

  out += `<details data-key="allcmds"><summary>All commands for ${esc(activity.label)}</summary>${renderGroups(hub.id, groups)}</details>`;
  out += `</div>`;
  return out;
}

// A second volume control on the Remote tab, e.g. a receiver driving bass shakers.
function intensityCard(hub) {
  const rx = hub.intensity ? state.denon[hub.intensity.denon] : null;
  if (!rx) return '';
  const s = rx.state;
  const v = s.main.volume;
  const on = s.power === 'ON';
  const dis = rx.connected ? '' : 'disabled';
  let status;
  if (!rx.connected) status = 'Offline';
  else if (!on) status = 'Standby';
  else if (s.main.mute) status = 'Muted';
  else status = v != null ? `${Math.round((v / rx.maxVolume) * 100)}%` : '';
  return `<div class="card intensity"><h2>${esc(hub.intensity.label || rx.name)}<span class="spacer"></span>
      <button class="btn power small ${on ? 'on' : ''}" data-act="toggle" data-rx="${rx.id}" data-kind="power" ${dis}>⏻</button></h2>
    <div class="vol">
      <button class="btn" data-act="dcmd" data-rx="${rx.id}" data-cmd="MVDOWN" data-repeat ${dis}>−</button>
      <div class="readout"><b>${v ?? '--'}</b><span>${status}</span></div>
      <button class="btn" data-act="dcmd" data-rx="${rx.id}" data-cmd="MVUP" data-repeat ${dis}>+</button>
      <button class="btn ${s.main.mute ? 'on' : ''}" style="width:auto;padding:0 14px;font-size:15px" data-act="toggle" data-rx="${rx.id}" data-kind="mute" ${dis}>🔇</button>
    </div>
    <input type="range" min="0" max="${rx.maxVolume}" step="0.5" value="${v ?? 0}" data-vol="${rx.id}" data-zone="main" ${dis} aria-label="${esc(hub.intensity.label || rx.name)}">
  </div>`;
}

function renderGroups(hubId, groups) {
  return groups.map((g) => `<h3>${esc(g.name)}</h3><div class="grid tight">${
    g.functions.map((f) => `<button class="btn small" data-act="hcmd" data-k="${reg(hubId, f.action)}">${esc(f.label)}</button>`).join('')
  }</div>`).join('') || `<div class="empty">No commands.</div>`;
}

// ---- Receivers
function fmtVol(v) {
  if (v == null) return '--';
  const db = v - 80;
  return `${v} (${db > 0 ? '+' : ''}${db.toFixed(1)} dB)`;
}
function inputLabel(rx, input) {
  if (!input) return '--';
  const m = rx.inputs.find((i) => sameInput(i, input));
  return m ? m.label : input;
}
const sameInput = (i, v) => !!v && [i.code, i.label].some((x) => x && x.toLowerCase() === String(v).toLowerCase());

function renderReceivers() {
  if (!state.denon.length) return `<div class="empty">No Denon receivers configured.</div>`;
  return state.denon.map((rx) => {
    const s = rx.state;
    const on = s.power === 'ON';
    const dis = rx.connected ? '' : 'disabled';
    let out = `<div class="card"><h2><span class="dot ${rx.connected ? 'ok' : ''}"></span>${esc(rx.name)}<span class="spacer"></span>
      <button class="btn power ${on ? 'on' : ''}" data-act="toggle" data-rx="${rx.id}" data-kind="power" ${dis}>⏻</button></h2>
      <div class="sub">${rx.connected ? (on ? 'On' : 'Standby') : `Offline${rx.error ? `: ${esc(rx.error)}` : ''}`}</div>`;

    out += `<h3>Main zone</h3>
      <div class="vol">
        <button class="btn" data-act="dcmd" data-rx="${rx.id}" data-cmd="MVDOWN" data-repeat ${dis}>−</button>
        <div class="readout"><b>${s.main.volume ?? '--'}</b><span>${s.main.volume != null ? `${(s.main.volume - 80).toFixed(1)} dB` : ''}</span></div>
        <button class="btn" data-act="dcmd" data-rx="${rx.id}" data-cmd="MVUP" data-repeat ${dis}>+</button>
        <button class="btn ${s.main.mute ? 'on' : ''}" style="width:auto;padding:0 14px;font-size:15px" data-act="toggle" data-rx="${rx.id}" data-kind="mute" ${dis}>🔇</button>
      </div>
      <input type="range" min="0" max="${rx.maxVolume}" step="0.5" value="${s.main.volume ?? 0}" data-vol="${rx.id}" data-zone="main" ${dis} aria-label="Main zone volume">`;
    if (rx.inputs.length) {
      out += `<h3>Input</h3><div class="grid tight">${rx.inputs.map((i) => (i.code
        ? `<button class="btn small ${sameInput(i, s.main.input) ? 'on' : ''}" data-act="dcmd" data-rx="${rx.id}" data-cmd="SI${esc(i.code)}" ${dis}>${esc(i.label)}</button>`
        : `<button class="btn small" disabled title="Not found on the receiver yet">${esc(i.label)}</button>`)).join('')}</div>`;
    }

    if (rx.soundModes.length) {
      out += `<h3>Sound mode</h3><div class="mode">Now: <b>${esc(s.soundMode || '--')}</b></div><div class="grid tight" style="margin-top:8px">${
        rx.soundModes.map((m) => `<button class="btn small" data-act="dcmd" data-rx="${rx.id}" data-cmd="MS${esc(m.code)}" ${dis}>${esc(m.label)}</button>`).join('')}</div>`;
    }
    if (rx.extraButtons.length) {
      out += `<h3>Shortcuts</h3><div class="grid tight">${rx.extraButtons.map((b) => `<button class="btn small" data-act="dcmd" data-rx="${rx.id}" data-cmd="${esc(b.cmd)}" ${dis}>${esc(b.label)}</button>`).join('')}</div>`;
    }

    if (rx.zones.includes('zone2')) {
      const z = s.zone2;
      const zon = z.power === 'ON';
      out += `<div class="zone"><h3 class="row">Zone 2<span class="spacer"></span>
          <button class="btn power ${zon ? 'on' : ''}" data-act="toggle" data-rx="${rx.id}" data-kind="z2power" ${dis}>⏻</button></h3>
        <div class="vol">
          <button class="btn" data-act="dcmd" data-rx="${rx.id}" data-cmd="Z2DOWN" data-repeat ${dis}>−</button>
          <div class="readout"><b>${z.volume ?? '--'}</b><span>${z.volume != null ? `${(z.volume - 80).toFixed(0)} dB` : ''}</span></div>
          <button class="btn" data-act="dcmd" data-rx="${rx.id}" data-cmd="Z2UP" data-repeat ${dis}>+</button>
          <button class="btn ${z.mute ? 'on' : ''}" style="width:auto;padding:0 14px;font-size:15px" data-act="toggle" data-rx="${rx.id}" data-kind="z2mute" ${dis}>🔇</button>
        </div>
        <input type="range" min="0" max="${rx.maxVolume}" step="1" value="${z.volume ?? 0}" data-vol="${rx.id}" data-zone="zone2" ${dis} aria-label="Zone 2 volume">
        <div class="field row" style="margin-top:8px"><span class="sub" style="margin:0">Source</span>
          <select data-change="z2input" data-rx="${rx.id}" ${dis}>
            <option value="SOURCE" ${z.input === 'SOURCE' ? 'selected' : ''}>Same as main zone</option>
            ${rx.inputs.filter((i) => i.code).map((i) => `<option value="${esc(i.code)}" ${sameInput(i, z.input) ? 'selected' : ''}>${esc(i.label)}</option>`).join('')}
          </select></div></div>`;
    }
    return `${out}</div>`;
  }).join('');
}

// ---- Devices
function renderDevices() {
  if (!state.harmony.length) return `<div class="empty">No Harmony hubs configured.</div>`;
  return state.harmony.map((hub) => {
    const devices = configs[hub.id]?.data?.devices || [];
    return `<div class="card"><h2>${hubStatus(hub)}${esc(hub.name)}<span class="spacer"></span>
      <button class="btn small" data-act="refresh" data-hub="${hub.id}" ${hub.connected ? '' : 'disabled'}>↻ Reload</button></h2>
      <div class="sub">${devices.length} devices. Commands are sent straight to the device.</div>
      ${devices.map((d) => `<details data-key="dev:${hub.id}:${esc(d.id)}"><summary>${esc(d.label)} <span class="sub">${esc([d.manufacturer, d.model].filter(Boolean).join(' '))}</span></summary>${renderGroups(hub.id, d.controlGroups)}</details>`).join('')}
    </div>`;
  }).join('');
}

// ---------------------------------------------------------------- actions
function runAction(el) {
  const d = el.dataset;
  switch (d.act) {
    case 'activity': {
      el.classList.add('pressed');
      return fire(`api/harmony/${d.hub}/activity`, { activityId: d.id });
    }
    case 'scene': return fire(`api/scenes/${d.id}/run`, {});
    case 'hcmd': {
      const a = actionReg[Number(d.k)];
      if (a) return fire(`api/harmony/${a.hub}/command`, { action: a.action });
      return;
    }
    case 'dcmd': return fire(`api/denon/${d.rx}/command`, { cmd: d.cmd });
    case 'refresh': return fire(`api/harmony/${d.hub}/refresh`, {});
    case 'toggle': {
      const rx = state.denon[Number(d.rx)];
      if (!rx) return;
      const s = rx.state;
      const cmd = {
        power: s.power === 'ON' ? 'PWSTANDBY' : 'PWON',
        mute: s.main.mute ? 'MUOFF' : 'MUON',
        z2power: s.zone2.power === 'ON' ? 'Z2OFF' : 'Z2ON',
        z2mute: s.zone2.mute ? 'Z2MUOFF' : 'Z2MUON',
      }[d.kind];
      return fire(`api/denon/${rx.id}/command`, { cmd });
    }
  }
}

let repeatTimer = null;
function stopRepeat() {
  clearTimeout(repeatTimer); clearInterval(repeatTimer); repeatTimer = null;
  document.querySelectorAll('.pressed[data-repeat]').forEach((b) => b.classList.remove('pressed'));
}

document.addEventListener('pointerdown', (e) => {
  pointerDown = true;
  const el = e.target.closest('[data-repeat]');
  if (!el || el.disabled) return;
  e.preventDefault();
  stopRepeat();
  el.classList.add('pressed');
  if (navigator.vibrate) navigator.vibrate(8);
  runAction(el);
  repeatTimer = setTimeout(() => { repeatTimer = setInterval(() => runAction(el), 180); }, 450);
});
const pointerEnd = () => {
  pointerDown = false;
  stopRepeat();
  if (pendingRender) setTimeout(scheduleRender, 0);
};
window.addEventListener('pointerup', pointerEnd);
window.addEventListener('pointercancel', pointerEnd);
window.addEventListener('blur', pointerEnd);

document.addEventListener('click', (e) => {
  const tab = e.target.closest('.tabbar button');
  if (tab) {
    view = tab.dataset.view;
    localStorage.setItem('view', view);
    return render();
  }
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled || el.hasAttribute('data-repeat')) return;
  if (navigator.vibrate) navigator.vibrate(8);
  runAction(el);
});

document.addEventListener('change', (e) => {
  const el = e.target;
  if (el.dataset.vol != null) {
    dragging = false;
    fire(`api/denon/${el.dataset.vol}/volume`, { zone: el.dataset.zone, value: Number(el.value) });
    return;
  }
  switch (el.dataset.change) {
    case 'remoteHub': remoteHub = Number(el.value); localStorage.setItem('remoteHub', remoteHub); return render();
    case 'volTarget': localStorage.setItem(`volTarget:${el.dataset.hub}`, el.value); return render();
    case 'z2input': return fire(`api/denon/${el.dataset.rx}/command`, { cmd: `Z2${el.value}` });
  }
});

document.addEventListener('input', (e) => {
  const el = e.target;
  if (el.dataset.vol == null) return;
  dragging = true;
  const readout = el.previousElementSibling?.querySelector('.readout b');
  if (readout) readout.textContent = el.value;
});

document.addEventListener('toggle', (e) => {
  const d = e.target;
  if (!d.dataset?.key) return;
  if (d.open) openDetails.add(d.dataset.key); else openDetails.delete(d.dataset.key);
  localStorage.setItem('openDetails', JSON.stringify([...openDetails]));
}, true);

render();
connect();
