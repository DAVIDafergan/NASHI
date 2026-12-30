/* GiveIL – donation form on any website.
   <script src="https://giveil.com/embed.js" data-campaign="SLUG" async></script>
   Options: data-mode="button" (a button that opens the form), data-text, data-color,
   data-amount, data-team, data-lang, data-params ("ref=123&src=mail": kept on each donation, for the API). */
(function () {
  var s = document.currentScript; if (!s) return;
  var slug = s.getAttribute('data-campaign'); if (!slug) return;
  var base; try { base = new URL(s.src).origin; } catch (e) { return; }
  var A = function (k) { return s.getAttribute('data-' + k) || ''; };
  var mode = A('mode') === 'button' ? 'button' : 'form';
  var id = 'gx' + Math.random().toString(36).slice(2, 9);
  var url = base + '/c/' + encodeURIComponent(slug) + (A('team') ? '/' + encodeURIComponent(A('team')) : '') + '?embed=1&eid=' + id
    + (A('lang') ? '&lang=' + encodeURIComponent(A('lang')) : '') + (+A('amount') > 0 ? '&amount=' + (+A('amount')) : '') + linkParams();
  // the site's own tracking goes with the donation: data-params="ref=123&src=mail", and the page's utm_* / ref / gclid / fbclid
  function linkParams() {
    var out = [], seen = {}, add = function (k, v) { if (seen[k] || out.length >= 20 || !/^[A-Za-z0-9_.\-]{1,40}$/.test(k) || /^(embed|eid|pop|lang|amount)$/i.test(k)) return; seen[k] = 1; out.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v).slice(0, 200))); };
    try { new URLSearchParams(A('params')).forEach(function (v, k) { add(k, v); }); } catch (e) { }
    try { new URLSearchParams(location.search).forEach(function (v, k) { if (/^(utm_[a-z]+|ref|src|source|cid|gclid|fbclid)$/i.test(k)) add(k, v); }); } catch (e) { }
    return out.length ? '&' + out.join('&') : '';
  }
  var frame = null;
  function mk(pop) {
    var f = document.createElement('iframe');
    f.src = url + (pop ? '&pop=1' : '');f.title = 'טופס תרומה'; f.allow = 'payment'; f.setAttribute('data-gx', id);
    f.style.cssText = 'display:block;width:100%;max-width:600px;height:620px;border:0;margin:0 auto;background:transparent;transition:height .2s';
    return f;
  }
  addEventListener('message', function (e) {
    if (e.origin !== base || !frame) return; var d = e.data || {}; if (d.gx !== id) return;
    if (d.h > 0) frame.style.height = Math.ceil(d.h) + 'px';
    if (d.top) { var r = frame.getBoundingClientRect(); if (r.top < 0 || r.top > innerHeight * 0.6) frame.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
  });
  if (mode === 'form') { frame = mk(); s.parentNode.insertBefore(frame, s.nextSibling); return; }

  var color = /^#[0-9a-f]{3,8}$/i.test(A('color')) ? A('color') : '#7c5cff';
  var b = document.createElement('button'); b.type = 'button'; b.textContent = A('text') || 'תרמו עכשיו';
  b.style.cssText = 'font:700 17px/1 Heebo,Arial,sans-serif;background:' + color + ';color:#fff;border:0;border-radius:999px;padding:16px 34px;cursor:pointer;box-shadow:0 10px 24px -10px ' + color;
  s.parentNode.insertBefore(b, s.nextSibling);
  var ov = null;
  function close() { if (!ov) return; ov.remove(); ov = null; frame = null; document.documentElement.style.overflow = ''; }
  b.onclick = function () {
    if (ov) return;
    ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:rgba(10,10,18,.55);overflow:auto;padding:24px 12px;-webkit-overflow-scrolling:touch';
    var box = document.createElement('div'); box.style.cssText = 'position:relative;max-width:600px;margin:0 auto';
    var x = document.createElement('button'); x.type = 'button'; x.setAttribute('aria-label', 'סגירה'); x.textContent = '✕';
    x.style.cssText = 'position:absolute;top:10px;left:10px;z-index:2;width:38px;height:38px;border-radius:50%;border:0;background:#f5f4f1;color:#1c1917;font-size:18px;cursor:pointer';
    frame = mk(1); frame.style.borderRadius = '22px';
    box.appendChild(x); box.appendChild(frame); ov.appendChild(box); document.body.appendChild(ov);
    document.documentElement.style.overflow = 'hidden';
    x.onclick = close; ov.onclick = function (e) { if (e.target === ov) close(); };
    addEventListener('keydown', function k(e) { if (e.key === 'Escape') { close(); removeEventListener('keydown', k); } });
    x.focus();
  };
})();
