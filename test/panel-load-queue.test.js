'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PanelLoadQueue } = require('../electron/class/panel_load_queue');
const { DeviceProbe } = require('../electron/class/device_probe');

test('切换分组后先处理新分组，已在途请求不重复且占用并发名额', () => {
  const started = [];
  const done = new Map();
  const queue = new PanelLoadQueue((panel, finish) => {
    started.push(panel.panel_id);
    done.set(panel.panel_id, finish);
  }, 2);
  queue.replace([1, 2, 3, 4].map(panel_id => ({ panel_id })));
  assert.deepEqual(started, [1, 2]);
  queue.replace([2, 5, 6].map(panel_id => ({ panel_id })));
  done.get(1)();
  assert.deepEqual(started, [1, 2, 5]);
  done.get(2)();
  assert.deepEqual(started, [1, 2, 5, 6]);
  done.get(2)();
  assert.equal(queue.inFlight.size, 2);
});

test('停止后清空待处理任务，恢复时仍等待旧请求释放名额', () => {
  const started = [];
  const done = new Map();
  const queue = new PanelLoadQueue((panel, finish) => {
    started.push(panel.panel_id);
    done.set(panel.panel_id, finish);
  }, 1);
  queue.replace([{ panel_id: 1 }, { panel_id: 2 }]);
  queue.stop();
  queue.replace([{ panel_id: 3 }]);
  assert.deepEqual(started, [1]);
  done.get(1)();
  assert.deepEqual(started, [1, 3]);
});

test('同步结束或失败的任务释放名额并继续处理后续请求', () => {
  const started = [];
  const queue = new PanelLoadQueue((panel, finish) => {
    started.push(panel.panel_id);
    if (panel.panel_id === 1) throw new Error('invalid panel');
    finish();
  }, 2);
  queue.replace(Array.from({ length: 2000 }, (_, index) => ({ panel_id: index + 1 })));
  assert.equal(started.length, 2000);
  assert.equal(queue.inFlight.size, 0);
  assert.equal(queue.pending.length, 0);
});

test('进度仅统计当前分组，包括复用在途请求和本轮失败', () => {
  const changes = [];
  const done = new Map();
  const queue = new PanelLoadQueue((panel, finish) => done.set(panel.panel_id, finish), 2,
    progress => changes.push(progress));
  queue.replace([{ panel_id: 1 }, { panel_id: 2 }, { panel_id: 3 }]);
  queue.replace([{ panel_id: 2 }, { panel_id: 4 }]);
  assert.deepEqual(changes.at(-1), { total: 2, completed: 0, failed: 0, running: 1, queued: 1 });
  done.get(1)();
  assert.deepEqual(changes.at(-1), { total: 2, completed: 0, failed: 0, running: 2, queued: 0 });
  done.get(2)('failed');
  done.get(4)();
  assert.deepEqual(changes.at(-1), { total: 2, completed: 2, failed: 1, running: 0, queued: 0 });
});

test('重连取消旧探测时释放队列，旧失败结果不会回放', () => {
  const probe = new DeviceProbe();
  const panel = { panel_id: 1, url: 'http://example.test' };
  let finishProbe, staleDelivered = false;
  probe.connect = (_panel, finish) => { finishProbe = finish; };
  const queue = new PanelLoadQueue((item, done) => {
    probe.probe(item, () => { staleDelivered = true; done(); }, () => done('cancelled'));
  }, 1);
  queue.replace([panel]);
  probe.reset(panel);
  assert.equal(queue.inFlight.size, 0);
  assert.equal(queue.finished.size, 1);
  probe.markReachable(panel);
  finishProbe('offline');
  assert.equal(staleDelivered, false);
  assert.equal(probe.getState(panel).status, 'online');
});
