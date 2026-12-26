# LeatBot AI

Self-hosted AI Support & Lead-Capture Chatbot SaaS platform with:
- Modern SaaS landing page (`/`) with INR/USD pricing toggle and live embedded demo widget
- Full management dashboard (`/dashboard`) for Bots, Knowledge Base, Embed & Sandbox, Leads CRM, and Settings
- 1-line isolated Shadow-DOM embeddable widget (`/widget.js?botId=...`)
- Live client website preview (`/demo?botId=...`)
- Website URL auto-crawler (`POST /api/bots/:id/crawl`)
- Automatic name, email, and phone lead extraction & CSV export
- Works 100% offline/free with zero API keys (optional Gemini 2.5 Flash API key support inside Settings)

## Run Locally

```bash
cd C:\ProjectCollection\Leadbot
npm install
npm start
```

- Landing Page: `http://localhost:3000`
- Dashboard: `http://localhost:3000/dashboard`
- Live Widget Demo: `http://localhost:3000/demo`
