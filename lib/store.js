const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'db.json');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const derived = crypto.scryptSync(String(password), salt, 64);
  const storedBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

function createSeedData() {
  const demoBotId = 'bot_demo_aura';
  const adminUserId = 'usr_admin_demo';
  const now = new Date();
  const hoursAgo = (h) => new Date(now.getTime() - h * 3600 * 1000).toISOString();

  return {
    users: [
      {
        id: adminUserId,
        name: 'LeadBot Admin',
        email: 'admin@leadbot.ai',
        passwordHash: hashPassword('LeadBot@2026'),
        createdAt: hoursAgo(96)
      }
    ],
    sessions: [],
    settings: {
      geminiApiKey: '',
      agencyName: 'LeadBot AI',
      currency: 'INR',
      plan: 'Pro'
    },
    bots: [
      {
        id: demoBotId,
        ownerId: adminUserId,
        name: 'Nova Dental Studio',
        companyName: 'Nova Dental Studio',
        websiteUrl: 'https://novadental.example.com',
        accentColor: '#6366f1',
        welcomeMessage: 'Hi there! Welcome to Nova Dental Studio. Ask me about prices, timings, or book an appointment.',
        placeholder: 'Ask about pricing, timings, or leave your number...',
        tone: 'friendly',
        starterQuestions: [
          'What are your clinic timings?',
          'How much does teeth whitening cost?',
          'I want to book a consultation'
        ],
        capturePrompt: 'Want our team to call you back? Just share your name and phone number or email!',
        knowledge: [
          {
            id: 'kb_1',
            type: 'faq',
            title: 'Clinic Timings & Location',
            question: 'What are your clinic timings and address?',
            answer: 'We are open Monday to Saturday from 9:30 AM to 8:00 PM, and Sunday from 10:00 AM to 2:00 PM. Located at Sector 18, Main Market, Noida (near Metro Gate 2).',
            source: 'manual',
            createdAt: hoursAgo(72)
          },
          {
            id: 'kb_2',
            type: 'faq',
            title: 'Teeth Whitening Price',
            question: 'How much does teeth whitening cost?',
            answer: 'Professional laser teeth whitening costs ₹4,999 for a full session (45 minutes). We also offer a scaling + polishing combo for ₹1,499.',
            source: 'manual',
            createdAt: hoursAgo(70)
          },
          {
            id: 'kb_3',
            type: 'faq',
            title: 'Braces & Aligners Pricing',
            question: 'Do you offer invisible aligners or braces?',
            answer: 'Yes! Metal braces start at ₹25,000 and clear invisible aligners start at ₹48,000 with easy 0% EMI options over 6 to 12 months.',
            source: 'manual',
            createdAt: hoursAgo(68)
          },
          {
            id: 'kb_4',
            type: 'faq',
            title: 'Booking & Consultation',
            question: 'How do I book an appointment or consultation?',
            answer: 'Your first digital consultation & checkup is ₹300 (waived if you start a treatment). Drop your name and phone number right here and our front desk will confirm your slot on WhatsApp within 10 minutes!',
            source: 'manual',
            createdAt: hoursAgo(60)
          },
          {
            id: 'kb_5',
            type: 'text',
            title: 'Emergency & Refund Policy',
            question: '',
            answer: 'For dental emergencies (severe pain, broken tooth, swelling), we provide same-day priority slots. Cancellations or reschedules made at least 4 hours before the appointment are 100% free with full refund.',
            source: 'manual',
            createdAt: hoursAgo(50)
          }
        ],
        stats: {
          totalChats: 142,
          totalMessages: 618
        },
        createdAt: hoursAgo(96),
        updatedAt: hoursAgo(1)
      }
    ],
    conversations: [
      {
        id: 'conv_demo_1',
        botId: demoBotId,
        visitorId: 'vis_101',
        messages: [
          { role: 'assistant', text: 'Hi there! Welcome to Nova Dental Studio. Ask me about prices, timings, or book an appointment.', ts: hoursAgo(4) },
          { role: 'user', text: 'How much does teeth whitening cost?', ts: hoursAgo(4) },
          { role: 'assistant', text: 'Professional laser teeth whitening costs ₹4,999 for a full session (45 minutes). We also offer a scaling + polishing combo for ₹1,499.', ts: hoursAgo(4) },
          { role: 'user', text: 'Nice, my name is Priya Sharma and my number is 9876543210. Please book Saturday.', ts: hoursAgo(4) },
          { role: 'assistant', text: 'Thanks Priya Sharma! I have saved your contact details (9876543210) and sent them to the Nova Dental Studio team. They will reach out shortly to confirm your slot!', ts: hoursAgo(4) }
        ],
        createdAt: hoursAgo(4),
        updatedAt: hoursAgo(4)
      },
      {
        id: 'conv_demo_2',
        botId: demoBotId,
        visitorId: 'vis_102',
        messages: [
          { role: 'assistant', text: 'Hi there! Welcome to Nova Dental Studio. Ask me about prices, timings, or book an appointment.', ts: hoursAgo(18) },
          { role: 'user', text: 'Do you offer invisible aligners? Email me at rohit.verma@example.com', ts: hoursAgo(18) },
          { role: 'assistant', text: 'Yes! Metal braces start at ₹25,000 and clear invisible aligners start at ₹48,000 with easy 0% EMI options over 6 to 12 months. I also saved your email (rohit.verma@example.com) so our team can share the brochure.', ts: hoursAgo(18) }
        ],
        createdAt: hoursAgo(18),
        updatedAt: hoursAgo(18)
      }
    ],
    leads: [
      {
        id: 'lead_demo_1',
        botId: demoBotId,
        botName: 'Nova Dental Studio',
        conversationId: 'conv_demo_1',
        name: 'Priya Sharma',
        email: '',
        phone: '9876543210',
        lastMessage: 'Nice, my name is Priya Sharma and my number is 9876543210. Please book Saturday.',
        status: 'new',
        sourceUrl: 'https://novadental.example.com/whitening',
        createdAt: hoursAgo(4)
      },
      {
        id: 'lead_demo_2',
        botId: demoBotId,
        botName: 'Nova Dental Studio',
        conversationId: 'conv_demo_2',
        name: 'Rohit Verma',
        email: 'rohit.verma@example.com',
        phone: '',
        lastMessage: 'Do you offer invisible aligners? Email me at rohit.verma@example.com',
        status: 'contacted',
        sourceUrl: 'https://novadental.example.com/aligners',
        createdAt: hoursAgo(18)
      },
      {
        id: 'lead_demo_3',
        botId: demoBotId,
        botName: 'Nova Dental Studio',
        conversationId: '',
        name: 'Ananya Mehta',
        email: 'ananya.m@example.com',
        phone: '9811223344',
        lastMessage: 'Looking for consultation for root canal this week.',
        status: 'qualified',
        sourceUrl: 'https://novadental.example.com/contact',
        createdAt: hoursAgo(30)
      }
    ]
  };
}

function ensureDb() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(DB_PATH)) {
    const seed = createSeedData();
    fs.writeFileSync(DB_PATH, JSON.stringify(seed, null, 2), 'utf8');
    return seed;
  }
  try {
    const raw = fs.readFileSync(DB_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.users)) parsed.users = [];
    if (!Array.isArray(parsed.sessions)) parsed.sessions = [];
    if (!Array.isArray(parsed.bots)) parsed.bots = [];
    if (!Array.isArray(parsed.leads)) parsed.leads = [];
    if (!Array.isArray(parsed.conversations)) parsed.conversations = [];
    if (!Array.isArray(parsed.queries)) parsed.queries = [];
    if (!parsed.settings) parsed.settings = { geminiApiKey: '', agencyName: 'LeadBot AI', currency: 'INR', plan: 'Pro' };
    return parsed;
  } catch (err) {
    const seed = createSeedData();
    fs.writeFileSync(DB_PATH, JSON.stringify(seed, null, 2), 'utf8');
    return seed;
  }
}

function readDb() {
  return ensureDb();
}

function writeDb(db) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2), 'utf8');
}

function genId(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function genToken() {
  return crypto.randomBytes(24).toString('hex');
}

module.exports = {
  readDb,
  writeDb,
  genId,
  genToken,
  hashPassword,
  verifyPassword,
  DB_PATH
};
