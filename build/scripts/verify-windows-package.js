'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const asar = require('asar');
const { CLI_MANIFEST, executableName, sha256 } = require('../../electron/service/aliyun-cli');
const { productName, version } = require('../../package.json');

const out = path.resolve(__dirname, '../../out');
const app = path.join(out, 'win-unpacked');
const resources = path.join(app, 'resources');
const archive = path.join(resources, 'app.asar');
const installer = `${productName}-win-${version}-x64.exe`;
assert.deepEqual(fs.readdirSync(out).filter(name => /\.exe$/i.test(name)), [installer]);

const entries = asar.listPackage(archive).map(name => name.replaceAll('\\', '/').replace(/^\//, ''));
for (const entry of ['public/dist/index.html', 'public/electron/index.js', 'public/electron/class/application-data.js']) {
  assert(entries.includes(entry), `安装包缺少 ${entry}`);
}
for (const entry of [...entries, ...fs.readdirSync(resources, { recursive: true })]) {
  const name = entry.replaceAll('\\', '/');
  assert(!/^(data|logs|backup-state|苹果证书)(\/|$)|(^|\/)(node_gyp_bins|test_extension\.node)(\/|$)|\.(db|sqlite|hybackup|p12|pfx|mobileprovision|provisionprofile)$/i.test(name),
    `安装包包含不应分发的文件：${name}`);
}

const target = 'win32-x64';
const cli = path.join(resources, 'extraResources/aliyun-cli', target, executableName(target));
assert.equal(sha256(cli), CLI_MANIFEST[target].sha256, '阿里云 CLI 校验失败');

// 用打包后的 Electron 直接加载原生模块，检测架构和 ABI，不启动应用或打开业务数据库。
const modules = path.join(archive + '.unpacked', 'node_modules');
const pty = ['build/Release', 'prebuilds/win32-x64'].map(dir => path.join(modules, 'node-pty', dir, 'conpty.node')).find(file => fs.existsSync(file));
assert(pty, '安装包缺少 Windows 终端模块');
const bindings = [path.join(modules, 'better-sqlite3/build/Release/better_sqlite3.node'),
  path.join(modules, 'cpu-features/build/Release/cpufeatures.node'), pty];
execFileSync(path.join(app, productName + '.exe'), ['-e', `
  if (process.platform !== 'win32' || process.arch !== 'x64') process.exit(1);
  for (const binding of ${JSON.stringify(bindings)}) require(binding);
  console.log('Windows x64 native modules OK, ABI', process.versions.modules);
`], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit', timeout: 30000 });

const summary = `${installer} SHA256 ${sha256(path.join(out, installer))}\n`;
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
