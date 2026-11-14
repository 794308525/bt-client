'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { claimWork } = require('../class/application-data');

function quote(value) { return '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%') + '"'; }
function blockFor(id, config, keyPath) {
  return `# BEGIN HUANYU SSH ${id}\nMatch originalhost ${config.host} user ${config.username}\n  HostName ${config.host}\n  Port ${config.port}\n  IdentityFile ${quote(keyPath)}\n  IdentitiesOnly yes\nMatch all\n# END HUANYU SSH ${id}\n`;
}
function occurrences(text, value) { return text.split(value).length - 1; }

class SystemSshConfig {
  constructor(options = {}) {
    this.home = options.home || os.homedir();
    this.exec = options.exec || execFileSync;
    this.mas = options.mas ?? !!process.mas;
  }
  location() { return path.join(this.home, '.ssh', 'config'); }
  read() {
    const file = this.location(), dir = path.dirname(file);
    try { if (!fs.lstatSync(dir).isDirectory()) throw new Error('系统 SSH 目录不是普通目录，未修改配置'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    let st;
    try { st = fs.lstatSync(file); }
    catch (error) { if (error.code === 'ENOENT') return { file, dir, existed: false, text: '', mode: 0o600 }; throw error; }
    if (!st.isFile()) throw new Error('系统 SSH 配置不是普通文件，未修改配置');
    if (st.size > 1024 * 1024) throw new Error('系统 SSH 配置过大，未修改配置');
    return { file, dir, existed: true, text: fs.readFileSync(file, 'utf8'), mode: st.mode & 0o777 };
  }
  write(original, text) {
    fs.mkdirSync(original.dir, { recursive: true, mode: 0o700 });
    const current = this.read();
    if (current.existed !== original.existed || current.text !== original.text) throw new Error('系统 SSH 配置已变化，请重新操作');
    const tmp = path.join(original.dir, `.huanyu-${crypto.randomBytes(8).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(tmp, text, { mode: original.mode, flag: 'wx' });
      fs.chmodSync(tmp, original.mode);
      const check = this.read();
      if (check.existed !== original.existed || check.text !== original.text) throw new Error('系统 SSH 配置已变化，请重新操作');
      fs.renameSync(tmp, original.file);
    } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
  }
  verify(config, keyPath) {
    let text;
    try { text = this.exec('ssh', ['-G', '-l', config.username, config.host], { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 }); }
    catch { throw new Error('无法检查系统 SSH 配置，请确认系统已安装 ssh'); }
    const fields = {};
    for (const line of text.split(/\r?\n/)) {
      const index = line.indexOf(' '); if (index < 0) continue;
      const key = line.slice(0, index), value = line.slice(index + 1);
      (fields[key] ||= []).push(value);
    }
    if (fields.user?.[0] !== config.username || Number(fields.port?.[0]) !== config.port || fields.hostname?.[0] !== config.host || fields.identitiesonly?.[0] !== 'yes' || !fields.identityfile?.includes(keyPath)) {
      throw new Error('现有系统 SSH 配置与此连接冲突，请手动调整后重试');
    }
  }
  find(id, config, keyPath) {
    if (this.mas) return null;
    const before = this.read(), marker = `# BEGIN HUANYU SSH ${id}`, block = blockFor(id, config, keyPath);
    if (!before.text.includes(marker)) return null;
    if (occurrences(before.text, marker) !== 1 || occurrences(before.text, block) !== 1) throw new Error('系统 SSH 配置已被修改，请人工核对');
    return { block, file: before.file, created: false };
  }
  set(id, config, keyPath, previous) {
    if (this.mas) throw new Error('商店版受沙盒限制，无法自动修改系统 SSH 配置');
    if (config.proxy_id) throw new Error('当前连接使用代理，系统 SSH 请自行配置对应代理');
    const release = claimWork('system-ssh-config');
    try {
      const before = this.read();
      let block = blockFor(id, config, keyPath);
      let text = before.text;
      if (previous?.block) {
        if (occurrences(text, previous.block) !== 1) {
          const recovered = this.find(id, config, keyPath);
          if (recovered) { this.verify(config, keyPath); return recovered; }
          previous = null;
        } else {
          if (previous.block.startsWith('\n')) block = '\n' + block;
          text = text.replace(previous.block, block);
        }
      }
      if (!previous?.block) {
        const recovered = this.find(id, config, keyPath);
        if (recovered) { this.verify(config, keyPath); return recovered; }
        if (text && !text.endsWith('\n')) block = '\n' + block;
        text += block;
      }
      if (text !== before.text) this.write(before, text);
      try { this.verify(config, keyPath); }
      catch (error) {
        if (text !== before.text) {
          try {
            const current = this.read();
            if (current.text !== text) throw new Error('配置已被其他程序修改');
            this.write(current, before.text);
          } catch { throw new Error(`${error.message}；自动回退未完成，请检查系统 SSH 配置`); }
        }
        throw error;
      }
      return { block, file: before.file, created: previous?.created ?? !before.existed };
    } finally { release(); }
  }
  remove(previous) {
    if (!previous?.block) return;
    if (this.mas) throw new Error('商店版无法自动修改系统 SSH 配置');
    const release = claimWork('system-ssh-config');
    try {
      const before = this.read();
      if (occurrences(before.text, previous.block) !== 1) {
        const marker = previous.block.match(/# BEGIN HUANYU SSH ([a-zA-Z0-9]+)/)?.[0];
        if (marker && !before.text.includes(marker)) return;
        throw new Error('原系统 SSH 配置已被修改，请人工核对');
      }
      this.write(before, before.text.replace(previous.block, ''));
    } finally { release(); }
  }
}

module.exports = { SystemSshConfig, blockFor };
