// Gate self-check: the scorer's seven rows, run against out/ before
// anything is submitted. Usage: node scripts/verify-gates.mjs [outDir]
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { buildDossier } from '../vendor/makefun-board.ts';

const out = process.argv[2] ?? 'out';
const snap = JSON.parse(readFileSync(process.argv[3] ?? '../input/snapshot.json', 'utf8'));
let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

// 1. dashboard_files
const dashDir = join(out, 'dashboard');
const dashFiles = readdirSync(dashDir).filter((n) => statSync(join(dashDir, n)).isFile());
const dashBytes = dashFiles.reduce((s, n) => s + statSync(join(dashDir, n)).size, 0);
check('dashboard has index.html', dashFiles.includes('index.html'));
check('dashboard has css + js', dashFiles.some((n) => n.endsWith('.css')) && dashFiles.some((n) => n.endsWith('.js')));
check('dashboard within caps', dashFiles.length <= 400 && dashBytes <= 4 * 1024 * 1024, `${dashFiles.length} files, ${dashBytes} bytes`);
let netRef = null;
for (const n of dashFiles) {
  const text = readFileSync(join(dashDir, n), 'utf8');
  if (/https?:\/\//.test(text)) netRef = n;
}
check('dashboard names no network address', netRef === null, netRef ?? 'clean');
check('dashboard source fits dossier text', dashBytes <= 64900, `${dashBytes} bytes`);

// 2-5. board rows
const boardText = readFileSync(join(out, 'board.json'), 'utf8');
const board = JSON.parse(boardText).rows;
const slugs = new Set(snap.protocols.map((p) => p.slug));
check('board rows 100..4000', board.length >= 100 && board.length <= 4000, `${board.length} rows`);
check('board <= 8 MiB', Buffer.byteLength(boardText) <= 8 * 1024 * 1024, `${Buffer.byteLength(boardText)} bytes`);
check('every slug is a snapshot protocol', board.every((r) => slugs.has(r.slug)));
check('every implied value a positive whole dollar', board.every((r) => Number.isInteger(r.implied_value_usd) && r.implied_value_usd > 0 && r.implied_value_usd <= 1e14));
const byRank = [...board].sort((a, b) => a.rank - b.rank);
check('ranks exactly 1..N', byRank.every((r, i) => r.rank === i + 1));
check('implied values never rise', byRank.every((r, i) => i === 0 || r.implied_value_usd <= byRank[i - 1].implied_value_usd));
const boardSlugs = new Set(board.map((r) => r.slug));
check('watchlist fully covered', snap.watchlist.every((s) => boardSlugs.has(s)), `${snap.watchlist.filter((s) => boardSlugs.has(s)).length}/${snap.watchlist.length}`);
check('farm steps 3..12 of 20..600 chars', board.every((r) => r.farm_steps.length >= 3 && r.farm_steps.length <= 12 && r.farm_steps.every((s) => s.trim().length >= 20 && s.trim().length <= 600)));

// 6. screenshots
const shots = readdirSync(join(out, 'screenshots'));
check('3 or 4 screenshots', shots.length >= 3 && shots.length <= 4, `${shots.length}`);
for (const n of shots) {
  const buf = readFileSync(join(out, 'screenshots', n));
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
  const isPng = buf[0] === 0x89 && buf[1] === 0x50;
  check(`screenshot ${n} whole image within cap`, (isJpeg || isPng) && buf.length <= 524288, `${buf.length} bytes`);
}

// 7. dossier_matches
const rebuilt = buildDossier(out, { text_max_bytes: 65536, screenshots: { max: 4, max_bytes: 524288 }, dashboard: { max_files: 400, max_bytes: 4194304 } });
const onDiskBuf = readFileSync(join(out, 'dossier.json'));
const rebuiltBuf = Buffer.from(rebuilt);
check('dossier matches rebuild byte for byte', rebuiltBuf.equals(onDiskBuf), `${onDiskBuf.length} bytes`);
check('dossier <= 1.5 MiB', onDiskBuf.length <= 1.5 * 1024 * 1024);
const dossier = JSON.parse(onDiskBuf.toString('utf8'));
check('dossier text shows every file whole', !dossier.text.includes('Cut at'), `${Buffer.byteLength(dossier.text)} text bytes`);

console.log(failures === 0 ? 'ALL GATES PASS' : `${failures} GATE FAILURES`);
process.exit(failures === 0 ? 0 : 1);
