'use strict';

/*
 * Public keys allowed to sign updates (Ed25519, PEM).
 *
 * While this list is empty the app never runs a downloaded installer. It tells the
 * user about new versions and opens the download page instead.
 *
 * To turn on in-app updates:
 *   1. Create a key pair in a folder OUTSIDE this repository:
 *        node build/sign-release.js keygen C:\somewhere\private
 *   2. Paste the contents of update-public.pem into the list below and commit it.
 *   3. On GitHub: Settings > Environments > "release" > add a required reviewer, then
 *      add the contents of update-private.pem as the secret UPDATE_SIGNING_KEY.
 *   4. Keep an offline backup of update-private.pem and delete the working copy.
 *      Never commit it. Whoever holds it can publish an update to every user.
 *
 * Only versions released after step 2 can update themselves. To replace a key, ship a
 * version listing both keys (signed with the old one), then sign with the new key.
 */
module.exports = [
  // `-----BEGIN PUBLIC KEY-----
  // ...
  // -----END PUBLIC KEY-----`,
];
