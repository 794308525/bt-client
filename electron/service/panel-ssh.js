'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { SocksClient } = require('socks');
const { pub } = require('../class/public');
const { PanelApi } = require('../class/panel_api');
const { PanelApp } = require('../class/panel_app');
const { processPaths, readJson, updateJson, atomicJson, claimWork } = require('../class/application-data');
const { CloudSshSession } = require('./cloud-ssh-session');
const { SystemSshConfig } = require('./system-ssh-config');
const { utils: sshUtils } = require('ssh2');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const identifier = () => crypto.randomBytes(16).toString('hex');
const sshString = value => { const b = Buffer.isBuffer(value) ? value : Buffer.from(value); const n = Buffer.alloc(4); n.writeUInt32BE(b.length); return Buffer.concat([n, b]); };
const mpint = value => { const b = Buffer.from(value, 'base64url'); return sshString(b[0] & 128 ? Buffer.concat([Buffer.from([0]), b]) : b); };

function newKey() {
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 3072, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const jwk = crypto.createPublicKey(pair.publicKey).export({ format: 'jwk' });
  const publicKey = `ssh-rsa ${Buffer.concat([sshString('ssh-rsa'), mpint(jwk.e), mpint(jwk.n)]).toString('base64')} huanyu-panel-ssh`;
  return { privateKey: pair.privateKey, publicKey };
}
function publicFromPrivate(privateKey) {
  const parsed = sshUtils.parseKey(privateKey);
  if (!parsed || Array.isArray(parsed) || parsed instanceof Error || !parsed.getPublicSSH()) throw new Error('本机 SSH 私钥无法解析');
  return `${parsed.type} ${parsed.getPublicSSH().toString('base64')} huanyu-panel-ssh`;
}

// 任务只修改本功能生成的一条公钥，不调整既有目录、文件或 SSH 配置。
function taskScript({ operation, username, publicKey, expires, nonce }) {
  const input = Buffer.from(JSON.stringify({ operation, username, publicKey, expires, nonce })).toString('base64');
  const python = `import os,sys,json,time,base64,pwd,stat,fcntl,signal\ndef lease_break(signum,frame): raise RuntimeError('授权文件正在被其他进程访问，请重试')\ndef task_timeout(signum,frame): raise RuntimeError('授权文件操作等待超时，请重试')\nsignal.signal(signal.SIGALRM,task_timeout); signal.alarm(20)\na=json.loads(base64.b64decode('${input}'))\nr={'nonce':a['nonce'],'ok':False}\ntry:\n if time.time()>a['expires']: raise Exception('任务已过期')\n if os.geteuid()!=0: raise Exception('计划任务没有 root 权限')\n u=pwd.getpwnam(a['username']); home=u.pw_dir; sd=os.path.join(home,'.ssh'); target=os.path.join(sd,'authorized_keys')\n if not os.path.exists(sd):\n  if a['operation']!='add': raise Exception('SSH 目录不存在')\n  os.mkdir(sd,0o700); os.chown(sd,u.pw_uid,u.pw_gid)\n st=os.lstat(sd)\n if not stat.S_ISDIR(st.st_mode) or st.st_uid!=u.pw_uid: raise Exception('SSH 目录类型或属主不符合预期')\n flags=os.O_RDWR|os.O_NOFOLLOW; created=False\n if a['operation']=='add': flags|=os.O_APPEND\n try: fd=os.open(target,flags)\n except FileNotFoundError:\n  if a['operation']!='add': raise\n  fd=os.open(target,flags|os.O_CREAT|os.O_EXCL,0o600); created=True\n try:\n  if created: os.fchown(fd,u.pw_uid,u.pw_gid)\n  fcntl.flock(fd,fcntl.LOCK_EX); st=os.fstat(fd)\n  if not stat.S_ISREG(st.st_mode) or st.st_uid!=u.pw_uid: raise Exception('授权文件类型或属主不符合预期')\n  if st.st_size>1048576: raise Exception('授权文件过大')\n  if a['operation']=='remove':\n   try:\n    signal.signal(signal.SIGIO,lease_break); fcntl.fcntl(fd,fcntl.F_SETLEASE,fcntl.F_WRLCK)\n   except (AttributeError,OSError): raise Exception('无法安全锁定授权文件，请稍后重试或手动移除')\n   st=os.fstat(fd)\n   if st.st_size>1048576: raise Exception('授权文件过大')\n  data=os.read(fd,st.st_size); key=a['publicKey'].encode(); lines=data.splitlines()\n  if a['operation']=='add':\n   if key in lines: r['outcome']='already_present'\n   else:\n    if data and not data.endswith(b'\\n'): raise Exception('授权文件末行不完整，请人工检查')\n    if time.time()>a['expires']: raise Exception('任务已过期')\n    os.lseek(fd,0,os.SEEK_END); os.write(fd,key+b'\\n'); os.fsync(fd); r['outcome']='added'\n  else:\n   suffix=key+b'\\n'\n   if key not in lines: r['outcome']='absent'\n   elif data.endswith(suffix):\n    current=os.lstat(target)\n    if (current.st_dev,current.st_ino)!=(st.st_dev,st.st_ino): raise Exception('授权文件已更换，请重试')\n    if time.time()>a['expires']: raise Exception('任务已过期')\n    os.ftruncate(fd,len(data)-len(suffix)); os.fsync(fd)\n    current=os.lstat(target)\n    if (current.st_dev,current.st_ino)!=(st.st_dev,st.st_ino): raise Exception('授权文件在撤销时被更换，请人工核查')\n    r['outcome']='removed'\n   else: raise Exception('公钥后有其他内容，请在服务器手动移除本公钥')\n finally: os.close(fd)\n r['ok']=True\nexcept Exception as e: r['error']=str(e)[:200]\nprint('HUANYU_SSH_RESULT:'+json.dumps(r,ensure_ascii=True),flush=True)\n`;
  return `python3 -c "import base64;exec(base64.b64decode('${Buffer.from(python).toString('base64')}'))"`;
}

class PanelSshService {
  constructor() { this.sessions = new Map(); this.offered = new Map(); this.busy = new Set(); this.hostBusy = new Set(); this.mutations = new Set(); this.cancelled = new Set(); this.system = new SystemSshConfig(); }
  claim(panel) {
    const key = String(panel.panel_id);
    if (this.busy.has(key)) throw new Error('此面板的 SSH 授权操作正在进行');
    this.busy.add(key);
    let release;
    try { release = claimWork('panel-ssh:' + key); } catch (error) { this.busy.delete(key); throw error; }
    return () => { try { release(); } finally { this.busy.delete(key); } };
  }
  panel(id) {
    const panel = pub.M('panel_info').where('panel_id=?', Number(id)).find();
    if (!panel || ![2, 3].includes(Number(panel.auth_type))) throw new Error('面板不存在或不支持此绑定方式');
    if (!panel.api_token || String(panel.api_token).startsWith('BTx:')) throw new Error('面板凭据不可用，请先解锁应用');
    return panel;
  }
  directory() {
    const paths = processPaths();
    if (!paths?.dataDir) throw new Error('应用数据目录不可用');
    const dir = path.join(paths.dataDir, 'panel-ssh');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  paths(panel, config) {
    const id = crypto.createHash('sha256').update('panel:' + String(panel.panel_id)).digest('hex');
    const dir = this.directory();
    const state = path.join(dir, id + '.json');
    const saved = config || readJson(state, {}).config;
    const keyId = saved?.host && saved?.username ? this.systemId(saved) : id;
    return { state, key: path.join(dir, 'key-' + keyId + '.pem') };
  }
  systemId(config) {
    return crypto.createHash('sha256').update('ssh-host:' + config.host.toLowerCase() + '\0' + config.username).digest('hex');
  }
  claimHost(config) {
    const id = this.systemId(config);
    if (this.hostBusy.has(id)) throw new Error('该地址和账号的 SSH 操作正在进行');
    this.hostBusy.add(id);
    let release;
    try { release = claimWork('panel-ssh-host:' + id); } catch (error) { this.hostBusy.delete(id); throw error; }
    return () => { try { release(); } finally { this.hostBusy.delete(id); } };
  }
  systemReferences(panel) {
    const own = this.paths(panel).state;
    return fs.readdirSync(this.directory()).filter(name => name.endsWith('.json'))
      .map(name => path.join(this.directory(), name)).filter(file => file !== own)
      .map(file => readJson(file, {})).filter(state => state.system?.block);
  }
  keyReferences(panel, config) {
    const own = this.paths(panel).state;
    return fs.readdirSync(this.directory()).filter(name => name.endsWith('.json'))
      .map(name => path.join(this.directory(), name)).filter(file => file !== own)
      .map(file => readJson(file, {})).filter(state => state.config?.host
        && state.config.host.toLowerCase() === config.host.toLowerCase()
        && state.config.username === config.username && state.authorization !== 'revoked');
  }
  currentSystemBlock(panel, state, config) {
    const current = this.system.read().text;
    const own = state.system?.block && current.includes(state.system.block) ? state.system : null;
    const match = `\nMatch originalhost ${config.host} user ${config.username}\n`;
    const candidates = this.systemReferences(panel).map(item => item.system)
      .filter(item => item.block.includes(match) && current.includes(item.block));
    const unique = [...new Map(candidates.map(item => [item.block, item])).values()];
    if (unique.length > 1 || (own && unique.length && own.block !== unique[0].block)) throw new Error('存在多个本软件 SSH 配置，请先核对系统配置');
    return unique[0] || state.system;
  }
  state(panel) {
    const state = readJson(this.paths(panel).state, {});
    if (panel.url && state.panel_url && state.panel_url !== panel.url) throw new Error('面板地址与原 SSH 记录不一致，请先核对该面板');
    return state;
  }
  save(panel, state) {
    const file = this.paths(panel).state;
    updateJson(file, current => {
      if (current.panel_url && state.panel_url && current.panel_url !== state.panel_url) throw new Error('面板地址已变化，请重新操作');
      state.panel_id = Number(panel.panel_id);
      state.panel_url ||= current.panel_url || panel.url;
      for (const key of Object.keys(current)) delete current[key];
      Object.assign(current, state);
    });
  }
  migratePanelUrl(panelId, oldUrl, newUrl) {
    const file = this.paths({ panel_id: panelId }).state;
    if (!fs.existsSync(file)) return;
    updateJson(file, state => {
      if (state.panel_url && state.panel_url !== oldUrl) return;
      state.panel_url = newUrl;
    });
  }
  validate(args) {
    const host = String(args.host || '').trim().toLowerCase(), username = String(args.username || '').trim(), port = Number(args.port);
    if (!host || host.startsWith('-') || host.length > 253 || !/^[a-zA-Z0-9.:-]+$/.test(host)) throw new Error('请填写有效的 SSH 地址');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SSH 端口应为 1 到 65535');
    if (!/^[a-z_][a-z0-9_-]{0,31}[$]?$/.test(username)) throw new Error('SSH 用户名格式不正确');
    return { host, port, username, proxy_id: Number(args.proxy_id) || 0 };
  }
  proxy(id) {
    if (!id) return undefined;
    const p = pub.M('proxy_info').where('proxy_id=?', id).find();
    if (!p || Number(p.proxy_type) !== 2) throw new Error('SSH 仅支持已配置的 SOCKS5 代理');
    if ([p.proxy_username, p.proxy_password].some(v => String(v || '').startsWith('BTx:'))) throw new Error('代理凭据尚未解锁');
    return { host: p.proxy_ip, port: Number(p.proxy_port), type: 5, userId: p.proxy_username || undefined, password: p.proxy_password || undefined };
  }
  async request(panel, action, data = {}) {
    if (Number(panel.auth_type) === 2) {
      const api = new PanelApi(panel.url, panel.api_token, panel);
      return new Promise((resolve, reject) => api.request('/crontab?action=' + action, data, (r, e) => {
        if (e) return reject(e);
        try { resolve(typeof r === 'string' ? JSON.parse(r) : r); } catch { reject(new Error('面板响应无法解析')); }
      }));
    }
    const app = new PanelApp(panel.url, panel.api_token, panel);
    if (app.token_error) throw app.token_error;
    const payload = app.get_param({ ...data });
    return new Promise((resolve, reject) => pub.httpPostProxy(panel.url + '/crontab?action=' + action, payload, panel.proxy_id || 0, (res, error) => {
      if (error) return reject(error);
      if (!res || res.statusCode !== 200) return reject(new Error('面板接口请求失败'));
      try {
        const body = res.body;
        if (typeof body !== 'string') return resolve(body);
        try { return resolve(JSON.parse(body)); } catch { return resolve(JSON.parse(pub.aes_decrypt_ecb(body, app.KEY))); }
      } catch { return reject(new Error('面板响应无法解析')); }
    }, 12000));
  }
  async tasks(panel) {
    const r = await this.request(panel, 'GetCrontab');
    if (r?.status === false) throw new Error(r.msg || '无法读取计划任务');
    const list = Array.isArray(r) ? r : r?.data;
    if (!Array.isArray(list)) throw new Error('计划任务列表格式不受支持');
    return list;
  }
  async recover(panel, state) {
    const pending = state.pending;
    if (!pending) return state;
    const matches = (await this.tasks(panel)).filter(x => x.name === pending.name);
    if (matches.length > 1) throw new Error('存在多个同名临时任务，请在面板人工核对');
    if (matches.length === 1) {
      const id = matches[0].id;
      if (pending.id && Number(pending.id) !== Number(id)) throw new Error('临时任务 ID 不一致，请在面板人工核对');
      try {
        const logs = await this.request(panel, 'GetLogs', { id });
        const line = String(logs?.msg || '').split(/\r?\n/).find(x => x.includes('HUANYU_SSH_RESULT:'));
        if (line) {
          const result = JSON.parse(line.slice(line.indexOf('HUANYU_SSH_RESULT:') + 18));
          if (result.nonce === pending.nonce) { state.last_result = result; this.save(panel, state); }
        }
      } catch { /* 保留未知状态 */ }
      const removed = await this.request(panel, 'DelCrontab', { id });
      if (removed?.status !== true || (await this.tasks(panel)).some(x => x.name === pending.name)) throw new Error('临时任务未确认清理，请重试清理');
    }
    if (!state.last_result || state.last_result.nonce !== pending.nonce) {
      state.authorization = 'unknown';
      const waitSeconds = Math.ceil((pending.expires * 1000 + 15000 - Date.now()) / 1000);
      if (waitSeconds > 0) { this.save(panel, state); throw new Error(`任务执行结果未知，请约 ${waitSeconds} 秒后重试清理；不要重复授权`); }
    } else {
      const result = state.last_result;
      if (result.ok) {
        state.authorization = pending.operation === 'add' ? 'written' : 'revoked';
        if (pending.operation === 'add') state.authorized_username = pending.username;
        else delete state.authorized_username;
      } else state.authorization = pending.previous_authorization === 'written' ? 'written' : 'failed';
    }
    delete state.pending; this.save(panel, state);
    return state;
  }
  info(panelId) {
    const panel = this.panel(panelId), state = this.state(panel);
    let host = ''; try { host = new URL(panel.url).hostname.replace(/^\[|\]$/g, ''); } catch {}
    const defaults = state.config || { host, port: 22, username: 'root', proxy_id: 0 };
    const files = this.paths(panel, defaults);
    const proxies = pub.M('proxy_info').select().filter(p => Number(p.proxy_type) === 2).map(p => ({ id: p.proxy_id, name: p.proxy_name || p.proxy_ip }));
    return { title: panel.title, defaults, scope: state.scope || (process.mas ? 'app' : 'system'), system_available: !process.mas, system_configured: !!state.system, system_cleanup_pending: !!state.system_cleanup_pending, key_exists: fs.existsSync(files.key), public_key: state.publicKey || '', authorization: state.authorization || 'none', pending: !!state.pending, pending_task: state.pending?.name || '', last_result: state.last_result || null, proxies, panel_http: panel.url.startsWith('http://') };
  }
  async probe(args) {
    const config = this.validate(args), proxy = this.proxy(config.proxy_id);
    if (proxy) {
      try { const result = await SocksClient.createConnection({ proxy, command: 'connect', destination: { host: config.host, port: config.port }, timeout: 6000 }); result.socket.destroy(); return { reachable: true }; }
      catch (e) { return { reachable: false, message: '通过代理连接失败，请检查代理、目标地址和网络' }; }
    }
    return new Promise(resolve => {
      const socket = net.connect({ host: config.host, port: config.port }); let done = false;
      const finish = result => { if (done) return; done = true; socket.destroy(); resolve(result); };
      socket.setTimeout(6000); socket.once('connect', () => finish({ reachable: true }));
      socket.once('timeout', () => finish({ reachable: false, message: '连接超时，请检查网络、防火墙、云安全组和 SSH 服务' }));
      socket.once('error', e => finish({ reachable: false, message: e.code === 'ECONNREFUSED' ? '端口连接被拒绝，请检查 SSH 服务及端口' : `连接失败：${e.code || '网络异常'}` }));
    });
  }
  async run(panelId, args, operation, hostHeld = false) {
    const panel = this.panel(panelId), config = this.validate(args), release = this.claim(panel);
    let releaseHost;
    try { releaseHost = hostHeld ? () => {} : this.claimHost(config); }
    catch (error) { release(); throw error; }
    this.mutations.add(String(panel.panel_id));
    try {
      let state = await this.recover(panel, this.state(panel));
      if (state.authorization === 'unknown') throw new Error('上次授权结果仍未知，请人工核查后确认解除待确认状态');
      if (state.system_cleanup_pending) throw new Error('系统 SSH 配置尚未清理，请先重试清理');
      if (state.config && state.publicKey && (state.config.host.toLowerCase() !== config.host.toLowerCase() || state.config.username !== config.username)) {
        if (state.authorization !== 'revoked') throw new Error('原地址或账号仍有关联的 SSH 授权，请先撤销后再更换');
        delete state.publicKey; delete state.fingerprint; delete state.authorized_username; delete state.last_result;
      }
      if (state.config && (state.config.host !== config.host || state.config.port !== config.port)) delete state.fingerprint;
      state.config = config; this.save(panel, state);
      const files = this.paths(panel, config);
      if (!fs.existsSync(files.key)) {
        if (operation === 'add') {
          if (state.publicKey) throw new Error('本机私钥丢失，请先处理服务器上的旧授权');
          const key = newKey(); fs.writeFileSync(files.key, key.privateKey, { mode: 0o600, flag: 'wx' }); state.publicKey = key.publicKey; this.save(panel, state);
        } else if (!state.publicKey) throw new Error('本机公钥信息缺失，无法确定要撤销的授权');
      }
      if (!state.publicKey && fs.existsSync(files.key)) { state.publicKey = publicFromPrivate(fs.readFileSync(files.key, 'utf8')); this.save(panel, state); }
      if (!state.publicKey) throw new Error('本机公钥信息缺失');
      if (fs.existsSync(files.key) && publicFromPrivate(fs.readFileSync(files.key, 'utf8')).split(' ')[1] !== state.publicKey.split(' ')[1]) throw new Error('本机私钥与已记录的公钥不匹配');
      if (operation === 'remove' && (state.authorization !== 'written' || state.authorized_username !== config.username)) throw new Error('未确认本功能为该账号写入公钥，无法自动撤销');
      if (operation === 'add' && state.authorization === 'written' && state.authorized_username !== config.username) throw new Error('已有其他账号的授权，请先撤销旧授权');
      const nonce = identifier(), name = 'hy-ssh-' + nonce, expires = Math.floor(Date.now() / 1000) + 180;
      const previous_authorization = state.authorization;
      if (operation === 'add') state.scope = args.scope === 'app' ? 'app' : 'system';
      state.config = config; state.pending = { nonce, name, expires, operation, username: config.username, previous_authorization, id: null }; state.authorization = 'pending'; delete state.last_result; this.save(panel, state);
      let createError;
      try {
        const created = await this.request(panel, 'AddCrontab', { name, type: 'day', where1: '', where_hour: '4', where_minute: '47', sType: 'toShell', sBody: taskScript({ operation, username: config.username, publicKey: state.publicKey, expires, nonce }), sName: '寰宇运维 SSH 授权临时任务', save: 0, backupTo: 'localhost' });
        if (created?.status === false) {
          state.last_result = { nonce, ok: false, error: String(created.msg || '创建临时任务失败') };
          this.save(panel, state);
          throw new Error(state.last_result.error);
        }
        if (created?.status !== true || !created.id) throw new Error('创建临时任务结果不完整');
        state.pending.id = created.id; this.save(panel, state);
        if (!this.cancelled.has(String(panel.panel_id))) {
          try { await this.request(panel, 'set_cron_status_all', { type: 'exec', id_list: JSON.stringify([created.id]) }); } catch { /* 先查询日志，不重复触发 */ }
        }
        for (let i = 0; i < 8; i++) {
          if (this.cancelled.has(String(panel.panel_id))) break;
          const logs = await this.request(panel, 'GetLogs', { id: created.id });
          const line = String(logs?.msg || '').split(/\r?\n/).find(x => x.includes('HUANYU_SSH_RESULT:'));
          if (line) { const result = JSON.parse(line.slice(line.indexOf('HUANYU_SSH_RESULT:') + 18)); if (result.nonce === nonce) { state.last_result = result; this.save(panel, state); break; } }
          await delay(1000);
        }
      } catch (e) { createError = e; }
      try { state = await this.recover(panel, state); }
      catch (e) { return { ...this.info(panelId), message: e.message }; }
      let systemMessage = '';
      if (operation === 'remove' && state.authorization === 'revoked') {
        try { this.removeSystemConfig(panel, state); }
        catch (e) { state.system_cleanup_pending = true; this.save(panel, state); systemMessage = `；系统 SSH 配置未移除：${e.message}`; }
      }
      return { ...this.info(panelId), message: (state.last_result?.ok ? (operation === 'add' ? '公钥已写入，请验证 SSH 连接' : '本机公钥已撤销') : state.last_result?.error || createError?.message || '任务执行结果未知，请检查面板') + systemMessage };
    } finally { this.cancelled.delete(String(panel.panel_id)); this.mutations.delete(String(panel.panel_id)); releaseHost(); release(); }
  }
  cancelOperation(panelId) {
    const id = String(Number(panelId));
    if (!this.mutations.has(id)) return false;
    this.cancelled.add(id);
    return true;
  }
  async cleanup(panelId) {
    const panel = this.panel(panelId), release = this.claim(panel);
    try {
      const state = await this.recover(panel, this.state(panel));
      if (state.authorization === 'revoked') this.removeSystemConfig(panel, state);
      return this.info(panelId);
    }
    finally { release(); }
  }
  removeSystemConfig(panel, state) {
    let system = state.system;
    if (!system && state.scope === 'system' && state.config) {
      const files = this.paths(panel);
      system = this.system.find(this.systemId(state.config), state.config, files.key);
    }
    if (system) {
      const current = this.system.read().text;
      const marker = system.block.match(/# BEGIN HUANYU SSH ([a-zA-Z0-9]+)/)?.[0];
      const superseded = marker && this.systemReferences(panel).some(other => other.system.block.includes(marker)
        && current.includes(other.system.block) && (!current.includes(system.block) || other.system.block === system.block));
      if (!superseded) this.system.remove(system);
    }
    if (state.system || state.system_cleanup_pending) { delete state.system; delete state.system_cleanup_pending; this.save(panel, state); }
  }
  saveDetachedConnection(panel, state, privateKey) {
    const c = state.config;
    if (!c?.host || !c?.port || !c?.username || !privateKey) return;
    const table = pub.M('ssh_info');
    if (table.getAesKey().length !== 16) throw new Error('无法加密保存 SSH 凭据，请先解锁应用');
    const matches = table.where('host=? and port=?', [c.host, c.port]).select();
    if (matches.length > 1 || (matches.length === 1 && matches[0].username !== c.username)) throw new Error('终端列表中已有同地址、端口的其他账号，请先手动处理该记录');
    const data = { host: c.host, port: c.port, username: c.username, auth_type: 1, password: '', private_key: privateKey, proxy_id: c.proxy_id || 0, os_type: 'Linux' };
    const result = matches.length
      ? pub.M('ssh_info').where('ssh_id=?', matches[0].ssh_id).update(data)
      : pub.M('ssh_info').insert({ ...data, title: panel.title || c.host, group_id: 0, addtime: pub.time() });
    if (!result) throw new Error('无法保存 SSH 终端记录，面板未删除');
    const sshId = matches.length ? matches[0].ssh_id : result;
    const paths = processPaths();
    if (state.fingerprint && !paths?.dataDir) throw new Error('本机 SSH 指纹保存目录不可用，面板未删除');
    if (state.fingerprint) atomicJson(path.join(paths.dataDir, 'ssh-host-trust', `terminal-${sshId}.json`), {
      host: c.host, port: c.port, username: c.username,
      key_hash: crypto.createHash('sha256').update(privateKey).digest('hex'), fingerprint: state.fingerprint,
    });
  }
  async prepareRemoval(panelId, removeAuthorization, removePanel) {
    const panel = pub.M('panel_info').where('panel_id=?', Number(panelId)).find();
    if (!panel) throw new Error('面板不存在');
    let state = this.state(panel);
    const lockedHostId = state.config ? this.systemId(this.validate(state.config)) : '';
    const releaseHost = state.config ? this.claimHost(this.validate(state.config)) : () => {};
    try {
      if (state.pending) { await this.cleanup(panelId); state = this.state(panel); }
      if ((state.config ? this.systemId(this.validate(state.config)) : '') !== lockedHostId) throw new Error('SSH 连接信息已变化，请重新操作');
      if (removeAuthorization && state.authorization === 'written') {
        if (!state.config) throw new Error('SSH 配置缺失，无法撤销服务器授权');
        const result = await this.run(panelId, state.config, 'remove', true);
        if (result.authorization !== 'revoked' || result.pending || result.system_configured || result.system_cleanup_pending) throw new Error(result.message || 'SSH 授权未完全撤销，面板未删除');
        state = this.state(panel);
        if ((state.config ? this.systemId(this.validate(state.config)) : '') !== lockedHostId) throw new Error('SSH 连接信息已变化，请重新操作');
      }
      const release = this.claim(panel);
      try {
        state = this.state(panel);
        if (state.pending) throw new Error('SSH 临时任务仍在处理，请先清理');
        const files = this.paths(panel);
        const privateKey = fs.existsSync(files.key) ? fs.readFileSync(files.key, 'utf8') : '';
        let notice = '';
        if (!removeAuthorization) {
          if (state.publicKey && !privateKey && state.authorization !== 'revoked') throw new Error('本机私钥已丢失，无法保留 SSH 连接；请先核查或撤销服务器授权');
          if (state.authorization !== 'revoked') this.saveDetachedConnection(panel, state, privateKey);
        } else {
          if (state.publicKey && state.authorization !== 'revoked') throw new Error('服务器公钥状态未确认，请先核查或撤销授权');
          this.removeSystemConfig(panel, state);
          const shared = state.config && this.keyReferences(panel, state.config).length > 0;
          if (shared) notice = '该密钥仍被其他面板或保留记录引用，本机密钥已保留；服务器公钥已撤销。';
          if (!shared && privateKey && state.config) {
            const c = state.config;
            const matches = pub.M('ssh_info').where('host=? and port=?', [c.host, c.port]).select();
            for (const item of matches) {
              if (item.username === c.username && item.private_key === privateKey) {
                pub.M('ssh_info').where('ssh_id=?', item.ssh_id).delete();
                const paths = processPaths();
                if (!paths?.dataDir) throw new Error('本机 SSH 指纹目录不可用');
                const trust = path.join(paths.dataDir, 'ssh-host-trust', `terminal-${item.ssh_id}.json`);
                if (fs.existsSync(trust)) fs.unlinkSync(trust);
              }
            }
          }
          if (!shared && fs.existsSync(files.key)) fs.unlinkSync(files.key);
          if (fs.existsSync(files.state)) fs.unlinkSync(files.state);
        }
        const removed = removePanel();
        if (!removed) throw new Error(removeAuthorization ? 'SSH 授权已处理，但面板删除失败' : '面板删除失败，已保留 SSH 终端记录');
        return { removed, notice };
      } finally { release(); }
    } finally { releaseHost(); }
  }
  acknowledge(panelId) {
    const panel = this.panel(panelId), release = this.claim(panel);
    try {
      const state = this.state(panel);
      if (state.pending || state.authorization !== 'unknown') throw new Error('请先完成临时任务清理');
      state.authorization = 'none'; this.save(panel, state);
      return this.info(panelId);
    } finally { release(); }
  }
  async connect(owner, panelId, args) {
    const panel = this.panel(panelId), config = this.validate(args), release = this.claim(panel);
    let releaseHost;
    try { releaseHost = this.claimHost(config); }
    catch (error) { release(); throw error; }
    try { return await this.connectLocked(owner, panel, args); }
    finally { releaseHost(); release(); }
  }
  async connectLocked(owner, panel, args) {
    const config = this.validate(args), state = this.state(panel), file = this.paths(panel, config).key;
    if (state.config && state.publicKey && (state.config.host.toLowerCase() !== config.host || state.config.username !== config.username)) {
      throw new Error('原地址或账号仍有关联的 SSH 授权，请先撤销后再更换');
    }
    if (!fs.existsSync(file)) throw new Error('本机私钥不存在，请先配置 SSH 授权');
    const same = state.config && state.config.host === config.host && state.config.port === config.port;
    const previous = same ? state.fingerprint || '' : '';
    const offeredKey = `${owner}:${panel.panel_id}`, offered = this.offered.get(offeredKey);
    let accepted = previous;
    if (args.accept_fingerprint) {
      if (!offered || offered.fingerprint !== args.accept_fingerprint || offered.host !== config.host || offered.port !== config.port || Date.now() - offered.time > 120000) throw new Error('主机指纹确认已失效，请重新连接');
      accepted = offered.fingerprint;
    }
    this.offered.delete(offeredKey);
    const session = new CloudSshSession();
    try {
      await session.connect({ ...config, auth_type: 1, private_key: fs.readFileSync(file, 'utf8'), host_fingerprint: accepted, proxy: this.proxy(config.proxy_id) });
      state.config = config; state.fingerprint = accepted; state.last_connected = Date.now();
      state.scope = args.scope === 'app' ? 'app' : 'system';
      this.save(panel, state);
      let systemMessage = '', systemConfigured = false;
      try {
        if (state.scope === 'system') {
          const previous = this.currentSystemBlock(panel, state, config);
          state.system = this.system.set(this.systemId(config), config, file, previous);
          systemConfigured = true; systemMessage = '系统 SSH 配置已完成';
        } else if (state.system) {
          this.removeSystemConfig(panel, state); systemMessage = '已处理本软件创建的系统 SSH 配置';
        }
      } catch (error) { systemMessage = `系统 SSH 配置未完成：${error.message}`; }
      this.save(panel, state);
      const ticket = identifier(); this.sessions.set(ticket, { owner, session, time: Date.now() });
      const timer = setTimeout(() => this.cancel(owner, ticket), 60000); timer.unref?.();
      session.onClose = () => this.sessions.delete(ticket);
      return { state: 'ready', ticket, transport: 'cloud-ssh', cloud_provider: 'panel', host: config.host, username: config.username, title: panel.title, os_type: 'Linux', key_path: file, system_configured: systemConfigured, system_present: !!state.system, system_message: systemMessage };
    } catch (e) {
      session.disconnect();
      if (e.fingerprint) this.offered.set(offeredKey, { fingerprint: e.fingerprint, host: config.host, port: config.port, time: Date.now() });
      return { state: 'failed', kind: e.kind || 'error', message: e.message, fingerprint: e.fingerprint || '', fingerprint_changed: !!e.changed };
    }
  }
  consume(owner, ticket, channel, sender) {
    const item = this.sessions.get(ticket);
    if (!item || item.owner !== owner || Date.now() - item.time > 60000) { if (item) item.session.disconnect(); throw new Error('SSH 连接已过期，请重新连接'); }
    this.sessions.delete(ticket); return item.session.attach(channel, sender);
  }
  cancel(owner, ticket) { const item = this.sessions.get(ticket); if (item && item.owner === owner) { this.sessions.delete(ticket); item.session.disconnect(); } }
}

module.exports = { panelSshService: new PanelSshService(), PanelSshService, taskScript, newKey };
