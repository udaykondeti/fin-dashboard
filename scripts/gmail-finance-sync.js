#!/usr/bin/env node
// gmail-finance-sync.js — Comprehensive "use all my emails to update my finances".
//
// Reads mail ONLY through the independent Gmail MCP server (which owns the Gmail
// credentials) — Fin does no Gmail OAuth of its own here. For each financial
// email it uses the local LLM to CLASSIFY + EXTRACT into one of:
//   - credit_card        → upsert outstanding balance + due date (credit_cards)
//   - scheduled_payment  → upsert recurring bill (scheduled_payments)
//   - transaction        → insert a paid receipt / debit-credit (transactions)
//   - skip               → ignore
//
// Idempotent (transactions keyed by Gmail message id; cards by name+bank;
// scheduled payments by name) — safe to re-run.
//
// Usage:
//   node scripts/gmail-finance-sync.js [--email you@gmail.com] [--days 365] [--max 50] [--dry-run]
//   (no --email → the first Fin user; the mailbox is whatever the Gmail MCP owns)
//
// Exported as runFinanceSyncForUser(userId, opts) for the POST /api/gmail/sync route.

require('dotenv').config();
const path = require('path');
process.env.DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'finance.db');
process.env.NODE_ENV = 'production';

const db           = require('../server/db/database');
const ollamaClient = require('../server/services/ollamaClient');
const gmail        = require('../server/services/mcpGmailClient');
const fin          = require('../server/services/financeImport');

// Classification is a high-volume mechanical task, so default to a fast
// NON-reasoning model (not the global reasoning model). Override via FIN_SYNC_MODEL.
const MODEL = process.env.FIN_SYNC_MODEL || 'gemma3:12b';

const FINANCE_QUERY =
  '(statement OR bill OR payment OR receipt OR invoice OR transaction OR "credit card" ' +
  'OR debited OR credited OR due OR EMI OR subscription OR renewal ' +
  'OR SIP OR folio OR "units allotted" OR NAV OR PRAN OR NPS ' +
  'OR "fixed deposit" OR "contract note" OR "order executed" OR trade ' +
  'OR premium OR policy OR salary OR payslip)';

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

mf_credit → a mutual-fund allotment / SIP installment confirmation:
  {"type":"mf_credit","fund_name":"e.g. HDFC Flexi Cap - Growth","delta_units":12.345,
   "avg_nav":0,"fund_type":"Equity|Debt|Hybrid|ELSS","confidence":0.0}

nps_credit → an NPS Tier I or II contribution credit:
  {"type":"nps_credit","pran":"12-digit PRAN or null","tier":"Tier I|Tier II",
   "contribution":0,"current_value":0,"confidence":0.0}

fd_credit → an interest-credited / FD-created notice:
  {"type":"fd_credit","bank_name":"e.g. HDFC Bank","principal":0,"interest_rate":0,
   "start_date":"YYYY-MM-DD or null","maturity_date":"YYYY-MM-DD or null","confidence":0.0}

insurance_premium → a premium-paid or renewal notice:
  {"type":"insurance_premium","policy_name":"e.g. Tata AIA Fortune Pro",
   "insurer":"e.g. Tata AIA Life","premium_amount":0,"next_due_date":"YYYY-MM-DD or null","confidence":0.0}

broker_txn → a broker 'order executed' / contract-note style confirmation:
  {"type":"broker_txn","symbol":"NSE/BSE ticker","company_name":"full name",
   "delta_quantity":10,"avg_buy_price":0,"direction":"buy|sell","confidence":0.0}

Not about money, or nothing concrete to record:
  {"type":"skip"}

Rules:
- amount / outstanding_balance / principal / premium_amount / contribution / delta_quantity are plain numbers.
- Use NEGATIVE delta_quantity for sell/redemption.
- confidence 0.0–1.0; use < 0.6 when unsure.
- Prefer the most specific type; e.g. "mf_credit" over "transaction" for a SIP debit.`;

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

async function runFinanceSyncForUser(userId, { days = 365, maxResults = 50, dryRun = false, verbose = false } = {}) {
  const query = `${FINANCE_QUERY} newer_than:${days}d`;
  const summaries = await gmail.searchEmails(query, maxResults);
  if (verbose) console.log(`[sync] ${summaries.length} candidate emails; classifying with ${MODEL} (first call warms the model)…`);
  const res = {
    emails: summaries.length,
    duplicate: 0,         // per-email dedup via gmail_messages
    processed: 0,
    skipped: 0,
    lowConfidence: 0,
    errors: 0,
    credit_cards:       { inserted: 0, updated: 0 },
    scheduled_payments: { inserted: 0, updated: 0 },
    transactions:       { inserted: 0, skipped: 0 },
    mutual_funds:       { inserted: 0, updated: 0 },
    nps_accounts:       { inserted: 0, updated: 0 },
    fixed_deposits:     { inserted: 0, updated: 0 },
    insurance_policies: { inserted: 0, updated: 0 },
    stocks:             { inserted: 0, updated: 0 },
  };

  // INSERT OR IGNORE into gmail_messages gives per-message dedup — a re-run
  // of the same query on the same mailbox is a cheap no-op.
  const insLog = db.prepare(`
    INSERT OR IGNORE INTO gmail_messages
      (user_id, message_id, subject, from_addr, received_at, snippet, category, attachment_count)
    VALUES (?, ?, ?, ?, ?, ?, 'finance_sync', 0)
  `);
  const updLog = db.prepare(`
    UPDATE gmail_messages
    SET processed_at = CURRENT_TIMESTAMP,
        proposals_total = ?,
        proposals_applied = ?,
        processing_error = ?,
        category = ?
    WHERE user_id = ? AND message_id = ?
  `);

  let i = 0;
  for (const s of summaries) {
    i++;
    if (verbose) console.log(`[sync] ${i}/${summaries.length} ${(s.subject || '(no subject)').slice(0, 56)}`);
    // Per-message dedup first — saves a full get + LLM round-trip on replays.
    const seen = db.prepare('SELECT 1 FROM gmail_messages WHERE user_id = ? AND message_id = ?')
      .get(userId, s.id);
    if (seen && !dryRun) { res.duplicate++; continue; }

    let full, rec;
    try {
      full = await gmail.getEmail(s.id);
    } catch (e) { res.errors++; continue; }

    if (!dryRun) {
      insLog.run(
        userId, s.id,
        (full.subject || s.subject || '').slice(0, 500),
        (full.from || s.from || '').slice(0, 200),
        full.date ? new Date(full.date).toISOString() : null,
        (full.snippet || s.snippet || '').slice(0, 500),
      );
    }

    const text = `Subject: ${full.subject || s.subject}\nFrom: ${full.from || s.from}\nDate: ${full.date || s.date}\n\n${full.body || full.snippet || s.snippet || ''}`;
    try { rec = await classify(text); }
    catch (e) { res.errors++; if (!dryRun) updLog.run(0, 0, e.message, 'error', userId, s.id); continue; }

    if (!rec || rec.type === 'skip' || !rec.type) {
      res.skipped++;
      if (!dryRun) updLog.run(0, 0, null, 'skip', userId, s.id);
      continue;
    }
    if (typeof rec.confidence === 'number' && rec.confidence < 0.6) {
      res.lowConfidence++;
      if (!dryRun) updLog.run(1, 0, 'Confidence < 0.6', rec.type, userId, s.id);
      continue;
    }

    let applied = 0;
    try {
      if (rec.type === 'credit_card' && rec.card_name) {
        const action = fin.upsertCreditCard(userId, rec, { dryRun });
        res.credit_cards[action === 'updated' ? 'updated' : 'inserted']++; applied++;
      } else if (rec.type === 'scheduled_payment' && rec.name) {
        const action = fin.upsertScheduledPayment(userId, rec, { dryRun });
        res.scheduled_payments[action === 'updated' ? 'updated' : 'inserted']++; applied++;
      } else if (rec.type === 'transaction' && rec.amount) {
        const action = fin.upsertTransaction(userId, { ...rec, source_ref: `gmail:${s.id}` }, { dryRun });
        res.transactions[action === 'inserted' ? 'inserted' : 'skipped']++;
        if (action === 'inserted') applied++;
      } else if (rec.type === 'mf_credit' && rec.fund_name) {
        const action = fin.upsertMutualFund(userId, rec, { dryRun });
        if (action !== 'skipped') { res.mutual_funds[action]++; applied++; }
      } else if (rec.type === 'nps_credit') {
        const action = fin.upsertNps(userId, rec, { dryRun });
        if (action !== 'skipped') { res.nps_accounts[action]++; applied++; }
      } else if (rec.type === 'fd_credit' && rec.bank_name) {
        const action = fin.upsertFixedDeposit(userId, rec, { dryRun });
        if (action !== 'skipped') { res.fixed_deposits[action]++; applied++; }
      } else if (rec.type === 'insurance_premium' && rec.policy_name) {
        const action = fin.upsertInsurance(userId, rec, { dryRun });
        if (action !== 'skipped') { res.insurance_policies[action]++; applied++; }
      } else if (rec.type === 'broker_txn' && rec.symbol) {
        const action = fin.upsertStock(userId, rec, { dryRun });
        if (action !== 'skipped') { res.stocks[action]++; applied++; }
      } else {
        res.skipped++;
        if (!dryRun) updLog.run(1, 0, null, rec.type, userId, s.id);
        continue;
      }
      res.processed++;
      if (!dryRun) updLog.run(1, applied, null, rec.type, userId, s.id);
    } catch (e) {
      console.error(`[gmail-finance-sync] upsert failed (user ${userId}, email ${s.id}): ${e.message}`);
      res.errors++;
      if (!dryRun) updLog.run(1, 0, e.message, rec.type, userId, s.id);
    }
  }
  return res;
}

// ── CLI ──────────────────────────────────────────────────────────────────────
async function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const getArg = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
  const email = getArg('--email', process.env.FIN_SYNC_EMAIL || null);
  const days = parseInt(getArg('--days', '365'), 10);
  const max = parseInt(getArg('--max', '50'), 10);

  if (!gmail.isAvailable()) {
    console.error(`Gmail MCP server not found at ${gmail.serverPath()}. Set GMAIL_MCP_PATH.`);
    process.exit(1);
  }

  // Gmail is one mailbox (owned by the MCP server); finances go to one Fin user.
  const user = email
    ? db.prepare('SELECT id, email FROM users WHERE email = ?').get(email)
    : db.prepare('SELECT id, email FROM users ORDER BY id LIMIT 1').get();
  if (!user) { console.error(email ? `No user ${email}` : 'No users in DB'); process.exit(1); }

  console.log(`Mode: ${dryRun ? 'DRY RUN' : 'WRITE'} · lookback ${days}d · max ${max} · model ${MODEL}`);
  console.log(`Target Fin user: #${user.id} ${user.email} · via Gmail MCP ${gmail.serverPath()}\n`);
  try {
    const r = await runFinanceSyncForUser(user.id, { days, maxResults: max, dryRun, verbose: true });
    console.log(`${r.emails} emails (dup ${r.duplicate}) → ` +
      `cards +${r.credit_cards.inserted}/~${r.credit_cards.updated}, ` +
      `payments +${r.scheduled_payments.inserted}/~${r.scheduled_payments.updated}, ` +
      `txns +${r.transactions.inserted} (${r.transactions.skipped} dup), ` +
      `MF +${r.mutual_funds.inserted}/~${r.mutual_funds.updated}, ` +
      `NPS +${r.nps_accounts.inserted}/~${r.nps_accounts.updated}, ` +
      `FD +${r.fixed_deposits.inserted}/~${r.fixed_deposits.updated}, ` +
      `ins +${r.insurance_policies.inserted}/~${r.insurance_policies.updated}, ` +
      `stock +${r.stocks.inserted}/~${r.stocks.updated}, ` +
      `skip ${r.skipped}, lowConf ${r.lowConfidence}, err ${r.errors}`);
  } catch (e) {
    console.error(`Sync failed: ${e.message}`);
  } finally {
    await gmail.close();
  }
  process.exit(0);
}

module.exports = { runFinanceSyncForUser };

if (require.main === module) {
  main().catch(err => { console.error('[gmail-finance-sync] Fatal:', err); process.exit(1); });
}
