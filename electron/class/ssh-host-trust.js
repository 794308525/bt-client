'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { processPaths, readJson } = require('./application-data');

function fingerprint(key) {
  return 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
}

function trustedFingerprint(config) {
  const paths = processPaths(), id = Number(config?.ssh_id);
  if (!paths?.dataDir || !Number.isSafeInteger(id) || id <= 0 || !config.private_key) return '';
  const file = path.join(paths.dataDir, 'ssh-host-trust', `terminal-${id}.json`);
  if (!fs.existsSync(file)) return '';
  const data = readJson(file, {});
  const keyHash = crypto.createHash('sha256').update(String(config.private_key)).digest('hex');
  if (data.host !== config.host || Number(data.port) !== Number(config.port) || data.username !== config.username || data.key_hash !== keyHash) return '';
  return typeof data.fingerprint === 'string' ? data.fingerprint : '';
}

module.exports = { fingerprint, trustedFingerprint };
