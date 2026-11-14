'use strict';

const fs = require('fs');
const path = require('path');
const { atomicJson } = require('./application-data');

// 旧系统 SSH 配置可能引用迁移前的路径；兼容链接始终指向当前数据目录。
function migratePanelSshData(paths) {
  const legacy = path.join(path.dirname(paths.dataDir), 'panel-ssh');
  const target = path.join(paths.dataDir, 'panel-ssh');
  const marker = path.join(paths.coordinationDir, 'panel-ssh-migration.json');
  const stat = file => { try { return fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
  let old = stat(legacy), migrated = stat(target);
  if (!stat(marker) && !old) return;
  if (old?.isSymbolicLink()) {
    if (path.resolve(path.dirname(legacy), fs.readlinkSync(legacy)) !== path.resolve(target)) throw new Error('旧 SSH 数据链接指向异常，请人工核对');
    if (stat(marker)) fs.unlinkSync(marker);
    return;
  }
  if ((old && !old.isDirectory()) || (migrated && !migrated.isDirectory())) throw new Error('SSH 数据目录类型异常，请人工核对');
  if (old && migrated) throw new Error('新旧 SSH 数据目录同时存在，请人工核对后迁移');
  if (!old && !migrated) throw new Error('SSH 数据迁移状态异常，原目录和目标目录均不存在');
  if (!stat(marker)) atomicJson(marker, { version: 1 });
  if (old) {
    fs.mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
    fs.renameSync(legacy, target);
  }
  // 迁移过程中断后，标记使下次启动能补建链接；不覆盖任何已有路径。
  fs.symlinkSync(target, legacy, process.platform === 'win32' ? 'junction' : 'dir');
  fs.unlinkSync(marker);
}

module.exports = { migratePanelSshData };
