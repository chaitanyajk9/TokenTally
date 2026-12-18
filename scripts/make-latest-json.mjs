#!/usr/bin/env node
// Builds the updater manifest (latest.json) and SHA256SUMS for a release.
//
//   node scripts/make-latest-json.mjs <assets dir> <version> [notes]
//
// The agent fetches <server>/updates/latest.json, so every URL points at the
// ClaudeWatch server's /updates/ folder (TT_SERVER_URL), where the admin
// publishes the files with scripts/publish-update.sh. Only packages that have
// a .sig (signed with the updater key) are listed.

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

const [dir, version, notes = ''] = process.argv.slice(2);
const server = (process.env.TT_SERVER_URL ?? '').replace(/\/+$/, '');
if (!dir || !version || !server) {
  console.error('usage: TT_SERVER_URL=... node scripts/make-latest-json.mjs <assets dir> <version> [notes]');
  process.exit(64);
}

const files = fs.readdirSync(dir).filter((f) => fs.statSync(path.join(dir, f)).isFile());
const signed = (pattern) => {
  const file = files.find((f) => pattern.test(f) && files.includes(`${f}.sig`));
  if (!file) return null;
  return {
    signature: fs.readFileSync(path.join(dir, `${file}.sig`), 'utf8').trim(),
    url: `${server}/updates/${encodeURIComponent(file)}`,
  };
};

// The updater looks for "<os>-<arch>-<installer>" first, then "<os>-<arch>".
const deb = signed(/_amd64\.deb$/);
const nsis = signed(/-setup\.exe$/);
const msi = signed(/\.msi$/);
const mac = signed(/\.app\.tar\.gz$/);
const platforms = {};
if (deb) platforms['linux-x86_64-deb'] = platforms['linux-x86_64'] = deb;
if (nsis) platforms['windows-x86_64-nsis'] = nsis;
if (msi) platforms['windows-x86_64-msi'] = msi;
if (nsis || msi) platforms['windows-x86_64'] = nsis ?? msi;
if (mac) {
  // One universal build serves both Intel and Apple silicon Macs.
  for (const arch of ['x86_64', 'aarch64']) {
    platforms[`darwin-${arch}-app`] = mac;
    platforms[`darwin-${arch}`] = mac;
  }
}

if (Object.keys(platforms).length === 0) {
  console.log('No signed packages (TAURI_SIGNING_PRIVATE_KEY not set): no latest.json.');
} else {
  const manifest = { version, notes, pub_date: new Date().toISOString(), platforms };
  fs.writeFileSync(path.join(dir, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`latest.json: ${Object.keys(platforms).join(', ')}`);
}

// Checksums of everything, latest.json included, for publish-update.sh and people.
const sums = fs
  .readdirSync(dir)
  .filter((f) => f !== 'SHA256SUMS' && fs.statSync(path.join(dir, f)).isFile())
  .sort()
  .map((f) => `${createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex')}  ${f}`);
fs.writeFileSync(path.join(dir, 'SHA256SUMS'), `${sums.join('\n')}\n`);
console.log(`SHA256SUMS: ${sums.length} files`);
