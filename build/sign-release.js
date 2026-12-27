'use strict';

/*
 * Signs installers so the in-app updater accepts them. Setup steps are in
 * electron/update-keys.js.
 *
 *   node build/sign-release.js keygen <folder>            create a key pair
 *   node build/sign-release.js sign <installer> <version> write <installer>.sig
 *
 * `sign` reads the private key (PEM) from UPDATE_SIGNING_KEY. Without it, nothing is
 * signed and the exit code is still 0: users then get a link to the download page.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { fingerprint } = require('../electron/update-net');
const { sign, verify } = require('../electron/update-signature');
const publicKeys = require('../electron/update-keys');

function keygen(folder) {
  const dir = path.resolve(folder);
  const repo = path.resolve(__dirname, '..');
  if (dir === repo || dir.startsWith(repo + path.sep)) {
    throw new Error('Choose a folder outside the repository, so the private key cannot be committed.');
  }
  const pair = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  fs.mkdirSync(dir, { recursive: true });
  // 'wx': never overwrite an existing key.
  fs.writeFileSync(path.join(dir, 'update-private.pem'), pair.privateKey, { flag: 'wx', mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'update-public.pem'), pair.publicKey, { flag: 'wx' });
  console.log(`Wrote update-private.pem and update-public.pem to ${dir}`);
}

async function signInstaller(installer, version, { key = process.env.UPDATE_SIGNING_KEY, keys = publicKeys } = {}) {
  if (!key || !key.trim()) {
    console.log('::warning::Not signed: UPDATE_SIGNING_KEY is not set. Users will be sent to the download page to update.');
    return null;
  }
  const release = { version, ...(await fingerprint(installer)) };
  const signature = sign(release, key);
  // Shipping a signature the released app rejects would break every update.
  if (!verify(release, signature, keys)) {
    throw new Error('UPDATE_SIGNING_KEY does not match any key in electron/update-keys.js.');
  }
  fs.writeFileSync(installer + '.sig', signature + '\n');
  console.log('Signed ' + path.basename(installer));
  return installer + '.sig';
}

async function main([command, ...args]) {
  if (command === 'keygen' && args.length === 1) return keygen(args[0]);
  if (command === 'sign' && args.length === 2) return signInstaller(...args);
  throw new Error('Usage: sign-release.js keygen <folder> | sign <installer> <version>');
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exitCode = 1; });
}

module.exports = { keygen, signInstaller };
