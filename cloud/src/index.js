// RoScout shared data server (Cloudflare Worker + D1).
//
// The RoScout robot (collector/collect.mjs on GitHub) sends player counts every 5 minutes; RoScout
// installs read them back. The Worker itself stays tiny (the free plan allows 10 ms of CPU per
// request): the database does the heavy lifting with its JSON functions.
//
// Public (read):
//   GET /history?id=<universeId>&days=<1..1100>   -> { id, points: [[ms, players], ...] }
//   GET /top | /rise | /meta                       -> the latest document, as stored
//   GET /health                                    -> counts and last update
// Robot only (Authorization: Bearer <INGEST_KEY>):
//   POST /ingest  { t, buckets: { "<b>": { "<id>": players } }, docs?: { top, rise, meta } }
//   GET  /rawday?b=<bucket>&d=<day>                -> that day's raw rows for one bucket
//   POST /daily   { d, buckets: { "<b>": { "<id>": [24 values] } } }
//   POST /prune   { beforeHour }

const BUCKETS = 64;
const SLOT_MS = 5 * 60e3;
const HOUR = 36e5;
const DAY = 864e5;
const DOCS = ['top', 'rise', 'meta', 'state'];

const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type',
};
const json = (obj, status = 200, maxAge = 0) => new Response(typeof obj === 'string' ? obj : JSON.stringify(obj), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': maxAge ? `public, max-age=${maxAge}` : 'no-store', ...cors },
});
const fail = (status, error) => json({ error }, status);

function authorized(request, env) {
  const h = request.headers.get('authorization') || '';
  return env.INGEST_KEY && h === `Bearer ${env.INGEST_KEY}`;
}

async function history(url, env) {
  const id = url.searchParams.get('id');
  if (!/^\d{1,20}$/.test(id || '')) return fail(400, 'id must be a universe id');
  const days = Math.min(1100, Math.max(1, Number(url.searchParams.get('days')) || 30));
  const b = Number(BigInt(id) % BigInt(BUCKETS));
  const now = Date.now();
  const fromH = Math.floor((now - days * DAY) / HOUR);
  const fromD = Math.floor((now - days * DAY) / DAY);
  const key = `$."${id}"`;
  const [daily, raw] = await env.DB.batch([
    env.DB.prepare('SELECT d, json_extract(data, ?1) AS v FROM daily WHERE b = ?2 AND d >= ?3 ORDER BY d').bind(key, b, fromD),
    env.DB.prepare(`SELECT h, (SELECT json_group_array(json_array(json_extract(s.value, '$.t'), json_extract(s.value, ?1)))
                     FROM json_each(raw.data) AS s) AS pts
                   FROM raw WHERE b = ?2 AND h >= ?3 ORDER BY h`).bind(`$.v."${id}"`, b, fromH),
  ]);
  const points = [];
  let firstRaw = Infinity;
  const rawPts = [];
  for (const r of raw.results) {
    for (const [t, v] of JSON.parse(r.pts)) {
      if (v == null) continue;
      const ms = t * SLOT_MS;
      if (ms < firstRaw) firstRaw = ms;
      rawPts.push([ms, v]);
    }
  }
  for (const r of daily.results) {
    if (!r.v) continue;
    JSON.parse(r.v).forEach((v, i) => {
      const ms = r.d * DAY + i * HOUR + HOUR / 2;
      if (v != null && ms < firstRaw && ms >= now - days * DAY) points.push([ms, v]);
    });
  }
  rawPts.sort((a, b2) => a[0] - b2[0]);
  return json({ id: Number(id), points: points.concat(rawPts) }, 200, 240);
}

async function ingest(request, env) {
  const body = await request.json();
  const t = Number(body.t) || Date.now();
  const slot = Math.floor(t / SLOT_MS);
  const h = Math.floor(t / HOUR);
  const stmts = [];
  const add = env.DB.prepare(`INSERT INTO raw (b, h, data) VALUES (?1, ?2, json_array(json(?3)))
    ON CONFLICT (b, h) DO UPDATE SET data = json_insert(data, '$[#]', json(?3))`);
  for (const [b, values] of Object.entries(body.buckets || {})) {
    const bucket = Number(b);
    if (!(bucket >= 0 && bucket < BUCKETS) || !values || typeof values !== 'object') continue;
    stmts.push(add.bind(bucket, h, JSON.stringify({ t: slot, v: values })));
  }
  const put = env.DB.prepare('INSERT INTO kv (k, v, t) VALUES (?1, ?2, ?3) ON CONFLICT (k) DO UPDATE SET v = excluded.v, t = excluded.t');
  for (const [k, v] of Object.entries(body.docs || {})) {
    if (DOCS.includes(k) && v != null) stmts.push(put.bind(k, typeof v === 'string' ? v : JSON.stringify(v), Date.now()));
  }
  if (!stmts.length) return fail(400, 'nothing to store');
  await env.DB.batch(stmts);
  return json({ ok: true, slot, statements: stmts.length });
}

async function doc(name, env) {
  const r = await env.DB.prepare('SELECT v FROM kv WHERE k = ?1').bind(name).first();
  if (!r) return fail(404, `${name} not recorded yet`);
  return json(r.v, 200, name === 'meta' ? 900 : 120);
}

async function rawDay(url, env) {
  const b = Number(url.searchParams.get('b'));
  const d = Number(url.searchParams.get('d'));
  if (!(b >= 0 && b < BUCKETS) || !Number.isInteger(d)) return fail(400, 'b and d required');
  const r = await env.DB.prepare('SELECT h, data FROM raw WHERE b = ?1 AND h >= ?2 AND h < ?3 ORDER BY h').bind(b, d * 24, d * 24 + 24).all();
  return json(`[${r.results.map((x) => `{"h":${x.h},"data":${x.data}}`).join(',')}]`);
}

async function putDaily(request, env) {
  const body = await request.json();
  const d = Number(body.d);
  if (!Number.isInteger(d)) return fail(400, 'd required');
  const stmt = env.DB.prepare('INSERT INTO daily (b, d, data) VALUES (?1, ?2, ?3) ON CONFLICT (b, d) DO UPDATE SET data = excluded.data');
  const stmts = Object.entries(body.buckets || {}).filter(([b]) => Number(b) >= 0 && Number(b) < BUCKETS)
    .map(([b, data]) => stmt.bind(Number(b), d, JSON.stringify(data)));
  if (stmts.length) await env.DB.batch(stmts);
  return json({ ok: true, rows: stmts.length });
}

async function prune(request, env) {
  const { beforeHour } = await request.json();
  if (!Number.isInteger(beforeHour)) return fail(400, 'beforeHour required');
  const r = await env.DB.prepare('DELETE FROM raw WHERE h < ?1').bind(beforeHour).run();
  return json({ ok: true, deleted: r.meta?.changes ?? null });
}

async function health(env) {
  const [a, b2, c] = await env.DB.batch([
    env.DB.prepare('SELECT COUNT(*) AS n, MIN(h) AS first, MAX(h) AS last FROM raw'),
    env.DB.prepare('SELECT COUNT(*) AS n, MIN(d) AS first, MAX(d) AS last FROM daily'),
    env.DB.prepare('SELECT k, t FROM kv'),
  ]);
  return json({ raw: a.results[0], daily: b2.results[0], docs: Object.fromEntries(c.results.map((r) => [r.k, r.t])), now: Date.now() });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (request.method === 'GET') {
        if (path === '/history') return await history(url, env);
        if (path === '/top' || path === '/rise' || path === '/meta') return await doc(path.slice(1), env);
        if (path === '/health') return await health(env);
        if (path === '/' ) return json({ name: 'RoScout shared data', endpoints: ['/history?id=&days=', '/top', '/rise', '/meta', '/health'] });
      }
      if (!authorized(request, env)) return fail(path === '/' ? 404 : 401, 'not allowed');
      if (request.method === 'POST' && path === '/ingest') return await ingest(request, env);
      if (request.method === 'GET' && path === '/rawday') return await rawDay(url, env);
      if (request.method === 'GET' && path === '/state') return await doc('state', env);
      if (request.method === 'POST' && path === '/daily') return await putDaily(request, env);
      if (request.method === 'POST' && path === '/prune') return await prune(request, env);
      return fail(404, 'not found');
    } catch (e) {
      return fail(500, String(e?.message || e));
    }
  },
};
