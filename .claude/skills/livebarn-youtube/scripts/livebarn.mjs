#!/usr/bin/env node
// LiveBarn -> YouTube pipeline.
//   doctor | probe | sheet | detect | build | upload
// Run `node livebarn.mjs help` for usage. No dependencies except ffmpeg/ffprobe
// (bundled in ../bin by setup.ps1) and `googleapis` for the upload command.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { describeGame, DEFAULT_REPO, resolveRepo, playlistIdOf, franchiseNameOf, statsRepos } from './describe.mjs';
import * as prog from './progress.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_PATH);
const ROOT = path.resolve(SCRIPT_DIR, '..');
const BIN = path.join(ROOT, 'bin');
// Credentials live outside the skill folder so they can never end up in a git working tree.
const SECRETS = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'), 'livebarn-youtube', 'secrets');
const IS_WIN = process.platform === 'win32';

// ---------------------------------------------------------------- utilities

function findTool(name) {
  const local = path.join(BIN, name + (IS_WIN ? '.exe' : ''));
  if (fs.existsSync(local)) return local;
  const r = spawnSync(IS_WIN ? 'where' : 'which', [name], { encoding: 'utf8' });
  if (r.status === 0 && r.stdout.trim()) return r.stdout.split(/\r?\n/)[0].trim();
  return null;
}
const FFMPEG = findTool('ffmpeg');
const FFPROBE = findTool('ffprobe');

function needFfmpeg() {
  if (!FFMPEG || !FFPROBE) {
    console.error('ffmpeg/ffprobe not found. Run:  powershell -ExecutionPolicy Bypass -File "' + path.join(SCRIPT_DIR, 'setup.ps1') + '"');
    process.exit(2);
  }
}

function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { opt[k] = next; i++; } else opt[k] = true;
    } else pos.push(a);
  }
  return { pos, opt };
}

function runCapture(cmd, args, { binary = false } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = []; let err = '';
    p.stdout.on('data', c => chunks.push(c));
    p.stderr.on('data', c => { err += c; if (err.length > 20000) err = err.slice(-10000); });
    p.on('error', reject);
    p.on('close', code => {
      const buf = Buffer.concat(chunks);
      if (code !== 0) reject(new Error(`${path.basename(cmd)} exited ${code}\n${err.slice(-2000)}`));
      else resolve(binary ? buf : buf.toString('utf8'));
    });
  });
}

function runLive(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: 'inherit' });
    p.on('error', reject);
    p.on('close', code => code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} exited ${code}`)));
  });
}

// Same, but parses ffmpeg's -progress stream so a stage can report real numbers. stderr stays
// INHERITED on purpose: it carries the decoder warnings that diagnosed the 2026-10-18 truncation,
// and swallowing them to make the output tidy would cost more than the tidiness is worth.
function runLiveProgress(cmd, args, onProgress) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, ['-progress', 'pipe:1', '-nostats', ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
    const feed = onProgress;
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', feed);
    p.on('error', reject);
    p.on('close', code => code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} exited ${code}`)));
  });
}

// Like runLive, but echoes the child's stdout through while handing each line to a parser. Used
// for stages whose only progress signal is their own log output -- film_sync.py prints how far
// through the master it has sampled, and without this the film stage sits at 0% for ~12 minutes
// and looks hung on the status page even though the page is polling fine.
function runLiveParsed(cmd, args, onLine) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'inherit'] });
    let buf = '';
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', chunk => {
      process.stdout.write(chunk);            // keep the child's output visible as before
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    p.on('error', reject);
    p.on('close', code => code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} exited ${code}`)));
  });
}

// One line every PROGRESS_LINE_S seconds when stdout is not a terminal (every long build runs
// detached), instead of ffmpeg's per-frame spam -- that made a 1.5 MB log for one encode.
const PROGRESS_LINE_S = 30;
function stageReporter(name, label) {
  let last = 0;
  return u => {
    prog.stage(name, { status: 'running', ...u });
    const now = Date.now();
    if (now - last < PROGRESS_LINE_S * 1000) return;
    last = now;
    const pct = String(Math.round((u.pct || 0) * 100)).padStart(3);
    const bits = [];
    if (u.frames) bits.push(`${u.frames}/${u.expected} frames`);
    if (u.t != null && u.target) bits.push(`${fmtTime(u.t)}/${fmtTime(u.target)}`);
    if (u.speed) bits.push(`${u.speed.toFixed(2)}x`);
    if (u.eta_s != null) bits.push(`ETA ${u.eta_s < 3600 ? Math.round(u.eta_s / 60) + 'm' : (u.eta_s / 3600).toFixed(1) + 'h'}`);
    console.log(`  ${new Date().toTimeString().slice(0, 8)}  ${label}  ${pct}%  ${bits.join('  ')}${u.warn ? '  *** ' + u.warn + ' ***' : ''}`);
  };
}

function fmtTime(t) {
  t = Math.max(0, Math.round(t));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// "1:23:45", "83:45", "5025", or "2@12:30" (file #2, 12:30 into that file)
function parseTime(input, offsets) {
  let s = String(input).trim();
  let base = 0;
  const m = s.match(/^(\d+)@(.+)$/);
  if (m) {
    const idx = Number(m[1]) - 1;
    if (!offsets || offsets[idx] === undefined) throw new Error(`No file #${m[1]} for time "${input}"`);
    base = offsets[idx]; s = m[2];
  }
  const parts = s.split(':').map(Number);
  if (!parts.length || parts.some(Number.isNaN)) throw new Error(`Bad time "${input}" (use H:MM:SS, MM:SS, seconds, or N@MM:SS)`);
  let sec = 0; for (const p of parts) sec = sec * 60 + p;
  return base + sec;
}

const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
function median(a) { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; }
function smooth(a, w) {
  const out = new Array(a.length).fill(0);
  for (let i = 0; i < a.length; i++) {
    const lo = Math.max(0, i - w), hi = Math.min(a.length - 1, i + w);
    let acc = 0; for (let j = lo; j <= hi; j++) acc += a[j];
    out[i] = acc / (hi - lo + 1);
  }
  return out;
}

// ------------------------------------------------------------- input files

const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.ts', '.m4v']);
function listInputs(pos) {
  if (!pos.length) throw new Error('Give a folder of LiveBarn segments (or the files themselves).');
  let files;
  if (pos.length === 1 && fs.existsSync(pos[0]) && fs.statSync(pos[0]).isDirectory()) {
    const all = fs.readdirSync(pos[0])
      .filter(f => VIDEO_EXT.has(path.extname(f).toLowerCase()) && !/_youtube/i.test(f)); // never re-ingest our own outputs
    // A clip or any other video left in the game folder would otherwise be concatenated with the
    // segments -- it sorts after them, so the total grows and a later cut silently shifts. When the
    // folder holds real LiveBarn segments, keep only those and say what was ignored. Passing files
    // explicitly still bypasses this, which is how oddly-named sources get stitched on purpose.
    const isSegment = f => /_\d{4}-\d{2}-\d{2}T\d{6}\.[a-z0-9]+$/i.test(f);
    const segs = all.filter(isSegment);
    if (segs.length && segs.length !== all.length)
      for (const f of all.filter(f => !isSegment(f))) console.log(`Ignoring ${f} -- not a LiveBarn segment (pass it explicitly to include it).`);
    files = (segs.length ? segs : all).map(f => path.join(pos[0], f));
  } else {
    files = pos;
  }
  files = files.map(f => path.resolve(f));
  for (const f of files) if (!fs.existsSync(f)) throw new Error(`Missing file: ${f}`);
  if (!files.length) throw new Error('No video files found.');
  // LiveBarn names carry the timestamp, so a natural sort puts segments in order.
  files.sort((a, b) => path.basename(a).localeCompare(path.basename(b), undefined, { numeric: true, sensitivity: 'base' }));
  return files;
}

function workDir(files) { return path.dirname(files[0]); }

async function probeFile(f) {
  const j = JSON.parse(await runCapture(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', f]));
  const v = j.streams.find(s => s.codec_type === 'video');
  const a = j.streams.find(s => s.codec_type === 'audio');
  if (!v) throw new Error(`No video stream in ${f}`);
  const rate = (v.avg_frame_rate && v.avg_frame_rate !== '0/0') ? v.avg_frame_rate : (v.r_frame_rate || '30/1');
  const [n, d] = rate.split('/').map(Number);
  return {
    file: f, name: path.basename(f),
    // video length is the trustworthy one: LiveBarn's audio timestamps overrun it by tens of ms
    duration: parseFloat(v.duration) || parseFloat(j.format.duration) || 0,
    width: v.width, height: v.height, fps: n / (d || 1), vcodec: v.codec_name,
    // NOMINAL rate as a rational string ("30/1"). avg_frame_rate above is the MEASURED rate and
    // drifts off nominal on some LiveBarn segments; the CFR conform in cmdBuild needs the nominal one.
    rfps: (v.r_frame_rate && v.r_frame_rate !== '0/0') ? v.r_frame_rate : rate,
    hasAudio: !!a, acodec: a ? a.codec_name : null, channels: a ? (Number(a.channels) || 2) : 0, sizeMB: Math.round((Number(j.format.size) || 0) / 1048576),
  };
}

async function probeAll(files) {
  const info = [];
  let offset = 0;
  for (const f of files) {
    const p = await probeFile(f);
    p.offset = offset; offset += p.duration;
    info.push(p);
  }
  return { info, total: offset, offsets: info.map(i => i.offset) };
}

function printProbe({ info, total }) {
  console.log('#  starts at  duration  res        fps    audio  size    file');
  info.forEach((p, i) => {
    console.log(`${String(i + 1).padEnd(2)} ${fmtTime(p.offset).padEnd(10)} ${fmtTime(p.duration).padEnd(9)} ${`${p.width}x${p.height}`.padEnd(10)} ${p.fps.toFixed(2).padEnd(6)} ${(p.hasAudio ? p.acodec : 'NONE').padEnd(6)} ${(p.sizeMB + 'MB').padEnd(7)} ${p.name}`);
  });
  console.log(`Total stitched length: ${fmtTime(total)}`);
  const res = new Set(info.map(p => `${p.width}x${p.height}`));
  if (res.size > 1) console.log('WARNING: segments have different resolutions; the build will scale them all to the output size.');
}

// `durations` (video length per file) pins the concat demuxer's per-file offset; without it the
// demuxer uses the container duration, which LiveBarn's broken audio clock overstates by ~40 ms
// per segment and the video would drift ahead of the sample-counted audio at every seam.
function writeConcatList(files, durations) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'livebarn-'));
  const p = path.join(dir, 'list.txt');
  const esc = f => path.resolve(f).replace(/\\/g, '/').replace(/'/g, "'\\''");
  const lines = files.map((f, i) => `file '${esc(f)}'` + (durations && durations[i] ? `\nduration ${durations[i].toFixed(6)}` : ''));
  fs.writeFileSync(p, lines.join('\n') + '\n');
  return p;
}

// ------------------------------------------------------------ audio events

// in-place iterative radix-2 FFT
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = i + k + len / 2;
        const br = re[b] * cr - im[b] * ci, bi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - br; im[b] = im[a] - bi;
        re[a] += br; im[a] += bi;
        const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
}

// spectral flatness (0 = pure tone, 1 = white noise) and dominant frequency over a sample range
function tonalStats(pcm, from, to, sr) {
  const N = 1024, hop = 512;
  const re = new Float64Array(N), im = new Float64Array(N);
  const flat = [], peaks = [];
  for (let s = from; s + N <= to; s += hop) {
    for (let i = 0; i < N; i++) { re[i] = (pcm[s + i] / 32768) * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1))); im[i] = 0; }
    fft(re, im);
    let sumLog = 0, sum = 0, maxP = 0, maxK = 0;
    const lo = 3, hi = N / 2;
    for (let k = lo; k < hi; k++) {
      const p = re[k] * re[k] + im[k] * im[k] + 1e-12;
      sumLog += Math.log(p); sum += p;
      if (p > maxP) { maxP = p; maxK = k; }
    }
    const cnt = hi - lo;
    flat.push(Math.exp(sumLog / cnt) / (sum / cnt));
    peaks.push(maxK * sr / N);
  }
  if (!flat.length) return null;
  const medPeak = median(peaks);
  const sd = Math.sqrt(mean(peaks.map(p => (p - medPeak) ** 2)));
  return { flatness: mean(flat), peakHz: medPeak, peakSd: sd };
}

async function decodeAudio(file, sr) {
  const buf = await runCapture(FFMPEG, ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', String(sr), '-f', 's16le', '-'], { binary: true });
  const aligned = Buffer.from(buf); // fresh copy so byteOffset is 0
  return new Int16Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.length / 2));
}

function detectAudioEvents(pcm, sr) {
  const frame = Math.round(sr * 0.05);
  const n = Math.floor(pcm.length / frame);
  if (n < 20) return { usable: false, reason: 'too short', events: [] };
  const db = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let acc = 0; const o = i * frame;
    for (let j = 0; j < frame; j++) { const v = pcm[o + j]; acc += v * v; }
    db[i] = 20 * Math.log10(Math.sqrt(acc / frame) / 32768 + 1e-9);
  }
  const sorted = Float32Array.from(db).sort();
  const q = p => sorted[Math.min(n - 1, Math.floor(p * n))];
  const med = q(0.5), p99 = q(0.99), max = sorted[n - 1];
  const stats = { medianDb: med, p99Db: p99, maxDb: max };
  if (max < -40) return { usable: false, reason: `audio is effectively silent (peak ${max.toFixed(0)} dBFS)`, events: [], stats };
  if (max - med < 12) return { usable: false, reason: `audio has no dynamics (flat noise/hum, peak only ${(max - med).toFixed(1)} dB above the floor)`, events: [], stats };

  const thr = Math.max(med + 15, p99 - 6, -38);
  const gapFrames = 6; // merge loud runs separated by <= 0.3 s (pulsed horns)
  const runs = [];
  let start = -1, lastLoud = -1;
  for (let i = 0; i <= n; i++) {
    const loud = i < n && db[i] > thr;
    if (loud) { if (start < 0) start = i; lastLoud = i; }
    else if (start >= 0 && (i - lastLoud > gapFrames || i === n)) { runs.push([start, lastLoud + 1]); start = -1; }
  }
  const events = [];
  for (const [a, b] of runs) {
    const dur = (b - a) * frame / sr;
    if (dur < 0.25 || dur > 12) continue;
    const ts = tonalStats(pcm, a * frame, b * frame, sr);
    if (!ts) continue;
    let level = 0; for (let i = a; i < b; i++) level += db[i]; level /= (b - a);
    let type = 'noise';
    if (ts.flatness < 0.25 && ts.peakHz >= 100 && ts.peakHz <= 1500 && ts.peakSd < 200 && dur >= 0.6) type = 'horn';
    else if (ts.flatness < 0.3 && ts.peakHz > 1500 && ts.peakHz <= 4000 && dur <= 2.5) type = 'whistle';
    events.push({ t: a * frame / sr, end: b * frame / sr, dur, type, db: level, peakHz: ts.peakHz, flatness: ts.flatness });
  }
  return { usable: true, events, stats: { ...stats, thresholdDb: thr } };
}

// ------------------------------------------------------------- video motion

async function motionSeries(listPath, startSec, durSec) {
  const W = 160, H = 90, fl = W * H;
  const buf = await runCapture(FFMPEG, ['-v', 'error', '-ss', String(Math.max(0, startSec)), '-t', String(durSec),
    '-f', 'concat', '-safe', '0', '-i', listPath, '-vf', `fps=1,scale=${W}:${H},format=gray`, '-f', 'rawvideo', '-'], { binary: true });
  const n = Math.floor(buf.length / fl);
  const m = [];
  for (let i = 1; i < n; i++) {
    let acc = 0; const a = (i - 1) * fl, b = i * fl;
    for (let j = 0; j < fl; j++) acc += Math.abs(buf[b + j] - buf[a + j]);
    m.push(acc / fl);
  }
  return m; // m[k] = motion between second k and k+1 after startSec
}

// After the final horn, the handshake line keeps players on the ice; cut when motion collapses.
function findHandshakeEnd(m, minAfter, maxAfter) {
  if (m.length < 60) return null;
  const baseline = mean(m.slice(15, Math.min(90, m.length)));
  if (baseline <= 0) return null;
  const sm = smooth(m, 7);
  for (let t = minAfter; t < m.length; t++) {
    if (sm[t] < 0.35 * baseline) return Math.min(maxAfter, t + 5);
  }
  return null;
}

// After the warm-up horn the ice empties (trough), then play starts (motion returns).
function findPlayStart(m) {
  if (m.length < 120) return null;
  const sm = smooth(m, 5);
  const later = median(sm.slice(-120));
  let trough = 0;
  for (let t = 0; t < Math.min(300, sm.length); t++) if (sm[t] < sm[trough]) trough = t;
  if (later <= 0 || sm[trough] / later > 0.7) return null; // no clear empty-ice trough
  for (let t = trough; t < sm.length - 10; t++) {
    let ok = true;
    for (let k = 0; k < 10; k++) if (sm[t + k] < 0.6 * later) { ok = false; break; }
    if (ok) return Math.max(0, t - 5);
  }
  return null;
}

// -------------------------------------------------------------- commands

async function cmdDoctor() {
  console.log(`skill root : ${ROOT}`);
  console.log(`ffmpeg     : ${FFMPEG || 'MISSING'}`);
  console.log(`ffprobe    : ${FFPROBE || 'MISSING'}`);
  if (FFMPEG) {
    const ver = spawnSync(FFMPEG, ['-version'], { encoding: 'utf8' }).stdout.split('\n')[0];
    console.log(`version    : ${ver}`);
    const enc = spawnSync(FFMPEG, ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout;
    console.log(`libx264    : ${/libx264/.test(enc) ? 'yes' : 'NO'}`);
    console.log(`h264_nvenc : ${/h264_nvenc/.test(enc) ? 'listed (GPU availability is checked at encode time)' : 'no'}`);
  }
  console.log(`googleapis : ${fs.existsSync(path.join(ROOT, 'node_modules', 'googleapis')) ? 'installed' : 'NOT installed (npm install in skill root; only needed for upload)'}`);
  console.log(`OAuth      : client_secret.json ${fs.existsSync(path.join(SECRETS, 'client_secret.json')) ? 'present' : 'MISSING (needed for upload)'}, token ${fs.existsSync(path.join(SECRETS, 'token.json')) ? 'present' : 'not yet authorized'}`);
}

async function cmdProbe(pos) {
  needFfmpeg();
  const files = listInputs(pos);
  printProbe(await probeAll(files));
}

async function cmdSheet(pos, opt) {
  needFfmpeg();
  const files = listInputs(pos);
  const every = Number(opt.every || 60);
  const cols = 6;
  const pr = await probeAll(files);
  const font = IS_WIN ? 'C\\:/Windows/Fonts/arial.ttf' : '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
  for (let i = 0; i < files.length; i++) {
    const p = pr.info[i];
    const rows = Math.max(1, Math.ceil(p.duration / every / cols));
    const out = path.join(path.dirname(p.file), `${path.parse(p.name).name}_sheet.png`);
    const draw = `drawtext=fontfile='${font}':text='#${i + 1}  %{pts\\:hms}':fontsize=26:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=6:x=10:y=10`;
    const vf = `fps=1/${every},${draw},scale=400:-2,tile=${cols}x${rows}:padding=4:margin=4`;
    try {
      await runCapture(FFMPEG, ['-y', '-v', 'error', '-i', p.file, '-vf', vf, '-frames:v', '1', out]);
    } catch (e) {
      // fall back without timestamps if drawtext/font is unavailable
      await runCapture(FFMPEG, ['-y', '-v', 'error', '-i', p.file, '-vf', `fps=1/${every},scale=400:-2,tile=${cols}x${rows}:padding=4:margin=4`, '-frames:v', '1', out]);
    }
    console.log(`#${i + 1} ${p.name}  (starts at ${fmtTime(p.offset)} in the stitched video)  ->  ${out}`);
  }
  console.log(`\nEach thumbnail is ${every}s apart, ${cols} per row (row r, col c => (r*${cols}+c)*${every}s into that file).`);
  console.log('Give times as N@MM:SS (file number @ time within that file) or as a global H:MM:SS.');
}

async function cmdDetect(pos, opt) {
  needFfmpeg();
  const files = listInputs(pos);
  const pr = await probeAll(files);
  printProbe(pr);
  const sr = 8000;
  const handshakeMin = Number(opt['handshake-min'] || 60);
  const handshakeMax = Number(opt['handshake-max'] || 300);
  const startOffset = Number(opt['start-offset'] || 0);
  const refine = !opt['no-refine'];

  console.log('\nAnalysing audio...');
  const all = [];
  const reasons = [];
  for (const p of pr.info) {
    if (!p.hasAudio) { reasons.push(`${p.name}: no audio track`); continue; }
    const pcm = await decodeAudio(p.file, sr);
    const r = detectAudioEvents(pcm, sr);
    if (!r.usable) { reasons.push(`${p.name}: ${r.reason}`); continue; }
    for (const e of r.events) all.push({ ...e, t: e.t + p.offset, end: e.end + p.offset, file: p.name });
  }
  const horns = all.filter(e => e.type === 'horn');
  const whistles = all.filter(e => e.type === 'whistle');
  const result = { files: pr.info.map(p => ({ name: p.name, offset: p.offset, duration: p.duration })), total: pr.total, audioUsable: horns.length > 0 || whistles.length > 0, events: all, proposal: null, notes: [] };

  if (reasons.length) { console.log('Audio problems:'); for (const r of reasons) console.log('  - ' + r); }
  if (!all.length) {
    console.log('\nNO USABLE AUDIO EVENTS. Ask for the start and end manually.');
    console.log(`Run:  node "${SCRIPT_PATH}" sheet "${pos.join('" "')}"   to make thumbnail sheets, then build with --start/--end.`);
    result.notes.push('no usable audio');
  } else {
    console.log(`\nDetected ${horns.length} horn(s), ${whistles.length} whistle(s):`);
    for (const e of all.filter(e => e.type !== 'noise')) {
      console.log(`  ${fmtTime(e.t).padEnd(9)} ${e.type.padEnd(8)} ${e.dur.toFixed(1)}s  ${e.db.toFixed(0)} dB  ${e.peakHz.toFixed(0)} Hz  flat=${e.flatness.toFixed(2)}  (${e.file})`);
    }
    if (!horns.length) {
      console.log('\nNo horns found (only whistles). Cannot propose a cut; ask for start/end manually.');
    } else {
      const first = horns[0], last = horns[horns.length - 1];
      let start = first.end + startOffset;
      let end = last.end + 180;
      const notes = [];
      if (horns.length > 8) notes.push(`Many horns (${horns.length}) - some may be goal horns or the next game's warm-up; check the list.`);
      if (last.t - first.t < 20 * 60) notes.push(`First and last horn are only ${fmtTime(last.t - first.t)} apart - unusual for a full game.`);
      if (first.t < 60) notes.push('First horn is within the first minute; the recording may have started after warm-up.');
      if (refine) {
        const list = writeConcatList(files, pr.info.map(p => p.duration));
        try {
          console.log('\nRefining start from video motion (warm-up horn -> faceoff)...');
          const m = await motionSeries(list, first.end, 480);
          const ps = findPlayStart(m);
          if (ps !== null) { start = first.end + ps + startOffset; notes.push(`Start refined to first sustained play ${fmtTime(ps)} after the warm-up horn.`); }
          else notes.push('Could not see an empty-ice gap after the warm-up horn; start = warm-up horn.');
          console.log('Refining end from video motion (final horn -> handshake line -> empty ice)...');
          const m2 = await motionSeries(list, last.end, handshakeMax + 5);
          const he = findHandshakeEnd(m2, handshakeMin, handshakeMax);
          if (he !== null) { end = last.end + he; notes.push(`End set ${fmtTime(he)} after the final horn (ice emptied).`); }
          else { end = last.end + Math.min(180, handshakeMax); notes.push('Could not see the ice empty; end = final horn + 3:00.'); }
        } catch (e) {
          notes.push('Motion refinement failed: ' + e.message.split('\n')[0]);
        }
      }
      end = Math.min(end, pr.total);
      result.proposal = { start, end, startHMS: fmtTime(start), endHMS: fmtTime(end), warmupHorn: first.t, finalHorn: last.t };
      result.notes.push(...notes);
      console.log('\nPROPOSED CUT');
      console.log(`  start : ${fmtTime(start)}   (warm-up horn at ${fmtTime(first.t)})`);
      console.log(`  end   : ${fmtTime(end)}   (final horn at ${fmtTime(last.t)}, keeps the handshake line)`);
      console.log(`  length: ${fmtTime(end - start)}`);
      for (const n of notes) console.log('  note  : ' + n);
      console.log(`\nConfirm or adjust, then build:\n  node "${SCRIPT_PATH}" build "${pos.join('" "')}" --start ${fmtTime(start)} --end ${fmtTime(end)}`);
    }
  }
  const outJson = path.join(workDir(files), 'livebarn-detect.json');
  fs.writeFileSync(outJson, JSON.stringify(result, null, 2));
  console.log(`\nWrote ${outJson}`);
}

function encoderArgs(kind, fps, boost, preset, crf) {
  // CRF 20 at 1440p / 18 at 1080p lands ~12-18 Mbps: visually identical after YouTube's transcode, half the upload of CRF 17.
  crf = String(crf || (boost ? 20 : 18));
  const g = String(Math.max(1, Math.round(fps / 2))); // YouTube: closed GOP of half the frame rate
  const common = ['-pix_fmt', 'yuv420p', '-g', g, '-keyint_min', g, '-bf', '2', '-profile:v', 'high'];
  if (kind === 'nvenc') {
    return ['-c:v', 'h264_nvenc', '-preset', preset || 'slow', '-rc', 'vbr', '-cq', crf, '-b:v', boost ? '28M' : '18M',
      '-maxrate', boost ? '40M' : '26M', '-bufsize', boost ? '60M' : '40M', '-spatial_aq', '1', '-aq-strength', '8', ...common];
  }
  return ['-c:v', 'libx264', '-preset', preset || 'medium', '-crf', crf, '-maxrate', boost ? '40M' : '24M', '-bufsize', boost ? '60M' : '40M',
    '-sc_threshold', '0', '-flags', '+cgop', '-x264-params', 'open-gop=0', ...common];
}

async function cmdBuild(pos, opt) {
  needFfmpeg();
  const files = listInputs(pos);
  const pr = await probeAll(files);
  const start = opt.start !== undefined ? parseTime(opt.start, pr.offsets) : 0;
  const end = opt.end !== undefined ? parseTime(opt.end, pr.offsets) : pr.total;
  if (end <= start) throw new Error(`end (${fmtTime(end)}) must be after start (${fmtTime(start)})`);
  if (end > pr.total + 1) throw new Error(`end (${fmtTime(end)}) is past the total length (${fmtTime(pr.total)})`);

  const dir = workDir(files);
  const out = opt.out ? path.resolve(opt.out) : path.join(dir, `${path.basename(dir)}_youtube.mp4`);
  // 1440p by default: the source is 1080p so this is an upscale and adds no detail, but
  // YouTube gives >=1440p uploads the VP9 / higher-bitrate ladder instead of AVC, which is
  // the single most effective fix for 'it looks blurry on YouTube'. --no-boost opts out.
  const boost = opt['no-boost'] ? false : (opt.boost === undefined ? true : !!opt.boost);
  const first = pr.info[0];
  const fps = first.fps || 30;
  const allAudio = pr.info.every(p => p.hasAudio), anyAudio = pr.info.some(p => p.hasAudio);
  const list = writeConcatList(files, pr.info.map(p => p.duration));

  const vf = [];
  if (boost) vf.push('scale=2560:1440:flags=lanczos', 'unsharp=5:5:0.5:5:5:0.0');
  else if (first.height < 1080 || first.width < 1920) vf.push('scale=1920:1080:flags=lanczos', 'unsharp=5:5:0.5:5:5:0.0');
  else if (pr.info.some(p => p.width !== first.width || p.height !== first.height)) vf.push(`scale=${first.width}:${first.height}:flags=lanczos`);
  vf.push('format=yuv420p');

  const abr = pr.info.every(p => p.channels >= 2) ? '384k' : '192k'; // YouTube: 384k stereo, mono needs far less
  if (!allAudio && anyAudio) console.log('WARNING: some segments lack audio; the output will have NO audio track so the concat stays in sync.');

  // LiveBarn's audio packets carry garbage timestamps (thousands of repeated/backwards PTS per
  // segment) while the samples themselves are complete and continuous -- packet count x frame size
  // matches the video length within 10 ms. Trusting those timestamps makes the AAC encoder drop and
  // repeat frames (choppy audio), so the audio clock is rebuilt from the sample count
  // (asetpts=N/SR/TB) and both streams are trimmed in the filter graph rather than with -ss.
  const s = start.toFixed(3), e = end.toFixed(3);
  // VIDEO AND AUDIO ARE ENCODED IN SEPARATE PASSES, THEN MUXED. Do not "simplify" this back into
  // one filter_complex carrying both branches: doing so silently truncates the video.
  //
  // On the 2026-10-18 game (4 segments) the one-pass build wrote 61,726 of 156,690 frames -- 34:18
  // of video against 1:27:03 of audio -- while exiting 0 and reporting `time=01:27:03  dup=1
  // drop=0`. Every signal ffmpeg gives says success, and the container reports the LONGEST stream,
  // so even `format=duration` reads back as correct. It is invisible unless you check per stream.
  //
  // Bisected at 640x360 (same truncation as 2560x1440, to the frame, so it is not cost or memory):
  //   video branch alone, with cfr      -> 156,678 frames   correct
  //   both branches, without cfr        ->  61,696 frames   truncated
  // So -fps_mode cfr is innocent and the AUDIO BRANCH is what kills the video stream. The input
  // chain is provably clean: the concat demuxer yields 216,000 packets over 0 -> 7200.43 s with
  // zero duplicate or backwards PTS, and the video filter chain on its own yields every frame.
  //
  // The audio clock still has to be rebuilt from the sample count (asetpts=N/SR/TB): LiveBarn's
  // audio packets carry thousands of repeated/backwards timestamps per segment while the samples
  // themselves are complete, and trusting those timestamps makes AAC drop and repeat frames (the
  // "choppy audio" this skill already fixes). Both streams are trimmed in the filter graph rather
  // than with -ss for the same reason.
  // A segment is not always recorded at exactly its nominal rate. On 2026-12-13 (game 9693)
  // segment 1 measured avg_frame_rate 3963500/132489 = 29.9157 fps while segments 2 and 3 were 30.
  // setpts=N/FRAME_RATE/TB stamps the Nth frame at N/30 regardless, so the 40,560 real frames of
  // that segment were relabelled 3.9 s SHORTER than the wall-clock span they cover: video ran
  // progressively ahead of audio through period 1 and stayed ~4 s out for the rest of the game.
  // Nothing was truncated -- every frame was present and ffmpeg exited 0; only the per-stream
  // duration check caught it. Conform to the nominal rate FIRST (fps= resamples against the real
  // source timestamps, duplicating ~100 frames over 22 minutes, imperceptible), so the setpts
  // relabel afterwards is exact. Rational string, so 30000/1001 stays exact too.
  const cfr = pr.info[0].rfps || '30/1';
  const vGraph = `[0:v]trim=start=${s}:end=${e},fps=${cfr},setpts=N/(${cfr})/TB,${vf.join(',')}[v]`;
  const aGraph = `[0:a]asetpts=N/SR/TB,atrim=start=${s}:end=${e},asetpts=PTS-STARTPTS,aresample=48000[a]`;

  let kind = opt.encoder || 'x264';
  const tmpV = out.replace(/\.mp4$/i, '') + '.video.tmp.mp4';
  const tmpA = out.replace(/\.mp4$/i, '') + '.audio.tmp.m4a';
  const buildV = k => ['-y', '-hide_banner', '-loglevel', 'warning',
    '-f', 'concat', '-safe', '0', '-i', list,
    '-filter_complex', vGraph, '-map', '[v]', '-an', '-fps_mode', 'cfr',
    ...encoderArgs(k, fps, boost, opt.preset, opt.crf), tmpV];
  const buildA = () => ['-y', '-hide_banner', '-loglevel', 'warning',
    '-f', 'concat', '-safe', '0', '-i', list,
    '-filter_complex', aGraph, '-map', '[a]', '-vn', '-c:a', 'aac', '-b:a', abr, tmpA];
  const buildMux = () => ['-y', '-hide_banner', '-loglevel', 'warning',
    '-i', tmpV, ...(allAudio ? ['-i', tmpA] : []), '-map', '0:v', ...(allAudio ? ['-map', '1:a'] : []),
    '-c', 'copy', '-movflags', '+faststart', out];
  const build = k => buildV(k);   // kept for --dry-run, which shows the video pass

  console.log(`Input  : ${files.length} segment(s), ${fmtTime(pr.total)} total, ${first.width}x${first.height} @ ${fps.toFixed(2)} fps`);
  console.log(`Cut    : ${fmtTime(start)} -> ${fmtTime(end)}  (${fmtTime(end - start)})`);
  console.log(`Output : ${out}  [${boost ? '2560x1440 (YouTube VP9 tier)' : (vf[0].startsWith('scale=1920') ? '1920x1080 upscaled' : 'native')}, ${kind}, ${allAudio ? 'AAC ' + abr : 'no audio'}]`);
  if (opt['dry-run']) { console.log('\n' + [FFMPEG, ...build(kind)].map(a => /\s/.test(a) ? `"${a}"` : a).join(' ')); return; }

  const t0 = Date.now();
  const target = end - start;
  const expectFrames = Math.round(target * fps);
  prog.startJob(`build ${path.basename(dir)}`, allAudio ? ['video', 'audio', 'mux'] : ['video', 'mux'],
    { out, cut: `${fmtTime(start)} -> ${fmtTime(end)} (${fmtTime(target)})` });

  console.log('\n[1/3] video');
  try {
    await runLiveProgress(FFMPEG, buildV(kind), prog.ffmpegProgress(expectFrames, target, stageReporter('video', 'video')));
  } catch (e) {
    if (kind === 'nvenc') {
      console.log('\nNVENC encode failed (' + e.message.split('\n')[0] + '); retrying with libx264...');
      kind = 'x264';
      await runLiveProgress(FFMPEG, buildV(kind), prog.ffmpegProgress(expectFrames, target, stageReporter('video', 'video')));
    } else { prog.stage('video', { status: 'failed' }); prog.finishJob(e.message); throw e; }
  }
  prog.stage('video', { status: 'done', pct: 1 });
  if (allAudio) {
    console.log('\n[2/3] audio');
    await runLiveProgress(FFMPEG, buildA(), prog.ffmpegProgress(0, target, stageReporter('audio', 'audio')));
    prog.stage('audio', { status: 'done', pct: 1 });
  }
  console.log(`\n[3/3] mux${allAudio ? '' : ' (no audio)'}`);
  prog.stage('mux', { status: 'running', pct: 0 });
  await runLive(FFMPEG, buildMux());
  prog.stage('mux', { status: 'done', pct: 1 });
  for (const t of [tmpV, tmpA]) { try { fs.unlinkSync(t); } catch {} }
  const mins = ((Date.now() - t0) / 60000).toFixed(1);
  const o = await probeFile(out);
  console.log(`\nDone in ${mins} min: ${out}`);
  console.log(`  ${o.width}x${o.height} @ ${o.fps.toFixed(2)} fps, ${fmtTime(o.duration)}, ${o.vcodec}/${o.acodec || 'no audio'}, ${o.sizeMB} MB (~${(o.sizeMB * 8 / o.duration).toFixed(1)} Mbps)`);
  await verifyOutput(out, end - start);
  prog.finishJob();
}

// A truncated encode does NOT fail: ffmpeg can exit 0 having written a fraction of the frames, and
// the container's duration reports the LONGEST stream, so a master with 34 min of video against
// 87 min of audio probes as a perfectly correct 87 min. Check the streams against each other and
// against the cut that was asked for, or the breakage ships. (2026-10-18, game 9643.)
async function verifyOutput(out, wanted) {
  // runCapture resolves to the stdout STRING, not a {stdout} object. Reading `.stdout` here made
  // JSON.parse throw, and an earlier version swallowed that in a bare `catch { return }` -- so the
  // check silently passed the very truncation it exists to catch. Never no-op on a parse failure:
  // say the check could not run.
  let streams;
  try {
    streams = JSON.parse(await runCapture(FFPROBE, ['-v', 'error', '-show_entries',
      'stream=codec_type,duration,nb_frames,r_frame_rate', '-of', 'json', out])).streams || [];
  } catch (e) {
    console.log(`  WARNING: could not verify the output (${e.message.split('\n')[0]}) -- check it by hand.`);
    return;
  }
  const v = streams.find(s => s.codec_type === 'video');
  const a = streams.find(s => s.codec_type === 'audio');
  const vd = v && Number(v.duration), ad = a && Number(a.duration);
  const bad = [];
  if (vd && Math.abs(vd - wanted) > 2) bad.push(`video is ${fmtTime(vd)}, asked for ${fmtTime(wanted)}`);
  if (vd && ad && Math.abs(vd - ad) > 2) bad.push(`video ${fmtTime(vd)} vs audio ${fmtTime(ad)}`);
  if (v && v.nb_frames && vd) {
    const [n, d] = String(v.r_frame_rate).split('/').map(Number);
    const expect = wanted * (d ? n / d : n);
    if (Math.abs(Number(v.nb_frames) - expect) > expect * 0.01)
      bad.push(`${v.nb_frames} frames, expected ~${Math.round(expect)}`);
  }
  if (!bad.length) { console.log('  verified: video and audio both match the requested cut.'); return; }
  console.log('\n*** THIS MASTER IS BROKEN -- DO NOT UPLOAD IT ***');
  bad.forEach(b => console.log(`  - ${b}`));
  console.log('  Re-run the build. If it recurs, the concat seam timestamps are the usual cause.');
  process.exitCode = 1;
}

function openBrowser(url) {
  // rundll32 passes the URL verbatim; `cmd /c start` would split it at every '&'.
  if (IS_WIN) spawn('rundll32', ['url.dll,FileProtocolHandler', url], { stdio: 'ignore', detached: true }).unref();
  else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).unref();
}

async function getAuth() {
  let google;
  try { ({ google } = await import('googleapis')); }
  catch { throw new Error(`googleapis is not installed. Run:  npm install   in ${ROOT}`); }
  const secretPath = path.join(SECRETS, 'client_secret.json');
  const tokenPath = path.join(SECRETS, 'token.json');
  if (!fs.existsSync(secretPath)) {
    throw new Error(`Missing ${secretPath}\n` +
      'Create an OAuth "Desktop app" client in Google Cloud Console (YouTube Data API v3 enabled), download the JSON, and save it there.');
  }
  fs.mkdirSync(SECRETS, { recursive: true });
  const cs = JSON.parse(fs.readFileSync(secretPath, 'utf8'));
  const c = cs.installed || cs.web;
  const port = 8089, redirect = `http://127.0.0.1:${port}/`;
  const oauth = new google.auth.OAuth2(c.client_id, c.client_secret, redirect);
  const save = t => fs.writeFileSync(tokenPath, JSON.stringify({ ...(fs.existsSync(tokenPath) ? JSON.parse(fs.readFileSync(tokenPath, 'utf8')) : {}), ...t }, null, 2));
  oauth.on('tokens', save);
  if (fs.existsSync(tokenPath)) { oauth.setCredentials(JSON.parse(fs.readFileSync(tokenPath, 'utf8'))); return { google, oauth }; }

  const url = oauth.generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube'] });
  console.log('Authorize this app in the browser (opening it now):\n' + url + '\n');
  openBrowser(url);
  const code = await new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, redirect);
      const code = u.searchParams.get('code');
      res.setHeader('Content-Type', 'text/html');
      res.end(code ? '<h2>Authorized. You can close this tab.</h2>' : '<h2>No code received.</h2>');
      if (code) { srv.close(); resolve(code); }
    });
    srv.on('error', reject);
    srv.listen(port, '127.0.0.1');
  });
  const { tokens } = await oauth.getToken(code);
  oauth.setCredentials(tokens); save(tokens);
  console.log('Authorization saved to ' + tokenPath);
  return { google, oauth };
}

// ----------------------------------------------------------------- resumable upload (large files)
// googleapis-common only implements uploadType=multipart/media: the whole file goes up in ONE
// request with no way to resume. A 5.7 GB master died at 10% with ECONNRESET on 2026-10-03 and had
// to start over. So drive YouTube's resumable protocol directly: open a session, PUT the file in
// chunks, and on any network failure ask the server how much it actually has and carry on from
// there. Chunks must be a multiple of 256 KiB (except the last).
const RESUMABLE_CHUNK = 8 * 1024 * 1024;

async function resumableUpload(oauth, file, requestBody, { part, notifySubscribers, onProgress }) {
  const size = fs.statSync(file).size;
  const token = (await oauth.getAccessToken()).token;
  const q = new URLSearchParams({ uploadType: 'resumable', part, notifySubscribers: String(!!notifySubscribers) });
  const init = await fetch(`https://youtube.googleapis.com/upload/youtube/v3/videos?${q}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json; charset=UTF-8',
      'x-upload-content-length': String(size),
      'x-upload-content-type': 'video/mp4',
    },
    body: JSON.stringify(requestBody),
  });
  if (!init.ok) throw new Error(`Could not open the upload session: ${init.status} ${await init.text()}`);
  const session = init.headers.get('location');
  if (!session) throw new Error('Upload session opened but returned no Location header.');

  const fd = fs.openSync(file, 'r');
  try {
    let offset = 0, attempts = 0;
    while (offset < size) {
      const len = Math.min(RESUMABLE_CHUNK, size - offset);
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, offset);
      let res;
      try {
        res = await fetch(session, {
          method: 'PUT',
          headers: { 'content-length': String(len), 'content-range': `bytes ${offset}-${offset + len - 1}/${size}` },
          body: buf,
        });
      } catch (e) {
        // Network died mid-chunk. The server may still have taken some of it, so never assume --
        // ask, and resume from whatever it actually holds.
        if (++attempts > 8) throw new Error(`Upload failed after ${attempts} attempts: ${e.message}`);
        process.stdout.write(`\n  connection lost (${e.message}); asking the server where it got to...`);
        await new Promise(r => setTimeout(r, Math.min(30000, 1000 * 2 ** attempts)));
        offset = await resumeOffset(session, size);
        continue;
      }
      if (res.status === 308) {               // Resume Incomplete: Range is what the server has
        const range = res.headers.get('range');
        offset = range ? Number(range.split('-')[1]) + 1 : offset + len;
        attempts = 0;
        if (onProgress) onProgress(offset, size);
        continue;
      }
      if (res.status === 200 || res.status === 201) { if (onProgress) onProgress(size, size); return JSON.parse(await res.text()); }
      if (res.status >= 500 || res.status === 429) {  // transient: back off and re-ask
        if (++attempts > 8) throw new Error(`Upload failed: ${res.status} ${await res.text()}`);
        await new Promise(r => setTimeout(r, Math.min(30000, 1000 * 2 ** attempts)));
        offset = await resumeOffset(session, size);
        continue;
      }
      throw new Error(`Upload rejected: ${res.status} ${await res.text()}`);
    }
    throw new Error('Upload finished sending but YouTube never returned the video resource.');
  } finally {
    fs.closeSync(fd);
  }
}

// "How many bytes do you actually have?" -- a zero-length PUT with Content-Range: bytes */<size>.
async function resumeOffset(session, size) {
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(session, { method: 'PUT', headers: { 'content-length': '0', 'content-range': `bytes */${size}` } });
      if (r.status === 200 || r.status === 201) return size;
      const range = r.headers.get('range');
      return range ? Number(range.split('-')[1]) + 1 : 0;
    } catch {
      await new Promise(r => setTimeout(r, 2000 * (i + 1)));
    }
  }
  throw new Error('Lost the upload session while trying to resume.');
}

async function cmdUpload(pos, opt) {
  const file = pos[0];
  if (!file || !fs.existsSync(file)) throw new Error('Give the video file to upload.');
  // Steps that run AFTER the bytes are on YouTube and so must not fail the upload -- collected
  // here and reprinted loudly at the end (see the end of this function).
  const postFailures = [];
  // --title-file mirrors `update`, which has always taken one. `describe` writes the title to
  // youtube-title.txt precisely so it does not have to be retyped, and the documented new-game flow
  // says to pass that file here -- but upload only ever read --title, so following the flow failed
  // with "--title is required" and invited someone to paste the title by hand instead.
  const titleFile = opt['title-file'] ? String(opt['title-file'])
    : fs.existsSync(path.join(path.dirname(file), 'youtube-title.txt'))
      ? path.join(path.dirname(file), 'youtube-title.txt') : null;
  const title = opt.title ? String(opt.title) : titleFile ? fs.readFileSync(titleFile, 'utf8').trim() : '';
  if (!title) throw new Error('--title (or --title-file, or a youtube-title.txt beside the video) is required.');
  const desc = opt['desc-file'] ? fs.readFileSync(String(opt['desc-file']), 'utf8') : String(opt.desc || '');
  // Decide WHICH franchise this upload belongs to before anything is sent. `describe` writes
  // "Game #<id>" on the first line, and that id is league-wide and unique, so it names the repo,
  // the playlist and the dashboard for every step that follows. Without this the second team's
  // uploads all landed in the first team's repo and playlist.
  const descGame = (desc.match(/Game #(\d+)/) || [])[1] || opt.game || null;
  const repo = resolveRepo({ repo: opt.repo, game: descGame });
  opt = { ...opt, repo };
  if (descGame) console.log(`Game ${descGame} -> ${franchiseNameOf(repo)} (${repo})`);
  else console.log(`No "Game #<id>" in the description; defaulting to ${franchiseNameOf(repo)} (${repo})`);
  const { google, oauth } = await getAuth();
  const yt = google.youtube({ version: 'v3', auth: oauth });
  const size = fs.statSync(file).size;
  // The publish chain is the half of the pipeline that used to be invisible: upload, then the data
  // writes that actually make the dashboard link the game. Declare every stage now so `status`
  // shows what is still to come, not just what is happening.
  prog.startJob(`publish ${path.basename(path.dirname(file))}`,
    opt['no-link'] ? ['upload'] : ['upload', 'link', 'film', 'describe', 'update', 'refresh'],
    { out: path.basename(file) });
  prog.stage('upload', { status: 'running', pct: 0, detail: `${(size / 1048576).toFixed(0)} MB` });
  console.log(`Uploading ${path.basename(file)} (${(size / 1048576).toFixed(0)} MB) as "${title}" [${opt.privacy || 'unlisted'}]...`);
  let lastPct = -1;
  let lastUpLine = 0;
  const upProgress = (sent, total) => {
    prog.stage('upload', {
      status: 'running', pct: sent / total,
      detail: `${(sent / 1048576).toFixed(0)}/${(total / 1048576).toFixed(0)} MB`,
    });
    if (Date.now() - lastUpLine > PROGRESS_LINE_S * 1000) {
      lastUpLine = Date.now();
      console.log(`  ${new Date().toTimeString().slice(0, 8)}  upload  ${String(Math.floor(sent / total * 100)).padStart(3)}%  ${(sent / 1048576).toFixed(0)}/${(total / 1048576).toFixed(0)} MB`);
    }
  };
  const snippet = { title, description: desc, tags: opt.tags ? String(opt.tags).split(',').map(s => s.trim()).filter(Boolean) : undefined, categoryId: '17' };
  const status = { privacyStatus: opt.privacy || 'unlisted', selfDeclaredMadeForKids: false };
  // Anything big goes up resumably: a single multipart POST of a game master cannot survive a
  // dropped connection, and these files are gigabytes.
  let data;
  if (size > 64 * 1024 * 1024) {
    data = await resumableUpload(oauth, file, { snippet, status }, {
      part: 'snippet,status', notifySubscribers: !!opt.notify,
      onProgress: (sent, total) => { upProgress(sent, total); const pct = Math.floor(sent / total * 100); if (pct !== lastPct) { lastPct = pct; if (process.stdout.isTTY) process.stdout.write(`\r  ${pct}%  (${(sent / 1048576).toFixed(0)}/${(total / 1048576).toFixed(0)} MB)`); } },
    });
  } else {
    const res = await yt.videos.insert({ part: 'snippet,status', notifySubscribers: !!opt.notify, requestBody: { snippet, status }, media: { body: fs.createReadStream(file) } },
      { onUploadProgress: ev => { upProgress(ev.bytesRead, size); const pct = Math.floor(ev.bytesRead / size * 100); if (pct !== lastPct && pct % 5 === 0) { lastPct = pct; if (process.stdout.isTTY) process.stdout.write(`\r  ${pct}%`); } } });
    data = res.data;
  }
  const id = data.id;
  console.log(`\nUploaded: https://youtu.be/${id}`);
  // The stats repo only sees videos that are in the game-film playlist (scripts/scrape.py reads
  // franchises.json's youtube_playlist_id), so default to it; --playlist none skips.
  const playlist = opt.playlist === undefined ? defaultPlaylistId(repo) : opt.playlist;
  if (playlist && playlist !== 'none') {
    await yt.playlistItems.insert({ part: 'snippet', requestBody: { snippet: { playlistId: String(playlist), resourceId: { kind: 'youtube#video', videoId: id } } } });
    console.log(`Added to playlist ${playlist}`);
  }
  console.log(`Video ID: ${id}`);
  // Linking the video to its game is not an optional extra step -- a video the dashboard cannot see
  // is the normal failure, and leaving it to be remembered later is how it gets forgotten. So do it
  // here: write the description cache + duration (link), then run the scoreboard/anchor sync against
  // the local master (film), then kick the refresh so the box score's play button goes live. Any of
  // these can fail without costing the upload, so they only warn. --no-link opts out.
  if (!opt['no-link']) {
    try {
      prog.stage('link', { status: 'running', pct: 0 });
      await cmdLink([id], opt);
      prog.stage('link', { status: 'done', pct: 1 });
      try {
        const lc = path.join(repo, 'data', 'raw', 'youtube', `${id}.json`);
        if (fs.existsSync(lc)) prog.setGame(JSON.parse(fs.readFileSync(lc, 'utf8')).game_id, repo);
      } catch {}
      let filmed = false;
      prog.stage('film', { status: 'running', pct: 0, detail: 'sampling the master' });
      try { await cmdFilm([id, file], opt); filmed = true; prog.stage('film', { status: 'done', pct: 1 }); }
      catch (e) { prog.stage('film', { status: 'failed', detail: e.message.slice(0, 90) }); console.log(`  (film sync skipped: ${e.message})`); }
      // Writing the chapters used to be a manual tail, and for a good reason that has since
      // expired: the goal-anchor UI is the box score's tag form, which needs a PUBLISHED video to
      // read times off, so at upload time there were never any anchors to publish and a human had
      // to come back later. The clock-freeze procedure derives anchors from the panoramic board
      // and the LOCAL master, so they can exist before the upload ever starts -- and when they do,
      // there is nothing left for a human to do here.
      // Safe to run unconditionally: describe's all-or-nothing `trustedGoals` guard emits every
      // chapter or none, so anchors that are missing or out of order yield a description with no
      // chapters rather than one with wrong ones.
      if (filmed) {
        try {
          // `link` just wrote this cache, so the game id is known without re-deriving it.
          const cache = path.join(repo, 'data', 'raw', 'youtube', `${id}.json`);
          const gameId = fs.existsSync(cache) ? JSON.parse(fs.readFileSync(cache, 'utf8')).game_id : opt.game;
          prog.setGame(gameId, repo);
          prog.stage('describe', { status: 'running', pct: 0 });
          await cmdDescribe([path.dirname(file)], { ...opt, game: gameId, 'no-pull': true });
          prog.stage('describe', { status: 'done', pct: 1 });
          prog.stage('update', { status: 'running', pct: 0 });
          await cmdUpdate([id], { ...opt, dir: path.dirname(file) });
          prog.stage('update', { status: 'done', pct: 1, detail: 'chapters written' });
        } catch (e) {
          prog.stage('describe', { status: 'failed', detail: e.message.slice(0, 90) });
          console.log(`  (chapters not written: ${e.message})`);
          console.log(`  Run: node livebarn.mjs describe "${path.dirname(file)}" && node livebarn.mjs update ${id} --dir "${path.dirname(file)}"`);
          postFailures.push(['describe/update (chapters)', e.message,
            `node livebarn.mjs describe "${path.dirname(file)}" && node livebarn.mjs update ${id} --dir "${path.dirname(file)}"`]);
        }
      }
      if (!opt.refresh) {
        prog.stage('refresh', { status: 'running', pct: 0, detail: 'GitHub workflow' });
        await cmdRefresh(['--wait'], { ...opt, wait: true });
        prog.stage('refresh', { status: 'done', pct: 1 });
      }
      prog.finishJob();
    } catch (e) {
      console.log(`  (could not link this video to its game: ${e.message})`);
      console.log(`  Run: node livebarn.mjs link ${id}`);
      postFailures.push([`link ${id}`, e.message, `node livebarn.mjs link ${id}`]);
    }
  }
  if (opt.refresh) await cmdRefresh([], opt);

  // The upload itself has succeeded by now, so these steps only warn -- but they scroll past in a
  // log hundreds of lines long and the command still exits 0, which is how game 9090 ended up
  // published with no dashboard link while the run looked clean. Repeat them at the very end,
  // where they are the last thing on screen, and exit non-zero so a script cannot miss them.
  if (postFailures.length) {
    console.log('');
    console.log('='.repeat(72));
    console.log(`THE UPLOAD SUCCEEDED, BUT ${postFailures.length} FOLLOW-UP STEP(S) DID NOT:`);
    for (const [what, why, fix] of postFailures) {
      console.log(`  - ${what}: ${why}`);
      console.log(`      fix: ${fix}`);
    }
    console.log('The video is on YouTube. The dashboard does NOT yet link it.');
    console.log('='.repeat(72));
    process.exitCode = 1;
  }
}

// playlist create "<title>" [--desc "..."] [--privacy public|unlisted|private]   -> prints the id
// playlist list                                                                 -> the channel's playlists
async function cmdPlaylist(pos, opt) {
  const sub = pos[0];
  const { google, oauth } = await getAuth();
  const yt = google.youtube({ version: 'v3', auth: oauth });
  if (sub === 'list') {
    const r = await yt.playlists.list({ part: 'snippet,contentDetails', mine: true, maxResults: 50 });
    for (const p of r.data.items || []) console.log(`${p.id}  ${String(p.contentDetails.itemCount).padStart(3)} videos  ${p.snippet.title}`);
    return;
  }
  if (sub === 'create') {
    const title = pos[1] || opt.title;
    if (!title) throw new Error('Usage: playlist create "<title>" [--desc "..."] [--privacy unlisted]');
    const r = await yt.playlists.insert({ part: 'snippet,status', requestBody: { snippet: { title: String(title), description: String(opt.desc || '') }, status: { privacyStatus: String(opt.privacy || 'public') } } });
    console.log(`Created playlist "${title}": ${r.data.id}  https://www.youtube.com/playlist?list=${r.data.id}`);
    return;
  }
  throw new Error('Usage: playlist list | playlist create "<title>" [--desc "..."] [--privacy p]');
}

function defaultPlaylistId(repo) {
  return playlistIdOf(repo || DEFAULT_REPO);
}

// Kick the stats repo's "Refresh stats data" GitHub workflow so a freshly uploaded / re-described
// video is linked to its game (and its goals film-synced) now instead of at the 12:30 AM run.
// The scrape reads the playlist page + each video's description, so the video must be in the
// playlist and its description must carry "Game #<id>" (describe writes it) before this is useful.
async function cmdRefresh(pos, opt) {
  const repo = resolveRepo({ repo: opt.repo, game: opt.game });
  const gh = args => spawnSync('gh', args, { cwd: repo, encoding: 'utf8', shell: IS_WIN });
  const newest = () => {
    const l = gh(['run', 'list', '--workflow', 'refresh-data.yml', '--limit', '1', '--json', 'databaseId,status,url,headSha']);
    if (l.status !== 0) return null;
    try { return JSON.parse(l.stdout)[0] || null; } catch { return null; }
  };
  // Remember which run was newest BEFORE dispatching, so we can tell the new one apart from it.
  const before = newest();
  const run = gh(['workflow', 'run', 'refresh-data.yml']);
  if (run.status !== 0) throw new Error('gh workflow run failed (is GitHub CLI installed and logged in? `gh auth login`): ' + (run.stderr || run.stdout || '').trim());
  console.log('Triggered the stats refresh workflow (Refresh stats data): scrape -> link video to game -> film-sync goals (~10 min per new video) -> commit.');
  if (!opt.wait) { console.log('Follow it with: node livebarn.mjs refresh --wait   (or: gh run list --workflow refresh-data.yml)'); return; }

  // `workflow run` does not return the run id. The old code slept 8 s and took the newest run --
  // but GitHub often takes longer than that to register a workflow_dispatch, so it picked up the
  // PREVIOUS run, which was already finished, `gh run watch` returned instantly, and this printed
  // a clean "Refresh finished" having dispatched work that nobody waited for. On 2026-12-03 that
  // reported success against a run from 05:40 at a sha predating every commit of the day, and the
  // game-9090 film sync sat unpublished behind a green message. Poll for a genuinely NEW run id.
  let latest = null;
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 4000));
    const n = newest();
    if (n && (!before || n.databaseId !== before.databaseId)) { latest = n; break; }
  }
  if (!latest) {
    console.log('WARNING: dispatched the refresh but no new run appeared within 2 minutes.');
    console.log('NOTHING HAS BEEN VERIFIED. Check: gh run list --workflow refresh-data.yml');
    return;
  }
  // A run at the wrong sha cannot contain the commit we just pushed, so watching it proves nothing.
  const head = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  if (head && latest.headSha && latest.headSha !== head) {
    console.log(`WARNING: the new run is at ${latest.headSha.slice(0, 7)} but local HEAD is ${head.slice(0, 7)} -- it may not include your latest commit.`);
  }
  console.log(`Watching ${latest.url} ...`);
  const w = spawnSync('gh', ['run', 'watch', String(latest.databaseId), '--exit-status'], { cwd: repo, stdio: 'inherit', shell: IS_WIN });
  console.log(w.status === 0 ? 'Refresh finished: the dashboard now links this video (GitHub Pages redeploys within a minute or two).' : 'Refresh run did not succeed; see the URL above.');
}

// Hand the stats repo what its GitHub runner can no longer fetch from YouTube (bot-blocked since
// Sep 2026): the video's description cache entry (data/raw/youtube/<id>.json -- the scrape reads
// it instead of the watch page, and "Game #<id>" in it is what links video to box score) and the
// video's duration (data/raw/film/durations.json -- film_sync's fallback for estimated ▶ links when
// it can't download). Reads both from the YouTube API with the upload credentials, commits them
// as a data commit (like the tag/correction workflows do), and pushes.
// ------------------------------------------------------------ fetch (assisted LiveBarn download)
// LiveBarn has no public API and its terms forbid automated downloading, so this does everything
// except the click: from the league schedule it works out the venue, camera and the 30-minute
// windows for any game in the division (ours or an opponent's), opens LiveBarn at that camera and
// time, then watches the Downloads folder and, when the segments have landed, moves them into the
// game folder and (optionally) starts detection. The rink -> camera mapping is data/livebarn.json.

function loadLivebarnConfig(repo) {
  const p = path.join(repo, 'data', 'livebarn.json');
  if (!fs.existsSync(p)) throw new Error(`Missing ${p} (rink -> LiveBarn camera mapping).`);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

// "10:30 PM" -> minutes since midnight
function parseClock(s) {
  const m = String(s).trim().match(/^(\d{1,2}):(\d{2})\s*([AP]M)?$/i);
  if (!m) throw new Error(`Unrecognized game time "${s}"`);
  let h = Number(m[1]);
  if (m[3]) { h %= 12; if (m[3].toUpperCase() === 'PM') h += 12; } // 12-hour with AM/PM; otherwise already 24-hour
  return h * 60 + Number(m[2]);
}

// The 30-minute LiveBarn blocks that cover a game: warm-up starts at the scheduled time and the
// faceoff ~5 min later, so the block containing the scheduled time plus the next two (90 min).
function segmentPlan(meta, cfg, override) {
  const step = cfg.segment_minutes || 30;
  const sched = parseClock(meta.time);
  const start = Math.floor(sched / step) * step;
  // A game runs ~85 min from the scheduled time (warm-up, 3 periods, handshakes); a :15/:45 start
  // pushes the end past three blocks, so take a fourth. Override with --segments.
  const n = override ? Number(override) : Math.max(cfg.segments_per_game || 3, Math.ceil((sched - start + 85) / step));
  return Array.from({ length: n }, (_, i) => {
    const mins = start + i * step;
    const day = new Date(meta.iso_date + 'T00:00:00');
    day.setMinutes(mins); // rolls the date past midnight
    const hh = String(day.getHours()).padStart(2, '0'), mm = String(day.getMinutes()).padStart(2, '0');
    const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`; // local, not UTC
    return { date, time: `${hh}:${mm}`, label: `${((day.getHours() + 11) % 12) + 1}:${mm} ${day.getHours() >= 12 ? 'PM' : 'AM'}` };
  });
}

function downloadsDir(cfg, override) {
  const d = override || cfg.download_dir;
  return d ? path.resolve(d) : path.join(os.homedir(), 'Downloads');
}

// LiveBarn names a download <venue>_<surface>_<YYYY-MM-DD>T<HHMMSS>.mp4 with the segment's real
// start (a few seconds before the half hour), so match on prefix + date + hour/minute (+/- 1 min).
function matchingDownloads(dir, rink, plan) {
  if (!fs.existsSync(dir)) return [];
  const want = plan.map(s => ({ date: s.date, mins: parseClock(s.time) }));
  return fs.readdirSync(dir).filter(f => f.startsWith(rink.file_prefix + '_') && /\.mp4$/i.test(f) && !/\.crdownload$|\.part$/i.test(f)).map(f => {
    const m = f.match(/_(\d{4}-\d{2}-\d{2})T(\d{2})(\d{2})(\d{2})\.mp4$/i);
    if (!m) return null;
    const mins = Number(m[2]) * 60 + Number(m[3]) + (Number(m[4]) >= 30 ? 1 : 0); // 22:29:56 -> 22:30
    const hit = want.find(w => w.date === m[1] && Math.abs(w.mins - mins) <= 1);
    return hit ? { file: path.join(dir, f), name: f, mins } : null;
  }).filter(Boolean).sort((a, b) => a.mins - b.mins);
}

// Any game on the league site (another division, our other team, a scouting target): read the
// scoresheet header for date, time, rink and teams so fetch can plan it like one of ours.
async function leagueGameMeta(gameId) {
  const url = `https://stats.panthers.timetoscore.com/oss-scoresheet?game_id=${encodeURIComponent(gameId)}&mode=display`;
  const html = await (await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (livebarn-youtube skill)' } })).text();
  const text = html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const pick = re => { const m = text.match(re); return m ? m[1].trim() : null; };
  const date = pick(/Date:\s*(\d{2}-\d{2}-\d{2})/), time = pick(/Time:\s*(\d{1,2}:\d{2}\s*[AP]M)/i);
  const rink = pick(/Location:\s*(.+?)\s+Scorekeeper/), level = pick(/Level:\s*(.+?)\s+Attendance/);
  const away = pick(/Visitor\s+(.+?)\s+\d+\s+\d+\s+\d+/), home = pick(/Home\s+(.+?)\s+\d+\s+\d+\s+\d+/);
  if (!date || !time || !rink) throw new Error(`Game ${gameId}: could not read date/time/rink from the league scoresheet (${url}).`);
  const [mm, dd, yy] = date.split('-');
  const iso = `20${yy}-${mm}-${dd}`;
  const d = new Date(iso + 'T12:00:00');
  return { game_id: Number(gameId), iso_date: iso, date: d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }), time, rink, level,
    home_name: home || 'Home', away_name: away || 'Visitor', game_type: level ? `${level} game` : 'league game', from_league_site: true };
}

async function cmdFetch(pos, opt) {
  const repo = resolveRepo({ repo: opt.repo, game: opt.game || pos[0] });
  const cfg = loadLivebarnConfig(repo);
  const index = JSON.parse(fs.readFileSync(path.join(repo, 'data', 'derived', 'games_index.json'), 'utf8'));
  let meta;
  if (opt.game) meta = index.find(g => String(g.game_id) === String(opt.game));
  else if (opt.date) {
    const hits = index.filter(g => g.iso_date === opt.date);
    if (hits.length > 1) throw new Error(`${hits.length} games on ${opt.date}: ${hits.map(g => `${g.game_id} ${g.time} vs ${g.opponent}`).join(', ')} -- use --game`);
    meta = hits[0];
  }
  if (!meta && opt.game) meta = await leagueGameMeta(opt.game); // not one of ours: any game on the league site
  if (!meta) throw new Error('Give --game <id> (any game id on the league site) or --date YYYY-MM-DD (one of ours).');
  const rink = cfg.rinks[meta.rink];
  if (!rink) throw new Error(`No LiveBarn mapping for rink "${meta.rink}" -- add it to data/livebarn.json.`);
  const plan = segmentPlan(meta, cfg, opt.segments);
  const who = `${meta.away_name} @ ${meta.home_name}`;
  const folder = path.resolve(opt.out || path.join(os.homedir(), 'Videos', 'LiveBarn', `${meta.iso_date} ${rink.surface}`));
  const dl = downloadsDir(cfg, opt.downloads);

  console.log(`Game ${meta.game_id}: ${who} -- ${meta.date} ${meta.time} (${meta.game_type})`);
  console.log(`Rink   : ${meta.rink}  ->  LiveBarn ${rink.venue} / ${rink.surface}`);
  console.log(`Download these ${plan.length} segments (${cfg.segment_minutes || 30} min each):`);
  plan.forEach((s, i) => console.log(`  ${i + 1}. ${s.date} ${s.label}${i === 3 ? '   (safety block for a late start; --segments 3 to skip)' : ''}`));
  console.log(`Folder : ${folder}`);

  const already = matchingDownloads(dl, rink, plan);
  const url = rink.surface_id
    ? `https://watch.livebarn.com/en/video/${rink.surface_id}/${plan[0].date}/${plan[0].time}` // e.g. .../3852/2026-09-20/17:00
    : 'https://watch.livebarn.com/en/venue';
  if (!opt['no-open']) {
    console.log(`\nOpening ${url}${rink.surface_id ? '' : '  (set surface_id in data/livebarn.json to jump straight to the camera + time)'}`);
    openBrowser(url);
  }
  if (already.length) console.log(`\nAlready in ${dl}: ${already.map(a => a.name).join(', ')}`);
  console.log(`\nIn LiveBarn: pick ${rink.venue} > ${rink.surface}, ${meta.date}, and click Download on each segment above. Watching ${dl} ...`);

  const deadlineMs = Number(opt.wait || 90) * 60 * 1000;
  const t0 = Date.now();
  let seen = new Set(already.map(a => a.name));
  let stable = {};
  for (;;) {
    const found = matchingDownloads(dl, rink, plan);
    for (const f of found) {
      const size = fs.statSync(f.file).size;
      if (!seen.has(f.name)) { seen.add(f.name); console.log(`  got ${f.name}`); }
      stable[f.name] = stable[f.name] && stable[f.name].size === size ? { size, ticks: stable[f.name].ticks + 1 } : { size, ticks: 0 };
    }
    const done = found.filter(f => stable[f.name] && stable[f.name].ticks >= 2 && stable[f.name].size > 1e6);
    if (done.length >= plan.length) {
      fs.mkdirSync(folder, { recursive: true });
      for (const f of done.slice(0, plan.length)) fs.renameSync(f.file, path.join(folder, f.name));
      console.log(`\nMoved ${done.length} segments into ${folder}`);
      if (opt.then === 'detect' || opt.detect) { console.log('\nRunning detect...\n'); await cmdDetect([folder], {}); }
      else console.log(`Next: node livebarn.mjs detect "${folder}"`);
      return;
    }
    if (Date.now() - t0 > deadlineMs) { console.log(`\nStopped waiting after ${opt.wait || 90} min with ${done.length}/${plan.length} segments; re-run fetch to resume.`); return; }
    await new Promise(r => setTimeout(r, 5000));
  }
}

// Run the repo's scoreboard analysis (film_sync.py) on the local master instead of a YouTube
// download, so every goal gets an exact ▶ timestamp even though the GitHub runner can't fetch
// video any more. Commits the per-video fingerprint cache (data/raw/film/<id>.json) and the
// synced film_sync.json, and pushes. Needs the Python the setup step installs (opencv, numpy).
// `link` and `film` commit DATA and push it, and the dashboard's refresh workflow only ever runs
// against the default branch. Committing from a feature branch therefore LOOKS like it worked --
// the commit succeeds, the push succeeds, nothing warns -- while the dashboard silently never sees
// the game. That is precisely what happened on 2026-10-23: the film-sync for game 8908 went to
// `lowdown-headline` because that branch happened to be checked out, and it only came to light by
// reading the refresh logs and noticing the mapping was still empty. It cost two rounds of cleanup.
// So refuse up front rather than push data where the pipeline will not look. --any-branch overrides,
// and --no-push is exempt because nothing leaves the machine.
function assertDataBranch(repo, opt, what) {
  if (opt['no-push'] || opt['any-branch']) return;
  const g = a => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  const branch = (g(['rev-parse', '--abbrev-ref', 'HEAD']).stdout || '').trim();
  const ref = (g(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']).stdout || '').trim();
  const def = ref ? ref.replace(/^refs\/remotes\/origin\//, '') : 'main';
  if (!branch || branch === 'HEAD' || branch === def) return;
  throw new Error(
    `refusing to commit ${what} on branch "${branch}". The dashboard's refresh only runs on "${def}", `
    + `so data pushed from here would never reach it -- and the commit and push would both appear to succeed.\n`
    + `  Fix: git -C "${repo}" checkout ${def}\n`
    + `  Or:  pass --any-branch to commit here anyway, or --no-push to keep it local.`);
}

async function cmdFilm(pos, opt) {
  const id = opt.video || pos[0];
  const file = opt.file || pos[1];
  if (!id || !file) throw new Error('Usage: film <videoId|url> <master.mp4> [--game id] [--repo path] [--no-push] [--refresh]');
  const videoId = String(id).replace(/^.*(?:v=|youtu\.be\/)([\w-]{11}).*$/, '$1');
  const mp4 = path.resolve(file);
  if (!fs.existsSync(mp4)) throw new Error(`No such file: ${mp4}`);
  // `link` ran first and wrote the cache into the owning repo, so that is where to look.
  const cacheHome = opt.repo ? null : statsRepos()
    .find(r => fs.existsSync(path.join(r, 'data', 'raw', 'youtube', `${videoId}.json`)));
  const repo = resolveRepo({ repo: opt.repo || cacheHome, game: opt.game });
  const py = findPython();
  if (!py) throw new Error('Python 3 with opencv/numpy not found (see SKILL.md: install python.org 3.12, then pip install -r requirements-film.txt in the repo).');
  let gameId = opt.game;
  if (!gameId) {
    const cache = path.join(repo, 'data', 'raw', 'youtube', `${videoId}.json`);
    if (fs.existsSync(cache)) gameId = JSON.parse(fs.readFileSync(cache, 'utf8')).game_id;
  }
  if (!gameId) throw new Error('Which game? Pass --game <id> (or run `link` first so the repo knows the video\'s game).');
  // Check before the analysis, not after: it samples the whole master and takes minutes.
  assertDataBranch(repo, opt, `the film sync for game ${gameId}`);
  const args = [path.join(repo, 'scripts', 'film_sync.py'), '--game', String(gameId), '--refresh', '--local-file', `${videoId}=${mp4}`];
  console.log(`Analyzing ${path.basename(mp4)} for game ${gameId} (video ${videoId}) -- samples a frame every 5 s, a few minutes...`);
  // film_sync.py samples the master every 5 s and logs how far it has reached; turn that into
  // stage progress so the status page shows movement through the longest data stage.
  const filmDur = (await probeFile(mp4).catch(() => null))?.duration || 0;
  await runLiveParsed(py, args, line => {
    const m = line.match(/\[film\]\s+(\d+(?:\.\d+)?)s:/);
    if (!m || !filmDur) return;
    const at = Number(m[1]);
    prog.stage('film', { status: 'running', pct: Math.min(1, at / filmDur), detail: `sampled ${fmtTime(at)} / ${fmtTime(filmDur)} of the master` });
  });
  const synced = JSON.parse(fs.readFileSync(path.join(repo, 'data', 'derived', 'film_sync.json'), 'utf8'))[String(gameId)];
  // Do not blame `link` here. The usual cause is the opposite: `link` ran fine, but the video is
  // not in the DERIVED data/raw/youtube_videos.json yet, because that is written by scrape.py
  // during the refresh -- which runs after the upload. film_sync now synthesises the entry from
  // --game plus the link cache, so if this still fires the game itself is the problem.
  if (!synced) throw new Error(`film_sync produced no entry for game ${gameId}. The anchors in data/film_anchors/${gameId}.json and data/derived/games/${gameId}.json are what it needs -- check both exist.`);
  console.log(`Board seen in ${synced.frames_with_board}/${synced.frames_sampled} samples; ${synced.matched}/${synced.total} goals linked${synced.order_matches_scoresheet ? '' : ' (ORDER CHECK FAILED -- links are approximate)'}`);
  for (const g of synced.goals) console.log(`  ${g.period === '1' ? '1st' : g.period === '2' ? '2nd' : g.period === '3' ? '3rd' : g.period} ${String(g.time).padStart(5)}  ${g.team.padEnd(4)} -> ${fmtTime(g.video_t)}  ${g.method}`);
  if (synced.frames_with_board < 20) console.log('WARNING: the scoreboard was barely found -- a new rink? Crop a template into data/film/templates/ (see film_sync.py).');

  const rawPath = path.join(repo, 'data', 'raw', 'film', `${videoId}.json`);
  const outPath = path.join(repo, 'data', 'derived', 'film_sync.json');
  const git = a => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  if (!git(['status', '--porcelain', '--', rawPath, outPath]).stdout.trim()) { console.log('Nothing new to commit.'); return; }
  if (!gitAddPaths(git, [rawPath, outPath])) { console.log('Nothing to stage.'); return; }
  const c = git(['commit', '-q', '-m', `Film-sync game ${gameId} from the local master (${videoId})\n\nScoreboard analysis run on the laptop by the livebarn-youtube skill.`]);
  if (c.status !== 0) throw new Error('git commit failed: ' + (c.stderr || c.stdout));
  if (opt['no-push']) { console.log('Committed locally (not pushed).'); return; }
  const p = git(['push', '-q']);
  if (p.status !== 0) throw new Error('git push failed: ' + (p.stderr || p.stdout));
  console.log('Committed and pushed the film sync. Run `refresh` (or wait for the nightly run) to publish the ▶ links.');
  if (opt.refresh) await cmdRefresh([], opt);
}

// `git add -- a.json b.json` is ATOMIC on pathspec errors: if ANY path does not exist, git aborts
// with "fatal: pathspec ... did not match any files" and stages NOTHING -- including the files that
// do exist. The commit that follows then dies with the misleading "nothing added to commit but
// untracked files present", and every retry fails identically because the cause is not transient.
// This bit game 9090 on 2026-12-03: `link` passed durations.json, which that repo has never had
// (the duration comes back 0 while YouTube is still processing, so it is never written), so the
// youtube/<id>.json beside it was never staged and the link silently did not land.
// Stage only what exists, and fail loudly if git still refuses.
function gitAddPaths(git, paths) {
  const present = paths.filter(p => fs.existsSync(p));
  if (!present.length) return false;
  const a = git(['add', '--', ...present]);
  if (a.status !== 0) throw new Error('git add failed: ' + (a.stderr || a.stdout || '').trim());
  return true;
}

function findPython() {
  const candidates = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python312', 'python.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python313', 'python.exe'),
  ];
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  for (const name of ['python3', 'python']) {
    const r = spawnSync(name, ['-c', 'import cv2, numpy'], { encoding: 'utf8' });
    if (r.status === 0) return name;
  }
  return null;
}

async function cmdLink(pos, opt) {
  const id = opt.video || pos[0];
  if (!id) throw new Error('Give the video id: link <videoId|url> [--repo path] [--no-push] [--any-branch]');
  const videoId = String(id).replace(/^.*(?:v=|youtu\.be\/)([\w-]{11}).*$/, '$1');
  const { google, oauth } = await getAuth();
  const yt = google.youtube({ version: 'v3', auth: oauth });
  const res = await yt.videos.list({ part: 'snippet,contentDetails', id: videoId });
  const v = res.data.items && res.data.items[0];
  if (!v) throw new Error(`Video ${videoId} not found on this channel.`);
  const description = v.snippet.description || '';
  const m = description.match(/Game #(\d+)/);
  if (!m) throw new Error('The description has no "Game #<id>" marker; run describe + update first.');
  const gameId = Number(m[1]);
  // Only now is the owning franchise knowable, so the branch check and every write below follow
  // the game rather than the checkout the skill lives in.
  const repo = resolveRepo({ repo: opt.repo, game: gameId });
  assertDataBranch(repo, opt, `the link for video ${videoId}`);
  const iso = v.contentDetails.duration || '';
  const [, h = 0, mi = 0, s = 0] = (iso.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/) || []).map(Number);
  const duration = h * 3600 + mi * 60 + s;

  const ytPath = path.join(repo, 'data', 'raw', 'youtube', `${videoId}.json`);
  const durPath = path.join(repo, 'data', 'raw', 'film', 'durations.json');
  fs.mkdirSync(path.dirname(ytPath), { recursive: true });
  fs.writeFileSync(ytPath, JSON.stringify({ video_id: videoId, title: v.snippet.title, description, game_id: gameId }, null, 2) + '\n');
  const durs = fs.existsSync(durPath) ? JSON.parse(fs.readFileSync(durPath, 'utf8')) : {};
  if (duration) { durs[videoId] = duration; fs.writeFileSync(durPath, JSON.stringify(durs, null, 2) + '\n'); }
  console.log(`Video ${videoId} -> game ${gameId}, ${franchiseNameOf(repo)} (${fmtTime(duration)}): wrote ${path.relative(repo, ytPath)}${duration ? ' and durations.json' : ''}`);

  const git = args => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  const changed = git(['status', '--porcelain', '--', ytPath, durPath]).stdout.trim();
  if (!changed) { console.log('Nothing new to commit.'); return; }
  if (!gitAddPaths(git, [ytPath, durPath])) { console.log('Nothing to stage.'); return; }
  const c = git(['commit', '-q', '-m', `Link YouTube ${videoId} to game ${gameId}\n\nDescription cache + duration written by the livebarn-youtube skill (the GitHub runner is bot-blocked by YouTube).`]);
  if (c.status !== 0) throw new Error('git commit failed: ' + (c.stderr || c.stdout));
  if (opt['no-push']) { console.log('Committed locally (not pushed).'); return; }
  const p = git(['push', '-q']);
  if (p.status !== 0) throw new Error('git push failed: ' + (p.stderr || p.stdout));
  console.log('Committed and pushed. Run `refresh` (or wait for the nightly run) to rebuild the dashboard with the link.');
  if (opt.refresh) await cmdRefresh([], { ...opt, repo });
}

// Regenerate title + description from the stats repo (full rewrite every time; notes.txt is merged in).
async function cmdDescribe(pos, opt) {
  const outDir = path.resolve(opt.out || pos[0] || '.');
  const notesPath = opt.notes ? path.resolve(opt.notes) : path.join(outDir, 'notes.txt');
  const r = describeGame({ repo: resolveRepo({ repo: opt.repo, game: opt.game }), game: opt.game, date: opt.date, notesPath, pull: !opt['no-pull'], us: opt.us || null, python: findPython() });
  fs.mkdirSync(outDir, { recursive: true });
  const descPath = path.join(outDir, 'youtube-description.txt');
  const titlePath = path.join(outDir, 'youtube-title.txt');
  fs.writeFileSync(descPath, r.description + '\n');
  if (!fs.existsSync(titlePath) || opt['force-title']) fs.writeFileSync(titlePath, r.title + '\n');
  else console.log('(kept existing youtube-title.txt; pass --force-title to regenerate it)');
  console.log(`Game ${r.meta.game_id}: ${r.meta.date} ${r.meta.time} vs ${r.meta.opponent} (${r.meta.game_type}) -- repo ${r.pulled}`);
  console.log(`Notes: ${r.notesUsed ? notesPath : 'none (create ' + notesPath + ' for THE STORY section)'}`);
  console.log(`+/-  : ${r.pmGame ? `this game (${r.pmGame.tagged}/${r.pmGame.total} goals tagged)` : 'no on-ice tags for this game'}${r.pmSeason.length ? ', season totals included' : ''}`);
  if (r.meta.video) console.log(`Linked video in repo: ${r.meta.video.url}`);
  console.log(`\nTitle: ${fs.readFileSync(titlePath, 'utf8').trim()}`);
  console.log(`Wrote ${descPath}`);
  console.log('\n' + r.description);
}

// Replace the title/description on an existing video (no re-upload). Full overwrite.
async function cmdUpdate(pos, opt) {
  const id = opt.video || pos[0];
  if (!id) throw new Error('Give the video id: update <videoId|url> [--dir folder] [--title-file f | --title t] [--desc-file f] [--privacy p]');
  const videoId = String(id).replace(/^.*(?:v=|youtu\.be\/)([\w-]{11}).*$/, '$1');
  const dir = path.resolve(opt.dir || '.');
  const titleFile = opt['title-file'] || (fs.existsSync(path.join(dir, 'youtube-title.txt')) ? path.join(dir, 'youtube-title.txt') : null);
  const descFile = opt['desc-file'] || (fs.existsSync(path.join(dir, 'youtube-description.txt')) ? path.join(dir, 'youtube-description.txt') : null);
  const title = opt.title ? String(opt.title) : titleFile ? fs.readFileSync(titleFile, 'utf8').trim() : null;
  const description = descFile ? fs.readFileSync(descFile, 'utf8').replace(/\s+$/, '') : null;
  if (!title && !description && !opt.privacy) throw new Error('Nothing to update: no youtube-title.txt / youtube-description.txt found and no --title/--desc-file/--privacy given.');
  const { google, oauth } = await getAuth();
  const yt = google.youtube({ version: 'v3', auth: oauth });
  const cur = await yt.videos.list({ part: 'snippet,status', id: videoId });
  const v = cur.data.items && cur.data.items[0];
  if (!v) throw new Error(`Video ${videoId} not found on this channel.`);
  const snippet = { ...v.snippet };
  if (title) snippet.title = title;
  if (description !== null) snippet.description = description;
  const body = { id: videoId, snippet: { title: snippet.title, description: snippet.description, categoryId: snippet.categoryId, tags: snippet.tags, defaultLanguage: snippet.defaultLanguage } };
  let part = 'snippet';
  if (opt.privacy) { body.status = { ...v.status, privacyStatus: String(opt.privacy) }; part = 'snippet,status'; }
  if (opt['dry-run']) { console.log(`Would update https://youtu.be/${videoId}\nTitle: ${body.snippet.title}\n\n${body.snippet.description}`); return; }
  await yt.videos.update({ part, requestBody: body });
  console.log(`Updated https://youtu.be/${videoId}`);
  console.log(`  title      : ${body.snippet.title}`);
  console.log(`  description: ${description !== null ? description.split('\n').length + ' lines, rewritten' : 'unchanged'}`);
  if (opt.privacy) console.log(`  privacy    : ${opt.privacy}`);
  if (opt.refresh) await cmdRefresh([], opt);
}

// --------------------------------------------- whichgame (LiveBarn filenames -> the right scoresheet)
// Everything downstream -- the clock-freeze anchors, the +/-, the description, the chapters -- must be
// read against the scoresheet of the game actually on the tape, and LiveBarn's filenames already carry
// enough to find it: <venue>_<surface>_<YYYY-MM-DD>T<HHMMSS>.mp4 names the camera and the block's real
// start, and data/livebarn.json maps that camera back to the schedule's rink name. So don't ask which
// game it is -- resolve it from the files, then have the user confirm.
//
// The two feeds cannot be told apart by name: their downloads are named the same way and the timestamps
// are at best a second apart (identical on 2026-09-27; one second apart on 2026-10-03). Size is no guide
// either -- the panoramic was the smaller file on 9/27 and the larger on 10/03. So classify by WIDTH,
// the only stable signal -- >= 3000 px is the panoramic.
// (Dropped in one folder they collide, and the browser renames the second " (1)", which also breaks the
// natural sort the rest of the pipeline relies on. Keep the panoramic in its own "<date> <rink> pano".)

function parseSegmentName(name) {
  const m = name.match(/^(.+)_(\d{4}-\d{2}-\d{2})T(\d{2})(\d{2})(\d{2})\.mp4$/i);
  if (!m) return null;
  const [, prefix, date, hh, mm, ss] = m;
  const mins = Number(hh) * 60 + Number(mm) + (Number(ss) >= 30 ? 1 : 0); // 22:29:56 -> the 22:30 block
  const block = new Date(date + 'T00:00:00');
  block.setMinutes(mins); // rolls past midnight for late games
  return { prefix, block, clock: `${String(block.getHours()).padStart(2, '0')}:${String(block.getMinutes()).padStart(2, '0')}` };
}

function gameStartDate(g) {
  const d = new Date(g.iso_date + 'T00:00:00');
  d.setMinutes(parseClock(g.time));
  return d;
}

async function cmdWhichGame(pos, opt) {
  // The tape does not say which franchise it is: both teams skate in the same rinks off the same
  // cameras. So try each repo's schedule and report the one that has a game in that window.
  const candidates = opt.repo ? [path.resolve(opt.repo)] : statsRepos();
  // data/livebarn.json is facility config (rink -> camera), identical for every franchise that
  // skates there, so the first repo that has one answers for all of them.
  const cfgRepo = candidates.find(r => fs.existsSync(path.join(r, 'data', 'livebarn.json'))) || candidates[0];
  const cfg = loadLivebarnConfig(cfgRepo);
  const step = cfg.segment_minutes || 30;
  const files = listInputs(pos);
  const pr = await probeAll(files);

  const rows = [];
  for (const p of pr.info) {
    const parsed = parseSegmentName(p.name);
    rows.push({ ...p, parsed, feed: p.width >= 3000 ? 'panoramic' : 'auto-follow' });
  }
  const named = rows.filter(r => r.parsed);
  if (!named.length) throw new Error('None of these files carry a LiveBarn name (<camera>_<date>T<HHMMSS>.mp4), so the game cannot be resolved from them. Pass --game <id>.');

  console.log('feed         block   duration  res         file');
  for (const r of rows) {
    console.log(`${r.feed.padEnd(12)} ${(r.parsed ? r.parsed.clock : '?').padEnd(7)} ${fmtTime(r.duration).padEnd(9)} ${`${r.width}x${r.height}`.padEnd(11)} ${r.name}`);
  }

  const byFeed = {};
  for (const r of rows) byFeed[r.feed] = (byFeed[r.feed] || 0) + 1;
  console.log(`\n${rows.length} file(s): ${Object.entries(byFeed).map(([k, v]) => `${v} ${k}`).join(', ')}`);
  if (byFeed['panoramic'] && byFeed['auto-follow'] && path.dirname(files[0]) === path.dirname(files[files.length - 1]))
    console.log('WARNING: both feeds appear to be in ONE folder. probe/build order by filename and these names collide -- split the panoramic into "<date> <rink> pano" before building.');

  // the camera -> schedule rink name, from data/livebarn.json (the same mapping fetch uses forward)
  const prefixes = [...new Set(named.map(r => r.parsed.prefix))];
  if (prefixes.length > 1) console.log(`WARNING: segments come from ${prefixes.length} different cameras: ${prefixes.join(', ')}`);
  const entry = Object.entries(cfg.rinks).find(([, r]) => r.file_prefix === prefixes[0]);
  if (!entry) throw new Error(`No rink in data/livebarn.json has file_prefix "${prefixes[0]}" -- add it (file_prefix is how LiveBarn names that camera's downloads).`);
  const [rinkName, rink] = entry;

  const starts = named.map(r => r.parsed.block).sort((a, b) => a - b);
  const first = starts[0], last = starts[starts.length - 1];
  const coverEnd = new Date(last.getTime() + step * 60000);
  const fmtDT = d => `${d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })} ${d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;
  console.log(`Camera   : ${prefixes[0]}  ->  ${rinkName} (${rink.surface})`);
  const distinctBlocks = new Set(starts.map(d => d.getTime())).size;
  console.log(`Covers   : ${fmtDT(first)} to ${fmtDT(coverEnd)}  (${distinctBlocks} distinct ${distinctBlocks === 1 ? "block" : "blocks"} of ${step} min)`);

  // Every franchise's schedule, each row tagged with the repo it came from, so the match itself
  // tells us which dashboard this tape belongs to.
  const index = candidates.flatMap(r => {
    try {
      const rows = JSON.parse(fs.readFileSync(path.join(r, 'data', 'derived', 'games_index.json'), 'utf8'));
      return (Array.isArray(rows) ? rows : rows.games || []).map(g => ({ ...g, _repo: r }));
    } catch { return []; }
  });
  // The block that was downloaded first is the one containing the scheduled start (that is how fetch
  // plans them), so a real match starts inside that first block -- not merely somewhere in the window.
  const inFirstBlock = [], inWindow = [];
  for (const g of index) {
    if (g.rink !== rinkName) continue;
    const t = gameStartDate(g);
    if (t >= first && t < new Date(first.getTime() + step * 60000)) inFirstBlock.push(g);
    else if (t >= first && t < coverEnd) inWindow.push(g);
  }

  const show = g => `  game ${g.game_id}  ${fmtDT(gameStartDate(g))}  ${g.away_name || ''} @ ${g.home_name || ''}${g.opponent ? ` (vs ${g.opponent})` : ''}  [${franchiseNameOf(g._repo)}, ${g.is_final ? 'final' : 'not final yet'}]`;
  // Only name --repo when the match is not the repo the commands would pick on their own.
  const repoFlag = g => (g._repo === DEFAULT_REPO ? '' : ` --repo "${g._repo}"`);
  if (inFirstBlock.length === 1) {
    const g = inFirstBlock[0];
    console.log(`\nMATCH:\n${show(g)}`);
    if (!g.is_final) console.log('  NOTE: the league has not posted a final scoresheet yet -- goals, penalties and the box score will be empty until it does.');
    console.log(`\nNext: describe "<folder>" --game ${g.game_id}${repoFlag(g)}`);
  } else if (inFirstBlock.length > 1) {
    console.log(`\n${inFirstBlock.length} games start inside the first block -- pick one:`);
    inFirstBlock.forEach(g => console.log(show(g)));
  } else if (inWindow.length) {
    console.log('\nNo game starts inside the FIRST block, but these fall in the covered window (so the recording may have started late):');
    inWindow.forEach(g => console.log(show(g)));
  } else {
    console.log(`\nNo game at ${rinkName} in that window in any of: ${candidates.map(franchiseNameOf).join(', ')}. If it is another division or one of the other teams, its id is only on the league site: pass --game <id> to describe (it reads the scoresheet header for date/time/rink, which should match the block times above).`);
  }
}

function help() {
  console.log(`LiveBarn -> YouTube pipeline

  node livebarn.mjs doctor
  node livebarn.mjs fetch  --game ID | --date YYYY-MM-DD [--segments N] [--out folder] [--wait 90] [--then detect] [--no-open]   resolve rink + 30-min windows from the schedule (ours or an opponent's game), open LiveBarn there, watch Downloads, move the segments into the game folder
  node livebarn.mjs whichgame <folder|files...> [--repo path]   which game is on this tape: resolve camera + block times from the LiveBarn filenames and match them to the league schedule (tells the two feeds apart by width)
  node livebarn.mjs probe  <folder|files...>
  node livebarn.mjs sheet  <folder|files...> [--every 60]
  node livebarn.mjs detect <folder|files...> [--handshake-min 60] [--handshake-max 300] [--start-offset 0] [--no-refine]
  node livebarn.mjs build  <folder|files...> [--start T] [--end T] [--out file.mp4] [--encoder x264|nvenc] [--preset medium|slow] [--crf N] [--no-boost] [--dry-run]   encodes 2560x1440 by default (YouTube VP9 tier); --no-boost for native 1080p
  node livebarn.mjs highlights <master.mp4> --game ID [--goals-only] [--chances] [--pre 20] [--post 12] [--out file.mp4] [--dry-run]   goal/penalty reel cut from the hand-keyed anchors   [--clips reviewed.json]
  node livebarn.mjs describe [folder] --game ID | --date YYYY-MM-DD [--us "Team Name"] [--repo path] [--notes notes.txt] [--force-title] [--no-pull]   (--us: which side is ours for a game that isn't in the dashboard data)
  node livebarn.mjs update <videoId|url> [--dir folder] [--title "..."] [--title-file f] [--desc-file f] [--privacy p] [--dry-run] [--refresh]
  node livebarn.mjs playlist list | playlist create "<title>" [--desc "..."] [--privacy public|unlisted]   manage channel playlists (upload --playlist <id> files into one)
  node livebarn.mjs upload <file.mp4> [--title "..." | --title-file f] [--desc "..." | --desc-file file.txt] [--tags a,b] [--privacy unlisted|private|public] [--playlist ID|none] [--notify] [--no-link]   links the video to its game and refreshes the dashboard automatically; --no-link skips that
  node livebarn.mjs refresh [--wait] [--repo path]     trigger the stats repo's refresh workflow (links new videos to games)
  node livebarn.mjs film <videoId|url> <master.mp4> [--game id] [--no-push] [--refresh]   scoreboard-analyze the local master for exact goal timestamps (no YouTube download), commit + push
  node livebarn.mjs link <videoId|url> [--repo path] [--no-push] [--refresh]   write the video's description cache + duration into the repo and push (links video to game without the runner touching YouTube)

Times: H:MM:SS, MM:SS, seconds, or N@MM:SS (file number @ time within that file).`);
}

const { pos, opt } = parseArgs(process.argv.slice(2));
const cmd = pos.shift();
async function cmdStatus(pos, opt) {
  if (opt.serve || pos[0] === 'serve') { prog.serve(Number(opt.port) || 8787); return new Promise(() => {}); }
  console.log(prog.renderText(prog.readState()));
  console.log(`
  (live view: node livebarn.mjs status --serve)`);
}

// ------------------------------------------------------------------- highlights (goal/penalty reel)
// A reel is cheap ONLY because the anchors already exist: data/film_anchors/<id>.json holds the raw
// instant of every goal and penalty, hand-keyed by the clock-freeze procedure. `film`'s automatic
// estimates are NOT a substitute -- they are off by up to 67 s, and a 32-second clip built on a
// 67-second error contains no goal at all. So this refuses to run without anchors rather than
// quietly producing a reel of neutral-zone play.
//
// Note the anchors are RAW event instants; the 20 s LEAD_IN that film_sync applies for the ▶ links
// is not in them, so the pre-roll here is this command's own and is independent of that.

// drawtext's parser eats : \ ' and %
function escDraw(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, '\u2019').replace(/%/g, '\\%');
}
const DRAW_FONT = ['C:/Windows/Fonts/arialbd.ttf', 'C:/Windows/Fonts/arial.ttf']
  .find(p => fs.existsSync(p));

function periodWord(p) {
  return p === '1' ? '1st' : p === '2' ? '2nd' : p === '3' ? '3rd' : String(p);
}

async function cmdHighlights(pos, opt) {
  const gameId = String(opt.game || '').trim();
  if (!gameId) throw new Error('Give --game <id>.');
  const repo = resolveRepo({ repo: opt.repo, game: gameId });

  const gamePath = path.join(repo, 'data', 'derived', 'games', `${gameId}.json`);
  if (!fs.existsSync(gamePath)) throw new Error(`No box score at ${gamePath}`);
  const game = JSON.parse(fs.readFileSync(gamePath, 'utf8'));

  const ancPath = path.join(repo, 'data', 'film_anchors', `${gameId}.json`);
  if (!fs.existsSync(ancPath)) {
    throw new Error(`No anchors at ${ancPath}.\n` +
      "  A highlight reel needs hand-keyed anchors. film's estimates are off by up to 67 s --\n" +
      '  more than a clip is long -- so a reel built on them would contain no goals.\n' +
      '  Key them with the clock-freeze procedure in SKILL.md first.');
  }
  const anc = JSON.parse(fs.readFileSync(ancPath, 'utf8'));

  const master = pos[0] || opt.master;
  if (!master || !fs.existsSync(master)) throw new Error('Give the master mp4 (the file `build` produced).');

  const sideName = s => (s === 'home' ? game.home_name : game.away_name);
  const nameOf = (side, num) => {
    if (num == null) return null;
    const r = (game.rosters || {})[sideName(side)] || [];
    const hit = r.find(p => Number(p.number) === Number(num));
    return hit ? hit.name : `#${num}`;
  };

  const pre = Number(opt.pre || 20), post = Number(opt.post || 12);
  const wantPens = !opt['goals-only'];
  const wantChances = !!opt.chances;

  const events = [];
  for (const a of anc.by_goal || []) {
    const g = (game.goals || []).find(x => x.team === a.team && String(x.period) === String(a.period) && String(x.time) === String(a.time));
    const who = g ? nameOf(a.team, g.scorer_number) : null;
    events.push({ t: a.video_t, kind: 'GOAL',
      label: `GOAL  ${sideName(a.team)}${who ? ` - ${who}` : ''}  (${periodWord(a.period)} ${a.time})` });
  }
  if (wantPens) {
    for (const a of anc.by_penalty || []) {
      const list = ((game.penalties || {})[a.team]) || [];
      const p = list.find(x => String(x.period) === String(a.period) && String(x.off_ice) === String(a.time));
      events.push({ t: a.video_t, kind: 'PENALTY',
        label: `PENALTY  ${sideName(a.team)}${p ? ` #${p.number} ${p.infraction}` : ''}  (${periodWord(a.period)} ${a.time})` });
    }
  }
  // by_chance is the same shape as by_goal but has no scoresheet row behind it: a chance exists
  // only on the tape, so `label` is carried in the anchor itself.
  if (wantChances) {
    for (const a of anc.by_chance || []) {
      events.push({ t: a.video_t, kind: 'CHANCE', label: a.label || `CHANCE  (${periodWord(a.period)} ${a.time || ''})`.trim() });
    }
    if (!(anc.by_chance || []).length) console.log('NOTE: --chances was given but this game has no by_chance anchors; building goals/penalties only.');
  }
  if (!events.length) throw new Error('No anchored events to cut.');

  events.sort((a, b) => a.t - b.t);

  // Probe the master so no clip can run past its end.
  const dur = Number(spawnSync(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', master], { encoding: 'utf8' }).stdout.trim()) || 0;

  // --clips takes the approved list from the review page (ArtifactData export): each row already
  // carries the in/out the user settled on, so pre/post are NOT reapplied. Dropped rows are gone
  // before this point. Without it, every anchored event is cut at the default pre/post.
  let clips;
  if (opt.clips) {
    const rows = JSON.parse(fs.readFileSync(String(opt.clips), 'utf8'));
    const kept = rows.filter(r => r.decision === 'keep');
    if (!kept.length) throw new Error('The review file has no clips marked keep.');
    kept.sort((a, b) => Number(a.start) - Number(b.start));
    clips = kept.map(r => ({
      s: Math.max(0, Number(r.start)),
      e: Math.min(dur || Number(r.end), Number(r.end)),
      labels: [`${r.kind}  ${r.text}  (${r.when})`]
    }));
    const bad = clips.filter(c => !(c.e > c.s));
    if (bad.length) throw new Error(`${bad.length} reviewed clip(s) have end <= start.`);
    console.log(`Using ${clips.length} approved clip(s) from ${opt.clips} (of ${rows.length} reviewed).`);
  } else {
    clips = events.map(e => ({ s: Math.max(0, e.t - pre), e: Math.min(dur || e.t + post, e.t + post), labels: [e.label] }));
  }
  // Two goals 40 s apart would otherwise repeat the same footage and jump-cut mid-play.
  const merged = [];
  for (const c of clips) {
    const last = merged[merged.length - 1];
    if (last && c.s <= last.e) { last.e = Math.max(last.e, c.e); last.labels.push(...c.labels); }
    else merged.push(c);
  }
  clips = merged;

  const out = opt.out || path.join(path.dirname(master), `${gameId}_highlights.mp4`);
  const total = clips.reduce((n, c) => n + (c.e - c.s), 0);
  console.log(`${events.length} event(s) -> ${clips.length} clip(s), ${fmtTime(total)} of reel`);
  for (const c of clips) console.log(`  ${fmtTime(c.s)} - ${fmtTime(c.e)}   ${c.labels.join(' + ')}`);

  // ONE INPUT PER CLIP, seeked on the input side -- not one input with N trim filters.
  // A trim graph forces ffmpeg to decode the WHOLE master once per run, because every trim reads
  // from the same decoded stream: on game 9703 that meant decoding 4037 s of 1440p to emit 813 s
  // of reel, which ran at 0.26x and was heading for ~52 min. Opening the master once per clip
  // with `-ss` BEFORE `-i` makes ffmpeg seek the index and start decoding at the preceding
  // keyframe, so only the kept footage is ever decoded. Input-side `-ss` is frame-accurate in
  // modern ffmpeg -- it decodes the pre-roll and discards it, it does not shift the cut to the
  // keyframe -- and `-t` (duration, not `-to`) bounds each input unambiguously.
  // The order matters: `-ss`/`-t` are INPUT options and must precede their own `-i`.
  // Each segment's PTS is still reset to zero exactly as `build` does -- the concat filter
  // requires it, and the audio clock is rebuilt the same way for the same reason.
  const fontArg = DRAW_FONT ? `fontfile='${DRAW_FONT.replace(/:/g, '\\:')}':` : '';
  const parts = [], inputs = [];
  clips.forEach((c, i) => {
    inputs.push('-ss', c.s.toFixed(3), '-t', (c.e - c.s).toFixed(3), '-i', master);
    const text = escDraw(c.labels.join('   |   '));
    // Hold the caption for the first 5 s of the clip, then let the hockey speak.
    const draw = `,drawtext=${fontArg}text='${text}':x=(w-text_w)/2:y=h-120:fontsize=44:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=18:enable='lt(t,5)'`;
    parts.push(`[${i}:v]setpts=N/FRAME_RATE/TB${draw}[v${i}]`);
    parts.push(`[${i}:a]asetpts=N/SR/TB[a${i}]`);
  });
  const graph = parts.join(';') + ';' +
    clips.map((_, i) => `[v${i}][a${i}]`).join('') + `concat=n=${clips.length}:v=1:a=1[v][a]`;

  const fps = 30;
  const args = ['-y', ...inputs, '-filter_complex', graph, '-map', '[v]', '-map', '[a]',
    ...encoderArgs(opt.encoder === 'nvenc' ? 'nvenc' : 'x264', fps, true, opt.preset, opt.crf),
    '-c:a', 'aac', '-b:a', '384k', '-ar', '48000', '-movflags', '+faststart', out];
  if (opt['dry-run']) { console.log(FFMPEG + ' ' + args.map(a => /[ ';]/.test(a) ? `"${a}"` : a).join(' ')); return; }

  // Report into the same status page `build` and `upload` use. Without this the page keeps
  // showing whatever ran last, which during a 20-minute reel cut is actively misleading --
  // on 2026-12-21 it sat on a finished upload while a reel encoded behind it.
  console.log(`\nEncoding ${out} ...`);
  prog.startJob(`highlights ${gameId}`, ['reel'],
    { out: path.basename(out), cut: `${clips.length} clip(s), ${fmtTime(total)}` });
  const t0 = Date.now();
  try {
    await runLiveProgress(FFMPEG, args,
      prog.ffmpegProgress(Math.round(total * fps), total, stageReporter('reel', 'reel')));
  } catch (e) {
    prog.stage('reel', { status: 'failed' }); prog.finishJob(e.message);
    throw new Error('ffmpeg failed building the highlight reel: ' + e.message);
  }
  prog.stage('reel', { status: 'done', pct: 1 });
  console.log(`\nEncoded in ${((Date.now() - t0) / 60000).toFixed(1)} min`);

  // Same verification `build` does: a truncated encode exits 0 and the container reports the
  // LONGEST stream, so check each stream against what was asked for.
  const sd = k => Number(spawnSync(FFPROBE, ['-v', 'error', '-select_streams', k, '-show_entries', 'stream=duration', '-of', 'csv=p=0', out], { encoding: 'utf8' }).stdout.trim()) || 0;
  const v = sd('v:0'), a = sd('a:0');
  const ok = Math.abs(v - total) < 2 && Math.abs(a - total) < 2;
  console.log(ok
    ? `Done: ${out}  (${fmtTime(v)}, video and audio both match the requested clips)`
    : `THIS REEL IS BROKEN: asked for ${fmtTime(total)} but video is ${fmtTime(v)} and audio ${fmtTime(a)}.`);
  if (!ok) prog.stage('reel', { status: 'failed', warn: 'stream durations do not match the clip list' });
  prog.finishJob(ok ? undefined : 'reel streams do not match the clip list');
}

const commands = { status: cmdStatus, doctor: cmdDoctor, whichgame: cmdWhichGame, probe: cmdProbe, sheet: cmdSheet, detect: cmdDetect, build: cmdBuild, upload: cmdUpload, describe: cmdDescribe, update: cmdUpdate, refresh: cmdRefresh, link: cmdLink, film: cmdFilm, fetch: cmdFetch, playlist: cmdPlaylist, highlights: cmdHighlights };
if (!cmd || cmd === 'help' || !commands[cmd]) { help(); process.exit(cmd && cmd !== 'help' ? 1 : 0); }
commands[cmd](pos, opt).catch(e => { console.error('\nERROR: ' + e.message); process.exit(1); });
