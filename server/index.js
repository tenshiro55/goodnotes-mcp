#!/usr/bin/env node
// Goodnotes 6 (macOS) local MCP server.
// Zero dependencies: needs Node >= 22.5 (node:sqlite). Claude Desktop ships one.
// Reads Goodnotes' own local index read-only. Never writes into the Goodnotes container.
'use strict';

process.removeAllListeners('warning');
process.on('warning', (w) => { if (w.name !== 'ExperimentalWarning') log('warning', String(w)); });

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const ink = require('./ink.js');

const VERSION = '0.4.0';
const LIB = process.env.GOODNOTES_LIBRARY ||
  path.join(os.homedir(), 'Library/Containers/com.goodnotesapp.x/Data/Library');
const DB_DIR = path.join(LIB, 'Databases');
const ATTACH_DIR = path.join(LIB, 'Attachments');
const THUMB_DIR = path.join(LIB, 'Caches/com.pinterest.PINDiskCache.PINCacheShared');
const EXPORT_DIR = process.env.GOODNOTES_EXPORT_DIR || path.join(os.homedir(), 'Downloads', 'Goodnotes from Claude');
function pickLogFile() {
  const env = process.env.GOODNOTES_MCP_LOG;
  if (env && !env.includes('${') && path.isAbsolute(env)) return env;
  const dev = path.join(os.homedir(), 'Developer', 'goodnotes-mcp');
  if (fs.existsSync(dev)) return path.join(dev, 'debug.log');
  return path.join(os.homedir(), 'Library', 'Logs', 'goodnotes-mcp.log');
}
const LOG_FILE = pickLogFile();

// ---------- debug log (never stdout: stdout is the MCP channel) ----------
function log(...args) {
  const line = `${new Date().toISOString()} [${process.pid}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`;
  try { fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true }); fs.appendFileSync(LOG_FILE, line); } catch (e) { /* ignore */ }
  try { process.stderr.write(line); } catch (e) { /* ignore */ }
}
process.on('uncaughtException', (e) => log('uncaughtException', String(e && e.stack || e)));
process.on('unhandledRejection', (e) => log('unhandledRejection', String(e && e.stack || e)));

// ---------- database access ----------
// Prefer node:sqlite. Some Node/Electron builds lack it, so fall back to macOS's /usr/bin/sqlite3.
let DatabaseSync = null, sqliteLoadError = null;
let sqliteTried = false;
function loadSqlite() {
  if (sqliteTried) return; sqliteTried = true;
  if (process.env.GOODNOTES_FORCE_CLI) return;
  const t0 = Date.now();
  try { ({ DatabaseSync } = require('node:sqlite')); } catch (e) { sqliteLoadError = String(e && e.message || e); }
  log('sqlite backend', { nodeSqlite: !!DatabaseSync, sqliteLoadError, ms: Date.now() - t0 });
}
const SQLITE_CLI = [process.env.GOODNOTES_SQLITE3, '/usr/bin/sqlite3', '/opt/homebrew/bin/sqlite3', '/usr/local/bin/sqlite3'].find((p) => { if (!p) return false; try { fs.accessSync(p, fs.constants.X_OK); return true; } catch (e) { return false; } });

function quote(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return String(v);
  return `'${String(v).replace(/'/g, "''")}'`;
}
function inline(sql, params) {
  let i = 0;
  return sql.replace(/\?/g, () => quote(params[i++]));
}
class CliDb {
  constructor(file) { this.file = file; }
  all(sql, params) {
    const out = execFileSync(SQLITE_CLI, ['-readonly', '-json', this.file, inline(sql, params)],
      { maxBuffer: 512 * 1024 * 1024, encoding: 'utf8', timeout: 60000 });
    return out.trim() ? JSON.parse(out) : [];
  }
}

let _proj = null, _fts = null;
function openDb(name) {
  loadSqlite();
  const file = path.join(DB_DIR, name);
  if (DatabaseSync) {
    const db = new DatabaseSync(file, { readOnly: true });
    return { all: (sql, params) => db.prepare(sql).all(...params) };
  }
  if (SQLITE_CLI) return new CliDb(file);
  throw new Error(`No SQLite available (node:sqlite: ${sqliteLoadError}; no sqlite3 command found).`);
}
function proj() { return _proj || (_proj = openDb('projection.sqlite')); }
function fts() { return _fts || (_fts = openDb('fts.sqlite')); }
function all(db, sql, ...p) { return db.all(sql, p); }
function one(db, sql, ...p) { return db.all(sql, p)[0]; }

// macOS protects other apps' containers. The first read can block while macOS shows
// "… would like to access data from other apps". Probe in a child process with a timeout
// so the server itself never hangs.
let accessOk = false;
function checkAccess() {
  if (accessOk) return Promise.resolve();
  const file = path.join(DB_DIR, 'projection.sqlite');
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    execFile('/bin/test', ['-r', file], { timeout: 20000 }, (err) => {
      log('access probe', { file, ms: Date.now() - t0, err: err && (err.killed ? 'timeout' : err.code) });
      if (!err) { accessOk = true; return resolve(); }
      if (err.killed) return reject(new Error('macOS is waiting for permission to read Goodnotes data. Look for a dialog like "Claude would like to access data from other apps" (it may be behind other windows) and click Allow, then try again. If no dialog appears: System Settings > Privacy & Security > Full Disk Access > turn on Claude, then quit and reopen Claude.'));
      if (!fs.existsSync(path.dirname(LIB))) return reject(new Error(`Goodnotes 6 data not found at ${LIB}. Is Goodnotes for Mac installed and opened at least once?`));
      reject(new Error(`Cannot read ${file}. macOS blocked access: open System Settings > Privacy & Security > Full Disk Access, turn on Claude, then quit and reopen Claude.`));
    });
  });
}

let _ink = null;
function inkStore() { return _ink || (_ink = new ink.InkStore(path.join(DB_DIR, 'notes_main.db'))); }

// ---------- account approval ----------
// Before the first use, the person must approve (in a real macOS dialog, not via Claude)
// which Goodnotes account this connector may read. The choice is remembered; if Goodnotes
// is later signed in to a different account, the dialog appears again.
const CONFIG_FILE = process.env.GOODNOTES_MCP_CONFIG ||
  path.join(os.homedir(), 'Library/Application Support/goodnotes-mcp/approved-account.json');

function readPlistJson(file) {
  if (!fs.existsSync(file)) return null;
  try {
    if (process.platform === 'darwin') {
      return JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8', timeout: 15000, maxBuffer: 64 * 1024 * 1024 }));
    }
  } catch (e) {
    // plutil cannot convert plists holding dates/data to JSON; fall back to xml1 text scraping.
    try {
      const xml = execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', file], { encoding: 'utf8', timeout: 15000, maxBuffer: 64 * 1024 * 1024 });
      return { __xml: xml };
    } catch (e2) { log('plist read failed', file, String(e2)); }
  }
  return null;
}
function xmlString(xml, key) {
  const m = xml.match(new RegExp(`<key>${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</key>\\s*<string>([^<]*)</string>`));
  return m ? m[1] : null;
}
function xmlBool(xml, key) {
  const m = xml.match(new RegExp(`<key>${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</key>\\s*<(true|false)/>`));
  return m ? m[1] === 'true' : null;
}
function xmlData(xml, key) {
  const m = xml.match(new RegExp(`<key>${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</key>\\s*<data>([^<]*)</data>`));
  if (!m) return null;
  try { return Buffer.from(m[1].replace(/\s+/g, ''), 'base64').toString('utf8'); } catch (e) { return null; }
}

function detectAccount() {
  const prefs = path.join(LIB, 'Preferences/com.goodnotesapp.x.plist');
  const acct = { goodnotes_account_id: null, icloud_user_record: null, paid: null, icloud_accounts: [] };
  const p = readPlistJson(prefs);
  if (p && p.__xml) {
    const x = p.__xml;
    acct.goodnotes_account_id = xmlString(x, 'com.goodnotes.tracking.cachedGNAccountId') || xmlString(x, 'BugsnagUserUserId');
    acct.paid = xmlBool(x, 'GoodNotes.UserDefaults.isPaidUser');
    const map = xmlData(x, 'user_id_mapping');
    try { if (map) { const j = JSON.parse(map); acct.goodnotes_account_id = acct.goodnotes_account_id || j.gna; acct.icloud_user_record = j.ck; } } catch (e) { /* ignore */ }
  } else if (p) {
    acct.goodnotes_account_id = p['com.goodnotes.tracking.cachedGNAccountId'] || p.BugsnagUserUserId || null;
    acct.paid = p['GoodNotes.UserDefaults.isPaidUser'];
  }
  if (!acct.icloud_user_record) {
    try {
      const r = all(proj(), "SELECT identity FROM user_identity WHERE isMe = 1 AND identity LIKE '\\_%' ESCAPE '\\' LIMIT 1");
      if (r[0]) acct.icloud_user_record = r[0].identity;
    } catch (e) { /* ignore */ }
  }
  // Apple IDs signed in on this Mac (Goodnotes syncs through the primary iCloud account).
  const mm = readPlistJson(path.join(os.homedir(), 'Library/Preferences/MobileMeAccounts.plist'));
  if (mm && Array.isArray(mm.Accounts)) {
    for (const a of mm.Accounts) acct.icloud_accounts.push({ apple_id: a.AccountID || null, name: a.DisplayName || null, primary: !!(a.isPrimaryAccount || mm.Accounts.length === 1) });
  } else if (mm && mm.__xml) {
    const ids = [...mm.__xml.matchAll(/<key>AccountID<\/key>\s*<string>([^<]*)<\/string>/g)].map((m) => m[1]);
    for (const id of ids) acct.icloud_accounts.push({ apple_id: id, name: null, primary: ids.length === 1 });
  }
  const lib = library();
  acct.notebooks = lib.notebooks.filter((n) => n.is_user).length;
  acct.key = acct.goodnotes_account_id || acct.icloud_user_record || 'unknown';
  return acct;
}

function loadApproval() { try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (e) { return null; } }
function saveApproval(a) { fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true }); fs.writeFileSync(CONFIG_FILE, JSON.stringify(a, null, 2)); }

function describeAccount(a) {
  const icloud = a.icloud_accounts.length
    ? a.icloud_accounts.map((x) => `${x.apple_id || '?'}${x.name ? ` (${x.name})` : ''}${x.primary && a.icloud_accounts.length > 1 ? ' [primary]' : ''}`).join(', ')
    : 'not found';
  return `iCloud (Apple ID): ${icloud}\nGoodnotes account ID: ${a.goodnotes_account_id || 'not found'}\nPlan: ${a.paid === true ? 'paid' : a.paid === false ? 'free' : 'unknown'}\nNotebooks: ${a.notebooks}`;
}

function askUser(account) {
  if (process.env.GOODNOTES_AUTO_APPROVE === '1') return Promise.resolve(true);
  if (process.platform !== 'darwin') return Promise.resolve(false);
  const text = `Claude wants to read this Goodnotes account on your Mac (read-only):\n\n${describeAccount(account)}\n\nAllow Claude to use this account?`;
  const script = `display dialog ${JSON.stringify(text)} with title "Goodnotes connector" buttons {"Don't Allow", "Allow"} default button "Allow" cancel button "Don't Allow" with icon caution giving up after 50`;
  return new Promise((resolve) => execFile('/usr/bin/osascript', ['-e', script], { timeout: 60000 }, (err, stdout) => {
    log('approval dialog', { err: err && (err.code || err.message), stdout: String(stdout || '').trim() });
    resolve(!err && /button returned:Allow/.test(stdout) && !/gave up:true/.test(stdout));
  }));
}

let approvedKey = null, pendingApproval = null;
async function ensureApproved() {
  const account = detectAccount();
  if (approvedKey === account.key) return account;
  const saved = loadApproval();
  if (saved && saved.key === account.key) { approvedKey = account.key; return account; }
  if (!pendingApproval) {
    pendingApproval = askUser(account).finally(() => { setTimeout(() => { pendingApproval = null; }, 0); });
  }
  const ok = await pendingApproval;
  if (!ok) {
    throw new Error(`The person did not approve this Goodnotes account (or the dialog timed out), so nothing was read.\n\n${describeAccount(account)}\n\nA macOS dialog titled "Goodnotes connector" asks for approval; ask the person to try again and click Allow.` +
      (saved ? `\n\nNote: the previously approved account was different (${saved.goodnotes_account_id || saved.key}). Goodnotes may now be signed in to another account.` : ''));
  }
  saveApproval({ key: account.key, goodnotes_account_id: account.goodnotes_account_id, icloud_user_record: account.icloud_user_record,
    icloud_accounts: account.icloud_accounts.map((x) => x.apple_id), approved_at: new Date().toISOString() });
  approvedKey = account.key;
  log('account approved', account.key);
  return account;
}

// ---------- library model ----------
let _lib = null, _libAt = 0;
function library() {
  if (_lib && Date.now() - _libAt < 30000) return _lib;
  const p = proj();
  const folders = new Map();
  for (const f of all(p, 'SELECT id, name FROM folders WHERE deleted = 0')) folders.set(f.id, f.name);
  const items = all(p, `SELECT item_id, item_type, parent_folder_id, root_folder_id, item_name
                        FROM folder_to_folder_items WHERE deleted = 0`);
  const parentOf = new Map(), rootOf = new Map();
  for (const it of items) { parentOf.set(it.item_id, it.parent_folder_id); rootOf.set(it.item_id, it.root_folder_id); }
  const docs = all(p, `SELECT d.id, d.name, d.updated_at,
        (SELECT COUNT(*) FROM pages pg WHERE pg.document_id = d.id AND pg.deleted = 0) AS pages
      FROM documents d WHERE d.deleted = 0`);
  // The user's own library is the root holding the most recently edited notebook;
  // the other roots are Goodnotes' built-in template/cover/sticker libraries.
  const rootLatest = new Map();
  for (const d of docs) {
    const r = rootOf.get(d.id); if (!r) continue;
    rootLatest.set(r, Math.max(rootLatest.get(r) || 0, d.updated_at));
  }
  let userRoot = process.env.GOODNOTES_ROOT_FOLDER || null;
  if (!userRoot) { let best = -1; for (const [r, t] of rootLatest) if (t > best) { best = t; userRoot = r; } }
  const folderPath = (id) => {
    const parts = []; let cur = id, guard = 0;
    while (cur && cur !== userRoot && guard++ < 50) {
      parts.unshift(folders.get(cur) || '?');
      cur = parentOf.get(cur);
    }
    return parts.join('/');
  };
  const notebooks = [];
  for (const d of docs) {
    const root = rootOf.get(d.id);
    notebooks.push({
      id: d.id, name: d.name, pages: d.pages,
      updated: new Date(d.updated_at).toISOString(),
      updated_ms: d.updated_at,
      folder: folderPath(parentOf.get(d.id)),
      is_user: root === userRoot,
    });
  }
  notebooks.sort((a, b) => b.updated_ms - a.updated_ms);
  const userFolders = [];
  for (const it of items) if (it.item_type === 0 && it.root_folder_id === userRoot) userFolders.push(folderPath(it.item_id));
  userFolders.sort();
  _lib = { notebooks, userRoot, userFolders, folderPath, parentOf };
  _libAt = Date.now();
  return _lib;
}

function findNotebook(ref) {
  if (!ref) throw new Error('notebook is required (name or id).');
  const lib = library();
  const r = String(ref).trim();
  let hit = lib.notebooks.find((n) => n.id.toLowerCase() === r.toLowerCase());
  if (hit) return hit;
  const lower = r.toLowerCase();
  const exact = lib.notebooks.filter((n) => n.name.toLowerCase() === lower || `${n.folder}/${n.name}`.toLowerCase() === lower);
  const pick = (arr) => arr.sort((a, b) => (b.is_user - a.is_user) || (b.updated_ms - a.updated_ms))[0];
  if (exact.length) return pick(exact);
  const partial = lib.notebooks.filter((n) => n.name.toLowerCase().includes(lower));
  if (partial.length === 1 || (partial.length && partial.filter((n) => n.is_user).length === 1)) return pick(partial);
  if (partial.length) throw new Error(`"${ref}" matches several notebooks: ` +
    partial.slice(0, 15).map((n) => `${n.folder ? n.folder + '/' : ''}${n.name} (${n.id})`).join('; ') + '. Use the id.');
  throw new Error(`No notebook named "${ref}". Use list_notebooks or search to find it.`);
}

function pagesOf(docId) {
  return all(proj(), `SELECT pg.id, pg.position, pg.template_id, pg.updated_at,
        t.attachment_id, t.page_number, t.size_width, t.size_height
      FROM pages pg LEFT JOIN templates t ON t.id = pg.template_id
      WHERE pg.document_id = ? AND pg.deleted = 0`, docId)
    .sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));
}

function getPage(nb, pageNo) {
  const pages = pagesOf(nb.id);
  const n = Number(pageNo);
  if (!Number.isInteger(n) || n < 1 || n > pages.length) throw new Error(`page must be 1..${pages.length} for "${nb.name}".`);
  return { page: pages[n - 1], index: n, total: pages.length };
}

// ---------- text ----------
// Goodnotes stores handwriting recognition as tokens separated by "✢",
// each with alternatives separated by "┋"; the first alternative is the best guess.
function decodeInk(raw, withAlternatives) {
  if (!raw) return '';
  return raw.split('✢').map((tok) => {
    const alts = tok.split('┋');
    if (!withAlternatives || alts.length < 2 || !alts[0].trim()) return alts[0];
    const uniq = [...new Set(alts.filter((a) => a.trim()))];
    return uniq.length > 1 ? `${uniq[0]}[${uniq.slice(1).join('|')}]` : uniq[0];
  }).join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const ENGINE_RANK = { block_neat_language_detection_v2: 3, block_neat_inhouse_content: 2, block_neat_inhouse: 1 };
function handwriting(pageId, withAlternatives) {
  const rows = all(fts(), 'SELECT text, engine_type FROM annotation_text_content WHERE page_id = ?', pageId);
  if (!rows.length) return '';
  rows.sort((a, b) => (ENGINE_RANK[b.engine_type] || 0) - (ENGINE_RANK[a.engine_type] || 0));
  const texts = rows.map((r) => decodeInk(r.text, withAlternatives)).filter(Boolean);
  return texts[0] || '';
}
function typedText(pageId) {
  return all(fts(), 'SELECT text FROM textbox_text_content WHERE page_id = ?', pageId)
    .map((r) => (r.text || '').trim()).filter(Boolean).join('\n');
}
function pdfText(pg) {
  if (!pg.attachment_id) return '';
  const r = one(fts(), 'SELECT text FROM pdf_text_content WHERE attachment_id = ? AND pdf_page_no = ? LIMIT 1',
    pg.attachment_id, pg.page_number);
  return r && r.text ? r.text.trim() : '';
}
function outlinesOf(pageId) {
  return all(proj(), 'SELECT title FROM outlines WHERE page_id = ? AND deleted = 0', pageId).map((r) => r.title).filter(Boolean);
}
function pageText(pg, opts = {}) {
  const out = {};
  const hw = handwriting(pg.id, opts.alternatives); if (hw) out.handwriting = hw;
  const tx = typedText(pg.id); if (tx) out.typed_text = tx;
  if (opts.pdf !== false) { const pt = pdfText(pg); if (pt) out.pdf_text = opts.pdfLimit ? pt.slice(0, opts.pdfLimit) : pt; }
  const ol = outlinesOf(pg.id); if (ol.length) out.outline = ol;
  return out;
}

// ---------- files ----------
function attachmentInfo(attId) {
  if (!attId) return null;
  const a = one(proj(), 'SELECT id, path, uti, password FROM attachments WHERE id = ?', attId);
  // attachments.path is "attachments/<file>"; the file lives in Library/Attachments/<file>.
  const base = a && a.path ? path.basename(a.path) : attId;
  const file = path.join(ATTACH_DIR, base);
  if (!fs.existsSync(file)) return { id: attId, available: false };
  const fd = fs.openSync(file, 'r'); const head = Buffer.alloc(8); fs.readSync(fd, head, 0, 8, 0); fs.closeSync(fd);
  let kind = 'unknown', ext = '';
  if (head.slice(0, 4).toString() === '%PDF') { kind = 'pdf'; ext = '.pdf'; }
  else if (head[0] === 0x89 && head.slice(1, 4).toString() === 'PNG') { kind = 'png'; ext = '.png'; }
  else if (head[0] === 0xff && head[1] === 0xd8) { kind = 'jpeg'; ext = '.jpg'; }
  return { id: attId, available: true, file, kind, ext, uti: a && a.uti, size: fs.statSync(file).size };
}

function cachedThumbnail(pageId) {
  for (const size of ['512x512', '100x100']) {
    const f = path.join(THUMB_DIR, `${pageId}_${size}`);
    if (!fs.existsSync(f)) continue;
    const buf = fs.readFileSync(f);
    // NSKeyedArchiver plist with an embedded PNG; pull the PNG bytes out directly.
    const start = buf.indexOf(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    if (start < 0) continue;
    const iend = buf.indexOf(Buffer.from('IEND'), start);
    if (iend < 0) continue;
    return buf.slice(start, iend + 8);
  }
  return null;
}

function safeName(s) { return String(s).replace(/[\/\\:*?"<>|\x00-\x1f]/g, '_').slice(0, 120) || 'goodnotes'; }

function run(cmd, args) {
  return new Promise((resolve, reject) => execFile(cmd, args, { timeout: 60000 }, (err, stdout, stderr) =>
    err ? reject(new Error(`${cmd} failed: ${stderr || err.message}`)) : resolve(stdout)));
}

// ---------- tools ----------
const tools = {
  list_notebooks: {
    description: 'List Goodnotes notebooks on this Mac (newest edited first), with folder, page count and id. Optional filter by folder or name.',
    inputSchema: { type: 'object', properties: {
      query: { type: 'string', description: 'Only notebooks whose name contains this text.' },
      folder: { type: 'string', description: 'Only notebooks inside this folder path (e.g. "Medicine/05Bio").' },
      include_templates: { type: 'boolean', description: 'Also list Goodnotes built-in template/cover libraries. Default false.' },
      limit: { type: 'number', description: 'Default 50.' },
    } },
    handler: (a) => {
      const lib = library();
      let list = lib.notebooks.filter((n) => a.include_templates || n.is_user);
      if (a.query) { const q = a.query.toLowerCase(); list = list.filter((n) => n.name.toLowerCase().includes(q)); }
      if (a.folder) { const f = a.folder.toLowerCase().replace(/^\/|\/$/g, ''); list = list.filter((n) => n.folder.toLowerCase() === f || n.folder.toLowerCase().startsWith(f + '/')); }
      const total = list.length;
      list = list.slice(0, a.limit || 50).map(({ id, name, folder, pages, updated }) => ({ name, folder, pages, updated, id }));
      return { total, shown: list.length, notebooks: list };
    },
  },
  list_folders: {
    description: 'List the folder tree of the Goodnotes library with the number of notebooks in each folder.',
    inputSchema: { type: 'object', properties: {} },
    handler: () => {
      const lib = library();
      const counts = {};
      for (const n of lib.notebooks) if (n.is_user) counts[n.folder || '(top level)'] = (counts[n.folder || '(top level)'] || 0) + 1;
      return { folders: lib.userFolders.map((f) => ({ folder: f, notebooks: counts[f] || 0 })), top_level_notebooks: counts['(top level)'] || 0 };
    },
  },
  get_notebook: {
    description: 'Show one notebook: its pages in order, with a short preview of the handwriting, typed text and PDF text on each page.',
    inputSchema: { type: 'object', required: ['notebook'], properties: {
      notebook: { type: 'string', description: 'Notebook name or id.' },
      from_page: { type: 'number' }, to_page: { type: 'number' },
    } },
    handler: (a) => {
      const nb = findNotebook(a.notebook);
      const pages = pagesOf(nb.id);
      const from = Math.max(1, a.from_page || 1), to = Math.min(pages.length, a.to_page || Math.min(pages.length, from + 99));
      const rows = [];
      for (let i = from; i <= to; i++) {
        const pg = pages[i - 1];
        const t = pageText(pg, { pdfLimit: 120 });
        const prev = (s) => (s ? s.replace(/\s+/g, ' ').slice(0, 120) : undefined);
        rows.push({ page: i, handwriting: prev(t.handwriting), typed_text: prev(t.typed_text), pdf_text: prev(t.pdf_text), outline: t.outline, page_id: pg.id });
      }
      return { notebook: nb.name, folder: nb.folder, id: nb.id, total_pages: pages.length, updated: nb.updated, showing: `${from}-${to}`, pages: rows };
    },
  },
  read_page: {
    description: 'Read the full text of one page: recognised handwriting (best guess, optionally with alternatives), typed text boxes, and the text of the PDF/background the page sits on.',
    inputSchema: { type: 'object', required: ['notebook', 'page'], properties: {
      notebook: { type: 'string' }, page: { type: 'number', description: '1-based page number.' },
      alternatives: { type: 'boolean', description: 'Show other recognition guesses as word[alt1|alt2]. Helpful for messy handwriting.' },
    } },
    handler: (a) => {
      const nb = findNotebook(a.notebook);
      const { page, index, total } = getPage(nb, a.page);
      const t = pageText(page, { alternatives: a.alternatives });
      return { notebook: nb.name, page: index, total_pages: total, page_id: page.id, ...t,
        note: Object.keys(t).length ? undefined : 'No indexed text on this page. It may be drawings only, or Goodnotes has not indexed it yet. Try get_page_image.' };
    },
  },
  read_notebook: {
    description: 'Read the text of many pages at once (for summarising or studying a whole notebook). Handwriting + typed text; PDF text optional.',
    inputSchema: { type: 'object', required: ['notebook'], properties: {
      notebook: { type: 'string' }, from_page: { type: 'number' }, to_page: { type: 'number' },
      include_pdf_text: { type: 'boolean', description: 'Include text of imported PDFs. Default true.' },
      max_chars: { type: 'number', description: 'Stop after this many characters. Default 60000.' },
    } },
    handler: (a) => {
      const nb = findNotebook(a.notebook);
      const pages = pagesOf(nb.id);
      const from = Math.max(1, a.from_page || 1), to = Math.min(pages.length, a.to_page || pages.length);
      const max = a.max_chars || 60000; let out = '', last = from - 1;
      for (let i = from; i <= to; i++) {
        const t = pageText(pages[i - 1], { pdf: a.include_pdf_text !== false });
        const parts = [];
        if (t.outline) parts.push(`[outline] ${t.outline.join(' / ')}`);
        if (t.handwriting) parts.push(`[handwriting]\n${t.handwriting}`);
        if (t.typed_text) parts.push(`[typed]\n${t.typed_text}`);
        if (t.pdf_text) parts.push(`[pdf]\n${t.pdf_text}`);
        const block = `\n=== Page ${i} ===\n${parts.join('\n') || '(no text)'}\n`;
        if (out.length + block.length > max && out) break;
        out += block; last = i;
      }
      return `${nb.name} (${nb.folder || 'top level'}) pages ${from}-${last} of ${pages.length}` +
        (last < to ? ` — truncated, continue with from_page=${last + 1}` : '') + `\n${out}`;
    },
  },
  search: {
    description: 'Search all notebooks: notebook names, recognised handwriting, typed text, PDF text and outline titles. Returns matching notebook + page numbers with a snippet.',
    inputSchema: { type: 'object', required: ['query'], properties: {
      query: { type: 'string' },
      scope: { type: 'string', enum: ['all', 'handwriting', 'typed', 'pdf', 'names'], description: 'Default all.' },
      notebook: { type: 'string', description: 'Limit to one notebook (name or id).' },
      limit: { type: 'number', description: 'Default 30.' },
    } },
    handler: (a) => {
      const q = String(a.query || '').trim(); if (!q) throw new Error('query is required');
      const ql = q.toLowerCase(), scope = a.scope || 'all', limit = a.limit || 30;
      const lib = library();
      const byId = new Map(lib.notebooks.map((n) => [n.id, n]));
      const only = a.notebook ? findNotebook(a.notebook).id : null;
      const pageDoc = new Map(all(proj(), 'SELECT id, document_id FROM pages WHERE deleted = 0').map((r) => [r.id, r.document_id]));
      const pageNoCache = new Map();
      const pageNo = (docId, pageId) => {
        if (!pageNoCache.has(docId)) pageNoCache.set(docId, new Map(pagesOf(docId).map((p, i) => [p.id, i + 1])));
        return pageNoCache.get(docId).get(pageId);
      };
      const snip = (text) => { const s = text.replace(/\s+/g, ' '); const i = s.toLowerCase().indexOf(ql); return (i > 40 ? '…' : '') + s.slice(Math.max(0, i - 40), i + q.length + 80); };
      const hits = [];
      const add = (docId, pageId, kind, text) => {
        const nb = byId.get(docId); if (!nb || (only && docId !== only)) return;
        if (!only && !nb.is_user) return;
        hits.push({ notebook: nb.name, folder: nb.folder, page: pageId ? pageNo(docId, pageId) : undefined, match_in: kind, snippet: text ? snip(text) : undefined, notebook_id: nb.id });
      };
      if (scope === 'all' || scope === 'names') for (const n of lib.notebooks) if (n.name.toLowerCase().includes(ql)) add(n.id, null, 'notebook name');
      if (scope === 'all' || scope === 'handwriting') {
        for (const r of all(fts(), 'SELECT page_id, text, engine_type FROM annotation_text_content')) {
          const t = decodeInk(r.text); if (t.toLowerCase().includes(ql)) add(pageDoc.get(r.page_id), r.page_id, 'handwriting', t);
        }
      }
      if (scope === 'all' || scope === 'typed') {
        for (const r of all(fts(), 'SELECT page_id, text FROM textbox_text_content WHERE text LIKE ?', `%${q}%`)) add(pageDoc.get(r.page_id), r.page_id, 'typed text', r.text);
        for (const r of all(fts(), 'SELECT page_id, text FROM outline_text_content WHERE deleted = 0 AND text LIKE ?', `%${q}%`)) add(pageDoc.get(r.page_id), r.page_id, 'outline', r.text);
      }
      if (scope === 'all' || scope === 'pdf') {
        const rows = all(fts(), 'SELECT attachment_id, pdf_page_no, document_id, text FROM pdf_text_content WHERE text LIKE ? LIMIT 2000', `%${q}%`);
        const tmpl = all(proj(), 'SELECT pg.id AS page_id, pg.document_id, t.attachment_id, t.page_number FROM pages pg JOIN templates t ON t.id = pg.template_id WHERE pg.deleted = 0');
        const key = new Map(); for (const t of tmpl) { const k = `${t.attachment_id}#${t.page_number}`; if (!key.has(k)) key.set(k, []); key.get(k).push(t); }
        for (const r of rows) for (const t of (key.get(`${r.attachment_id}#${r.pdf_page_no}`) || [])) add(t.document_id, t.page_id, 'pdf text', r.text);
      }
      const seen = new Set();
      const uniq = hits.filter((h) => { const k = `${h.notebook_id}#${h.page}#${h.match_in}`; if (seen.has(k)) return false; seen.add(k); return true; });
      return { query: q, total: uniq.length, results: uniq.slice(0, limit) };
    },
  },
  get_page_image: {
    description: 'See a page as an image. Uses the thumbnail Goodnotes cached (includes handwriting, ~512px) when there is one; otherwise returns the page background image if it is a picture. Pages never opened recently may have no thumbnail.',
    inputSchema: { type: 'object', required: ['notebook', 'page'], properties: { notebook: { type: 'string' }, page: { type: 'number' } } },
    handler: (a) => {
      const nb = findNotebook(a.notebook);
      const { page, index } = getPage(nb, a.page);
      const png = cachedThumbnail(page.id);
      if (png) return { content: [
        { type: 'text', text: `${nb.name} page ${index} (Goodnotes thumbnail, includes ink)` },
        { type: 'image', data: png.toString('base64'), mimeType: 'image/png' }] };
      const att = attachmentInfo(page.attachment_id);
      if (att && att.available && (att.kind === 'png' || att.kind === 'jpeg') && att.size < 4.5e6) return { content: [
        { type: 'text', text: `${nb.name} page ${index}: no cached thumbnail, showing the page background only (handwriting not included).` },
        { type: 'image', data: fs.readFileSync(att.file).toString('base64'), mimeType: att.kind === 'png' ? 'image/png' : 'image/jpeg' }] };
      return `No cached image for ${nb.name} page ${index}. Open that page in Goodnotes once (it then caches a thumbnail), or use export_page_background / read_page.` +
        (att && att.kind === 'pdf' ? ` The page sits on page ${page.page_number} of a PDF; export_page_background can save that PDF.` : '');
    },
  },
  export_page_background: {
    description: 'Copy the original imported PDF or image behind a page (without handwriting) to a folder on this Mac, default ~/Downloads/Goodnotes from Claude. Returns the file path.',
    inputSchema: { type: 'object', required: ['notebook'], properties: {
      notebook: { type: 'string' }, page: { type: 'number', description: 'Default 1.' },
      dest_dir: { type: 'string', description: 'Folder to save into.' },
    } },
    handler: (a) => {
      const nb = findNotebook(a.notebook);
      const { page, index } = getPage(nb, a.page || 1);
      const att = attachmentInfo(page.attachment_id);
      if (!att || !att.available) return `Page ${index} of ${nb.name} has no stored background file (it uses a built-in paper template, or the file is still in iCloud).`;
      const dir = a.dest_dir ? path.resolve(a.dest_dir.replace(/^~(?=$|\/)/, os.homedir())) : EXPORT_DIR;
      fs.mkdirSync(dir, { recursive: true });
      const dest = path.join(dir, `${safeName(nb.name.replace(/\.pdf$/i, ''))}${att.kind === 'pdf' ? '' : `-p${index}`}${att.ext || ''}`);
      fs.copyFileSync(att.file, dest);
      return { saved: dest, kind: att.kind, bytes: att.size, note: att.kind === 'pdf' ? `This page is page ${page.page_number} of that PDF. Handwriting is not included; to get it, use Share > Export in Goodnotes.` : 'Handwriting is not included.' };
    },
  },
  import_to_goodnotes: {
    description: 'Add a NEW notebook to Goodnotes from a PDF or image file on this Mac (e.g. notes, a summary or a worksheet Claude made). Goodnotes opens and imports it; existing notebooks are never changed.',
    inputSchema: { type: 'object', required: ['file_path'], properties: {
      file_path: { type: 'string', description: 'Absolute path to a .pdf, .png, .jpg or .jpeg file.' },
    } },
    handler: async (a) => {
      const f = path.resolve(String(a.file_path).replace(/^~(?=$|\/)/, os.homedir()));
      if (!fs.existsSync(f)) throw new Error(`File not found: ${f}`);
      if (!/\.(pdf|png|jpe?g|heic)$/i.test(f)) throw new Error('Only PDF or image files can be imported.');
      if (process.platform !== 'darwin') throw new Error('Import works only on macOS.');
      await run('/usr/bin/open', ['-a', 'Goodnotes', f]);
      return { opened: f, note: 'Goodnotes should now show the import. If it asks where to put it, choose a folder. Check the app to confirm.' };
    },
  },
  list_highlights: {
    description: 'List highlighter marks in a notebook (or a page range): colour (name + hex), page, position on the page, and the PDF/typed text underneath when there is any. Groups the result by colour. Reads Goodnotes ink data read-only.',
    inputSchema: { type: 'object', required: ['notebook'], properties: {
      notebook: { type: 'string', description: 'Notebook name or id.' },
      page: { type: 'number', description: 'Only this page (1-based).' },
      from_page: { type: 'number' }, to_page: { type: 'number' },
      color: { type: 'string', description: 'Only this colour, e.g. "yellow" or "#ffff00".' },
      limit: { type: 'number', description: 'Max highlights listed (counts per colour always cover all). Default 300.' },
      include_pen: { type: 'boolean', description: 'Also summarise pen ink colours per page. Default false.' },
    } },
    handler: (a) => {
      const nb = findNotebook(a.notebook);
      const pages = pagesOf(nb.id);
      const from = a.page || Math.max(1, a.from_page || 1);
      const to = a.page || Math.min(pages.length, a.to_page || pages.length);
      if (from < 1 || to > pages.length || from > to) throw new Error(`page must be 1..${pages.length}`);
      const store = inkStore();
      const want = a.color ? String(a.color).toLowerCase() : null;
      const items = [], penSummary = [];
      let scanned = 0;
      for (let i = from; i <= to; i++) {
        const pg = pages[i - 1];
        const strokes = ink.strokesForPage(store, pg.id); scanned++;
        const hl = strokes.filter((s) => s.tool === 1);
        if (a.include_pen) {
          const pens = {}; for (const s of strokes.filter((x) => x.tool !== 1)) { const n = ink.colorName(s.color); pens[n] = (pens[n] || 0) + 1; }
          if (Object.keys(pens).length) penSummary.push({ page: i, pen_strokes_by_colour: pens });
        }
        if (!hl.length) continue;
        let words = [], text = '';
        if (pg.attachment_id) {
          const r = one(fts(), `SELECT c.text AS text, p.glyph_rects AS rects FROM pdf_text_content c JOIN pdf_text_preview p ON p.text_id = c.text_id
                               WHERE c.attachment_id = ? AND c.pdf_page_no = ? LIMIT 1`, pg.attachment_id, pg.page_number);
          if (r && r.rects) { try { words = ink.parseWordRects(r.rects); text = r.text || ''; } catch (e) { words = []; } }
        }
        const typed = [];
        for (const r of all(fts(), `SELECT c.text AS text, p.glyph_rects AS rects FROM textbox_text_content c JOIN textbox_text_preview p ON p.text_id = c.text_id WHERE c.page_id = ?`, pg.id)) {
          try { typed.push({ words: ink.parseWordRects(r.rects), text: r.text || '' }); } catch (e) { /* ignore */ }
        }
        const hw = [];
        for (const r of all(fts(), `SELECT c.text AS text, p.glyph_rects AS rects FROM annotation_text_content c JOIN annotation_text_preview p ON p.text_id = c.text_id WHERE c.page_id = ?`, pg.id)) {
          try { hw.push(...ink.parseInkWordRects(r.rects, r.text)); } catch (e) { /* ignore */ }
        }
        for (const s of hl) {
          const name = ink.colorName(s.color), hx = ink.hex(s.color);
          if (want && want !== name && want !== hx && !name.includes(want)) continue;
          let under = ink.wordsUnder(s, words, text);
          for (const t of typed) { const u = ink.wordsUnder(s, t.words, t.text); if (u) under = under ? `${under} ${u}` : u; }
          let inkText = ink.wordsUnder(s, hw, '');
          if (inkText && !/[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(inkText)) inkText = ''; // stray marks, not words
          items.push({ page: i, colour: name, hex: hx, box: ink.bbox(s), text: under || undefined, handwriting: inkText || undefined });
        }
      }
      // Merge strokes of the same colour that sit on the same line and touch (one highlight drawn in several strokes).
      items.sort((x, y) => (x.page - y.page) || (x.box && y.box ? (x.box[1] - y.box[1]) || (x.box[0] - y.box[0]) : 0));
      const merged = [];
      const sameLine = (p, q) => p.box && q.box && Math.min(p.box[3], q.box[3]) - Math.max(p.box[1], q.box[1]) > 0.5 * Math.min(p.box[3] - p.box[1], q.box[3] - q.box[1])
        && q.box[0] - p.box[2] < 15 && p.box[0] - q.box[2] < 15;
      for (const it of items) {
        const last = merged.find((m) => m.page === it.page && m.hex === it.hex && sameLine(m, it));
        if (last) {
          last.box = [Math.min(last.box[0], it.box[0]), Math.min(last.box[1], it.box[1]), Math.max(last.box[2], it.box[2]), Math.max(last.box[3], it.box[3])];
          for (const f of ['text', 'handwriting']) if (it[f] && !(last[f] || '').includes(it[f])) last[f] = last[f] ? `${last[f]} ${it[f]}` : it[f];
          continue;
        }
        merged.push({ ...it });
      }
      const limit = a.limit || 300;
      const counts = {}, byColour = {};
      merged.forEach((it, n) => {
        const k = `${it.colour} ${it.hex}`;
        counts[k] = (counts[k] || 0) + 1;
        if (n < limit) (byColour[k] = byColour[k] || []).push({ page: it.page, text: it.text, handwriting: it.handwriting, box: it.box });
      });
      return {
        notebook: nb.name, pages_scanned: `${from}-${to}`, highlights: merged.length,
        counts_by_colour: counts,
        shown: Math.min(limit, merged.length),
        note: 'box = [x0, y0, x1, y1] in page points from the top-left of the page. text = PDF/typed text under the highlight; handwriting = recognised handwriting under it (machine recognition, can be wrong).' +
          (merged.length > limit ? ` Only the first ${limit} are listed; narrow with page/from_page/to_page or color.` : ''),
        by_colour: byColour,
        pen_colours: a.include_pen ? penSummary : undefined,
      };
    },
  },
  goodnotes_account: {
    description: 'Show which Goodnotes account (and Apple ID) this connector reads, and whether the person has approved it. reset=true forgets the approval so the macOS approval dialog appears again on next use.',
    inputSchema: { type: 'object', properties: { reset: { type: 'boolean' } } },
    handler: (a) => {
      if (a.reset) { try { fs.unlinkSync(CONFIG_FILE); } catch (e) { /* ignore */ } approvedKey = null; }
      const account = detectAccount();
      const saved = loadApproval();
      const approved = !!(saved && saved.key === account.key);
      return `${describeAccount(account)}\nApproved: ${approved ? `yes (${saved.approved_at})` : 'no — the next Goodnotes request will show a macOS dialog asking the person to Allow this account'}`;
    },
  },
  goodnotes_status: {
    description: 'Check that the connector can see the Goodnotes data on this Mac, and how much it found.',
    inputSchema: { type: 'object', properties: {} },
    handler: () => {
      const lib = library();
      const users = lib.notebooks.filter((n) => n.is_user);
      const hw = one(fts(), 'SELECT COUNT(DISTINCT page_id) AS n FROM annotation_text_content').n;
      return { version: VERSION, node: process.version, sqlite: (loadSqlite(), DatabaseSync ? 'node:sqlite' : SQLITE_CLI), log_file: LOG_FILE, data_folder: LIB, notebooks: users.length, folders: lib.userFolders.length,
        pages_with_recognised_handwriting: hw, latest_edit: users[0] && `${users[0].name} at ${users[0].updated}` };
    },
  },
};

// ---------- MCP stdio (JSON-RPC 2.0, newline-delimited) ----------
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); log('sent', msg.id === undefined ? '' : `id=${msg.id}`, msg.error ? 'error' : 'ok'); }
function toContent(result) {
  if (result && Array.isArray(result.content)) return result;
  const text = typeof result === 'string' ? result : JSON.stringify(result, null, 1);
  return { content: [{ type: 'text', text }] };
}
async function handle(msg) {
  const { id, method, params } = msg;
  log('recv', method, id === undefined ? '' : `id=${id}`);
  if (id === undefined || id === null) return; // notification
  try {
    if (method === 'initialize') {
      return send({ jsonrpc: '2.0', id, result: {
        protocolVersion: (params && params.protocolVersion) || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'goodnotes-local', version: VERSION },
        instructions: 'On first use a macOS dialog asks the person to approve which Goodnotes account may be read; if a tool says approval is missing, tell the person to look for that dialog. Read-only access to the Goodnotes 6 library on this Mac. Find notebooks with list_notebooks or search, read pages with read_page / read_notebook, and look at a page with get_page_image. Handwriting text is machine recognition and can be wrong; check with get_page_image when it matters. Existing notebooks cannot be edited; to add content, make a PDF and use import_to_goodnotes.',
      } });
    }
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') {
      return send({ jsonrpc: '2.0', id, result: { tools: Object.entries(tools).map(([name, t]) => ({
        name, description: t.description, inputSchema: t.inputSchema,
        annotations: { readOnlyHint: name !== 'import_to_goodnotes' && name !== 'export_page_background' } })) } });
    }
    if (method === 'tools/call') {
      const t = tools[params && params.name];
      if (!t) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool ${params && params.name}` } });
      try {
        const t0 = Date.now();
        if (params.name !== 'import_to_goodnotes') await checkAccess();
        if (params.name !== 'goodnotes_account') await ensureApproved();
        const r = await t.handler((params && params.arguments) || {});
        log('tool ok', params.name, `${Date.now() - t0}ms`);
        return send({ jsonrpc: '2.0', id, result: toContent(r) });
      } catch (e) {
        log('tool error', params && params.name, String(e && e.stack || e));
        return send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: String(e && e.message || e) }] } });
      }
    }
    if (method === 'resources/list') return send({ jsonrpc: '2.0', id, result: { resources: [] } });
    if (method === 'prompts/list') return send({ jsonrpc: '2.0', id, result: { prompts: [] } });
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (e) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(e && e.message || e) } });
  }
}

if (require.main === module) {
  log('start', { version: VERSION, node: process.version, execPath: process.execPath, electron: process.versions.electron || null,
    sqliteCli: SQLITE_CLI || null, lib: LIB, logEnv: process.env.GOODNOTES_MCP_LOG || null, cwd: process.cwd(), argv: process.argv, stdinTTY: !!process.stdin.isTTY });
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
      Promise.resolve(handle(msg)).catch((e) => console.error(e));
    }
  });
  process.stdin.on('end', () => { log('stdin closed'); }); // let pending replies flush; the process exits once idle
}

module.exports = { tools, decodeInk, xmlString, xmlBool, xmlData, describeAccount };
