// GiveIL load generator (one worker; loadtest/run.js starts several and merges them). Every virtual person comes from their own IP (X-Forwarded-For, which the app trusts as the edge would set it),
// asks for what a real browser asks for, and live viewers count every donation that reaches them.
// Usage: node gen.js '{"viewers":2000,"arrivals":{"n":3000,"over":60},"donations":{"rate":50,"for":60},"slug":"loadtest"}'
const http = require('http'), fs = require('fs');
const cfg = Object.assign({ host: process.env.TARGET_HOST || '127.0.0.1', port: +(process.env.TARGET_PORT || 4100), w: 0, slug: 'loadtest', viewers: 0, viewersOver: 20, arrivals: null, donations: null, hold: 0, pid: 0, tag: 'run' }, JSON.parse(process.argv[2] || '{}'));
// page and API requests share a pool of kept-alive connections, the way Railway's edge talks to the app; each live viewer holds a socket of its own
const agent = new http.Agent({ keepAlive: true, maxSockets: +(process.env.POOL || 96) });
let ipn = 0; const ip = () => { ipn++; return `${11 + cfg.w}.${(ipn >> 16) & 255}.${(ipn >> 8) & 255}.${ipn & 255}`; };
const lat = {}, err = {}, add = (k, ms) => (lat[k] ||= []).push(ms), bump = (k, why) => { err[k] ||= {}; err[k][why] = (err[k][why] || 0) + 1; };
function req(name, method, path, { body, ipa, gzip = true } = {}) {
  return new Promise(res => {
    const t0 = performance.now(), data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: cfg.host, port: cfg.port, method, path, agent, headers: { 'x-forwarded-for': ipa, 'user-agent': 'Mozilla/5.0 (iPhone) loadtest', ...(gzip ? { 'accept-encoding': 'gzip, br' } : {}), ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) }, timeout: 30000 }, s => {
      const chunks = []; s.on('data', c => chunks.push(c)); s.on('end', () => { const ms = performance.now() - t0; add(name, ms); if (s.statusCode >= 400) bump(name, 'http' + s.statusCode); let j = null; try { j = JSON.parse(Buffer.concat(chunks)) } catch { } res({ ok: s.statusCode < 400, j, ms }) });
    });
    r.on('timeout', () => { r.destroy(new Error('timeout')) }); r.on('error', e => { bump(name, e.message.slice(0, 40)); add(name, performance.now() - t0); res({ ok: false }) });
    if (data) r.write(data); r.end();
  });
}
// a person opening the campaign page, in the order the browser does it
async function visit() {
  const a = ip(), t0 = performance.now(), base = `/c/${cfg.slug}`;
  const r1 = await req('page', 'GET', base, { ipa: a });
  await Promise.all([req('logo', 'GET', '/logo.svg', { ipa: a }), req('a11y', 'GET', '/a11y.js', { ipa: a }), req('api', 'GET', `/api/c/${cfg.slug}`, { ipa: a })]);
  await Promise.all([req('realtry', 'GET', `/api/c/${cfg.slug}/realtry`, { ipa: a }), req('likes', 'POST', `/api/c/${cfg.slug}/likes`, { ipa: a, body: { vid: 'ab12cd34ef56ab12', ids: [1, 2, 3] } })]);
  add('VISIT', performance.now() - t0);
  return r1.ok;
}
// live viewers: each holds the stream open and counts donation events; sent times are looked up to measure delivery
const sent = new Map(); let viewersUp = 0, viewersFail = 0, viewersDropped = 0; const viewerSockets = []; const got = [];
function viewer(i) {
  return new Promise(res => {
    const a = ip(); const r = http.request({ host: cfg.host, port: cfg.port, agent: false, path: `/api/c/${cfg.slug}/stream`, headers: { 'x-forwarded-for': a, accept: 'text/event-stream' } }, s => {
      if (s.statusCode !== 200) { viewersFail++; bump('stream', 'http' + s.statusCode); s.resume(); return res() }
      viewersUp++; got[i] = 0; let buf = '';
      s.setEncoding('utf8'); s.on('data', d => {
        buf += d; let k; while ((k = buf.indexOf('\n\n')) >= 0) { const ev = buf.slice(0, k); buf = buf.slice(k + 2);
          if (ev.startsWith('event: donation')) { got[i]++; const m = ev.match(/LT#(\d+)/); if (m && i < 300 && sent.has(+m[1])) add('DELIVERY', performance.now() - sent.get(+m[1])) } }
      });
      s.on('close', () => { viewersDropped++ }); res();
    });
    r.on('error', e => { viewersFail++; bump('stream', e.message.slice(0, 40)); res() }); r.end(); viewerSockets.push(r);
  });
}
// a donor: creates the gift, then pays on the test page; the time from the start of the gift to each viewer's screen is the delivery time
let dn = 0, donOk = 0, donFail = 0;
async function donate() {
  const n = ++dn, a = ip(), t0 = performance.now();
  const r = await req('donate', 'POST', `/api/c/${cfg.slug}/donate`, { ipa: a, body: { amount: [18, 36, 100, 180, 360][n % 5], name: `תורם LT#${n}`, phone: '0501234567', method: 'card' } });
  if (!r.ok || !r.j?.token) { donFail++; return }
  sent.set(n, t0);
  const p = await req('pay', 'POST', `/pay/test/${r.j.token}`, { ipa: a, body: {} });
  if (p.ok) { donOk++; add('GIFT', performance.now() - t0) } else donFail++;
}
// the server's CPU and memory, read from /proc every second
const samples = []; let lastCpu = null;
function sample() { if (!cfg.pid) return; try { const st = fs.readFileSync(`/proc/${cfg.pid}/stat`, 'utf8').split(') ')[1].split(' '); const cpu = (+st[11] + +st[12]) / 100, rss = +fs.readFileSync(`/proc/${cfg.pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/)[1] / 1024; const t = performance.now() / 1000; if (lastCpu) samples.push({ cpu: (cpu - lastCpu.cpu) / (t - lastCpu.t), rss }); lastCpu = { cpu, t } } catch { } }
const pct = (a, p) => { if (!a?.length) return null; const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(1) };
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const T0 = performance.now(), smp = setInterval(sample, 1000); sample();
  if (cfg.viewers) { const per = cfg.viewers / cfg.viewersOver; for (let i = 0; i < cfg.viewers; i++) { viewer(i); if (i % Math.max(1, Math.round(per / 20)) === 0) await sleep(50) } await sleep(3000) }
  const jobs = [];
  if (cfg.arrivals) jobs.push((async () => { const { n, over } = cfg.arrivals, gap = over * 1000 / n, ps = []; const st = performance.now(); for (let i = 0; i < n; i++) { const due = st + i * gap; const w = due - performance.now(); if (w > 1) await sleep(w); ps.push(visit()) } await Promise.all(ps) })());
  if (cfg.donations) jobs.push((async () => { const { rate, for: secs } = cfg.donations, total = rate * secs, gap = 1000 / rate, ps = []; const st = performance.now(); for (let i = 0; i < total; i++) { const due = st + i * gap; const w = due - performance.now(); if (w > 1) await sleep(w); ps.push(donate()) } await Promise.all(ps) })());
  await Promise.all(jobs); if (cfg.hold) await sleep(cfg.hold * 1000); await sleep(4000);
  clearInterval(smp);
  const secs = (performance.now() - T0) / 1000, out = { tag: cfg.tag, cfg, secs: +secs.toFixed(1), viewers: { asked: cfg.viewers, up: viewersUp, fail: viewersFail, dropped: viewersDropped }, donations: { asked: cfg.donations ? cfg.donations.rate * cfg.donations.for : 0, ok: donOk, fail: donFail }, lat: {}, errors: err, server: samples.length ? { cpuMax: +Math.max(...samples.map(s => s.cpu)).toFixed(2), cpuAvg: +(samples.reduce((a, s) => a + s.cpu, 0) / samples.length).toFixed(2), rssMaxMB: Math.round(Math.max(...samples.map(s => s.rss))) } : null };
  for (const [k, a] of Object.entries(lat)) { const step = Math.max(1, Math.ceil(a.length / 20000)); out.lat[k] = a.filter((_, i) => i % step === 0).map(v => Math.round(v * 10) / 10); }
  if (cfg.viewers) { const live = got.filter(x => x !== undefined); out.got = { n: live.length, min: live.length ? Math.min(...live) : 0 } }
  process.stdout.write(JSON.stringify(out)); for (const r of viewerSockets) r.destroy(); process.exit(0);
})();
