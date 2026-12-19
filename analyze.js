// Vercel serverless function: keeps your Anthropic API key on the server.
const hits = new Map(); // best-effort per-instance rate limit

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });

  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return res.status(500).json({ error: 'server_not_configured' });

  // Optional shared access code (set ACCESS_CODE in Vercel to enable)
  if (process.env.ACCESS_CODE && req.headers['x-access-code'] !== process.env.ACCESS_CODE) {
    return res.status(401).json({ error: 'access_code_required' });
  }

  // Simple rate limit per IP (default 8 analyses / hour)
  const ip = String(req.headers['x-forwarded-for'] || 'unknown').split(',')[0].trim();
  const now = Date.now();
  const limit = Number(process.env.RATE_LIMIT_PER_HOUR) || 8;
  const recent = (hits.get(ip) || []).filter((t) => now - t < 3600 * 1000);
  if (recent.length >= limit) return res.status(429).json({ error: 'rate_limited' });
  recent.push(now);
  hits.set(ip, recent);

  const { prompt, images } = req.body || {};
  if (typeof prompt !== 'string' || !prompt || prompt.length > 150000) {
    return res.status(400).json({ error: 'bad_request' });
  }
  const imgs = Array.isArray(images) ? images.slice(0, 6).filter((d) => typeof d === 'string' && d.length < 2.5e6) : [];

  const content = [
    ...imgs.map((data) => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } })),
    { type: 'text', text: prompt },
  ];

  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
        max_tokens: 6000,
        system: 'You analyse medical documents for patients. Reply with ONLY one valid JSON object and nothing else: no markdown fences, no commentary.',
        messages: [{ role: 'user', content }],
      }),
    });
    if (!r.ok) {
      console.error('Anthropic error', r.status, await r.text());
      return res.status(502).json({ error: r.status === 429 ? 'rate_limited' : 'upstream_error' });
    }
    const data = await r.json();
    const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    const a = text.indexOf('{'), b = text.lastIndexOf('}');
    if (a < 0 || b < a) return res.status(502).json({ error: 'bad_model_output' });
    return res.status(200).json({ result: JSON.parse(text.slice(a, b + 1)) });
  } catch (e) {
    console.error(e);
    return res.status(502).json({ error: 'upstream_error' });
  }
};
