// RoScout robot → Cloudflare. Runs every 5 minutes (from collect.yml), after collect.mjs on the
// half-hour rounds. Sends every followed game's player count to the RoScout server, keeps the
// "top 100" document up to date with 5-minute points, and once a day turns the previous day's
// 5-minute points into hourly ones.
//
// usage: node cloud.mjs <dataDir> <stateDir>
// env:   CLOUD_URL (the server), CLOUDFLARE_API_TOKEN (the robot's key is derived from it), FULL=1 on half-hour rounds

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA = process.argv[2] || 'data';
const STATE = process.argv[3] || 'state';
const URL0 = (process.env.CLOUD_URL || '').replace(/\/+$/, '');
const KEY = process.env.INGEST_KEY || (process.env.CLOUDFLARE_API_TOKEN
  ? crypto.createHash('sha256').update(`roscout-ingest:${process.env.CLOUDFLARE_API_TOKEN}`).digest('hex') : '');
const FULL = process.env.FULL === '1';
const SLOT = 5 * 60e3;
const HOUR = 36e5;
const DAY = 864e5;
const BUCKETS = 64;
const KEEP_RAW_DAYS = 7;
const TOP_SLOTS = 288;      // 24 hours of 5-minute points in the top document
const UA = 'RoScout-collector/1 (+https://github.com/rhinoplague/roscout-releases)';
const sleep = (ms) => (process.env.COLLECT_FAST ? Promise.resolve() : new Promise((r) => setTimeout(r, ms)));
const chunk = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
const bucketOf = (id) => Number(BigInt(id) % BigInt(BUCKETS));

async function readJSON(file, fallback) { try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; } }
async function writeJSON(file, obj) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, JSON.stringify(obj)); }

async function server(method, p, body) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(`${URL0}${p}`, {
        method, headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', 'user-agent': UA },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (r.status === 404 && method === 'GET') return null;
      if (!r.ok) throw new Error(`${method} ${p}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
      return await r.json();
    } catch (e) {
      if (i >= 3) throw e;
      await sleep(2000 * i);
    }
  }
}

async function liveCounts(ids) {
  const out = new Map();
  for (const c of chunk(ids, 50)) {
    try {
      const r = await fetch(`https://games.roblox.com/v1/games?universeIds=${c.join(',')}`, { headers: { 'user-agent': UA, accept: 'application/json' } });
      if (r.ok) for (const g of (await r.json()).data || []) if (g.playing != null) out.set(String(g.id), g.playing);
    } catch (e) { console.warn(`games batch: ${e.message}`); }
    await sleep(200);
  }
  return out;
}

// One day's 5-minute points → hourly averages, for every bucket.
async function compactDay(d) {
  const buckets = {};
  for (let b = 0; b < BUCKETS; b++) {
    const rows = (await server('GET', `/rawday?b=${b}&d=${d}`)) || [];
    const sums = {};
    for (const row of rows) {
      const hr = row.h - d * 24;
      for (const s of row.data) {
        for (const [id, v] of Object.entries(s.v || {})) {
          if (v == null) continue;
          const a = sums[id] || (sums[id] = Array.from({ length: 24 }, () => [0, 0]));
          a[hr][0] += v; a[hr][1]++;
        }
      }
    }
    if (Object.keys(sums).length) buckets[b] = Object.fromEntries(Object.entries(sums).map(([id, a]) => [id, a.map(([s, n]) => (n ? Math.round(s / n) : null))]));
    await sleep(100);
  }
  if (Object.keys(buckets).length) await server('POST', '/daily', { d, buckets });
  return Object.keys(buckets).length;
}

async function main() {
  if (!URL0 || !KEY) { console.log('cloud: not configured, skipping'); return; }
  const now = Date.now();
  const slot = Math.floor(now / SLOT);
  const meta = await readJSON(path.join(DATA, 'meta.json'), null);
  if (!meta?.games) { console.log('cloud: no game list yet, skipping'); return; }
  const ids = Object.keys(meta.games);

  // 1. player counts: reuse the half-hour round's numbers, otherwise ask Roblox now
  let values = new Map();
  const full = await readJSON(path.join(STATE, 'latest-full.json'), null);
  if (FULL && full && now - full.t < 4 * 60e3) values = new Map(Object.entries(full.values));
  else values = await liveCounts(ids);
  if (!values.size) throw new Error('no player counts this round');

  const buckets = {};
  for (const [id, v] of values) (buckets[bucketOf(id)] ||= {})[id] = v;

  // 2. top 100 with the last 24 hours at 5-minute steps
  const top5 = await readJSON(path.join(STATE, 'top5.json'), null) || await seedTop(slot);
  const keep = [...values].sort((a, b) => b[1] - a[1]).slice(0, 150).map(([id]) => id);
  const g = {};
  for (const id of new Set([...keep, ...Object.keys(top5.g || {})])) {
    const old = top5.g?.[id] || [];
    const arr = [];
    for (let k = slot - TOP_SLOTS + 1; k <= slot; k++) arr.push(k === slot ? (values.get(id) ?? null) : (old[k - top5.s] ?? null));
    if (keep.includes(id) || arr.some((x) => x != null)) g[id] = arr;
  }
  const s = slot - TOP_SLOTS + 1;
  for (const id of Object.keys(g)) if (!keep.includes(id) && !g[id].slice(-36).some((x) => x != null)) delete g[id];
  await writeJSON(path.join(STATE, 'top5.json'), { s, g });
  const info = (id) => { const m = meta.games[id] || []; return { n: m[0] || '', p: m[1] || 0, g: m[2] || '', c: m[3] || '' }; };
  const top = {
    updated: now, slot, s, slotMs: SLOT,
    list: keep.slice(0, 100).map((id, i) => ({ id: Number(id), rank: i + 1, ...info(id), v: values.get(id), d: g[id] })),
  };

  const docs = { top };
  if (FULL) {
    const rise = await readJSON(path.join(DATA, 'rise.json'), null);
    if (rise) docs.rise = rise;
    docs.meta = { updated: now, games: Object.fromEntries(ids.map((id) => [id, meta.games[id].slice(0, 4)])) };
  }
  const r = await server('POST', '/ingest', { t: now, buckets, docs });
  console.log(`cloud: sent ${values.size} games (${r.statements} rows)${FULL ? ' + rise/meta' : ''}`);

  // 3. once a day: yesterday's 5-minute points → hourly, then drop raw points older than a week
  if (FULL) {
    const st = (await server('GET', '/state')) || {};
    const today = Math.floor(now / DAY);
    let last = st.lastDaily ?? today - 1;
    let done = 0;
    while (last < today - 1 && done < 3) {
      const d = last + 1;
      const n = await compactDay(d);
      console.log(`cloud: day ${new Date(d * DAY).toISOString().slice(0, 10)} → hourly (${n} buckets)`);
      last = d; done++;
    }
    if (done || st.lastDaily == null) {
      const p = await server('POST', '/prune', { beforeHour: (today - KEEP_RAW_DAYS) * 24 });
      await server('POST', '/ingest', { t: now, docs: { state: { lastDaily: last, at: now } } });
      console.log(`cloud: pruned ${p.deleted ?? '?'} old rows`);
    }
  }
}

// First round of a run: pick up the 5-minute top series the previous run left on the server.
async function seedTop(slot) {
  try {
    const t = await server('GET', '/top');
    if (t?.list?.length && t.slotMs === SLOT) {
      const g = {};
      for (const x of t.list) if (Array.isArray(x.d)) g[x.id] = x.d;
      return { s: t.s, g };
    }
  } catch {}
  return { s: slot, g: {} };
}

main().catch((e) => { console.error(e); process.exit(1); });
