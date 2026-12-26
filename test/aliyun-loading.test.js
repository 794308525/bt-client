'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { aliyunService } = require('../electron/service/aliyun');

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const stubWrites = t => {
  t.mock.method(aliyunService, 'updateResourceCount', () => {});
  t.mock.method(aliyunService, 'updateResourceStatus', () => {});
};

test('服务器列表合并并发请求，分批返回且保留完整结果', async t => {
  const id = 190001, gate = deferred();
  let calls = 0, active = 0, peak = 0;
  const progress = [];
  stubWrites(t);
  t.mock.method(aliyunService, 'getAccount', () => ({ account_id: id }));
  t.mock.method(aliyunService, 'getRegions', async (_, source) => Array.from({ length: 3 }, (_, index) => ({ region_id: `${source}-${index}` })));
  t.mock.method(aliyunService, 'fetchRegionInstances', async (_, source, region) => {
    calls++; active++; peak = Math.max(peak, active);
    await gate.promise; active--;
    return { items: [{ source, region_id: region.region_id, instance_id: region.region_id }], failures: [] };
  });
  const first = aliyunService.listServers(id, false, value => progress.push(value));
  const second = aliyunService.listServers(id, false);
  await tick();
  assert.equal(calls, 6);
  assert.equal(peak, 6);
  gate.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 6);
  assert.equal(a.data.length, 6);
  assert.deepEqual(a, b);
  assert.equal(progress.at(-1).completed, 6);
  assert.equal(progress.at(-1).data.length, 6);
  await aliyunService.listServers(id);
  assert.equal(calls, 6);
  aliyunService.clearResourceCache(id, 'domain');
  aliyunService.clearResourceCache(id, 'oss');
  await aliyunService.listServers(id);
  assert.equal(calls, 6);
});

test('缓存失效后旧服务器请求不能覆盖新的结果', async t => {
  const id = 190002, oldGate = deferred();
  let calls = 0;
  stubWrites(t);
  t.mock.method(aliyunService, 'getAccount', () => ({ account_id: id }));
  t.mock.method(aliyunService, 'getRegions', async (_, source) => source === 'ecs' ? [{ region_id: 'region' }] : []);
  t.mock.method(aliyunService, 'fetchRegionInstances', async () => {
    const call = ++calls;
    if (call === 1) await oldGate.promise;
    return { items: [{ source: 'ecs', region_id: 'region', instance_id: call === 1 ? 'old' : 'new' }], failures: [] };
  });
  const old = aliyunService.listServers(id);
  await tick();
  aliyunService.clearAccountCache(id);
  const fresh = await aliyunService.listServers(id);
  oldGate.resolve();
  await assert.rejects(old, /服务器数据已变化/);
  assert.equal(fresh.data[0].instance_id, 'new');
  assert.equal((await aliyunService.listServers(id)).data[0].instance_id, 'new');
  assert.equal(calls, 2);
});

test('域名基础列表不等待注册资料，最终补充到期信息', async t => {
  const id = 190003, gate = deferred(), progress = [];
  stubWrites(t);
  t.mock.method(aliyunService, 'getAccount', () => ({ account_id: id }));
  t.mock.method(aliyunService, 'createClients', () => ({ dns: { describeDomains: async () => ({ body: { domains: { domain: [{ domainName: 'example.test' }] }, totalCount: 1 } }) } }));
  t.mock.method(aliyunService, 'getRegisteredDomainMap', async () => { await gate.promise; return new Map([['example.test', { expiration_date: '2030-01-01', expiration_days: 10 }]]); });
  const result = aliyunService.listDomains(id, {}, value => progress.push(value));
  await tick();
  assert.equal(progress[0].data[0].expiration_pending, true);
  gate.resolve();
  assert.equal((await result).data[0].expiration_date, '2030-01-01');
});

test('域名注册资料查询失败或分页中断时不缓存残缺结果', async t => {
  const account = { account_id: 190050 };
  let calls = 0;
  t.mock.method(aliyunService, 'createClients', () => ({ domain: {
    queryDomainList: async () => {
      calls++;
      if (calls === 1) return { body: { data: { domain: [{ domainName: 'first.test' }] }, nextPage: true } };
      if (calls === 2) throw new Error('临时网络错误');
      return { body: { data: { domain: [{ domainName: 'fresh.test', expirationDate: '2030-01-01' }] }, nextPage: false } };
    },
  } }));
  t.mock.method(aliyunService, 'request', handler => handler());
  await assert.rejects(aliyunService.getRegisteredDomainMap(account), /临时网络错误/);
  const result = await aliyunService.getRegisteredDomainMap(account);
  assert.equal(calls, 3);
  assert.equal(result.has('first.test'), false);
  assert.equal(result.get('fresh.test').expiration_date, '2030-01-01');
});

test('OSS 基础列表、容量与流量独立返回，失败不丢失列表', async t => {
  const id = 190004, trafficGate = deferred(), statGate = deferred(), progress = [];
  let started = 0;
  stubWrites(t);
  t.mock.method(aliyunService, 'getAccount', () => ({ account_id: id }));
  t.mock.method(aliyunService, 'fetchOssBuckets', async () => [{ name: 'one', region: 'oss-cn-hangzhou' }, { name: 'two', region: 'oss-cn-hangzhou' }]);
  t.mock.method(aliyunService, 'getOssBucketTraffic', async () => { await trafficGate.promise; return { traffic: { one: { today: 1, yesterday: 2 } }, error: '', update_time: 1 }; });
  t.mock.method(aliyunService, 'createOssClient', (_, options) => ({ getBucketStat: async () => { started++; await statGate.promise; if (options.bucket === 'two') throw new Error('统计失败'); return { stat: { ObjectCount: 4, Storage: 100 } }; } }));
  const pending = aliyunService.listOssBuckets(id, {}, value => progress.push(value));
  await tick();
  assert.equal(progress[0].data.length, 2);
  assert.equal(progress[0].data[0].stat_pending, true);
  assert.equal(started, 2);
  statGate.resolve(); await tick();
  assert.equal(progress.at(-1).data[0].object_count, 4);
  assert.equal(progress.at(-1).data[0].traffic_pending, true);
  trafficGate.resolve();
  const result = await pending;
  assert.equal(result.data[0].today_traffic, 1);
  assert.equal(result.data[1].object_count, null);
  assert.ok(result.data[1].stat_error);
});

test('强制刷新不会复用正在进行的普通服务器查询', async t => {
  const id = 190005, gate = deferred();
  let calls = 0;
  stubWrites(t);
  t.mock.method(aliyunService, 'getAccount', () => ({ account_id: id }));
  t.mock.method(aliyunService, 'getRegions', async (_, source) => source === 'ecs' ? [{ region_id: 'region' }] : []);
  t.mock.method(aliyunService, 'fetchRegionInstances', async () => {
    const call = ++calls;
    if (call === 1) await gate.promise;
    return { items: [{ source: 'ecs', region_id: 'region', instance_id: String(call) }], failures: [] };
  });
  const first = aliyunService.listServers(id);
  await tick();
  const forced = aliyunService.listServers(id, true);
  gate.resolve();
  assert.equal((await first).data[0].instance_id, '1');
  assert.equal((await forced).data[0].instance_id, '2');
  assert.equal(calls, 2);
});

test('部分地域失败时保留其他地域结果并标明不完整', async t => {
  const id = 190009;
  stubWrites(t);
  t.mock.method(aliyunService, 'getAccount', () => ({ account_id: id }));
  t.mock.method(aliyunService, 'getRegions', async (_, source) => source === 'ecs' ? [{ region_id: 'ok' }, { region_id: 'failed' }] : []);
  t.mock.method(aliyunService, 'fetchRegionInstances', async (_, source, region) => {
    if (region.region_id === 'failed') throw new Error('地域查询失败');
    return { items: [{ source, region_id: region.region_id, instance_id: 'ok' }], failures: [] };
  });
  const result = await aliyunService.listServers(id, true);
  assert.equal(result.partial, true);
  assert.equal(result.count_complete, false);
  assert.equal(result.data.length, 1);
  assert.equal(result.failures[0].region_id, 'failed');
});

test('OSS 全局排序分页复用完整目录，强制刷新和写入失效后重新扫描', async t => {
  const id = 190006;
  let scans = 0;
  t.mock.method(aliyunService, 'getAccount', () => ({ account_id: id }));
  t.mock.method(aliyunService, 'createOssClient', () => ({
    list: async () => { scans++; return { objects: [{ name: 'a', size: 10 }, { name: 'b', size: 30 }, { name: 'c', size: 20 }], isTruncated: false }; },
    signatureUrl: () => '',
  }));
  const base = { bucket: 'example-bucket', region: 'oss-cn-hangzhou', page_size: 1, sort: 'size_desc' };
  assert.equal((await aliyunService.listOssObjects(id, { ...base, page: 1 })).data[0].name, 'b');
  assert.equal((await aliyunService.listOssObjects(id, { ...base, page: 2 })).data[0].name, 'c');
  assert.equal(scans, 1);
  await aliyunService.listOssObjects(id, { ...base, force: true });
  assert.equal(scans, 2);
  aliyunService.clearOssObjectCache(id, 'example-bucket');
  await aliyunService.listOssObjects(id, base);
  assert.equal(scans, 3);
});

test('CDN 基础域名列表先返回，接入状态完成后补齐', async t => {
  const id = 190007, gate = deferred(), progress = [];
  stubWrites(t);
  t.mock.method(aliyunService, 'getAccount', () => ({ account_id: id }));
  t.mock.method(aliyunService, 'createClients', () => ({ cdn: {
    describeUserDomains: async () => ({ body: { domains: { pageData: [{ domainName: 'example.test' }] }, totalCount: 1 } }),
    describeDomainCname: async () => { await gate.promise; return { body: { cnameDatas: { data: [{ domain: 'example.test', passed: 'true' }] } } }; },
  } }));
  const pending = aliyunService.listCdnDomains(id, {}, value => progress.push(value));
  await tick();
  assert.equal(progress[0].data[0].access_status, 'checking');
  gate.resolve();
  assert.equal((await pending).data[0].access_status, 'connected');
});

test('ESA 排行与时序分别调度，保留各接口结果', async t => {
  const id = 190008, gate = deferred(), started = [];
  let series = 0;
  t.mock.method(aliyunService, 'getAccount', () => ({ account_id: id }));
  t.mock.method(aliyunService, 'createClients', () => ({ esa: {
    describeSiteTimeSeriesData: async () => { started.push('series'); if (++series === 1) await gate.promise; return { body: { data: [] } }; },
    describeSiteTopData: async () => { started.push('top'); return { body: { data: [] } }; },
  } }));
  const pending = aliyunService.fetchEsaTrafficAnalytics(id, 1, { range: 'today', startTime: '2026-01-01T00:00:00Z', endTime: '2026-01-02T00:00:00Z', interval: '300' });
  await tick();
  assert.deepEqual(started.slice(0, 2).sort(), ['series', 'top']);
  gate.resolve();
  const result = await pending;
  assert.equal(series, 4);
  assert.equal(result.errors.length, 0);
});

test('账号卡片逐项更新，服务器部分失败时保留原数量', async t => {
  const { pub } = require('../electron/class/public');
  const id = 190010, gate = deferred(), progress = [], replay = [];
  const row = { account_id: id, balance: '10', balance_currency: 'CNY', server_count: 8, domain_count: 1, esa_count: 1, cdn_count: 1, oss_count: 1, resource_refresh_time: 0, resource_status: '{}' };
  let writes = 0;
  t.mock.method(pub, 'M', () => ({ where() { return this }, update(value) { writes++; Object.assign(row, value) }, find() { return { ...row } } }));
  t.mock.method(aliyunService, 'getAccount', () => ({ ...row }));
  t.mock.method(aliyunService, 'queryBalance', async () => ({ balance: '20', currency: 'CNY' }));
  t.mock.method(aliyunService, 'getDomainCount', async () => 4);
  t.mock.method(aliyunService, 'getEsaCount', async () => 2);
  t.mock.method(aliyunService, 'getCdnCount', async () => ({ count: 3, status: 'active' }));
  t.mock.method(aliyunService, 'getOssCount', async () => 1);
  t.mock.method(aliyunService, 'getResourceCount', async (_, source) => {
    await gate.promise;
    if (source === 'swas') throw new Error('地域失败');
    return { count: 3, failures: [] };
  });
  const first = aliyunService.refreshSummary(id, true, value => progress.push(value));
  await tick();
  assert.equal(progress[0].stage, 'queued');
  assert.ok(progress.some(item => item.key === 'balance' && item.fields.balance === '20'));
  assert.ok(progress.some(item => item.key === 'domain' && item.fields.domain_count === 4));
  assert.ok(!progress.some(item => item.key === 'server'));
  assert.equal(writes, 0);
  const second = aliyunService.refreshSummary(id, true, value => replay.push(value));
  assert.ok(replay.some(item => item.key === 'balance'));
  gate.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(progress.find(item => item.key === 'server').status, 'partial');
  assert.equal(a.server_count, 8);
  assert.equal(a.resource_status.server, 'partial');
  assert.equal(a.balance, '20');
  assert.equal(writes, 1);
  assert.deepEqual(a, b);
});

test('账号配置变化使正在刷新的旧任务失效，不写入过期结果', async t => {
  const { pub } = require('../electron/class/public');
  const id = 190011, gate = deferred();
  let writes = 0;
  t.mock.method(pub, 'M', () => ({ where() { return this }, update() { writes++ }, find() { return { account_id: id } } }));
  t.mock.method(aliyunService, 'getAccount', () => ({ account_id: id, resource_refresh_time: 0, resource_status: '{}' }));
  t.mock.method(aliyunService, 'queryBalance', async () => { await gate.promise; return { balance: '1', currency: 'CNY' } });
  t.mock.method(aliyunService, 'getDomainCount', async () => 0);
  t.mock.method(aliyunService, 'getEsaCount', async () => 0);
  t.mock.method(aliyunService, 'getCdnCount', async () => ({ count: 0, status: 'active' }));
  t.mock.method(aliyunService, 'getOssCount', async () => 0);
  t.mock.method(aliyunService, 'getResourceCount', async () => ({ count: 0, failures: [] }));
  const pending = aliyunService.refreshSummary(id, true);
  await tick();
  aliyunService.clearAccountCache(id);
  gate.resolve();
  await assert.rejects(pending, /账号配置已变化/);
  assert.equal(writes, 0);
});

test('账号概览最多同时启动十二项，同账号普通刷新后强制刷新会重新查询', async t => {
  const gate = deferred(), started = [];
  let active = 0, peak = 0;
  t.mock.method(aliyunService, 'refreshSummaryNow', async (id, force) => {
    started.push({ id, force }); active++; peak = Math.max(peak, active);
    await gate.promise; active--;
    return { id, force };
  });
  const requests = Array.from({ length: 14 }, (_, index) => aliyunService.refreshSummary(190020 + index, false));
  await tick();
  assert.equal(started.length, 12);
  assert.equal(peak, 12);
  const forced = aliyunService.refreshSummary(190020, true);
  gate.resolve();
  await Promise.all(requests);
  assert.equal((await forced).force, true);
  assert.equal(started.filter(item => item.id === 190020).length, 2);
});

test('地域扫描占满时后续账号仍能收到余额，服务器计数等待两种实例都完成', async t => {
  const { pub } = require('../electron/class/public');
  const gate = deferred(), balances = new Set(), rows = new Map();
  const ids = Array.from({ length: 13 }, (_, i) => 191000 + i);
  for (const id of ids) rows.set(id, { account_id: id, resource_status: '{}' });
  t.mock.method(pub, 'M', () => ({
    where(_, id) { this.row = rows.get(id); return this; },
    update(value) { Object.assign(this.row, value); },
    find() { return { ...this.row }; },
  }));
  t.mock.method(aliyunService, 'getAccount', id => ({ ...rows.get(id) }));
  t.mock.method(aliyunService, 'queryBalance', async () => ({ balance: '10', currency: 'CNY' }));
  t.mock.method(aliyunService, 'getDomainCount', async () => 0);
  t.mock.method(aliyunService, 'getEsaCount', async () => 0);
  t.mock.method(aliyunService, 'getCdnCount', async () => ({ count: 0, status: 'active' }));
  t.mock.method(aliyunService, 'getOssCount', async () => 0);
  t.mock.method(aliyunService, 'getRegions', async () => Array.from({ length: 7 }, (_, i) => ({ region_id: 'test-' + i })));
  let active = 0, peak = 0;
  const instances = async () => {
    active++;
    peak = Math.max(active, peak);
    await gate.promise;
    active--;
    return { body: { totalCount: 1 } };
  };
  t.mock.method(aliyunService, 'createClients', () => ({ ecs: { describeInstances: instances } }));
  t.mock.method(aliyunService, 'createSwasClient', () => ({ listInstances: instances }));
  const requests = ids.map(id => aliyunService.refreshSummary(id, false, progress => {
    if (progress.key === 'balance') balances.add(id);
  }));
  await tick();
  const beforeRelease = [balances.size, active];
  gate.resolve();
  const results = await Promise.all(requests);
  assert.deepEqual(beforeRelease, [ids.length, 32]);
  assert.equal(peak, 32);
  assert.ok(results.every(row => row.server_count === 14));
});

test('自动概览仅复用近期空地域，手动全查优先已有实例，失败或过期后重新探测', async t => {
  const account = { account_id: 191100 }, calls = [];
  let now = Date.now(), fail = false;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(aliyunService, 'getRegions', async () => [{ region_id: 'empty' }, { region_id: 'busy' }]);
  t.mock.method(aliyunService, 'createSwasClient', (_, region) => ({
    async listInstances() {
      calls.push(region);
      if (fail && region === 'empty') throw new Error('查询失败');
      return { body: { totalCount: region === 'busy' ? 2 : 0 } };
    },
  }));
  const read = async (force = false) => {
    calls.length = 0;
    now += 300000;
    return aliyunService.getResourceCount(account, 'swas', undefined, undefined, force);
  };
  assert.equal((await read()).count, 2);
  assert.deepEqual(calls, ['empty', 'busy']);
  await read();
  assert.deepEqual(calls, ['busy']);
  fail = true;
  assert.equal((await read(true)).failures.length, 1);
  assert.deepEqual(calls, ['busy', 'empty']);
  fail = false;
  await read();
  assert.deepEqual(calls, ['busy', 'empty']);
  await read();
  assert.deepEqual(calls, ['busy']);
  now += 300000;
  await read();
  assert.deepEqual(calls, ['busy', 'empty']);
});

test('余额按 OSS 返回的归属分别限速，同一归属共用间隔，限流后退避重试', async t => {
  const accounts = [191201, 191202, 191203].map(account_id => ({ account_id }));
  const waits = [];
  let now = Date.now(), calls = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(global, 'setTimeout', (resolve, ms) => { waits.push(ms); now += ms; resolve(); });
  t.mock.method(aliyunService, 'createOssClient', account => ({
    listBuckets: async () => ({ owner: { id: account === accounts[2] ? 'second' : 'first' }, buckets: [] }),
  }));
  t.mock.method(aliyunService, 'createClients', () => ({ bss: {
    queryAccountBalance: async () => ++calls === 3
      ? { body: { success: false, code: 'Throttling.User' } }
      : { body: { data: { availableAmount: '10' } } },
  } }));
  for (const account of accounts) assert.equal(await aliyunService.getOssCount(account), 0);
  await aliyunService.queryBalance(accounts[0]);
  await aliyunService.queryBalance(accounts[2]);
  assert.deepEqual(waits, []);
  assert.equal((await aliyunService.queryBalance(accounts[1])).balance, '10');
  assert.equal(calls, 4);
  assert.equal(waits[0], 110);
  assert.ok(waits[1] >= 1000);
});

test('概览结束时不会覆盖期间单独刷新的新余额', async t => {
  const { pub } = require('../electron/class/public');
  const id = 190030, gate = deferred();
  const row = { account_id: id, balance: 'old', balance_refresh_time: 0, resource_refresh_time: 0, resource_status: '{}' };
  t.mock.method(pub, 'M', () => ({ where() { return this }, update(value) { Object.assign(row, value) }, find() { return { ...row } } }));
  t.mock.method(aliyunService, 'getAccount', () => ({ ...row }));
  t.mock.method(aliyunService, 'queryBalance', async () => ({ balance: 'summary', currency: 'CNY' }));
  t.mock.method(aliyunService, 'getDomainCount', async () => 0);
  t.mock.method(aliyunService, 'getEsaCount', async () => 0);
  t.mock.method(aliyunService, 'getCdnCount', async () => ({ count: 0, status: 'active' }));
  t.mock.method(aliyunService, 'getOssCount', async () => 0);
  t.mock.method(aliyunService, 'getResourceCount', async () => { await gate.promise; return { count: 0, failures: [] } });
  const pending = aliyunService.refreshSummary(id, true);
  await tick();
  row.balance = 'newer';
  row.balance_refresh_time = Math.floor(Date.now() / 1000) + 2;
  gate.resolve();
  assert.equal((await pending).balance, 'newer');
});

test('资源变更或独立查询完成后，旧概览不能覆盖新数量和状态', async t => {
  const { pub } = require('../electron/class/public');
  const id = 190051, gate = deferred(), progress = [];
  const row = { account_id: id, balance: '0', balance_currency: 'CNY', server_count: 0,
    domain_count: 0, esa_count: 0, cdn_count: 1, oss_count: 1, resource_refresh_time: 0, resource_status: '{}' };
  t.mock.method(pub, 'M', () => ({ where() { return this }, field() { return this },
    update(value) { Object.assign(row, value) }, find() { return { ...row } } }));
  t.mock.method(aliyunService, 'getAccount', () => ({ ...row }));
  t.mock.method(aliyunService, 'queryBalance', async () => ({ balance: '0', currency: 'CNY' }));
  t.mock.method(aliyunService, 'getDomainCount', async () => 0);
  t.mock.method(aliyunService, 'getEsaCount', async () => 0);
  t.mock.method(aliyunService, 'getCdnCount', async () => { await gate.promise; return { count: 1, status: 'active' }; });
  t.mock.method(aliyunService, 'getOssCount', async () => { await gate.promise; return 1; });
  t.mock.method(aliyunService, 'getResourceCount', async () => ({ count: 0, failures: [] }));
  const pending = aliyunService.refreshSummary(id, true, value => progress.push(value));
  await tick();
  aliyunService.clearResourceCache(id, 'cdn');
  aliyunService.updateResourceCount(id, 'cdn_count', 0);
  aliyunService.updateResourceCount(id, 'oss_count', 2);
  gate.resolve();
  const result = await pending;
  assert.equal(result.cdn_count, 0);
  assert.equal(result.oss_count, 2);
  assert.equal(result.resource_refresh_time, 0);
  assert.equal(progress.some(item => item.key === 'cdn' || item.key === 'oss'), false);
});

test('手动刷新提升尚未开始的自动刷新，不重复请求', async t => {
  const gate = deferred(), started = [];
  t.mock.method(aliyunService, 'refreshSummaryNow', async (id, force) => {
    started.push({ id, force });
    await gate.promise;
    return { id, force };
  });
  const blockers = Array.from({ length: 12 }, (_, i) => aliyunService.refreshSummary(192000 + i, false));
  await tick();
  const automatic = aliyunService.refreshSummary(190043, false);
  const manual = aliyunService.refreshSummary(190043, true);
  await tick();
  assert.equal(started.filter(item => item.id === 190043).length, 0);
  gate.resolve();
  await Promise.all(blockers);
  const [first, second] = await Promise.all([automatic, manual]);
  assert.equal(first.force, true);
  assert.deepEqual(first, second);
  assert.equal(started.filter(item => item.id === 190043).length, 1);
});
