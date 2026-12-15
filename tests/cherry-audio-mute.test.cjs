const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function setup() {
  const events = [], requests = [];
  const context = vm.createContext({
    console: { log() {}, error() {} }, EventTarget,
    Event: class {},
    BasicDeviceInfo: class { constructor(id) { this.DeviceID = id; } },
    BasicRoomInfo: class { constructor(id) { this.RoomID = id; } },
    APIService: { building: 'ITB', roomName: '1108', piHostname: 'ITB-1108-CP1' },
    window: { components: { display: {}, audioControl: { sliders: [] } } }
  });
  for (const [file, name] of [['command.js', 'CommandService'], ['data.js', 'DataService']]) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'cherry', 'services', file), 'utf8');
    vm.runInContext(`${source}\nglobalThis.${name} = ${name};`, context);
  }
  const command = new context.CommandService(null, null, {
    sendEvent(event) { events.push(JSON.parse(JSON.stringify(event))); }
  }, null);
  command.put = async body => { requests.push(JSON.parse(JSON.stringify(body))); return {}; };
  const devices = [
    { name: 'D1', muted: false, mixmute: false, mixlevel: 80 },
    { name: 'D2', muted: true, mixmute: false, mixlevel: 60 }
  ];
  const preset = { name: 'Displays', audioDevices: devices, masterVolume: 50, masterMute: false };
  return { command, preset, devices, events, requests, context };
}

test('master slider omits mute state when master mute is off even when an output is muted', async () => {
  const { command, preset, devices, events, requests } = setup();
  await command.setMasterVolume(50, preset);
  assert.deepEqual(requests, [
    { audioDevices: [{ name: 'D1', volume: 40 }, { name: 'D2', volume: 30 }] }
  ]);
  assert.equal(preset.masterMute, false);
  assert.equal(devices[1].muted, true);
  assert.deepEqual(events.map(e => e.Key), ['master-volume']);
});

test('master slider releases master mute once and preserves individual mix mutes', async () => {
  const { command, preset, devices, events, requests } = setup();
  preset.masterMute = true;
  devices[1].mixmute = true;
  await command.setMasterVolume(50, preset);
  assert.deepEqual(requests, [
    { audioDevices: [{ name: 'D1', volume: 40, muted: false }, { name: 'D2', volume: 30, muted: true }] }
  ]);
  assert.equal(preset.masterMute, false);
  assert.equal(devices[1].mixmute, true);
  assert.deepEqual(events.map(e => [e.Key, e.Value, e.Data]), [
    ['master-volume', '50', 'Displays'],
    ['master-mute', 'false', { preset: 'Displays', audioDevices: ['D1', 'D2'] }]
  ]);

  await command.setMasterVolume(60, preset);
  assert.deepEqual(requests[1], {
    audioDevices: [{ name: 'D1', volume: 48 }, { name: 'D2', volume: 36 }]
  });
  assert.equal(events.filter(e => e.Key === 'master-mute').length, 1);
});

test('failed master slider request retains master mute and restores volume without publishing', async () => {
  const { command, preset, events } = setup();
  preset.masterMute = true;
  command.put = async () => null;
  assert.equal(await command.setMasterVolume(75, preset), false);
  assert.equal(preset.masterVolume, 50);
  assert.equal(preset.masterMute, true);
  assert.deepEqual(events, []);
});

test('individual display mix sliders omit mute state regardless of master mute', async () => {
  for (const masterMute of [true, false]) {
    const { command, preset, devices, events, requests } = setup();
    preset.masterMute = masterMute;
    await command.setMixLevel(70, devices[1], preset);
    assert.deepEqual(requests, [
      { audioDevices: [{ name: 'D2', volume: 35 }] }
    ]);
    assert.equal(preset.masterMute, masterMute);
    assert.equal(devices[0].muted, false);
    assert.equal(devices[1].muted, true);
    assert.deepEqual(events.map(e => e.Key), ['mix-level']);
  }
});

test('master mute identifies its preset outputs and preserves individual mix mutes', async () => {
  const { command, preset, devices, events, requests } = setup();
  devices[1].mixmute = true;
  await command.setMasterMute(true, preset);
  await command.setMasterMute(false, preset);
  assert.deepEqual(requests.map(r => r.audioDevices.map(d => d.muted)), [[true, true], [false, true]]);
  assert.deepEqual(events.map(e => [e.Key, e.Value, e.Data]), [
    ['master-mute', 'true', { preset: 'Displays', audioDevices: ['D1', 'D2'] }],
    ['master-mute', 'false', { preset: 'Displays', audioDevices: ['D1', 'D2'] }]
  ]);
});

test('mix mute targets its device and cannot bypass master mute; microphones remain independent', async () => {
  const { command, preset, devices, events, requests } = setup();
  preset.masterMute = true;
  await command.setMixMute(false, devices[0], preset);
  await command.setMixMute(false, { name: 'MIC1', mixmute: true }, preset);
  assert.deepEqual(requests, [
    { audioDevices: [{ name: 'D1', muted: true }] },
    { audioDevices: [{ name: 'MIC1', muted: false }] }
  ]);
  assert.deepEqual(events.map(e => e.TargetDevice.DeviceID), ['ITB-1108-D1', 'ITB-1108-MIC1']);
  assert.deepEqual(events.map(e => e.Value), ['false', 'false']);
});

test('failed commands restore local intent and do not publish successful mute events', async () => {
  const { command, preset, devices, events } = setup();
  command.put = async () => null;
  assert.equal(await command.setMasterMute(true, preset), false);
  assert.equal(await command.setMixMute(true, devices[0], preset), false);
  assert.equal(preset.masterMute, false);
  assert.equal(devices[0].mixmute, false);
  assert.deepEqual(events, []);
});

test('UI accepts scoped and legacy master events without clearing mute on volume updates', () => {
  const { context, preset } = setup();
  const data = new context.DataService(null);
  data.presets = [preset];
  data.updateMasterState('master-mute', 'true', { preset: 'Displays', audioDevices: ['D1', 'D2'] });
  assert.equal(preset.masterMute, true);
  data.updateMasterState('master-volume', '60', 'Displays');
  assert.equal(preset.masterMute, true);
  assert.equal(preset.masterVolume, 60);
  data.updateMasterState('master-mute', 'false', 'Displays');
  assert.equal(preset.masterMute, false);
});

test('mix intent updates do not overwrite observed hardware mute state', () => {
  const { context, devices } = setup();
  const data = new context.DataService(null);
  data.audioDevices = devices;
  data.update({ key: 'mix-mute', value: 'false', 'target-device': { deviceID: 'ITB-1108-D2' } });
  assert.equal(devices[1].mixmute, false);
  assert.equal(devices[1].muted, true);
});
