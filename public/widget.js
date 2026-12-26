(function () {
  if (window.__LEADBOT_WIDGET_LOADED__) return;
  window.__LEADBOT_WIDGET_LOADED__ = true;

  const currentScript = document.currentScript || (function () {
    const scripts = document.getElementsByTagName('script');
    return scripts[scripts.length - 1];
  })();

  const scriptUrl = new URL(currentScript ? currentScript.src : window.location.href);
  const botId = currentScript?.getAttribute('data-bot-id') || scriptUrl.searchParams.get('botId') || 'bot_demo_aura';
  const apiBase = currentScript?.getAttribute('data-api-base') || scriptUrl.origin;

  const storageKey = `leadbot_visitor_${botId}`;
  let visitorId = '';
  try {
    visitorId = localStorage.getItem(storageKey) || '';
    if (!visitorId) {
      visitorId = 'vis_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      localStorage.setItem(storageKey, visitorId);
    }
  } catch (e) {
    visitorId = 'vis_' + Math.random().toString(36).slice(2, 10);
  }

  let config = {
    companyName: 'AI Support',
    accentColor: '#6366f1',
    welcomeMessage: 'Hi! How can I help you today?',
    placeholder: 'Type a message or leave your phone/email...',
    starterQuestions: []
  };

  let isOpen = false;
  let hasStarted = false;
  let isSending = false;
  const profileKey = `leadbot_profile_${botId}`;
  let visitorProfile = null;
  try {
    const saved = localStorage.getItem(profileKey);
    if (saved) visitorProfile = JSON.parse(saved);
  } catch (e) {}

  // Create isolated Shadow DOM host so host website CSS never breaks the widget
  const host = document.createElement('div');
  host.id = 'leadbot-ai-widget-host';
  document.body.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  shadow.appendChild(style);

  const root = document.createElement('div');
  shadow.appendChild(root);

  function renderStyles(accent) {
    style.textContent = `
      * { box-sizing: border-box; font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
      .lb-launcher {
        position: fixed; bottom: 22px; right: 22px; z-index: 2147483000;
        width: 58px; height: 58px; border-radius: 50%; border: none; cursor: pointer;
        background: ${accent}; color: #fff;
        box-shadow: 0 12px 30px rgba(15, 23, 42, 0.28), 0 0 0 1px rgba(255,255,255,0.18) inset;
        display: flex; align-items: center; justify-content: center;
        transition: transform 0.2s ease, box-shadow 0.2s ease;
      }
      .lb-launcher:hover { transform: translateY(-2px) scale(1.04); box-shadow: 0 16px 36px rgba(15, 23, 42, 0.34); }
      .lb-launcher svg { width: 26px; height: 26px; }
      .lb-window {
        position: fixed; bottom: 92px; right: 22px; z-index: 2147483000;
        width: 372px; max-width: calc(100vw - 28px);
        height: 530px; max-height: calc(100vh - 118px);
        background: #ffffff; border-radius: 20px; overflow: hidden;
        box-shadow: 0 24px 60px rgba(15, 23, 42, 0.28), 0 0 0 1px rgba(15, 23, 42, 0.08);
        display: flex; flex-direction: column;
        opacity: 0; pointer-events: none; transform: translateY(14px) scale(0.97);
        transition: opacity 0.22s ease, transform 0.22s ease;
      }
      .lb-window.open { opacity: 1; pointer-events: auto; transform: translateY(0) scale(1); }
      .lb-header {
        background: ${accent}; color: #fff; padding: 16px 18px;
        display: flex; align-items: center; justify-content: space-between; gap: 12px;
      }
      .lb-header-info { display: flex; align-items: center; gap: 11px; min-width: 0; }
      .lb-avatar {
        width: 38px; height: 38px; border-radius: 12px; background: rgba(255,255,255,0.22);
        display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 16px; flex-shrink: 0;
      }
      .lb-title { font-size: 15px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .lb-status { font-size: 12px; opacity: 0.92; display: flex; align-items: center; gap: 5px; margin-top: 2px; }
      .lb-dot { width: 7px; height: 7px; border-radius: 50%; background: #4ade80; box-shadow: 0 0 0 3px rgba(74,222,128,0.28); }
      .lb-close {
        background: rgba(255,255,255,0.16); border: none; color: #fff; width: 32px; height: 32px;
        border-radius: 10px; cursor: pointer; display: flex; align-items: center; justify-content: center;
      }
      .lb-close:hover { background: rgba(255,255,255,0.26); }
      .lb-messages {
        flex: 1; overflow-y: auto; padding: 16px; background: #f8fafc;
        display: flex; flex-direction: column; gap: 10px;
      }
      .lb-msg {
        max-width: 84%; padding: 10px 13px; border-radius: 14px; font-size: 13.5px; line-height: 1.48;
        white-space: pre-wrap; word-wrap: break-word;
      }
      .lb-msg.bot {
        align-self: flex-start; background: #ffffff; color: #0f172a;
        border: 1px solid #e2e8f0; border-bottom-left-radius: 4px;
        box-shadow: 0 2px 6px rgba(15, 23, 42, 0.04);
      }
      .lb-msg.user {
        align-self: flex-end; background: ${accent}; color: #ffffff;
        border-bottom-right-radius: 4px;
      }
      .lb-lead-pill {
        align-self: center; font-size: 11.5px; font-weight: 600;
        color: #166534; background: #dcfce7; border: 1px solid #bbf7d0;
        padding: 4px 10px; border-radius: 999px; margin-top: 2px;
      }
      .lb-starters { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
      .lb-chip {
        background: #ffffff; border: 1px solid #cbd5e1; color: #1e293b;
        border-radius: 999px; padding: 6px 11px; font-size: 12px; cursor: pointer;
        transition: all 0.15s ease;
      }
      .lb-chip:hover { border-color: ${accent}; color: ${accent}; background: #eef2ff; }
      .lb-typing {
        align-self: flex-start; background: #fff; border: 1px solid #e2e8f0;
        border-radius: 14px; padding: 10px 14px; display: flex; gap: 4px;
      }
      .lb-typing span {
        width: 6px; height: 6px; border-radius: 50%; background: #94a3b8;
        animation: lbBounce 1.2s infinite ease-in-out;
      }
      .lb-typing span:nth-child(2) { animation-delay: 0.15s; }
      .lb-typing span:nth-child(3) { animation-delay: 0.3s; }
      @keyframes lbBounce {
        0%, 80%, 100% { transform: translateY(0); opacity: 0.5; }
        40% { transform: translateY(-4px); opacity: 1; }
      }
      .lb-form {
        padding: 12px; background: #ffffff; border-top: 1px solid #e2e8f0;
        display: flex; align-items: center; gap: 8px;
      }
      .lb-input {
        flex: 1; border: 1px solid #cbd5e1; border-radius: 12px; padding: 10px 13px;
        font-size: 13.5px; color: #0f172a; outline: none; background: #f8fafc;
      }
      .lb-input:focus { border-color: ${accent}; background: #fff; }
      .lb-send {
        width: 40px; height: 40px; border-radius: 12px; border: none; cursor: pointer;
        background: ${accent}; color: #fff; display: flex; align-items: center; justify-content: center;
        flex-shrink: 0; transition: opacity 0.15s ease;
      }
      .lb-send:disabled { opacity: 0.5; cursor: not-allowed; }
      .lb-footer {
        background: #ffffff; text-align: center; font-size: 11px; color: #64748b;
        padding: 0 12px 9px;
      }
      .lb-footer a { color: ${accent}; text-decoration: none; font-weight: 600; }
      .lb-prechat {
        flex: 1; padding: 22px 20px; background: #f8fafc;
        display: flex; flex-direction: column; justify-content: center; gap: 12px;
      }
      .lb-prechat h3 { font-size: 16px; color: #0f172a; margin: 0; }
      .lb-prechat p { font-size: 13px; color: #475569; margin: 0 0 4px; line-height: 1.45; }
      .lb-prechat input {
        width: 100%; border: 1px solid #cbd5e1; border-radius: 10px; padding: 10px 12px;
        font-size: 13.5px; color: #0f172a; outline: none; background: #fff;
      }
      .lb-prechat input:focus { border-color: ${accent}; }
      .lb-prechat-err {
        font-size: 12px; color: #b91c1c; background: #fef2f2; border: 1px solid #fecaca;
        border-radius: 8px; padding: 7px 10px; display: none;
      }
      .lb-prechat-btn {
        width: 100%; border: none; border-radius: 10px; padding: 11px 14px;
        background: ${accent}; color: #fff; font-size: 14px; font-weight: 700; cursor: pointer;
      }
      .lb-prechat-btn:disabled { opacity: 0.6; cursor: not-allowed; }
    `;
  }

  function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  function mountUI() {
    renderStyles(config.accentColor || '#6366f1');
    const initials = (config.companyName || 'AI').slice(0, 1).toUpperCase();

    root.innerHTML = `
      <div class="lb-window" id="lb-window">
        <div class="lb-header">
          <div class="lb-header-info">
            <div class="lb-avatar">${escapeHtml(initials)}</div>
            <div style="min-width:0">
              <div class="lb-title">${escapeHtml(config.companyName || 'AI Support')}</div>
              <div class="lb-status"><span class="lb-dot"></span> Online · Replies instantly</div>
            </div>
          </div>
          <button class="lb-close" id="lb-close" aria-label="Close chat">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M18 6L6 18M6 6l12 12"/></svg>
          </button>
        </div>
        <div class="lb-prechat" id="lb-prechat" style="display:none;">
          <h3>Start a conversation</h3>
          <p>Enter your details to connect directly with ${escapeHtml(config.companyName || 'our team')}.</p>
          <div class="lb-prechat-err" id="lb-prechat-err"></div>
          <input id="lb-pre-name" type="text" placeholder="Your full name *" autocomplete="name" />
          <input id="lb-pre-email" type="email" placeholder="Your email address *" autocomplete="email" />
          <input id="lb-pre-phone" type="tel" placeholder="Phone / WhatsApp (optional)" autocomplete="tel" />
          <button class="lb-prechat-btn" id="lb-pre-submit" type="button">Connect now →</button>
        </div>
        <div class="lb-messages" id="lb-messages"></div>
        <form class="lb-form" id="lb-form">
          <input class="lb-input" id="lb-input" type="text" placeholder="${escapeHtml(config.placeholder || 'Type a message...')}" autocomplete="off" />
          <button class="lb-send" id="lb-send" type="submit" aria-label="Send">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M22 2L11 13M22 2l-7 20-4-9-9-4 20-7z"/></svg>
          </button>
        </form>
        <div class="lb-footer">Powered by <a href="${apiBase}" target="_blank" rel="noopener">LeadBot AI</a></div>
      </div>
      <button class="lb-launcher" id="lb-launcher" aria-label="Open chat">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>
        </svg>
      </button>
    `;

    const win = shadow.getElementById('lb-window');
    const launcher = shadow.getElementById('lb-launcher');
    const closeBtn = shadow.getElementById('lb-close');
    const messagesEl = shadow.getElementById('lb-messages');
    const prechatEl = shadow.getElementById('lb-prechat');
    const preErr = shadow.getElementById('lb-prechat-err');
    const preName = shadow.getElementById('lb-pre-name');
    const preEmail = shadow.getElementById('lb-pre-email');
    const prePhone = shadow.getElementById('lb-pre-phone');
    const preSubmit = shadow.getElementById('lb-pre-submit');
    const form = shadow.getElementById('lb-form');
    const input = shadow.getElementById('lb-input');
    const sendBtn = shadow.getElementById('lb-send');

    function showChatMode() {
      prechatEl.style.display = 'none';
      messagesEl.style.display = 'flex';
      form.style.display = 'flex';
    }

    function showPrechatMode() {
      prechatEl.style.display = 'flex';
      messagesEl.style.display = 'none';
      form.style.display = 'none';
      setTimeout(() => preName.focus(), 140);
    }

    function scrollBottom() {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }

    function addMessage(role, text) {
      const div = document.createElement('div');
      div.className = `lb-msg ${role}`;
      div.textContent = text;
      messagesEl.appendChild(div);
      scrollBottom();
    }

    function showLeadSavedBadge() {
      const pill = document.createElement('div');
      pill.className = 'lb-lead-pill';
      pill.textContent = '✓ Contact details saved for follow-up';
      messagesEl.appendChild(pill);
      scrollBottom();
    }

    function renderInitial(customGreeting) {
      if (hasStarted) return;
      hasStarted = true;
      showChatMode();
      if (customGreeting) {
        addMessage('bot', customGreeting);
        showLeadSavedBadge();
      } else if (visitorProfile && visitorProfile.name) {
        addMessage('bot', `Dear ${visitorProfile.name}, you are now connected with ${config.companyName}. How can I help you today?`);
      } else {
        addMessage('bot', config.welcomeMessage);
      }
      if (Array.isArray(config.starterQuestions) && config.starterQuestions.length > 0) {
        const startersWrap = document.createElement('div');
        startersWrap.className = 'lb-starters';
        config.starterQuestions.forEach((q) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'lb-chip';
          btn.textContent = q;
          btn.addEventListener('click', () => {
            startersWrap.remove();
            sendMessage(q);
          });
          startersWrap.appendChild(btn);
        });
        messagesEl.appendChild(startersWrap);
        scrollBottom();
      }
    }

    function toggle(force) {
      isOpen = typeof force === 'boolean' ? force : !isOpen;
      win.classList.toggle('open', isOpen);
      if (isOpen) {
        if (visitorProfile && visitorProfile.email) {
          renderInitial();
          setTimeout(() => input.focus(), 160);
        } else {
          showPrechatMode();
        }
      }
    }

    preSubmit.addEventListener('click', async () => {
      preErr.style.display = 'none';
      const name = (preName.value || '').trim();
      const email = (preEmail.value || '').trim().toLowerCase();
      const phone = (prePhone.value || '').trim();

      if (!name || name.length < 2) {
        preErr.textContent = 'Please enter your valid name.';
        preErr.style.display = 'block';
        return;
      }
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        preErr.textContent = 'Please enter a valid email address.';
        preErr.style.display = 'block';
        return;
      }

      preSubmit.disabled = true;
      preSubmit.textContent = 'Connecting...';
      try {
        const res = await fetch(`${apiBase}/api/widget/${encodeURIComponent(botId)}/lead`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, email, phone, visitorId, sourceUrl: window.location.href })
        });
        const data = await res.json();
        if (!res.ok) {
          preErr.textContent = data.error || 'Could not validate details.';
          preErr.style.display = 'block';
          return;
        }
        visitorProfile = { name: data.name, email: data.email, phone };
        try { localStorage.setItem(profileKey, JSON.stringify(visitorProfile)); } catch (e) {}
        renderInitial(data.greeting);
        setTimeout(() => input.focus(), 120);
      } catch (err) {
        preErr.textContent = 'Connection error. Please try again.';
        preErr.style.display = 'block';
      } finally {
        preSubmit.disabled = false;
        preSubmit.textContent = 'Connect now →';
      }
    });

    async function sendMessage(text) {
      const clean = (text || '').trim();
      if (!clean || isSending) return;
      isSending = true;
      sendBtn.disabled = true;
      addMessage('user', clean);
      input.value = '';

      const typing = document.createElement('div');
      typing.className = 'lb-typing';
      typing.innerHTML = '<span></span><span></span><span></span>';
      messagesEl.appendChild(typing);
      scrollBottom();

      try {
        const res = await fetch(`${apiBase}/api/chat/${encodeURIComponent(botId)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: clean,
            visitorId,
            sourceUrl: window.location.href
          })
        });
        const data = await res.json();
        typing.remove();
        if (!res.ok) {
          addMessage('bot', data.error || 'Sorry, something went wrong.');
        } else {
          addMessage('bot', data.reply);
          if (data.leadCaptured) showLeadSavedBadge();
        }
      } catch (err) {
        typing.remove();
        addMessage('bot', 'Could not reach the assistant right now. Please try again.');
      } finally {
        isSending = false;
        sendBtn.disabled = false;
        input.focus();
      }
    }

    launcher.addEventListener('click', () => toggle());
    closeBtn.addEventListener('click', () => toggle(false));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      sendMessage(input.value);
    });

    // Optional auto-open via ?open=1
    if (scriptUrl.searchParams.get('open') === '1') {
      toggle(true);
    }
  }

  fetch(`${apiBase}/api/widget/${encodeURIComponent(botId)}/config`)
    .then((r) => {
      if (r.status === 403) {
        console.warn('[LeadBot] Blocked: this script is locked to another domain.');
        return { __blocked: true };
      }
      return r.ok ? r.json() : null;
    })
    .then((data) => {
      if (data && data.__blocked) return;
      if (data) config = { ...config, ...data };
      mountUI();
    })
    .catch(() => mountUI());
})();
