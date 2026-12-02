// A token-radar-01 entry (Node 22, standard library only).
//
// The program reads the sealed snapshot from /input/snapshot.json (or --input <file|dir>), fits the
// ridge size-and-chains model in lib/model.ts on the snapshot's 89 anchor comps (launched protocols
// whose multiple can price a pre-token launch), scores token odds with the additive four-term
// logistic in the same file (years listed + category token share + size + 7-day growth, validated
// held-out — five-fold, ten-fold, walk-forward and nested), writes the ranked board to
// /output/board.json, and copies this repository's dashboard/ and screenshots/ to /output. Last, it
// writes /output/dossier.json, the summary the judge reads, with the vendored make.fun library.
//
// The dashboard is a static page, no framework and no network: dashboard/index.html, dashboard/app.css
// and dashboard/app.js read /output/data.js, which this program writes from the same snapshot and
// board. The page refits both models in the browser and recomputes every row; its check strip shows
// the recompute matching board.json byte for byte. Every run is deterministic: the same snapshot
// bytes in give the same bytes out, twice in a row.
//
// Outside the grader's container, MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The scorer's own caps (reference/gate.json): the text cap shapes the bytes, the rest refuse. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** --name <value> out of the arguments, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, radar } = buildRadar(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`token radar: the model wrote a board the gate refuses: ${issue}\n`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(radar));

/** Copy one directory's regular files into `to`, skipping names that start with a dot. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

const dash = copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
// The dossier's text holds at most 65,536 bytes of dashboard source; past
// that the judge reads a partial page. Keep the whole source inside the
// cap (headers included) so every file is shown whole.
const dashBytes = dash.reduce((s, name) => s + statSync(join(here, 'dashboard', name)).size, 0);
if (dashBytes > 64_900) {
  process.stderr.write(`token radar: dashboard source is ${dashBytes} bytes: past ~64,900 the dossier text cuts a file, and the judge reads a partial page\n`);
  process.exit(1);
}
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`token radar: screenshots/ holds ${shots.length} image${shots.length === 1 ? '' : 's'}: hand in 3, the board, a detail view and a filtered view\n`);
  process.exit(1);
}
if (shots.length > 4) {
  process.stderr.write(`token radar: screenshots/ holds ${shots.length} images: the gate takes at most 4\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`token radar: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters\n`);
    process.exit(1);
  }
  // The gate caps each screenshot at 512 KiB and the whole dossier at
  // 1.5 MiB; three shots near 300 KB keep the judge's images sharp
  // without crowding out the source text.
  const bytes = statSync(join(here, 'screenshots', name)).size;
  if (bytes > SCREENSHOT_CAPS.max_bytes) {
    process.stderr.write(`token radar: screenshots/${name} is ${bytes} bytes: the gate caps a screenshot at ${SCREENSHOT_CAPS.max_bytes}\n`);
    process.exit(1);
  }
}

// The dossier is written last: the scorer rebuilds it from this /output and compares bytes.
writeFileSync(join(out, 'dossier.json'), buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } }));

const v = radar.validation;
process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${board.length} rows scored (${radar.ledger.rankedEarly} early, ${radar.ledger.rankedOffList} off-list above the floor, ${radar.ledger.pricedComps + radar.ledger.tokenNoCap} with a token set apart, ${radar.ledger.setAside} set aside)\n` +
    `token radar: model ${radar.model_version} fitted on ${v.anchors} anchor comps (${v.comps} priced), ridge lambda ${v.lambda} by leave-one-out, LOO x${v.loo.toFixed(2)}, 5-fold x${v.cvMedian.toFixed(2)}, walk-forward x${v.wf.toFixed(2)} vs flat x${v.flatWf.toFixed(2)}, newest-31 x${v.newest31.toFixed(2)}, R2 ${v.rSquared.toFixed(2)}\n` +
    `token radar: odds logit-4 (years + category share + size + growth) Brier 5-fold ${v.odds[4]?.brier.toFixed(3)} walk-forward ${v.odds[4]?.brierWf.toFixed(3)} (nested ${v.oddsNestedBrier.toFixed(3)}) vs base ${v.odds[0]?.brier.toFixed(3)} / ${v.odds[0]?.brierWf.toFixed(3)}; range P25 ${v.p25.toFixed(3)} P75 ${v.p75.toFixed(3)}, ${Math.round(v.insideBand * 100)}% inside (stated 50%)\n` +
    `token radar: wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, ${join(out, 'dashboard')} (${dash.length} files), ${join(out, 'screenshots')} (${shots.length} images) and ${join(out, 'dossier.json')}\n`,
);
