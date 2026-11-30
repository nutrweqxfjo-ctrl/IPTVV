export default async function handler(req, res) {
  const { url } = req.query;
  if (!url) return res.status(400).json({ error: 'Missing URL' });

  try {
    const targetUrl = url.startsWith('http') ? url : `http://${url}`;
    const response = await fetch(targetUrl, {
      headers: {
        'User-Agent': 'IPTVSmartersPro/1.1.1 (Linux; Android 12)',
        'Accept': '*/*'
      }
    });
    const text = await response.text();
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.status(200).send(text);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch playlist' });
  }
}
