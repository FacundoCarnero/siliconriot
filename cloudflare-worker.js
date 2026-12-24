// ─────────────────────────────────────────────────────────────
// Silicon Riot — Verification Email + Visitor Counter Worker
//
// Routes:
//   POST  /         Send a verification email via Resend.
//                   Body: { to, docId, firstName, displayName,
//                   message }. The Worker builds the HTML and the
//                   link itself; callers can never supply either.
//                   The editable template is read from Firestore
//                   (site_config/public.mailTemplate).
//   GET   /visit    Increment the global visitor counter once per
//                   browser session. Strongly consistent: backed by
//                   a Durable Object that persists the count.
//   GET   /visits   Return the current visitor count (admin only).
//
// Secrets (Settings → Variables and Secrets):
//   RESEND_API_KEY  → re_xxxx (your Resend API key)
//   VERIFY_SECRET   → long random string. Must be identical to the
//                     verifySecret field of site_config/general in
//                     Firestore, which firestore.rules reads.
//
// Deploy: `wrangler deploy` (see wrangler.toml for the Durable
// Object binding and migration). Requires a Cloudflare login.
// ─────────────────────────────────────────────────────────────

const SITE_URL = 'https://silicon-riot.com';
const ALLOWED_ORIGINS = new Set([SITE_URL, 'https://www.silicon-riot.com']);
const TEMPLATE_URL =
  'https://firestore.googleapis.com/v1/projects/siliconriot-ae86e/databases/(default)/documents/site_config/public?mask.fieldPaths=mailTemplate';

// Email sending limits.
const HOUR_MS = 60 * 60 * 1000;
const MAX_PER_IP = { limit: 5, windowMs: HOUR_MS };
const MAX_PER_RECIPIENT = { limit: 3, windowMs: 24 * HOUR_MS };

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json',
};

// One-time starting value for the existing site's historical visits.
const INITIAL_VISITOR_COUNT = 203;
const VISITOR_BASELINE_VERSION = 'historical-203-v1';

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: CORS_HEADERS });
}

// ─── Durable Object: global visitor counter ──────────────────
// A single instance (idFromName('global')) owns the counter for the
// whole site. Storage transactions serialize concurrent requests, so
// the increment is atomic and the count survives restarts.
export class VisitCounter {
  constructor(state) {
    this.state = state;
  }

  async ensureInitialized() {
    if (await this.state.storage.get('baselineVersion') === VISITOR_BASELINE_VERSION) return;
    await this.state.storage.put('count', INITIAL_VISITOR_COUNT);
    await this.state.storage.put('baselineVersion', VISITOR_BASELINE_VERSION);
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname.endsWith('/increment')) {
      await this.ensureInitialized();
      const { count } = await this.state.storage.transaction(async (txn) => {
        const current = (await txn.get('count')) || 0;
        const next = current + 1;
        await txn.put('count', next);
        return { count: next };
      });
      return json({ count });
    }

    if (url.pathname.endsWith('/value')) {
      await this.ensureInitialized();
      const count = (await this.state.storage.get('count')) || 0;
      return json({ count });
    }

    return json({ error: 'Not found' }, 404);
  }
}

// ─── Durable Object: email rate limiter ──────────────────────
// One instance per IP and per recipient. Fixed window; the alarm
// wipes the storage when the window ends.
export class SendLimiter {
  constructor(state) {
    this.state = state;
  }

  async fetch(request) {
    const { limit, windowMs } = await request.json();
    const now = Date.now();
    const saved = await this.state.storage.get('window');
    const current = saved && saved.resetAt > now ? saved : { count: 0, resetAt: now + windowMs };
    if (current.count >= limit) return json({ allowed: false });
    current.count += 1;
    await this.state.storage.put('window', current);
    await this.state.storage.setAlarm(current.resetAt);
    return json({ allowed: true });
  }

  async alarm() {
    await this.state.storage.deleteAll();
  }
}

async function underLimit(env, key, rule) {
  const stub = env.SEND_LIMITER.get(env.SEND_LIMITER.idFromName(key));
  const res = await stub.fetch('https://durable-object/hit', {
    method: 'POST',
    body: JSON.stringify(rule),
  });
  return (await res.json()).allowed === true;
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

const DEFAULT_TEMPLATE = `
  <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;padding:0;background:#0a0a0a;color:#e5e5e5;border:1px solid #2a2a2a;border-radius:12px;overflow:hidden;text-align:center;">
    <div style="background:linear-gradient(135deg,#1a1a1a,#0a0a0a);padding:28px;border-bottom:1px solid #d4a843;">
      <img src="https://silicon-riot.com/assets/Silicon%20Riot%20Dorado.png" alt="SILICON RIOT" style="max-width:180px;display:block;margin:0 auto;" />
    </div>
    <div style="padding:32px;">
      <h2 style="color:#f0ede8;margin:0 0 14px;">Hi {{name}},</h2>
      <p style="color:#b8b5ae;line-height:1.7;margin:0 0 22px;">Confirm your dedication by clicking the button below:</p>
      <a href="{{verifyUrl}}" style="display:inline-block;padding:14px 36px;background:#d4a843;color:#0a0a0a;text-decoration:none;font-weight:bold;border-radius:6px;letter-spacing:2px;font-size:13px;text-transform:uppercase;">Confirm Dedication</a>
      <p style="font-size:12px;color:#777;margin:22px 0 0;">If this was not you, ignore this email.</p>
    </div>
  </div>
`;

// Only the admin can write this document, so its HTML is trusted.
async function loadTemplate() {
  try {
    const res = await fetch(TEMPLATE_URL, { cf: { cacheTtl: 300, cacheEverything: true } });
    if (!res.ok) return DEFAULT_TEMPLATE;
    const template = (await res.json()).fields?.mailTemplate?.stringValue || '';
    return template.includes('{{verifyUrl}}') ? template : DEFAULT_TEMPLATE;
  } catch {
    return DEFAULT_TEMPLATE;
  }
}

function isText(value, max) {
  return typeof value === 'string' && value.length <= max;
}

export default {
  async fetch(request, env) {
    // Preflight CORS
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // Foreign origins are rejected. Sending email also requires the
    // header to be present. Scripts can forge it, so the real limits
    // are the fixed email content and the rate limiter below.
    const origin = request.headers.get('Origin') || '';
    if ((origin || request.method === 'POST') && !ALLOWED_ORIGINS.has(origin)) {
      return json({ error: 'Forbidden origin' }, 403);
    }

    const url = new URL(request.url);

    // GET /visit — increment the global visitor counter.
    if (request.method === 'GET' && url.pathname === '/visit') {
      const id = env.VISIT_COUNTER.idFromName('global');
      return env.VISIT_COUNTER.get(id).fetch('https://durable-object/increment');
    }

    // GET /visits — return the current count for the admin dashboard.
    if (request.method === 'GET' && (url.pathname === '/visitor-count' || url.pathname === '/visits')) {
      const id = env.VISIT_COUNTER.idFromName('global');
      return env.VISIT_COUNTER.get(id).fetch('https://durable-object/value');
    }

    // ── Email verification (POST /) ──
    if (request.method !== 'POST') {
      return json({ error: 'Method not allowed' }, 405);
    }

    if (!env.VERIFY_SECRET || !env.RESEND_API_KEY) {
      console.error('Missing VERIFY_SECRET or RESEND_API_KEY');
      return json({ error: 'Email is not configured' }, 500);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Invalid JSON' }, 400);
    }

    const { to, docId, firstName, displayName, message } = body || {};
    if (!isText(to, 254) || !/^[^\s@:,;<>"]+@[^\s@:,;<>"]+\.[^\s@:,;<>"]+$/.test(to) || to !== to.toLowerCase()) {
      return json({ error: 'Invalid email' }, 400);
    }
    if (typeof docId !== 'string' || !/^[A-Za-z0-9]{20}$/.test(docId)) {
      return json({ error: 'Invalid docId' }, 400);
    }
    if (!isText(firstName, 20) || !isText(displayName, 40) || !displayName || !isText(message, 200)) {
      return json({ error: 'Invalid fields' }, 400);
    }

    try {
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      if (!(await underLimit(env, 'ip:' + ip, MAX_PER_IP))
        || !(await underLimit(env, 'to:' + to, MAX_PER_RECIPIENT))) {
        return json({ error: 'Too many requests' }, 429);
      }

      // Proof that this address received the email. It is never returned
      // to the caller, and firestore.rules recomputes it to verify.
      const token = await sha256Hex(`${docId}:${to}:${env.VERIFY_SECRET}`);
      const verifyUrl = SITE_URL + '/verify.html?id=' + docId +
        '&token=' + token +
        '&name=' + encodeURIComponent(displayName) +
        '&msg=' + encodeURIComponent(message);

      // Letters, numbers, spaces, ' and - only: no links or markup.
      const safeName = firstName.replace(/[^\p{L}\p{M}\p{N} '’-]/gu, '').trim() || 'there';
      const html = (await loadTemplate())
        .replaceAll('{{name}}', () => escapeHtml(safeName))
        .replaceAll('{{verifyUrl}}', () => escapeHtml(verifyUrl));

      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: 'Silicon Riot <noreply@silicon-riot.com>',
          to: [to],
          subject: 'Confirm your dedication on Silicon Riot',
          html,
        }),
      });

      if (!res.ok) {
        console.error('Resend error', res.status, await res.text().catch(() => ''));
        return json({ ok: false, error: 'Could not send email' }, 502);
      }
      return json({ ok: true });
    } catch (err) {
      console.error('Send failed', err);
      return json({ ok: false, error: 'Internal error' }, 500);
    }
  },
};
