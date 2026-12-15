// ACI NVE Hydro Proxy — v12
//   GET /                NVE Magasinstatistikk (koko Norja) + viikkokohtainen mediaani
//   GET /nve/raw         ?e=SisteUke|MinMaxMedian[&omr=NO&nr=0&uke=37]   NVE:n raakavastaus
//   GET /syke            ?entity=Vedenkorkeus&$filter=&$select=&$orderby=&$top=&$skip=
//                        SYKE Hydrologiarajapinta 1.1 (OData), sallitut entiteetit alla
//   GET /syke/meta       [?entity=Paikka]   entiteettien kentät ja tyypit
//   GET /syke/wsfs       ?point=l147221001y  WSFS-ennuste (malli, EI havainto)
//   GET /vesiraja[/stations|/variables|/statistics]  [?v=1.0]  SYKE Vesiraja API
//   GET /era5            ?lat=&lng=&start=YYYY-MM-DD   ERA5-Land via Open-Meteo (BEM §03), palautettu v12.2
//   GET /era5/hourly     ?lat=&lng=&start=&end=        tuntilampotilat (WEM:n EPP-takautuva laskenta, v12.3)
//   GET /version         deployn tarkistus
// Tuntemattomat polut → 404 (ei välimuistiin). Välimuisti: wrangler.toml [cache] + Cache-Control.

const VERSION = 'v13.0-2026-12-15-kaytanto';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

const TTL_NVE = 21600;   // 6 h — NVE julkaisee viikoittain
const TTL_SYKE = 3600;   // 1 h
const TTL_META = 86400;  // 24 h

const NVE_BASE = 'https://biapi.nve.no/magasinstatistikk/api/Magasinstatistikk';
const HYD = 'https://rajapinnat.ymparisto.fi/api/Hydrologiarajapinta/1.1/odata/';
const HYD_ENT = new Set(['Paikka', 'Vedenkorkeus', 'Virtaama', 'LampoPintavesi', 'Jaanpaksuus',
  'JaatJaanlahto', 'Suure', 'Korkeustaso', 'VedenkTasoTieto', 'Jakso', 'Tila', 'Lippu']);
const VESIRAJA_BASE = 'https://api.ymparisto.fi/vesiraja';
const FALLBACK_MEDIAN = 58.0; // vain jos viikkomediaania ei saada

// ── Käyttökäytäntö (ACI-Geno tieto/PROXYKAYTANTO.md), 15.12.2026 ──
// Origin rajattu (ilman Originia: työtila, Actions sallitaan), IP-raja READ_LIMIT 30 / 60 s, vain GET, /health.
// Olemassa olevat katot (ERA5 ≤ 400 vrk, SYKE-entiteetit) ja välimuisti ennallaan.
const ALLOWED_ORIGINS_DEFAULT = 'https://aethercontinuity.org,https://www.aethercontinuity.org,https://aethercontinuity.github.io';

export function corsFor(request, env) {
  const h = { 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', Vary: 'Origin' };
  const origin = request.headers.get('Origin');
  if (!origin) return h;
  const sallitut = (env.ALLOWED_ORIGINS || ALLOWED_ORIGINS_DEFAULT).split(',').map((x) => x.trim()).filter(Boolean);
  if (!sallitut.includes(origin)) return null;
  h['Access-Control-Allow-Origin'] = origin;
  return h;
}

function kayttoon(res, cors) {
  const h = new Headers(res.headers);
  h.delete('Access-Control-Allow-Origin');
  h.delete('X-Upstream-URL');
  for (const [k, v] of Object.entries(cors)) h.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

export default {
  async fetch(request, env) {
    const cors = corsFor(request, env);
    if (cors === null) return new Response(JSON.stringify({ error: 'origin not allowed' }), { status: 403, headers: { 'Content-Type': 'application/json', Vary: 'Origin' } });
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (request.method !== 'GET') return kayttoon(json({ error: 'GET only' }, 405, 0), cors);
    if (new URL(request.url).pathname === '/health')
      return kayttoon(json({ name: 'aci-nve-proxy', version: VERSION, rajoitin: !!env.READ_LIMIT, avain: !!env.NVE_API_KEY }, 200, 0), cors);
    if (env.READ_LIMIT) {
      const { success } = await env.READ_LIMIT.limit({ key: request.headers.get('cf-connecting-ip') || 'tuntematon' });
      if (!success) {
        const r = kayttoon(json({ error: 'liikaa pyyntöjä', retry_after_s: 60 }, 429, 0), cors);
        r.headers.set('Retry-After', '60');
        return r;
      }
    }
    return kayttoon(await kasittele(request, env), cors);
  },
};

async function kasittele(request, env) {
  {

    const u = new URL(request.url);
    const p = u.pathname.replace(/\/+$/, '') || '/';
    try {
      if (p === '/') return await handleNve(env);
      if (p === '/version') return json({ version: VERSION }, 200, 0);
      if (p === '/nve/raw') return await handleNveRaw(env, u.searchParams);
      if (p === '/syke') return await handleHydOdata(u.searchParams);
      if (p === '/syke/meta') return await handleHydMeta(u.searchParams);
      if (p === '/syke/wsfs') return await handleWsfs(u.searchParams);
      if (p === '/era5') return await handleERA5(u.searchParams);
      if (p === '/era5/hourly') return await handleERA5Hourly(u.searchParams);
      if (p.startsWith('/vesiraja')) return await handleVesiraja(p, u.searchParams);
      return json({ error: `unknown path: ${p}`, version: VERSION }, 404, 0);
    } catch (err) {
      return json({ error: err.message }, 500, 0);
    }
  }
}

// ─── apu ─────────────────────────────────────────────────────────────
function json(obj, status = 200, ttl = 0) {
  const h = { ...CORS, 'Cache-Control': ttl ? `public, max-age=${ttl}` : 'no-store' };
  return new Response(JSON.stringify(obj), { status, headers: h });
}
function today() { return new Date().toISOString().slice(0, 10); }
async function upstreamError(label, r, url) {
  const t = await r.text().catch(() => '');
  return json({ error: `${label} HTTP ${r.status}`, url, detail: t.slice(0, 400) }, 502, 0);
}

// ─── NVE ─────────────────────────────────────────────────────────────
async function nveGet(env, endpoint) {
  return fetch(`${NVE_BASE}/${endpoint}`, {
    headers: { 'Accept': 'application/json', 'User-Agent': 'ACI-NVE-Proxy/1.2', 'X-API-Key': env.NVE_API_KEY || '' },
  });
}

async function handleNve(env) {
  const resp = await nveGet(env, 'HentOffentligDataSisteUke');
  if (!resp.ok) return upstreamError('NVE', resp, 'HentOffentligDataSisteUke');
  const rows = await resp.json();
  const allRows = Array.isArray(rows) ? rows : [rows];

  // Koko Norja = suurin kapasiteetti
  const row = allRows.reduce((best, r) =>
    (r.kapasitet_TWh ?? 0) > (best?.kapasitet_TWh ?? 0) ? r : best, allRows[0]);

  const filling = row.fyllingsgrad * 100;
  const prevFilling = row.fyllingsgrad_forrige_uke != null ? row.fyllingsgrad_forrige_uke * 100 : null;
  const change = row.endring_fyllingsgrad != null ? Math.round(row.endring_fyllingsgrad * 1000) / 10 : null;

  // Viikkokohtainen mediaani (v12). Aiempi kiinteä 58 % oli huhtikuun arvo kaikille viikoille.
  let median = FALLBACK_MEDIAN, medianSource = 'fixed-58', mmm = null;
  try {
    const mr = await nveGet(env, 'HentOffentligDataMinMaxMedian');
    if (mr.ok) {
      const all = await mr.json();
      mmm = (Array.isArray(all) ? all : []).find(m =>
        m.iso_uke === row.iso_uke && m.omrType === row.omrType && m.omrnr === row.omrnr);
      const med = mmm?.medianFyllingsGrad ?? mmm?.medianFyllingsgrad; // NVE: iso G
      if (typeof med === 'number') { median = med * 100; medianSource = 'nve-week-median'; }
    }
  } catch (_) { /* fallback */ }

  const hydro_RF = Math.min(1.2, Math.max(0.3, filling / median));
  const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
  const mm = (k1, k2) => { const v = mmm?.[k1] ?? mmm?.[k2]; return typeof v === 'number' ? r1(v * 100) : null; };

  return json({
    source: 'NVE Magasinstatistikk',
    version: VERSION,
    week: `${row.iso_aar}-W${String(row.iso_uke).padStart(2, '0')}`,
    date: row.dato_Id,
    filling_pct: r1(filling),
    prev_pct: r1(prevFilling),
    previous_week_pct: r1(prevFilling), // HEM-sivu lukee tätä nimeä
    change_pp: change,
    capacity_twh: row.kapasitet_TWh,
    content_twh: row.fylling_TWh,
    median_pct: r1(median),
    median_source: medianSource,
    min_pct: mm('minFyllingsgrad', 'min_fyllingsgrad'),
    max_pct: mm('maxFyllingsgrad', 'max_fyllingsgrad'),
    hydro_RF: Math.round(hydro_RF * 1000) / 1000,
    // v12.4 (2026-10-15): low-raja 0.80 -> 0.90. 0.80:lla vk 41/2026 (69 % vs.
    // mediaani 82,2 %, toiseksi alin 11 vuoteen) oli 'normal'. HEM:n HSP:
    // low 0.70, normal 0.38, high 0.15.
    label: hydro_RF < 0.90 ? 'low' : hydro_RF < 1.05 ? 'normal' : 'high',
    label_thresholds: { low_below: 0.90, high_from: 1.05 },
    omrType: row.omrType,
    omrnr: row.omrnr,
    next_update: row.neste_Publiseringsdato,
    fetched: new Date().toISOString(),
  }, 200, TTL_NVE);
}

async function handleNveRaw(env, params) {
  const e = params.get('e') || 'SisteUke';
  const map = { SisteUke: 'HentOffentligDataSisteUke', MinMaxMedian: 'HentOffentligDataMinMaxMedian' };
  if (!map[e]) return json({ error: 'e = SisteUke | MinMaxMedian' }, 400, 0);
  const r = await nveGet(env, map[e]);
  if (!r.ok) return upstreamError('NVE', r, map[e]);
  const d = await r.json();
  let arr = Array.isArray(d) ? d : [d];
  if (params.get('omr')) arr = arr.filter((x) => x.omrType === params.get('omr'));
  if (params.get('nr')) arr = arr.filter((x) => String(x.omrnr) === params.get('nr'));
  if (params.get('uke')) arr = arr.filter((x) => String(x.iso_uke) === params.get('uke'));
  return json({ endpoint: map[e], n: arr.length, fields: Object.keys(arr[0] || {}), sample: arr.slice(0, 3) }, 200, TTL_NVE);
}

// ─── SYKE Hydrologiarajapinta ────────────────────────────────────────
async function handleHydOdata(params) {
  const ent = params.get('entity') || 'Vedenkorkeus';
  if (!HYD_ENT.has(ent)) return json({ error: `entity not allowed: ${ent}`, allowed: [...HYD_ENT] }, 400, 0);
  const parts = [];
  for (const k of ['$filter', '$select', '$orderby', '$skip', '$expand']) {
    if (params.get(k)) parts.push(`${k}=${encodeURIComponent(params.get(k))}`);
  }
  const top = Math.min(parseInt(params.get('$top') || '1000', 10) || 1000, 10000);
  parts.push(`$top=${top}`); // $format ei sallittu, JSON tulee Accept-otsakkeella
  const target = `${HYD}${ent}?${parts.join('&')}`;
  const r = await fetch(target, { headers: { 'Accept': 'application/json', 'User-Agent': 'ACI-HEM/1.2' } });
  if (!r.ok) return upstreamError('Hydrologiarajapinta', r, target);
  const text = await r.text();
  return new Response(text, {
    headers: { ...CORS, 'Cache-Control': `public, max-age=${TTL_SYKE}`, 'X-Upstream-URL': target },
  });
}

async function handleHydMeta(params) {
  const r = await fetch(`${HYD}$metadata`);
  if (!r.ok) return upstreamError('Hydrologiarajapinta', r, `${HYD}$metadata`);
  const x = await r.text();
  const types = {};
  for (const m of x.matchAll(/<EntityType Name="([^"]+)"[^>]*>([\s\S]*?)<\/EntityType>/g)) {
    types[m[1]] = [...m[2].matchAll(/<Property\s+Name="([^"]+)"\s+Type="([^"]+)"/g)]
      .map((a) => `${a[1]}:${a[2].replace('Edm.', '')}`);
  }
  const ent = params.get('entity');
  return json(ent ? { [ent]: types[ent] ?? null } : types, 200, TTL_META);
}

// ─── SYKE WSFS (ennuste) ─────────────────────────────────────────────
async function handleWsfs(params) {
  const point = params.get('point') || 'l147221001y';
  if (!/^[a-z0-9]+$/i.test(point)) return json({ error: 'invalid point' }, 400, 0);
  const url = `https://wwwi2.ymparisto.fi/i2/wsfs/${point}_w.json`;
  const r = await fetch(url, { headers: { 'Accept': 'application/json' } });
  if (!r.ok) return upstreamError('WSFS', r, url);
  const d = await r.json();
  return json({ source: 'SYKE WSFS (malliennuste, ei havainto)', point, ...d }, 200, TTL_SYKE);
}

// ─── SYKE Vesiraja ───────────────────────────────────────────────────
async function handleVesiraja(path, params) {
  const sub = path.replace('/vesiraja', '').replace(/^\//, '');
  const v = params.get('v') || '1.0';
  let endpoint;
  if (sub === 'stations' || sub === 'variables') {
    endpoint = `${VESIRAJA_BASE}/${sub}?api-version=${encodeURIComponent(v)}`;
  } else {
    const vc = encodeURIComponent(params.get('variable') || 'WaterLevel');
    const start = params.get('start') || '2025-01-01';
    const end = params.get('end') || today();
    const sc = params.get('station') || '';
    let q = `api-version=${encodeURIComponent(v)}&VariableCode=${vc}&DateStart=${start}&DateEnd=${end}`;
    if (sc) q += `&StationCode=${encodeURIComponent(sc)}`;
    endpoint = sub === 'statistics'
      ? `${VESIRAJA_BASE}/statistics/daily/json?${q}`
      : `${VESIRAJA_BASE}/timeseries/json?${q}`;
  }
  const r = await fetch(endpoint, { headers: { 'Accept': 'application/json', 'User-Agent': 'ACI-HEM/1.2' } });
  if (!r.ok) return upstreamError('Vesiraja', r, endpoint);
  return json({ source: 'SYKE Vesiraja API', endpoint, data: await r.json() }, 200, TTL_SYKE);
}

// ─── ERA5-Land via Open-Meteo (palautettu v12.2) ─────────────────────────
// BEM §03 kutsuu /era5:tä. Reitti oli HEM-repon vanhassa workerissa, mutta ei
// NVE-proxyn omassa repossa -> v12:n 404-kasittely paljasti puutteen
// (aiemmin tuntematon polku palautti NVE-datan 200-koodilla ja kortti nayttI viivaa).
// Ei API-avainta. ERA5-arkistossa on ~5 vrk viive.
async function handleERA5(params) {
  const lat = Number(params.get('lat') || '62.95');
  const lng = Number(params.get('lng') || '26.85');
  const start = params.get('start') || '2015-01-01';
  if (!(lat >= 59 && lat <= 71 && lng >= 19 && lng <= 32)) return json({ error: 'lat/lng Suomen ulkopuolella' }, 400, 0);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || start < '1950-01-01') return json({ error: 'start = YYYY-MM-DD (>= 1950)' }, 400, 0);
  const end = new Date(Date.now() - 6 * 864e5).toISOString().slice(0, 10);
  const url = 'https://archive-api.open-meteo.com/v1/archive?latitude=' + lat + '&longitude=' + lng +
    '&start_date=' + start + '&end_date=' + end + '&daily=precipitation_sum,temperature_2m_mean&timezone=Europe%2FHelsinki';
  const r = await fetch(url, { headers: { 'User-Agent': 'ACI-BEM/1.2' } });
  if (!r.ok) return upstreamError('Open-Meteo', r, url);
  const d = await r.json();
  const pr = (d.daily?.precipitation_sum || []).filter(v => v != null);
  const tm = (d.daily?.temperature_2m_mean || []).filter(v => v != null);
  if (pr.length < 730) return json({ error: 'liian lyhyt sarja', n_days: pr.length }, 502, 0);
  const recent = pr.slice(-365).reduce((a, b) => a + b, 0);
  const ref = pr.slice(0, -365);
  const refAnn = ref.reduce((a, b) => a + b, 0) / ref.length * 365;
  const lastT = tm.slice(-30);
  return json({
    source: 'ERA5-Land via Open-Meteo', lat, lng, start, end,
    precip_12mo_mm: Math.round(recent),
    precip_ref_ann_mm: Math.round(refAnn),
    precip_anomaly_pct: Math.round((recent - refAnn) / refAnn * 1000) / 10,
    temp_30d_avg_c: lastT.length ? Math.round(lastT.reduce((a, b) => a + b, 0) / lastT.length * 10) / 10 : null,
    n_days: pr.length,
  }, 200, 21600);
}

// ─── Tuntilampotilat (v12.3) ────────────────────────────────────────────
// WEM:n nollajakauma vaatii EPP:n laskemisen taaksepain nykyisella kaavalla,
// ja DP_t tarvitsee tuntilampotilat kolmelta asemalta. Open-Meteon arkisto
// ei ole saavutettavissa laskentaymparistosta, joten reitti valittaa sen.
// Max 400 vrk kutsua kohti (Open-Meteon vastauskoko).
async function handleERA5Hourly(params) {
  const lat = Number(params.get('lat')), lng = Number(params.get('lng'));
  const start = params.get('start'), end = params.get('end');
  if (!(lat >= 55 && lat <= 72 && lng >= 15 && lng <= 35)) return json({ error: 'lat/lng Pohjolan ulkopuolella' }, 400, 0);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start || '') || !/^\d{4}-\d{2}-\d{2}$/.test(end || ''))
    return json({ error: 'start ja end muodossa YYYY-MM-DD' }, 400, 0);
  if ((Date.parse(end) - Date.parse(start)) / 864e5 > 400) return json({ error: 'enintaan 400 vrk kutsua kohti' }, 400, 0);
  const url = 'https://archive-api.open-meteo.com/v1/archive?latitude=' + lat + '&longitude=' + lng +
    '&start_date=' + start + '&end_date=' + end + '&hourly=temperature_2m&timezone=UTC';
  const r = await fetch(url, { headers: { 'User-Agent': 'ACI-WEM/1.0' } });
  if (!r.ok) return upstreamError('Open-Meteo', r, url);
  const d = await r.json();
  const t = d.hourly?.time || [], v = d.hourly?.temperature_2m || [];
  if (!t.length) return json({ error: 'ei tuntidataa', start, end }, 502, 0);
  return json({ source: 'ERA5 via Open-Meteo archive', lat, lng, start, end, n: t.length, time: t, temperature_2m: v }, 200, 86400);
}
