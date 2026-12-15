const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function event(key, value, device = 'Displays', data = 'Displays', timestamp) {
  return { key, value: String(value), 'target-device': { deviceID: `ITB-1108-${device}` }, data, timestamp };
}

function browser({ ready = true, volume = 52, muted = false } = {}) {
  const timers = [], sockets = [];
  function slider(id) {
    return {
      options: { id }, value: null, muted: null,
      setValue(value, callback) { assert.equal(callback, false); this.value = value; },
      setMuted(muted) { this.muted = muted; }
    };
  }
  class FakeSocket {
    constructor(url) { this.url = url; this.readyState = 0; sockets.push(this); }
    close() { this.readyState = 3; this.onclose?.(); }
    send() {}
  }
  const displayMaster = slider('master');
  const audioMaster = slider('master');
  const deviceSliders = [slider('D1'), slider('D2'), slider('MIC1')];
  const context = vm.createContext({
    console: { log() {}, error() {} }, EventTarget,
    CustomEvent: class extends Event { constructor(type) { super(type); } },
    WebSocket: FakeSocket,
    setTimeout(fn) { timers.push(fn); return timers.length; }, clearTimeout() {},
    APIService: {
      building: 'ITB', roomName: '1108', piHostname: 'ITB-1108-CP1',
      room: { uiconfig: { presets: [{ name: 'Displays', audioDevices: ['D1', 'D2'], independentAudioDevices: ['MIC1'] }] } }
    },
    window: { location: { protocol: 'https:', host: 'panel:8888' }, components: {
      display: { masterVolume: displayMaster }, audioControl: { sliders: [audioMaster, ...deviceSliders] }
    } }
  });
  for (const file of ['status.objects.js', 'objects.js', 'data.js', 'socket.js', 'command.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'cherry', 'services', file), 'utf8'), context);
  }
  vm.runInContext('globalThis.classes = {DataService, SocketService, CommandService};', context);
  const data = new context.classes.DataService(null);
  data.audioDevices = [
    { name: 'D1', volume, muted, mixlevel: 100, mixmute: false },
    { name: 'D2', volume, muted: true, mixlevel: 100, mixmute: false },
    { name: 'MIC1', volume: 35, muted: true, mixlevel: 100, mixmute: false }
  ];
  data.createPresets();
  data.panel = { preset: data.presets[0] };
  if (ready) context.window.DataService = data;
  const socket = new context.classes.SocketService();
  context.window.SocketService = socket;
  return { data, socket, context, timers, sockets, displayMaster, audioMaster, deviceSliders };
}

test('new browser initializes from physical volume, including zero, without treating auto-mute as master mute', () => {
  for (const volume of [0, 52, 100]) {
    const b = browser({ volume });
    b.data.renderMasterAudio();
    assert.equal(b.data.panel.preset.masterVolume, volume);
    assert.equal(b.displayMaster.value, volume);
    assert.equal(b.audioMaster.muted, false);
  }
});

test('late browser restores retained master, mix, and mute settings after initialization', () => {
  const b = browser({ ready: false });
  b.socket.handleMessage(JSON.stringify({ key: 'audio-state', data: [
    event('master-volume', 65), event('mix-level', 80, 'D1'), event('mix-level', 80, 'D2'),
    event('master-mute', true, 'Displays', { preset: 'Displays', audioDevices: ['D1', 'D2'] }),
    event('mix-mute', true, 'D1')
  ] }));
  b.socket.handleMessage(JSON.stringify(event('muted', true, 'D1')));
  b.context.window.DataService = b.data;
  b.socket.restoreAudioState();
  assert.equal(b.audioMaster.value, 65);
  assert.equal(b.displayMaster.muted, true);
  assert.equal(b.deviceSliders[0].value, 80);
  assert.equal(b.deviceSliders[0].muted, true);
  assert.equal(b.data.audioDevices[0].mixmute, true);
  assert.equal(b.socket.pendingAudio.size, 0);
});

test('a CP command updates other CPs and browsers through the actual serialized events without command feedback', async () => {
  const browsers = [browser(), browser(), browser()];
  const source = browsers[0];
  let writes = 0;
  const published = [];
  const command = new source.context.classes.CommandService(null, null, {
    sendEvent(outgoing) {
      const wire = JSON.parse(JSON.stringify(outgoing));
      published.push(wire);
      for (const b of browsers) b.socket.handleMessage(JSON.stringify(wire));
    }
  }, null);
  command.put = async body => {
    writes++;
    for (const device of body.audioDevices) {
      for (const key of ['volume', 'muted']) {
        if (!(key in device)) continue;
        for (const b of browsers) b.socket.handleMessage(JSON.stringify(event(key, device[key], device.name)));
      }
    }
    return {};
  };
  const preset = source.data.panel.preset;
  await command.setMasterVolume(70, preset);
  for (const b of browsers) {
    assert.equal(b.audioMaster.value, 70);
    assert.equal(b.displayMaster.value, 70);
    assert.equal(b.data.audioDevices[1].muted, true);
  }
  await command.setMasterMute(true, preset);
  await command.setMixLevel(60, source.data.audioDevices[0], preset);
  for (const b of browsers) {
    assert.equal(b.displayMaster.muted, true);
    assert.equal(b.audioMaster.muted, true);
    assert.equal(b.deviceSliders[0].value, 60);
  }
  await command.setMasterVolume(80, preset);
  for (const b of browsers) {
    assert.equal(b.data.panel.preset.masterMute, false);
    assert.equal(b.displayMaster.muted, false);
    assert.equal(b.audioMaster.muted, false);
    assert.equal(b.displayMaster.value, 80);
    assert.equal(b.audioMaster.value, 80);
  }
  assert.equal(published.filter(e => e.key === 'master-mute' && e.value === 'false').length, 1);
  assert.equal(writes, 4);
  assert.deepEqual(published[0]['event-tags'], ['ui-communication']);
  assert.equal(published[0]['target-device'].deviceID, 'ITB-1108-Displays');
  assert.equal(published[0]['affected-room'].roomID, 'ITB-1108');
});

test('physical microphone events update every visible slider and mute button', () => {
  const b = browser();
  b.socket.handleMessage(JSON.stringify(event('volume', 75, 'MIC1')));
  b.socket.handleMessage(JSON.stringify(event('muted', false, 'MIC1')));
  assert.equal(b.deviceSliders[2].value, 75);
  assert.equal(b.deviceSliders[2].muted, false);
});

test('events for inactive presets do not overwrite the current panel controls', () => {
  const b = browser();
  b.data.presets.push({ name: 'Other', masterVolume: 20, masterMute: false, audioDevices: [] });
  b.socket.handleMessage(JSON.stringify(event('master-volume', 90, 'Other', 'Other')));
  assert.equal(b.data.presets[1].masterVolume, 90);
  assert.equal(b.audioMaster.value, 52);
  b.data.panel.preset.volumeMatches = ['Other'];
  b.socket.handleMessage(JSON.stringify(event('master-volume', 80, 'Other', 'Other')));
  assert.equal(b.audioMaster.value, 80);
});

test('duplicate and older echoed settings cannot roll back a newer slider value', () => {
  const b = browser();
  b.socket.handleMessage(JSON.stringify(event('master-volume', 70, 'Displays', 'Displays', '2026-11-16T20:00:02Z')));
  b.socket.handleMessage(JSON.stringify(event('master-volume', 30, 'Displays', 'Displays', '2026-11-16T20:00:01Z')));
  assert.equal(b.audioMaster.value, 70);
});

test('CP presets with different names synchronize when they control the same outputs', () => {
  const b = browser();
  b.data.presets.push({ name: 'Other CP', masterVolume: 52, masterMute: false, audioDevices: b.data.audioDevices.slice(0, 2) });
  b.socket.handleMessage(JSON.stringify(event('master-volume', 80, 'Other CP', 'Other CP')));
  b.socket.handleMessage(JSON.stringify(event('master-mute', true, 'Other CP', { preset: 'Other CP', audioDevices: ['D1', 'D2'] })));
  assert.equal(b.audioMaster.value, 80);
  assert.equal(b.displayMaster.muted, true);
});

test('rebuilding models after a status refresh restores retained audio settings', () => {
  const b = browser();
  b.socket.handleMessage(JSON.stringify({ key: 'audio-state', data: [event('master-volume', 65), event('master-mute', true)] }));
  b.data.createOutputs = function () {
    this.audioDevices = [{ name: 'D1', volume: 52, muted: true }, { name: 'D2', volume: 52, muted: true }];
  };
  b.data.createPanels = function () { this.panel = { preset: this.presets[0] }; };
  b.data.rebuildFromStatus();
  assert.equal(b.data.panel.preset.masterVolume, 65);
  assert.equal(b.data.panel.preset.masterMute, true);
  assert.equal(b.audioMaster.value, 65);
});

test('reconnect refreshes hardware and replays newer buffered events over the HTTP response', async () => {
  const b = browser();
  let finish;
  b.context.window.APIService = { refreshRoomStatus: () => new Promise(resolve => { finish = resolve; }) };
  const refresh = b.socket.resyncAudio();
  b.socket.handleMessage(JSON.stringify({ key: 'audio-state', data: [event('master-volume', 65)] }));
  b.socket.handleMessage(JSON.stringify(event('volume', 80, 'MIC1')));
  finish({ audioDevices: [{ name: 'D1', volume: 65, muted: false }, { name: 'D2', volume: 65, muted: true }, { name: 'MIC1', volume: 25, muted: false }] });
  await refresh;
  assert.equal(b.audioMaster.value, 65);
  assert.equal(b.deviceSliders[2].value, 80);
  assert.equal(b.deviceSliders[2].muted, false);
  assert.equal(b.sockets[0].url, 'wss://panel:8888/websocket');
  b.sockets[0].close();
  assert.equal(b.timers.length, 1);
  b.timers[0]();
  assert.equal(b.sockets.length, 2);
  b.socket.connect();
  assert.equal(b.sockets.length, 2);
});

test('power-off discards retained settings from the previous room session', () => {
  const b = browser({ ready: false });
  b.socket.handleMessage(JSON.stringify(event('master-mute', true)));
  b.socket.handleMessage(JSON.stringify(event('power', 'standby', 'D1')));
  assert.equal(b.socket.audioSettings.size, 0);
  assert.equal(b.socket.pendingAudio.size, 0);
});

test('newly rendered master and grouped controls use synchronized values, including zero', () => {
  const b = browser({ volume: 0, muted: true });
  const captured = [];
  const node = { appendChild() {}, querySelector() { return node; } };
  b.context.document = { querySelector() { return node; }, createElement() { return { ...node }; } };
  b.context.window.VolumeSlider = class {
    constructor(container, options) {
      this.options = options;
      this.muteButton = { classList: { add() {} } };
      captured.push(this);
    }
    setMuted(muted) { this.muted = muted; }
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'cherry', 'components', 'audioControl', 'audioControl.js'), 'utf8');
  vm.runInContext(source, b.context);
  b.context.window.components.audioControl.populateMasterVolume();
  assert.equal(captured[0].options.value, 0);
  assert.equal(captured[0].muted, true);
  b.data.panel.preset.audioGroups = { Audio: ['D1', 'MIC1'] };
  b.data.audioDevices[0].mixlevel = 0;
  b.data.audioDevices[2].volume = 0;
  b.context.window.components.audioControl.populateAudioGroupings();
  assert.equal(captured[1].options.value, 0);
  assert.equal(captured[2].options.value, 0);
  const commands = [];
  b.context.window.CommandService = {
    setVolume(value) { commands.push(['volume', value]); },
    setMixLevel(value) { commands.push(['mix', value]); },
    setMixMute(value) { commands.push(['muted', value]); }
  };
  captured[2].options.onChange(75);
  assert.deepEqual(commands, [['volume', 75], ['muted', false]]);
});
