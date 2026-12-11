/**
 * TaskHive — trusted backend (Firebase Cloud Functions, 1st gen callable API)
 * Every reward / withdrawal / verification / device decision is made HERE.
 * The bot token lives only in the BOT_TOKEN secret (never in the database or the HTML).
 */
const functions = require('firebase-functions');
const admin = require('firebase-admin');
const crypto = require('crypto');
admin.initializeApp();
const db = admin.database();
const SV = admin.database.ServerValue;

const REGION = process.env.FUNCTIONS_REGION || 'us-central1';
const fn = functions.region(REGION).runWith({ secrets: ['BOT_TOKEN'], timeoutSeconds: 40, memory: '256MB' });

/* ───────── helpers ───────── */
const r2 = n => Math.round(Number(n) * 100) / 100;
const bad = (code, msg) => new functions.https.HttpsError(code, msg);
const now = () => Date.now();
const dayKey = (t = now()) => new Date(t).toISOString().slice(0, 10);
const hourKey = (t = now()) => new Date(t).toISOString().slice(0, 13);
const monthKey = (t = now()) => new Date(t).toISOString().slice(0, 7);
function weekKey(t = now()) {
  const d = new Date(t), x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const n = x.getUTCDay() || 7; x.setUTCDate(x.getUTCDate() + 4 - n);
  const y = new Date(Date.UTC(x.getUTCFullYear(), 0, 1));
  return x.getUTCFullYear() + '-W' + Math.ceil(((x - y) / 864e5 + 1) / 7);
}
async function cfg() { return (await db.ref('config').once('value')).val() || {}; }
const toArr = x => Array.isArray(x) ? x.filter(Boolean) : Object.values(x || {});
const uidOf = ctx => { if (!ctx.auth) throw bad('unauthenticated', 'Sign in first'); return ctx.auth.uid; };

async function loadUser(uid) { const s = await db.ref('users/' + uid).once('value'); return s.val(); }
async function activeUser(ctx) {
  const uid = uidOf(ctx), u = await loadUser(uid);
  if (!u) throw bad('failed-precondition', 'User not found');
  if (u.isBanned) throw bad('permission-denied', u.banReason || 'Account suspended');
  return { uid, u };
}
function parseRole(v) {
  if (v === true) return 'super';
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object') return v.role || 'super';
  return null;
}
async function requireAdmin(ctx, roles) {
  const uid = uidOf(ctx), role = parseRole((await db.ref('admins/' + uid).once('value')).val());
  if (!role || (roles && role !== 'super' && !roles.includes(role))) throw bad('permission-denied', 'Admin role required');
  return { uid, role, email: (ctx.auth.token && ctx.auth.token.email) || '' };
}
function adminLog(a, action, detail) { return db.ref('adminLogs').push({ uid: a.uid, email: a.email, action, detail: String(detail || ''), ts: SV.TIMESTAMP }); }

/* Telegram Bot API (token only from the secret) */
async function tg(method, params) {
  const token = process.env.BOT_TOKEN;
  if (!token) throw new Error('BOT_TOKEN secret is not configured');
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), 8000);
  try {
    const r = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params), signal: ac.signal
    });
    return await r.json();
  } finally { clearTimeout(t); }
}
async function tgNotify(uid, text, c) {
  try { if ((c || await cfg()).telegramNotify === false) return; await tg('sendMessage', { chat_id: uid, text, parse_mode: 'HTML' }); } catch (e) { /* best effort */ }
}
/** returns true | false ; throws on API failure (caller fails closed) */
async function isMember(chatRef, userId) {
  const res = await tg('getChatMember', { chat_id: chatRef, user_id: Number(userId) });
  if (!res.ok) throw new Error(res.description || 'getChatMember failed');
  const s = res.result.status;
  if (['member', 'administrator', 'creator'].includes(s)) return true;
  if (s === 'restricted') return res.result.is_member === true;
  return false;
}
const chRef = c => { const v = String(c.chatId || c.username || '').trim(); return /^-?\d+$/.test(v) ? v : (v.startsWith('@') ? v : '@' + v); };

function verifyInitData(initData, token) {
  const p = new URLSearchParams(initData), hash = p.get('hash');
  if (!hash) return null;
  p.delete('hash');
  const str = [...p.entries()].map(([k, v]) => k + '=' + v).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  const h = crypto.createHmac('sha256', secret).update(str).digest('hex');
  const a = Buffer.from(h), b = Buffer.from(hash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const age = Math.floor(Date.now() / 1000) - Number(p.get('auth_date') || 0);
  if (!(age >= 0 && age < 86400)) return null;
  try { return { user: JSON.parse(p.get('user') || 'null'), start_param: p.get('start_param') || '' }; } catch (e) { return null; }
}

/** The ONLY function that moves money into a balance. `mutate` runs inside the transaction (idempotency / limits). */
async function credit(uid, amount, type, note, mutate, c) {
  amount = r2(amount);
  if (!(amount > 0)) return false;
  const t = dayKey(), wk = weekKey(), mk = monthKey();
  const res = await db.ref('users/' + uid).transaction(u => {
    if (u === null) return u;
    if (u.isBanned) return;
    if (mutate && mutate(u) === false) return;
    u.balance = r2((u.balance || 0) + amount);
    u.totalEarned = r2((u.totalEarned || 0) + amount);
    if (!u.todayEarn || u.todayEarn.date !== t) u.todayEarn = { date: t, amount: 0 };
    u.todayEarn.amount = r2(u.todayEarn.amount + amount);
    if (!u.weekEarn || u.weekEarn.key !== wk) u.weekEarn = { key: wk, amount: 0 };
    u.weekEarn.amount = r2(u.weekEarn.amount + amount);
    if (!u.monthEarn || u.monthEarn.key !== mk) u.monthEarn = { key: mk, amount: 0 };
    u.monthEarn.amount = r2(u.monthEarn.amount + amount);
    return u;
  });
  if (!res.committed || !res.snapshot.exists()) return false;
  const label = (c || await cfg()).currencySymbol || 'BDT';
  const inc = ref => ref.transaction(v => r2((v || 0) + amount));
  await Promise.all([
    db.ref('transactions/' + uid).push({ type, amount, note: note || '', currency: label, ts: SV.TIMESTAMP }),
    db.ref('rewardNotifications/' + uid).push({ type, amount, note: note || '', currency: label, ts: SV.TIMESTAMP }),
    inc(db.ref('periodScores/day/' + t + '/' + uid)), inc(db.ref('periodScores/week/' + wk + '/' + uid)), inc(db.ref('periodScores/month/' + mk + '/' + uid)),
    inc(db.ref('stats/rewardsIssued'))
  ]);
  return true;
}
function notifyUser(uid, title, message) { return db.ref('notifications/users/' + uid).push({ title, message, read: false, ts: SV.TIMESTAMP }); }
function vipBoost(u) { const v = u.vip; return (v && v.expiresAt > now()) ? 1 + Number(v.rewardBoostPct || 0) / 100 : 1; }

/* ───────── AUTH + REGISTRATION ───────── */
exports.authTelegram = fn.https.onCall(async (data) => {
  const v = verifyInitData(String(data.initData || ''), process.env.BOT_TOKEN || '');
  if (!v || !v.user || !v.user.id) throw bad('unauthenticated', 'Invalid Telegram session');
  const tu = v.user, uid = String(tu.id), c = await cfg();
  const nu = {
    id: uid, name: tu.first_name || 'User', username: tu.username || '', photo: tu.photo_url || '', balance: 0, totalEarned: 0,
    referrals: 0, refTotal: 0, totalWithdrawn: 0, totalAdsWatched: 0, taskHistory: {}, lastActive: dayKey(), dailyBonusDate: '',
    bonusStreak: 0, isBanned: false, banReason: '', joinedAt: now()
  };
  let ref = v.start_param && /^\d+$/.test(v.start_param) && v.start_param !== uid ? v.start_param : null;
  if (ref && !(await loadUser(ref))) ref = null;
  if (ref) nu.referredBy = ref;
  const r = await db.ref('users/' + uid).transaction(x => x === null ? nu : undefined);
  const created = r.committed;
  if (created && ref) {
    await db.ref('users/' + ref + '/refTotal').transaction(n => (n || 0) + 1);
    await db.ref('referrals/' + ref + '/' + uid).set({ name: nu.name, status: 'pending', reward: 0, ts: SV.TIMESTAMP });
  }
  const upd = { lastActive: dayKey() };
  if (!created) { if (tu.photo_url) upd.photo = tu.photo_url; if (tu.first_name) upd.name = tu.first_name; if (tu.username != null) upd.username = tu.username; }
  await db.ref('users/' + uid).update(upd);
  const token = await admin.auth().createCustomToken(uid, { tg: true });
  return { token, created };
});

async function awardReferral(childUid, c) {
  const gate = await db.ref('users/' + childUid).transaction(u => { if (!u || u.referralRewarded || !u.referredBy || u.isBanned || u.suspicious) return; u.referralRewarded = true; return u; });
  if (!gate.committed) return;
  const parent = gate.snapshot.val().referredBy, p = await loadUser(parent);
  if (!p || p.isBanned || parent === childUid) return;
  const b = Number(c.refBonus != null ? c.refBonus : 5);
  const ok = await credit(parent, b, 'referral', 'Referral: ' + (gate.snapshot.val().name || 'User'), u => { u.referrals = (u.referrals || 0) + 1; }, c);
  if (ok) {
    await db.ref('referrals/' + parent + '/' + childUid).update({ status: 'valid', reward: b, validAt: SV.TIMESTAMP });
    await notifyUser(parent, 'নতুন রেফারেল', gate.snapshot.val().name + ' যোগ দিয়েছেন (+' + b + ')');
  }
}

/* ───────── DEVICE (one device — one account) ───────── */
exports.registerDevice = fn.https.onCall(async (data, ctx) => {
  const { uid, u } = await activeUser(ctx), c = await cfg();
  const fp = String(data.fp || '').replace(/[^a-f0-9]/gi, '').slice(0, 64), secret = String(data.secret || '').slice(0, 80);
  if (fp.length < 16) throw bad('invalid-argument', 'Device fingerprint missing');
  const sh = crypto.createHash('sha256').update(secret + '|' + uid).digest('hex');
  const ipHash = crypto.createHash('sha256').update(String((ctx.rawRequest && ctx.rawRequest.ip) || '')).digest('hex').slice(0, 16);
  if (u.deviceHash) {
    const match = u.deviceHash === fp || (u.deviceSecretHash && secret && u.deviceSecretHash === sh);
    if (!match) return { status: 'mismatch' };
    const upd = { lastIpHash: ipHash, lastSeen: SV.TIMESTAMP };
    if (!u.deviceSecretHash && secret) upd.deviceSecretHash = sh;
    await db.ref('users/' + uid).update(upd);
    return { status: 'ok' };
  }
  const limit = Math.max(1, Number(c.deviceLimit || 1));
  const prof = await db.ref('deviceProfiles/' + fp).transaction(p => {
    p = p || { userIds: [], created: now() };
    const ids = toArr(p.userIds).map(String);
    if (ids.includes(uid)) { p.userIds = ids; return p; }
    if (ids.length >= limit) { p.__blocked = true; return p; }
    ids.push(uid); p.userIds = ids; delete p.__blocked; return p;
  });
  const p = prof.snapshot.val();
  if (p.__blocked || !toArr(p.userIds).map(String).includes(uid)) {
    const other = toArr(p.userIds)[0];
    await db.ref('users/' + uid).update({ suspicious: { reason: 'duplicate_device', other, ts: now() }, ...(c.deviceAction === 'flag' ? {} : { isBanned: true, banReason: 'Multiple accounts on one device detected.' }) });
    await db.ref('suspiciousLogs').push({ uid, other, fp, ipHash, reason: 'duplicate_device', ts: SV.TIMESTAMP });
    await db.ref('deviceProfiles/' + fp + '/__blocked').remove();
    return { status: 'duplicate' };
  }
  await db.ref('deviceBindings/' + fp).set(uid);
  await db.ref('users/' + uid).update({ deviceHash: fp, deviceSecretHash: secret ? sh : null, lastIpHash: ipHash, deviceBoundAt: SV.TIMESTAMP });
  return { status: 'ok' };
});
exports.requestDeviceChange = fn.https.onCall(async (data, ctx) => {
  const { uid, u } = await activeUser(ctx);
  const fp = String(data.fp || '').replace(/[^a-f0-9]/gi, '').slice(0, 64);
  if (fp.length < 16) throw bad('invalid-argument', 'fp');
  await db.ref('deviceRequests/' + uid).set({ newHash: fp, name: u.name || '', status: 'pending', ts: SV.TIMESTAMP });
  return { ok: true };
});
exports.adminDevice = fn.https.onCall(async (data, ctx) => {
  const a = await requireAdmin(ctx, ['support']), uid = String(data.uid || ''), u = await loadUser(uid);
  if (!u) throw bad('not-found', 'User not found');
  const clear = async () => { if (u.deviceHash) { await db.ref('deviceBindings/' + u.deviceHash).remove(); await db.ref('deviceProfiles/' + u.deviceHash + '/userIds').transaction(l => toArr(l).map(String).filter(x => x !== uid)); } };
  if (data.action === 'reset') { await clear(); await db.ref('users/' + uid).update({ deviceHash: null, deviceSecretHash: null, suspicious: null }); await db.ref('deviceRequests/' + uid).remove(); }
  else if (data.action === 'approve') {
    const rq = (await db.ref('deviceRequests/' + uid).once('value')).val();
    if (!rq || rq.status !== 'pending') throw bad('failed-precondition', 'No pending request');
    await clear();
    await db.ref('deviceProfiles/' + rq.newHash).transaction(p => { p = p || { userIds: [], created: now() }; p.userIds = toArr(p.userIds).map(String).concat([uid]); return p; });
    await db.ref('deviceBindings/' + rq.newHash).set(uid);
    await db.ref('users/' + uid).update({ deviceHash: rq.newHash, deviceSecretHash: null, suspicious: null });
    await db.ref('deviceRequests/' + uid).remove();
  } else if (data.action === 'reject') await db.ref('deviceRequests/' + uid + '/status').set('rejected');
  else throw bad('invalid-argument', 'action');
  await adminLog(a, 'device_' + data.action, uid);
  return { ok: true };
});

/* ───────── CHANNEL VERIFICATION ───────── */
exports.verifyChannels = fn.https.onCall(async (data, ctx) => {
  const { uid } = await activeUser(ctx), c = await cfg();
  const chs = toArr(c.requiredChannels).filter(x => x && (x.chatId || x.username));
  if (c.forceJoinEnabled === false || !chs.length) { await db.ref('users/' + uid).update({ channelVerified: true, channelVerifiedAt: SV.TIMESTAMP }); await awardReferral(uid, c); return { ok: true, results: [] }; }
  const results = []; let all = true, error = null;
  for (const ch of chs) {
    try { const m = await isMember(chRef(ch), uid); results.push(m); if (!m) all = false; }
    catch (e) { results.push(null); all = false; error = e.message; }
  }
  await db.ref('users/' + uid).update({ channelVerified: all, channelVerifiedAt: SV.TIMESTAMP });
  if (all) await awardReferral(uid, c);
  return { ok: all, results, error: error ? 'Telegram verification unavailable: ' + error : null };
});
exports.adminVerification = fn.https.onCall(async (data, ctx) => {
  const a = await requireAdmin(ctx, ['support']), uid = String(data.uid || '');
  await db.ref('users/' + uid).update({ channelVerified: false, channelVerifiedAt: null });
  await adminLog(a, 'verification_reset', uid); return { ok: true };
});

/* ───────── ADS ───────── */
exports.startAd = fn.https.onCall(async (data, ctx) => {
  const { uid, u } = await activeUser(ctx), c = await cfg(), slot = Number(data.slot);
  if (u.channelVerified !== true && c.forceJoinEnabled !== false) throw bad('failed-precondition', 'Channel verification required');
  if (c.adsEnabled === false) throw bad('failed-precondition', 'Ads disabled');
  const sl = toArr(c.adSlots)[slot]; if (!sl || !sl.id || sl.network === 'none') throw bad('invalid-argument', 'Slot unavailable');
  const limit = Number(c.dailyAdLimit || 10), hl = Number(c.hourlyAdLimit || 0);
  const t = dayKey(), done = Number(((u.dailyAds || {})[t] || {})['slot_' + slot] || 0), hr = Number((u.adHours || {})[hourKey()] || 0);
  if (done >= limit) throw bad('resource-exhausted', 'Daily limit reached');
  if (hl > 0 && hr >= hl) throw bad('resource-exhausted', 'Hourly limit reached');
  await db.ref('adSessions/' + uid).set({ slot, startedAt: SV.TIMESTAMP });
  return { wait: Number(c.adWaitSeconds || 15) };
});
exports.claimAd = fn.https.onCall(async (data, ctx) => {
  const { uid } = await activeUser(ctx), c = await cfg();
  const s = (await db.ref('adSessions/' + uid).once('value')).val();
  if (!s) throw bad('failed-precondition', 'No active ad session');
  const wait = Number(c.adWaitSeconds || 15);
  if (now() - s.startedAt < wait * 1000 - 500) throw bad('failed-precondition', 'Wait time not finished');
  const gate = await db.ref('adSessions/' + uid).transaction(v => v ? null : undefined);
  if (!gate.committed) throw bad('already-exists', 'Already claimed');
  const slot = s.slot, limit = Number(c.dailyAdLimit || 10), hl = Number(c.hourlyAdLimit || 0), t = dayKey(), hk = hourKey();
  const u0 = await loadUser(uid), reward = r2(Number(c.adReward != null ? c.adReward : 0.5) * vipBoost(u0));
  const ok = await credit(uid, reward, 'ad', 'Ad #' + (slot + 1), u => {
    u.dailyAds = u.dailyAds || {}; u.dailyAds[t] = u.dailyAds[t] || {};
    const w = Number(u.dailyAds[t]['slot_' + slot] || 0); if (w >= limit) return false;
    u.adHours = u.adHours || {}; const h = Number(u.adHours[hk] || 0); if (hl > 0 && h >= hl) return false;
    u.dailyAds[t]['slot_' + slot] = w + 1; u.adHours[hk] = h + 1; u.totalAdsWatched = (u.totalAdsWatched || 0) + 1;
  }, c);
  if (!ok) throw bad('resource-exhausted', 'Limit reached');
  if (c.refRewardOn === 'firstAd') await awardReferral(uid, c);
  return { reward };
});

/* ───────── DAILY BONUS ───────── */
exports.claimBonus = fn.https.onCall(async (data, ctx) => {
  const { uid } = await activeUser(ctx), c = await cfg();
  if (c.dailyBonusEnabled === false) throw bad('failed-precondition', 'Daily bonus disabled');
  const t = dayKey(), y = dayKey(now() - 864e5);
  const base = Number(c.dailyBonusAmount || 20), step = Number(c.bonusStreakStep || 0), max = Number(c.bonusStreakMax || 7);
  let amt = 0, streak = 1;
  const probe = await loadUser(uid);
  streak = probe.lastBonusDate === y ? (probe.bonusStreak || 0) + 1 : 1;
  amt = r2(base + Math.min(Math.max(streak - 1, 0), max - 1) * step);
  const ok = await credit(uid, amt, 'daily_bonus', 'Daily bonus • streak ' + streak, u => {
    if (u.dailyBonusDate === t) return false;
    const st = u.lastBonusDate === y ? (u.bonusStreak || 0) + 1 : 1; if (st !== streak) return false;
    u.dailyBonusDate = t; u.lastBonusDate = t; u.bonusStreak = st;
  }, c);
  if (!ok) throw bad('already-exists', 'Already claimed today');
  return { amount: amt, streak };
});

/* ───────── TASKS ───────── */
exports.claimTask = fn.https.onCall(async (data, ctx) => {
  const { uid } = await activeUser(ctx), c = await cfg(), id = String(data.taskId || '');
  const t = (c.webTasks || {})[id];
  if (!t || t.enabled === false || t.visible === false) throw bad('not-found', 'Task unavailable');
  const ref = t.channelId || t.channelUsername;
  if (!ref) throw bad('failed-precondition', 'This task has no verifiable channel configured');
  {
    let m; try { m = await isMember(chRef({ chatId: ref }), uid); } catch (e) { throw bad('unavailable', 'Telegram verification unavailable: ' + e.message); }
    if (!m) throw bad('failed-precondition', 'Join the channel first');
  }
  const ok = await credit(uid, Number(t.reward), 'task', t.name, u => { u.taskHistory = u.taskHistory || {}; if (u.taskHistory[id]) return false; u.taskHistory[id] = now(); }, c);
  if (!ok) throw bad('already-exists', 'Already completed');
  return { reward: Number(t.reward) };
});
exports.claimRefTask = fn.https.onCall(async (data, ctx) => {
  const { uid } = await activeUser(ctx), c = await cfg(), id = String(data.taskId || '');
  const t = (c.refTasks || {})[id];
  if (!t || t.enabled === false) throw bad('not-found', 'Target unavailable');
  const need = Number(t.requiredRefs);
  const ok = await credit(uid, Number(t.reward), 'ref_task', t.title, u => {
    u.claimedRefTasks = u.claimedRefTasks || {};
    if (u.claimedRefTasks[id] || (u.referrals || 0) < need) return false; u.claimedRefTasks[id] = now();
  }, c);
  if (!ok) throw bad('failed-precondition', 'Not eligible or already claimed');
  await db.ref('refTaskCompletions/' + id + '/' + uid).set({ ts: SV.TIMESTAMP });
  return { reward: Number(t.reward) };
});

/* ───────── PROMO ───────── */
exports.redeemPromo = fn.https.onCall(async (data, ctx) => {
  const { uid } = await activeUser(ctx), c = await cfg();
  const code = String(data.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  if (!code) throw bad('invalid-argument', 'Code required');
  const ps = (await db.ref('promoCodes/' + code).once('value')).val();
  if (!ps || ps.enabled === false) throw bad('not-found', 'Invalid code');
  if (ps.expiresAt && now() > ps.expiresAt) throw bad('failed-precondition', 'Code expired');
  const perUser = Math.max(1, Number(ps.perUserLimit || 1));
  const lock = await db.ref('users/' + uid + '/usedPromos/' + code).transaction(v => (v || 0) >= perUser ? undefined : (v || 0) + 1);
  if (!lock.committed) throw bad('already-exists', 'Already used');
  const g = await db.ref('promoCodes/' + code).transaction(v => {
    if (!v || v.enabled === false || (v.expiresAt && now() > v.expiresAt)) return;
    const l = Number(v.limit || 0); if (l > 0 && (v.used || 0) >= l) return;
    v.used = (v.used || 0) + 1; return v;
  });
  if (!g.committed) { await db.ref('users/' + uid + '/usedPromos/' + code).transaction(v => Math.max(0, (v || 1) - 1) || null); throw bad('resource-exhausted', 'Code limit reached'); }
  const amt = Number(ps.reward || 0);
  const ok = await credit(uid, amt, 'promo', 'Promo ' + code, null, c);
  if (!ok) { await db.ref('promoCodes/' + code + '/used').transaction(v => Math.max(0, (v || 1) - 1)); throw bad('internal', 'Could not credit'); }
  await db.ref('promoRedemptions/' + code + '/' + uid).push({ ts: SV.TIMESTAMP, reward: amt });
  await db.ref('users/' + uid + '/promoHistory').push({ code, reward: amt, ts: SV.TIMESTAMP });
  return { reward: amt };
});

/* ───────── WITHDRAWAL ───────── */
exports.createWithdrawal = fn.https.onCall(async (data, ctx) => {
  const { uid, u } = await activeUser(ctx), c = await cfg();
  if (c.withdrawEnabled === false) throw bad('failed-precondition', 'Withdrawals are disabled');
  if (u.withdrawBlocked) throw bad('permission-denied', 'Withdrawal not allowed for this account');
  const amount = r2(data.amount); if (!(amount > 0)) throw bad('invalid-argument', 'Invalid amount');
  const mid = String(data.methodId || '');
  let m = (await db.ref('paymentMethods/' + mid).once('value')).val();
  if (!m && mid.startsWith('legacy_')) m = { name: mid.slice(7), enabled: true };
  if (!m || m.enabled === false) throw bad('not-found', 'Payment method unavailable');
  let mn = Number(c.minWithdraw != null ? c.minWithdraw : 10), mx = Number(c.maxWithdraw || 0);
  if (m.min) mn = Math.max(mn, Number(m.min)); if (m.max) mx = mx > 0 ? Math.min(mx, Number(m.max)) : Number(m.max);
  if (amount < mn) throw bad('failed-precondition', 'Minimum withdrawal is ' + mn);
  if (mx > 0 && amount > mx) throw bad('failed-precondition', 'Maximum withdrawal is ' + mx);
  const need = Number(c.withdrawRefRequired != null ? c.withdrawRefRequired : 5);
  const fields = toArr(m.fields).map(f => typeof f === 'string' ? { key: f, label: f } : f);
  const given = data.fields || {}, parts = [];
  if (fields.length) { for (const f of fields) { const v = String(given[f.key] || '').trim().slice(0, 120); if (f.required !== false && !v) throw bad('invalid-argument', f.label + ' required'); if (v) parts.push(f.label + ': ' + v); } }
  else { const v = String(given.account || '').trim().slice(0, 120); if (!v) throw bad('invalid-argument', 'Account required'); parts.push(v); }
  const account = parts.join(' | ');
  const pct = c.withdrawChargeEnabled === false ? 0 : Math.min(100, Math.max(0, Number(c.withdrawCharge != null ? c.withdrawCharge : (c.withdrawFee || 0))));
  const chargeAmount = r2(amount * pct / 100), finalAmount = Math.max(0, r2(amount - chargeAmount));
  const id = 'WD' + now() + Math.floor(Math.random() * 1000), label = c.currencySymbol || 'BDT';
  const tx = await db.ref('users/' + uid).transaction(x => {
    if (x === null) return x;
    if (x.isBanned || (x.balance || 0) < amount || (x.referrals || 0) < need) return;
    if (x.pendingWithdraw) return;
    x.balance = r2(x.balance - amount); x.pendingWithdraw = id; x.totalWithdrawn = r2((x.totalWithdrawn || 0) + amount); return x;
  });
  if (!tx.committed || !tx.snapshot.exists()) throw bad('failed-precondition', 'Insufficient balance, pending request, or referral requirement not met');
  const d = { wdId: id, userId: uid, userName: u.name || 'User', method: m.name, methodId: mid, account, amount, chargePct: pct, chargeAmount, finalAmount, currency: label, status: 'pending', timestamp: now() };
  try {
    await db.ref().update({
      ['withdrawals/' + id]: d, ['users/' + uid + '/withdrawHistory/' + id]: d,
      ['transactions/' + uid + '/' + db.ref().push().key]: { type: 'withdraw', amount: -amount, note: 'Withdraw ' + m.name, currency: label, ts: SV.TIMESTAMP }
    });
  } catch (e) {
    await db.ref('users/' + uid).transaction(x => { if (!x || x.pendingWithdraw !== id) return x; x.balance = r2(x.balance + amount); x.totalWithdrawn = r2(x.totalWithdrawn - amount); x.pendingWithdraw = false; return x; });
    throw bad('internal', 'Could not create request — nothing was deducted');
  }
  await notifyUser(uid, 'Withdrawal submitted', amount + ' ' + label + ' via ' + m.name);
  return { id, finalAmount };
});
exports.adminWithdrawal = fn.https.onCall(async (data, ctx) => {
  const a = await requireAdmin(ctx, ['finance']), id = String(data.id || ''), act = String(data.action || ''), note = String(data.note || '').slice(0, 300);
  const to = { approve: 'approved', reject: 'rejected', processing: 'processing' }[act];
  if (!to) throw bad('invalid-argument', 'action');
  const r = await db.ref('withdrawals/' + id).transaction(w => {
    if (!w) return;
    const ok = to === 'processing' ? w.status === 'pending' : (w.status === 'pending' || w.status === 'processing');
    if (!ok) return;
    w.status = to; w.adminNote = note; w.processedAt = now(); w.processedBy = a.email; return w;
  });
  if (!r.committed) throw bad('failed-precondition', 'Already processed or not found');
  const w = r.snapshot.val(), uid = w.userId, label = w.currency || (await cfg()).currencySymbol || '';
  await db.ref('users/' + uid + '/withdrawHistory/' + id).update({ status: to, adminNote: note });
  if (to !== 'processing') {
    await db.ref('users/' + uid + '/pendingWithdraw').set(false);
    if (to === 'rejected') {
      await db.ref('users/' + uid).transaction(u => { if (!u) return u; u.balance = r2((u.balance || 0) + Number(w.amount)); u.totalWithdrawn = Math.max(0, r2((u.totalWithdrawn || 0) - Number(w.amount))); return u; });
      await db.ref('transactions/' + uid).push({ type: 'refund', amount: Number(w.amount), note: 'Withdrawal rejected ' + id, currency: label, ts: SV.TIMESTAMP, ref: id });
    }
  }
  const title = { approved: 'Withdrawal Approved', rejected: 'Withdrawal Rejected', processing: 'Withdrawal Processing' }[to];
  await notifyUser(uid, title, (to === 'rejected' ? 'Refunded: ' : '') + w.amount + ' ' + label + (note ? ' — ' + note : ''));
  tgNotify(uid, '<b>' + title + '</b>\n' + w.amount + ' ' + label + (note ? '\n' + note : ''));
  await adminLog(a, 'withdraw_' + to, id + ' user ' + uid + ' amount ' + w.amount);
  return { ok: true };
});

/* ───────── ADMIN BALANCE / USERS / VIP ───────── */
exports.adminAdjustBalance = fn.https.onCall(async (data, ctx) => {
  const a = await requireAdmin(ctx, ['finance']), uid = String(data.uid || ''), amt = r2(data.amount), reason = String(data.reason || '').trim().slice(0, 200);
  if (!uid || !amt || amt === 0 || !reason) throw bad('invalid-argument', 'uid, non-zero amount and reason are required');
  const label = (await cfg()).currencySymbol || '';
  const r = await db.ref('users/' + uid).transaction(u => { if (!u) return u; if (amt < 0 && (u.balance || 0) < -amt) return; u.balance = r2((u.balance || 0) + amt); if (amt > 0) u.totalEarned = r2((u.totalEarned || 0) + amt); return u; });
  if (!r.committed || !r.snapshot.exists()) throw bad('failed-precondition', 'User missing or insufficient balance');
  await db.ref('transactions/' + uid).push({ type: amt > 0 ? 'admin_add' : 'admin_deduct', amount: amt, note: reason, currency: label, by: a.email, ts: SV.TIMESTAMP });
  await notifyUser(uid, 'Balance update', (amt > 0 ? '+' : '') + amt + ' ' + label + ' — ' + reason);
  await adminLog(a, amt > 0 ? 'balance_add' : 'balance_deduct', 'user ' + uid + ' ' + amt + ' ' + reason);
  return { balance: r.snapshot.val().balance };
});
exports.adminUser = fn.https.onCall(async (data, ctx) => {
  const a = await requireAdmin(ctx, ['support']), uid = String(data.uid || '');
  if (!(await loadUser(uid))) throw bad('not-found', 'User not found');
  const A = data.action;
  if (A === 'ban') await db.ref('users/' + uid).update({ isBanned: true, banReason: String(data.reason || 'Blocked by admin.').slice(0, 200) });
  else if (A === 'unban') await db.ref('users/' + uid).update({ isBanned: false, banReason: '' });
  else if (A === 'withdrawBlock') await db.ref('users/' + uid + '/withdrawBlocked').set(!!data.value);
  else throw bad('invalid-argument', 'action');
  await adminLog(a, 'user_' + A, uid); return { ok: true };
});
exports.adminSetVip = fn.https.onCall(async (data, ctx) => {
  const a = await requireAdmin(ctx, ['content']), uid = String(data.uid || '');
  if (!(await loadUser(uid))) throw bad('not-found', 'User not found');
  if (data.action === 'remove') await db.ref('users/' + uid + '/vip').remove();
  else {
    const p = (await db.ref('vipPlans/' + String(data.planId)).once('value')).val(); if (!p) throw bad('not-found', 'Plan not found');
    const days = Number(data.days || p.durationDays || 30);
    await db.ref('users/' + uid + '/vip').set({ planId: data.planId, name: p.name, rewardBoostPct: p.rewardBoostPct || 0, expiresAt: now() + days * 864e5, grantedBy: a.email });
    await notifyUser(uid, 'VIP updated', p.name + ' • ' + days + ' days');
  }
  await adminLog(a, 'vip_' + (data.action || 'grant'), uid); return { ok: true };
});
exports.buyVip = fn.https.onCall(async (data, ctx) => {
  const { uid } = await activeUser(ctx), c = await cfg();
  const p = (await db.ref('vipPlans/' + String(data.planId)).once('value')).val();
  if (!p || p.enabled === false) throw bad('not-found', 'Plan unavailable');
  const price = r2(p.price), exp = now() + Number(p.durationDays || 30) * 864e5;
  const r = await db.ref('users/' + uid).transaction(u => { if (!u || u.isBanned || (u.balance || 0) < price) return; u.balance = r2(u.balance - price); u.vip = { planId: data.planId, name: p.name, rewardBoostPct: p.rewardBoostPct || 0, expiresAt: exp }; return u; });
  if (!r.committed) throw bad('failed-precondition', 'Insufficient balance');
  await db.ref('transactions/' + uid).push({ type: 'vip', amount: -price, note: 'VIP ' + p.name, currency: c.currencySymbol || '', ts: SV.TIMESTAMP });
  await db.ref('vipHistory/' + uid).push({ name: p.name, price, expiresAt: exp, ts: SV.TIMESTAMP });
  await notifyUser(uid, 'VIP activated', p.name); return { expiresAt: exp };
});

/* ───────── GIVEAWAYS ───────── */
exports.joinGiveaway = fn.https.onCall(async (data, ctx) => {
  const { uid, u } = await activeUser(ctx), id = String(data.id || '');
  const r = await db.ref('giveaways/' + id).transaction(g => {
    if (!g) return;
    if (g.status === 'completed' || g.status === 'stopped' || (g.endDate && now() > g.endDate) || (g.startDate && now() < g.startDate)) return;
    g.participants = g.participants || {}; if (g.participants[uid]) return;
    if (g.requireRefs && (u.referrals || 0) < Number(g.minRefs || 0)) return;
    if (g.maxParticipants && Object.keys(g.participants).length >= g.maxParticipants) return;
    g.participants[uid] = { name: u.name || 'User', refs: u.referrals || 0, joinedAt: now() }; return g;
  });
  if (!r.committed) throw bad('failed-precondition', 'Cannot join (closed, full, duplicate or requirement not met)');
  return { ok: true };
});
exports.adminPickWinners = fn.https.onCall(async (data, ctx) => {
  const a = await requireAdmin(ctx, ['content']), id = String(data.id || ''), c = await cfg();
  const g = (await db.ref('giveaways/' + id).once('value')).val(); if (!g) throw bad('not-found', 'Giveaway not found');
  const ids = Object.keys(g.participants || {}).sort(); if (!ids.length) throw bad('failed-precondition', 'No participants');
  const lock = await db.ref('giveaways/' + id + '/status').transaction(v => v === 'completed' ? undefined : 'completed');
  if (!lock.committed) throw bad('already-exists', 'Already completed');
  const arr = ids.slice(); for (let i = arr.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [arr[i], arr[j]] = [arr[j], arr[i]]; }
  const win = arr.slice(0, Math.min(Number(g.winnerCount || 1), arr.length)), obj = {};
  for (const w of win) { obj[w] = { selectedAt: now(), prize: g.reward, name: (g.participants[w] || {}).name || '' }; await credit(w, Number(g.reward), 'giveaway', g.title, null, c); await notifyUser(w, '🎉 You won!', g.title + ' — +' + g.reward); }
  await db.ref('giveaways/' + id).update({ winners: obj, completedAt: now(), audit: { method: 'crypto.randomInt Fisher-Yates over sorted participant ids', snapshotCount: ids.length, snapshot: ids, drawnBy: a.email } });
  await db.ref('notifications/global').push({ title: 'Giveaway winners', message: g.title + ' — winners announced!', ts: SV.TIMESTAMP });
  await adminLog(a, 'giveaway_winners', id); return { winners: win };
});

/* ───────── GAMES (server-side RNG) ───────── */
exports.playGame = fn.https.onCall(async (data, ctx) => {
  const { uid } = await activeUser(ctx), c = await cfg(), game = String(data.game || '');
  const gs = (c.gameSettings || c.games || {})[game];
  if (!gs || gs.enabled === false) throw bad('failed-precondition', 'Game disabled');
  const limit = Number(gs.dailyLimit || gs.limit || 3), t = dayKey(), reward = Number(gs.reward || 0);
  const consume = () => db.ref('users/' + uid).transaction(u => { if (!u || u.isBanned) return; u.gamePlays = u.gamePlays || {}; u.gamePlays[t] = u.gamePlays[t] || {}; const p = Number(u.gamePlays[t][game] || 0); if (p >= limit) return; u.gamePlays[t][game] = p + 1; u.gamesPlayed = (u.gamesPlayed || 0) + 1; return u; });
  if (game === 'guess') {
    const sref = db.ref('gameState/' + uid + '/guess');
    if (data.step === 'start') {
      const r = await consume(); if (!r.committed) throw bad('resource-exhausted', 'Daily limit reached');
      await sref.set({ target: crypto.randomInt(1, 101), tries: 0 }); return { started: true };
    }
    const st = (await sref.once('value')).val(); if (!st) throw bad('failed-precondition', 'Start the game first');
    const g = Number(data.value); if (!(g >= 1 && g <= 100)) throw bad('invalid-argument', 'Guess 1-100');
    const tries = st.tries + 1;
    if (g === st.target) { await sref.remove(); await credit(uid, reward, 'game', 'guess', null, c); return { result: 'win', reward, tries }; }
    if (tries >= 7) { await sref.remove(); return { result: 'lose', answer: st.target, tries }; }
    await sref.update({ tries }); return { result: g < st.target ? 'higher' : 'lower', tries };
  }
  const r = await consume(); if (!r.committed) throw bad('resource-exhausted', 'Daily limit reached');
  const chance = Number(gs.winChance != null ? gs.winChance : 40), win = crypto.randomInt(100) < chance;
  if (win) await credit(uid, reward, 'game', game, null, c);
  return { win, reward: win ? reward : 0 };
});

/* ───────── ADMIN: broadcast / notifications ───────── */
exports.adminBroadcast = fn.https.onCall(async (data, ctx) => {
  const a = await requireAdmin(ctx, ['content', 'support']), msg = String(data.message || '').trim().slice(0, 3500), title = String(data.title || 'Notice').slice(0, 100);
  if (!msg) throw bad('invalid-argument', 'Message required');
  await db.ref('notifications/global').push({ title, message: msg, ts: SV.TIMESTAMP });
  let sent = 0, failed = 0;
  if (data.telegram) {
    const ids = Object.keys((await db.ref('users').once('value')).val() || {});
    for (let i = 0; i < ids.length; i += 25) {
      await Promise.all(ids.slice(i, i + 25).map(id => tg('sendMessage', { chat_id: id, text: '<b>' + title + '</b>\n' + msg, parse_mode: 'HTML' }).then(r => r.ok ? sent++ : failed++).catch(() => failed++)));
      await new Promise(r => setTimeout(r, 1000));
    }
  }
  await adminLog(a, 'broadcast', title + ' sent ' + sent + ' failed ' + failed); return { sent, failed };
});

/* ───────── LEADERBOARDS ───────── */
async function topScores(path, n) { const s = await db.ref(path).orderByValue().limitToLast(n).once('value'); const a = []; s.forEach(c => a.push({ uid: c.key, score: c.val() })); return a.reverse(); }
async function decorate(list) { return Promise.all(list.map(async x => { const u = (await loadUser(x.uid)) || {}; return { uid: x.uid, name: u.name || 'User', photo: u.photo || '', verified: u.channelVerified === true, vip: !!(u.vip && u.vip.expiresAt > now()), score: x.score }; })); }
exports.rebuildLeaderboards = fn.pubsub.schedule('every 10 minutes').onRun(async () => {
  const out = {};
  out.day = { key: dayKey(), list: await decorate(await topScores('periodScores/day/' + dayKey(), 50)) };
  out.week = { key: weekKey(), list: await decorate(await topScores('periodScores/week/' + weekKey(), 50)) };
  out.month = { key: monthKey(), list: await decorate(await topScores('periodScores/month/' + monthKey(), 50)) };
  const tot = await db.ref('users').orderByChild('totalEarned').limitToLast(50).once('value'); let a = [];
  tot.forEach(c => { const u = c.val(); if (!u.isBanned && u.totalEarned > 0) a.push({ uid: c.key, score: u.totalEarned, ...pick(u) }); });
  out.all = { key: 'all', list: a.reverse() };
  const rf = await db.ref('users').orderByChild('referrals').limitToLast(50).once('value'); a = [];
  rf.forEach(c => { const u = c.val(); if (!u.isBanned && u.referrals > 0) a.push({ uid: c.key, score: u.referrals, ...pick(u) }); });
  out.refs = { key: 'refs', list: a.reverse() };
  for (const k of Object.keys(out)) out[k].updatedAt = now();
  await db.ref('leaderboard').set(out);
});
function pick(u) { return { name: u.name || 'User', photo: u.photo || '', verified: u.channelVerified === true, vip: !!(u.vip && u.vip.expiresAt > now()) }; }
async function payPeriod(p, key, c) {
  const rewards = toArr(((c.leaderboardRewards || {})[p]) || []).map(Number).filter(x => x > 0); if (!rewards.length) return;
  const gate = await db.ref('leaderboardPaid/' + p + '/' + key).transaction(v => v ? undefined : { ts: now() });
  if (!gate.committed) return;
  const top = await topScores('periodScores/' + p + '/' + key, rewards.length), paid = [];
  for (let i = 0; i < top.length; i++) {
    const ok = await credit(top[i].uid, rewards[i], 'leaderboard', p + ' #' + (i + 1) + ' (' + key + ')', null, c);
    if (ok) { paid.push({ uid: top[i].uid, rank: i + 1, amount: rewards[i] }); await notifyUser(top[i].uid, 'Leaderboard reward', p + ' rank #' + (i + 1) + ' — +' + rewards[i]); }
  }
  await db.ref('leaderboardPaid/' + p + '/' + key).update({ paid });
}
exports.payLeaderboardRewards = fn.pubsub.schedule('5 0 * * *').timeZone('UTC').onRun(async () => {
  const c = await cfg(), y = now() - 864e5, d = new Date();
  await payPeriod('day', dayKey(y), c);
  if (d.getUTCDay() === 1) await payPeriod('week', weekKey(y), c);
  if (d.getUTCDate() === 1) await payPeriod('month', monthKey(y), c);
});

/* ───────── ADMIN PING (lets admin.html detect that the backend is deployed) ───────── */
exports.adminPing = fn.https.onCall(async (data, ctx) => { const a = await requireAdmin(ctx); return { ok: true, role: a.role }; });
