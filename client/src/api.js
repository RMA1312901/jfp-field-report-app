// v2.1.0 — every request carries the crew passcode (remembered on this phone)
// and, on office devices, the admin PIN. Both are entered once per device and remembered there.
// Changing a code in Render signs every device out of it.
const ls = { get: k => { try { return localStorage.getItem(k) || ''; } catch { return ''; } }, set: (k, v) => { try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch {} } };
const ss = { get: k => { try { return sessionStorage.getItem(k) || ''; } catch { return ''; } }, set: (k, v) => { try { v ? sessionStorage.setItem(k, v) : sessionStorage.removeItem(k); } catch {} } };
let crewCode = ls.get('jfp-crew-code');
let adminPin = ls.get('jfp-admin-pin');
let onAuthFail = null;
export const setAuthFailHandler = fn => { onAuthFail = fn; };
export const hasCrewCode = () => !!crewCode;
export const setCrewCode = v => { crewCode = v || ''; ls.set('jfp-crew-code', crewCode); };
export const hasAdminPin = () => !!adminPin;
export const setAdminPin = v => { adminPin = v || ''; ls.set('jfp-admin-pin', adminPin); ss.set('jfp-admin-pin', ''); };

function headers(json) {
  const h = {};
  if (json) h['Content-Type'] = 'application/json';
  if (crewCode) h['x-crew-code'] = crewCode;
  if (adminPin) h['x-admin-pin'] = adminPin;
  return h;
}

async function r(method, path, body) {
  const opts = { method, headers: headers(true) };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(path, opts);
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    const err = new Error(j.error || `HTTP ${res.status}`);
    err.status = res.status; err.code = j.code;
    if (res.status === 401 && onAuthFail) onAuthFail(j.code);
    throw err;
  }
  return res.json();
}

// Check codes with the server without saving them first.
export async function checkCodes(crew, admin) {
  const h = { 'Content-Type': 'application/json' };
  if (crew) h['x-crew-code'] = crew;
  if (admin) h['x-admin-pin'] = admin;
  const res = await fetch('/api/auth/check', { method: 'POST', headers: h });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) { const err = new Error(j.error || `HTTP ${res.status}`); err.status = res.status; err.code = j.code; throw err; }
  return j;
}

// Downloads a fresh copy of the database to this device.
export async function downloadBackup() {
  const res = await fetch('/api/admin/backup/download', { headers: headers(false) });
  if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error || `HTTP ${res.status}`); }
  const blob = await res.blob();
  const name = (res.headers.get('content-disposition') || '').match(/filename="?([^";]+)/)?.[1] || 'jfp-backup.db';
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return name;
}
export const listBackups = () => r('GET', '/api/admin/backups');
export const importStatus = () => r('GET', '/api/admin/import');
export const runImport = () => r('POST', '/api/admin/import');

export const loadLists = () => r('GET', '/api/lists');
export const addForeman = (name) => r('POST', '/api/foremen', { name });
export const editForeman = (oldName, newName) => r('PUT', '/api/foremen', { oldName, newName });
export const deleteForeman = (name) => r('DELETE', `/api/foremen/${encodeURIComponent(name)}`);
export const addEmployee = (name) => r('POST', '/api/employees', { name });
export const editEmployee = (oldName, newName) => r('PUT', '/api/employees', { oldName, newName });
export const deleteEmployee = (name) => r('DELETE', `/api/employees/${encodeURIComponent(name)}`);
export const addSite = (name) => r('POST', '/api/sites', { name });
export const editSite = (oldName, newName) => r('PUT', '/api/sites', { oldName, newName });
export const deleteSite = (name) => r('DELETE', `/api/sites/${encodeURIComponent(name)}`);
export const addWorker = (name) => r('POST', '/api/workers', { name });
export const editWorker = (oldName, newName) => r('PUT', '/api/workers', { oldName, newName });
export const deleteWorker = (name) => r('DELETE', `/api/workers/${encodeURIComponent(name)}`);
export const addMep = (name) => r('POST', '/api/mep', { name });
export const editMep = (oldName, newName) => r('PUT', '/api/mep', { oldName, newName });
export const deleteMep = (name) => r('DELETE', `/api/mep/${encodeURIComponent(name)}`);

export const loadRecipients = () => r('GET', '/api/recipients');
export const addRecipient = (email, name) => r('POST', '/api/recipients', { email, name });
export const toggleRecipient = (id, active) => r('PUT', `/api/recipients/${id}/toggle`, { active });
export const deleteRecipient = (id) => r('DELETE', `/api/recipients/${id}`);

export const submitReport = (data) => r('POST', '/api/reports', data);
export const updateReport = (id, data) => r('PUT', `/api/reports/${id}`, data);
export const deleteReport = (id) => r('DELETE', `/api/reports/${id}`);
export const restoreReport = (id) => r('POST', `/api/reports/${id}/restore`);
export const getDeletedReports = () => r('GET', '/api/reports/deleted');
export const getReportsByMonth = (ym) => r('GET', `/api/reports/month/${ym}`);
export const getReportsByDate = (date) => r('GET', `/api/reports/date/${date}`);
export const getReportById = (id) => r('GET', `/api/reports/${id}`);

export const sendReportEmail = (id) => r('POST', `/api/send-report/${id}`);
export const sendDayEmail = (date) => r('POST', `/api/send-day/${date}`);

export const loadPings = () => r('GET', '/api/pings');
export const addPing = (msg, from) => r('POST', '/api/pings', { msg, from });
export const deletePing = (id) => r('DELETE', `/api/pings/${id}`);
export const clearPings = () => r('DELETE', '/api/pings/all');

export const getSession = (foreman) => r('GET', `/api/sessions/${encodeURIComponent(foreman)}`);

export const getOffByDate = (date) => r('GET', `/api/off/${date}`);
export const getOffByMonth = (ym) => r('GET', `/api/off/month/${ym}`);
export const toggleOff = (name, date) => r('POST', '/api/off/toggle', { name, date });
