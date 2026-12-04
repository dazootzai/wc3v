#!/usr/bin/env node
/**
 * reconcile.js — diff a real replay parse against a Warsmash sim conversion.
 *
 * The replay's own command stream is ground truth for discrete facts: which
 * units existed (type, count, spawn time), which researches completed, when
 * high-confidence deaths happened. The sim (Warsmash executing the same
 * commands) is diffed against those facts; exceptions are the engine's
 * rule gaps, ranked by materiality.
 *
 * Usage:
 *   node engine/tools/reconcile.js --truth=replays/X.wc3v --sim=replays/sim-X.wc3v [--out=report.md]
 *
 * Exit 0 always (a report with exceptions is a SUCCESS of the audit, not a
 * failure of the tool).
 */
const fs = require('fs');
const path = require('path');

const args = {};
process.argv.slice(2).forEach(a => {
  const m = a.match(/^--([^=]+)=(.*)$/);
  if (m) args[m[1]] = m[2];
});

const truthPath = args.truth;
const simPath = args.sim;
if (!truthPath || !simPath) {
  console.error('usage: node engine/tools/reconcile.js --truth=<wc3v> --sim=<wc3v> [--out=report.md]');
  process.exit(2);
}

// Balance costs for materiality ranking. engine/helpers/UnitBalance.json is
// gitignored game data — optional; without it, materiality falls back to
// unit count.
let BALANCE = {};
try {
  BALANCE = require(path.resolve(__dirname, '../helpers/UnitBalance.json')).output || {};
} catch (e) { /* keep empty */ }

const TIME_TOLERANCE_MS = 15000;   // "timing off" bar per the scope
const DEATH_CONFIDENT = 90;        // mirror UnitModelRenderer's threshold

const truth = JSON.parse(fs.readFileSync(truthPath, 'utf8'));
const sim = JSON.parse(fs.readFileSync(simPath, 'utf8'));

const playerIds = Object.keys(truth.players).filter(pid => {
  return truth.players[pid] && !truth.players[pid].isNeutralPlayer;
});

// A TRAINED unit enters the world at its COMPLETION — both in retail (the
// parse's trainedTime) and in the sim (its first stream appearance). The
// parse's spawnTime is the ORDER time, so preferring it over trainedTime
// compared clicks against completions and scored every queued train as
// ~buildTime late — invisible while the old dedup hid rapid train presses
// (birdmane 2026-11-14: the +4 peons/+2 wisps the 50ms floor restored cost
// +10 spawn-timing exceptions on click-vs-completion offsets alone). Like
// for like: completion on both sides. Summons/starting units have no
// trainedTime and keep spawnTime.
const birthTime = u => u.trainedTime != null ? u.trainedTime : (u.spawnTime != null ? u.spawnTime : u.readyTime);
const cost = itemId => {
  const b = BALANCE[itemId] || {};
  return (b.goldCost || 0) + (b.lumberCost || 0);
};

const report = [];
const line = s => report.push(s);
const json = { generatedAt: new Date().toISOString(), truth: truthPath, sim: simPath, players: {} };

let totalExceptions = 0;

line(`# Reconciliation report`);
line(``);
line(`- truth: \`${truthPath}\``);
line(`- sim: \`${simPath}\``);
line(`- timing tolerance: ${(TIME_TOLERANCE_MS / 1000).toFixed(0)}s · deaths: definite tier only`);
line(``);

for (const pid of playerIds) {
  const T = truth.players[pid];
  const S = sim.players[pid];
  const pj = { truthUnits: 0, simUnits: 0, exceptions: [] };
  json.players[pid] = pj;

  if (!S) {
    line(`## Player ${pid} (${T.race || '?'}) — MISSING from sim entirely`);
    line(``);
    totalExceptions++;
    continue;
  }

  const tUnits = (T.units || []).filter(u => !u.isIllusion);
  const sUnits = (S.units || []).filter(u => !u.isIllusion);
  // [research lane 2026-11-15] patch 1.35 merged Troll Berserker into Troll
  // Headhunter: the loaded game data carries IDENTICAL records for ohun and
  // otbk (spd 270, range 550, dmg 22+1d5, 140g/20l — measured, probe v98b),
  // retail's own train clicks still send the 'ohun' order id (probe v97,
  // 256946ms click -> 'nuho' dispatch), and the truth parser canonicalizes
  // the trained unit as 'otbk' ("Troll Headhunter/Berserker"). Same merged
  // unit, two labels — normalize both sides to the truth parser's canonical
  // label so composition compares the units, not the name.
  const MERGED_TYPES = { ohun: 'otbk' };
  for (const u of tUnits) u.itemId = MERGED_TYPES[u.itemId] || u.itemId;
  for (const u of sUnits) u.itemId = MERGED_TYPES[u.itemId] || u.itemId;
  pj.truthUnits = tUnits.length;
  pj.simUnits = sUnits.length;

  line(`## Player ${pid} (${T.race || '?'} vs ${S.race || '?'}) — truth ${tUnits.length} units, sim ${sUnits.length} units`);
  line(``);

  // ---- composition: per-type counts ------------------------------------
  // [FIX FR 2026-12-03, step 37 naming edges] retyped/morphed units grade as
  // their base identity in the comparison — the engine's v269 typeFamilyRoot
  // table, ported (plus the gold-mine family and the druid bear form). The
  // parse and the sim are each faithful to retail; the raw type compare
  // turned every type rename (hall tiers, druid forms, the DH's
  // metamorphosis, the entangled mine) into phantom exceptions.
  const FAMILY_ROOT = {
    ostr: 'ogre', ofrt: 'ogre',
    etoa: 'etol', eten: 'etol', etoe: 'etol',
    egot: 'ngol', egol: 'ngol', ugol: 'ngol',
    uzg1: 'uzig', uzg2: 'uzig',
    Edmm: 'Edem',
    edcm: 'edoc',
  };
  const familyRoot = (t) => FAMILY_ROOT[t] || t;
  const byType = (units) => {
    const m = new Map();
    for (const u of units) {
      const k = familyRoot(u.itemId);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(u);
    }
    return m;
  };
  const tBy = byType(tUnits);
  const sBy = byType(sUnits);
  const types = [...new Set([...tBy.keys(), ...sBy.keys()])].sort();

  line(`### Composition`);
  line(``);
  line(`| type | truth | sim | Δ | materiality |`);
  line(`|---|---|---|---|---|`);
  for (const ty of types) {
    const tc = (tBy.get(ty) || []).length;
    const sc = (sBy.get(ty) || []).length;
    if (tc === sc) continue;
    const d = sc - tc;
    const mat = Math.abs(d) * cost(ty);
    line(`| ${ty} | ${tc} | ${sc} | ${d > 0 ? '+' : ''}${d} | ${mat || '—'} |`);
    if (tc !== sc) {
      totalExceptions++;
      pj.exceptions.push({ kind: 'composition', type: familyRoot(ty), truth: tc, sim: sc });
    }
  }
  line(``);

  // ---- timing: match per-type spawn sequences --------------------------
  line(`### Spawn timing`);
  line(``);
  const deltas = [];
  let matched = 0;
  for (const [ty, tList] of tBy) {
    const sList = sBy.get(ty);
    if (!sList) continue;
    const tTimes = tList.map(birthTime).filter(t => t != null).sort((a, b) => a - b);
    const sTimes = sList.map(birthTime).filter(t => t != null).sort((a, b) => a - b);
    const n = Math.min(tTimes.length, sTimes.length);
    for (let i = 0; i < n; i++) deltas.push(sTimes[i] - tTimes[i]);
    matched += n;
  }
  if (deltas.length) {
    const sorted = [...deltas].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
    const late = deltas.filter(d => Math.abs(d) > TIME_TOLERANCE_MS).length;
    line(`- matched spawns: ${matched} · median Δ ${(median / 1000).toFixed(1)}s · p95 Δ ${(p95 / 1000).toFixed(1)}s`);
    line(`- spawns off by more than ${(TIME_TOLERANCE_MS / 1000).toFixed(0)}s: **${late}**`);
    if (late > 0) {
      totalExceptions += late;
      pj.exceptions.push({ kind: 'timing', matched, late });
    }
  } else {
    line(`- no same-type pairs to compare (composition gaps dominate)`);
  }
  line(``);

  // ---- deaths: truth definite deaths vs sim destroyedAt ----------------
  // 'lost' = the inference's definite tier (confidence 70); the 'high' (90)
  // tier exists but this game never awarded it. possiblyLost stays out.
  const tDeaths = tUnits.filter(u => u.lostState && u.lostState.state === 'lost' && u.lostState.since != null);
  const sDeaths = sUnits.filter(u => u.destroyedAt != null);
  line(`### Deaths`);
  line(``);
  line(`- truth (definite tier): ${tDeaths.length} · sim (destroyed): ${sDeaths.length}`);
  const dDelta = Math.abs(tDeaths.length - sDeaths.length);
  if (dDelta > 2) {
    totalExceptions += dDelta;
    pj.exceptions.push({ kind: 'deaths', truth: tDeaths.length, sim: sDeaths.length });
    line(`- **${dDelta} death-count gap**`);
  }
  line(``);

  // ---- research ---------------------------------------------------------
  const tRes = T.researchStream || [];
  const sRes = S.researchStream || [];
  line(`### Research`);
  line(``);
  line(`- truth: ${tRes.length} completions · sim: ${sRes.length} completions`);
  if (tRes.length || sRes.length) {
    const tDone = new Map();
    for (const r of tRes) {
      const id = r.itemId || r.researchId;
      tDone.set(id, (tDone.get(id) || 0) + 1);
    }
    const sDone = new Map();
    for (const r of sRes) {
      const id = r.itemId || r.researchId;
      sDone.set(id, (sDone.get(id) || 0) + 1);
    }
    for (const [id, c] of tDone) {
      const sc = sDone.get(id) || 0;
      if (sc !== c) {
        line(`- research ${id}: truth ${c}, sim ${sc}`);
        totalExceptions++;
        pj.exceptions.push({ kind: 'research', type: id, truth: c, sim: sc });
      }
      sDone.delete(id);
    }
    for (const [id, c] of sDone) {
      line(`- research ${id}: sim-only ×${c}`);
      totalExceptions++;
      pj.exceptions.push({ kind: 'research-sim-only', type: id, sim: c });
    }
  }
  line(``);

  // ---- economy summary ---------------------------------------------------
  const tRs = T.resourceSeries || [];
  const tLast = tRs[tRs.length - 1];
  const sRs = S.resourceSeries || [];
  const sLast = sRs[sRs.length - 1];
  line(`### Economy (cumulative spent at end)`);
  line(``);
  if (tLast && sLast) {
    line(`- truth: gold ${tLast.goldSpent} / lumber ${tLast.lumberSpent}`);
    line(`- sim: gold ${sLast.goldSpent} / lumber ${sLast.lumberSpent}`);
    // NOTE: the converter currently inherits the parse's resourceSeries, so a
    // zero diff here is NOT evidence — see the provenance warning below.
    line(`- provenance warning: sim resourceSeries may be inherited from the parse; verify against the raw state-stream before trusting economy numbers`);
    if (Math.abs(tLast.lumberSpent - sLast.lumberSpent) > 500 || Math.abs(tLast.goldSpent - sLast.goldSpent) > 500) {
      pj.exceptions.push({ kind: 'economy', truthGold: tLast.goldSpent, simGold: sLast.goldSpent, truthLumber: tLast.lumberSpent, simLumber: sLast.lumberSpent });
    }
  } else {
    line(`- no resource series on one side`);
  }
  line(``);

  // ---- hero levels ---------------------------------------------------------
  // Final level + per-level-up timing offsets, matched by hero itemId (k-th to
  // k-th by spawn time when a player legitimately holds duplicates). REPORT
  // ONLY: level-up timing is downstream of the fight-math cascade, so these
  // rows deliberately add NO exceptions — the total stays comparable with
  // pre-hero-rows baselines. The XP lane reads the offsets directly.
  const tH = tUnits.filter(u => u.meta && u.meta.hero).sort((a, b) => (birthTime(a)||0) - (birthTime(b)||0));
  const sH = sUnits.filter(u => u.meta && u.meta.hero).sort((a, b) => (birthTime(a)||0) - (birthTime(b)||0));
  if (tH.length || sH.length) {
    line(`### Hero levels (report-only — no exceptions counted)`);
    line(``);
    const used = new Set();
    for (const th of tH) {
      const sh = sH.find((c, i) => !used.has(i) && c.itemId === th.itemId);
      if (sh) used.add(sH.indexOf(sh));
      const name = th.itemId || th.displayName || '?';
      if (!sh) { line(`- ${name}: truth hero with NO sim counterpart`); continue; }
      const tLv = th.levelStream || [], sLv = sh.levelStream || [];
      const parts = [];
      for (const tl of tLv) {
        const heroLvl = tl.newLevel;
        const sl = sLv.find(x => x.newLevel === heroLvl);
        if (sl) {
          const off = Math.round(((sl.gameTime||0) - (tl.gameTime||0)) / 1000);
          parts.push(`L${heroLvl} ${off >= 0 ? '+' : ''}${off}s`);
        } else {
          parts.push(`L${heroLvl} missing in sim`);
        }
      }
      const tFinal = tLv.length ? tLv[tLv.length - 1].newLevel : 0;
      const sFinal = sLv.length ? sLv[sLv.length - 1].newLevel : (sh.level || 0);
      // The sim wc3v export does not yet carry engine-measured hero levels
      // (empty levelStream + level 0 on every sim hero — exporter gap, 2026-11-08
      // XP-lane bench). Distinguish that from a genuine level 0 so the row
      // doesn't read as a verdict.
      const simLevelsKnown = sLv.length > 0 || (sh.level || 0) > 0;
      line(`- ${name}: truth L${tFinal} [${parts.join(', ') || 'no levels'}] vs sim ${simLevelsKnown ? `L${sFinal}` : 'levels not exported (see [spike-xp] probe logs)'}`);
    }
    for (const sh of sH) {
      if (!tH.some(th => th.itemId === sh.itemId)) line(`- ${sh.itemId}: SIM-ONLY hero (levels: L${(sh.levelStream||[]).length})`);
    }
    line(``);
  }
}

line(`---`);
line(``);
line(`**Total exceptions: ${totalExceptions}**`);
json.totalExceptions = totalExceptions;

const out = args.out || null;
const md = report.join('\n') + '\n';
if (out) {
  fs.writeFileSync(out, md);
  fs.writeFileSync(out.replace(/\.md$/, '.json'), JSON.stringify(json, null, 2));
  console.log(`report written: ${out}`);
} else {
  console.log(md);
}
