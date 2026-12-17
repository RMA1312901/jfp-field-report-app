// v2.1.0 — access control.
// CREW_PASSCODE: required to use the app at all.
// ADMIN_PIN: additionally required for the Admin Panel (view/edit/delete reports, lists, recipients, backups).
// Both are set as environment variables on Render. They are never stored in the code.
const crypto = require('crypto');

const isProd = process.env.NODE_ENV === 'production';
const CREW = (process.env.CREW_PASSCODE || '').trim();
const ADMIN = (process.env.ADMIN_PIN || '').trim();
// In production the app refuses to run open. In local dev with no codes set, it stays open.
const OPEN_DEV = !isProd && !CREW && !ADMIN;

function same(a, b) {
  if (!a || !b) return false;
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Wrong-code limiter: 10 wrong tries per 15 minutes per device address.
const WINDOW = 15 * 60 * 1000, MAX_FAILS = 10;
const fails = new Map();
function blocked(ip) {
  const f = fails.get(ip);
  if (!f) return false;
  if (Date.now() - f.first > WINDOW) { fails.delete(ip); return false; }
  return f.count >= MAX_FAILS;
}
function noteFail(ip) {
  const f = fails.get(ip);
  if (!f || Date.now() - f.first > WINDOW) fails.set(ip, { first: Date.now(), count: 1 });
  else f.count++;
}
setInterval(() => { const now = Date.now(); for (const [k, f] of fails) if (now - f.first > WINDOW) fails.delete(k); }, WINDOW).unref();

function configured() { return OPEN_DEV || (!!CREW && !!ADMIN); }

function check(req) {
  if (OPEN_DEV) return { crew: true, admin: true };
  const crewCode = req.get('x-crew-code') || '';
  const adminPin = req.get('x-admin-pin') || '';
  const admin = same(adminPin, ADMIN);
  // A valid admin PIN also counts as crew access.
  const crew = admin || same(crewCode, CREW);
  return { crew, admin, tried: !!(crewCode || adminPin), triedAdmin: !!adminPin };
}

function guard(level) {
  return (req, res, next) => {
    if (!configured()) return res.status(503).json({ error: 'Access codes are not set up on the server (CREW_PASSCODE and ADMIN_PIN).', code: 'NOT_CONFIGURED' });
    const ip = req.ip || 'unknown';
    if (blocked(ip)) return res.status(429).json({ error: 'Too many wrong PIN codes. Wait 15 minutes and try again.', code: 'LOCKED' });
    const a = check(req);
    if (level === 'admin') {
      if (a.admin) return next();
      if (a.triedAdmin) noteFail(ip);
      return res.status(401).json({ error: 'Admin PIN code required', code: 'ADMIN' });
    }
    if (a.crew) return next();
    if (a.tried) noteFail(ip);
    return res.status(401).json({ error: 'Crew PIN code required', code: 'CREW' });
  };
}

module.exports = { crew: guard('crew'), admin: guard('admin'), check, configured, blocked, noteFail };
