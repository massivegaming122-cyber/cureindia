// Vercel serverless function: keeps your Gemini API key on the server.
const hits = new Map(); // best-effort per-instance rate limit
const BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
const SYSTEM = 'You analyse medical documents for patients. Reply with ONLY one valid JSON object and nothing else: no markdown fences, no commentary.';

async function callGemini(model, key, parts) {
  return fetch(`${BASE}${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [{ role: 'user', parts }],
      generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 8192, temperature: 0.3 },
    }),
  });
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });

  const key = process.env.GEMINI_API_KEY;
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
  const parts = [...imgs.map((data) => ({ inlineData: { mimeType: 'image/jpeg', data } })), { text: prompt }];

  try {
    const primary = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    const fallback = process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.8-flash';
    let r = await callGemini(primary, key, parts);
    // If the primary model isn't available on this API/key, try the fallback once.
    if ((r.status === 404 || r.status === 503) && fallback && fallback !== primary) {
      console.error('Primary model failed', r.status, await r.text());
      r = await callGemini(fallback, key, parts);
    }
    if (!r.ok) {
      console.error('Gemini error', r.status, await r.text());
      return res.status(502).json({ error: r.status === 429 ? 'rate_limited' : 'upstream_error' });
    }
    const data = await r.json();
    if (data.promptFeedback && data.promptFeedback.blockReason) return res.status(422).json({ error: 'blocked' });
    const cand = (data.candidates || [])[0];
    const text = ((cand && cand.content && cand.content.parts) || [])
      .filter((p) => typeof p.text === 'string' && !p.thought)
      .map((p) => p.text)
      .join('');
    const a = text.indexOf('{'), b = text.lastIndexOf('}');
    if (a < 0 || b < a) return res.status(502).json({ error: 'bad_model_output' });
    return res.status(200).json({ result: JSON.parse(text.slice(a, b + 1)) });
  } catch (e) {
    console.error(e);
    return res.status(502).json({ error: 'upstream_error' });
  }
};
