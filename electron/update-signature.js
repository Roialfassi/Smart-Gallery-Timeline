'use strict';

/*
 * Ed25519 signatures for updates. What is signed is a short statement naming the
 * version, size and SHA-256 of the installer, so an old signed installer cannot be
 * passed off as a newer version. build/sign-release.js signs the same statement.
 */

const crypto = require('crypto');

function statement({ version, size, sha256 }) {
  return Buffer.from(`smart-gallery-timeline update v1\n${version}\n${size}\n${sha256}\n`, 'utf8');
}

function sign(release, privateKeyPem) {
  const key = crypto.createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('The signing key is not an Ed25519 key.');
  return crypto.sign(null, statement(release), key).toString('base64');
}

/** True only when `signature` (base64) was made by one of `publicKeys`. Anything malformed is false. */
function verify(release, signature, publicKeys) {
  const text = String(signature || '').trim();
  if (!/^[A-Za-z0-9+/]{86}==$/.test(text)) return false;
  const bytes = Buffer.from(text, 'base64');
  return publicKeys.some((pem) => {
    try {
      const key = crypto.createPublicKey(pem);
      return key.asymmetricKeyType === 'ed25519' && crypto.verify(null, statement(release), key, bytes);
    } catch (_) {
      return false;
    }
  });
}

module.exports = { sign, verify };
