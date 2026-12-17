const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { q, submitReport, updateReport, estNow, backupNow, dailyBackup, listBackups, BACKUP_DIR } = require('./db');
const email = require('./email');
const auth = require('./auth');
const importer = require('./importer');

const app = express();
const PORT = process.env.PORT || 3000;
const isProd = process.env.NODE_ENV === 'production';
const VERSION = '2.1.0';

app.set('trust proxy', 1); // Render sits behind one proxy; needed so the wrong-code limiter sees real addresses
app.use(express.json({ limit: '5mb' }));
if (isProd) { app.use(express.static(path.join(__dirname, '..', 'client', 'dist'))); }
else { app.use(cors()); }

// ── Open routes (no code needed) ──
app.get('/api/health', (_, res) => res.json({ ok: true, version: VERSION, time: estNow(), configured: auth.configured() }));

// Tells the app which codes the device currently holds are valid.
app.post('/api/auth/check', (req, res) => {
  if (!auth.configured()) return res.status(503).json({ error: 'Access codes are not set up on the server (CREW_PASSCODE and ADMIN_PIN).', code: 'NOT_CONFIGURED' });
  const ip = req.ip || 'unknown';
  if (auth.blocked(ip)) return res.status(429).json({ error: 'Too many wrong PIN codes. Wait 15 minutes and try again.', code: 'LOCKED' });
  const a = auth.check(req);
  if (a.tried && !a.crew) auth.noteFail(ip);
  else if (a.triedAdmin && !a.admin) auth.noteFail(ip);
  res.json({ crew: a.crew, admin: a.admin });
});

// ── Everything below needs the crew passcode ──
app.use('/api', auth.crew);
const admin = auth.admin;

app.get('/api/lists', (_, res) => {
  res.json({ foremen: q.getList('foremen'), employees: q.getList('employees'), sites: q.getList('sites'), workers: q.getList('workers'), mep: q.getList('mep') });
});

['foremen','employees','sites','workers','mep'].forEach(table => {
  // Adding a name stays open to crew ("+ Add Person" on the login screen). Renaming and deleting are admin only.
  app.post(`/api/${table}`, (req, res) => { const { name } = req.body || {}; if (!name?.trim()) return res.status(400).json({ error: 'Name required' }); q.add(table, name.trim()); res.json({ [table]: q.getList(table) }); });
  app.put(`/api/${table}`, admin, (req, res) => { const { oldName, newName } = req.body || {}; if (!oldName || !newName?.trim()) return res.status(400).json({ error: 'Name required' }); try { q.rename(table, oldName, newName.trim()); } catch (e) { return res.status(400).json({ error: 'That name already exists' }); } res.json({ [table]: q.getList(table) }); });
  app.delete(`/api/${table}/:name`, admin, (req, res) => { q.remove(table, req.params.name); res.json({ [table]: q.getList(table) }); });
});

// Recipients — admin only (controls who receives every report)
app.get('/api/recipients', admin, (_, res) => res.json({ recipients: q.getRecipients() }));
app.post('/api/recipients', admin, (req, res) => { const { email: addr, name } = req.body || {}; if (!addr?.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr.trim())) return res.status(400).json({ error: 'Valid email required' }); q.addRecipient.run(addr.trim().toLowerCase(), name?.trim() || null); res.json({ recipients: q.getRecipients() }); });
app.put('/api/recipients/:id/toggle', admin, (req, res) => { q.toggleRecipient.run(req.body && req.body.active ? 1 : 0, +req.params.id); res.json({ recipients: q.getRecipients() }); });
app.delete('/api/recipients/:id', admin, (req, res) => { q.deleteRecipient.run(+req.params.id); res.json({ recipients: q.getRecipients() }); });

// Submit new report (crew)
app.post('/api/reports', async (req, res) => {
  try {
    const d = req.body || {};
    if (!d.foreman || !d.date) return res.status(400).json({ error: 'Missing fields' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date)) return res.status(400).json({ error: 'Bad date' });
    const reportId = submitReport(d);
    const report = q.reportById.get(reportId);
    const crew = q.reportCrew.all(reportId);
    const emails = q.activeRecipients();
    let emailSent = false, emailError = null;
    if (emails.length) { const r = await email.sendReport(report, crew, emails); emailSent = !!(r && r.success && r.mode !== 'console'); if (r && !r.success) emailError = r.error; }
    res.json({ success: true, reportId, emailSent, emailError });
  } catch (err) { console.error('Submit error:', err); res.status(500).json({ error: err.message }); }
});

// Edit existing report (admin)
app.put('/api/reports/:id', admin, async (req, res) => {
  try {
    const newLog = updateReport(+req.params.id, req.body || {});
    res.json({ success: true, changeLog: newLog });
  } catch (err) { console.error('Update error:', err); res.status(err.message === 'Report not found' ? 404 : 500).json({ error: err.message }); }
});

// Delete report (admin) — v2.1.0: flags the report as deleted. Nothing is erased.
app.delete('/api/reports/:id', admin, (req, res) => {
  try {
    const r = q.softDeleteReport.run(estNow(), +req.params.id);
    if (!r.changes) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Restore a deleted report (admin)
app.post('/api/reports/:id/restore', admin, (req, res) => {
  try {
    const r = q.restoreReport.run(+req.params.id);
    if (!r.changes) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Send single report via Resend (admin)
app.post('/api/send-report/:id', admin, async (req, res) => {
  try {
    const report = q.reportById.get(+req.params.id);
    if (!report) return res.status(404).json({ error: 'Not found' });
    const crew = q.reportCrew.all(report.id);
    const emails = q.activeRecipients();
    if (!emails.length) return res.json({ success: false, error: 'No active recipients' });
    const result = await email.sendReport(report, crew, emails);
    res.json(result);
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// Send all reports for a date (admin) — v2.1.0: counts what actually sent and what failed
app.post('/api/send-day/:date', admin, async (req, res) => {
  try {
    const reports = q.reportsByDate.all(req.params.date);
    if (!reports.length) return res.json({ success: false, error: 'No reports' });
    const emails = q.activeRecipients();
    if (!emails.length) return res.json({ success: false, error: 'No recipients' });
    let sent = 0, failed = 0, lastError = null;
    for (const r of reports) {
      const crew = q.reportCrew.all(r.id);
      const out = await email.sendReport(r, crew, emails);
      if (out && out.success) sent++; else { failed++; lastError = (out && out.error) || 'Unknown error'; }
    }
    res.json({ success: failed === 0, sent, failed, error: lastError });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

function parseJson(v, fallback) { try { return JSON.parse(v || ''); } catch (e) { return fallback; } }
function parseReport(r) {
  return {
    ...r,
    subs_list: parseJson(r.subs_list, []),
    equipment_list: parseJson(r.equipment_list, []),
    jobs_data: parseJson(r.jobs_data, []),
    sites_data: parseJson(r.sites_data, []),
    change_log: parseJson(r.change_log, []),
    crew: q.reportCrew.all(r.id)
  };
}

// Reading reports is admin only (they contain everyone's hours)
app.get('/api/reports/deleted', admin, (_, res) => res.json({ reports: q.deletedReports.all().map(parseReport) }));
app.get('/api/reports/month/:ym', admin, (req, res) => {
  const reports = q.reportsByMonth.all(`${req.params.ym}%`).map(parseReport);
  res.json({ reports });
});
app.get('/api/reports/date/:date', admin, (req, res) => {
  const reports = q.reportsByDate.all(req.params.date).map(parseReport);
  res.json({ reports });
});
app.get('/api/reports/:id', admin, (req, res) => {
  const r = q.reportById.get(+req.params.id);
  if (!r) return res.status(404).json({ error: 'Not found' });
  res.json({ report: parseReport(r) });
});

app.get('/api/off/month/:ym', admin, (req, res) => res.json({ offDays: q.getOffByMonth(req.params.ym) }));
app.get('/api/off/:date', admin, (req, res) => res.json({ offDays: q.getOffByDate(req.params.date) }));
app.post('/api/off/toggle', admin, (req, res) => {
  const { name, date } = req.body || {};
  if (!name || !date) return res.status(400).json({ error: 'Name and date required' });
  const isOff = q.toggleOff(name, date);
  res.json({ isOff, offDays: q.getOffByDate(date) });
});

app.get('/api/pings', (_, res) => res.json({ pings: q.getPings() }));
app.post('/api/pings', (req, res) => { if (!req.body || !req.body.msg) return res.status(400).json({ error: 'Message required' }); q.addPing.run(String(req.body.msg).slice(0, 500), req.body.from || 'System'); res.json({ pings: q.getPings() }); });
app.delete('/api/pings/all', admin, (_, res) => { q.clearPings(); res.json({ pings: [] }); });
app.delete('/api/pings/:id', admin, (req, res) => { q.deletePing.run(+req.params.id); res.json({ pings: q.getPings() }); });

app.get('/api/sessions/:foreman', (req, res) => {
  const row = q.getSession.get(req.params.foreman);
  res.json({ session: row ? parseJson(row.data, null) : null });
});

// ── Backups (admin) ──
app.get('/api/admin/backups', admin, (_, res) => res.json({ backups: listBackups() }));
app.get('/api/admin/backup/download', admin, async (_, res) => {
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const file = await backupNow(`download-${stamp}`);
    res.download(file, `jfp-backup-${stamp}.db`, () => { fs.unlink(file, () => {}); });
  } catch (err) { console.error('Backup download failed:', err); res.status(500).json({ error: err.message }); }
});

// ── Import from the old app (admin) ── reads the old app; never changes it
app.get('/api/admin/import', admin, (_, res) => res.json(importer.status()));
let importing = false;
app.post('/api/admin/import', admin, async (_, res) => {
  if (importing) return res.status(409).json({ error: 'An import is already running' });
  importing = true;
  try { await backupNow(`before-import-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`); res.json(await importer.run()); }
  catch (err) { console.error('Import failed:', err); res.status(400).json({ error: err.message }); }
  finally { importing = false; }
});

app.use('/api', (_, res) => res.status(404).json({ error: 'Not found' }));
if (isProd) { app.get('*', (_, res) => res.sendFile(path.join(__dirname, '..', 'client', 'dist', 'index.html'))); }

email.init();
dailyBackup();
setInterval(dailyBackup, 60 * 60 * 1000).unref(); // checks hourly; saves one copy per day, keeps 30
if (!auth.configured()) console.log('⛔ CREW_PASSCODE and ADMIN_PIN are not set — the app will refuse all requests until they are.');
app.listen(PORT, '0.0.0.0', () => { console.log(`\n  🔨 JFP Field Reports v${VERSION}\n  📡 http://localhost:${PORT}\n  🌍 ${isProd ? 'PRODUCTION' : 'DEV'}\n  🕐 ${estNow()} ET\n`); });
