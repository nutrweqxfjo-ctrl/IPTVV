// api/stream.js — بروكسي البث (Vercel Edge)
// - يفتح روابط http من موقع https (حل Mixed Content)
// - يتجاوز منع CORS
// - يعيد كتابة روابط ملفات m3u8 بحيث تمر القطع (segments) والمفاتيح من نفس البروكسي
// Edge runtime: بدون cold start تقريباً، ويدعم البث المتدفق.

export const config = { runtime: 'edge' };

const UA = 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';

function cors(extra) {
  const h = new Headers(extra || {});
  h.set('Access-Control-Allow-Origin', '*');
  h.set('Access-Control-Allow-Headers', 'Range, Content-Type');
  h.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
  return h;
}

function isBlockedHost(host) {
  const h = host.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '[::1]' || h.startsWith('[fc') || h.startsWith('[fd') || h.startsWith('[fe80')) return true;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const a = +m[1], b = +m[2];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  return false;
}

function proxify(abs) {
  return '/api/stream?url=' + encodeURIComponent(abs);
}

function rewriteManifest(text, baseUrl) {
  const toAbs = (u) => { try { return new URL(u, baseUrl).toString(); } catch (e) { return u; } };
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.charAt(0) === '#') {
      return line.replace(/URI="([^"]+)"/g, (m, u) => 'URI="' + proxify(toAbs(u)) + '"');
    }
    return proxify(toAbs(t));
  }).join('\n');
}

function looksLikeManifestBytes(bytes) {
  let s = '';
  for (let i = 0; i < Math.min(bytes.length, 16); i++) s += String.fromCharCode(bytes[i]);
  return s.replace(/^\uFEFF|^\xEF\xBB\xBF/, '').trimStart().indexOf('#EXTM3U') === 0;
}

export default async function handler(req) {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors() });
  if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method not allowed', { status: 405, headers: cors() });

  const target = new URL(req.url).searchParams.get('url');
  let tu;
  try { tu = new URL(target); } catch (e) { return new Response('Bad url', { status: 400, headers: cors() }); }
  if (tu.protocol !== 'http:' && tu.protocol !== 'https:') return new Response('Bad protocol', { status: 400, headers: cors() });
  if (isBlockedHost(tu.hostname)) return new Response('Blocked', { status: 403, headers: cors() });

  const headers = new Headers({ 'User-Agent': UA, 'Accept': '*/*' });
  const range = req.headers.get('range');
  if (range) headers.set('Range', range);

  // مهلة الحصول على أول رد فقط (لا تقطع البث الجاري)
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  let up;
  try {
    up = await fetch(tu.toString(), { headers, redirect: 'follow', signal: ctrl.signal });
  } catch (e) {
    clearTimeout(timer);
    return new Response('Upstream error', { status: 502, headers: cors() });
  }
  clearTimeout(timer);

  if (!up.ok && up.status !== 206) {
    return new Response('Upstream ' + up.status, { status: up.status === 404 ? 404 : 502, headers: cors() });
  }

  const finalUrl = up.url || tu.toString();
  const ct = (up.headers.get('content-type') || '').toLowerCase();
  let pathAndQuery = '';
  try { const fu = new URL(finalUrl); pathAndQuery = fu.pathname + fu.search; } catch (e) {}
  const knownManifest = ct.indexOf('mpegurl') !== -1 || /\.m3u8(\?|$)/i.test(pathAndQuery);
  const clearlyMedia = /^(video|audio)\//.test(ct) && ct.indexOf('mpegurl') === -1;

  const manifestResponse = (text) => new Response(rewriteManifest(text, finalUrl), {
    status: 200,
    headers: cors({ 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' })
  });

  if (knownManifest) {
    return manifestResponse(await up.text());
  }

  if (!up.body) return new Response('', { status: up.status, headers: cors() });

  // رابط بدون امتداد واضح: افحص أول بايتات لمعرفة هل هو m3u8 أم بث مباشر
  const reader = up.body.getReader();
  let first;
  try { first = await reader.read(); } catch (e) { return new Response('Upstream read error', { status: 502, headers: cors() }); }
  if (first.done) return new Response('', { status: 200, headers: cors() });

  if (!clearlyMedia && looksLikeManifestBytes(first.value)) {
    const dec = new TextDecoder();
    let text = dec.decode(first.value, { stream: true });
    let total = first.value.length;
    while (total < 2 * 1024 * 1024) {
      const r = await reader.read();
      if (r.done) break;
      total += r.value.length;
      text += dec.decode(r.value, { stream: true });
    }
    return manifestResponse(text);
  }

  // بث/قطعة: مرّرها مباشرة كما هي (streaming)
  const body = new ReadableStream({
    start(controller) { controller.enqueue(first.value); },
    async pull(controller) {
      try {
        const r = await reader.read();
        if (r.done) controller.close(); else controller.enqueue(r.value);
      } catch (e) { controller.error(e); }
    },
    cancel() { try { reader.cancel(); } catch (e) {} }
  });

  const out = cors();
  out.set('Content-Type', ct || 'video/mp2t');
  const cl = up.headers.get('content-length');
  const cr = up.headers.get('content-range');
  if (cl) out.set('Content-Length', cl);
  if (cr) out.set('Content-Range', cr);
  out.set('Accept-Ranges', up.headers.get('accept-ranges') || 'none');
  // القطع المحدودة الحجم تُخزَّن لحظياً بالـ CDN فتخفف الحمل عند وجود عدة مشاهدين لنفس القناة
  out.set('Cache-Control', cl && clearlyMedia ? 'public, max-age=20, s-maxage=20' : 'no-store');
  return new Response(body, { status: up.status === 206 ? 206 : 200, headers: out });
}
