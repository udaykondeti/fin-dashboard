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

module.exports = { upsertCreditCard, upsertScheduledPayment, upsertTransaction };
