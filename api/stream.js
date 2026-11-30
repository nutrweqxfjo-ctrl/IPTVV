export default async function handler(req, res) {
  const { url } = req.query;
  if (!url) return res.status(400).send('Missing stream URL');

  try {
    const parsed = new URL(url);
    const response = await fetch(url, {
      headers: {
        'User-Agent': 'VLC/3.0.18 LibVLC/3.0.18',
        'Accept': '*/*',
        'Referer': `${parsed.protocol}//${parsed.host}/`,
        'Origin': `${parsed.protocol}//${parsed.host}`
      }
    });

    res.setHeader('Access-Control-Allow-Origin', '*');

    if (!response.ok) {
      return res.status(response.status).send(`Upstream error: ${response.status}`);
    }

    const contentType = response.headers.get('content-type') || 'application/octet-stream';
    const textOrBuffer = await response.arrayBuffer();

    // Rewrite relative segment URLs inside M3U8 playlists so they load properly
    if (contentType.includes('mpegurl') || url.includes('.m3u8')) {
      const playlistText = Buffer.from(textOrBuffer).toString('utf8');
      const rewritten = playlistText
        .split(/\r?\n/)
        .map(line => {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) return line;
          try {
            const absUrl = new URL(trimmed, url).toString();
            return '/api/stream?url=' + encodeURIComponent(absUrl);
          } catch {
            return line;
          }
        })
        .join('\n');

      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      return res.status(200).send(rewritten);
    }

    res.setHeader('Content-Type', contentType);
    return res.status(200).send(Buffer.from(textOrBuffer));
  } catch (err) {
    return res.status(502).send('Stream proxy failed');
  }
}
