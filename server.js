const express = require('express');
const cors = require('cors');
const path = require('path');
const { readDb, writeDb, genId } = require('./lib/store');
const { crawlWebsite, generateReply } = require('./lib/ai');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ─── Health & Settings ────────────────────────────────────────────────────────
app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'LeadBot AI', timestamp: new Date().toISOString() });
});

app.get('/api/settings', (req, res) => {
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

app.put('/api/settings', (req, res) => {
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

// ─── Dashboard Stats ──────────────────────────────────────────────────────────
app.get('/api/stats', (req, res) => {
  const db = readDb();
  const totalBots = db.bots.length;
  const totalLeads = db.leads.length;
  const totalChats = db.bots.reduce((sum, b) => sum + (b.stats?.totalChats || 0), 0);
  const totalMessages = db.bots.reduce((sum, b) => sum + (b.stats?.totalMessages || 0), 0);
  const newLeads = db.leads.filter((l) => l.status === 'new').length;
  const qualifiedLeads = db.leads.filter((l) => l.status === 'qualified').length;
  const conversionRate = totalChats > 0 ? Math.min(100, Math.round((totalLeads / totalChats) * 1000) / 10) : 0;
  res.json({ totalBots, totalLeads, totalChats, totalMessages, newLeads, qualifiedLeads, conversionRate });
});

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
  // Always allow owner's own dashboard / demo preview and localhost testing
  if (reqHost === serverHost || reqHost === 'localhost' || reqHost === '127.0.0.1') {
    return true;
  }

  return allowed.some((domain) => reqHost === domain || reqHost.endsWith('.' + domain));
}

// ─── Bots CRUD ────────────────────────────────────────────────────────────────
app.get('/api/bots', (req, res) => {
  const db = readDb();
  const bots = db.bots.map((bot) => ({
    ...bot,
    leadsCount: db.leads.filter((l) => l.botId === bot.id).length,
    knowledgeCount: (bot.knowledge || []).length
  }));
  res.json(bots);
});

app.get('/api/bots/:id', (req, res) => {
  const db = readDb();
  const bot = db.bots.find((b) => b.id === req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot not found' });
  res.json({
    ...bot,
    leadsCount: db.leads.filter((l) => l.botId === bot.id).length
  });
});

app.post('/api/bots', (req, res) => {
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
    starterQuestions,
    allowedDomains
  } = req.body || {};

  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Bot name is required' });
  }

  const now = new Date().toISOString();
  const bot = {
    id: genId('bot'),
    name: name.trim(),
    companyName: (companyName || name).trim(),
    websiteUrl: (websiteUrl || '').trim(),
    allowedDomains: normalizeDomainList(allowedDomains).join(', '),
    accentColor: /^#[0-9a-fA-F]{6}$/.test(accentColor || '') ? accentColor : '#6366f1',
    welcomeMessage: (welcomeMessage || `Hi there! Welcome to ${(companyName || name).trim()}. How can I help you today?`).trim(),
    placeholder: (placeholder || 'Ask a question or leave your phone/email...').trim(),
    tone: ['friendly', 'professional', 'concise'].includes(tone) ? tone : 'friendly',
    capturePrompt: (capturePrompt || 'Share your name and phone/email and our team will reach out shortly!').trim(),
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

app.put('/api/bots/:id', (req, res) => {
  const db = readDb();
  const bot = db.bots.find((b) => b.id === req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot not found' });

  const fields = ['name', 'companyName', 'websiteUrl', 'accentColor', 'welcomeMessage', 'placeholder', 'tone', 'capturePrompt'];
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

app.delete('/api/bots/:id', (req, res) => {
  const db = readDb();
  const idx = db.bots.findIndex((b) => b.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Bot not found' });
  const [removed] = db.bots.splice(idx, 1);
  db.leads = db.leads.filter((l) => l.botId !== removed.id);
  db.conversations = db.conversations.filter((c) => c.botId !== removed.id);
  writeDb(db);
  res.json({ ok: true, id: removed.id });
});

// ─── Knowledge Base & URL Crawler ─────────────────────────────────────────────
app.post('/api/bots/:id/knowledge', (req, res) => {
  const db = readDb();
  const bot = db.bots.find((b) => b.id === req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot not found' });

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

app.delete('/api/bots/:id/knowledge/:kbId', (req, res) => {
  const db = readDb();
  const bot = db.bots.find((b) => b.id === req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot not found' });

  const before = (bot.knowledge || []).length;
  bot.knowledge = (bot.knowledge || []).filter((k) => k.id !== req.params.kbId);
  if (bot.knowledge.length === before) return res.status(404).json({ error: 'Entry not found' });
  bot.updatedAt = new Date().toISOString();
  writeDb(db);
  res.json({ ok: true });
});

app.post('/api/bots/:id/crawl', async (req, res) => {
  const db = readDb();
  const bot = db.bots.find((b) => b.id === req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot not found' });

  const targetUrl = req.body?.url || bot.websiteUrl;
  try {
    const result = await crawlWebsite(targetUrl);
    const now = new Date().toISOString();
    const added = [];

    if (result.description) {
      const entry = {
        id: genId('kb'),
        type: 'text',
        title: `${result.title} — Overview`,
        question: `What does ${result.title} do?`,
        answer: result.description,
        source: result.url,
        createdAt: now
      };
      added.push(entry);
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

    bot.knowledge = [...added, ...(bot.knowledge || [])];
    bot.websiteUrl = result.url;
    bot.updatedAt = now;
    writeDb(db);
    res.json({ ok: true, url: result.url, title: result.title, addedCount: added.length, entries: added });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to crawl website' });
  }
});

// ─── Public Widget Config ─────────────────────────────────────────────────────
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

// ─── Public AI Chat Endpoint ──────────────────────────────────────────────────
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
      messages: [
        { role: 'assistant', text: bot.welcomeMessage, ts: now }
      ],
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
        l.conversationId === conv.id
      )
    );

    if (existing) {
      if (result.leadInfo.name && !existing.name) existing.name = result.leadInfo.name;
      if (result.leadInfo.email && !existing.email) existing.email = result.leadInfo.email;
      if (result.leadInfo.phone && !existing.phone) existing.phone = result.leadInfo.phone;
      existing.lastMessage = message;
      capturedLead = existing;
    } else {
      capturedLead = {
        id: genId('lead'),
        botId: bot.id,
        botName: bot.companyName || bot.name,
        conversationId: conv.id,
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

// ─── Leads CRM Endpoints ──────────────────────────────────────────────────────
app.get('/api/leads', (req, res) => {
  const db = readDb();
  const { botId, status, q } = req.query;
  let leads = [...db.leads];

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

app.put('/api/leads/:id', (req, res) => {
  const db = readDb();
  const lead = db.leads.find((l) => l.id === req.params.id);
  if (!lead) return res.status(404).json({ error: 'Lead not found' });
  const { status } = req.body || {};
  if (['new', 'contacted', 'qualified', 'closed'].includes(status)) {
    lead.status = status;
  }
  writeDb(db);
  res.json(lead);
});

app.delete('/api/leads/:id', (req, res) => {
  const db = readDb();
  const before = db.leads.length;
  db.leads = db.leads.filter((l) => l.id !== req.params.id);
  if (db.leads.length === before) return res.status(404).json({ error: 'Lead not found' });
  writeDb(db);
  res.json({ ok: true });
});

app.get('/api/leads/export.csv', (req, res) => {
  const db = readDb();
  const escapeCsv = (val = '') => `"${String(val).replace(/"/g, '""')}"`;
  const headers = ['Name', 'Phone', 'Email', 'Bot', 'Status', 'Message', 'Source URL', 'Created At'];
  const rows = db.leads.map((l) => [
    l.name, l.phone, l.email, l.botName, l.status, l.lastMessage, l.sourceUrl, l.createdAt
  ].map(escapeCsv).join(','));

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="leadbot-leads.csv"');
  res.send([headers.join(','), ...rows].join('\n'));
});

app.get('/api/conversations/:id', (req, res) => {
  const db = readDb();
  const conv = db.conversations.find((c) => c.id === req.params.id);
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });
  res.json(conv);
});

// ─── Clean Page Routes ────────────────────────────────────────────────────────
app.get('/dashboard', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});

app.get('/demo', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'demo.html'));
});

app.listen(PORT, () => {
  console.log(`LeadBot AI running at http://localhost:${PORT}`);
  console.log(`Dashboard: http://localhost:${PORT}/dashboard`);
  console.log(`Live Widget Demo: http://localhost:${PORT}/demo`);
});
