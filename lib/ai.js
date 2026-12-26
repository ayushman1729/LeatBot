const STOP_WORDS = new Set([
  'the', 'is', 'in', 'at', 'of', 'a', 'an', 'and', 'or', 'to', 'for', 'with',
  'on', 'are', 'as', 'by', 'be', 'this', 'that', 'it', 'from', 'can', 'do',
  'does', 'you', 'your', 'we', 'our', 'me', 'my', 'i', 'how', 'what', 'when',
  'where', 'which', 'who', 'why', 'please', 'tell', 'about', 'have', 'has',
  'want', 'need', 'would', 'could', 'will', 'just', 'there', 'their', 'they',
  'hai', 'hain', 'ka', 'ki', 'ke', 'ko', 'se', 'me', 'mein', 'kya', 'kaise',
  'kitna', 'kitne', 'kitni', 'batao', 'btao', 'btyo', 'bata', 'bataiye',
  'karo', 'mujhe', 'apka', 'aapka', 'aapke', 'kon', 'kaun', 'konsi', 'kaunsi',
  'wala', 'wali', 'wale', 'chahiye', 'de', 'do', 'bataye', 'plz', 'pls'
]);

function tokenize(text = '') {
  return text
    .toLowerCase()
    // Normalize unit spacing like "100 cc" -> "100cc", "125 cc" -> "125cc"
    .replace(/(\d+)\s+(cc|km|kmpl|bhp|ps|l|rs|k)\b/g, '$1$2')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w));
}

function decodeHtmlEntities(str = '') {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function htmlToCleanText(html = '') {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const descMatch = html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([\s\S]*?)["']/i)
    || html.match(/<meta[^>]*content=["']([\s\S]*?)["'][^>]*name=["']description["']/i);

  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|p|div|li|h[1-6]|tr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const text = decodeHtmlEntities(cleaned)
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 20)
    .join('\n')
    .slice(0, 12000);

  return {
    title: titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '',
    description: descMatch ? decodeHtmlEntities(descMatch[1]).replace(/\s+/g, ' ').trim() : '',
    text
  };
}

function chunkText(text = '', maxLen = 700) {
  const paragraphs = text.split('\n').map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  let current = '';

  for (const para of paragraphs) {
    if ((current + '\n' + para).length > maxLen && current.length > 80) {
      chunks.push(current.trim());
      current = para;
    } else {
      current = current ? `${current}\n${para}` : para;
    }
  }
  if (current.trim().length > 20) {
    chunks.push(current.trim());
  }
  return chunks.slice(0, 20);
}

async function crawlWebsite(rawUrl) {
  let url = (rawUrl || '').trim();
  if (!url) throw new Error('Website URL is required.');
  if (!/^https?:\/\//i.test(url)) {
    url = 'https://' + url;
  }
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Only http and https URLs are supported.');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 9000);

  try {
    const res = await fetch(parsed.toString(), {
      signal: controller.signal,
      headers: {
        'User-Agent': 'LeadBotAI-Crawler/1.0 (+https://leadbot.ai)'
      }
    });
    if (!res.ok) {
      throw new Error(`Website returned HTTP ${res.status}`);
    }
    const html = await res.text();
    const { title, description, text } = htmlToCleanText(html);
    const chunks = chunkText(text, 700);
    return {
      url: parsed.toString(),
      title: title || parsed.hostname,
      description,
      chunks: chunks.length > 0 ? chunks : (description ? [description] : [])
    };
  } finally {
    clearTimeout(timeout);
  }
}

function extractLeadInfo(text = '') {
  const emailMatch = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  // Matches Indian 10-digit mobiles, +91 numbers, and general 8-15 digit phone numbers
  const phoneMatch = text.match(/(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3,5}\)?[\s.-]?)?\d{3,5}[\s.-]?\d{4,6}/);
  let phone = '';
  if (phoneMatch) {
    const digits = phoneMatch[0].replace(/\D/g, '');
    if (digits.length >= 10 && digits.length <= 15) {
      phone = phoneMatch[0].trim();
    }
  }

  let name = '';
  const namePatterns = [
    /(?:my name is|i am|i'm|this is|name\s*[:=-])\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/i,
    /(?:mera naam|main)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/i
  ];
  for (const regex of namePatterns) {
    const m = text.match(regex);
    if (m && m[1]) {
      const candidate = m[1].trim();
      const lower = candidate.toLowerCase();
      if (!['interested', 'looking', 'calling', 'asking', 'here', 'trying', 'not'].includes(lower)) {
        name = candidate.split(/\s+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
        break;
      }
    }
  }

  return {
    email: emailMatch ? emailMatch[0].toLowerCase() : '',
    phone,
    name,
    found: Boolean(emailMatch || phone)
  };
}

function scoreKnowledgeItem(queryTokens, item) {
  if (queryTokens.length === 0) return 0;
  const titleText = item.title || '';
  const questionText = item.question || '';
  const answerText = item.answer || '';

  const qTokens = new Set(tokenize(`${titleText} ${questionText}`));
  const aTokens = new Set(tokenize(answerText));
  const combined = `${titleText} ${questionText} ${answerText}`.toLowerCase();

  let score = 0;
  for (const token of queryTokens) {
    if (qTokens.has(token)) score += 3.2;
    else if (aTokens.has(token)) score += 1.6;
    else if (token.length >= 4 && combined.includes(token.slice(0, Math.max(4, token.length - 1)))) {
      score += 0.9;
    }
  }
  return score;
}

function extractBestSnippet(text = '', queryTokens = [], maxChars = 320) {
  const sentences = text
    .split(/(?<=[.!?।])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 15);
  if (sentences.length <= 1) return text.slice(0, maxChars);

  const scored = sentences
    .map((s, idx) => {
      const lower = s.toLowerCase();
      let hits = 0;
      for (const tok of queryTokens) {
        if (lower.includes(tok)) hits += 2;
        else if (tok.length >= 4 && lower.includes(tok.slice(0, tok.length - 1))) hits += 1;
      }
      return { s, idx, hits };
    })
    .filter((x) => x.hits > 0)
    .sort((a, b) => b.hits - a.hits || a.idx - b.idx);

  if (scored.length === 0) return '';
  let out = scored[0].s;
  if (scored.length > 1 && (out + ' ' + scored[1].s).length <= maxChars) {
    out += ' ' + scored[1].s;
  }
  return out;
}

function localAnswer({ bot, message, leadInfo }) {
  const lower = (message || '').toLowerCase().trim();
  const queryTokens = tokenize(message);
  const knowledge = Array.isArray(bot.knowledge) ? bot.knowledge : [];

  // Lead confirmation reply if contact details were just provided
  if (leadInfo.found) {
    const contactParts = [];
    if (leadInfo.phone) contactParts.push(leadInfo.phone);
    if (leadInfo.email) contactParts.push(leadInfo.email);
    const contactLabel = contactParts.join(' / ');
    const who = leadInfo.name ? ` ${leadInfo.name}` : '';

    // Check if the user ALSO asked a question in the same message
    let extraAnswer = '';
    const ranked = knowledge
      .map((item) => ({ item, score: scoreKnowledgeItem(queryTokens, item) }))
      .filter((x) => x.score >= 2.2)
      .sort((a, b) => b.score - a.score);
    if (ranked.length > 0) {
      const top = ranked[0].item;
      extraAnswer = top.type === 'faq'
        ? `${top.answer} `
        : `${extractBestSnippet(top.answer, queryTokens) || ''} `;
    }

    return {
      reply: `${extraAnswer}Thanks${who}! I've saved your contact details (${contactLabel}) for the ${bot.companyName} team. Someone will reach out to you shortly!`.trim(),
      confidence: 0.95,
      matchedSource: ranked[0]?.item?.title || 'lead-capture'
    };
  }

  // Greeting check
  if (/^(hi|hello|hey|namaste|good morning|good evening|hlo|yo)\b/.test(lower) && lower.split(/\s+/).length <= 4) {
    return {
      reply: bot.welcomeMessage || `Hello! Welcome to ${bot.companyName}. How can I help you today?`,
      confidence: 0.9,
      matchedSource: 'greeting'
    };
  }

  // Thanks check
  if (/^(thanks|thank you|thx|ok thanks|shukriya|dhanyavad)\b/.test(lower)) {
    return {
      reply: `You're welcome! Let me know if you need anything else from ${bot.companyName}, or leave your phone/email anytime for a callback.`,
      confidence: 0.9,
      matchedSource: 'thanks'
    };
  }

  // Score knowledge base items (prioritize exact FAQs over raw crawled homepage chunks)
  const ranked = knowledge
    .map((item) => {
      const base = scoreKnowledgeItem(queryTokens, item);
      const isFaq = item.type === 'faq';
      return { item, score: isFaq ? base * 1.25 : base, isFaq };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);

  const minThreshold = ranked[0]?.isFaq ? 1.8 : 2.6;
  if (ranked.length > 0 && ranked[0].score >= minThreshold) {
    const best = ranked[0].item;
    let reply = best.answer;

    // Avoid dumping giant raw crawled homepage chunks verbatim
    if (!best.isFaq && best.answer.length > 260) {
      const snippet = extractBestSnippet(best.answer, queryTokens, 320);
      if (!snippet) {
        return {
          reply: `I don't have an exact answer for that in ${bot.companyName}'s trained info yet. ${bot.capturePrompt || 'Please share your name and phone/email and our team will reply directly!'}`,
          confidence: 0.2,
          matchedSource: 'fallback'
        };
      }
      reply = snippet;
    }

    if (/book|call|contact|demo|quote|price|cost|buy|order|appointment/i.test(lower) && !/email|phone|number|whatsapp/i.test(reply)) {
      reply += `\n\n${bot.capturePrompt || 'Share your name and phone/email if you would like our team to reach out!'}`;
    }
    return {
      reply,
      confidence: Math.min(0.95, ranked[0].score / 6),
      matchedSource: best.title || best.question || 'knowledge-base'
    };
  }

  // Booking / contact intent fallback
  if (/book|call|contact|demo|quote|human|agent|support|help|callback/i.test(lower)) {
    return {
      reply: `I'd be happy to connect you with the ${bot.companyName} team! Please share your name along with your phone number or email address, and we will reach out shortly.`,
      confidence: 0.7,
      matchedSource: 'intent-contact'
    };
  }

  // General fallback
  return {
    reply: `I want to make sure you get the exact right answer from ${bot.companyName}. ${bot.capturePrompt || 'Please share your name and phone/email and our team will reply directly!'}`,
    confidence: 0.25,
    matchedSource: 'fallback'
  };
}

async function generateReply({ bot, message, history = [], geminiApiKey = '' }) {
  const leadInfo = extractLeadInfo(message);
  const apiKey = (geminiApiKey || process.env.GEMINI_API_KEY || '').trim();

  if (apiKey) {
    try {
      const kbContext = (bot.knowledge || [])
        .map((k, idx) => {
          const label = k.title || `Source ${idx + 1}`;
          const q = k.question ? `Q: ${k.question}\n` : '';
          return `[${label}]\n${q}A: ${k.answer}`;
        })
        .join('\n\n');

      const recentHistory = (history || [])
        .slice(-6)
        .map((m) => `${m.role === 'user' ? 'Visitor' : 'Assistant'}: ${m.text}`)
        .join('\n');

      const systemPrompt = [
        `You are the official AI support & lead-capture assistant for "${bot.companyName}".`,
        `Tone: ${bot.tone || 'friendly'}.`,
        bot.customInstructions ? `Custom Instructions from the business owner:\n${bot.customInstructions}` : '',
        `Answer concisely (2-4 sentences) ONLY using the Knowledge Base below.`,
        `If the answer isn't in the Knowledge Base, politely ask for the visitor's name and phone number or email so the team can follow up.`,
        leadInfo.found
          ? `The visitor just shared contact details (${[leadInfo.name, leadInfo.phone, leadInfo.email].filter(Boolean).join(', ')}). Confirm warmly that their details are saved for follow-up.`
          : '',
        `\n--- KNOWLEDGE BASE ---\n${kbContext || 'No knowledge added yet.'}`
      ].filter(Boolean).join('\n');

      const prompt = `${recentHistory ? recentHistory + '\n' : ''}Visitor: ${message}\nAssistant:`;

      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: systemPrompt }] },
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.4, maxOutputTokens: 1024 }
          })
        }
      );

      if (res.ok) {
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (text) {
          return {
            reply: text,
            confidence: 0.92,
            matchedSource: 'gemini-ai',
            engine: 'gemini',
            leadInfo
          };
        }
      }
    } catch (err) {
      // Gracefully fall back to local smart matcher
    }
  }

  const local = localAnswer({ bot, message, leadInfo });
  return {
    ...local,
    engine: 'local-matcher',
    leadInfo
  };
}

module.exports = {
  crawlWebsite,
  extractLeadInfo,
  generateReply
};
