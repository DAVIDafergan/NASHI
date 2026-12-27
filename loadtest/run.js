// Runs the load scenarios against the test copy over Railway's private network, several workers per scenario,
// and prints one merged line per scenario to the log. Never point it at the live site.
const { execFile } = require('child_process'), path = require('path');
const W = +(process.env.WORKERS || 6), host = process.env.TARGET_HOST, port = process.env.TARGET_PORT || '8080';
if (!host || /giveil\.com/.test(host)) { console.log('run: TARGET_HOST must be the test copy'); process.exit(1); }
const ONLY = (process.env.ONLY || '').split(',').filter(Boolean);
const S0 = [
  ['warmup', { arrivals: { n: 600, over: 20 } }],
  ['spike-10000', { arrivals: { n: 10000, over: 60 } }], ['spike-20000', { arrivals: { n: 20000, over: 60 } }], ['spike-30000', { arrivals: { n: 30000, over: 60 } }], ['spike-45000', { arrivals: { n: 45000, over: 60 } }],
  ['live-5000-g10', { viewers: 5000, viewersOver: 20, donations: { rate: 10, for: 30 } }], ['live-10000-g50', { viewers: 10000, viewersOver: 30, donations: { rate: 50, for: 30 } }], ['live-15000-g50', { viewers: 15000, viewersOver: 30, donations: { rate: 50, for: 30 } }],
  ['v3000-g300', { viewers: 3000, viewersOver: 15, donations: { rate: 300, for: 20 } }], ['v3000-g600', { viewers: 3000, viewersOver: 15, donations: { rate: 600, for: 20 } }], ['v3000-g900', { viewers: 3000, viewersOver: 15, donations: { rate: 900, for: 20 } }], ['v3000-g1200', { viewers: 3000, viewersOver: 15, donations: { rate: 1200, for: 20 } }],
  ['soak-5min', { viewers: 2000, viewersOver: 20, arrivals: { n: 6000, over: 300 }, donations: { rate: 10, for: 300 } }]
];
const S = ONLY.length ? S0.filter(([t]) => ONLY.includes(t)) : S0;
const split = (c, w) => { const o = JSON.parse(JSON.stringify(c)); o.w = w; if (o.viewers) o.viewers = Math.round(o.viewers / W); if (o.arrivals) o.arrivals.n = Math.round(o.arrivals.n / W); if (o.donations) o.donations.rate = o.donations.rate / W; return o; };
const one = c => new Promise(r => execFile(process.execPath, [path.join(__dirname, 'gen.js'), JSON.stringify(c)], { maxBuffer: 256e6 }, (e, out) => { try { r(JSON.parse(out)) } catch { r(null) } }));
const pct = (a, p) => { if (!a.length) return null; const s = a.sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
(async () => {
  console.log(`run: ${W} workers → ${host}:${port}`);
  // wait until the copy is up and seeded: the test campaign page answers 200
  for (let i = 0; i < 120; i++) { const ok = await new Promise(r => require('http').get({ host, port, path: '/c/loadtest' }, s => { s.resume(); r(s.statusCode === 200) }).on('error', () => r(false))); if (ok) break; await new Promise(r => setTimeout(r, 5000)); }
  console.log('run: target ready'); await new Promise(r => setTimeout(r, 10000));
  for (const [tag, c] of S) {
    const t0 = new Date().toISOString(); const parts = (await Promise.all(Array.from({ length: W }, (_, w) => one({ ...split(c, w), tag })))).filter(Boolean);
    const lat = {}, err = {}; let vUp = 0, vFail = 0, vDrop = 0, dOk = 0, dFail = 0, gotMin = Infinity, gotN = 0;
    for (const p of parts) { for (const [k, a] of Object.entries(p.lat)) (lat[k] ||= []).push(...a); for (const [k, v] of Object.entries(p.errors)) for (const [why, n] of Object.entries(v)) err[k + ':' + why] = (err[k + ':' + why] || 0) + n; vUp += p.viewers.up; vFail += p.viewers.fail; vDrop += p.viewers.dropped; dOk += p.donations.ok; dFail += p.donations.fail; if (p.got) { gotN += p.got.n; if (p.got.n) gotMin = Math.min(gotMin, p.got.min) } }
    const L = Object.fromEntries(Object.entries(lat).map(([k, a]) => [k, { p50: pct(a, .5), p95: pct(a, .95), p99: pct(a, .99), max: pct(a, 1) }]));
    console.log('RESULT ' + JSON.stringify({ tag, from: t0, to: new Date().toISOString(), workers: parts.length, viewers: { up: vUp, fail: vFail, dropped: vDrop }, gifts: { ok: dOk, fail: dFail }, giftsSeenByEveryViewerAtLeast: gotN ? gotMin : null, errors: err, lat: L }));
    await new Promise(r => setTimeout(r, 15000));
  }
  console.log('run: done'); setInterval(() => { }, 1 << 30);
})();
