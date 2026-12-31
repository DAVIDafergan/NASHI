// Fonts from our own address.
// The pages used to load their fonts from Google's servers. Behind a content filter (NetFree, Etrog, Rimon and the like) an
// outside address can be blocked or slowed, and then a page waits for its fonts. Here the server fetches a font once, keeps
// it on the disk and serves it as its own file, so a page needs no address but ours.
// /fonts/css2?family=...   the same query Google's css2 takes; the stylesheet comes back pointing at /fonts/f/...
// /fonts/f/<name>          the font file itself
// If Google cannot be reached when a font is first asked for, the browser is sent to Google's address, as before.
const fs = require('fs'), path = require('path'), crypto = require('crypto');

module.exports = (app, DATA_DIR) => {
  const DIR = path.join(DATA_DIR, 'fonts'); fs.mkdirSync(DIR, { recursive: true });
  // a current browser's name, so Google answers with woff2 files split by script (Hebrew apart from Latin)
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
  const mapFile = path.join(DIR, 'map.json'); let MAP = {}; try { MAP = JSON.parse(fs.readFileSync(mapFile, 'utf8')) || {}; } catch { }
  const CSS = new Map(), pending = new Map();
  const key = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 20);
  const once = (k, job) => { let p = pending.get(k); if (!p) { p = job().finally(() => pending.delete(k)); pending.set(k, p); } return p; };

  async function css(q) {
    const k = key(q), file = path.join(DIR, k + '.css'); if (CSS.has(k)) return CSS.get(k);
    try { const t = fs.readFileSync(file, 'utf8'); CSS.set(k, t); return t; } catch { }
    return once('css:' + k, async () => {
      const r = await fetch('https://fonts.googleapis.com/css2?' + q, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error('fonts css ' + r.status);
      let changed = false;
      const t = (await r.text()).replace(/url\((https:\/\/fonts\.gstatic\.com\/[^)\s'"]+)\)/g, (m, u) => {
        const ext = (u.match(/\.(woff2|woff|ttf)$/) || [])[1] || 'woff2', n = key(u) + '.' + ext;
        if (MAP[n] !== u) { MAP[n] = u; changed = true; } return `url(/fonts/f/${n})`; });
      if (/fonts\.gstatic\.com/.test(t) || !/@font-face/.test(t)) throw new Error('fonts css: unexpected answer');
      if (changed) fs.writeFileSync(mapFile, JSON.stringify(MAP)); fs.writeFileSync(file, t); CSS.set(k, t); return t;
    });
  }
  const fontFile = n => once('f:' + n, async () => {
    const f = path.join(DIR, n); if (fs.existsSync(f)) return f;
    const r = await fetch(MAP[n], { signal: AbortSignal.timeout(10000) }); if (!r.ok) throw new Error('font ' + r.status);
    const b = Buffer.from(await r.arrayBuffer()); if (b.length < 200) throw new Error('font: empty');
    fs.writeFileSync(f + '.tmp', b); fs.renameSync(f + '.tmp', f); return f;
  });

  app.get('/fonts/css2', async (req, res) => {
    const q = (req.originalUrl.split('?')[1] || '');
    if (!q || q.length > 1500 || !/^[\w%+:;@,.=&-]+$/.test(q) || !/(^|&)family=/.test(q)) return res.status(400).end();
    try { const t = await css(q); res.set({ 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'public, max-age=86400' }).send(t); }
    catch (e) { console.error(e.message); res.redirect(302, 'https://fonts.googleapis.com/css2?' + q); }
  });
  app.get('/fonts/f/:n', async (req, res) => {
    const n = req.params.n; if (!/^[0-9a-f]{20}\.(woff2|woff|ttf)$/.test(n) || !MAP[n]) return res.status(404).end();
    try { const f = await fontFile(n);
      res.set({ 'Content-Type': n.endsWith('.woff2') ? 'font/woff2' : n.endsWith('.woff') ? 'font/woff' : 'font/ttf', 'Cache-Control': 'public, max-age=31536000, immutable', 'Access-Control-Allow-Origin': '*' });
      fs.createReadStream(f).on('error', () => { try { res.status(500).end(); } catch { } }).pipe(res); }
    catch (e) { console.error(e.message); res.redirect(302, MAP[n]); }
  });
  // Stock photos (Unsplash) a page shows, for the same reason: /ximg/u/<path>?<query> is the picture at
  // images.unsplash.com/<path>?<query>, fetched once and kept. Only that one host, only pictures, at most 8MB.
  const IMG = path.join(DATA_DIR, 'ximg'); fs.mkdirSync(IMG, { recursive: true });
  app.get(/^\/ximg\/u\/([\w.\-/]{1,200})$/, async (req, res) => {
    const p = req.params[0], q = (req.originalUrl.split('?')[1] || ''); if (p.includes('..') || q.length > 300 || (q && !/^[\w%+,.=&-]+$/.test(q))) return res.status(400).end();
    const src = 'https://images.unsplash.com/' + p + (q ? '?' + q : ''), k = key(src), f = path.join(IMG, k), meta = f + '.type';
    try {
      await once('img:' + k, async () => { if (fs.existsSync(f) && fs.existsSync(meta)) return;
        const r = await fetch(src, { signal: AbortSignal.timeout(12000) }); const type = (r.headers.get('content-type') || '').split(';')[0];
        if (!r.ok || !/^image\/(jpeg|png|webp|avif)$/.test(type)) throw new Error('ximg ' + r.status + ' ' + type);
        const b = Buffer.from(await r.arrayBuffer()); if (b.length > 8e6) throw new Error('ximg: too large');
        fs.writeFileSync(f + '.tmp', b); fs.renameSync(f + '.tmp', f); fs.writeFileSync(meta, type); });
      res.set({ 'Content-Type': fs.readFileSync(meta, 'utf8'), 'Cache-Control': 'public, max-age=2592000', 'X-Content-Type-Options': 'nosniff' });
      fs.createReadStream(f).on('error', () => { try { res.status(500).end(); } catch { } }).pipe(res); }
    catch (e) { console.error(e.message); res.redirect(302, src); }
  });
  // the fonts every campaign page uses are fetched at start, files included, so the first donor does not wait for them
  const warm = async qs => { for (const q of qs) { try { const t = await css(q); for (const m of t.matchAll(/\/fonts\/f\/([0-9a-f]{20}\.\w+)/g)) await fontFile(m[1]).catch(() => { }); } catch { } } };
  return { warm };
};
