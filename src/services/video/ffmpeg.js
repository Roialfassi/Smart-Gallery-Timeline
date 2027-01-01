'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const { fail } = require('./options');

/** Finding, driving and stopping ffmpeg. */

const STDERR_KEEP = 4096;
const AUDIO_CODEC_RATE = '192k';
// Containers music comes in. Playlist formats are left out on purpose: they can
// point ffmpeg at other files and addresses.
const AUDIO_FORMATS = 'mp3,wav,w64,flac,ogg,mov,mp4,m4a,3gp,aac,asf,aiff,matroska,webm,caf,ac3,amr,ape,wv';

/*
 * ffmpeg-static downloads a ~90 MB binary during `npm install`, which makes it
 * the most failure-prone entry in the tree, so it is optional and resolved
 * lazily. A plain `ffmpeg` on PATH serves just as well. Only a found binary is
 * cached, so installing ffmpeg does not require restarting the app.
 */
let cached = null;
function resolveFfmpeg() {
  if (cached) return cached;
  try {
    const bundled = require('ffmpeg-static');
    if (bundled && fs.existsSync(bundled)) cached = bundled;
  } catch (_) { /* optional dependency not installed */ }
  if (!cached) {
    // Resolved to an absolute path so spawning never needs a shell, which would
    // re-split arguments on spaces.
    const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['ffmpeg'], { encoding: 'utf8', windowsHide: true });
    if (!probe.error && probe.status === 0) {
      const first = String(probe.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
      if (first && fs.existsSync(first)) cached = first;
    }
  }
  return cached;
}

function requireFfmpeg() {
  const bin = resolveFfmpeg();
  if (!bin) {
    throw fail('PATH_NOT_FOUND', 'MP4 export needs ffmpeg, which is not installed. Run `npm install ffmpeg-static` ' +
      'to fetch the bundled build, or install ffmpeg and put it on your PATH.');
  }
  return bin;
}

/** An absolute path behind an explicit scheme: never an option, never a URL. */
const fileUrl = (p) => 'file:' + path.resolve(p);

const COMMON = ['-hide_banner', '-nostdin', '-y'];

function encodeArgs({ width, height, fps, out, threads, crf = 20 }) {
  return [...COMMON, '-loglevel', 'error', '-progress', 'pipe:1', '-stats_period', '0.25',
    '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-s', `${width}x${height}`, '-r', String(fps), '-i', 'pipe:0',
    '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-g', String(fps * 2), ...(threads ? ['-threads', String(threads)] : []),
    '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    '-movflags', '+faststart', '-f', 'mp4', fileUrl(out)];
}

/** Add music to a finished video without re-encoding the picture. Volume in percent, fades in seconds. */
function musicArgs({ video, music, duration, loop, out, volume = 100, fadeIn = 0, fadeOut = 2 }) {
  const rise = Math.min(fadeIn, duration / 3);
  const fade = Math.min(fadeOut, duration / 4);
  const d = duration.toFixed(3);
  return [...COMMON, '-loglevel', 'error', '-progress', 'pipe:1', '-stats_period', '0.25',
    '-protocol_whitelist', 'file', '-i', fileUrl(video),
    ...(loop ? ['-stream_loop', '-1'] : []),
    '-protocol_whitelist', 'file', '-format_whitelist', AUDIO_FORMATS, '-i', fileUrl(music),
    '-map', '0:v:0', '-map', '1:a:0', '-map_metadata', '-1', '-c:v', 'copy',
    // apad guarantees sound data up to the end even if the file is damaged.
    '-af', [`apad,atrim=0:${d}`, volume !== 100 && `volume=${(volume / 100).toFixed(2)}`, volume > 100 && 'alimiter=limit=0.97:level=false', // louder without crackling
      rise > 0 && `afade=t=in:st=0:d=${rise.toFixed(3)}`, fade > 0 && `afade=t=out:st=${(duration - fade).toFixed(3)}:d=${fade.toFixed(3)}`].filter(Boolean).join(','),
    '-c:a', 'aac', '-b:a', AUDIO_CODEC_RATE, '-ac', '2', '-ar', '48000',
    '-t', d, '-movflags', '+faststart', '-f', 'mp4', fileUrl(out)];
}

/**
 * Start ffmpeg. `done` settles only once the process is really gone, so files it
 * held can be deleted afterwards.
 */
function start(args, { onProgress, capture = false } = {}) {
  const proc = spawn(requireFfmpeg(), args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  const keep = capture ? 65536 : STDERR_KEEP;
  proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-keep); });
  let pending = '';
  proc.stdout.on('data', (d) => {
    const lines = (pending + d).slice(-STDERR_KEEP).split(/\r?\n/);
    pending = lines.pop();
    if (!onProgress) return;
    for (const l of lines) {
      const m = /^(frame|out_time_us)=\s*(\d+)/.exec(l);
      if (m) onProgress(m[1], Number(m[2]));
    }
  });
  // If ffmpeg dies, writes to it fail; the exit status explains why.
  proc.stdin.on('error', () => {});
  if (proc.pid) {
    // Leave the processor to the person browsing their photos.
    try { os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch (_) { /* best effort */ }
  }
  const done = new Promise((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) return resolve(stderr);
      const full = /No space left|not enough space/i.test(stderr);
      return reject(fail(full ? 'DISK_FULL' : 'INTERNAL_ERROR', full
        ? 'The disk is full, so the video could not be saved.'
        : `ffmpeg stopped (${code}): ${stderr.slice(-500).trim()}`, { stderr }));
    });
  });
  done.catch(() => {});
  return { proc, done, kill: () => { try { proc.kill('SIGKILL'); } catch (_) { /* already gone */ } } };
}

function parseDuration(text) {
  const m = /Duration: (\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(text);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}

/** Args that decode the first seconds of the sound, proving it is playable. */
const probeArgs = (file) => ['-hide_banner', '-nostdin', '-protocol_whitelist', 'file', '-format_whitelist', AUDIO_FORMATS,
  '-i', fileUrl(file), '-map', '0:a:0', '-t', '2', '-progress', 'pipe:1', '-f', 'null', '-'];

module.exports = { resolveFfmpeg, requireFfmpeg, encodeArgs, musicArgs, probeArgs, start, parseDuration, fileUrl };
