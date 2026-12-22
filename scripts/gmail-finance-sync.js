#!/usr/bin/env node
// gmail-finance-sync.js — Comprehensive "use all my emails to update my finances".
//
// For each user with Gmail connected, sweeps financial emails and uses the
// local LLM to CLASSIFY + EXTRACT each one into one of:
//   - credit_card        → upsert outstanding balance + due date (credit_cards)
//   - scheduled_payment  → upsert recurring bill (scheduled_payments)
//   - transaction        → insert a paid receipt / debit-credit (transactions)
//   - skip               → ignore
//
// Everything is idempotent (transactions keyed by Gmail message id; cards by
// name+bank; scheduled payments by name), so it is safe to re-run. This is the
// wide, on-demand counterpart to the daily gmail-poller (which only does
// recurring payments).
//
// Usage:
//   node scripts/gmail-finance-sync.js --email you@gmail.com [--days 365] [--max 200] [--dry-run]
//   (omit --email to run for every user with Gmail connected)
//
// Exported as runFinanceSyncForUser(userId, opts) for a manual API route.

require('dotenv').config();
const path = require('path');
process.env.DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'finance.db');
process.env.NODE_ENV = 'production';

const db           = require('../server/db/database');
const gmailSvc     = require('../server/services/gmailService');
const ollamaClient = require('../server/services/ollamaClient');
const fin          = require('../server/services/financeImport');

const MODEL = process.env.OLLAMA_MODEL || 'mistral';

// Gmail search targeting money-related mail (banks, cards, utilities, receipts).
const FINANCE_QUERY =
  '(statement OR bill OR payment OR receipt OR invoice OR transaction OR "credit card" ' +
  'OR debited OR credited OR due OR EMI OR subscription OR renewal)';

const SYSTEM_PROMPT = `You classify a single email about money and extract structured data.
Respond with ONE JSON object only (no markdown, no prose).

Choose "type" and fill ONLY that type's fields:

credit_card  → a credit-card statement / outstanding-balance notice:
  {"type":"credit_card","card_name":"e.g. HDFC Millennia","bank":"e.g. HDFC Bank",
   "outstanding_balance":0,"due_date":"YYYY-MM-DD or null","confidence":0.0}

scheduled_payment → a recurring bill / subscription / EMI:
  {"type":"scheduled_payment","name":"e.g. Electricity Bill","amount":0,
   "frequency":"monthly|quarterly|annual|one-time|weekly",
   "category":"utilities|subscriptions|emi|insurance|rent|taxes|other",
   "due_date":"YYYY-MM-DD or null","confidence":0.0}

transaction → a one-off paid receipt / debit / credit confirmation:
  {"type":"transaction","date":"YYYY-MM-DD","description":"short","amount":0,
   "direction":"debit|credit","category":"short","confidence":0.0}

Not about money, or nothing concrete to record:
  {"type":"skip"}

Rules:
- amount / outstanding_balance are plain numbers (no symbols, no commas).
- confidence 0.0–1.0; use < 0.6 when unsure.`;

function parseJsonLoose(text) {
  const t = (text || '').trim().replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```$/, '').trim();
  try { return JSON.parse(t); } catch {}
  const m = t.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  return null;
}

async function classify(emailText) {
  const r = await ollamaClient.chatCompletion({
    model: MODEL,
    system: SYSTEM_PROMPT,
    user: `Email:\n\n${emailText.slice(0, 4000)}`,
    maxTokens: 400,
    timeoutMs: 45000,
  });
  return parseJsonLoose(r.output);
}

async function runFinanceSyncForUser(userId, { days = 365, maxResults = 200, dryRun = false } = {}) {
  const query = `${FINANCE_QUERY} newer_than:${days}d`;
  const emails = await gmailSvc.fetchEmails(userId, { query, maxResults });
  const res = {
    emails: emails.length, processed: 0, skipped: 0, lowConfidence: 0, errors: 0,
    credit_cards: { inserted: 0, updated: 0 },
    scheduled_payments: { inserted: 0, updated: 0 },
    transactions: { inserted: 0, skipped: 0 },
  };

  for (const email of emails) {
    const text = `Subject: ${email.subject}\nFrom: ${email.from}\nDate: ${email.date}\n\n${email.body || email.snippet || ''}`;
    let rec;
    try { rec = await classify(text); }
    catch (e) { res.errors++; continue; }

    if (!rec || rec.type === 'skip' || !rec.type) { res.skipped++; continue; }
    if (typeof rec.confidence === 'number' && rec.confidence < 0.6) { res.lowConfidence++; continue; }

    try {
      if (rec.type === 'credit_card' && rec.card_name) {
        const action = fin.upsertCreditCard(userId, rec, { dryRun });
        res.credit_cards[action === 'updated' ? 'updated' : 'inserted']++;
      } else if (rec.type === 'scheduled_payment' && rec.name) {
        const action = fin.upsertScheduledPayment(userId, rec, { dryRun });
        res.scheduled_payments[action === 'updated' ? 'updated' : 'inserted']++;
      } else if (rec.type === 'transaction' && rec.amount) {
        const action = fin.upsertTransaction(userId, { ...rec, source_ref: `gmail:${email.id}` }, { dryRun });
        res.transactions[action === 'inserted' ? 'inserted' : 'skipped']++;
      } else {
        res.skipped++;
        continue;
      }
      res.processed++;
    } catch (e) {
      console.error(`[gmail-finance-sync] upsert failed (user ${userId}, email ${email.id}): ${e.message}`);
      res.errors++;
    }
  }
  return res;
}

// ── CLI ──────────────────────────────────────────────────────────────────────
async function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const getArg = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
  const email = getArg('--email', null);
  const days = parseInt(getArg('--days', '365'), 10);
  const max = parseInt(getArg('--max', '200'), 10);

  if (!gmailSvc.isGmailConfigured()) { console.error('GMAIL_CLIENT_ID not set.'); process.exit(1); }

  let users;
  if (email) {
    const u = db.prepare('SELECT id, email FROM users WHERE email = ?').get(email);
    if (!u) { console.error(`No user with email ${email}`); process.exit(1); }
    users = [u];
  } else {
    users = db.prepare(`SELECT u.id, u.email FROM users u INNER JOIN gmail_tokens g ON g.user_id = u.id`).all();
  }
  if (!users.length) { console.error('No users with Gmail connected.'); process.exit(0); }

  console.log(`Mode: ${dryRun ? 'DRY RUN' : 'WRITE'} · lookback ${days}d · max ${max}/user · model ${MODEL}\n`);
  for (const u of users) {
    try {
      const r = await runFinanceSyncForUser(u.id, { days, maxResults: max, dryRun });
      console.log(`user #${u.id} ${u.email}: ${r.emails} emails → ` +
        `cards +${r.credit_cards.inserted}/~${r.credit_cards.updated}, ` +
        `payments +${r.scheduled_payments.inserted}/~${r.scheduled_payments.updated}, ` +
        `txns +${r.transactions.inserted} (${r.transactions.skipped} dup), ` +
        `skip ${r.skipped}, lowConf ${r.lowConfidence}, err ${r.errors}`);
    } catch (e) {
      console.error(`user #${u.id} failed: ${e.message}`);
    }
  }
  process.exit(0);
}

module.exports = { runFinanceSyncForUser };

if (require.main === module) {
  main().catch(err => { console.error('[gmail-finance-sync] Fatal:', err); process.exit(1); });
}
