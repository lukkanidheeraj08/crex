// Secure AI proxy for the TripAdvisor site.
// The Google Gemini API key is read from an environment variable on the server and is never sent to browsers.
// Uses only Node's built-in modules (Node 18+ provides fetch), so there is nothing extra to install.

import http from 'node:http';

const PORT = process.env.PORT || 10000;
const API_KEY = process.env.GEMINI_API_KEY || '';
const MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'http://localhost:5173')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const RATE_LIMIT_PER_MINUTE = Number(process.env.RATE_LIMIT_PER_MINUTE || 10);
const WINDOW_MS = 60_000;
const MAX_BODY_BYTES = 20_000;
const MAX_MESSAGES = 20;
const MAX_CHARS = 2000;

const SYSTEM_PROMPT =
  'You are the CREX cricket assistant. Answer questions about cricket rules, formats (Test, ODI, T20), ' +
  'teams, players, tournaments and how the CREX site works. Keep answers short and clear. ' +
  'The scores, players and stats on this site are simulated sample data, so never present them as real or live results. ' +
  'If asked about live scores or today’s results, say you cannot see live data.';

// Simple in-memory rate limit per client IP. It resets when the server restarts.
const hits = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [ip, times] of hits) {
    const fresh = times.filter((t) => now - t < WINDOW_MS);
    if (fresh.length) hits.set(ip, fresh);
    else hits.delete(ip);
  }
}, WINDOW_MS).unref();

function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= RATE_LIMIT_PER_MINUTE) {
    hits.set(ip, recent);
    return true;
  }
  recent.push(now);
  hits.set(ip, recent);
  return false;
}

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.socket.remoteAddress || 'unknown';
}

function originAllowed(origin) {
  return ALLOWED_ORIGINS.includes('*') || ALLOWED_ORIGINS.includes(origin);
}

function corsHeaders(origin) {
  const headers = {
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '600',
  };
  if (originAllowed(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function send(res, status, body, origin) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...corsHeaders(origin) });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('too_large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(Object.assign(new Error('bad_json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function validMessages(list) {
  return (
    Array.isArray(list) &&
    list.length > 0 &&
    list.length <= MAX_MESSAGES &&
    list.every(
      (m) =>
        m &&
        (m.role === 'user' || m.role === 'assistant') &&
        typeof m.content === 'string' &&
        m.content.trim().length > 0 &&
        m.content.length <= MAX_CHARS
    )
  );
}

// The conversation must start with a user message. Keep the last 12 messages,
// then drop any leading assistant messages (for example, a saved demo reply).
// Gemini calls the assistant role "model".
function conversationFor(list) {
  const recent = list.slice(-12).map(({ role, content }) => ({ role, content }));
  while (recent.length && recent[0].role !== 'user') recent.shift();
  return recent.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || '';
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(origin));
    res.end();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/health') {
    send(res, 200, { ok: true, aiConfigured: Boolean(API_KEY) }, origin);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/chat') {
    if (!originAllowed(origin)) return send(res, 403, { error: 'This website is not allowed to use the AI service.' }, origin);
    if (!API_KEY) return send(res, 503, { error: 'AI is not configured on the server yet.' }, origin);
    if (rateLimited(clientIp(req))) {
      return send(res, 429, { error: 'Too many messages. Please wait a minute and try again.' }, origin);
    }

    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return send(res, err.status || 400, { error: 'Invalid request.' }, origin);
    }
    if (!validMessages(body.messages)) {
      return send(res, 400, { error: 'Messages must be a short list of user and assistant text.' }, origin);
    }

    const contents = conversationFor(body.messages);
    if (contents.length === 0) {
      return send(res, 400, { error: 'Messages must include a user message.' }, origin);
    }

    try {
      // Gemini sometimes returns 429 or 503 when busy. Retry a few times with a short wait.
      const payload = JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents,
        generationConfig: { maxOutputTokens: 600, temperature: 0.7 },
      });
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}:generateContent`;
      let upstream;
      // Keep waits short so visitors are not left waiting. The site falls back to demo answers if this fails.
      for (let attempt = 1; attempt <= 2; attempt++) {
        upstream = await fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': API_KEY },
          body: payload,
          signal: AbortSignal.timeout(20000),
        });
        if (upstream.status !== 429 && upstream.status !== 503) break;
        await new Promise((r) => setTimeout(r, 1000));
      }

      if (!upstream.ok) {
        // Log the status and Google's error message only. Never log the key or the request.
        const detail = await upstream.text().catch(() => '');
        console.error(`Gemini returned ${upstream.status}: ${detail.slice(0, 500)}`);
        const message =
          upstream.status === 400 || upstream.status === 403
            ? 'The server key was rejected. Check GEMINI_API_KEY in Render.'
            : upstream.status === 429
              ? 'The AI service is busy. Try again shortly.'
              : 'The AI service returned an error.';
        return send(res, upstream.status === 429 ? 429 : 502, { error: message }, origin);
      }

      const data = await upstream.json();
      const reply = (data.candidates?.[0]?.content?.parts || [])
        .map((p) => p.text || '')
        .join('')
        .trim();
      return send(res, 200, { reply }, origin);
    } catch (err) {
      console.error('Upstream request failed:', err.name);
      return send(res, 502, { error: 'Could not reach the AI service.' }, origin);
    }
  }

  send(res, 404, { error: 'Not found.' }, origin);
});

server.listen(PORT, () => {
  console.log(`TripAdvisor API listening on port ${PORT}`);
  if (!API_KEY) console.warn('Warning: GEMINI_API_KEY is not set. /api/chat will return 503.');
});
