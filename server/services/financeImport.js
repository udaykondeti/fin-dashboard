// financeImport.js — idempotent upserts for finance records extracted from
// Gmail (or any source). Shared by the Gmail finance sync so the write logic
// lives in one place.
//
// Each function returns 'inserted' | 'updated' | 'skipped'. Pass { dryRun:true }
// to compute the action without writing.
const db = require('../db/database');

function upsertCreditCard(userId, c, { dryRun = false } = {}) {
  const hit = db.prepare(
    `SELECT id FROM credit_cards
     WHERE user_id = ? AND lower(card_name) = lower(?) AND lower(COALESCE(bank,'')) = lower(?)`
  ).get(userId, c.card_name, c.bank || '');
  if (hit) {
    if (!dryRun) {
      db.prepare(
        'UPDATE credit_cards SET outstanding_balance = ?, due_date = COALESCE(?, due_date) WHERE id = ?'
      ).run(c.outstanding_balance, c.due_date || null, hit.id);
    }
    return 'updated';
  }
  if (!dryRun) {
    db.prepare(
      'INSERT INTO credit_cards (user_id, card_name, bank, card_limit, outstanding_balance, due_date) VALUES (?,?,?,0,?,?)'
    ).run(userId, c.card_name, c.bank || '', c.outstanding_balance, c.due_date || null);
  }
  return 'inserted';
}

function upsertScheduledPayment(userId, p, { dryRun = false } = {}) {
  const hit = db.prepare(
    'SELECT id FROM scheduled_payments WHERE user_id = ? AND lower(name) = lower(?)'
  ).get(userId, p.name);
  if (hit) {
    if (!dryRun) {
      db.prepare(
        `UPDATE scheduled_payments
         SET amount = ?, frequency = ?, category = ?, next_due_date = COALESCE(?, next_due_date),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).run(p.amount, p.frequency, p.category, p.due_date || null, hit.id);
    }
    return 'updated';
  }
  if (!dryRun) {
    db.prepare(
      `INSERT INTO scheduled_payments (user_id, name, amount, frequency, category, next_due_date, source)
       VALUES (?,?,?,?,?,?,'gmail')`
    ).run(userId, p.name, p.amount, p.frequency, p.category, p.due_date || null);
  }
  return 'inserted';
}

function upsertTransaction(userId, t, { dryRun = false } = {}) {
  // Idempotent via UNIQUE(user_id, source, source_ref).
  if (dryRun) {
    const exists = db.prepare(
      "SELECT 1 FROM transactions WHERE user_id = ? AND source = 'gmail' AND source_ref = ?"
    ).get(userId, t.source_ref);
    return exists ? 'skipped' : 'inserted';
  }
  const r = db.prepare(
    `INSERT OR IGNORE INTO transactions (user_id, date, description, amount, direction, category, source, source_ref)
     VALUES (?,?,?,?,?,?,'gmail',?)`
  ).run(userId, t.date, t.description, t.amount, t.direction || 'debit', t.category || 'uncategorized', t.source_ref);
  return r.changes > 0 ? 'inserted' : 'skipped';
}

// ─── New: broader entity coverage so a Gmail sweep updates more than cards ──
//
// Each helper prefers UPDATE over INSERT (no duplicates when the AMC sends
// another credit confirm), and uses natural keys the user also uses in the
// propose_* duplicate check so a manual add won't conflict with a sync.

function upsertMutualFund(userId, mf, { dryRun = false } = {}) {
  if (!mf.fund_name) return 'skipped';
  const hit = db.prepare(
    'SELECT id, units FROM mutual_funds WHERE user_id = ? AND lower(fund_name) = lower(?)'
  ).get(userId, mf.fund_name);
  if (hit) {
    // Credit confirm: add the new units to the existing holding rather than
    // overwriting. The mail LLM is asked to classify as "mf_credit" with a
    // delta_units field for partial allotments.
    const delta = Number(mf.delta_units) || 0;
    if (dryRun) return 'updated';
    if (delta > 0) {
      db.prepare('UPDATE mutual_funds SET units = units + ? WHERE id = ?')
        .run(delta, hit.id);
    } else if (mf.units != null) {
      db.prepare('UPDATE mutual_funds SET units = ?, avg_nav = COALESCE(?, avg_nav) WHERE id = ?')
        .run(mf.units, mf.avg_nav || null, hit.id);
    }
    return 'updated';
  }
  if (dryRun) return 'inserted';
  db.prepare(
    'INSERT INTO mutual_funds (user_id, fund_name, units, avg_nav, fund_type, notes) VALUES (?,?,?,?,?,?)'
  ).run(userId, mf.fund_name, Number(mf.units) || Number(mf.delta_units) || 0,
    Number(mf.avg_nav) || 0, mf.fund_type || 'Equity', 'from-gmail');
  return 'inserted';
}

function upsertNps(userId, n, { dryRun = false } = {}) {
  if (!n.pran && !n.tier) return 'skipped';
  const tier = n.tier || 'Tier I';
  const hit = db.prepare(
    `SELECT id, total_invested FROM nps_accounts
     WHERE user_id = ? AND tier = ? AND COALESCE(pran,'') = COALESCE(?, '')`
  ).get(userId, tier, n.pran || '');
  const delta = Number(n.contribution) || 0;
  if (hit) {
    if (dryRun) return 'updated';
    if (delta > 0) {
      db.prepare('UPDATE nps_accounts SET total_invested = total_invested + ?, current_value = COALESCE(?, current_value) WHERE id = ?')
        .run(delta, n.current_value || null, hit.id);
    } else if (n.current_value != null) {
      db.prepare('UPDATE nps_accounts SET current_value = ? WHERE id = ?').run(n.current_value, hit.id);
    }
    return 'updated';
  }
  if (dryRun) return 'inserted';
  db.prepare(
    'INSERT INTO nps_accounts (user_id, pran, tier, total_invested, current_value, notes) VALUES (?,?,?,?,?,?)'
  ).run(userId, n.pran || null, tier, delta || Number(n.total_invested) || 0,
    Number(n.current_value) || 0, 'from-gmail');
  return 'inserted';
}

function upsertFixedDeposit(userId, f, { dryRun = false } = {}) {
  if (!f.bank_name || !f.principal) return 'skipped';
  const hit = db.prepare(
    `SELECT id FROM fixed_deposits
     WHERE user_id = ? AND lower(bank_name) = lower(?) AND principal = ? AND maturity_date = ?`
  ).get(userId, f.bank_name, Number(f.principal), f.maturity_date || null);
  if (hit) return 'updated';   // FD already on file — nothing to update from a routine interest email
  if (dryRun) return 'inserted';
  db.prepare(
    `INSERT INTO fixed_deposits (user_id, bank_name, principal, interest_rate, start_date, maturity_date, notes)
     VALUES (?,?,?,?,?,?,?)`
  ).run(userId, f.bank_name, Number(f.principal), Number(f.interest_rate) || 0,
    f.start_date || null, f.maturity_date || null, 'from-gmail');
  return 'inserted';
}

function upsertInsurance(userId, p, { dryRun = false } = {}) {
  if (!p.policy_name) return 'skipped';
  const hit = db.prepare(
    'SELECT id FROM insurance_policies WHERE user_id = ? AND lower(policy_name) = lower(?)'
  ).get(userId, p.policy_name);
  if (hit) {
    if (dryRun) return 'updated';
    // Premium paid emails: push next_due_date forward if the mail says so;
    // keep existing cover/premium unless explicitly provided.
    db.prepare(
      `UPDATE insurance_policies
       SET premium_amount = COALESCE(?, premium_amount),
           next_due_date = COALESCE(?, next_due_date)
       WHERE id = ?`
    ).run(p.premium_amount || null, p.next_due_date || null, hit.id);
    return 'updated';
  }
  if (dryRun) return 'inserted';
  db.prepare(
    `INSERT INTO insurance_policies (user_id, policy_name, insurer, policy_type, premium_amount, cover_amount, next_due_date, notes)
     VALUES (?,?,?,?,?,?,?,?)`
  ).run(userId, p.policy_name, p.insurer || 'Unknown', p.policy_type || 'Term',
    Number(p.premium_amount) || 0, Number(p.cover_amount) || 0,
    p.next_due_date || null, 'from-gmail');
  return 'inserted';
}

function upsertStock(userId, s, { dryRun = false } = {}) {
  if (!s.symbol) return 'skipped';
  const sym = String(s.symbol).toUpperCase();
  const hit = db.prepare(
    'SELECT id, quantity FROM stocks WHERE user_id = ? AND upper(symbol) = ?'
  ).get(userId, sym);
  const delta = Number(s.delta_quantity) || 0;
  if (hit) {
    if (dryRun) return 'updated';
    if (delta !== 0) {
      // A broker 'order executed' / contract note — add (buy) or subtract (sell).
      db.prepare('UPDATE stocks SET quantity = quantity + ? WHERE id = ?')
        .run(delta, hit.id);
    }
    return 'updated';
  }
  if (dryRun) return 'inserted';
  db.prepare(
    `INSERT INTO stocks (user_id, symbol, exchange, company_name, quantity, avg_buy_price, notes)
     VALUES (?,?,?,?,?,?,?)`
  ).run(userId, sym, s.exchange || 'NSE', s.company_name || sym,
    Number(s.quantity) || delta || 0, Number(s.avg_buy_price) || 0, 'from-gmail');
  return 'inserted';
}

module.exports = {
  upsertCreditCard,
  upsertScheduledPayment,
  upsertTransaction,
  upsertMutualFund,
  upsertNps,
  upsertFixedDeposit,
  upsertInsurance,
  upsertStock,
};
