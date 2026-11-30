export default async function handler(req, res) {
  const { url } = req.query;
  if (!url) return res.status(400).send('Missing stream URL');

  try {
    const response = await fetch(url, {
      headers: {
        'User-Agent': 'VLC/3.0.18 LibVLC/3.0.18',
        'Accept': '*/*'
      }
    });

    const contentType = response.headers.get('content-type') || 'application/vnd.apple.mpegurl';
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', contentType);

    if (!response.ok) {
      return res.status(response.status).send('Upstream stream error');
    }

    const arrayBuffer = await response.arrayBuffer();
    res.status(200).send(Buffer.from(arrayBuffer));
  } catch (err) {
    res.status(502).send('Stream proxy failed');
  }
}
