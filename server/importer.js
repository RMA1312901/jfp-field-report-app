// v2.1.0 — one-button copy of everything from the old (v2.0.0) app into this one.
// It only READS from the old app through its public pages. Nothing on the old app is changed.
// Safe to run more than once before go-live. Once the crew has submitted a report here, it refuses,
// so it can never overwrite work entered in this app.
const { db, q, estNow } = require('./db');

const SOURCE = (process.env.IMPORT_SOURCE_URL || 'https://jfp-field-report-app.onrender.com').replace(/\/+$/, '');
const LISTS = ['foremen', 'employees', 'sites', 'workers', 'mep'];

async function get(path) {
  const res = await fetch(SOURCE + path, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Old app answered ${res.status} for ${path}`);
  return res.json();
}

function months() {
  const out = []; const now = new Date();
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 1));
  for (let d = new Date(Date.UTC(2025, 0, 1)); d <= end; d.setUTCMonth(d.getUTCMonth() + 1)) out.push(d.toISOString().slice(0, 7));
  return out;
}

function status() {
  const own = db.prepare('SELECT COUNT(*) c FROM reports WHERE imported = 0').get().c;
  const imported = db.prepare('SELECT COUNT(*) c FROM reports WHERE imported = 1').get().c;
  return { source: SOURCE, importedReports: imported, reportsEnteredHere: own, allowed: own === 0 };
}

async function run() {
  if (!status().allowed) throw new Error('Reports have already been entered in this app, so importing is switched off to protect them.');

  // 1. Read everything from the old app first. If any read fails, nothing here is changed.
  const lists = await get('/api/lists');
  const reports = []; const offDays = [];
  for (const ym of months()) {
    const r = await get(`/api/reports/month/${ym}`); reports.push(...(r.reports || []));
    const o = await get(`/api/off/month/${ym}`); offDays.push(...(o.offDays || []));
  }
  const recipients = (await get('/api/recipients')).recipients || [];
  const pings = (await get('/api/pings')).pings || [];
  const sessions = [];
  for (const name of [...(lists.foremen || []), ...(lists.workers || []), ...(lists.mep || [])]) {
    const s = await get(`/api/sessions/${encodeURIComponent(name)}`);
    if (s && s.session) sessions.push({ name, data: s.session });
  }

  // 2. Write it all in one transaction: either everything lands or nothing does.
  const upsert = db.prepare(`INSERT INTO reports (id,report_type,foreman,date,sites_data,safety_talk,subs_on_site,subs_list,work_desc,total_hrs,equipment_list,jobs_data,change_log,submitted_at,site,deleted,imported)
    VALUES (@id,@report_type,@foreman,@date,@sites_data,@safety_talk,@subs_on_site,@subs_list,@work_desc,@total_hrs,@equipment_list,@jobs_data,@change_log,@submitted_at,@site,0,1)
    ON CONFLICT(id) DO UPDATE SET report_type=excluded.report_type,foreman=excluded.foreman,date=excluded.date,sites_data=excluded.sites_data,safety_talk=excluded.safety_talk,subs_on_site=excluded.subs_on_site,subs_list=excluded.subs_list,work_desc=excluded.work_desc,total_hrs=excluded.total_hrs,equipment_list=excluded.equipment_list,jobs_data=excluded.jobs_data,change_log=excluded.change_log,submitted_at=excluded.submitted_at,site=excluded.site`);
  const J = v => JSON.stringify(v == null ? [] : v);
  const seen = new Set();
  db.transaction(() => {
    for (const t of LISTS) {
      if (!Array.isArray(lists[t])) continue;
      db.prepare(`DELETE FROM ${t}`).run();
      const ins = db.prepare(`INSERT OR IGNORE INTO ${t} (name) VALUES (?)`);
      for (const n of lists[t]) ins.run(n);
    }
    for (const r of reports) {
      if (seen.has(r.id)) continue; seen.add(r.id);
      upsert.run({ id: r.id, report_type: r.report_type || 'foreman', foreman: r.foreman, date: r.date, sites_data: J(r.sites_data), safety_talk: r.safety_talk ? 1 : 0, subs_on_site: r.subs_on_site ? 1 : 0, subs_list: J(r.subs_list), work_desc: r.work_desc || '', total_hrs: r.total_hrs || 0, equipment_list: J(r.equipment_list), jobs_data: J(r.jobs_data), change_log: J(r.change_log), submitted_at: r.submitted_at || null, site: r.site || '' });
      q.deleteCrew.run(r.id);
      const sites = Array.isArray(r.sites_data) ? r.sites_data : [];
      if (sites.length) {
        for (const sb of sites) for (const c of (sb.crew || [])) if (c && c.name) q.insertCrew.run(r.id, c.name, parseFloat(c.hours) || 0, c.note || '', c.isForeman ? 1 : 0, sb.site || '');
      } else {
        for (const c of (r.crew || [])) q.insertCrew.run(r.id, c.name, c.hours || 0, c.note || '', c.is_foreman ? 1 : 0, '');
      }
    }
    const insOff = db.prepare('INSERT OR IGNORE INTO off_days (name, date) VALUES (?, ?)');
    for (const o of offDays) insOff.run(o.name, o.date);
    const insRec = db.prepare('INSERT INTO recipients (email, name, active) VALUES (?, ?, ?) ON CONFLICT(email) DO UPDATE SET name=excluded.name, active=excluded.active');
    for (const r of recipients) insRec.run(r.email, r.name || null, r.active ? 1 : 0);
    for (const s of sessions) q.saveSession.run(s.name, JSON.stringify(s.data));
    if (db.prepare('SELECT COUNT(*) c FROM pings').get().c === 0) {
      const insPing = db.prepare('INSERT INTO pings (msg, from_name, created_at) VALUES (?, ?, ?)');
      for (const p of pings.slice().reverse()) insPing.run(p.msg, p.from_name || 'System', p.created_at || null);
    }
  })();

  const hours = Math.round(reports.filter(r => seen.has(r.id)).reduce((s, r) => s + (r.total_hrs || 0), 0) * 100) / 100;
  const dates = reports.map(r => r.date).sort();
  return { success: true, at: estNow(), source: SOURCE, reports: seen.size, totalHours: hours, firstDate: dates[0] || null, lastDate: dates[dates.length - 1] || null,
    offDays: offDays.length, recipients: recipients.length, sessions: sessions.length,
    lists: Object.fromEntries(LISTS.map(t => [t, (lists[t] || []).length])) };
}

module.exports = { run, status };
