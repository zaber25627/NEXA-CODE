#!/usr/bin/env node
/**
 * Single-balance migration (idempotent, traceable, rollback-able).
 *
 *   node migrate-balance.js                 -> DRY RUN (writes nothing, prints + saves report)
 *   node migrate-balance.js --apply         -> apply
 *   node migrate-balance.js --rollback      -> restore legacy fields from migration/balanceV2
 *   --fields=mainBalance,taskBalance        -> legacy numeric fields to merge (default list below)
 *
 * Auth: set GOOGLE_APPLICATION_CREDENTIALS to a service-account JSON and DATABASE_URL.
 * Rules: every user is processed once. A record at migration/balanceV2/{uid} marks it done, so re-running
 * never adds anything twice. Legacy fields are MOVED to migration/balanceV2/{uid}/legacy (not deleted).
 */
const admin = require('firebase-admin');
const fs = require('fs');
const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply'), ROLLBACK = argv.includes('--rollback');
const fa = argv.find(a => a.startsWith('--fields='));
const LEGACY = fa ? fa.slice(9).split(',') : ['mainBalance', 'taskBalance', 'bonusBalance', 'adBalance', 'walletBalance', 'balance2', 'tasksBalance', 'earnBalance'];
admin.initializeApp({ databaseURL: process.env.DATABASE_URL || 'https://pro-vice-default-rtdb.firebaseio.com' });
const db = admin.database();
const r2 = n => Math.round(n * 100) / 100;

(async () => {
  const users = (await db.ref('users').once('value')).val() || {};
  const done = (await db.ref('migration/balanceV2').once('value')).val() || {};
  const report = { mode: ROLLBACK ? 'rollback' : APPLY ? 'apply' : 'dry-run', legacyFields: LEGACY, unifiedField: 'balance', users: 0, migrated: 0, alreadyDone: 0, nothingToMerge: 0, manualReview: [], details: [] };
  for (const [uid, u] of Object.entries(users)) {
    report.users++;
    if (ROLLBACK) {
      const m = done[uid]; if (!m) continue;
      if (APPLY) { const upd = { balance: m.before }; Object.entries(m.legacy || {}).forEach(([k, v]) => upd[k] = v); await db.ref('users/' + uid).update(upd); await db.ref('migration/balanceV2/' + uid).remove(); }
      report.migrated++; continue;
    }
    if (done[uid]) { report.alreadyDone++; continue; }
    const legacy = {}; let sum = 0, review = null;
    for (const f of LEGACY) {
      if (u[f] === undefined || u[f] === null) continue;
      const v = Number(u[f]);
      if (!isFinite(v) || v < 0) { review = 'legacy field ' + f + ' invalid: ' + JSON.stringify(u[f]); continue; }
      legacy[f] = u[f]; sum += v;
    }
    const base = Number(u.balance || 0);
    if (!isFinite(base) || base < 0) review = 'unified balance invalid: ' + JSON.stringify(u.balance);
    if (!Object.keys(legacy).length && !review) { report.nothingToMerge++; continue; }
    if (review) { report.manualReview.push({ uid, reason: review }); continue; }
    const after = r2(base + sum);
    report.details.push({ uid, before: base, legacy, after });
    if (APPLY) {
      const upd = { balance: after }; Object.keys(legacy).forEach(f => upd[f] = null);
      await db.ref('migration/balanceV2/' + uid).transaction(v => v ? undefined : { at: Date.now(), before: base, legacy, after });
      const chk = (await db.ref('migration/balanceV2/' + uid + '/after').once('value')).val();
      if (chk !== after) { report.manualReview.push({ uid, reason: 'migration marker mismatch' }); continue; }
      await db.ref('users/' + uid).update(upd);
      await db.ref('transactions/' + uid).push({ type: 'migration', amount: r2(sum), note: 'Balances merged into single balance', ts: admin.database.ServerValue.TIMESTAMP });
    }
    report.migrated++;
  }
  const file = 'migration-report-' + report.mode + '-' + Date.now() + '.json';
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, details: undefined, detailsCount: report.details.length }, null, 2), '\nReport saved:', file);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
