'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { SystemSshConfig } = require('../electron/service/system-ssh-config');
const { PanelSshService } = require('../electron/service/panel-ssh');

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'system-ssh-test-'));
  const file = path.join(home, '.ssh', 'config');
  fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  const system = new SystemSshConfig({ home, mas: false, exec: (_, args, options) => execFileSync('ssh', ['-G', '-F', file, ...args.slice(1)], options) });
  return { home, file, system };
}

test('系统 SSH 配置只添加和移除本软件的配置块', () => {
  const { home, file, system } = fixture();
  try {
    const original = 'Host other\n  User someone'; fs.writeFileSync(file, original, { mode: 0o640 });
    const key = path.join(home, 'private key.pem');
    const config = { host: '127.0.0.1', username: 'root', port: 2222, proxy_id: 0 };
    const state = system.set('test', config, key);
    assert.ok(fs.readFileSync(file, 'utf8').startsWith(original));
    const otherUser = execFileSync('ssh', ['-G', '-F', file, '-l', 'other', config.host], { encoding: 'utf8' });
    assert.doesNotMatch(otherUser, /identityfile .*private key\.pem/);
    system.remove(state);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('已有配置冲突时恢复原文件，用户修改过的配置不覆盖', () => {
  const { home, file, system } = fixture();
  try {
    const original = 'Host *\n  Port 2222\n'; fs.writeFileSync(file, original);
    const config = { host: '127.0.0.1', username: 'root', port: 22, proxy_id: 0 };
    assert.throws(() => system.set('test', config, path.join(home, 'key')), /冲突/);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    fs.writeFileSync(file, 'Host other\n  User someone\n');
    const state = system.set('test', config, path.join(home, 'key'));
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('IdentitiesOnly yes', 'IdentitiesOnly no'));
    const modified = fs.readFileSync(file, 'utf8');
    assert.throws(() => system.remove(state), /已被修改/);
    assert.equal(fs.readFileSync(file, 'utf8'), modified);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('同一地址和账号只保留最新配置，旧面板不能删除新配置', () => {
  const { home, file, system } = fixture();
  try {
    fs.writeFileSync(file, '');
    const service = new PanelSshService(); service.directory = () => home; service.system = system;
    const config = { host: '127.0.0.1', username: 'root', port: 22, proxy_id: 0 };
    const p1 = { panel_id: 1 }, p2 = { panel_id: 2 };
    const s1 = { config, scope: 'system' }, s2 = { config, scope: 'system' };
    const id = service.systemId(config), key1 = path.join(home, 'one.pem'), key2 = path.join(home, 'two.pem');
    s1.system = system.set(id, config, key1, service.currentSystemBlock(p1, s1, config)); service.save(p1, s1);
    s2.system = system.set(id, config, key2, service.currentSystemBlock(p2, s2, config)); service.save(p2, s2);
    const configured = fs.readFileSync(file, 'utf8');
    assert.equal(configured.split('# BEGIN HUANYU SSH').length - 1, 1);
    assert.ok(configured.includes('two.pem')); assert.ok(!configured.includes('one.pem'));
    service.removeSystemConfig(p1, s1);
    assert.equal(fs.readFileSync(file, 'utf8'), configured);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('系统配置写入后状态丢失可重新识别', () => {
  const { home, file, system } = fixture();
  try {
    fs.writeFileSync(file, '');
    const config = { host: '127.0.0.1', username: 'root', port: 22, proxy_id: 0 }, key = path.join(home, 'key');
    system.set('test', config, key);
    const recovered = system.set('test', config, key);
    system.remove(recovered);
    assert.equal(fs.readFileSync(file, 'utf8'), '');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
