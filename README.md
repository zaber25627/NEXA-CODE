# TaskHive — Backend, Rules, Migration, Checklist, Test Report

Files: `index.html` (User Panel) · `admin.html` (Admin Panel) · `functions/` · `database.rules.json` · `scripts/migrate-balance.js`

## 1. How the two modes work
* **Secure mode** – Cloud Functions are deployed. Telegram `initData` is verified on the server (HMAC), the user signs in to Firebase with a custom token, and every reward / withdrawal / verification / device decision happens in the functions. The database rules then block all client writes to balances.
* **Legacy mode** – functions NOT deployed (`authTelegram` returns not-found). The panels fall back to the old client-side logic so nothing breaks, but **rewards can be forged from the browser**. Admin shows a "Legacy mode" badge.
Do NOT deploy `database.rules.json` before the functions work, or legacy mode loses write access.

## 2. Deploy (once)
1. Firebase project `pro-vice` → upgrade to **Blaze** (Functions need it).
2. `npm i -g firebase-tools && firebase login`
3. In this folder: `firebase use pro-vice`, then `cd functions && npm i && cd ..`
4. Bot token as a secret (never in HTML/DB): `firebase functions:secrets:set BOT_TOKEN`
5. Deploy functions first: `firebase deploy --only functions`
6. Console → Authentication → enable **Email/Password**; create the admin user; copy its UID.
7. Console → Realtime Database → add `admins/<UID>` = `"super"` (roles: super, finance, content, support).
8. Add the bot as **admin** in every required channel.
9. Back up the DB (Console → Export JSON), then `firebase deploy --only database`.
10. Region: functions use `us-central1`. If you change it, change `FN_REGION` in both HTML files and `FUNCTIONS_REGION`.
11. Remove `config/botVerifyToken` and `adminSecrets/botToken` from the database (admin → Channels → clear field).

## 3. Balance migration
The supplied files only ever used ONE balance field (`users/{id}/balance`), so **nothing needs merging for your current data**. If an older schema had other fields, run (service-account key required):
```
export GOOGLE_APPLICATION_CREDENTIALS=key.json
node scripts/migrate-balance.js                       # dry run + report file
node scripts/migrate-balance.js --apply --fields=mainBalance,taskBalance
node scripts/migrate-balance.js --rollback --apply    # undo
```
Report lists: legacy fields → unified `balance`; each user processed once (marker `migration/balanceV2/{uid}`, so a retry never double-adds); legacy values are moved into the marker (not deleted); users with invalid/negative values go to `manualReview`.

## 4. Backend function map
authTelegram · registerDevice · requestDeviceChange · verifyChannels · startAd/claimAd · claimBonus · claimTask · claimRefTask · redeemPromo · createWithdrawal · buyVip · joinGiveaway · playGame · rebuildLeaderboards (10 min) · payLeaderboardRewards (daily 00:05 UTC) · admin*: Ping, Withdrawal, AdjustBalance, User, Device, Verification, SetVip, PickWinners, Broadcast.
Idempotency: withdrawal status transitions and refunds are gated by a transaction on `withdrawals/{id}` (only pending/processing can change, so approve/reject/refund happen once); task, referral-target and bonus claims are gated inside the user transaction; leaderboard periods are gated by `leaderboardPaid`.

## 5. Functionality checklist (what each screen does)
User: Home (balance, verified tick, VIP, announcements, bonus countdown, recent activity, leaderboard preview, bell + reward bell) · Earn (15 s wait, hourly/daily limits) · TG Tasks (Join + Verify, real getChatMember) · Refer (link, copy/share, active/total, history, targets with progress/claim/history) · Withdraw (dynamic fields per method, min amount + min referrals, fee, confirm, history incl. processing) · Games · Giveaway · Promo · VIP · Leaderboard (daily/weekly/monthly/all/referrers, rank, rewards) · Support/links · Notifications (read/unread, mark all).
Admin: Dashboard · Users (filters, profile, balance, ban, VIP, device, verification) · Transactions · Withdrawals (processing/approve/reject with reason) · Payment methods (fields, logo, order, enable) · Ads · Referral & bonus · VIP · Giveaways (start/stop/winners) · Promo · Channels · TG tasks + referral targets (+ completion stats/users) · Games · Leaderboard rewards · Notices/announcements/notifications/Telegram broadcast · VPN · Settings (currency, branding, withdrawal, support) · Security (devices, suspicious, roles, logs).

## 6. Test report (honest)
**Actually executed** (headless Chromium, in-memory mock of Firebase + Telegram, no real services):
* both files parse; user app boots in legacy mode and in secure mode (mock functions); all user pages open without JS errors;
* referral-target progress/locked/available/claim, dynamic payment fields, withdrawal creation (balance deducted, pending lock), notification unread → mark-all-read, daily leaderboard + rank, announcement display, secure-mode calls routed to the right function names/arguments;
* admin: login with object-style admin record, all 18 pages open without errors, dashboard numbers, reject requires reason, refund exactly once, second processing blocked, manual balance adjust (+ transaction), add referral target, add payment method with fields.
**NOT executed / not verified:** Cloud Functions code was only syntax-checked (never run); database rules never loaded in the emulator; real Telegram initData, getChatMember, ad networks (Adsgram/Monetag/GigaPub), Telegram messages, scheduled functions, scale, real phones. Treat the backend as untested until you run it on a staging Firebase project (emulator: `firebase emulators:start`).

## 7. Known limitations
* Ad completion itself cannot be proven by a front-end SDK; the server enforces the 15 s timer, limits and one claim per session, but true proof needs the ad network's server-to-server postback.
* Device identity = fingerprint + per-install secret; clearing storage plus a changed fingerprint triggers a change request. Not a hardware ID.
* Admin dashboard/users read the whole `users` tree (fine for thousands, not millions). Scheduled leaderboards read top-50 only.
* Roles are enforced in the UI and in admin functions; direct admin DB writes (config, catalogs) are allowed to any admin by the rules.
* Games use server RNG but do not prove the user watched the game ads.
* Legacy mode remains for rollout only; remove it once the backend is live.
