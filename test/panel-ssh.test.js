'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { taskScript, newKey, PanelSshService } = require('../electron/service/panel-ssh');
const { pub } = require('../electron/class/public');
const { trustedFingerprint } = require('../electron/class/ssh-host-trust');
const { migratePanelSshData } = require('../electron/class/panel-ssh-migration');

test('SSH 授权脚本只追加自己的公钥，重试幂等且不会覆盖其他公钥', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-ssh-test-'));
  try {
    const ssh = path.join(dir, '.ssh'); fs.mkdirSync(ssh, { mode: 0o700 });
    const target = path.join(ssh, 'authorized_keys'), original = 'existing-key\n';
    fs.writeFileSync(target, original, { mode: 0o600 });
    const key = newKey();
    assert.ok(!(require('ssh2').utils.parseKey(key.privateKey) instanceof Error));
    const run = (operation, mockLease = true, appendBeforeLease = false) => {
      const cmd = taskScript({ operation, username: 'test', publicKey: key.publicKey, expires: Math.floor(Date.now() / 1000) + 60, nonce: 'test' });
      const encoded = cmd.match(/base64\.b64decode\('([^']+)'\)/)[1];
      const program = Buffer.from(encoded, 'base64').toString();
      const prelude = `import os,pwd,types,fcntl\npwd.getpwnam=lambda name: types.SimpleNamespace(pw_dir=${JSON.stringify(dir)},pw_uid=os.getuid(),pw_gid=os.getgid())\nos.geteuid=lambda: 0\n` + (mockLease ? `fcntl.F_SETLEASE=999999\noriginal_fcntl=fcntl.fcntl\ndef mocked_fcntl(fd,cmd,*args):\n if cmd==fcntl.F_SETLEASE:\n  ${appendBeforeLease ? `with open(${JSON.stringify(target)},'ab') as f: f.write(b'racing-key\\n')` : 'pass'}\n  return 0\n return original_fcntl(fd,cmd,*args)\nfcntl.fcntl=mocked_fcntl\n` : '');
      const result = spawnSync('python3', ['-c', prelude + program], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout.split('HUANYU_SSH_RESULT:')[1]);
    };
    assert.equal(run('add').outcome, 'added');
    assert.equal(run('add').outcome, 'already_present');
    assert.equal(fs.readFileSync(target, 'utf8'), original + key.publicKey + '\n');
    fs.appendFileSync(target, 'another-key\n');
    assert.equal(run('remove').ok, false);
    assert.equal(fs.readFileSync(target, 'utf8'), original + key.publicKey + '\nanother-key\n');
    fs.writeFileSync(target, original + key.publicKey + '\n');
    if (process.platform === 'darwin') { assert.equal(run('remove', false).ok, false); assert.equal(fs.readFileSync(target, 'utf8'), original + key.publicKey + '\n'); }
    assert.equal(run('remove', true, true).ok, false);
    assert.equal(fs.readFileSync(target, 'utf8'), original + key.publicKey + '\nracing-key\n');
    fs.writeFileSync(target, original + key.publicKey + '\n');
    assert.equal(run('remove').outcome, 'removed');
    assert.equal(fs.readFileSync(target, 'utf8'), original);
    assert.equal(run('remove').outcome, 'absent');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('撤销任务等待锁后过期时不能修改公钥', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-ssh-expired-'));
  try {
    fs.mkdirSync(path.join(dir, '.ssh'));
    const key = newKey(), target = path.join(dir, '.ssh', 'authorized_keys');
    fs.writeFileSync(target, key.publicKey + '\n');
    const cmd = taskScript({ operation: 'remove', username: 'test', publicKey: key.publicKey, expires: 100, nonce: 'test' });
    const program = Buffer.from(cmd.match(/base64\.b64decode\('([^']+)'\)/)[1], 'base64').toString();
    const prelude = `import os,pwd,types,fcntl,time\npwd.getpwnam=lambda name: types.SimpleNamespace(pw_dir=${JSON.stringify(dir)},pw_uid=os.getuid(),pw_gid=os.getgid())\nos.geteuid=lambda: 0\nfcntl.F_SETLEASE=999999\noriginal_fcntl=fcntl.fcntl\nfcntl.fcntl=lambda fd,cmd,*args: 0 if cmd==fcntl.F_SETLEASE else original_fcntl(fd,cmd,*args)\ntimes=iter([99,101])\ntime.time=lambda: next(times)\n`;
    const result = spawnSync('python3', ['-c', prelude + program], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(JSON.parse(result.stdout.split('HUANYU_SSH_RESULT:')[1]).error, /过期/);
    assert.equal(fs.readFileSync(target, 'utf8'), key.publicKey + '\n');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('旧 SSH 目录迁入业务数据并保留系统配置引用，中断后可恢复', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-ssh-migration-'));
  try {
    const paths = { dataDir: path.join(root, 'data'), coordinationDir: path.join(root, 'data-access') };
    const old = path.join(root, 'panel-ssh'), target = path.join(paths.dataDir, 'panel-ssh');
    fs.mkdirSync(old); fs.writeFileSync(path.join(old, 'key.pem'), 'key');
    migratePanelSshData(paths);
    assert.equal(fs.readFileSync(path.join(old, 'key.pem'), 'utf8'), 'key');
    assert.equal(fs.readFileSync(path.join(target, 'key.pem'), 'utf8'), 'key');
    fs.unlinkSync(old);
    fs.writeFileSync(path.join(paths.coordinationDir, 'panel-ssh-migration.json'), '{}');
    migratePanelSshData(paths);
    assert.equal(fs.readFileSync(path.join(old, 'key.pem'), 'utf8'), 'key');
    migratePanelSshData(paths);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('不能用其他地址或账号的密钥覆盖已有授权归属', async () => {
  const service = new PanelSshService(), panel = { panel_id: 1 };
  service.state = () => ({ config: { host: 'one.example', port: 22, username: 'root' }, publicKey: 'key', authorization: 'written' });
  service.paths = () => ({ key: 'unused' });
  await assert.rejects(service.connectLocked(1, panel, { host: 'two.example', port: 22, username: 'root' }), /原地址或账号/);
  await assert.rejects(service.connectLocked(1, panel, { host: 'one.example', port: 22, username: 'other' }), /原地址或账号/);
});

test('未知任务结果在有效期内不能清除并重新授权', async () => {
  const service = new PanelSshService();
  let saved;
  service.tasks = async () => [];
  service.save = (_, state) => { saved = structuredClone(state); };
  const state = { pending: { nonce: 'abc', name: 'temporary', expires: Math.floor(Date.now() / 1000) + 60, operation: 'add' } };
  await assert.rejects(service.recover({}, state), /结果未知/);
  assert.equal(saved.authorization, 'unknown');
  assert.equal(saved.pending.name, 'temporary');
});

test('取消创建中的任务后不会发起执行，清理后保留待确认状态', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-ssh-cancel-'));
  try {
    const service = new PanelSshService(), panel = { panel_id: 72, url: 'http://example.test' };
    service.panel = () => panel;
    service.directory = () => dir;
    service.info = () => ({ ...service.state(panel), pending: !!service.state(panel).pending });
    let task, executed = false;
    service.tasks = async () => task ? [task] : [];
    service.request = async (_, action, data) => {
      if (action === 'AddCrontab') { task = { id: 1, name: data.name }; service.cancelOperation(72); return { status: true, id: 1 }; }
      if (action === 'set_cron_status_all') { executed = true; return []; }
      if (action === 'GetLogs') return { status: false, msg: '当前日志为空' };
      if (action === 'DelCrontab') { task = undefined; return { status: true }; }
      throw new Error('unexpected action');
    };
    const result = await service.run(72, { host: 'example.test', port: 22, username: 'root' }, 'add');
    assert.equal(executed, false);
    assert.equal(task, undefined);
    assert.equal(result.pending, true);
    assert.equal(result.authorization, 'unknown');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('删除临时任务前保存执行结果，回查中断后仍可恢复', async () => {
  const service = new PanelSshService();
  let saved, reads = 0;
  service.save = (_, state) => { saved = structuredClone(state); };
  service.tasks = async () => { if (++reads === 1) return [{ id: 1, name: 'temporary' }]; throw new Error('network'); };
  service.request = async (_, action) => action === 'GetLogs'
    ? { status: true, msg: 'HUANYU_SSH_RESULT:{"nonce":"abc","ok":true,"outcome":"added"}' }
    : { status: true };
  const state = { pending: { nonce: 'abc', name: 'temporary', id: 1, operation: 'add', username: 'root' } };
  await assert.rejects(service.recover({}, state), /network/);
  assert.equal(saved.last_result.outcome, 'added');
  assert.equal(saved.pending.name, 'temporary');
});

test('面板地址和协议变化不改变 SSH 记录位置', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-ssh-path-'));
  try {
    const service = new PanelSshService(); service.directory = () => dir;
    assert.deepEqual(service.paths({ panel_id: 7, url: 'http://one.test' }), service.paths({ panel_id: 7, url: 'https://one.test' }));
    const config = { host: '127.0.0.1', username: 'root' };
    assert.equal(service.paths({ panel_id: 7 }, config).key, service.paths({ panel_id: 8 }, config).key);
    assert.notEqual(service.paths({ panel_id: 7 }, config).key, service.paths({ panel_id: 7 }, { ...config, username: 'other' }).key);
    service.save({ panel_id: 7, url: 'http://one.test' }, { config });
    const stale = service.state({ panel_id: 7, url: 'http://one.test' });
    service.migratePanelUrl(7, 'http://one.test', 'https://one.test');
    assert.equal(service.state({ panel_id: 7, url: 'https://one.test' }).panel_url, 'https://one.test');
    assert.throws(() => service.save({ panel_id: 7, url: 'http://one.test' }, stale), /地址已变化/);
    assert.throws(() => service.state({ panel_id: 7, url: 'https://other.test' }), /地址与原 SSH 记录不一致/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('保留到终端的主机指纹只适用于原地址、账号和密钥', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-ssh-trust-'));
  const oldData = process.env.BT_CLIENT_DATA_DIR, oldRuntime = process.env.BT_CLIENT_RUNTIME_DIR;
  try {
    process.env.BT_CLIENT_DATA_DIR = path.join(dir, 'data'); process.env.BT_CLIENT_RUNTIME_DIR = dir;
    const key = 'private', c = { ssh_id: 3, host: '127.0.0.1', port: 22, username: 'root', private_key: key };
    const crypto = require('crypto'); fs.mkdirSync(path.join(dir, 'data', 'ssh-host-trust'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'data', 'ssh-host-trust', 'terminal-3.json'), JSON.stringify({ ...c, private_key: undefined, key_hash: crypto.createHash('sha256').update(key).digest('hex'), fingerprint: 'SHA256:test' }));
    assert.equal(trustedFingerprint(c), 'SHA256:test');
    assert.equal(trustedFingerprint({ ...c, private_key: 'different' }), '');
    assert.equal(trustedFingerprint({ ...c, username: 'other' }), '');
  } finally {
    if (oldData === undefined) delete process.env.BT_CLIENT_DATA_DIR; else process.env.BT_CLIENT_DATA_DIR = oldData;
    if (oldRuntime === undefined) delete process.env.BT_CLIENT_RUNTIME_DIR; else process.env.BT_CLIENT_RUNTIME_DIR = oldRuntime;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('面板明确拒绝创建任务时返回原错误并允许重试', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-ssh-rejected-'));
  try {
    const service = new PanelSshService(), panel = { panel_id: 9, url: 'http://test' };
    service.panel = () => panel; service.directory = () => dir;
    service.info = () => ({ ...service.state(panel), pending: !!service.state(panel).pending });
    service.tasks = async () => [];
    service.request = async () => ({ status: false, msg: '接口权限不足' });
    const result = await service.run(9, { host: 'test.example', port: 22, username: 'root' }, 'add');
    assert.equal(result.pending, false);
    assert.equal(result.authorization, 'failed');
    assert.equal(result.message, '接口权限不足');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('同地址同账号的面板复用本机密钥', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-ssh-shared-'));
  try {
    const service = new PanelSshService(), panels = { 1: { panel_id: 1 }, 2: { panel_id: 2 } };
    service.panel = id => panels[id]; service.directory = () => dir;
    service.info = id => ({ ...service.state(panels[id]), pending: !!service.state(panels[id]).pending });
    let task;
    service.tasks = async () => task ? [task] : [];
    service.request = async (_, action, data) => {
      if (action === 'AddCrontab') { task = { id: 1, name: data.name }; return { status: true, id: 1 }; }
      if (action === 'set_cron_status_all') return [];
      if (action === 'GetLogs') return { status: true, msg: 'HUANYU_SSH_RESULT:' + JSON.stringify({ nonce: task.name.slice('hy-ssh-'.length), ok: true, outcome: 'added' }) };
      if (action === 'DelCrontab') { task = undefined; return { status: true }; }
      throw new Error('unexpected action');
    };
    const config = { host: '127.0.0.1', port: 22, username: 'root' };
    assert.equal((await service.run(1, config, 'add')).authorization, 'written');
    assert.equal((await service.run(2, config, 'add')).authorization, 'written');
    assert.equal(service.paths(panels[1]).key, service.paths(panels[2]).key);
    assert.equal(service.state(panels[1]).publicKey, service.state(panels[2]).publicKey);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('重试清理撤销任务时继续清理系统配置', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-ssh-cleanup-'));
  try {
    const service = new PanelSshService(), panel = { panel_id: 1 };
    service.panel = () => panel; service.directory = () => dir;
    service.info = () => service.state(panel); service.tasks = async () => [];
    const config = { host: '127.0.0.1', port: 22, username: 'root' }, block = '# BEGIN HUANYU SSH test\nexample\n# END HUANYU SSH test\n';
    let removed = false;
    service.system = { read: () => ({ text: block }), remove: () => { removed = true; } };
    service.save(panel, { config, scope: 'system', system: { block }, pending: { nonce: 'abc', name: 'task', operation: 'remove' }, last_result: { nonce: 'abc', ok: true } });
    const result = await service.cleanup(1);
    assert.equal(removed, true); assert.equal(result.authorization, 'revoked'); assert.equal(result.system, undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('删除面板时保留本机 SSH，且不覆盖同地址的其他账号', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-ssh-delete-'));
  const originalM = pub.M;
  const oldData = process.env.BT_CLIENT_DATA_DIR, oldRuntime = process.env.BT_CLIENT_RUNTIME_DIR;
  try {
    process.env.BT_CLIENT_DATA_DIR = path.join(dir, 'data'); process.env.BT_CLIENT_RUNTIME_DIR = dir;
    const service = new PanelSshService(), panel = { panel_id: 4, title: 'server', url: 'http://server' };
    service.directory = () => dir;
    let rows = [], next = 1, panelDeleted = false;
    pub.M = name => ({
      getAesKey: () => '0123456789abcdef',
      where: (sql, params) => ({
        find: () => name === 'panel_info' ? panel : undefined,
        select: () => rows.filter(row => row.host === params[0] && Number(row.port) === Number(params[1])),
        update: data => { const row = rows.find(item => item.ssh_id === params); Object.assign(row, data); return 1; },
        delete: () => { rows = rows.filter(item => item.ssh_id !== params); return 1; },
      }),
      insert: data => { rows.push({ ...data, ssh_id: next++ }); return 1; },
    });
    const state = { authorization: 'written', authorized_username: 'root', config: { host: '127.0.0.1', port: 22, username: 'root', proxy_id: 0 }, publicKey: 'public' };
    service.save(panel, state); fs.writeFileSync(service.paths(panel).key, 'private');
    await service.prepareRemoval(4, false, () => { panelDeleted = true; return 1; });
    assert.equal(panelDeleted, true); assert.equal(rows[0].private_key, 'private');
    assert.equal(fs.existsSync(service.paths(panel).key), true);
    rows = [{ ssh_id: 2, host: '127.0.0.1', port: 22, username: 'other', private_key: 'other-key' }]; panelDeleted = false;
    await assert.rejects(service.prepareRemoval(4, false, () => { panelDeleted = true; return 1; }), /其他账号/);
    assert.equal(panelDeleted, false); assert.equal(rows[0].private_key, 'other-key');
    rows = [{ ssh_id: 3, host: '127.0.0.1', port: 22, username: 'root', private_key: 'private' }];
    service.run = async () => { service.save(panel, { ...state, authorization: 'revoked' }); return { authorization: 'revoked', pending: false }; };
    await service.prepareRemoval(4, true, () => { panelDeleted = true; return 1; });
    assert.equal(panelDeleted, true); assert.equal(rows.length, 0);
    assert.equal(fs.existsSync(service.paths(panel, state.config).key), false);
  } finally {
    pub.M = originalM;
    if (oldData === undefined) delete process.env.BT_CLIENT_DATA_DIR; else process.env.BT_CLIENT_DATA_DIR = oldData;
    if (oldRuntime === undefined) delete process.env.BT_CLIENT_RUNTIME_DIR; else process.env.BT_CLIENT_RUNTIME_DIR = oldRuntime;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('撤销共享密钥时保留其他面板仍引用的本机私钥', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-ssh-shared-delete-'));
  const originalM = pub.M;
  try {
    const service = new PanelSshService(), panel = { panel_id: 1, url: 'http://one' }, other = { panel_id: 2, url: 'http://two' };
    const config = { host: '127.0.0.1', port: 22, username: 'root', proxy_id: 0 };
    const state = { authorization: 'written', authorized_username: 'root', config, publicKey: 'public' };
    service.directory = () => dir; service.save(panel, { ...state }); service.save(other, { ...state });
    fs.writeFileSync(service.paths(panel).key, 'private');
    pub.M = () => ({ where: () => ({ find: () => panel, select: () => [] }) });
    service.run = async () => { service.save(panel, { ...state, authorization: 'revoked' }); return { authorization: 'revoked', pending: false }; };
    const result = await service.prepareRemoval(1, true, () => 1);
    assert.match(result.notice, /本机密钥已保留/);
    assert.equal(fs.existsSync(service.paths(other).key), true);
    assert.equal(service.state(other).authorization, 'written');
  } finally { pub.M = originalM; fs.rmSync(dir, { recursive: true, force: true }); }
});
