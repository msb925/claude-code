#!/usr/bin/env node
// Home Remote: one web app for Logitech Harmony hubs and Denon AV receivers.
// Zero dependencies. Requires Node.js 22+ (uses the built-in WebSocket client).
'use strict';

const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const CONFIG_PATH = process.env.CONFIG || path.join(__dirname, 'config.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.error(`Config not found at ${CONFIG_PATH}. Copy config.example.json to config.json and edit it.`);
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

// ---------------------------------------------------------------------------
// Logitech Harmony hub (local WebSocket API on port 8088)
// ---------------------------------------------------------------------------
const HOLD_ACTION = 'vnd.logitech.harmony/vnd.logitech.harmony.engine?holdAction';

class HarmonyHub extends EventEmitter {
  constructor(id, cfg) {
    super();
    this.id = id;
    this.name = cfg.name || `Harmony ${id + 1}`;
    this.host = cfg.host;
    this.port = cfg.port || 8088;
    this.volumeReceiver = cfg.volumeReceiver ?? null;
    // Receivers that power on with this hub's activities and off with it: [{ denon, input? }]
    this.linkedReceivers = cfg.linkedReceivers || [];
    // Extra volume control on this hub's Remote tab: { denon, label }
    this.intensity = cfg.intensity || null;
    this.poweredOn = undefined; // unknown until the first status from the hub
    this.ws = null;
    this.remoteId = cfg.remoteId || null;
    this.connected = false;
    this.currentActivity = null;
    this.activityStatus = null; // 0 off, 1 starting, 2 started, 3 turning off
    this.config = null;
    this.configVersion = 0;
    this.pending = new Map();
    this.msgId = 0;
    this.failures = 0;
    this.lastError = null;
  }

  log(...a) { console.log(`[harmony:${this.name}]`, ...a); }

  start() { this.connect(); }

  provision() {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({ id: 1, cmd: 'setup.account?getProvisionInfo', params: {} });
      const req = http.request({
        host: this.host, port: this.port, path: '/', method: 'POST', timeout: 5000,
        headers: {
          Origin: 'http://sl.dhg.myharmony.com',
          'Content-Type': 'application/json',
          Accept: 'utf-8',
          'Content-Length': Buffer.byteLength(body),
        },
      }, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          try {
            const id = JSON.parse(data)?.data?.activeRemoteId;
            id ? resolve(String(id)) : reject(new Error('hub did not return activeRemoteId'));
          } catch (e) { reject(e); }
        });
      });
      req.on('timeout', () => req.destroy(new Error('provision request timed out')));
      req.on('error', reject);
      req.end(body);
    });
  }

  async connect() {
    clearTimeout(this.reconnectTimer);
    try {
      if (!this.remoteId) this.remoteId = await this.provision();
    } catch (e) {
      return this.scheduleReconnect(e);
    }
    const url = `ws://${this.host}:${this.port}/?domain=svcs.myharmony.com&hubId=${this.remoteId}`;
    let ws;
    try { ws = new WebSocket(url); } catch (e) { return this.scheduleReconnect(e); }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.addEventListener('open', () => this.onOpen(ws));
    ws.addEventListener('message', (ev) => {
      const text = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
      this.onMessage(text);
    });
    ws.addEventListener('error', (ev) => { this.lastError = ev?.message || 'websocket error'; });
    ws.addEventListener('close', () => { if (this.ws === ws) this.onClose(); });
  }

  async onOpen(ws) {
    this.log('connected');
    this.connected = true;
    this.failures = 0;
    this.lastError = null;
    this.emit('change');
    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      this.request('vnd.logitech.connect/vnd.logitech.ping', {}, 10000)
        .catch(() => { this.log('ping failed, reconnecting'); ws.close(); });
    }, 30000);
    try {
      await this.loadConfig();
      await this.refreshCurrent();
    } catch (e) {
      this.lastError = e.message;
      this.log('initial load failed:', e.message);
    }
    this.emit('change');
  }

  onClose() {
    if (this.connected) this.log('disconnected');
    this.connected = false;
    this.ws = null;
    clearInterval(this.pingTimer);
    for (const p of this.pending.values()) { clearTimeout(p.t); p.reject(new Error('hub disconnected')); }
    this.pending.clear();
    this.emit('change');
    this.scheduleReconnect();
  }

  scheduleReconnect(err) {
    if (err) { this.lastError = err.message; this.log('connect failed:', err.message); }
    this.failures++;
    if (this.failures >= 3) this.remoteId = null; // re-provision in case the hub id changed
    const delay = Math.min(30000, 1000 * 2 ** Math.min(this.failures, 5));
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
    this.emit('change');
  }

  isOpen() { return this.ws && this.ws.readyState === WebSocket.OPEN; }

  send(cmd, params = {}) {
    if (!this.isOpen()) throw new Error(`${this.name} is not connected`);
    const id = String(++this.msgId);
    this.ws.send(JSON.stringify({ hubId: this.remoteId, timeout: 30, hbus: { cmd, id, params } }));
    return id;
  }

  request(cmd, params = {}, timeout = 10000) {
    return new Promise((resolve, reject) => {
      let id;
      try { id = this.send(cmd, params); } catch (e) { return reject(e); }
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`timeout waiting for ${cmd}`)); }, timeout);
      this.pending.set(id, { resolve, reject, t });
    });
  }

  onMessage(text) {
    let m;
    try { m = JSON.parse(text); } catch { return; }
    const id = m.id != null ? String(m.id) : null;
    if (id && this.pending.has(id)) {
      if (Number(m.code) === 100) return; // progress update
      const p = this.pending.get(id);
      clearTimeout(p.t);
      this.pending.delete(id);
      if (Number(m.code) >= 400) p.reject(new Error(m.msg || `hub error ${m.code}`));
      else p.resolve(m.data || {});
      return;
    }
    const type = m.type || m.cmd || '';
    const d = m.data || {};
    if (type.startsWith('connect.stateDigest')) {
      if (d.activityStatus != null) this.activityStatus = d.activityStatus;
      if (d.activityStatus === 2 && d.activityId != null) this.currentActivity = String(d.activityId);
      if (d.activityStatus === 0) this.currentActivity = '-1';
      if (d.configVersion != null && this.lastConfigVersion != null && d.configVersion !== this.lastConfigVersion) {
        this.loadConfig().catch(() => {});
      }
      if (d.configVersion != null) this.lastConfigVersion = d.configVersion;
      this.notePower();
      this.emit('change');
    } else if (type.includes('startActivityFinished') && d.activityId != null) {
      this.currentActivity = String(d.activityId);
      this.activityStatus = this.currentActivity === '-1' ? 0 : 2;
      this.notePower();
      this.emit('change');
    }
  }

  async loadConfig() {
    const data = await this.request('vnd.logitech.harmony/vnd.logitech.harmony.engine?config', { verb: 'get' }, 20000);
    const mapGroups = (groups) => (groups || []).map((g) => ({
      name: g.name,
      functions: (g.function || []).map((f) => ({ name: f.name, label: f.label || f.name, action: f.action })),
    }));
    this.config = {
      activities: (data.activity || []).map((a) => ({
        id: String(a.id),
        label: a.label,
        order: a.activityOrder ?? (String(a.id) === '-1' ? 9999 : 999),
        controlGroups: mapGroups(a.controlGroup),
      })).sort((a, b) => a.order - b.order),
      devices: (data.device || []).map((dev) => ({
        id: String(dev.id),
        label: dev.label,
        manufacturer: dev.manufacturer,
        model: dev.model,
        controlGroups: mapGroups(dev.controlGroup),
      })),
    };
    this.configVersion++;
    this.log(`loaded ${this.config.activities.length} activities, ${this.config.devices.length} devices`);
    this.emit('change');
  }

  async refreshCurrent() {
    const data = await this.request('vnd.logitech.harmony/vnd.logitech.harmony.engine?getCurrentActivity', { verb: 'get' });
    if (data.result != null) {
      this.currentActivity = String(data.result);
      this.activityStatus = this.currentActivity === '-1' ? 0 : 2;
      this.notePower();
      this.emit('change');
    }
  }

  findActivity(ref) {
    const list = this.config?.activities || [];
    const s = String(ref).toLowerCase();
    return list.find((a) => a.id === String(ref)) || list.find((a) => a.label.toLowerCase() === s);
  }

  async startActivity(ref) {
    const isOff = String(ref) === '-1' || String(ref).toLowerCase() === 'off' || String(ref).toLowerCase() === 'poweroff';
    const activity = isOff ? { id: '-1', label: 'PowerOff' } : this.findActivity(ref);
    if (!activity) throw new Error(`unknown activity "${ref}" on ${this.name}`);
    this.activityStatus = activity.id === '-1' ? 3 : 1;
    this.notePower();
    this.emit('change');
    await this.request('harmony.activityengine?runactivity', {
      async: 'true', timestamp: 0, args: { rule: 'start' }, activityId: activity.id,
    }, 60000);
    this.currentActivity = activity.id;
    this.activityStatus = activity.id === '-1' ? 0 : 2;
    this.notePower();
    this.emit('change');
  }

  // Emit 'power' (true/false) when the hub goes from off to an activity or back.
  // The first status after the server starts only sets the baseline, so a
  // restart never switches linked receivers on or off by itself.
  notePower() {
    let on;
    if (this.activityStatus === 1) on = true;
    else if (this.activityStatus === 0 || this.activityStatus === 3) on = false;
    else if (this.activityStatus === 2) on = this.currentActivity !== '-1';
    else return;
    if (this.poweredOn === undefined) { this.poweredOn = on; return; }
    if (on !== this.poweredOn) {
      this.poweredOn = on;
      this.emit('power', on);
    }
  }

  async pressAction(action, holdMs = 0) {
    let parsed;
    try { parsed = JSON.parse(action); } catch { throw new Error('invalid action'); }
    const known = (this.config?.devices || []).some((d) => d.id === String(parsed.deviceId));
    if (!parsed.command || !known) throw new Error('action does not match a device on this hub');
    const hold = Math.max(60, Math.min(Number(holdMs) || 0, 5000)) || 60;
    this.send(HOLD_ACTION, { status: 'press', timestamp: '0', verb: 'render', action });
    await sleep(hold);
    this.send(HOLD_ACTION, { status: 'release', timestamp: String(hold), verb: 'render', action });
  }

  // Look up a named function (e.g. "VolumeUp") in a device or activity.
  findAction({ deviceId, activityId, command }) {
    const owner = deviceId != null
      ? this.config?.devices.find((d) => d.id === String(deviceId) || d.label.toLowerCase() === String(deviceId).toLowerCase())
      : this.findActivity(activityId ?? this.currentActivity);
    if (!owner) return null;
    for (const g of owner.controlGroups) {
      const f = g.functions.find((fn) => fn.name.toLowerCase() === String(command).toLowerCase());
      if (f) return f.action;
    }
    return null;
  }

  publicState() {
    return {
      id: this.id,
      name: this.name,
      connected: this.connected,
      error: this.connected ? null : this.lastError,
      currentActivity: this.currentActivity,
      activityStatus: this.activityStatus,
      configVersion: this.configVersion,
      volumeReceiver: this.volumeReceiver,
      intensity: this.intensity,
      activities: (this.config?.activities || []).map((a) => ({ id: a.id, label: a.label })),
    };
  }
}

// ---------------------------------------------------------------------------
// Denon / Marantz AV receiver (telnet on port 23, or HTTP)
// ---------------------------------------------------------------------------
const DEFAULT_INPUTS = [
  ['TV', 'TV Audio'], ['BD', 'Blu-ray'], ['GAME', 'Game'], ['SAT/CBL', 'Cable / Sat'],
  ['MPLAY', 'Media Player'], ['DVD', 'DVD'], ['AUX1', 'AUX'], ['CD', 'CD'], ['PHONO', 'Phono'],
  ['TUNER', 'Tuner'], ['NET', 'HEOS / Network'], ['BT', 'Bluetooth'], ['USB/IPOD', 'USB'],
].map(([code, label]) => ({ code, label }));

const DEFAULT_SOUND_MODES = [
  ['AUTO', 'Auto'], ['MOVIE', 'Movie'], ['MUSIC', 'Music'], ['GAME', 'Game'], ['DIRECT', 'Direct'],
  ['PURE DIRECT', 'Pure Direct'], ['STEREO', 'Stereo'], ['MCH STEREO', 'Multi Ch Stereo'], ['VIRTUAL', 'Virtual'],
].map(([code, label]) => ({ code, label }));

// An entry is a code string, { code, label }, or { name, label } where name is the name
// the input was given on the receiver (resolved to its code at runtime, telnet only).
const normList = (list, fallback) => (Array.isArray(list) ? list : fallback)
  .map((x) => (typeof x === 'string'
    ? { code: x, label: x }
    : { code: x.code || null, name: x.name || null, label: x.label || x.name || x.code }));

const DENON_CMD_RE = /^[A-Z0-9][A-Z0-9 ?/.\-:+]{0,39}$/i;

function parseVolume(str) {
  if (!/^\d{2,3}$/.test(str)) return null;
  return str.length === 3 ? Number(str) / 10 : Number(str);
}

class DenonReceiver extends EventEmitter {
  constructor(id, cfg) {
    super();
    this.id = id;
    this.name = cfg.name || `Receiver ${id + 1}`;
    this.host = cfg.host;
    this.protocol = cfg.protocol === 'http' ? 'http' : 'telnet';
    this.port = cfg.port || (this.protocol === 'telnet' ? 23 : 80);
    this.zones = cfg.zones || ['main', 'zone2'];
    this.inputsConfigured = Array.isArray(cfg.inputs);
    this.inputs = normList(cfg.inputs, DEFAULT_INPUTS);
    this.soundModes = normList(cfg.soundModes, DEFAULT_SOUND_MODES);
    this.extraButtons = (cfg.extraButtons || []).filter((b) => b && b.label && DENON_CMD_RE.test(b.cmd || ''));
    this.maxVolume = cfg.maxVolume ?? 80;
    this.connected = false;
    this.lastError = null;
    this.queue = [];
    this.busy = false;
    this.failures = 0;
    this.state = {
      power: null,
      soundMode: null,
      sourceNames: {}, // input code -> name set on the receiver (from SSFUN)
      sourceUsed: {},  // input code -> false if hidden via Source Delete (from SSSOD)
      main: { power: null, volume: null, mute: null, input: null },
      zone2: { power: null, volume: null, mute: null, input: null },
    };
  }

  log(...a) { console.log(`[denon:${this.name}]`, ...a); }

  start() {
    if (this.protocol === 'telnet') this.connectTelnet();
    else this.startHttpPolling();
  }

  // ---- telnet ----
  connectTelnet() {
    clearTimeout(this.reconnectTimer);
    const sock = net.createConnection({ host: this.host, port: this.port });
    this.socket = sock;
    this.buf = '';
    sock.setEncoding('latin1');
    sock.setKeepAlive(true, 10000);
    sock.setTimeout(10000);
    sock.on('connect', () => {
      sock.setTimeout(0);
      this.log('connected (telnet)');
      this.connected = true;
      this.failures = 0;
      this.lastError = null;
      this.queue = [];
      ['PW?', 'ZM?', 'MV?', 'MU?', 'SI?', 'MS?', 'SSFUN ?', 'SSSOD ?'].forEach((c) => this.enqueue(c));
      if (this.zones.includes('zone2')) ['Z2?', 'Z2MU?'].forEach((c) => this.enqueue(c));
      clearInterval(this.healthTimer);
      this.healthTimer = setInterval(() => this.enqueue('PW?'), 60000);
      this.emit('change');
    });
    sock.on('timeout', () => sock.destroy(new Error('connection timed out')));
    sock.on('data', (chunk) => {
      this.buf += chunk;
      let i;
      while ((i = this.buf.search(/[\r\n]/)) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (line) this.parseLine(line);
      }
      if (this.buf.length > 4096) this.buf = '';
    });
    sock.on('error', (e) => { this.lastError = e.message; });
    sock.on('close', () => {
      if (this.socket !== sock) return;
      if (this.connected) this.log('disconnected');
      this.connected = false;
      this.socket = null;
      this.busy = false;
      clearInterval(this.healthTimer);
      this.failures++;
      const delay = Math.min(30000, 1000 * 2 ** Math.min(this.failures, 5));
      this.reconnectTimer = setTimeout(() => this.connectTelnet(), delay);
      this.emit('change');
    });
  }

  enqueue(cmd) {
    this.queue.push(cmd);
    this.pump();
  }

  pump() {
    if (this.busy || !this.connected || !this.socket || !this.queue.length) return;
    this.busy = true;
    const cmd = this.queue.shift();
    this.socket.write(`${cmd}\r`);
    setTimeout(() => { this.busy = false; this.pump(); }, 80); // Denon needs >50 ms between commands
  }

  parseLine(line) {
    const s = this.state;
    const z2 = s.zone2;
    if (line.startsWith('SSFUN') || line.startsWith('SSSOD')) {
      const rest = line.slice(5).trim();
      const sp = rest.lastIndexOf(' ');
      if (rest === 'END' || sp <= 0) return;
      const code = rest.slice(0, sp);
      if (line.startsWith('SSFUN')) {
        // SSFUN<code> <name>: the name may contain spaces, the code never does.
        const first = rest.indexOf(' ');
        s.sourceNames[rest.slice(0, first)] = rest.slice(first + 1).trim();
      } else {
        s.sourceUsed[code] = rest.slice(sp + 1) !== 'DEL';
      }
    } else if (line.startsWith('PW')) s.power = line.slice(2);
    else if (line.startsWith('ZM')) s.main.power = line.slice(2);
    else if (line.startsWith('MVMAX')) { /* receiver's own max; ignore */ }
    else if (line.startsWith('MV')) s.main.volume = parseVolume(line.slice(2));
    else if (line.startsWith('MU')) s.main.mute = line.slice(2) === 'ON';
    else if (line.startsWith('SI')) s.main.input = line.slice(2);
    else if (line.startsWith('MS')) s.soundMode = line.slice(2);
    else if (line.startsWith('Z2')) {
      const r = line.slice(2);
      if (r === 'ON' || r === 'OFF') z2.power = r;
      else if (r.startsWith('MU')) z2.mute = r.slice(2) === 'ON';
      else if (/^\d{2,3}$/.test(r)) z2.volume = parseVolume(r);
      else if (/^(CS|CV|PS|SLP|HPF|QUICK|SMART|HDA|STBY|AUTOSTBY|MAX)/.test(r)) return;
      else z2.input = r;
    } else return;
    this.emit('change');
  }

  // ---- HTTP ----
  startHttpPolling() {
    const poll = async () => {
      try {
        await this.pollHttp();
        if (!this.connected) this.log('connected (http)');
        this.connected = true;
        this.lastError = null;
      } catch (e) {
        if (this.connected) this.log('http poll failed:', e.message);
        this.connected = false;
        this.lastError = e.message;
      }
      this.emit('change');
      this.pollTimer = setTimeout(poll, 3000);
    };
    poll();
  }

  async httpGet(p) {
    const res = await fetch(`http://${this.host}:${this.port}${p}`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  }

  async pollHttp() {
    const tag = (xml, t) => xml.match(new RegExp(`<${t}>\\s*<value>([^<]*)</value>`, 'i'))?.[1]?.trim() ?? null;
    const toAbs = (db) => (db == null || db === '--' || isNaN(Number(db)) ? null : Math.round((Number(db) + 80) * 2) / 2);
    const main = await this.httpGet('/goform/formMainZone_MainZoneXmlStatusLite.xml');
    this.state.power = tag(main, 'Power');
    this.state.main.power = tag(main, 'ZonePower') || this.state.power;
    this.state.main.input = tag(main, 'InputFuncSelect');
    this.state.main.volume = toAbs(tag(main, 'MasterVolume'));
    this.state.main.mute = (tag(main, 'Mute') || '').toLowerCase() === 'on';
    if (this.zones.includes('zone2')) {
      try {
        const z = await this.httpGet('/goform/formZone2_Zone2XmlStatusLite.xml');
        this.state.zone2.power = tag(z, 'Power');
        this.state.zone2.input = tag(z, 'InputFuncSelect');
        this.state.zone2.volume = toAbs(tag(z, 'MasterVolume'));
        this.state.zone2.mute = (tag(z, 'Mute') || '').toLowerCase() === 'on';
      } catch { /* zone 2 not supported */ }
    }
  }

  // ---- shared ----
  async command(cmd) {
    cmd = String(cmd).trim();
    if (!DENON_CMD_RE.test(cmd)) throw new Error('invalid receiver command');
    if (this.protocol === 'telnet') {
      if (!this.connected) throw new Error(`${this.name} is not connected`);
      this.enqueue(cmd);
    } else {
      await this.httpGet(`/goform/formiPhoneAppDirect.xml?${encodeURIComponent(cmd)}`);
      setTimeout(() => this.pollHttp().then(() => this.emit('change')).catch(() => {}), 400);
    }
  }

  // Inputs as the UI should show them, using the names set on the receiver when it reports them.
  resolvedInputs() {
    const names = this.state.sourceNames;
    const byName = (n) => Object.keys(names).find((c) => names[c].toLowerCase() === String(n).toLowerCase()) || null;
    if (this.inputsConfigured) {
      return this.inputs.map((i) => {
        const code = i.code || (i.name ? byName(i.name) : null);
        return { code, label: i.label || names[code] || code };
      });
    }
    const codes = Object.keys(names);
    if (!codes.length) return this.inputs;
    return codes.filter((c) => this.state.sourceUsed[c] !== false).map((c) => ({ code: c, label: names[c] }));
  }

  inputCode(ref) {
    const r = String(ref).toLowerCase();
    const hit = this.resolvedInputs().find((i) => i.code && [i.code, i.label].some((x) => x && x.toLowerCase() === r));
    if (hit) return hit.code;
    const names = this.state.sourceNames;
    return Object.keys(names).find((c) => names[c].toLowerCase() === r) || null;
  }

  formatVolume(v, zone) {
    let n = Math.max(0, Math.min(Number(v), this.maxVolume));
    if (zone === 'zone2') n = Math.round(n);
    else n = Math.round(n * 2) / 2;
    const whole = String(Math.floor(n)).padStart(2, '0');
    return n % 1 ? `${whole}5` : whole;
  }

  async setVolume(zone, value) {
    if (value == null || isNaN(Number(value))) throw new Error('invalid volume');
    const prefix = zone === 'zone2' ? 'Z2' : 'MV';
    await this.command(prefix + this.formatVolume(value, zone));
  }

  publicState() {
    return {
      id: this.id,
      name: this.name,
      protocol: this.protocol,
      connected: this.connected,
      error: this.connected ? null : this.lastError,
      zones: this.zones,
      inputs: this.resolvedInputs(),
      soundModes: this.soundModes,
      extraButtons: this.extraButtons,
      maxVolume: this.maxVolume,
      state: this.state,
    };
  }
}

// ---------------------------------------------------------------------------
// Scenes: run Harmony and Denon steps in sequence
// ---------------------------------------------------------------------------
async function runScene(scene, hubs, receivers) {
  for (const step of scene.steps || []) {
    if (step.delay) { await sleep(Math.min(Number(step.delay), 30000)); continue; }
    if (step.harmony != null) {
      const hub = hubs[step.harmony];
      if (!hub) throw new Error(`scene "${scene.name}": no Harmony hub ${step.harmony}`);
      if (step.activity != null) await hub.startActivity(step.activity);
      if (step.command) {
        const action = hub.findAction({ deviceId: step.device, command: step.command });
        if (!action) throw new Error(`scene "${scene.name}": command ${step.command} not found`);
        await hub.pressAction(action);
      }
    }
    if (step.denon != null) {
      const rx = receivers[step.denon];
      if (!rx) throw new Error(`scene "${scene.name}": no receiver ${step.denon}`);
      if (step.volume != null) await rx.setVolume(step.zone || 'main', step.volume);
      if (step.cmd) await rx.command(step.cmd);
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP server: static files, JSON API, server-sent events
// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon',
};

function main() {
  const cfg = loadConfig();
  const hubs = (cfg.harmonyHubs || []).map((c, i) => new HarmonyHub(i, c));
  const receivers = (cfg.denonReceivers || []).map((c, i) => new DenonReceiver(i, c));
  const scenes = (cfg.scenes || []).map((s, i) => ({ id: i, name: s.name, icon: s.icon || null, steps: s.steps || [] }));

  const snapshot = () => JSON.stringify({
    harmony: hubs.map((h) => h.publicState()),
    denon: receivers.map((r) => r.publicState()),
    scenes: scenes.map(({ id, name, icon }) => ({ id, name, icon })),
  });

  const sseClients = new Set();
  let broadcastTimer = null;
  const broadcast = () => {
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      const data = `data: ${snapshot()}\n\n`;
      for (const res of sseClients) res.write(data);
    }, 100);
  };
  [...hubs, ...receivers].forEach((d) => d.on('change', broadcast));

  // Linked receivers follow their hub: on when an activity starts, standby when the hub turns off.
  for (const hub of hubs) {
    hub.on('power', async (on) => {
      for (const link of hub.linkedReceivers) {
        const rx = receivers[link.denon];
        if (!rx) continue;
        try {
          if (!on) {
            hub.log(`turning off ${rx.name}`);
            await rx.command('PWSTANDBY');
            continue;
          }
          hub.log(`turning on ${rx.name}`);
          const wasOn = rx.state.power === 'ON';
          await rx.command('PWON');
          if (link.input) {
            if (!wasOn) await sleep(3000); // a Denon ignores input changes while it wakes up
            const code = rx.inputCode(link.input);
            if (code) await rx.command(`SI${code}`);
            else hub.log(`input "${link.input}" not found on ${rx.name}`);
          }
        } catch (e) {
          hub.log(`linked receiver ${rx.name}: ${e.message}`);
        }
      }
    });
  }
  setInterval(() => { for (const res of sseClients) res.write(': keepalive\n\n'); }, 25000);

  const sendJson = (res, code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  };

  const readBody = (req) => new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { data += c; if (data.length > 1e5) { reject(new Error('body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('invalid JSON')); } });
    req.on('error', reject);
  });

  const pick = (list, idx) => {
    const item = list[Number(idx)];
    if (!item) { const e = new Error('not found'); e.status = 404; throw e; }
    return item;
  };

  async function api(req, res, parts) {
    const [, , kind, idx, action] = parts; // ['', 'api', kind, idx, action]
    if (req.method === 'GET' && kind === 'state') return sendJson(res, 200, JSON.parse(snapshot()));

    if (req.method === 'GET' && kind === 'events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(`retry: 2000\ndata: ${snapshot()}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (kind === 'harmony') {
      const hub = pick(hubs, idx);
      if (req.method === 'GET' && action === 'config') return sendJson(res, 200, hub.config || { activities: [], devices: [] });
      if (req.method === 'POST' && action === 'activity') {
        const { activityId } = await readBody(req);
        hub.startActivity(activityId).catch((e) => hub.log('activity failed:', e.message));
        return sendJson(res, 202, { ok: true });
      }
      if (req.method === 'POST' && action === 'command') {
        const body = await readBody(req);
        const act = body.action || hub.findAction(body);
        if (!act) return sendJson(res, 404, { error: 'command not found' });
        await hub.pressAction(act, body.holdMs);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && action === 'refresh') {
        await hub.loadConfig();
        await hub.refreshCurrent();
        return sendJson(res, 200, { ok: true });
      }
    }

    if (kind === 'denon') {
      const rx = pick(receivers, idx);
      if (req.method === 'POST' && action === 'command') {
        const { cmd } = await readBody(req);
        await rx.command(cmd);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && action === 'volume') {
        const { zone, value } = await readBody(req);
        await rx.setVolume(zone, value);
        return sendJson(res, 200, { ok: true });
      }
    }

    if (kind === 'scenes' && req.method === 'POST' && action === 'run') {
      const scene = pick(scenes, idx);
      runScene(scene, hubs, receivers).catch((e) => console.error('[scene]', e.message));
      return sendJson(res, 202, { ok: true });
    }

    sendJson(res, 404, { error: 'not found' });
  }

  function serveStatic(req, res, urlPath) {
    let rel = decodeURIComponent(urlPath);
    if (rel === '/' || rel === '') rel = '/index.html';
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname.startsWith('/api/')) await api(req, res, url.pathname.split('/'));
      else if (req.method === 'GET' || req.method === 'HEAD') serveStatic(req, res, url.pathname);
      else { res.writeHead(405); res.end(); }
    } catch (e) {
      if (!res.headersSent) sendJson(res, e.status || 500, { error: e.message });
    }
  });

  const port = Number(process.env.PORT || cfg.port || 8080);
  const host = cfg.bind || '0.0.0.0';
  server.listen(port, host, () => {
    console.log(`Home Remote running at http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
    hubs.forEach((h) => h.start());
    receivers.forEach((r) => r.start());
  });
}

main();
