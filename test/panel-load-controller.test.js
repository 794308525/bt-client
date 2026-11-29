'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

test('首页启动和切换分组立即调度，停止后不继续旧队列', async () => {
  const panels = Array.from({ length: 12 }, (_, index) => ({ panel_id: index + 1 }));
  const pub = {
    M: () => ({ select: () => panels }),
    time: () => 1,
    lang: value => value,
    send_success: (_event, _channel, value) => value,
    send_error: (_event, _channel, value) => value,
    log: () => {},
  };
  const originalLoad = Module._load;
  const sent = [];
  let focused = true;
  const fakeWindow = { isFocused: () => focused, isDestroyed: () => false, webContents: {
    isDestroyed: () => false,
    getURL: () => 'http://localhost:8080/#/home',
    send: (channel, data) => sent.push({ channel, data }),
  } };
  let PanelController;
  try {
    Module._load = function (request, parent, isMain) {
      if (request === 'ee-core') return { Controller: class {} };
      if (request === '../class/public.js') return { pub };
      if (request === '../class/panel_api.js') return { PanelApi: class {
        get_network(callback) {
          callback({ load: { one: 0, five: 0, fifteen: 0 }, cpu: [0, 0],
            mem: { memRealUsed: 0, memTotal: 1 }, disk: [{ path: '/', size: [1, 0, 0, '0%'] }] }, null);
        }
      } };
      if (request === '../class/panel_app.js') return { PanelApp: class {} };
      if (request === '../class/device_probe.js') return { DeviceProbe: class { markReachable() {} } };
      if (request === '../service/panel-ssh') return { panelSshService: {} };
      if (request === 'electron') return {};
      if (request === 'ee-core/electron') return { mainWindow: fakeWindow };
      if (request === 'ee-core/services') return {};
      return originalLoad.apply(this, arguments);
    };
    PanelController = require('../electron/controller/panel');
  } finally {
    Module._load = originalLoad;
  }
  const controller = new PanelController();
  const started = [];
  const done = new Map();
  controller.sync_load = (_channel, panel, _callback, _force, finish) => {
    started.push(panel.panel_id);
    done.set(panel.panel_id, finish);
  };
  await controller.start_load({ channel: 'start', data: { panel_ids: panels.map(p => p.panel_id) } }, {});
  assert.deepEqual(started, [1, 2, 3, 4, 5, 6, 7, 8]);
  await controller.start_load({ channel: 'start', data: { panel_ids: [8, 12, 11] } }, {});
  done.get(1)();
  assert.deepEqual(started, [1, 2, 3, 4, 5, 6, 7, 8, 12]);
  await controller.stop_load({ channel: 'stop' }, {});
  done.get(2)();
  assert.equal(started.includes(11), false);
  PanelController.prototype.sync_load.call(controller, 'panel_loads_recv', {
    panel_id: 1, url: 'https://example.com:8888', api_token: 'test', server_id: '1', status: 0, ov: 0,
  }, null, true);
  const result = sent.find(item => item.channel === 'panel_loads_recv');
  assert.equal(result.data.is_open, true);
  focused = false;
  sent.length = 0;
  PanelController.prototype.sync_load.call(controller, 'panel_loads_recv', {
    panel_id: 1, url: 'https://example.com:8888', api_token: 'test', server_id: '1', status: 0, ov: 0,
  }, null, false);
  assert.ok(sent.some(item => item.channel === 'panel_loads_recv'));
  focused = true;

  const periodic = new PanelController();
  let finish;
  let timer;
  periodic.sync_load = (_channel, _panel, _callback, _force, done) => { finish = done; };
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  try {
    global.setTimeout = callback => { timer = callback; return 1; };
    global.clearTimeout = () => {};
    await periodic.start_load({ channel: 'start', data: { panel_ids: [1], cycle: 'test' } }, {});
    assert.equal(sent.at(-1).data.mode, 'foreground');
    timer();
    assert.equal(periodic.panelLoadMode, 'foreground');
    finish();
    timer();
    assert.equal(sent.at(-1).data.mode, 'background');
    assert.equal(sent.at(-1).data.cycle, 'test');
    await periodic.stop_load({ channel: 'stop' }, {});
  } finally {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  }
});
