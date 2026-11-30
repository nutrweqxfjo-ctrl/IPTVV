import { Readable } from 'node:stream';

// Allow long-running live streams (Vercel caps this by plan).
export const config = { maxDuration: 60 };

const VLC_UA = 'VLC/3.0.18 LibVLC/3.0.18';
const SMARTERS_UA = 'IPTVSmartersPro/1.1.1 (Linux; Android 12)';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// Different servers accept different header sets; try them in order on 401/403/406.
function headerVariants(url) {
  const p = new URL(url);
  const origin = `${p.protocol}//${p.host}`;
  return [
    { 'User-Agent': VLC_UA, Accept: '*/*' },
    { 'User-Agent': BROWSER_UA, Accept: '*/*', Referer: origin + '/', Origin: origin },
    { 'User-Agent': SMARTERS_UA, Accept: '*/*' }
  ];
}

async function fetchUpstream(url, range, clientController) {
  let last = null;
  for (const base of headerVariants(url)) {
    const headers = { ...base };
    if (range) headers.Range = range;

    const controller = new AbortController();
    clientController.signal.addEventListener('abort', () => controller.abort(), { once: true });
    // Timeout applies only until headers arrive, so live streams are not cut.
    const timer = setTimeout(() => controller.abort(), 15000);

    try {
      const response = await fetch(url, { headers, redirect: 'follow', signal: controller.signal });
      clearTimeout(timer);
      if (response.ok || response.status === 206) return { response, controller };
      last = { response, controller };
      if (![401, 403, 406].includes(response.status)) return last;
      try { await response.body?.cancel(); } catch (_) {}
    } catch (err) {
      clearTimeout(timer);
      last = { error: err };
    }
  }
  return last;
}

function proxify(absUrl) {
  return '/api/stream?url=' + encodeURIComponent(absUrl);
}

function rewritePlaylist(text, baseUrl) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;

      // Tags carrying URIs (keys, init segments, alternate audio/subtitle playlists)
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_, uri) => {
          try {
            return 'URI="' + proxify(new URL(uri, baseUrl).toString()) + '"';
          } catch {
            return `URI="${uri}"`;
          }
        });
      }

      try {
        return proxify(new URL(trimmed, baseUrl).toString());
      } catch {
        return line;
      }
    })
    .join('\n');
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
  if (req.method === 'OPTIONS') return res.status(204).end();

  const { url } = req.query;
  if (!url) return res.status(400).send('Missing stream URL');

  let target;
  try {
    target = new URL(url);
  } catch {
    return res.status(400).send('Invalid URL');
  }
  if (!/^https?:$/.test(target.protocol)) return res.status(400).send('Only http/https allowed');

  const clientController = new AbortController();
  req.on('close', () => clientController.abort());

  const result = await fetchUpstream(target.toString(), req.headers.range, clientController);

  if (!result || result.error) {
    return res.status(502).send('Upstream unreachable: ' + (result?.error?.message || 'unknown'));
  }

  const { response } = result;
  if (!response.ok && response.status !== 206) {
    return res.status(response.status).send(`Upstream error: ${response.status}`);
  }

  const finalUrl = response.url || target.toString(); // after redirects: correct base for relative paths
  const contentType = response.headers.get('content-type') || 'application/octet-stream';
  const isPlaylist = /mpegurl/i.test(contentType) || /\.m3u8(\?|$)/i.test(finalUrl);

  if (isPlaylist) {
    const body = await response.text();
    if (/^\s*#EXTM3U/.test(body)) {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).send(rewritePlaylist(body, finalUrl));
    }
    res.setHeader('Content-Type', contentType);
    return res.status(200).send(body);
  }

  // Segments / raw streams: pipe straight through instead of buffering.
  res.statusCode = response.status;
  res.setHeader('Content-Type', contentType);
  const passthrough = ['content-range', 'accept-ranges'];
  if (!response.headers.get('content-encoding')) passthrough.push('content-length');
  for (const h of passthrough) {
    const v = response.headers.get(h);
    if (v) res.setHeader(h, v);
  }
  res.setHeader('Cache-Control', 'no-store');

  if (!response.body) return res.end();

  const stream = Readable.fromWeb(response.body);
  stream.on('error', () => res.end());
  res.on('close', () => {
    clientController.abort();
    stream.destroy();
  });
  stream.pipe(res);
}
