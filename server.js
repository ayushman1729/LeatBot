const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');
const { initStore, getStorageMode, readDb, writeDb, genId, genToken, hashPassword, verifyPassword } = require('./lib/store');
const { crawlWebsite, generateReply } = require('./lib/ai');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({
  limit: '2mb',
  verify: (req, res, buf) => {
    req.rawBody = buf.toString('utf8');
  }
}));

// ─── Production Security Headers ─────────────────────────────────────────────
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  next();
});

// ─── Lightweight Rate Limiter (Zero Extra Dependencies) ───────────────────────
function createRateLimiter({ windowMs, max, message }) {
  const hits = new Map();
  // Periodic cleanup every 5 minutes
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (now > entry.resetAt) hits.delete(key);
    }
  }, 5 * 60 * 1000).unref();

  return (req, res, next) => {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
    const now = Date.now();
    let entry = hits.get(ip);
    if (!entry || now > entry.resetAt) {
      entry = { count: 1, resetAt: now + windowMs };
      hits.set(ip, entry);
      return next();
    }
    entry.count += 1;
    if (entry.count > max) {
      return res.status(429).json({ error: message || 'Too many requests. Please try again shortly.' });
    }
    next();
  };
}

const authLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'Too many login/signup attempts. Please wait a few minutes.'
});
const chatLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 40,
  message: 'Too many messages sent quickly. Please slow down.'
});

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function pruneExpiredSessions(db) {
  const now = Date.now();
  db.sessions = (db.sessions || []).filter((s) => !s.expiresAt || new Date(s.expiresAt).getTime() > now);
}

app.use(express.static(path.join(__dirname, 'public')));

// ─── Domain Lock Helper ──────────────────────────────────────────────────────
function normalizeDomainList(raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[\n,]+/);
  return Array.from(new Set(
    arr
      .map((d) => String(d).trim().toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/\/.*$/, '')
        .replace(/:\d+$/, '')
        .replace(/^www\./, ''))
      .filter(Boolean)
  ));
}

function normalizeCompanyKey(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function normalizeWebsiteDomain(raw) {
  const list = normalizeDomainList(raw);
  return list[0] || '';
}

function findDuplicateBotConflict(db, { userId, excludeBotId, companyName, name, websiteUrl }) {
  const targetCompany = normalizeCompanyKey(companyName || name);
  const targetDomain = normalizeWebsiteDomain(websiteUrl);

  return (db.bots || []).find((b) => {
    if (b.id === excludeBotId) return false;
    // Block reusing the same company name or website domain across different accounts
    if (b.ownerId === userId) return false;
    const existingCompany = normalizeCompanyKey(b.companyName || b.name);
    const existingDomain = normalizeWebsiteDomain(b.websiteUrl);
    if (targetDomain && existingDomain && targetDomain === existingDomain) return true;
    if (targetCompany.length >= 3 && existingCompany && targetCompany === existingCompany) return true;
    return false;
  });
}

function extractRequestHost(req) {
  const candidate = req.get('origin') || req.get('referer') || '';
  if (!candidate) return '';
  try {
    return new URL(candidate).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isDomainAllowed(bot, req) {
  const allowed = normalizeDomainList(bot.allowedDomains);
  if (allowed.length === 0) return true; // Unlocked (demo / testing)

  const reqHost = extractRequestHost(req).replace(/^www\./, '');
  if (!reqHost) return true; // Direct API / local CLI test

  const serverHost = (req.get('host') || '').split(':')[0].toLowerCase().replace(/^www\./, '');
  if (reqHost === serverHost || reqHost === 'localhost' || reqHost === '127.0.0.1') {
    return true;
  }

  return allowed.some((domain) => reqHost === domain || reqHost.endsWith('.' + domain));
}

// ─── Auth Helpers & Middleware ───────────────────────────────────────────────
function sanitizeUser(u) {
  return { id: u.id, name: u.name, email: u.email, createdAt: u.createdAt };
}

function extractToken(req) {
  const auth = req.get('authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  if (req.query && typeof req.query.token === 'string') {
    return req.query.token.trim();
  }
  return '';
}

function requireAuth(req, res, next) {
  const token = extractToken(req);
  if (!token) {
    return res.status(401).json({ error: 'Authentication required. Please log in.' });
  }
  const db = readDb();
  const session = (db.sessions || []).find((s) => s.token === token);
  if (!session) {
    return res.status(401).json({ error: 'Invalid or expired session. Please log in again.' });
  }
  if (session.expiresAt && new Date(session.expiresAt).getTime() <= Date.now()) {
    db.sessions = (db.sessions || []).filter((s) => s.token !== token);
    writeDb(db);
    return res.status(401).json({ error: 'Session expired. Please log in again.' });
  }
  const user = (db.users || []).find((u) => u.id === session.userId);
  if (!user) {
    return res.status(401).json({ error: 'User account not found.' });
  }
  if (user.suspended && !req.originalUrl.startsWith('/api/auth/logout')) {
    return res.status(403).json({
      error: user.suspendReason || 'Your account has been paused due to usage limits or policy review. Please contact support.',
      suspended: true
    });
  }
  req.user = user;
  req.sessionToken = token;
  next();
}

function userBotIds(db, userId) {
  return new Set((db.bots || []).filter((b) => b.ownerId === userId).map((b) => b.id));
}

function getOwnedBot(db, botId, userId) {
  const bot = (db.bots || []).find((b) => b.id === botId);
  if (!bot) return { error: 'Bot not found', status: 404 };
  if (bot.ownerId !== userId) return { error: 'Forbidden: you do not own this bot', status: 403 };
  return { bot };
}

// ─── Health ───────────────────────────────────────────────────────────────────
app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'LeatBot AI', auth: true, storage: getStorageMode(), timestamp: new Date().toISOString() });
});

// ─── Unified Email Sender (Brevo primary → Resend fallback) ───────────────────
function hasEmailProvider() {
  return Boolean((process.env.BREVO_API_KEY || '').trim() || (process.env.RESEND_API_KEY || '').trim());
}

async function sendEmail({ to, subject, text, html }) {
  const brevoKey = (process.env.BREVO_API_KEY || '').trim();
  const resendKey = (process.env.RESEND_API_KEY || '').trim();

  if (brevoKey) {
    const senderEmail = (process.env.BREVO_SENDER_EMAIL || process.env.EMAIL_FROM || 'ayushman7310@gmail.com').trim();
    const senderName = (process.env.BREVO_SENDER_NAME || 'LeatBot').trim();
    const r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': brevoKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sender: { name: senderName, email: senderEmail },
        to: [{ email: to }],
        subject,
        textContent: text,
        htmlContent: html || `<p>${String(text || '').replace(/\n/g, '<br>')}</p>`
      })
    });
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      throw new Error(err?.message || `Brevo API returned HTTP ${r.status}`);
    }
    return { ok: true, provider: 'brevo' };
  }

  if (resendKey) {
    const fromEmail = (process.env.RESEND_FROM || 'LeatBot <onboarding@resend.dev>').trim();
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: fromEmail,
        to: [to],
        subject,
        text,
        html: html || undefined
      })
    });
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      throw new Error(err?.message || `Resend API returned HTTP ${r.status}`);
    }
    return { ok: true, provider: 'resend' };
  }

  throw new Error('No email API key configured on server (add BREVO_API_KEY or RESEND_API_KEY in Render Environment).');
}

// ─── Auth Routes ──────────────────────────────────────────────────────────────
const signupOtps = new Map(); // email -> { otp, expiresAt }

app.post('/api/auth/send-signup-otp', authLimiter, async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ ok: false, error: 'Please enter a valid email address.' });
  }
  const db = readDb();
  if ((db.users || []).some((u) => u.email === email)) {
    return res.status(409).json({ ok: false, error: 'An account with this email already exists. Please log in.' });
  }
  if (!hasEmailProvider()) {
    return res.status(400).json({ ok: false, error: 'Email OTP service is not configured yet (add BREVO_API_KEY in Render Environment).' });
  }

  const otp = String(Math.floor(100000 + Math.random() * 900000));
  signupOtps.set(email, { otp, expiresAt: Date.now() + 15 * 60 * 1000 });

  try {
    await sendEmail({
      to: email,
      subject: `LeatBot Signup Code: ${otp}`,
      text: `Your LeatBot account verification OTP is ${otp}. It expires in 15 minutes.`
    });
    res.json({ ok: true, message: `6-digit OTP sent to ${email}!` });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message || 'Could not send OTP email.' });
  }
});

app.post('/api/auth/register', authLimiter, (req, res) => {
  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const otp = String(req.body?.otp || '').trim();

  if (!name || name.length < 2) {
    return res.status(400).json({ error: 'Please enter your name.' });
  }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  }

  // Enforce 6-digit email OTP verification whenever an email provider is configured
  const requireOtp = hasEmailProvider();
  if (requireOtp) {
    const rec = signupOtps.get(email);
    if (!rec) return res.status(400).json({ error: 'Please click "Send OTP" and verify your email first.' });
    if (Date.now() > rec.expiresAt) {
      signupOtps.delete(email);
      return res.status(400).json({ error: 'OTP expired. Please request a new one.' });
    }
    if (otp !== rec.otp) return res.status(400).json({ error: 'Invalid 6-digit OTP code.' });
    signupOtps.delete(email);
  }

  const db = readDb();
  if ((db.users || []).some((u) => u.email === email)) {
    return res.status(409).json({ error: 'An account with this email already exists.' });
  }

  const now = new Date().toISOString();
  const user = {
    id: genId('usr'),
    name,
    email,
    passwordHash: hashPassword(password),
    createdAt: now
  };
  db.users.push(user);

  pruneExpiredSessions(db);
  const token = genToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  db.sessions.push({ token, userId: user.id, createdAt: now, expiresAt });
  writeDb(db);

  res.status(201).json({ token, user: sanitizeUser(user) });
});

app.post('/api/auth/login', authLimiter, (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required.' });
  }

  const db = readDb();
  const user = (db.users || []).find((u) => u.email === email);
  if (!user || !verifyPassword(password, user.passwordHash)) {
    return res.status(401).json({ error: 'Invalid email or password.' });
  }

  pruneExpiredSessions(db);
  const token = genToken();
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  db.sessions.push({ token, userId: user.id, createdAt: now, expiresAt });
  writeDb(db);

  res.json({ token, user: sanitizeUser(user) });
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  const db = readDb();
  db.sessions = (db.sessions || []).filter((s) => s.token !== req.sessionToken);
  writeDb(db);
  res.json({ ok: true });
});

// ─── Forgot / Reset Password (6-Digit Email OTP via Resend) ──────────────────
app.post('/api/auth/forgot-password', authLimiter, async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ ok: false, error: 'Please enter a valid email address.' });
  }
  if (!hasEmailProvider()) {
    return res.status(400).json({ ok: false, error: 'Email reset requires BREVO_API_KEY or RESEND_API_KEY in Render Environment Variables.' });
  }
  const db = readDb();
  const user = (db.users || []).find((u) => u.email === email);
  if (!user) {
    return res.status(404).json({ ok: false, error: 'No account found with this email address.' });
  }

  const otp = String(Math.floor(100000 + Math.random() * 900000));
  user.resetOtp = otp;
  user.resetOtpExpiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  writeDb(db);

  try {
    await sendEmail({
      to: email,
      subject: `LeatBot Password Reset Code: ${otp}`,
      text: `Your LeatBot password reset OTP is ${otp}. It expires in 15 minutes.`
    });
    res.json({ ok: true, message: `6-digit reset OTP sent to ${email}!` });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message || 'Could not send reset email.' });
  }
});

app.post('/api/auth/reset-password', authLimiter, (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const otp = String(req.body?.otp || '').trim();
  const newPassword = String(req.body?.newPassword || '');

  if (!email || !otp || newPassword.length < 6) {
    return res.status(400).json({ ok: false, error: 'Email, 6-digit OTP, and a new password (min 6 chars) are required.' });
  }
  const db = readDb();
  const user = (db.users || []).find((u) => u.email === email);
  if (!user || !user.resetOtp) {
    return res.status(400).json({ ok: false, error: 'Please request a reset OTP first.' });
  }
  if (Date.now() > new Date(user.resetOtpExpiresAt || 0).getTime()) {
    return res.status(400).json({ ok: false, error: 'Reset OTP expired. Please request a new one.' });
  }
  if (otp !== user.resetOtp) {
    return res.status(400).json({ ok: false, error: 'Invalid OTP code.' });
  }

  user.passwordHash = hashPassword(newPassword);
  delete user.resetOtp;
  delete user.resetOtpExpiresAt;
  writeDb(db);
  res.json({ ok: true, message: 'Password updated! You can now log in.' });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: sanitizeUser(req.user) });
});

// ─── Instant Lead Alert Helper (Telegram / Webhook) ─────────────────────────
async function notifyNewLead(owner, bot, lead) {
  if (!owner || !lead) return;
  const text = [
    `🔔 New Lead on ${bot.companyName || bot.name}!`,
    `Name: ${lead.name || 'Visitor'}`,
    lead.phone ? `Phone: ${lead.phone}` : '',
    lead.email ? `Email: ${lead.email}` : '',
    lead.lastMessage ? `Message: ${lead.lastMessage.slice(0, 220)}` : ''
  ].filter(Boolean).join('\n');

  // 1) Optional Telegram Bot alert (instant mobile notification, 100% free)
  if (owner.telegramBotToken && owner.telegramChatId) {
    try {
      await fetch(`https://api.telegram.org/bot${encodeURIComponent(owner.telegramBotToken)}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: owner.telegramChatId, text })
      });
    } catch (err) {
      console.error('[Alert] Telegram failed:', err.message);
    }
  }

  // 2) Optional Webhook URL (Zapier / Slack / Discord / Make / custom)
  if (owner.alertWebhookUrl && /^https?:\/\//i.test(owner.alertWebhookUrl)) {
    try {
      await fetch(owner.alertWebhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event: 'lead.created',
          botId: bot.id,
          botName: bot.companyName || bot.name,
          lead,
          text,
          content: text // Discord webhook compatibility
        })
      });
    } catch (err) {
      console.error('[Alert] Webhook failed:', err.message);
    }
  }

  // 3) Optional Email Alert (Brevo primary → Resend fallback, only after per-user OTP verification!)
  const toEmail = (owner.alertEmail || '').trim();
  if (owner.alertEmailVerified && hasEmailProvider() && toEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(toEmail)) {
    try {
      await sendEmail({
        to: toEmail,
        subject: `New Lead on ${bot.companyName || bot.name}: ${lead.name || 'Visitor'}`,
        text,
        html: `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#111318;">
          <h2 style="margin:0 0 12px;">New Lead Captured — ${bot.companyName || bot.name}</h2>
          <p><strong>Name:</strong> ${lead.name || 'Visitor'}<br>
          <strong>Phone:</strong> ${lead.phone || '—'}<br>
          <strong>Email:</strong> ${lead.email || '—'}<br>
          <strong>Message:</strong> ${(lead.lastMessage || '').replace(/</g, '&lt;')}</p>
          <p style="font-size:12px;color:#6b7280;">View full chat in your LeatBot dashboard.</p>
        </div>`
      });
    } catch (err) {
      console.error('[Alert] Email failed:', err.message);
    }
  }
}

function getEffectiveGeminiKey(db, owner) {
  if (owner && typeof owner.geminiApiKey === 'string' && owner.geminiApiKey.trim()) {
    return owner.geminiApiKey.trim();
  }
  if (db.settings && typeof db.settings.geminiApiKey === 'string' && db.settings.geminiApiKey.trim()) {
    return db.settings.geminiApiKey.trim();
  }
  return (process.env.GEMINI_API_KEY || '').trim();
}

// ─── Settings (Per-User Isolated) ─────────────────────────────────────────────
app.get('/api/settings', requireAuth, (req, res) => {
  const db = readDb();
  const user = db.users.find((u) => u.id === req.user.id) || req.user;
  const userKey = (user.geminiApiKey || '').trim();
  const fallbackKey = (db.settings?.geminiApiKey || process.env.GEMINI_API_KEY || '').trim();
  const key = userKey || fallbackKey;
  const userPlan = (user.plan || 'trial').toLowerCase();
  const maxBots = userPlan === 'agency' ? null : (userPlan === 'pro' ? 2 : 1);
  res.json({
    agencyName: user.agencyName || db.settings.agencyName || 'LeatBot AI',
    currency: user.currency || db.settings.currency || 'INR',
    plan: userPlan,
    maxBots,
    isAdmin: isAdminUser(user),
    planExpiresAt: user.planExpiresAt || null,
    createdAt: user.createdAt || null,
    hasGeminiKey: Boolean(key),
    isOwnKey: Boolean(userKey),
    geminiKeyPreview: key ? `${key.slice(0, 6)}••••${key.slice(-4)}` : '',
    alertWebhookUrl: user.alertWebhookUrl || '',
    alertEmail: user.alertEmail || user.email || '',
    alertEmailVerified: Boolean(user.alertEmailVerified),
    hasEmailProvider: hasEmailProvider(),
    hasResendKey: Boolean(user.resendApiKey || process.env.RESEND_API_KEY),
    hasTelegram: Boolean(user.telegramBotToken && user.telegramChatId),
    telegramChatId: user.telegramChatId || ''
  });
});

app.put('/api/settings', requireAuth, (req, res) => {
  const db = readDb();
  const user = db.users.find((u) => u.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const {
    agencyName, currency, geminiApiKey, clearGeminiKey,
    alertWebhookUrl, alertEmail, resendApiKey, telegramBotToken, telegramChatId, clearTelegram
  } = req.body || {};

  if (typeof agencyName === 'string') user.agencyName = agencyName.trim() || 'LeatBot AI';
  if (typeof currency === 'string' && ['INR', 'USD'].includes(currency)) user.currency = currency;
  if (typeof alertWebhookUrl === 'string') user.alertWebhookUrl = alertWebhookUrl.trim();
  if (typeof alertEmail === 'string') {
    const cleanEmail = alertEmail.trim().toLowerCase();
    if (cleanEmail !== (user.alertEmail || '').toLowerCase()) {
      user.alertEmail = cleanEmail;
      user.alertEmailVerified = false;
    }
  }
  if (typeof resendApiKey === 'string' && resendApiKey.trim().length > 0) {
    user.resendApiKey = resendApiKey.trim();
  }

  if (clearGeminiKey) {
    user.geminiApiKey = '';
  } else if (typeof geminiApiKey === 'string' && geminiApiKey.trim().length > 0) {
    user.geminiApiKey = geminiApiKey.trim();
  }

  if (clearTelegram) {
    user.telegramBotToken = '';
    user.telegramChatId = '';
  } else {
    if (typeof telegramBotToken === 'string' && telegramBotToken.trim().length > 0) {
      user.telegramBotToken = telegramBotToken.trim();
    }
    if (typeof telegramChatId === 'string') {
      user.telegramChatId = telegramChatId.trim();
    }
  }

  writeDb(db);
  res.json({
    ok: true,
    hasGeminiKey: Boolean(getEffectiveGeminiKey(db, user)),
    hasTelegram: Boolean(user.telegramBotToken && user.telegramChatId),
    agencyName: user.agencyName || 'LeatBot AI',
    currency: user.currency || 'INR'
  });
});

app.post('/api/settings/test-gemini', requireAuth, async (req, res) => {
  const db = readDb();
  const user = db.users.find((u) => u.id === req.user.id) || req.user;
  const apiKey = (req.body?.geminiApiKey || getEffectiveGeminiKey(db, user)).trim();
  if (!apiKey) {
    return res.status(400).json({ ok: false, error: 'No Gemini API key configured yet.' });
  }
  try {
    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'Reply with OK only.' }] }],
          generationConfig: { maxOutputTokens: 10 }
        })
      }
    );
    if (!r.ok) {
      const errData = await r.json().catch(() => ({}));
      return res.status(400).json({ ok: false, error: errData?.error?.message || `Gemini API returned HTTP ${r.status}` });
    }
    res.json({ ok: true, message: 'Gemini API key is valid and connected!' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || 'Could not reach Gemini API.' });
  }
});

app.post('/api/settings/send-email-otp', requireAuth, async (req, res) => {
  const db = readDb();
  const user = db.users.find((u) => u.id === req.user.id);
  if (!user) return res.status(404).json({ ok: false, error: 'User not found' });

  const email = String(req.body?.email || user.alertEmail || user.email || '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ ok: false, error: 'Please enter a valid email address.' });
  }
  if (!hasEmailProvider()) {
    return res.status(400).json({ ok: false, error: 'Add BREVO_API_KEY or RESEND_API_KEY in Render Environment first.' });
  }

  const otp = String(Math.floor(100000 + Math.random() * 900000));
  user.pendingAlertEmail = email;
  user.emailOtp = otp;
  user.emailOtpExpiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  writeDb(db);

  try {
    await sendEmail({
      to: email,
      subject: `LeatBot Verification Code: ${otp}`,
      text: `Your LeatBot alert email verification code is ${otp}. It expires in 15 minutes.`
    });
    res.json({ ok: true, message: `6-digit OTP sent to ${email}!` });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message || 'Could not send OTP email.' });
  }
});

app.post('/api/settings/verify-email-otp', requireAuth, (req, res) => {
  const db = readDb();
  const user = db.users.find((u) => u.id === req.user.id);
  if (!user) return res.status(404).json({ ok: false, error: 'User not found' });

  const code = String(req.body?.otp || '').trim();
  if (!user.emailOtp || !user.pendingAlertEmail) {
    return res.status(400).json({ ok: false, error: 'Request an OTP first.' });
  }
  if (Date.now() > new Date(user.emailOtpExpiresAt || 0).getTime()) {
    return res.status(400).json({ ok: false, error: 'OTP expired. Please send a new one.' });
  }
  if (code !== user.emailOtp) {
    return res.status(400).json({ ok: false, error: 'Invalid OTP code.' });
  }

  user.alertEmail = user.pendingAlertEmail;
  user.alertEmailVerified = true;
  delete user.emailOtp;
  delete user.emailOtpExpiresAt;
  delete user.pendingAlertEmail;
  writeDb(db);
  res.json({ ok: true, alertEmail: user.alertEmail, message: 'Alert email verified! You will now receive lead alerts.' });
});

app.post('/api/settings/test-alert', requireAuth, async (req, res) => {
  const db = readDb();
  const user = db.users.find((u) => u.id === req.user.id) || req.user;
  const hasEmail = Boolean((user.resendApiKey || process.env.RESEND_API_KEY) && (user.alertEmail || user.email));
  if (!hasEmail && !user.alertWebhookUrl && !(user.telegramBotToken && user.telegramChatId)) {
    return res.status(400).json({ ok: false, error: 'Save an Email + Resend API Key, Telegram Bot Token + Chat ID, or Webhook URL first.' });
  }
  await notifyNewLead(
    user,
    { id: 'test', companyName: 'LeatBot Test Alert' },
    { name: 'Test Customer', phone: '9876543210', email: 'test@example.com', lastMessage: 'This is a test notification from LeatBot AI.' }
  );
  res.json({ ok: true, message: 'Test alert sent!' });
});

// ─── Dashboard Stats (Scoped to Logged-in User) ───────────────────────────────
app.get('/api/stats', requireAuth, (req, res) => {
  const db = readDb();
  const myBots = db.bots.filter((b) => b.ownerId === req.user.id);
  const myIds = new Set(myBots.map((b) => b.id));
  const myLeads = db.leads.filter((l) => myIds.has(l.botId));

  const totalBots = myBots.length;
  const totalLeads = myLeads.length;
  const totalChats = myBots.reduce((sum, b) => sum + (b.stats?.totalChats || 0), 0);
  const totalMessages = myBots.reduce((sum, b) => sum + (b.stats?.totalMessages || 0), 0);
  const newLeads = myLeads.filter((l) => l.status === 'new').length;
  const qualifiedLeads = myLeads.filter((l) => l.status === 'qualified').length;
  const conversionRate = totalChats > 0 ? Math.min(100, Math.round((totalLeads / totalChats) * 1000) / 10) : 0;
  res.json({ totalBots, totalLeads, totalChats, totalMessages, newLeads, qualifiedLeads, conversionRate });
});

// ─── Bots CRUD (Strictly Scoped to Owner) ─────────────────────────────────────
app.get('/api/bots', requireAuth, (req, res) => {
  const db = readDb();
  const bots = db.bots
    .filter((b) => b.ownerId === req.user.id)
    .map((bot) => ({
      ...bot,
      leadsCount: db.leads.filter((l) => l.botId === bot.id).length,
      knowledgeCount: (bot.knowledge || []).length
    }));
  res.json(bots);
});

app.get('/api/bots/:id', requireAuth, (req, res) => {
  const db = readDb();
  const { bot, error, status } = getOwnedBot(db, req.params.id, req.user.id);
  if (error) return res.status(status).json({ error });
  res.json({
    ...bot,
    leadsCount: db.leads.filter((l) => l.botId === bot.id).length
  });
});

app.post('/api/bots', requireAuth, (req, res) => {
  const db = readDb();
  const {
    name,
    companyName,
    websiteUrl,
    accentColor,
    welcomeMessage,
    placeholder,
    tone,
    capturePrompt,
    customInstructions,
    starterQuestions,
    allowedDomains
  } = req.body || {};

  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Bot name is required' });
  }

  // Enforce per-plan bot limits matching pricing page (Free Trial: 1, Pro: 2, Agency: unlimited)
  const owner = (db.users || []).find((u) => u.id === req.user.id);
  const ownerPlan = (owner?.plan || 'trial').toLowerCase();
  const existingCount = (db.bots || []).filter((b) => b.ownerId === req.user.id).length;
  const maxBots = ownerPlan === 'agency' ? Infinity : (ownerPlan === 'pro' ? 2 : 1);

  if (existingCount >= maxBots) {
    const upgradeUrl = ownerPlan === 'pro' ? 'https://rzp.io/rzp/tJL9cMD3' : 'https://rzp.io/rzp/Jgx5HEEM';
    const nextPlan = ownerPlan === 'pro' ? 'Agency (₹1,999/mo) for unlimited bots' : 'Pro (₹499/mo) for up to 2 bots';
    return res.status(403).json({
      error: `Your ${ownerPlan === 'pro' ? 'Pro' : 'Free Trial'} plan allows up to ${maxBots} website bot${maxBots === 1 ? '' : 's'}. Upgrade to ${nextPlan}.`,
      limitReached: true,
      maxBots,
      plan: ownerPlan,
      upgradeUrl
    });
  }

  // Prevent free-trial abuse: block duplicate company name or website domain across different accounts
  const duplicateBot = findDuplicateBotConflict(db, {
    userId: req.user.id,
    excludeBotId: null,
    companyName,
    name,
    websiteUrl
  });
  if (duplicateBot) {
    return res.status(409).json({
      error: 'A bot for this company name or website already exists on another account. Please log in to the original account instead.',
      duplicateBusiness: true
    });
  }

  const now = new Date().toISOString();
  const bot = {
    id: genId('bot'),
    ownerId: req.user.id,
    name: name.trim(),
    companyName: (companyName || name).trim(),
    websiteUrl: (websiteUrl || '').trim(),
    allowedDomains: normalizeDomainList(allowedDomains).join(', '),
    accentColor: /^#[0-9a-fA-F]{6}$/.test(accentColor || '') ? accentColor : '#0f766e',
    welcomeMessage: (welcomeMessage || `Hi there! Welcome to ${(companyName || name).trim()}. How can I help you today?`).trim(),
    placeholder: (placeholder || 'Ask a question or leave your phone/email...').trim(),
    tone: ['friendly', 'professional', 'concise'].includes(tone) ? tone : 'friendly',
    capturePrompt: (capturePrompt || 'Share your name and phone/email and our team will reach out shortly!').trim(),
    customInstructions: (customInstructions || '').trim(),
    starterQuestions: Array.isArray(starterQuestions) && starterQuestions.length > 0
      ? starterQuestions.map((s) => String(s).trim()).filter(Boolean).slice(0, 4)
      : ['Show prices & plans', 'Services & warranty details', 'Book a call / callback'],
    knowledge: [],
    stats: { totalChats: 0, totalMessages: 0 },
    createdAt: now,
    updatedAt: now
  };

  db.bots.unshift(bot);
  writeDb(db);
  res.status(201).json(bot);
});

app.put('/api/bots/:id', requireAuth, (req, res) => {
  const db = readDb();
  const { bot, error, status } = getOwnedBot(db, req.params.id, req.user.id);
  if (error) return res.status(status).json({ error });

  const nextCompanyName = typeof req.body?.companyName === 'string' ? req.body.companyName.trim() : bot.companyName;
  const nextName = typeof req.body?.name === 'string' ? req.body.name.trim() : bot.name;
  const nextWebsiteUrl = typeof req.body?.websiteUrl === 'string' ? req.body.websiteUrl.trim() : bot.websiteUrl;
  const duplicateBot = findDuplicateBotConflict(db, {
    userId: req.user.id,
    excludeBotId: bot.id,
    companyName: nextCompanyName,
    name: nextName,
    websiteUrl: nextWebsiteUrl
  });
  if (duplicateBot) {
    return res.status(409).json({
      error: 'A bot for this company name or website already exists on another account.',
      duplicateBusiness: true
    });
  }

  const fields = ['name', 'companyName', 'websiteUrl', 'accentColor', 'welcomeMessage', 'placeholder', 'tone', 'capturePrompt', 'customInstructions'];
  for (const field of fields) {
    if (typeof req.body?.[field] === 'string') {
      bot[field] = req.body[field].trim();
    }
  }
  if (typeof req.body?.allowedDomains === 'string' || Array.isArray(req.body?.allowedDomains)) {
    bot.allowedDomains = normalizeDomainList(req.body.allowedDomains).join(', ');
  }
  if (Array.isArray(req.body?.starterQuestions)) {
    bot.starterQuestions = req.body.starterQuestions.map((s) => String(s).trim()).filter(Boolean).slice(0, 4);
  }
  bot.updatedAt = new Date().toISOString();
  writeDb(db);
  res.json(bot);
});

app.delete('/api/bots/:id', requireAuth, (req, res) => {
  const db = readDb();
  const { bot, error, status } = getOwnedBot(db, req.params.id, req.user.id);
  if (error) return res.status(status).json({ error });

  db.bots = db.bots.filter((b) => b.id !== bot.id);
  db.leads = db.leads.filter((l) => l.botId !== bot.id);
  db.conversations = db.conversations.filter((c) => c.botId !== bot.id);
  writeDb(db);
  res.json({ ok: true, id: bot.id });
});

// ─── Knowledge Base & URL Crawler (Protected) ─────────────────────────────────
app.post('/api/bots/:id/knowledge', requireAuth, (req, res) => {
  const db = readDb();
  const { bot, error, status } = getOwnedBot(db, req.params.id, req.user.id);
  if (error) return res.status(status).json({ error });

  const { type, title, question, answer } = req.body || {};
  if (!answer || !answer.trim()) {
    return res.status(400).json({ error: 'Answer / content is required' });
  }

  const entry = {
    id: genId('kb'),
    type: type === 'text' ? 'text' : 'faq',
    title: (title || question || 'Knowledge Entry').trim().slice(0, 120),
    question: (question || '').trim(),
    answer: answer.trim(),
    source: 'manual',
    createdAt: new Date().toISOString()
  };

  bot.knowledge = bot.knowledge || [];
  bot.knowledge.unshift(entry);
  bot.updatedAt = new Date().toISOString();
  writeDb(db);
  res.status(201).json(entry);
});

app.delete('/api/bots/:id/knowledge/:kbId', requireAuth, (req, res) => {
  const db = readDb();
  const { bot, error, status } = getOwnedBot(db, req.params.id, req.user.id);
  if (error) return res.status(status).json({ error });

  const before = (bot.knowledge || []).length;
  bot.knowledge = (bot.knowledge || []).filter((k) => k.id !== req.params.kbId);
  if (bot.knowledge.length === before) return res.status(404).json({ error: 'Entry not found' });
  bot.updatedAt = new Date().toISOString();
  writeDb(db);
  res.json({ ok: true });
});

// ─── Bulk Knowledge Import (CSV / JSON / TXT / MD) ───────────────────────────
function parseSimpleCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
    else if (ch === '"') { inQuotes = !inQuotes; }
    else if (ch === ',' && !inQuotes) { out.push(cur.trim()); cur = ''; }
    else { cur += ch; }
  }
  out.push(cur.trim());
  return out;
}

app.post('/api/bots/:id/knowledge/import', requireAuth, (req, res) => {
  const db = readDb();
  const { bot, error, status } = getOwnedBot(db, req.params.id, req.user.id);
  if (error) return res.status(status).json({ error });

  const filename = String(req.body?.filename || 'upload.txt').trim();
  const content = String(req.body?.content || '').trim();
  if (!content) return res.status(400).json({ error: 'File content is empty.' });

  const lowerName = filename.toLowerCase();
  const now = new Date().toISOString();
  const added = [];

  if (lowerName.endsWith('.json')) {
    let parsed;
    try { parsed = JSON.parse(content); } catch { return res.status(400).json({ error: 'Invalid JSON file.' }); }
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of arr.slice(0, 100)) {
      const q = String(item.question || item.title || '').trim();
      const a = String(item.answer || item.content || item.text || '').trim();
      if (a) {
        added.push({ id: genId('kb'), type: q ? 'faq' : 'text', title: (q || filename).slice(0, 120), question: q, answer: a, source: filename, createdAt: now });
      }
    }
  } else if (lowerName.endsWith('.csv')) {
    const lines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    lines.forEach((line, idx) => {
      const cols = parseSimpleCsvLine(line);
      if (cols.length < 2) return;
      if (idx === 0 && /question|title/i.test(cols[0]) && /answer|content/i.test(cols[1])) return;
      const q = cols[0];
      const a = cols.slice(1).join(', ').trim();
      if (q && a) {
        added.push({ id: genId('kb'), type: 'faq', title: q.slice(0, 120), question: q, answer: a, source: filename, createdAt: now });
      }
    });
  } else {
    // Plain TXT / MD — split into clean ~800-char chunks
    const blocks = content.split(/\n{2,}/).map((b) => b.trim()).filter((b) => b.length > 10);
    let cur = '';
    let idx = 1;
    for (const block of blocks) {
      if ((cur + '\n\n' + block).length > 850 && cur.length > 60) {
        added.push({ id: genId('kb'), type: 'text', title: `${filename} — Part ${idx++}`, question: '', answer: cur.trim(), source: filename, createdAt: now });
        cur = block;
      } else {
        cur = cur ? `${cur}\n\n${block}` : block;
      }
    }
    if (cur.trim().length > 10) {
      added.push({ id: genId('kb'), type: 'text', title: `${filename} — Part ${idx}`, question: '', answer: cur.trim(), source: filename, createdAt: now });
    }
  }

  if (added.length === 0) {
    return res.status(400).json({ error: 'Could not extract any entries from that file.' });
  }

  bot.knowledge = [...added.slice(0, 100), ...(bot.knowledge || [])];
  bot.updatedAt = now;
  writeDb(db);
  res.status(201).json({ ok: true, addedCount: Math.min(100, added.length), filename });
});

app.post('/api/bots/:id/crawl', requireAuth, async (req, res) => {
  const db = readDb();
  const { bot, error, status } = getOwnedBot(db, req.params.id, req.user.id);
  if (error) return res.status(status).json({ error });

  const targetUrl = req.body?.url || bot.websiteUrl;
  try {
    const result = await crawlWebsite(targetUrl);
    const now = new Date().toISOString();
    const added = [];

    if (result.description) {
      added.push({
        id: genId('kb'),
        type: 'text',
        title: `${result.title} — Overview`,
        question: `What does ${result.title} do?`,
        answer: result.description,
        source: result.url,
        createdAt: now
      });
    }

    result.chunks.slice(0, 8).forEach((chunk, idx) => {
      added.push({
        id: genId('kb'),
        type: 'text',
        title: `${result.title} — Section ${idx + 1}`,
        question: '',
        answer: chunk,
        source: result.url,
        createdAt: now
      });
    });

    if (added.length === 0) {
      return res.status(422).json({ error: 'Could not extract readable text from that URL. Try adding FAQs manually.' });
    }

    const replaceOld = Boolean(req.body?.replaceOld);
    const existingKb = replaceOld
      ? (bot.knowledge || []).filter((k) => k.source !== result.url)
      : (bot.knowledge || []);
    bot.knowledge = [...added, ...existingKb];
    bot.websiteUrl = result.url;
    bot.updatedAt = now;
    writeDb(db);
    res.json({ ok: true, url: result.url, title: result.title, addedCount: added.length, replaced: replaceOld, entries: added });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to crawl website' });
  }
});

// ─── Public Widget Config (Domain Locked) ─────────────────────────────────────
app.get('/api/widget/:botId/config', (req, res) => {
  const db = readDb();
  const bot = db.bots.find((b) => b.id === req.params.botId);
  if (!bot) return res.status(404).json({ error: 'Bot not found' });
  if (!isDomainAllowed(bot, req)) {
    return res.status(403).json({ error: 'This LeatBot script is locked to an authorized domain.' });
  }

  res.json({
    id: bot.id,
    name: bot.name,
    companyName: bot.companyName,
    accentColor: bot.accentColor,
    welcomeMessage: bot.welcomeMessage,
    placeholder: bot.placeholder,
    starterQuestions: bot.starterQuestions || []
  });
});

// ─── Public Pre-Chat Lead Gate (Name + Email Validation) ──────────────────────
app.post('/api/widget/:botId/lead', chatLimiter, (req, res) => {
  const db = readDb();
  const bot = db.bots.find((b) => b.id === req.params.botId);
  if (!bot) return res.status(404).json({ error: 'Bot not found' });
  if (!isDomainAllowed(bot, req)) {
    return res.status(403).json({ error: 'This LeatBot script is locked to an authorized domain.' });
  }

  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const phone = String(req.body?.phone || '').trim();
  const visitorId = String(req.body?.visitorId || genId('vis')).trim();
  const sourceUrl = String(req.body?.sourceUrl || '').trim().slice(0, 300);

  if (!name || name.length < 2) {
    return res.status(400).json({ error: 'Please enter your valid name.' });
  }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }

  const now = new Date().toISOString();
  let lead = db.leads.find((l) => l.botId === bot.id && l.email === email);
  if (lead) {
    lead.name = name;
    if (phone) lead.phone = phone;
  } else {
    lead = {
      id: genId('lead'),
      botId: bot.id,
      botName: bot.companyName || bot.name,
      conversationId: '',
      visitorId,
      name,
      email,
      phone,
      lastMessage: 'Connected via pre-chat welcome form',
      status: 'new',
      sourceUrl: sourceUrl || bot.websiteUrl || '',
      createdAt: now
    };
    db.leads.unshift(lead);
  }
  writeDb(db);

  const greeting = `Dear ${name}, you are now connected with ${bot.companyName || bot.name}. How can I help you today?`;
  res.status(201).json({ ok: true, leadId: lead.id, name, email, greeting });
});

// ─── Public AI Chat Endpoint (Domain Locked) ──────────────────────────────────
app.post('/api/chat/:botId', chatLimiter, async (req, res) => {
  const db = readDb();
  const bot = db.bots.find((b) => b.id === req.params.botId);
  if (!bot) return res.status(404).json({ error: 'Bot not found' });
  if (!isDomainAllowed(bot, req)) {
    return res.status(403).json({ error: 'This LeatBot script is locked to an authorized domain.' });
  }

  const message = (req.body?.message || '').toString().trim();
  const visitorId = (req.body?.visitorId || genId('vis')).toString();
  const sourceUrl = (req.body?.sourceUrl || '').toString().slice(0, 300);
  if (!message) return res.status(400).json({ error: 'Message is required' });

  const owner = (db.users || []).find((u) => u.id === bot.ownerId);
  const ownerPlan = (owner?.plan || 'trial').toLowerCase();

  // Enforce 30-day Free Trial (max 500 messages) OR 30-day Paid Plan expiry
  const FREE_TRIAL_DAYS = 30;
  const FREE_TRIAL_MAX_MESSAGES = 500;
  const nowDate = new Date();
  if (!req.body?.isDashboardTest && owner) {
    if (owner.suspended) {
      return res.status(403).json({
        error: owner.suspendReason || 'This chatbot is currently paused because the account limit was reached. Please upgrade or contact support.',
        suspended: true
      });
    }
    if (ownerPlan === 'free' || ownerPlan === 'trial') {
      if (owner.createdAt) {
        const trialEnds = new Date(owner.createdAt).getTime() + FREE_TRIAL_DAYS * 24 * 60 * 60 * 1000;
        if (Date.now() > trialEnds) {
          return res.status(402).json({
            error: 'Your 30-day free trial has ended. Please upgrade to LeatBot Pro (₹499/mo) to continue.',
            trialEnded: true,
            upgradeUrl: 'https://rzp.io/rzp/Jgx5HEEM'
          });
        }
      }
      const ownerTotalMessages = (db.bots || [])
        .filter((b) => b.ownerId === owner.id)
        .reduce((sum, b) => sum + (b.stats?.totalMessages || 0), 0);
      if (ownerTotalMessages >= FREE_TRIAL_MAX_MESSAGES) {
        return res.status(402).json({
          error: `Your Free Trial limit of ${FREE_TRIAL_MAX_MESSAGES} messages has been reached. Please upgrade to LeatBot Pro (₹499/mo) to continue.`,
          trialLimitReached: true,
          upgradeUrl: 'https://rzp.io/rzp/Jgx5HEEM'
        });
      }
    } else if ((ownerPlan === 'pro' || ownerPlan === 'agency') && owner.planExpiresAt) {
      if (Date.now() > new Date(owner.planExpiresAt).getTime()) {
        return res.status(402).json({
          error: 'Your monthly LeatBot plan has expired. Please renew to continue.',
          planExpired: true,
          upgradeUrl: ownerPlan === 'agency' ? 'https://rzp.io/rzp/tJL9cMD3' : 'https://rzp.io/rzp/Jgx5HEEM'
        });
      }
    }
  }

  const now = nowDate.toISOString();
  let conv = db.conversations.find((c) => c.botId === bot.id && c.visitorId === visitorId);
  if (!conv) {
    conv = {
      id: genId('conv'),
      botId: bot.id,
      visitorId,
      messages: [{ role: 'assistant', text: bot.welcomeMessage, ts: now }],
      createdAt: now,
      updatedAt: now
    };
    db.conversations.unshift(conv);
    bot.stats = bot.stats || { totalChats: 0, totalMessages: 0 };
    bot.stats.totalChats += 1;
  }

  conv.messages.push({ role: 'user', text: message, ts: now });

  const result = await generateReply({
    bot,
    message,
    history: conv.messages.slice(-8),
    geminiApiKey: getEffectiveGeminiKey(db, owner)
  });

  conv.messages.push({ role: 'assistant', text: result.reply, ts: new Date().toISOString() });
  conv.updatedAt = new Date().toISOString();
  bot.stats = bot.stats || { totalChats: 0, totalMessages: 0 };
  bot.stats.totalMessages += 2;

  let capturedLead = null;
  if (result.leadInfo && result.leadInfo.found) {
    const existing = db.leads.find(
      (l) => l.botId === bot.id && (
        (result.leadInfo.email && l.email === result.leadInfo.email) ||
        (result.leadInfo.phone && l.phone === result.leadInfo.phone) ||
        l.conversationId === conv.id ||
        (l.visitorId && l.visitorId === visitorId)
      )
    );

    if (existing) {
      if (result.leadInfo.name && (!existing.name || existing.name === 'Website Visitor')) existing.name = result.leadInfo.name;
      if (result.leadInfo.email && !existing.email) existing.email = result.leadInfo.email;
      if (result.leadInfo.phone && !existing.phone) existing.phone = result.leadInfo.phone;
      existing.conversationId = conv.id;
      existing.lastMessage = message;
      capturedLead = existing;
    } else {
      capturedLead = {
        id: genId('lead'),
        botId: bot.id,
        botName: bot.companyName || bot.name,
        conversationId: conv.id,
        visitorId,
        name: result.leadInfo.name || 'Website Visitor',
        email: result.leadInfo.email || '',
        phone: result.leadInfo.phone || '',
        lastMessage: message,
        status: 'new',
        sourceUrl: sourceUrl || bot.websiteUrl || '',
        createdAt: now
      };
      db.leads.unshift(capturedLead);
      // Fire instant mobile/webhook alert without blocking chat response
      notifyNewLead(owner, bot, capturedLead).catch(() => {});
    }
  } else {
    // Link existing pre-chat lead to this conversation if present
    const preLead = db.leads.find((l) => l.botId === bot.id && l.visitorId === visitorId);
    if (preLead) {
      preLead.conversationId = conv.id;
      preLead.lastMessage = message;
    }
  }

  // Save visitor query for future reuse / FAQ training
  db.queries = db.queries || [];
  const normQ = message.toLowerCase().trim();
  if (normQ.length >= 4 && !/^(hi|hello|hey|thanks|thank you)\b/.test(normQ)) {
    const existingQ = db.queries.find((q) => q.botId === bot.id && q.normalized === normQ);
    if (existingQ) {
      existingQ.count += 1;
      existingQ.lastAskedAt = now;
      existingQ.lastReply = result.reply;
      existingQ.matchedSource = result.matchedSource;
    } else {
      db.queries.unshift({
        id: genId('qry'),
        botId: bot.id,
        botName: bot.companyName || bot.name,
        question: message,
        normalized: normQ,
        lastReply: result.reply,
        matchedSource: result.matchedSource || 'fallback',
        needsAnswer: result.matchedSource === 'fallback' || result.matchedSource === 'intent-contact',
        count: 1,
        promoted: false,
        lastAskedAt: now
      });
    }
  }

  writeDb(db);

  res.json({
    reply: result.reply,
    engine: result.engine,
    matchedSource: result.matchedSource,
    leadCaptured: Boolean(capturedLead),
    lead: capturedLead,
    conversationId: conv.id
  });
});

// ─── Leads CRM Endpoints (Strictly Scoped to Owner) ───────────────────────────
app.get('/api/leads', requireAuth, (req, res) => {
  const db = readDb();
  const myIds = userBotIds(db, req.user.id);
  const { botId, status, q } = req.query;
  let leads = db.leads.filter((l) => myIds.has(l.botId));

  if (botId) leads = leads.filter((l) => l.botId === botId);
  if (status) leads = leads.filter((l) => l.status === status);
  if (q && String(q).trim()) {
    const query = String(q).toLowerCase().trim();
    leads = leads.filter((l) =>
      `${l.name} ${l.email} ${l.phone} ${l.botName} ${l.lastMessage}`.toLowerCase().includes(query)
    );
  }
  res.json(leads);
});

app.put('/api/leads/:id', requireAuth, (req, res) => {
  const db = readDb();
  const myIds = userBotIds(db, req.user.id);
  const lead = db.leads.find((l) => l.id === req.params.id);
  if (!lead) return res.status(404).json({ error: 'Lead not found' });
  if (!myIds.has(lead.botId)) return res.status(403).json({ error: 'Forbidden' });
  const { status } = req.body || {};
  if (['new', 'contacted', 'qualified', 'closed'].includes(status)) {
    lead.status = status;
  }
  writeDb(db);
  res.json(lead);
});

app.delete('/api/leads/:id', requireAuth, (req, res) => {
  const db = readDb();
  const myIds = userBotIds(db, req.user.id);
  const lead = db.leads.find((l) => l.id === req.params.id);
  if (!lead) return res.status(404).json({ error: 'Lead not found' });
  if (!myIds.has(lead.botId)) return res.status(403).json({ error: 'Forbidden' });
  db.leads = db.leads.filter((l) => l.id !== req.params.id);
  writeDb(db);
  res.json({ ok: true });
});

app.get('/api/leads/export.csv', requireAuth, (req, res) => {
  const db = readDb();
  const myIds = userBotIds(db, req.user.id);
  const escapeCsv = (val = '') => `"${String(val).replace(/"/g, '""')}"`;
  const headers = ['Name', 'Phone', 'Email', 'Bot', 'Status', 'Message', 'Source URL', 'Created At'];
  const rows = db.leads
    .filter((l) => myIds.has(l.botId))
    .map((l) => [l.name, l.phone, l.email, l.botName, l.status, l.lastMessage, l.sourceUrl, l.createdAt].map(escapeCsv).join(','));

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="leadbot-leads.csv"');
  res.send([headers.join(','), ...rows].join('\n'));
});

// ─── Conversations / Messages Endpoints (Strictly Scoped to Owner) ────────────
app.get('/api/conversations', requireAuth, (req, res) => {
  const db = readDb();
  const myBots = db.bots.filter((b) => b.ownerId === req.user.id);
  const botMap = new Map(myBots.map((b) => [b.id, b.name]));
  const convs = db.conversations
    .filter((c) => botMap.has(c.botId))
    .map((c) => {
      const userMsgs = (c.messages || []).filter((m) => m.role === 'user');
      return {
        id: c.id,
        botId: c.botId,
        botName: botMap.get(c.botId),
        visitorId: c.visitorId,
        messageCount: (c.messages || []).length,
        lastMessage: userMsgs[userMsgs.length - 1]?.text || c.messages?.[c.messages.length - 1]?.text || '',
        updatedAt: c.updatedAt || c.createdAt
      };
    });
  res.json(convs);
});

app.get('/api/conversations/:id', requireAuth, (req, res) => {
  const db = readDb();
  const myIds = userBotIds(db, req.user.id);
  const conv = db.conversations.find((c) => c.id === req.params.id);
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });
  if (!myIds.has(conv.botId)) return res.status(403).json({ error: 'Forbidden' });
  res.json(conv);
});

// ─── Saved Visitor Queries (Self-Learning FAQ Queue) ──────────────────────────
app.get('/api/queries', requireAuth, (req, res) => {
  const db = readDb();
  const myIds = userBotIds(db, req.user.id);
  const queries = (db.queries || []).filter((q) => myIds.has(q.botId));
  res.json(queries);
});

app.post('/api/queries/:id/promote', requireAuth, (req, res) => {
  const db = readDb();
  const myIds = userBotIds(db, req.user.id);
  const query = (db.queries || []).find((q) => q.id === req.params.id);
  if (!query) return res.status(404).json({ error: 'Query not found' });
  if (!myIds.has(query.botId)) return res.status(403).json({ error: 'Forbidden' });

  const bot = db.bots.find((b) => b.id === query.botId);
  if (!bot) return res.status(404).json({ error: 'Bot not found' });

  const answer = String(req.body?.answer || '').trim();
  if (!answer) return res.status(400).json({ error: 'Please provide an answer for this FAQ.' });

  const entry = {
    id: genId('kb'),
    type: 'faq',
    title: query.question.slice(0, 100),
    question: query.question,
    answer,
    source: 'visitor-query',
    createdAt: new Date().toISOString()
  };
  bot.knowledge = [entry, ...(bot.knowledge || [])];
  query.promoted = true;
  query.needsAnswer = false;
  query.lastReply = answer;
  writeDb(db);
  res.status(201).json({ ok: true, entry });
});

// ─── Razorpay Automatic Billing Webhook (30-Day Plan Auto-Activation) ────────
app.post('/api/billing/razorpay/webhook', (req, res) => {
  const secret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
  const signature = req.get('x-razorpay-signature') || '';

  // Verify HMAC-SHA256 signature whenever RAZORPAY_WEBHOOK_SECRET is configured
  if (secret) {
    const expected = crypto
      .createHmac('sha256', secret)
      .update(req.rawBody || JSON.stringify(req.body || {}))
      .digest('hex');
    if (!signature || expected.length !== signature.length ||
        !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) {
      return res.status(400).json({ error: 'Invalid webhook signature' });
    }
  }

  const event = req.body?.event || '';
  if (event === 'payment.captured' || event === 'payment_link.paid') {
    const payment = req.body?.payload?.payment?.entity || {};
    const email = String(payment.email || req.body?.payload?.payment_link?.entity?.customer?.email || '').trim().toLowerCase();
    const amountPaise = Number(payment.amount || 0);

    if (email) {
      const db = readDb();
      const user = (db.users || []).find((u) => u.email === email);
      if (user) {
        user.plan = amountPaise >= 150000 ? 'agency' : 'pro';
        user.planExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
        user.lastPaymentId = payment.id || '';
        writeDb(db);
        console.log(`[Billing] Activated ${user.plan} for ${email} until ${user.planExpiresAt}`);
      } else {
        console.log(`[Billing] Payment received for ${email} (amount: ${amountPaise}) — no matching account yet`);
      }
    }
  }

  res.json({ ok: true });
});

// ─── Clean Page Routes ────────────────────────────────────────────────────────
// ─── Admin Access & Overview Routes (Strictly Admin Email Only) ──────────────
const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS || 'ayushman7310@gmail.com')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
);

function isAdminUser(user) {
  return Boolean(user && ADMIN_EMAILS.has(String(user.email || '').trim().toLowerCase()));
}

function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ error: 'Forbidden: admin access only.' });
    }
    next();
  });
}

app.get('/api/admin/overview', requireAdmin, (req, res) => {
  const db = readDb();
  const bots = db.bots || [];
  const leads = db.leads || [];
  const users = (db.users || []).map((u) => {
    const userBots = bots.filter((b) => b.ownerId === u.id);
    const botIdSet = new Set(userBots.map((b) => b.id));
    const userLeads = leads.filter((l) => botIdSet.has(l.botId));
    const totalChats = userBots.reduce((s, b) => s + (b.stats?.totalChats || 0), 0);
    const totalMessages = userBots.reduce((s, b) => s + (b.stats?.totalMessages || 0), 0);
    const plan = (u.plan || 'trial').toLowerCase();
    return {
      id: u.id,
      name: u.name,
      email: u.email,
      plan,
      planExpiresAt: u.planExpiresAt || null,
      createdAt: u.createdAt || null,
      botCount: userBots.length,
      bots: userBots.map((b) => ({
        id: b.id,
        name: b.companyName || b.name,
        websiteUrl: b.websiteUrl || '',
        messages: b.stats?.totalMessages || 0
      })),
      totalChats,
      totalMessages,
      leadsCount: userLeads.length,
      hasOwnGeminiKey: Boolean((u.geminiApiKey || '').trim()),
      alertEmailVerified: Boolean(u.alertEmailVerified),
      suspended: Boolean(u.suspended),
      suspendReason: u.suspendReason || ''
    };
  });

  users.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

  res.json({
    summary: {
      totalUsers: users.length,
      paidUsers: users.filter((u) => u.plan === 'pro' || u.plan === 'agency').length,
      suspendedUsers: users.filter((u) => u.suspended).length,
      totalBots: bots.length,
      totalMessages: users.reduce((s, u) => s + u.totalMessages, 0),
      totalLeads: leads.length
    },
    users
  });
});

app.put('/api/admin/users/:id/plan', requireAdmin, (req, res) => {
  const db = readDb();
  const user = (db.users || []).find((u) => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const plan = String(req.body?.plan || '').toLowerCase();
  if (!['trial', 'pro', 'agency'].includes(plan)) {
    return res.status(400).json({ error: 'Invalid plan. Use trial, pro, or agency.' });
  }
  user.plan = plan;
  user.planExpiresAt = plan === 'trial'
    ? null
    : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  writeDb(db);
  res.json({ ok: true, id: user.id, email: user.email, plan: user.plan, planExpiresAt: user.planExpiresAt });
});

app.put('/api/admin/users/:id/status', requireAdmin, (req, res) => {
  const db = readDb();
  const user = (db.users || []).find((u) => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (isAdminUser(user)) {
    return res.status(400).json({ error: 'Cannot pause an admin account.' });
  }
  user.suspended = Boolean(req.body?.suspended);
  user.suspendReason = user.suspended
    ? (String(req.body?.reason || '').trim() || 'Your account has been paused due to usage limits. Please upgrade or contact support.')
    : '';
  if (user.suspended) {
    // Log out active sessions for immediate effect
    db.sessions = (db.sessions || []).filter((s) => s.userId !== user.id);
  }
  writeDb(db);
  res.json({ ok: true, id: user.id, email: user.email, suspended: user.suspended });
});

app.delete('/api/admin/users/:id', requireAdmin, (req, res) => {
  const db = readDb();
  const user = (db.users || []).find((u) => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (isAdminUser(user)) {
    return res.status(400).json({ error: 'Cannot delete an admin account.' });
  }
  const botIds = new Set((db.bots || []).filter((b) => b.ownerId === user.id).map((b) => b.id));
  db.users = (db.users || []).filter((u) => u.id !== user.id);
  db.sessions = (db.sessions || []).filter((s) => s.userId !== user.id);
  db.bots = (db.bots || []).filter((b) => b.ownerId !== user.id);
  db.leads = (db.leads || []).filter((l) => !botIds.has(l.botId));
  db.conversations = (db.conversations || []).filter((c) => !botIds.has(c.botId));
  db.queries = (db.queries || []).filter((q) => !botIds.has(q.botId));
  writeDb(db);
  res.json({ ok: true, deletedEmail: user.email, deletedBots: botIds.size });
});

app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.get('/dashboard', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/demo', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'demo.html'));
});

app.get('/privacy', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'privacy.html'));
});

app.get('/terms', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'terms.html'));
});

app.get('/help', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'help.html'));
});

initStore().then(() => {
  app.listen(PORT, () => {
    console.log(`LeatBot AI running at http://localhost:${PORT} (storage: ${getStorageMode()})`);
    console.log(`Login: http://localhost:${PORT}/login`);
    console.log(`Dashboard: http://localhost:${PORT}/dashboard`);
    console.log(`Live Widget Demo: http://localhost:${PORT}/demo`);
  });
});
