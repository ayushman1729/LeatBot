const express = require('express');
const cors = require('cors');
const path = require('path');
const { initStore, getStorageMode, readDb, writeDb, genId, genToken, hashPassword, verifyPassword } = require('./lib/store');
const { crawlWebsite, generateReply } = require('./lib/ai');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ─── Domain Lock Helper ──────────────────────────────────────────────────────
function normalizeDomainList(raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[\n,]+/);
  return arr
    .map((d) => String(d).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, ''))
    .filter(Boolean);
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

  const reqHost = extractRequestHost(req);
  if (!reqHost) return true; // Direct API / local CLI test

  const serverHost = (req.get('host') || '').split(':')[0].toLowerCase();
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
  const user = (db.users || []).find((u) => u.id === session.userId);
  if (!user) {
    return res.status(401).json({ error: 'User account not found.' });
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
  res.json({ ok: true, service: 'LeadBot AI', auth: true, storage: getStorageMode(), timestamp: new Date().toISOString() });
});

// ─── Auth Routes ──────────────────────────────────────────────────────────────
app.post('/api/auth/register', (req, res) => {
  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');

  if (!name || name.length < 2) {
    return res.status(400).json({ error: 'Please enter your name.' });
  }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters.' });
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

  const token = genToken();
  db.sessions.push({ token, userId: user.id, createdAt: now });
  writeDb(db);

  res.status(201).json({ token, user: sanitizeUser(user) });
});

app.post('/api/auth/login', (req, res) => {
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

  const token = genToken();
  db.sessions.push({ token, userId: user.id, createdAt: new Date().toISOString() });
  writeDb(db);

  res.json({ token, user: sanitizeUser(user) });
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  const db = readDb();
  db.sessions = (db.sessions || []).filter((s) => s.token !== req.sessionToken);
  writeDb(db);
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: sanitizeUser(req.user) });
});

// ─── Settings (Protected) ─────────────────────────────────────────────────────
app.get('/api/settings', requireAuth, (req, res) => {
  const db = readDb();
  const key = db.settings.geminiApiKey || '';
  res.json({
    agencyName: db.settings.agencyName || 'LeadBot AI',
    currency: db.settings.currency || 'INR',
    plan: db.settings.plan || 'Pro',
    hasGeminiKey: Boolean(key || process.env.GEMINI_API_KEY),
    geminiKeyPreview: key ? `${key.slice(0, 6)}••••${key.slice(-4)}` : ''
  });
});

app.put('/api/settings', requireAuth, (req, res) => {
  const db = readDb();
  const { agencyName, currency, geminiApiKey, clearGeminiKey } = req.body || {};
  if (typeof agencyName === 'string') db.settings.agencyName = agencyName.trim() || 'LeadBot AI';
  if (typeof currency === 'string' && ['INR', 'USD'].includes(currency)) db.settings.currency = currency;
  if (clearGeminiKey) {
    db.settings.geminiApiKey = '';
  } else if (typeof geminiApiKey === 'string' && geminiApiKey.trim().length > 0) {
    db.settings.geminiApiKey = geminiApiKey.trim();
  }
  writeDb(db);
  res.json({
    ok: true,
    hasGeminiKey: Boolean(db.settings.geminiApiKey || process.env.GEMINI_API_KEY),
    agencyName: db.settings.agencyName,
    currency: db.settings.currency
  });
});

app.post('/api/settings/test-gemini', requireAuth, async (req, res) => {
  const db = readDb();
  const apiKey = (req.body?.geminiApiKey || db.settings.geminiApiKey || process.env.GEMINI_API_KEY || '').trim();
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
      : ['What are your prices?', 'How does this work?', 'I want to talk to your team'],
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
    return res.status(403).json({ error: 'This LeadBot script is locked to an authorized domain.' });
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
app.post('/api/widget/:botId/lead', (req, res) => {
  const db = readDb();
  const bot = db.bots.find((b) => b.id === req.params.botId);
  if (!bot) return res.status(404).json({ error: 'Bot not found' });
  if (!isDomainAllowed(bot, req)) {
    return res.status(403).json({ error: 'This LeadBot script is locked to an authorized domain.' });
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
app.post('/api/chat/:botId', async (req, res) => {
  const db = readDb();
  const bot = db.bots.find((b) => b.id === req.params.botId);
  if (!bot) return res.status(404).json({ error: 'Bot not found' });
  if (!isDomainAllowed(bot, req)) {
    return res.status(403).json({ error: 'This LeadBot script is locked to an authorized domain.' });
  }

  const message = (req.body?.message || '').toString().trim();
  const visitorId = (req.body?.visitorId || genId('vis')).toString();
  const sourceUrl = (req.body?.sourceUrl || '').toString().slice(0, 300);
  if (!message) return res.status(400).json({ error: 'Message is required' });

  const now = new Date().toISOString();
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
    geminiApiKey: db.settings?.geminiApiKey || ''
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

// ─── Clean Page Routes ────────────────────────────────────────────────────────
app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.get('/dashboard', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});

app.get('/demo', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'demo.html'));
});

initStore().then(() => {
  app.listen(PORT, () => {
    console.log(`LeadBot AI running at http://localhost:${PORT} (storage: ${getStorageMode()})`);
    console.log(`Login: http://localhost:${PORT}/login`);
    console.log(`Dashboard: http://localhost:${PORT}/dashboard`);
    console.log(`Live Widget Demo: http://localhost:${PORT}/demo`);
  });
});
