// Runs only after a failed sync, on the same runner, without loading a saved session.
const { lookup } = require('node:dns').promises;
const https = require('node:https');
const { GarminConnect } = require('@gooin/garmin-connect');

const host = 'connectapi.garmin.cn';
const url = 'https://' + host + '/userprofile-service/socialProfile';
const safeCodes = new Set(['ETIMEDOUT', 'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH',
  'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ERR_NETWORK', 'DEADLINE']);
const code = e => safeCodes.has(e?.code) ? e.code : 'other';

function nativeProbe(family) {
  return new Promise(resolve => {
    const start = Date.now();
    const req = https.get(url, family ? { family } : {}, res => {
      console.log('probe native', family || 'default', 'HTTP', res.statusCode,
        'peer', res.socket.remoteAddress, 'ms', Date.now() - start);
      res.destroy();
      resolve();
    });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error(), { code: 'DEADLINE' })), 7000);
    req.once('error', err => {
      console.log('probe native', family || 'default', 'error', code(err), 'ms', Date.now() - start);
      resolve();
    });
    req.once('close', () => clearTimeout(timer));
  });
}

async function libraryProbe(family) {
  // Placeholder strings are required by the constructor; never call login or loadToken.
  const garmin = new GarminConnect({ username: 'probe', password: 'unused' }, 'garmin.cn');
  const start = Date.now();
  const config = { validateStatus: () => true, ...(family ? { family } : {}) };
  try {
    const response = await garmin.client.client.get(url, config);
    console.log('probe Garmin client', family || 'default', 'HTTP', response.status,
      'peer', response.request?.socket?.remoteAddress, 'ms', Date.now() - start);
  } catch (err) {
    console.log('probe Garmin client', family || 'default', 'error', code(err),
      'cause', code(err.cause), 'ms', Date.now() - start);
  }
}

(async () => {
  try {
    console.log('probe DNS', JSON.stringify(await lookup(host, { all: true })));
  } catch (err) {
    console.log('probe DNS error', code(err));
  }
  for (const family of [0, 4]) {
    await Promise.all([nativeProbe(family), libraryProbe(family)]);
  }
})().catch(() => { console.log('probe did not complete'); process.exitCode = 1; });
