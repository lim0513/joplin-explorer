// Joplin plugin runtime provides `joplin` as a global variable at runtime.
// We intentionally do NOT `import joplin from 'api'` because webpack would
// emit `require("api")`, which the Joplin plugin loader does not resolve
// (see plugin_index.html "Cannot find module 'api'" error).
declare const joplin: any;

const nodeFs = require('fs');
const nodePath = require('path');
const nodeCrypto = require('crypto');
const nodeOs = require('os');

import { I18nStrings, getI18n } from './i18n';

interface IconRenderData {
  type: 'text' | 'image';
  value: string;
}

/* ======================== Types ======================== */
interface FolderItem {
  id: string;
  title: string;
  parent_id: string;
  icon?: string;
  order?: number;
  user_created_time?: number;
  user_updated_time?: number;
  share_id?: string;
}

// Joplin's Conflicts notebook is virtual: no row in the folders table, always
// this id (lib/models/utils/getConflictFolderId).
const CONFLICT_FOLDER_ID = 'c04f1c7c04f1c7c04f1c7c04f1c7c04f';

interface NoteItem {
  id: string;
  title: string;
  parent_id: string;
  is_todo: number;
  todo_completed: number;
  updated_time: number;
  user_updated_time: number;
  order?: number;
  is_shared?: number;
  cb_total?: number; // markdown checkboxes in the body...
  cb_done?: number;  // ...and how many are ticked
  is_conflict?: number;
}

interface TreeNode {
  type: 'folder' | 'note';
  id: string;
  title: string;
  parent_id?: string;
  icon?: string;
  is_todo?: number;
  todo_completed?: number;
  order?: number;
  note_count?: number;
  total_count?: number;
  share_id?: string;
  children?: TreeNode[];
  is_shared?: number;
  cb_total?: number;
  cb_done?: number;
}

/* Markdown checkbox progress + published badge (native-style extras on
 * note rows). Checkboxes are counted once per fetch and the body is
 * dropped immediately so the cache stays small. */
function countCheckboxes(body: string): { total: number; done: number } {
  let total = 0;
  let done = 0;
  const re = /^[ \t]*(?:[-*+]|\d+[.)])\s+\[([ xX])\]/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    total++;
    if (m[1] !== ' ') done++;
  }
  return { total, done };
}

// Tiny pie chart like Joplin's own note-list progress indicator.
function todoPieHtml(done: number, total: number): string {
  if (!total) return '';
  const pct = Math.max(0, Math.min(1, done / total));
  let inner = '';
  if (pct >= 1) {
    inner = '<circle cx="8" cy="8" r="7" class="pie-fill"/>'
      + '<path d="M4.8 8.3 L7.1 10.6 L11.3 5.9" fill="none" stroke="var(--joplin-background-color, #fff)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>';
  } else if (pct > 0) {
    const a = pct * 2 * Math.PI - Math.PI / 2;
    const x = 8 + 7 * Math.cos(a);
    const y = 8 + 7 * Math.sin(a);
    const large = pct > 0.5 ? 1 : 0;
    inner = '<path class="pie-fill" d="M8 8 L8 1 A7 7 0 ' + large + ' 1 ' + x.toFixed(2) + ' ' + y.toFixed(2) + ' Z"/>';
  }
  return '<span class="todo-pie" title="' + done + '/' + total + '">'
    + '<svg width="12" height="12" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" class="pie-ring"/>' + inner + '</svg></span>';
}

// Link badge on published notes; clicking it opens the native publish
// dialog (Joplin keeps share URLs server-side, so the dialog is the only
// surface that can show them). Tooltip text is set from i18n at startup.
let sharedBadgeTitle = 'Published';

// #53: the native sidebar's "Shared" marker. A notebook shared through Joplin
// Cloud / Server carries a share_id (its sub-notebooks too); Joplin tints all
// of them with the warning colour but puts the icon only on the top-level one
// (FolderItem: shareId && !parentId). Drawn inline: plugin panels don't get
// Joplin's Font Awesome.
let sharedFolderTitle = 'Shared';
function folderShareHtml(f: { share_id?: string, parent_id?: string }): string {
  if (!f.share_id || f.parent_id) return '';
  return '<span class="share-icon" title="' + escapeHtml(sharedFolderTitle) + '" aria-label="' + escapeHtml(sharedFolderTitle) + '">'
    + '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M8.6 13.4l6.8 4M15.4 6.6l-6.8 4" stroke="currentColor" stroke-width="2.2" fill="none"/><circle cx="18" cy="5" r="3.2"/><circle cx="6" cy="12" r="3.2"/><circle cx="18" cy="19" r="3.2"/></svg></span>';
}
function folderShareClass(f: { share_id?: string, parent_id?: string }): string {
  if (!f.share_id) return '';
  return f.parent_id ? ' shared' : ' shared share-root';
}

// Share / Leave / Publish notebook in the folder menu, offered exactly when
// the native sidebar menu enables them (the commands' enabledCondition):
//   share:   joplinServerConnected && joplinCloudAccountType != 1 && (folderIsShareRootAndOwnedByUser || !folderIsShared)
//   leave:   joplinServerConnected && folderIsShareRootAndNotOwnedByUser
//   publish: joplinServerConnected && (folderIsShareRootAndOwnedByUser || !folderIsShared)
// Ownership is shares.find(folder_id).user.id === sync.userId. Joplin keeps
// its share list (state.shareService) as JSON in the non-secure setting
// sync.shareCache, so globalValue can read all of it. Refreshed per render.
interface ShareContext { connected: boolean; cloudAccountType: number; userId: string; ownerByFolder: { [folderId: string]: string }; }
let shareContext: ShareContext = { connected: false, cloudAccountType: 0, userId: '', ownerByFolder: {} };

async function readShareContext(): Promise<ShareContext> {
  const ctx: ShareContext = { connected: false, cloudAccountType: 0, userId: '', ownerByFolder: {} };
  try {
    const target = Number(await joplin.settings.globalValue('sync.target'));
    ctx.connected = [9, 10, 11].indexOf(target) >= 0; // Joplin Server, Joplin Cloud, Joplin Server (SAML)
    if (!ctx.connected) return ctx;
    if (target === 10) ctx.cloudAccountType = Number(await joplin.settings.globalValue('sync.10.accountType')) || 0;
    ctx.userId = String((await joplin.settings.globalValue('sync.userId')) || '');
    let cache: any = await joplin.settings.globalValue('sync.shareCache');
    if (typeof cache === 'string') cache = cache ? JSON.parse(cache) : null;
    const shares: any[] = cache && Array.isArray(cache.shares) ? cache.shares : [];
    for (const s of shares) {
      if (s && s.folder_id && s.user && s.user.id) ctx.ownerByFolder[s.folder_id] = String(s.user.id);
    }
  } catch (_) { /* keep what was read */ }
  return ctx;
}

function folderShareMenuAttr(f: { id: string, share_id?: string, parent_id?: string }): string {
  const c = shareContext;
  if (!c.connected) return '';
  const shared = !!f.share_id;
  const root = shared && !f.parent_id;
  const owned = root && c.ownerByFolder[f.id] !== undefined && c.ownerByFolder[f.id] === c.userId;
  const items: string[] = [];
  if (c.cloudAccountType !== 1 && (owned || !shared)) items.push('share');
  if (root && !owned) items.push('leave');
  if (owned || !shared) items.push('publish');
  return items.length ? ' data-share-menu="' + items.join(' ') + '"' : '';
}
function sharedBadgeHtml(): string {
  return '<span class="shared-badge" title="' + sharedBadgeTitle + '">'
    + '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg></span>';
}

// txt/md files on Windows are often GBK-encoded; Electron ships full ICU so
// TextDecoder('gbk') is available. Try UTF-8 first and fall back when the
// decode produced replacement characters. Strips a leading BOM either way.
function decodeTextFile(buf: any): string {
  let text = buf.toString('utf8');
  if (text.indexOf('�') >= 0) {
    try { text = new (globalThis as any).TextDecoder('gbk').decode(buf); } catch (_) { /* keep utf8 */ }
  }
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  return text;
}

// Minimal RFC-4180-ish CSV parser: quoted fields, escaped quotes (""),
// commas/newlines inside quotes, CRLF. Returns rows of cells.
function parseCsv(text: string, sep: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else cell += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === sep) {
      row.push(cell); cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      rows.push(row); row = [];
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  // Drop trailing fully-empty rows (common final newline artifacts).
  while (rows.length && rows[rows.length - 1].every(c => c === '')) rows.pop();
  return rows;
}

// First row = header. Cells get pipe/newline-escaped; short rows are padded
// so ragged CSVs still render as a valid table.
function csvToMarkdownTable(text: string, sep: string): string {
  const rows = parseCsv(text, sep);
  if (!rows.length) return '';
  const width = Math.max(...rows.map(r => r.length));
  const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>').trim();
  const line = (r: string[]) => '| ' + Array.from({ length: width }, (_, i) => esc(r[i] || '')).join(' | ') + ' |';
  const out = [line(rows[0]), '|' + Array.from({ length: width }, () => ' --- |').join('')];
  for (let i = 1; i < rows.length; i++) out.push(line(rows[i]));
  return out.join('\n') + '\n';
}

function noteBadgesHtml(n: { is_shared?: number; cb_total?: number; cb_done?: number }): string {
  // Link badge hugs the title; the pie sits at the row's right edge
  // (same spot as folder note counts, via margin-left:auto).
  let html = '';
  if (n.is_shared) html += sharedBadgeHtml();
  if (n.cb_total) html += todoPieHtml(n.cb_done || 0, n.cb_total);
  return html;
}

/* ======================== File exports (JEX, HTML file) ======================== */
// JEX and HTML File are single-file formats, and the plugin API has a folder
// picker but no save dialog: the file goes into the chosen folder as
// "<title><ext>", numbered when that name is taken.
async function filePathIn(dir: string, title: string, ext: string): Promise<string> {
  const base = String(title || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 100) || 'Untitled';
  for (let n = 1; ; n++) {
    const p = nodePath.join(dir, base + (n > 1 ? ' (' + n + ')' : '') + ext);
    try { await nodeFs.promises.access(p); } catch (_) { return p; }
  }
}

function jexPathIn(dir: string, title: string): Promise<string> {
  return filePathIn(dir, title, '.jex');
}

// #50: "HTML File" - one self-contained .html per note, with styles, images
// and attachments inlined (the native note list's "HTML - HTML File").
// exportNotes can only write the HTML *directory* format, so each note is
// exported to a temp dir and packed with @joplin/htmlpack, the same packer
// Joplin's own file exporter runs on that output.
const htmlpack: (inputFile: string, outputFile: string) => Promise<void> = require('@joplin/htmlpack').default;

// The note pages of an HTML directory export. Notes are nested under their
// notebook path; assets sit in pluginAssets/ (next to each page) and
// _resources/ (at the root).
async function exportedHtmlFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  for (const ent of await nodeFs.promises.readdir(root, { withFileTypes: true })) {
    const full = nodePath.join(root, ent.name);
    if (ent.isDirectory()) {
      if (ent.name !== 'pluginAssets' && ent.name !== '_resources') out.push(...await exportedHtmlFiles(full));
    } else if (/\.html$/i.test(ent.name)) {
      out.push(full);
    }
  }
  return out;
}

// #52: userstyle.css. The native note list hands Joplin's customViewerCss to
// the exporter, but the exportNotes / exportFolders commands a plugin can
// call pass none, so HTML exports came out without the user's stylesheet.
// MdToHtml.render appends that CSS at the end of the note's inline <style>,
// after the theme CSS so it wins, and that is where it is put back here.
// Only userstyle.css is reachable: CSS that other plugins add with
// joplin.window.loadNoteCssFile lives in app state a plugin cannot read.
async function readUserNoteCss(): Promise<string> {
  try {
    // rootProfileDir is a Setting constant; globalValue returns it. Joplin
    // reads userstyle.css from the root profile even with several profiles.
    const root = String((await joplin.settings.globalValue('rootProfileDir')) || '');
    if (!root) return '';
    return await nodeFs.promises.readFile(nodePath.join(root, 'userstyle.css'), 'utf8');
  } catch (_) {
    return '';
  }
}

async function addUserCssToExport(root: string, css: string): Promise<void> {
  if (!css.trim()) return;
  for (const file of await exportedHtmlFiles(root)) {
    const html: string = await nodeFs.promises.readFile(file, 'utf8');
    // The rendered note opens with its <style> block (theme CSS, joined by
    // newlines) right inside <div class="exported-note">.
    const start = html.indexOf('<div class="exported-note">');
    const close = start < 0 ? -1 : html.indexOf('</style>', start);
    let out: string;
    if (close >= 0) {
      out = html.slice(0, close) + '\n' + css + html.slice(close);
    } else {
      const head = html.search(/<\/head>/i);
      if (head < 0) continue;
      out = html.slice(0, head) + '<style>' + css + '</style>' + html.slice(head);
    }
    await nodeFs.promises.writeFile(file, out, 'utf8');
  }
}

// HTML Directory with the same stylesheet. Without a userstyle.css the export
// goes straight into the chosen folder, as before. Otherwise it is written to
// a temp dir, patched, and copied in the way Joplin writes into an existing
// folder: note pages take a free "Title (1).html" name, notebook folders and
// the asset folders merge.
async function exportHtmlDir(dir: string, run: (target: string) => Promise<any>): Promise<void> {
  const css = await readUserNoteCss();
  if (!css.trim()) { await run(dir); return; }
  const tmp = await nodeFs.promises.mkdtemp(nodePath.join(nodeOs.tmpdir(), 'joplin-explorer-html-'));
  try {
    await run(tmp);
    await addUserCssToExport(tmp, css);
    await copyExportInto(tmp, dir, false);
  } finally {
    await nodeFs.promises.rm(tmp, { recursive: true, force: true });
  }
}

async function copyExportInto(src: string, dest: string, inAssets: boolean): Promise<void> {
  await nodeFs.promises.mkdir(dest, { recursive: true });
  for (const ent of await nodeFs.promises.readdir(src, { withFileTypes: true })) {
    const from = nodePath.join(src, ent.name);
    if (ent.isDirectory()) {
      await copyExportInto(from, nodePath.join(dest, ent.name), inAssets || ent.name === 'pluginAssets' || ent.name === '_resources');
      continue;
    }
    let to = nodePath.join(dest, ent.name);
    if (!inAssets && /\.html$/i.test(ent.name)) {
      const ext = nodePath.extname(to);
      const base = to.slice(0, to.length - ext.length);
      for (let n = 1; ; n++) {
        try { await nodeFs.promises.access(to); } catch (_) { break; }
        to = base + ' (' + n + ')' + ext;
      }
    }
    await nodeFs.promises.copyFile(from, to);
  }
}

async function exportNotesAsHtmlFiles(noteIds: string[], dir: string): Promise<void> {
  const css = await readUserNoteCss();
  for (const id of noteIds) {
    const tmp = await nodeFs.promises.mkdtemp(nodePath.join(nodeOs.tmpdir(), 'joplin-explorer-html-'));
    try {
      await joplin.commands.execute('exportNotes', [id], 'html', tmp);
      await addUserCssToExport(tmp, css);
      const src = (await exportedHtmlFiles(tmp))[0];
      if (!src) throw new Error('HTML export produced no file');
      const note = await joplin.data.get(['notes', id], { fields: ['title'] });
      await htmlpack(src, await filePathIn(dir, note && note.title, '.html'));
    } finally {
      await nodeFs.promises.rm(tmp, { recursive: true, force: true });
    }
  }
}

// A JEX archive is the raw export directory as a plain tar, files at the root
// (the same shape Joplin's own exporter writes). exportNotes is hardwired to a
// directory target, so a note's JEX is built from its raw export.
async function writeTarFromDir(srcDir: string, destFile: string): Promise<void> {
  const header = (name: string, size: number, mtime: number) => {
    const buf = Buffer.alloc(512);
    buf.write(name, 0, 100, 'utf8');
    buf.write('0000644\0', 100);
    buf.write('0000000\0', 108);
    buf.write('0000000\0', 116);
    buf.write(size.toString(8).padStart(11, '0') + '\0', 124);
    buf.write(Math.floor(mtime / 1000).toString(8).padStart(11, '0') + '\0', 136);
    buf.write('        ', 148);
    buf.write('0', 156);
    buf.write('ustar\0', 257);
    buf.write('00', 263);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += buf[i];
    buf.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    return buf;
  };
  const chunks: any[] = [];
  const walk = async (dir: string, prefix: string) => {
    for (const name of await nodeFs.promises.readdir(dir)) {
      const full = nodePath.join(dir, name);
      const rel = prefix ? prefix + '/' + name : name;
      const st = await nodeFs.promises.stat(full);
      if (st.isDirectory()) { await walk(full, rel); continue; }
      if (!st.isFile()) continue;
      chunks.push(header(rel, st.size, st.mtimeMs));
      chunks.push(await nodeFs.promises.readFile(full));
      if (st.size % 512) chunks.push(Buffer.alloc(512 - (st.size % 512)));
    }
  };
  await walk(srcDir, '');
  chunks.push(Buffer.alloc(1024));
  await nodeFs.promises.writeFile(destFile, Buffer.concat(chunks));
}

/* ======================== Data helpers ======================== */
function escapeHtml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const iconMimeTypes: { [ext: string]: string } = {
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
};

function normalizeLocalIconPath(value: string): string | null {
  const trimmed = value.trim();
  if (/^file:\/\//i.test(trimmed)) {
    return decodeURIComponent(trimmed.replace(/^file:\/\//i, ''));
  }
  if (trimmed.indexOf('~/') === 0 && process && process.env && process.env.HOME) {
    return nodePath.join(process.env.HOME, trimmed.substring(2));
  }
  if (nodePath.isAbsolute(trimmed)) return trimmed;
  return null;
}

function renderIconHtml(icon: IconRenderData, extraClass: string): string {
  const className = 'icon' + (extraClass ? ' ' + extraClass : '');
  if (icon.type === 'image') {
    return '<span class="' + className + '"><img class="custom-icon" src="' + escapeHtml(icon.value) + '" /></span>';
  }
  return '<span class="' + className + '">' + escapeHtml(icon.value) + '</span>';
}

// resolveIconSetting does file IO + base64 for local icon paths, so results
// are cached per (settingKey, value). The cache is cleared from the settings
// onChange handler; a changed value also naturally misses the cache.
const iconResolveCache: { [cacheKey: string]: IconRenderData } = {};

function clearIconResolveCache(): void {
  for (const k of Object.keys(iconResolveCache)) delete iconResolveCache[k];
}

async function resolveIconSettingCached(value: any, fallbackText: string, settingKey: string, dataDir: string): Promise<IconRenderData> {
  const cacheKey = settingKey + ':' + String(value);
  if (iconResolveCache[cacheKey]) return iconResolveCache[cacheKey];
  const resolved = await resolveIconSetting(value, fallbackText, settingKey, dataDir);
  iconResolveCache[cacheKey] = resolved;
  return resolved;
}

async function resolveIconSetting(value: any, fallbackText: string, settingKey: string, dataDir: string): Promise<IconRenderData> {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return { type: 'text', value: fallbackText };

  if (/^data:image\//i.test(text) || /^https?:\/\//i.test(text)) {
    return { type: 'image', value: text };
  }

  const localPath = normalizeLocalIconPath(text);
  if (!localPath) return { type: 'text', value: text };

  const ext = nodePath.extname(localPath).toLowerCase();
  const mimeType = iconMimeTypes[ext];
  if (!mimeType) {
    console.warn('Joplin Explorer: unsupported icon file type', localPath);
    return { type: 'text', value: fallbackText };
  }

  const iconsDir = nodePath.join(dataDir, 'custom-icons');
  const pathHash = nodeCrypto.createHash('sha1').update(localPath).digest('hex');
  const destination = nodePath.join(iconsDir, settingKey + '-' + pathHash + ext);

  try {
    await nodeFs.promises.mkdir(iconsDir, { recursive: true });
    const stat = await nodeFs.promises.stat(localPath);
    if (stat.isFile()) await nodeFs.promises.copyFile(localPath, destination);
  } catch (err) {
    // If the original file disappeared, keep using the cached copy when possible.
    console.warn('Joplin Explorer: failed to copy icon file', localPath, err);
  }

  try {
    const content = await nodeFs.promises.readFile(destination);
    return { type: 'image', value: 'data:' + mimeType + ';base64,' + content.toString('base64') };
  } catch (err) {
    console.warn('Joplin Explorer: failed to load icon file', destination, err);
    return { type: 'text', value: fallbackText };
  }
}

async function getAllFolders(): Promise<FolderItem[]> {
  let folders: FolderItem[] = [];
  let page = 1;
  let hasMore = true;
  while (hasMore) {
    const result = await joplin.data.get(['folders'], {
      fields: ['id', 'title', 'parent_id', 'icon', 'user_created_time', 'user_updated_time', 'share_id'],
      page, limit: 100,
    });
    folders = folders.concat(result.items);
    hasMore = result.has_more;
    page++;
  }
  return folders;
}

// One paginated query for ALL notes, then group by parent_id locally.
// Replaces the old per-folder query loop: O(total notes / 100) API calls
// instead of O(folder count) call series.
async function getAllNotes(): Promise<NoteItem[]> {
  let notes: NoteItem[] = [];
  let page = 1;
  let hasMore = true;
  while (hasMore) {
    const result = await joplin.data.get(['notes'], {
      fields: ['id', 'title', 'parent_id', 'is_todo', 'todo_completed', 'updated_time', 'user_updated_time', 'order', 'is_shared', 'is_conflict', 'body'],
      // /notes leaves conflicts out unless asked. Fetched here rather than in a
      // second query because the API cannot filter on is_conflict - a separate
      // lookup would have to page through every note again. refreshPanel
      // splits them out, so they never reach the notebook tree.
      include_conflicts: '1',
      page, limit: 100,
    });
    // Count checkboxes, then drop the body right away - only the two small
    // counters are cached.
    for (const n of result.items as any[]) {
      const cb = countCheckboxes(n.body || '');
      n.cb_total = cb.total;
      n.cb_done = cb.done;
      delete n.body;
    }
    notes = notes.concat(result.items);
    hasMore = result.has_more;
    page++;
  }
  return notes;
}

// Sibling folders are ordered by their `order` field DESC (matching Joplin's
// own custom notebook order), falling back to title ASC when orders tie (e.g.
// folders that have never been manually reordered all have order 0).
function compareFolders(a: { order?: number, title: string }, b: { order?: number, title: string }): number {
  const oa = a.order || 0;
  const ob = b.order || 0;
  if (oa !== ob) return ob - oa;
  return (a.title || '').localeCompare(b.title || '');
}

// #51: notebook sort. 'manual' is the drag order above (the default, and the
// only order before this setting existed); 'joplin' follows View > Sort
// notebooks by. Returns each folder's position; siblings are compared by it.
interface JoplinFolderSort { field: string; reverse: boolean; }
const titleCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function rankFolders(folders: FolderItem[], notes: NoteItem[], mode: string, joplinSort: JoplinFolderSort): { [id: string]: number } {
  const list = folders.slice();
  const byTitle = (a: FolderItem, b: FolderItem) => titleCollator.compare(a.title || '', b.title || '');
  const created = (f: FolderItem) => f.user_created_time || 0;
  switch (mode) {
    case 'title_asc': list.sort(byTitle); break;
    case 'title_desc': list.sort((a, b) => byTitle(b, a)); break;
    case 'created_asc': list.sort((a, b) => (created(a) - created(b)) || byTitle(a, b)); break;
    case 'created_desc': list.sort((a, b) => (created(b) - created(a)) || byTitle(a, b)); break;
    case 'joplin': {
      // Same as Joplin's Folder.allForDisplay: title in the chosen direction,
      // then for "updated date" a stable re-sort by the newest note inside
      // the notebook or any sub-notebook (orderByLastModified).
      const desc = !!joplinSort.reverse;
      list.sort((a, b) => desc ? byTitle(b, a) : byTitle(a, b));
      if (joplinSort.field === 'last_note_user_updated_time') {
        const parentOf: { [id: string]: string } = {};
        for (const f of folders) parentOf[f.id] = f.parent_id || '';
        const latest: { [id: string]: number } = {};
        for (const n of notes) {
          if (n.parent_id && (latest[n.parent_id] || 0) < (n.user_updated_time || 0)) latest[n.parent_id] = n.user_updated_time || 0;
        }
        for (const id of Object.keys(latest)) {
          const tm = latest[id];
          const seen: { [id: string]: boolean } = {};
          for (let p = parentOf[id]; p && !seen[p]; p = parentOf[p]) {
            seen[p] = true;
            if ((latest[p] || 0) < tm) latest[p] = tm;
          }
        }
        const time = (f: FolderItem) => latest[f.id] || f.user_updated_time || 0;
        const c = desc ? 1 : -1;
        list.sort((a, b) => { const ta = time(a), tb = time(b); return ta < tb ? c : ta > tb ? -c : 0; });
      }
      break;
    }
    default: list.sort(compareFolders); break;
  }
  const rank: { [id: string]: number } = {};
  list.forEach((f, i) => { rank[f.id] = i; });
  return rank;
}

function buildTree(folders: FolderItem[], notesByFolder: { [id: string]: NoteItem[] }, folderRank: { [id: string]: number }): TreeNode[] {
  const byRank = (a: TreeNode, b: TreeNode) => (folderRank[a.id] || 0) - (folderRank[b.id] || 0);
  const folderMap: { [id: string]: TreeNode } = {};
  const childFolders: { [id: string]: TreeNode[] } = {};
  const childNotes: { [id: string]: TreeNode[] } = {};
  for (const f of folders) {
    folderMap[f.id] = {
      type: 'folder', id: f.id, title: f.title,
      parent_id: f.parent_id, icon: f.icon, order: f.order || 0, share_id: f.share_id,
      note_count: 0, children: [],
    };
    childFolders[f.id] = [];
    childNotes[f.id] = [];
  }
  for (const fid of Object.keys(notesByFolder)) {
    if (childNotes[fid]) {
      for (const n of notesByFolder[fid]) {
        childNotes[fid].push({
          type: 'note', id: n.id, title: n.title || '(untitled)',
          is_todo: n.is_todo, todo_completed: n.todo_completed,
          is_shared: n.is_shared, cb_total: n.cb_total, cb_done: n.cb_done,
        });
      }
    }
  }
  const rootFolders: TreeNode[] = [];
  for (const f of folders) {
    const node = folderMap[f.id];
    if (f.parent_id && folderMap[f.parent_id]) {
      childFolders[f.parent_id].push(node);
    } else {
      rootFolders.push(node);
    }
  }
  // Assemble each folder's children: sub-folders (sorted) first, then notes
  // (already sorted by the active note sort). Then recurse.
  function assemble(node: TreeNode): void {
    const subs = childFolders[node.id].sort(byRank);
    for (const s of subs) assemble(s);
    node.note_count = childNotes[node.id].length;
    node.children = subs.concat(childNotes[node.id]);
  }
  rootFolders.sort(byRank);
  for (const rf of rootFolders) assemble(rf);
  const roots: TreeNode[] = rootFolders;

  // Recursively compute total note count including sub-folders
  function calcTotalCount(node: TreeNode): number {
    let total = 0;
    if (!node.children) return 0;
    for (const child of node.children) {
      if (child.type === 'note') {
        total++;
      } else if (child.type === 'folder') {
        calcTotalCount(child);
        total += child.total_count || 0;
      }
    }
    node.total_count = total;
    return total;
  }
  for (const root of roots) calcTotalCount(root);

  return roots;
}

// A notebook's own icon, as set in Joplin's notebook dialog. Stored as JSON
// with a type discriminator - FolderIconType: Emoji=1, DataUrl=2,
// FontAwesome=3. Only the emoji branch used to be read, so a notebook given a
// custom IMAGE silently fell back to the default folder glyph.
// FontAwesome is deliberately not rendered: it needs Joplin's icon font, which
// the panel webview does not load, so it keeps the default glyph as before.
function parseFolderIcon(raw: any): IconRenderData | null {
  let ic = raw;
  if (ic && typeof ic === 'string') {
    try { ic = JSON.parse(ic); } catch (_) { return null; }
  }
  if (!ic || typeof ic !== 'object') return null;
  // Joplin only ever writes data: URLs here; refuse anything else so a stray
  // value can never become an arbitrary <img src>.
  const dataUrl = (typeof ic.dataUrl === 'string' && ic.dataUrl.toLowerCase().indexOf('data:image/') === 0) ? ic.dataUrl : '';
  const emoji = ic.emoji ? String(ic.emoji) : '';
  if (ic.type === 2) return dataUrl ? { type: 'image', value: dataUrl } : null;
  if (ic.type === 1) return emoji ? { type: 'text', value: emoji } : null;
  if (ic.type === 3) return null;
  // No type field: fall back to whichever payload is present.
  if (dataUrl) return { type: 'image', value: dataUrl };
  if (emoji) return { type: 'text', value: emoji };
  return null;
}

function getFolderIcon(node: TreeNode, isCollapsed = true, openIcon: IconRenderData = { type: 'text', value: '\uD83D\uDCC2' }, closedIcon: IconRenderData = { type: 'text', value: '\uD83D\uDCC1' }): IconRenderData {
  const own = parseFolderIcon(node.icon);
  if (own) return own;
  return isCollapsed ? closedIcon : openIcon;
}

// Plain-note glyph, configurable (#20). Default is \uD83D\uDCC4 (page facing up) - a
// cleaner mark than the old \uD83D\uDCDD (memo with red pen). Set from the noteIcon
// setting at startup and on change.
let noteIconGlyph = '\uD83D\uDCC4';
function getNoteIcon(note: { is_todo?: number, todo_completed?: number }): string {
  if (note.is_todo) return note.todo_completed ? '\u2611' : '\u2610';
  return noteIconGlyph;
}

/* ==================== Nested tags (#28) ==================== */
// Display-only grouping: tag titles are split on a separator and rendered as a
// tree. Real tags act as parents when they exist ("$.Pet.Aoife" is both a tag
// and a container); prefixes that are not tags become virtual rows that only
// expand/collapse. Nothing about the tags themselves changes.
interface TagNode {
  path: string;                 // full prefix, e.g. "$.Pet.Aoife"
  label: string;                // just this segment, e.g. "Aoife"
  tagId: string;                // '' when this path is only a prefix
  count: string;                // own count for real tags
  noteIds: string[];            // own note ids (bounded at 100)
  bounded: boolean;             // true when own or descendant count hit "100+"
  children: TagNode[];
}

function buildTagTree(tags: { id: string, title: string, count: string, noteIds?: string[] }[], sep: string): TagNode[] {
  const roots: TagNode[] = [];
  const byPath: { [p: string]: TagNode } = {};
  const makeNode = (path: string, label: string): TagNode =>
    ({ path, label, tagId: '', count: '', noteIds: [], bounded: false, children: [] });

  for (const tag of tags) {
    // Trailing/leading separators would otherwise create empty segments.
    const segments = tag.title.split(sep).filter((s) => s !== '');
    if (!segments.length) continue;
    let prefix = '';
    let siblings = roots;
    for (let i = 0; i < segments.length; i++) {
      prefix = i === 0 ? segments[0] : prefix + sep + segments[i];
      let node = byPath[prefix];
      if (!node) {
        node = makeNode(prefix, segments[i]);
        byPath[prefix] = node;
        siblings.push(node);
      }
      if (i === segments.length - 1) {
        node.tagId = tag.id;
        node.count = tag.count;
        node.noteIds = tag.noteIds || [];
        node.bounded = tag.count === '100+';
      }
      siblings = node.children;
    }
  }
  const sortRec = (nodes: TagNode[]) => {
    nodes.sort((a, b) => a.label.localeCompare(b.label));
    nodes.forEach((n) => sortRec(n.children));
  };
  sortRec(roots);
  return roots;
}

// Subtree note count, de-duplicated: a note tagged both "$.Pet.Aoife" and
// "$.Pet.Aoife.Vet" must be counted once. Returns '' when nothing is known,
// '100+' when any input was truncated at the 100-note probe limit.
function tagSubtreeCount(node: TagNode): { text: string, ids: Set<string>, bounded: boolean } {
  const ids = new Set<string>(node.noteIds);
  let bounded = node.bounded;
  for (const child of node.children) {
    const sub = tagSubtreeCount(child);
    sub.ids.forEach((id) => ids.add(id));
    if (sub.bounded) bounded = true;
  }
  const text = bounded ? '100+' : (ids.size ? String(ids.size) : '');
  return { text, ids, bounded };
}

// #54: every row indent is a formula over two CSS variables on the panel
// root, set from the indentBase / indentStep settings (defaults 26 / 18 =
// the old fixed pixels). level 0 = a section's top-level rows.
function indentCss(level: number, extra = ''): string {
  const parts = ['var(--indent-base, 26px)'];
  if (level > 0) parts.push(level + ' * var(--indent-step, 18px)');
  if (extra) parts.push(extra);
  return parts.length > 1 ? 'calc(' + parts.join(' + ') + ')' : parts[0];
}

function renderTagTreeHtml(nodes: TagNode[], showToggleArrows: boolean, cntLabels: { both: string, sub: string }, level = 0): string {
  let html = '';
  for (const node of nodes) {
    const indent = indentCss(level);
    const hasChildren = node.children.length > 0;
    const isVirtual = !node.tagId;
    // Virtual rows carry no data-tag-id: rename/delete/drop all key off it, so
    // they are inert by construction rather than by special-casing.
    html += '<div class="tree-item folder tag-folder collapsed'
      + (isVirtual ? ' tag-virtual' : '') + '"'
      + ' style="padding-left:' + indent + '"'
      + (node.tagId ? ' data-tag-id="' + node.tagId + '"' : '')
      + ' data-tag-path="' + escapeHtml(node.path) + '"'
      + ' data-type="tag" title="' + escapeHtml(node.path) + '">';
    if (showToggleArrows) html += '<span class="toggle">\u25B6</span>';
    html += '<span class="icon">' + (isVirtual ? '\uD83D\uDD16' : '\uD83C\uDFF7\uFE0F') + '</span>';
    html += '<span class="label">' + escapeHtml(node.label) + '</span>';
    // Count badge. A real tag that also has children shows BOTH numbers -
    // "own (subtree)" - because those answer different questions and the
    // subtree total alone hides how many notes carry this exact tag.
    // Suppressed when they'd be identical, and leaves/virtual rows show one.
    const subCnt = tagSubtreeCount(node).text;
    const ownCnt = node.count;
    let cntHtml = '';
    let cntTitle = '';
    if (!isVirtual && hasChildren && ownCnt && subCnt && ownCnt !== subCnt) {
      cntHtml = escapeHtml(ownCnt) + ' <span class="count-sub">(' + escapeHtml(subCnt) + ')</span>';
      cntTitle = cntLabels.both.replace('{own}', ownCnt).replace('{sub}', subCnt);
    } else if (!isVirtual && ownCnt) {
      cntHtml = escapeHtml(ownCnt);
    } else if (subCnt) {
      cntHtml = subCnt;
      cntTitle = cntLabels.sub.replace('{sub}', subCnt);
    }
    if (cntHtml) html += '<span class="count"' + (cntTitle ? ' title="' + escapeHtml(cntTitle) + '"' : '') + '>' + cntHtml + '</span>';
    html += '</div>';
    // One container per row: child tags are rendered up-front, the row's own
    // notes get appended lazily after them (mirrors notebooks: folders first).
    html += '<div class="tag-children collapsed" data-tag-path="' + escapeHtml(node.path) + '"'
      + (node.tagId ? ' data-tag-id="' + node.tagId + '"' : '')
      + ' data-note-indent="' + indentCss(level + 1) + '">';
    if (hasChildren) html += renderTagTreeHtml(node.children, showToggleArrows, cntLabels, level + 1);
    html += '</div>';
  }
  return html;
}

function renderTreeHtml(nodes: TreeNode[], selectedNoteId: string, collapsedSet: { [id: string]: boolean }, level = 0, showFolderToggles = true, openFolderIcon: IconRenderData = { type: 'text', value: '\uD83D\uDCC2' }, closedFolderIcon: IconRenderData = { type: 'text', value: '\uD83D\uDCC1' }): string {
  let html = '';
  for (const node of nodes) {
    // Default base 26px, not 8: the notebooks section has its own header (#31),
    // so root notebooks sit one level in - matching the smart-folder rows
    // under their header. Both numbers are settings now (#54).
    const indent = indentCss(level);
    if (node.type === 'folder') {
      const count = node.total_count || node.note_count || 0;
      const isCollapsed = collapsedSet[node.id] === true;
      const arrowChar = isCollapsed ? '\u25B6' : '\u25BC';
      const toggleClass = isCollapsed ? 'toggle' : 'toggle expanded';
      html += '<div class="tree-item folder' + (isCollapsed ? ' collapsed' : '') + folderShareClass(node) + '" style="padding-left:' + indent + '" data-id="' + node.id + '" data-type="folder"' + folderShareMenuAttr(node) + '>';
      if (showFolderToggles) html += '<span class="' + toggleClass + '">' + arrowChar + '</span>';
      // Both icon variants are always in the DOM; CSS picks one via the
      // .collapsed class so the webview can toggle folders without a
      // full panel re-render (no backend roundtrip, scroll position kept).
      html += renderIconHtml(getFolderIcon(node, false, openFolderIcon, closedFolderIcon), 'folder-icon icon-when-open');
      html += renderIconHtml(getFolderIcon(node, true, openFolderIcon, closedFolderIcon), 'folder-icon icon-when-collapsed');
      html += '<span class="label">' + escapeHtml(node.title) + '</span>';
      html += folderShareHtml(node);
      html += '<span class="count">' + count + '</span>';
      html += '</div>';
      html += '<div class="children' + (isCollapsed ? ' collapsed' : '') + '" data-folder-id="' + node.id + '">';
      if (node.children) {
        html += renderTreeHtml(node.children, selectedNoteId, collapsedSet, level + 1, showFolderToggles, openFolderIcon, closedFolderIcon);
      }
      html += '</div>';
    } else {
      const selected = node.id === selectedNoteId ? ' selected' : '';
      const icon = getNoteIcon(node);
      html += '<div class="tree-item note' + selected + '" style="padding-left:' + indent + '" data-id="' + node.id + '" data-type="note" data-todo="' + (node.is_todo ? 1 : 0) + '">';
      html += '<span class="icon note-icon">' + icon + '</span>';
      html += '<span class="label">' + escapeHtml(node.title) + '</span>';
      html += noteBadgesHtml(node);
      html += '</div>';
    }
  }
  return html;
}

function sortNotes(notes: NoteItem[], sortMode: string): NoteItem[] {
  const sorted = notes.slice();
  switch (sortMode) {
    case 'title_asc': sorted.sort((a, b) => (a.title || '').localeCompare(b.title || '')); break;
    case 'title_desc': sorted.sort((a, b) => (b.title || '').localeCompare(a.title || '')); break;
    case 'updated_asc': sorted.sort((a, b) => (a.user_updated_time || 0) - (b.user_updated_time || 0)); break;
    case 'manual':
      sorted.sort((a, b) => {
        const oa = a.order || 0;
        const ob = b.order || 0;
        if (oa !== ob) return ob - oa;
        return (b.user_updated_time || 0) - (a.user_updated_time || 0);
      });
      break;
    default: sorted.sort((a, b) => (b.user_updated_time || 0) - (a.user_updated_time || 0)); break;
  }
  return sorted;
}

/* ======================== Plugin ======================== */
joplin.plugins.register({
  onStart: async function () {
    const locale = (await joplin.settings.globalValue('locale')) || 'en_US';
    const t = getI18n(locale);
    sharedBadgeTitle = (t as any).sharedBadge || sharedBadgeTitle;
    sharedFolderTitle = (t as any).sharedFolder || sharedFolderTitle;

    const panel = await joplin.views.panels.create('notesInListPanel');
    await joplin.views.panels.addScript(panel, 'webview/panel.css');
    await joplin.views.panels.addScript(panel, 'webview/panel.js');
    await joplin.views.panels.setHtml(panel, '<div id="notes-in-list-root"><p style="padding:12px;">' + t.loading + '</p></div>');
    await joplin.views.panels.show(panel, true);

    // #42: without this the only way to reclaim the space was to disable the
    // plugin and restart Joplin. Registering it as a command (rather than
    // wiring the button directly) also puts it in Joplin's keyboard shortcut
    // screen and the command palette for free.
    await joplin.commands.register({
      name: 'toggleExplorerPanel',
      label: t.cToggle,
      // Joplin bundles Font Awesome 5.15.4, NOT 6. An icon that only exists
      // in FA6 (fa-folder-tree was the first attempt) renders as a blank button
      // with no error anywhere - verified against the installed app.asar.
      // Three tokens on purpose: Joplin treats an iconName as Font Awesome
      // only when it is exactly two, so this renders a <span> carrying all
      // three classes. chrome.css masks our own mark over it, and if that
      // file never loads the fa-sitemap glyph still shows - an unknown class
      // alone would give a blank button, which is what FA6's fa-folder-tree
      // did here.
      iconName: 'fas fa-sitemap jop-explorer-icon',
      execute: async () => {
        const visible = await joplin.views.panels.visible(panel);
        await joplin.views.panels.show(panel, !visible);
      },
    });
    await joplin.views.toolbarButtons.create('explorerPanelButton', 'toggleExplorerPanel', 'noteToolbar');
    await joplin.views.menuItems.create('explorerPanelMenuItem', 'toggleExplorerPanel', 'view' as any);
    // Also reachable from the smart folder section's right-click menu; the
    // Tools menu entry is the discoverable path the settings text points to.
    await joplin.commands.register({
      name: 'explorerManageSmartFolders',
      label: t.smartManage,
      execute: async () => { await manageSmartFolders(); },
    });
    await joplin.views.menuItems.create('explorerManageSmartMenuItem', 'explorerManageSmartFolders', 'tools' as any);

    // Paints the plugin's own mark on that button. Guarded: joplin.window
    // arrived long after this plugin's app_min_version (2.6.0), and the path
    // must be absolute - loadChromeCssFile does no resolution of its own.
    try {
      const pluginDir = await joplin.plugins.installationDir();
      await (joplin as any).window.loadChromeCssFile(pluginDir + '/webview/chrome.css');
    } catch (err) {
      console.info('Joplin Explorer: custom toolbar icon unavailable, falling back to the Font Awesome glyph', err);
    }

    // Register settings for pinned items persistence
    try {
      await joplin.settings.registerSection('joplinExplorer', { label: 'Joplin Explorer', iconName: 'fas fa-columns' });
      await joplin.settings.registerSettings({
        'pinnedItems': {
          section: 'joplinExplorer',
          type: 2, // SettingItemType.String = 2
          value: '{"notes":[],"folders":[]}',
          public: false,
          label: 'Pinned Items (JSON)',
        },
        'folderOrder': {
          section: 'joplinExplorer',
          type: 2, // SettingItemType.String = 2
          value: '{}',
          public: false,
          label: 'Folder Manual Order (JSON)',
        },
        'noteSortMode': {
          section: 'joplinExplorer',
          type: 2, // SettingItemType.String = 2
          value: 'updated_desc',
          public: false,
          label: 'Note Sort Mode',
        },
        'uiState': {
          section: 'joplinExplorer',
          type: 2, // SettingItemType.String = 2
          value: '{}',
          public: false,
          label: 'UI State (JSON)',
        },
        // Public settings: labels/descriptions localized at registration
        // time from the app locale (fresh strings need an app restart to
        // show, matching Joplin's own language-switch behavior).
        'showTagsSection': {
          section: 'joplinExplorer',
          type: 3, // SettingItemType.Bool = 3
          value: true,
          public: true,
          label: t.sShowTags,
          description: t.sShowTagsDesc,
        },
        'stackSectionHeaders': {
          section: 'joplinExplorer',
          type: 3, // SettingItemType.Bool = 3
          value: true,
          public: true,
          label: t.sStackHeaders,
          description: t.sStackHeadersDesc,
        },
        'tagNestSeparator': {
          section: 'joplinExplorer',
          type: 2, // SettingItemType.String = 2
          value: '',
          public: true,
          label: t.sTagNestSep,
          description: t.sTagNestSepDesc,
        },
        'autoRefresh': {
          section: 'joplinExplorer',
          type: 3, // SettingItemType.Bool = 3
          value: true,
          public: true,
          label: t.sAutoRefresh,
          description: t.sAutoRefreshDesc,
        },
        'restoreUiState': {
          section: 'joplinExplorer',
          type: 3, // SettingItemType.Bool = 3
          value: true,
          public: true,
          label: t.sRestoreUi,
          description: t.sRestoreUiDesc,
        },
        'showSmartFolders': {
          section: 'joplinExplorer',
          type: 3, // SettingItemType.Bool = 3
          value: true,
          public: true,
          label: t.sShowSmart,
          description: t.sShowSmartDesc,
        },
        // Raw storage for the manager dialog (Tools > Manage smart folders).
        // Kept editable under Advanced for pasting a whole list at once.
        'smartFolderRules': {
          section: 'joplinExplorer',
          type: 2, // SettingItemType.String = 2
          value: '',
          public: true,
          advanced: true,
          label: t.sSmartRules,
          description: t.sSmartRulesDesc,
        },
        'smartFolderLimit': {
          section: 'joplinExplorer',
          type: 1, // SettingItemType.Int = 1
          value: 5,
          minimum: 1,
          maximum: 50,
          public: true,
          label: t.sSmartLimit,
          description: t.sSmartLimitDesc,
        },
        'hoverPreview': {
          section: 'joplinExplorer',
          type: 3, // SettingItemType.Bool = 3
          value: true,
          public: true,
          label: t.sHoverPreview,
          description: t.sHoverPreviewDesc,
        },
        'hoverPreviewLength': {
          section: 'joplinExplorer',
          type: 1, // SettingItemType.Int = 1
          value: 200,
          minimum: 50,
          maximum: 1000,
          public: true,
          label: t.sHoverPreviewLen,
        },
        // #57: the card can only be drawn inside this panel (a plugin view
        // cannot float over the editor), so "beside the list" is not
        // possible; a longer delay and a docked position are.
        'hoverPreviewDelay': {
          section: 'joplinExplorer',
          type: 1, // SettingItemType.Int = 1
          value: 450,
          minimum: 100,
          maximum: 3000,
          step: 50,
          public: true,
          label: t.sHoverDelay,
          description: t.sHoverDelayDesc,
        },
        'hoverPreviewPosition': {
          section: 'joplinExplorer',
          type: 2, // SettingItemType.String = 2
          value: 'row',
          isEnum: true,
          options: {
            row: t.sHoverPosRow,
            bottom: t.sHoverPosBottom,
          },
          public: true,
          label: t.sHoverPos,
          description: t.sHoverPosDesc,
        },
        'toggleArrowPosition': {
          section: 'joplinExplorer',
          type: 2, // SettingItemType.String = 2
          value: 'right',
          isEnum: true,
          options: {
            right: t.sArrowRight,
            left: t.sArrowLeft,
          },
          public: true,
          label: t.sArrowPos,
          description: t.sArrowPosDesc,
        },
        'expandAllMode': {
          section: 'joplinExplorer',
          type: 2, // SettingItemType.String = 2
          value: 'restore',
          isEnum: true,
          options: {
            restore: t.sExpandRestore,
            skeleton: t.sExpandSkeleton,
            all: t.sExpandAllOpt,
            collapseOnly: t.sExpandCollapseOnly,
          },
          public: true,
          label: t.sExpandMode,
          description: t.sExpandModeDesc,
        },
        'folderSortMode': {
          section: 'joplinExplorer',
          type: 2, // SettingItemType.String = 2
          value: 'manual',
          isEnum: true,
          options: {
            manual: t.sFolderSortManual,
            joplin: t.sFolderSortJoplin,
            title_asc: t.sFolderSortTitleAsc,
            title_desc: t.sFolderSortTitleDesc,
            created_desc: t.sFolderSortCreatedDesc,
            created_asc: t.sFolderSortCreatedAsc,
          },
          public: true,
          label: t.sFolderSort,
          description: t.sFolderSortDesc,
        },
        'collapseAllScope': {
          section: 'joplinExplorer',
          type: 2, // SettingItemType.String = 2
          value: 'notebooksOnly',
          isEnum: true,
          options: {
            notebooksOnly: t.sScopeNotebooks,
            allSections: t.sScopeAll,
          },
          public: true,
          label: t.sCollapseScope,
          description: t.sCollapseScopeDesc,
        },
        'sectionOrder': {
          section: 'joplinExplorer',
          type: 2, // SettingItemType.String = 2
          value: 'pinned,smart,tree,tags,trash,conflicts',
          public: true,
          label: t.sSectionOrder,
          description: t.sSectionOrderDesc,
        },
        'sectionSpacing': {
          section: 'joplinExplorer',
          type: 1, // SettingItemType.Int = 1
          value: 5,
          minimum: 0,
          maximum: 30,
          public: true,
          label: t.sSectionGap,
          description: t.sSectionGapDesc,
        },
        'rowFontSize': {
          section: 'joplinExplorer',
          type: 1, // SettingItemType.Int = 1
          value: 13,
          minimum: 9,
          maximum: 18,
          public: true,
          advanced: true,
          label: t.sRowFont,
          description: t.sRowFontDesc,
        },
        'rowHeight': {
          section: 'joplinExplorer',
          type: 1, // SettingItemType.Int = 1
          value: 24,
          minimum: 16,
          maximum: 40,
          public: true,
          advanced: true,
          label: t.sRowHeight,
          description: t.sRowHeightDesc,
        },
        // #54: tree indents for narrow screens.
        'indentBase': {
          section: 'joplinExplorer',
          type: 1, // SettingItemType.Int = 1
          value: 26,
          minimum: 0,
          maximum: 60,
          public: true,
          advanced: true,
          label: t.sIndentBase,
          description: t.sIndentBaseDesc,
        },
        'indentStep': {
          section: 'joplinExplorer',
          type: 1, // SettingItemType.Int = 1
          value: 18,
          minimum: 4,
          maximum: 40,
          public: true,
          advanced: true,
          label: t.sIndentStep,
          description: t.sIndentStepDesc,
        },
        'noteIcon': {
          section: 'joplinExplorer',
          type: 2, // SettingItemType.String = 2
          value: '📄',
          public: true,
          label: t.sNoteIcon,
          description: t.sNoteIconDesc,
        },
        // #55: long note / notebook names wrap instead of ending in "...".
        'wrapNames': {
          section: 'joplinExplorer',
          type: 3, // SettingItemType.Bool = 3
          value: false,
          public: true,
          label: t.sWrapNames,
          description: t.sWrapNamesDesc,
        },
        // #56: the sync button is the only thing in the bottom bar; hiding it
        // drops the bar. Sync itself is untouched (auto sync, Tools menu,
        // Ctrl/Cmd+S). Joplin's userchrome.css cannot reach plugin panels.
        'showSyncButton': {
          section: 'joplinExplorer',
          type: 3, // SettingItemType.Bool = 3
          value: true,
          public: true,
          label: t.sShowSync,
          description: t.sShowSyncDesc,
        },
        'showFolderToggles': {
          section: 'joplinExplorer',
          type: 3, // SettingItemType.Bool = 3
          value: true,
          public: true,
          label: t.sShowToggles,
          description: t.sShowTogglesDesc,
        },
        'openFolderIcon': {
          section: 'joplinExplorer',
          type: 2, // SettingItemType.String = 2
          value: '\uD83D\uDCC2',
          public: true,
          label: t.sOpenFolderIcon,
          description: t.sOpenFolderIconDesc,
        },
        'closedFolderIcon': {
          section: 'joplinExplorer',
          type: 2, // SettingItemType.String = 2
          value: '\uD83D\uDCC1',
          public: true,
          label: t.sClosedFolderIcon,
          description: t.sClosedFolderIconDesc,
        },
        'openPinnedIcon': {
          section: 'joplinExplorer',
          type: 2, // SettingItemType.String = 2
          value: '\uD83D\uDCCC',
          public: true,
          label: t.sOpenPinnedIcon,
          description: t.sOpenPinnedIconDesc,
        },
        'closedPinnedIcon': {
          section: 'joplinExplorer',
          type: 2, // SettingItemType.String = 2
          value: '\uD83D\uDCCC',
          public: true,
          label: t.sClosedPinnedIcon,
          description: t.sClosedPinnedIconDesc,
        },
      });
    } catch (err) {
      console.error('Joplin Explorer: failed to register settings', err);
    }

    // Load the configurable plain-note glyph now that its setting exists (#20).
    async function loadNoteIcon(): Promise<void> {
      try {
        const v = String((await joplin.settings.value('noteIcon')) || '').trim();
        noteIconGlyph = v || '📄';
      } catch (_) { /* keep default */ }
    }
    await loadNoteIcon();

    // Native dialogs
    const inputDialog = await joplin.views.dialogs.create('explorerInputDialog');
    const confirmDialog = await joplin.views.dialogs.create('explorerConfirmDialog');
    const infoDialog = await joplin.views.dialogs.create('explorerInfoDialog');
    // Smart folder manager (#43): Joplin's settings screen has no list or
    // multi-line input, so the rules string is edited as a list here.
    const smartDialog = await joplin.views.dialogs.create('explorerSmartDialog');
    await joplin.views.dialogs.addScript(smartDialog, 'webview/smart-dialog.css');
    await joplin.views.dialogs.addScript(smartDialog, 'webview/smart-dialog.js');
    // Live match counts for the rows, capped at 100 like the tree's badges.
    await joplin.views.panels.onMessage(smartDialog, async (msg: any) => {
      if (!msg || msg.name !== 'smartCount') return null;
      try {
        return await countSearch(String(msg.query || ''));
      } catch (err) {
        return { error: String((err && (err as any).message) || err) };
      }
    });

    async function showNativeConfirm(message: string): Promise<boolean> {
      await joplin.views.dialogs.setHtml(confirmDialog,
        '<div style="padding:10px;box-sizing:border-box;width:340px;max-width:100%;">'
        + '<div style="font-size:13px;line-height:1.6;white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;">' + escapeHtml(message) + '</div>'
        + '</div>'
      );
      await joplin.views.dialogs.setButtons(confirmDialog, [
        { id: 'ok', title: 'OK' },
        { id: 'cancel', title: t.cancel || 'Cancel' },
      ]);
      const result = await joplin.views.dialogs.open(confirmDialog);
      return result.id === 'ok';
    }

    // Three-way choice used when restoring a note whose notebook is also
    // trashed. Returns the clicked button id ('both' | 'noteOnly' | 'cancel').
    async function showRestoreChoice(message: string, bothLabel: string, noteOnlyLabel: string): Promise<string> {
      await joplin.views.dialogs.setHtml(confirmDialog,
        '<div style="padding:10px;box-sizing:border-box;width:360px;max-width:100%;"><div style="font-size:13px;line-height:1.6;white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;">' + escapeHtml(message) + '</div></div>'
      );
      await joplin.views.dialogs.setButtons(confirmDialog, [
        { id: 'both', title: bothLabel },
        { id: 'noteOnly', title: noteOnlyLabel },
        { id: 'cancel', title: t.cancel || 'Cancel' },
      ]);
      const result = await joplin.views.dialogs.open(confirmDialog);
      return result.id;
    }

    async function showNativeInfo(title: string, body: string): Promise<void> {
      await joplin.views.dialogs.setHtml(infoDialog,
        '<div style="padding:10px;min-width:320px;">'
        + '<div style="font-size:14px;font-weight:bold;margin-bottom:10px;">' + escapeHtml(title) + '</div>'
        + '<div style="font-size:12px;line-height:1.8;white-space:pre-wrap;">' + escapeHtml(body) + '</div>'
        + '</div>'
      );
      await joplin.views.dialogs.setButtons(infoDialog, [
        { id: 'ok', title: 'OK' },
      ]);
      await joplin.views.dialogs.open(infoDialog);
    }

    async function showNativeInput(label: string, defaultValue: string): Promise<string | null> {
      await joplin.views.dialogs.setHtml(inputDialog,
        '<div style="padding:10px;box-sizing:border-box;width:360px;max-width:100%;">'
        + '<div style="margin-bottom:8px;font-size:13px;word-break:break-word;overflow-wrap:anywhere;">' + escapeHtml(label) + '</div>'
        + '<form name="inputForm">'
        + '<input name="value" type="text" autofocus value="' + escapeHtml(defaultValue || '') + '" '
        + 'style="width:100%;box-sizing:border-box;padding:6px 8px;font-size:13px;" />'
        + '</form>'
        + '<script>setTimeout(function(){var i=document.querySelector(\'input[name=value]\');if(i){i.focus();i.select();}},30);</script>'
        + '</div>'
      );
      await joplin.views.dialogs.setButtons(inputDialog, [
        { id: 'ok', title: 'OK' },
        { id: 'cancel', title: t.cancel || 'Cancel' },
      ]);
      const result: any = await joplin.views.dialogs.open(inputDialog);
      if (result.id === 'ok' && result.formData && result.formData.inputForm) {
        return result.formData.inputForm.value || null;
      }
      return null;
    }

    /* ---------- smart folder rules (#43) ----------
     * The rules live in ONE string setting, "Name:query;Name:query". Rows are
     * addressed as 'rule<i>' where i indexes the raw ";" split (empty and
     * malformed segments included) - the same split refreshPanel renders from,
     * so an edit touches exactly the segment the user right-clicked and every
     * other segment keeps its original spelling and spacing. */
    function fmtName(template: string, name: string): string {
      return String(template || '').split('{name}').join(name);
    }

    async function readSmartRuleParts(): Promise<string[]> {
      const raw = String((await joplin.settings.value('smartFolderRules')) || '');
      return raw.trim() ? raw.split(';') : [];
    }

    async function writeSmartRuleParts(parts: string[]): Promise<void> {
      const kept = parts.map((p) => p.trim()).filter((p) => !!p);
      await joplin.settings.setValue('smartFolderRules', kept.join(';'));
    }

    function parseSmartRule(part: string): { name: string, query: string } | null {
      const seg = String(part || '').trim();
      const ci = seg.indexOf(':');
      if (ci <= 0) return null;
      return { name: seg.slice(0, ci).trim(), query: seg.slice(ci + 1).trim() };
    }

    // ":" ends the name and ";" ends the rule, so neither may appear where it
    // would be misread. Returns the error text, or '' when valid.
    function smartRuleError(name: string, query: string): string {
      if (!name || name.indexOf(':') >= 0 || name.indexOf(';') >= 0) return t.smartInvalidName;
      if (!query || query.indexOf(';') >= 0) return t.smartInvalidQuery;
      return '';
    }

    // "Save as smart folder" from the search bar. Re-saving under an existing
    // name replaces that rule's query in place (after a confirm), which is the
    // round trip for "open in search bar, fix the query, save".
    async function saveSearchAsSmartFolder(query: string, defaultName: string): Promise<void> {
      query = String(query || '').trim();
      const name = ((await showNativeInput(t.smartSaveName, defaultName || '')) || '').trim();
      if (!name) return;
      const err = smartRuleError(name, query);
      if (err) { await showNativeInfo(t.smartInvalidTitle, err); return; }
      const parts = await readSmartRuleParts();
      const existing = parts.findIndex((p) => { const r = parseSmartRule(p); return !!r && r.name === name; });
      if (existing >= 0) {
        if (!(await showNativeConfirm(fmtName(t.smartConfirmReplace, name)))) return;
        parts[existing] = name + ':' + query;
      } else {
        parts.push(name + ':' + query);
      }
      await joplin.settings.setValue('showSmartFolders', true);
      smartCollapsed = false;
      await writeSmartRuleParts(parts);
      await refreshPanel();
    }

    async function countSearch(query: string): Promise<{ count: number, more: boolean }> {
      let count = 0;
      let page = 1;
      let more = true;
      while (more && count <= 100) {
        const r = await joplin.data.get(['search'], { query, fields: ['id'], page, limit: 100 });
        count += (r.items || []).length;
        more = r.has_more;
        page++;
      }
      return { count: Math.min(count, 100), more: count > 100 };
    }

    // Open the manager. On OK the rows are validated as a whole; if anything
    // is wrong the dialog reopens with the user's edits and the problems
    // listed, instead of saving half a list or silently dropping rows.
    async function manageSmartFolders(): Promise<void> {
      let rows: { name: string, query: string }[] = (await readSmartRuleParts())
        .filter((p) => p.trim())
        .map((p) => parseSmartRule(p) || { name: '', query: p.trim() });
      let error = '';
      const strings: any = {};
      for (const k of ['smartColName', 'smartColQuery', 'smartMoveUp', 'smartMoveDown', 'smartRemove',
        'smartEmptyList', 'smartCountTip', 'smartInvalidName', 'smartInvalidQuery']) strings[k] = t[k];
      for (;;) {
        await joplin.views.dialogs.setHtml(smartDialog,
          '<form name="smartForm"><div id="smart-dialog" data-rules="' + escapeHtml(JSON.stringify(rows)) + '" data-i18n="' + escapeHtml(JSON.stringify(strings)) + '">'
          + '<div class="sd-title">' + escapeHtml(String(t.smartManage).replace(/(\.\.\.|…)$/, '')) + '</div>'
          + '<div class="sd-hint">' + escapeHtml(t.smartManageHint) + '</div>'
          + (error ? '<div class="sd-error">' + escapeHtml(error) + '</div>' : '')
          + '<div class="sd-head"><span>' + escapeHtml(t.smartColName) + '</span><span>' + escapeHtml(t.smartColQuery) + '</span><span></span><span></span><span></span><span></span></div>'
          + '<div class="sd-list"></div>'
          + '<button type="button" class="sd-add">+ ' + escapeHtml(t.smartAdd) + '</button>'
          + '<input type="hidden" id="smart-rules-json" name="rules" value="' + escapeHtml(JSON.stringify(rows)) + '" />'
          + '</div></form>');
        await joplin.views.dialogs.setButtons(smartDialog, [
          { id: 'ok', title: 'OK' },
          { id: 'cancel', title: t.cancel || 'Cancel' },
        ]);
        const result: any = await joplin.views.dialogs.open(smartDialog);
        if (result.id !== 'ok') return;
        let submitted: any[] = [];
        try { submitted = JSON.parse((result.formData && result.formData.smartForm && result.formData.smartForm.rules) || '[]'); } catch (_) { return; }
        rows = (Array.isArray(submitted) ? submitted : [])
          .map((r: any) => ({ name: String((r && r.name) || '').trim(), query: String((r && r.query) || '').trim() }))
          .filter((r) => r.name || r.query);
        const problems: string[] = [];
        const seen: { [n: string]: boolean } = {};
        rows.forEach((r, i) => {
          const err = smartRuleError(r.name, r.query);
          if (err) problems.push(fmtName(t.smartRowError, String(i + 1)).split('{err}').join(err));
          else if (seen[r.name]) problems.push(fmtName(t.smartDupName, r.name));
          seen[r.name] = true;
        });
        if (problems.length) { error = problems.join('\n'); continue; }
        await writeSmartRuleParts(rows.map((r) => r.name + ':' + r.query));
        if (rows.length) { await joplin.settings.setValue('showSmartFolders', true); smartCollapsed = false; }
        await refreshPanel();
        return;
      }
    }

    let selectedNoteId = '';
    let collapsedFolders: { [id: string]: boolean } = {};
    let currentSort = 'updated_desc';
    // Restore the last sort mode - it used to reset to updated_desc on restart.
    try {
      const savedSort = String((await joplin.settings.value('noteSortMode')) || '');
      if (['updated_desc', 'updated_asc', 'title_asc', 'title_desc', 'manual'].indexOf(savedSort) >= 0) currentSort = savedSort;
    } catch (_) { /* keep default */ }
    let allFoldersCache: FolderItem[] = [];
    let folderById: { [id: string]: FolderItem } = {};
    let allNotesCache: NoteItem[] = [];
    let pinnedItems: { id: string, type: string }[] = [];
    let pinnedCollapsed = false;
    let tagsCollapsed = false;
    let trashCollapsed = true;
    let conflictsCollapsed = false;
    let smartCollapsed = false;
    let treeCollapsed = false;
    // Folders we've rendered at least once. Unseen folders default to
    // collapsed; when this set is missing from saved state (upgrade), the
    // first refresh grandfathers everything without collapsing.
    let seenFolders: { [id: string]: boolean } = {};
    let seedSeenFolders = true;
    // Folder-collapse state captured when the user hits Collapse All, so
    // Expand All (mode: restore) can bring the tree back - survives webview
    // re-renders because it lives here and rides the root dataset.
    let collapseSnapshot: string[] | null = null;
    let allTagsCache: { id: string, title: string, count: string, noteIds?: string[] }[] = [];
    // Folder manual order lives in a plugin setting, NOT the Joplin `folders`
    // table: older Joplin builds have no `order` column on folders (querying it
    // throws "no such column: order"). Map is folderId -> order (higher = top).
    let folderOrder: { [id: string]: number } = {};
    let isFirstLoad = true;
    // Collapse states used to reset on every app start - restore them,
    // unless the user prefers a fully collapsed start.
    let uiStateLoaded = false;
    // Non-restored default: tags section starts collapsed. (Visibility of
    // the section is a separate concern - the showTagsSection setting.)
    tagsCollapsed = true;
    if ((await joplin.settings.value('restoreUiState')) !== false) {
      try {
        const uiRaw = String((await joplin.settings.value('uiState')) || '{}');
        const ui = JSON.parse(uiRaw);
        if (ui && typeof ui === 'object') {
          if (ui.collapsedFolders && typeof ui.collapsedFolders === 'object' && !Array.isArray(ui.collapsedFolders)) {
            collapsedFolders = ui.collapsedFolders;
            uiStateLoaded = true;
          }
          if (typeof ui.tagsCollapsed === 'boolean') tagsCollapsed = ui.tagsCollapsed;
          if (typeof ui.pinnedCollapsed === 'boolean') pinnedCollapsed = ui.pinnedCollapsed;
          if (typeof ui.trashCollapsed === 'boolean') trashCollapsed = ui.trashCollapsed;
          if (typeof ui.conflictsCollapsed === 'boolean') conflictsCollapsed = ui.conflictsCollapsed;
          if (typeof ui.smartCollapsed === 'boolean') smartCollapsed = ui.smartCollapsed;
          if (typeof ui.treeCollapsed === 'boolean') treeCollapsed = ui.treeCollapsed;
          if (ui.seenFolders && typeof ui.seenFolders === 'object' && !Array.isArray(ui.seenFolders)) {
            seenFolders = ui.seenFolders;
            seedSeenFolders = false;
          }
          // Expand-All "restore" snapshot survives app restarts too -
          // without this, restarting after a Collapse All left only the
          // skeleton-expand fallback.
          if (Array.isArray(ui.collapseSnapshot)) collapseSnapshot = ui.collapseSnapshot.map(String);
        }
      } catch (_) { /* defaults */ }
    }
    let uiStateTimer: any = null;
    function saveUiState(): void {
      if (uiStateTimer) clearTimeout(uiStateTimer);
      uiStateTimer = setTimeout(async () => {
        uiStateTimer = null;
        try {
          await joplin.settings.setValue('uiState', JSON.stringify({ collapsedFolders, tagsCollapsed, pinnedCollapsed, trashCollapsed, conflictsCollapsed, smartCollapsed, treeCollapsed, seenFolders, collapseSnapshot }));
        } catch (err) {
          console.error('Joplin Explorer: failed to save UI state', err);
        }
      }, 500);
    }
    const pluginDataDir = await joplin.plugins.dataDir();
    let refreshTimer: any = null;

    function scheduleRefreshPanel(delay = 600): void {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(async () => {
        refreshTimer = null;
        await refreshPanel();
      }, delay);
    }

    let noteChangeTimer: any = null;
    let pendingNoteChangeIds: { [id: string]: boolean } = {};

    function scheduleNoteUpdate(noteId: string): void {
      pendingNoteChangeIds[noteId] = true;
      if (noteChangeTimer) clearTimeout(noteChangeTimer);
      noteChangeTimer = setTimeout(async () => {
        noteChangeTimer = null;
        const ids = Object.keys(pendingNoteChangeIds);
        pendingNoteChangeIds = {};
        for (const id of ids) await updateNoteInPanel(id);
      }, 600);
    }

    async function loadPinned(): Promise<void> {
      try {
        const raw = await joplin.settings.value('pinnedItems');
        if (!raw) return;
        const parsed = JSON.parse(raw);
        // Migrate old format {notes:[], folders:[]} to new [{id, type}]
        if (parsed && !Array.isArray(parsed) && parsed.notes && parsed.folders) {
          pinnedItems = [];
          for (const fid of parsed.folders) pinnedItems.push({ id: fid, type: 'folder' });
          for (const nid of parsed.notes) pinnedItems.push({ id: nid, type: 'note' });
          await savePinned();
        } else if (Array.isArray(parsed)) {
          pinnedItems = parsed;
        }
      } catch (_) {
        pinnedItems = [];
      }
    }

    async function savePinned(): Promise<void> {
      try {
        await joplin.settings.setValue('pinnedItems', JSON.stringify(pinnedItems));
      } catch (err) {
        console.error('Joplin Explorer: failed to save pinned items', err);
      }
    }

    async function loadFolderOrder(): Promise<void> {
      try {
        const raw = await joplin.settings.value('folderOrder');
        const parsed = raw ? JSON.parse(raw) : {};
        folderOrder = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
      } catch (_) {
        folderOrder = {};
      }
    }

    async function saveFolderOrder(): Promise<void> {
      try {
        await joplin.settings.setValue('folderOrder', JSON.stringify(folderOrder));
      } catch (err) {
        console.error('Joplin Explorer: failed to save folder order', err);
      }
    }

    function expandToFolder(folderId: string): void {
      let parentId: string | null = folderId;
      while (parentId) {
        delete collapsedFolders[parentId];
        const found: FolderItem | undefined = folderById[parentId];
        parentId = found ? found.parent_id : null;
      }
    }

    // After opening the native "New notebook" dialog (#16): openFolderDialog
    // returns immediately, so poll the folder count briefly and refresh the
    // moment a notebook is added. Cancel = no change = quiet timeout (the 5s
    // signature poll still covers anything after the window). New folders are
    // pre-seeded seen+expanded so they don't appear collapsed.
    async function watchNewFolder(): Promise<void> {
      let before = -1;
      try { before = (await getAllFolders()).length; } catch (_) { return; }
      void (async () => {
        for (let i = 0; i < 240; i++) {
          await new Promise((res) => setTimeout(res, 500));
          try {
            const now = await getAllFolders();
            if (now.length > before) {
              const known = new Set(Object.keys(folderById));
              for (const f of now) {
                if (!known.has(f.id)) { seenFolders[f.id] = true; if (f.parent_id) delete collapsedFolders[f.parent_id]; }
              }
              saveUiState();
              scheduleRefreshPanel(100);
              return;
            }
          } catch (_) { return; }
        }
      })();
    }

    // Note Tabs (joplin.plugin.note.tabs) is a separate plugin; only offer
    // "Pin to Note Tabs" when it is actually installed and enabled. Joplin
    // records every installed plugin's state in plugins.states, which is not a
    // secure setting, so globalValue can read it. Read on every render: it is
    // cheap, and installing or disabling a plugin needs a restart anyway.
    async function noteTabsAvailable(): Promise<boolean> {
      try {
        let states: any = await joplin.settings.globalValue('plugins.states');
        if (typeof states === 'string') states = JSON.parse(states);
        const st = states && states['joplin.plugin.note.tabs'];
        return !!st && st.enabled !== false && !st.deleted;
      } catch (_) {
        return false;
      }
    }

    // #51: Joplin's notebook sort lives in its View menu, whose changes fire
    // no plugin event - so in 'joplin' mode it is re-read every render and
    // polled while that mode is active.
    let folderSortMode = 'manual';
    let joplinFolderSort: JoplinFolderSort = { field: 'title', reverse: false };
    async function readJoplinFolderSort(): Promise<JoplinFolderSort> {
      try {
        return {
          field: String((await joplin.settings.globalValue('folders.sortOrder.field')) || 'title'),
          reverse: !!(await joplin.settings.globalValue('folders.sortOrder.reverse')),
        };
      } catch (_) {
        return { field: 'title', reverse: false };
      }
    }
    setInterval(async () => {
      if (folderSortMode !== 'joplin') return;
      const now = await readJoplinFolderSort();
      if (now.field !== joplinFolderSort.field || now.reverse !== joplinFolderSort.reverse) scheduleRefreshPanel(100);
    }, 2000);

    // After a share / leave / publish action: poll that folder's share_id
    // (every 2 s, up to 2 min) and refresh once it changes or the folder is
    // gone. One watcher at a time; a new action replaces it.
    let shareWatchTimer: any = null;
    async function folderShareState(id: string): Promise<string> {
      try {
        const f = await joplin.data.get(['folders', id], { fields: ['share_id', 'deleted_time'] });
        return f ? String(f.share_id || '') + '|' + String(f.deleted_time || 0) : 'gone';
      } catch (_) { return 'gone'; }
    }
    function watchFolderShare(id: string): void {
      if (shareWatchTimer) clearInterval(shareWatchTimer);
      let ticks = 0;
      let initial: string | null = null;
      folderShareState(id).then((s) => { initial = s; });
      shareWatchTimer = setInterval(async () => {
        ticks++;
        const now = await folderShareState(id);
        if ((initial !== null && now !== initial) || ticks >= 60) {
          clearInterval(shareWatchTimer);
          shareWatchTimer = null;
          if (ticks < 60) scheduleRefreshPanel(100);
        }
      }, 2000);
    }

    async function refreshPanel(): Promise<void> {
      try {
        const folders = await getAllFolders();
        // Attach manual order from our own setting (Joplin folders have no
        // `order` column). Prune orders for folders that no longer exist.
        await loadFolderOrder();
        let orderPruned = false;
        const liveFolderIds = new Set(folders.map((f) => f.id));
        for (const id of Object.keys(folderOrder)) {
          if (!liveFolderIds.has(id)) { delete folderOrder[id]; orderPruned = true; }
        }
        if (orderPruned) await saveFolderOrder();
        for (const f of folders) f.order = folderOrder[f.id] || 0;
        allFoldersCache = folders;
        folderById = {};
        for (const f of folders) folderById[f.id] = f;

        // First-time-seen folders start collapsed (absence in the collapse
        // map would otherwise mean "expanded"). Prune vanished ids too.
        let seenChanged = false;
        for (const f of folders) {
          if (!seenFolders[f.id]) {
            seenFolders[f.id] = true;
            if (!seedSeenFolders) collapsedFolders[f.id] = true;
            seenChanged = true;
          }
        }
        if (seedSeenFolders) { seedSeenFolders = false; seenChanged = true; }
        if (seenChanged) saveUiState();

        if (isFirstLoad) {
          if (!uiStateLoaded) {
            for (const f of folders) collapsedFolders[f.id] = true;
          }
          const currentNote = await joplin.workspace.selectedNote();
          if (currentNote) {
            selectedNoteId = currentNote.id;
            expandToFolder(currentNote.parent_id);
          }
          isFirstLoad = false;
        }

        const fetchedNotes = await getAllNotes();
        const notesByFolder: { [id: string]: NoteItem[] } = {};
        for (const f of folders) notesByFolder[f.id] = [];
        const conflictNotes: NoteItem[] = [];
        for (const n of fetchedNotes) {
          if (n.is_conflict) conflictNotes.push(n);
          else if (notesByFolder[n.parent_id]) notesByFolder[n.parent_id].push(n);
        }
        for (const fid of Object.keys(notesByFolder)) {
          notesByFolder[fid] = sortNotes(notesByFolder[fid], currentSort);
        }

        // Notes cache for local substring search (only notes in known folders)
        const allNotes: NoteItem[] = [];
        for (const fid of Object.keys(notesByFolder)) {
          for (const n of notesByFolder[fid]) allNotes.push(n);
        }
        allNotesCache = allNotes;

        const showFolderToggles = await joplin.settings.value('showFolderToggles');
        const openFolderIconSetting = await joplin.settings.value('openFolderIcon');
        const closedFolderIconSetting = await joplin.settings.value('closedFolderIcon');
        const openPinnedIconSetting = await joplin.settings.value('openPinnedIcon');
        const closedPinnedIconSetting = await joplin.settings.value('closedPinnedIcon');
        const openFolderIcon = await resolveIconSettingCached(openFolderIconSetting, '\uD83D\uDCC2', 'openFolderIcon', pluginDataDir);
        const closedFolderIcon = await resolveIconSettingCached(closedFolderIconSetting, '\uD83D\uDCC1', 'closedFolderIcon', pluginDataDir);
        const openPinnedIcon = await resolveIconSettingCached(openPinnedIconSetting, '\uD83D\uDCCC', 'openPinnedIcon', pluginDataDir);
        const closedPinnedIcon = await resolveIconSettingCached(closedPinnedIconSetting, '\uD83D\uDCCC', 'closedPinnedIcon', pluginDataDir);
        const showToggleArrows = showFolderToggles !== false;
        folderSortMode = String((await joplin.settings.value('folderSortMode')) || 'manual');
        if (folderSortMode === 'joplin') joplinFolderSort = await readJoplinFolderSort();
        shareContext = await readShareContext();
        const tree = buildTree(folders, notesByFolder, rankFolders(folders, fetchedNotes, folderSortMode, joplinFolderSort));
        const treeHtml = renderTreeHtml(tree, selectedNoteId, collapsedFolders, 0, showToggleArrows, openFolderIcon, closedFolderIcon);

        // Tags section data: every tag, sorted by title. Notes load lazily
        // on first expand, so this is one cheap paginated query.
        const showTagsSection = (await joplin.settings.value('showTagsSection')) !== false;
        if (!showTagsSection) { allTagsCache = []; } else try {
          let tags: any[] = [];
          let tPage = 1;
          let tMore = true;
          while (tMore) {
            const tr = await joplin.data.get(['tags'], { fields: ['id', 'title'], page: tPage, limit: 100 });
            tags = tags.concat(tr.items);
            tMore = tr.has_more;
            tPage++;
          }
          tags.sort((a, b) => (a.title || '').localeCompare(b.title || ''));
          // Joplin keeps empty tags in the database but hides them in its
          // sidebar - do the same, and grab a bounded note count while at it
          // (up to 100, then "100+" - same policy as search tag counts).
          // Skipped for very large tag sets to keep refresh cheap.
          let counts: string[] = tags.map(() => '');
          // Note ids per tag, harvested from the SAME request that produces the
          // counts (it already returns ids) - needed to de-duplicate parent
          // counts in the nested view (#28) at zero extra API cost.
          let noteIdSets: string[][] = tags.map(() => []);
          if (tags.length <= 200) {
            const results = await Promise.all(tags.map((x: any) =>
              joplin.data.get(['tags', x.id, 'notes'], { fields: ['id', 'deleted_time'], limit: 100 })
                .then((r: any) => {
                  // Trashed notes ride this route too (#15) - don't count them.
                  const live = (r.items || []).filter((n: any) => !n.deleted_time);
                  return {
                    count: live.length === 0 && !r.has_more ? '0' : (r.has_more ? '100+' : String(live.length)),
                    ids: live.map((n: any) => n.id),
                  };
                })
                .catch(() => ({ count: '', ids: [] as string[] }))
            ));
            counts = results.map((r) => r.count);
            noteIdSets = results.map((r) => r.ids);
            const keep = counts.map((c) => c !== '0');
            tags = tags.filter((_x: any, i: number) => keep[i]);
            noteIdSets = noteIdSets.filter((_s, i) => keep[i]);
            counts = counts.filter((c: string) => c !== '0');
          }
          allTagsCache = tags.map((x: any, i: number) => ({ id: x.id, title: x.title || '', count: counts[i] || '', noteIds: noteIdSets[i] || [] }));
        } catch (_) { allTagsCache = []; }

        // Build pinned section
        await loadPinned();
        const folderIdSet = new Set(folders.map(f => f.id));
        const noteIdSet = new Set(allNotes.map(n => n.id));
        // Auto-clean deleted items
        const before = pinnedItems.length;
        pinnedItems = pinnedItems.filter(p =>
          p.type === 'folder' ? folderIdSet.has(p.id) : noteIdSet.has(p.id)
        );
        if (pinnedItems.length !== before) await savePinned();

        // The section renders even when EMPTY (#38): with stacked headers every
        // section is a navigation anchor, and a permanent header doubles as the
        // drag-to-pin target - retiring the injected placeholder hack (#13).
        let pinnedHtml = '';
        const pinnedCount = pinnedItems.length;
        {
          const pinnedArrow = pinnedCollapsed ? '\u25B6' : '\u25BC';
          pinnedHtml += '<div class="pinned-section-header' + (pinnedCollapsed ? ' collapsed' : '') + '" id="pinned-header">';
          if (showToggleArrows) pinnedHtml += '<span class="toggle">' + pinnedArrow + '</span>';
          pinnedHtml += renderIconHtml(openPinnedIcon, 'icon-when-open')
            + renderIconHtml(closedPinnedIcon, 'icon-when-collapsed')
            + '<span class="label">' + t.pinned + '</span>'
            + (pinnedCount ? '<span class="count">' + pinnedCount + '</span>' : '')
            + '</div>';
          pinnedHtml += '<div class="pinned-section-body' + (pinnedCollapsed ? ' collapsed' : '') + '" id="pinned-body">';
          for (const p of pinnedItems) {
            if (p.type === 'folder') {
              const folder = folderById[p.id] || null;
              if (folder) {
                const fi = getFolderIcon(folder as any, true, openFolderIcon, closedFolderIcon);
                pinnedHtml += '<div class="tree-item folder pinned-item' + folderShareClass(folder) + '" data-id="' + folder.id + '" data-type="folder"' + folderShareMenuAttr(folder) + '>';
                pinnedHtml += renderIconHtml(fi, 'folder-icon');
                pinnedHtml += '<span class="label">' + escapeHtml(folder.title) + '</span>';
                pinnedHtml += folderShareHtml(folder);
                pinnedHtml += '</div>';
              }
            } else {
              let note: NoteItem | null = null;
              for (const n of allNotes) { if (n.id === p.id) { note = n; break; } }
              if (note) {
                const selected = note.id === selectedNoteId ? ' selected' : '';
                const icon = getNoteIcon(note);
                pinnedHtml += '<div class="tree-item note pinned-item' + selected + '" data-id="' + note.id + '" data-type="note" data-todo="' + (note.is_todo ? 1 : 0) + '">';
                pinnedHtml += '<span class="icon note-icon">' + icon + '</span>';
                pinnedHtml += '<span class="label">' + escapeHtml(note.title) + '</span>';
                pinnedHtml += noteBadgesHtml(note);
                pinnedHtml += '</div>';
              }
            }
          }
          pinnedHtml += '</div>';
        }

        // Tags section: each tag is a collapsible folder row; children are
        // filled lazily by the webview via tagFolderNotes.
        // Rendered even with zero tags (#38); the whole section is hidden only
        // via the showTagsSection setting (the semantically-correct way).
        let tagsHtml = '';
        if (showTagsSection) {
          const tagsArrow = tagsCollapsed ? '\u25B6' : '\u25BC';
          tagsHtml += '<div class="tags-section-header' + (tagsCollapsed ? ' collapsed' : '') + '" id="tags-header">';
          if (showToggleArrows) tagsHtml += '<span class="toggle">' + tagsArrow + '</span>';
          tagsHtml += '<span class="icon">\uD83C\uDFF7\uFE0F</span>'
            + '<span class="label">' + t.tags + '</span>'
            + (allTagsCache.length ? '<span class="count">' + allTagsCache.length + '</span>' : '')
            + '</div>';
          tagsHtml += '<div class="tags-section-body' + (tagsCollapsed ? ' collapsed' : '') + '" id="tags-body">';
          const tagSep = String((await joplin.settings.value('tagNestSeparator')) || '');
          if (tagSep) {
            // Nested view (#28) - opt-in via the separator setting.
            tagsHtml += renderTagTreeHtml(buildTagTree(allTagsCache, tagSep), showToggleArrows,
              { both: t.tagCountBoth, sub: t.tagCountSub });
          } else {
            for (const tg of allTagsCache) {
              tagsHtml += '<div class="tree-item folder tag-folder collapsed" data-tag-id="' + tg.id + '" data-type="tag">';
              if (showToggleArrows) tagsHtml += '<span class="toggle">\u25B6</span>';
              tagsHtml += '<span class="icon">\uD83C\uDFF7\uFE0F</span>';
              tagsHtml += '<span class="label">' + escapeHtml(tg.title) + '</span>';
              if (tg.count) tagsHtml += '<span class="count">' + tg.count + '</span>';
              tagsHtml += '</div>';
              tagsHtml += '<div class="tag-children collapsed" data-tag-id="' + tg.id + '"></div>';
            }
          }
          tagsHtml += '</div>';
        }

        // Trash section: shown only when something is in the trash. One
        // limit:1 probe (deleted notes sort first with order_by deleted_time
        // DESC + include_deleted) keeps the refresh cost negligible.
        let trashHtml = '';
        try {
          // Bounded count: all deleted folders (folder list is small) plus
          // the first 100 deleted notes not inside a deleted folder ("N+"
          // when the page is still deleted at its end).
          const delFolderIds: { [id: string]: boolean } = {};
          let trashCount = 0;
          let trashMore = false;
          let tfp = 1;
          let tfMore = true;
          while (tfMore) {
            const tfr = await joplin.data.get(['folders'], { fields: ['id', 'deleted_time'], include_deleted: '1', page: tfp, limit: 100 });
            for (const tf of (tfr.items || [])) {
              if (tf.deleted_time > 0) { delFolderIds[tf.id] = true; trashCount++; }
            }
            tfMore = tfr.has_more;
            tfp++;
          }
          const tnp = await joplin.data.get(['notes'], {
            fields: ['id', 'parent_id', 'deleted_time'],
            include_deleted: '1', include_conflicts: '1', order_by: 'deleted_time', order_dir: 'DESC', limit: 100,
          });
          const tnItems = tnp.items || [];
          for (const tn of tnItems) {
            if (!tn.deleted_time) break;
            if (delFolderIds[tn.parent_id]) continue;
            trashCount++;
          }
          if (tnItems.length === 100 && tnItems[99].deleted_time > 0) trashMore = true;
          // Rendered even when EMPTY (#38) - matches Joplin's own sidebar,
          // where Trash is always present.
          {
            const trashArrow = trashCollapsed ? '\u25B6' : '\u25BC';
            trashHtml += '<div class="trash-section-header' + (trashCollapsed ? ' collapsed' : '') + '" id="trash-header">';
            if (showToggleArrows) trashHtml += '<span class="toggle">' + trashArrow + '</span>';
            trashHtml += '<span class="icon">\uD83D\uDDD1\uFE0F</span>'
              + '<span class="label">' + t.trash + '</span>'
              + ((trashCount > 0 || trashMore) ? '<span class="count">' + trashCount + (trashMore ? '+' : '') + '</span>' : '')
              + '</div>';
            trashHtml += '<div class="trash-children' + (trashCollapsed ? ' collapsed' : '') + '" id="trash-children"></div>';
          }
        } catch (_) { /* include_deleted unsupported - no trash section */ }

        // Conflicts section (#46): only while there are conflicts, like the
        // native sidebar. Rows are rendered up front - the notes are already
        // in hand from getAllNotes, so there is nothing to lazy-load.
        let conflictsHtml = '';
        if (conflictNotes.length > 0) {
          const conflictsArrow = conflictsCollapsed ? '\u25B6' : '\u25BC';
          conflictsHtml += '<div class="conflicts-section-header' + (conflictsCollapsed ? ' collapsed' : '') + '" id="conflicts-header">';
          if (showToggleArrows) conflictsHtml += '<span class="toggle">' + conflictsArrow + '</span>';
          conflictsHtml += '<span class="icon">\u26A0\uFE0F</span>'
            + '<span class="label">' + t.conflicts + '</span>'
            + '<span class="count">' + conflictNotes.length + '</span>'
            + '</div>';
          conflictsHtml += '<div class="conflict-children' + (conflictsCollapsed ? ' collapsed' : '') + '" id="conflict-children">';
          for (const n of conflictNotes.slice().sort((a, b) => b.updated_time - a.updated_time)) {
            conflictsHtml += '<div class="tree-item note" style="padding-left:' + indentCss(0, '8px') + '" data-id="' + escapeHtml(n.id) + '" data-type="note" data-conflict="1">'
              + renderIconHtml({ type: 'text', value: getNoteIcon(n) }, '')
              + '<span class="label">' + escapeHtml(n.title || '(untitled)') + '</span>'
              + '</div>';
          }
          conflictsHtml += '</div>';
        }

        // Smart folders: built-ins + user rules, results load lazily via
        // the search API when a row is expanded.
        let smartHtml = '';
        if ((await joplin.settings.value('showSmartFolders')) !== false) {
          const smartDefs: { id: string, title: string, query: string }[] = [
            { id: 'recent', title: t.smartRecent, query: 'updated:day-7' },
            { id: 'todos', title: t.smartTodos, query: 'type:todo iscompleted:0' },
          ];
          const rulesRaw = String((await joplin.settings.value('smartFolderRules')) || '').trim();
          if (rulesRaw) {
            const parts = rulesRaw.split(';');
            for (let ri = 0; ri < parts.length; ri++) {
              const seg = parts[ri].trim();
              if (!seg) continue;
              const ci = seg.indexOf(':');
              if (ci <= 0) continue;
              smartDefs.push({ id: 'rule' + ri, title: seg.slice(0, ci).trim(), query: seg.slice(ci + 1).trim() });
            }
          }
          const smartArrow = smartCollapsed ? '\u25B6' : '\u25BC';
          smartHtml += '<div class="smart-section-header' + (smartCollapsed ? ' collapsed' : '') + '" id="smart-header">';
          if (showToggleArrows) smartHtml += '<span class="toggle">' + smartArrow + '</span>';
          smartHtml += '<span class="icon">\uD83D\uDD0D</span>'
            + '<span class="label">' + t.smartFolders + '</span>'
            + '</div>';
          smartHtml += '<div class="smart-section-body' + (smartCollapsed ? ' collapsed' : '') + '" id="smart-body">';
          for (const sd of smartDefs) {
            if (!sd.title || !sd.query) continue;
            // Bounded count (also the emptiness probe): built-ins count
            // directly, custom rules through the search engine. Cap 100.
            let sdCount = 0;
            let sdMore = false;
            try {
              if (sd.id === 'recent') {
                // No badge for 'recent' - existence probe only.
                sdCount = (await fetchRecentNotes(1)).length;
              } else if (sd.id === 'todos') {
                const t101 = await fetchOpenTodos(101);
                sdCount = Math.min(t101.length, 100);
                sdMore = t101.length > 100;
              } else {
                let cp = 1;
                let cMore = true;
                while (cMore && sdCount <= 100) {
                  const cr = await joplin.data.get(['search'], { query: sd.query, fields: ['id'], page: cp, limit: 100 });
                  sdCount += (cr.items || []).length;
                  cMore = cr.has_more;
                  cp++;
                }
                if (sdCount > 100) { sdCount = 100; sdMore = true; }
              }
            } catch (_) {}
            const sdHasResults = sdCount > 0;
            smartHtml += '<div class="tree-item folder smart-folder collapsed' + (sdHasResults ? '' : ' smart-empty') + '" style="padding-left:' + indentCss(0) + '" data-smart-id="' + sd.id + '" data-query="' + escapeHtml(sd.query) + '" data-title="' + escapeHtml(sd.title) + '" data-custom="' + (sd.id.indexOf('rule') === 0 ? '1' : '0') + '" data-type="smart">'
              + '<span class="toggle">\u25B6</span>'
              + '<span class="icon">\uD83D\uDD0D</span>'
              + '<span class="label">' + escapeHtml(sd.title) + '</span>'
              + (sdHasResults && sd.id !== 'recent' ? '<span class="count">' + sdCount + (sdMore ? '+' : '') + '</span>' : '')
              + '</div>';
            if (sdHasResults) {
              smartHtml += '<div class="smart-children collapsed" data-smart-id="' + sd.id + '"></div>';
            }
          }
          smartHtml += '</div>';
        }

        const pinnedJson = escapeHtml(JSON.stringify(pinnedItems));
        const allFoldersCollapsed = folders.length > 0 && folders.every((f) => collapsedFolders[f.id] === true);
        const sortLabels: { [k: string]: string } = {
          'updated_desc': t.sortUpdatedDesc, 'updated_asc': t.sortUpdatedAsc,
          'title_asc': t.sortTitleAsc, 'title_desc': t.sortTitleDesc,
          'manual': t.sortManual,
        };

        const i18nJson = escapeHtml(JSON.stringify(t));

        const expandAllMode = String((await joplin.settings.value('expandAllMode')) || 'restore');
        const collapseScope = String((await joplin.settings.value('collapseAllScope')) || 'notebooksOnly');
        const hoverPreviewOn = (await joplin.settings.value('hoverPreview')) !== false ? '1' : '0';
        let hoverDelay = Number(await joplin.settings.value('hoverPreviewDelay'));
        if (!isFinite(hoverDelay) || hoverDelay < 100) hoverDelay = 450;
        if (hoverDelay > 3000) hoverDelay = 3000;
        const hoverPos = (await joplin.settings.value('hoverPreviewPosition')) === 'bottom' ? 'bottom' : 'row';
        const arrowPos = String((await joplin.settings.value('toggleArrowPosition')) || 'right') === 'left' ? 'left' : 'right';
        // Section order + spacing (#9): each section is one self-contained
        // HTML string, so reordering is just concatenation order. Unknown or
        // missing keys fall back to the default order.
        const sectionHtml: { [k: string]: string } = {
          pinned: pinnedHtml,
          smart: smartHtml,
          // Notebooks get a real section header like the others (#31) so it can
          // stick to the top while scrolling, and the whole section can fold.
          tree: '<div class="tree-section-header' + (treeCollapsed ? ' collapsed' : '') + '" id="tree-header">'
            + (showToggleArrows ? '<span class="toggle">' + (treeCollapsed ? '▶' : '▼') + '</span>' : '')
            + '<span class="icon">📚</span>'
            + '<span class="label">' + t.notebooksSection + '</span>'
            // Note count, not notebook count: every row below shows notes, so a
            // notebook count here reads as inconsistent (44 notebooks above a
            // row saying 270). Top-level rows now roughly sum to this.
            + '<span class="count">' + tree.reduce((sum, n) => sum + (n.type === 'folder' ? (n.total_count || n.note_count || 0) : 1), 0) + '</span>'
            + '</div>'
            + '<div id="main-tree"' + (treeCollapsed ? ' class="collapsed"' : '') + '>' + treeHtml + '</div>',
          tags: tagsHtml,
          trash: trashHtml,
          conflicts: conflictsHtml,
        };
        const orderKeys: string[] = [];
        for (let k of String((await joplin.settings.value('sectionOrder')) || '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => !!s)) {
          if (k === 'notebooks') k = 'tree'; // #34: public name; 'tree' stays as the legacy alias
          if (sectionHtml[k] !== undefined && orderKeys.indexOf(k) < 0) orderKeys.push(k);
        }
        for (const k of ['pinned', 'smart', 'tree', 'tags', 'trash', 'conflicts']) {
          if (orderKeys.indexOf(k) < 0) orderKeys.push(k);
        }
        const sectionsJoined = orderKeys.map((k) => sectionHtml[k]).join('');
        let secGap = Number(await joplin.settings.value('sectionSpacing'));
        if (!isFinite(secGap) || secGap < 0) secGap = 5;
        if (secGap > 30) secGap = 30;
        const stackHeaders = (await joplin.settings.value('stackSectionHeaders')) !== false ? '1' : '0';
        let rowFont = Number(await joplin.settings.value('rowFontSize'));
        if (!isFinite(rowFont) || rowFont < 9) rowFont = 13;
        if (rowFont > 18) rowFont = 18;
        let rowH = Number(await joplin.settings.value('rowHeight'));
        if (!isFinite(rowH) || rowH < 16) rowH = 24;
        if (rowH > 40) rowH = 40;
        const wrapNames = (await joplin.settings.value('wrapNames')) === true;
        const showSyncButton = (await joplin.settings.value('showSyncButton')) !== false;
        let indentBase = Number(await joplin.settings.value('indentBase'));
        if (!isFinite(indentBase) || indentBase < 0) indentBase = 26;
        if (indentBase > 60) indentBase = 60;
        let indentStep = Number(await joplin.settings.value('indentStep'));
        if (!isFinite(indentStep) || indentStep < 4) indentStep = 18;
        if (indentStep > 40) indentStep = 40;
        const html = '<div id="notes-in-list-root" style="--sec-gap:' + secGap + 'px;--row-font:' + rowFont + 'px;--row-h:' + rowH + 'px;--indent-base:' + indentBase + 'px;--indent-step:' + indentStep + 'px" data-i18n="' + i18nJson + '" data-pinned="' + pinnedJson + '" data-sort="' + escapeHtml(currentSort) + '" data-expand-mode="' + escapeHtml(expandAllMode) + '" data-collapse-scope="' + escapeHtml(collapseScope) + '" data-hover-preview="' + hoverPreviewOn + '" data-hover-delay="' + hoverDelay + '" data-hover-pos="' + hoverPos + '" data-arrow-pos="' + arrowPos + '" data-note-tabs="' + ((await noteTabsAvailable()) ? '1' : '0') + '" data-server-connected="' + (shareContext.connected ? '1' : '0') + '" data-wrap-names="' + (wrapNames ? '1' : '0') + '" data-stack-headers="' + stackHeaders + '" data-collapse-snapshot="' + escapeHtml(JSON.stringify(collapseSnapshot)) + '">'
          + '  <div class="toolbar">'
          + '    <button id="btn-new" title="' + t.newItem + '">\uFF0B</button>'
          + '    <button id="btn-sort" title="' + t.sort + '">' + sortLabels[currentSort] + '</button>'
          // collapseOnly (#19): the button never enters Expand state - it
          // stays a pure Collapse control.
          + '    <button id="btn-collapse-all" data-mode="' + ((allFoldersCollapsed && expandAllMode !== 'collapseOnly') ? 'expand' : 'collapse') + '" title="' + ((allFoldersCollapsed && expandAllMode !== 'collapseOnly') ? t.expandAll : t.collapseAll) + '">' + ((allFoldersCollapsed && expandAllMode !== 'collapseOnly') ? '\u25BC' : '\u25B2') + '</button>'
          + '    <button id="btn-reveal" title="' + (t.revealNote || 'Reveal current note') + '">\u25CE</button>'
          + '    <button id="btn-refresh" title="' + t.refresh + '">\u21BB</button>'
          + '  </div>'
          + '  <div class="search-bar">'
          + '    <input id="search-input" type="text" placeholder="\uD83D\uDD0D ' + t.search + '" />'
          + '    <button id="search-clear" title="' + (t.clearSearch || 'Clear') + '" aria-label="' + (t.clearSearch || 'Clear') + '">\u2715</button>'
          + '  </div>'
          + '  <div id="tree-container">' + sectionsJoined
          + '    <div id="drop-zone-empty" class="drop-zone-empty">+ ' + t.dropCreateNotebook + '</div>'
          + '  </div>'
          + '  <div id="search-results" style="display:none;"></div>'
          + (showSyncButton
            ? '  <div class="bottom-bar">'
              + '    <button id="btn-sync" title="' + escapeHtml(t.syncTip || t.sync) + '">\uD83D\uDD04 ' + t.sync + '</button>'
              + '  </div>'
            : '')
          + '</div>';

        await joplin.views.panels.setHtml(panel, html);
        // A real re-render rebuilds the trash children EMPTY (they're lazily
        // loaded DOM). If the section is expanded, push the content right
        // back, or it looks like the section silently collapsed.
        if (trashHtml && !trashCollapsed) {
          try {
            const tiRefresh = await fetchTrashItems();
            await joplin.views.panels.postMessage(panel, { name: 'trashNotes', folders: tiRefresh.folders, notes: tiRefresh.notes });
          } catch (_) {}
        }
      } catch (err) {
        console.error('Notes In List: refresh error', err);
        await joplin.views.panels.setHtml(panel, '<div style="padding:12px;color:red;">Error: ' + escapeHtml(String(err)) + '</div>');
      }
    }

    async function updateNoteInPanel(noteId: string): Promise<void> {
      try {
        const cachedIndex = allNotesCache.findIndex((note) => note.id === noteId);
        const note = await joplin.data.get(['notes', noteId], {
          fields: ['id', 'title', 'parent_id', 'is_todo', 'todo_completed', 'updated_time', 'user_updated_time', 'order', 'is_shared', 'body'],
        });
        const cbInfo = countCheckboxes((note as any).body || '');
        (note as any).cb_total = cbInfo.total;
        (note as any).cb_done = cbInfo.done;
        delete (note as any).body;

        if (cachedIndex < 0 || allNotesCache[cachedIndex].parent_id !== note.parent_id) {
          await refreshPanel();
          return;
        }

        const oldNote = allNotesCache[cachedIndex];
        const titleSortChanged = currentSort.indexOf('title_') === 0 && (oldNote.title || '') !== (note.title || '');
        const updatedSortChanged = currentSort.indexOf('updated_') === 0 && oldNote.user_updated_time !== note.user_updated_time;
        allNotesCache[cachedIndex] = note;

        if (titleSortChanged || updatedSortChanged) {
          await refreshPanel();
          return;
        }

        await joplin.views.panels.postMessage(panel, {
          name: 'updateNote',
          id: note.id,
          title: note.title || '(untitled)',
          icon: getNoteIcon(note),
          badges: noteBadgesHtml(note),
        });
      } catch (_) {
        await refreshPanel();
      }
    }

    await joplin.settings.onChange(async (event: any) => {
      if (event.keys && event.keys.indexOf('autoRefresh') >= 0) {
        await applyAutoRefreshSetting();
      }
      if (event.keys && (
        event.keys.indexOf('toggleArrowPosition') >= 0
        || event.keys.indexOf('showSmartFolders') >= 0
        || event.keys.indexOf('smartFolderRules') >= 0
        || event.keys.indexOf('hoverPreview') >= 0
        || event.keys.indexOf('hoverPreviewDelay') >= 0
        || event.keys.indexOf('hoverPreviewPosition') >= 0
        || event.keys.indexOf('expandAllMode') >= 0
        || event.keys.indexOf('collapseAllScope') >= 0
        || event.keys.indexOf('folderSortMode') >= 0
        || event.keys.indexOf('showTagsSection') >= 0
        || event.keys.indexOf('tagNestSeparator') >= 0
        || event.keys.indexOf('stackSectionHeaders') >= 0
        || event.keys.indexOf('sectionOrder') >= 0
        || event.keys.indexOf('sectionSpacing') >= 0
        || event.keys.indexOf('rowFontSize') >= 0
        || event.keys.indexOf('rowHeight') >= 0
        || event.keys.indexOf('indentBase') >= 0
        || event.keys.indexOf('wrapNames') >= 0
        || event.keys.indexOf('showSyncButton') >= 0
        || event.keys.indexOf('indentStep') >= 0
        || event.keys.indexOf('showFolderToggles') >= 0
        || event.keys.indexOf('openFolderIcon') >= 0
        || event.keys.indexOf('closedFolderIcon') >= 0
        || event.keys.indexOf('openPinnedIcon') >= 0
        || event.keys.indexOf('closedPinnedIcon') >= 0
        || event.keys.indexOf('noteIcon') >= 0
      )) {
        if (event.keys.indexOf('noteIcon') >= 0) await loadNoteIcon();
        clearIconResolveCache();
        await refreshPanel();
      }
    });

    async function handleSearch(msg: any): Promise<void> {

        const query = msg.query;
        if (!query || !query.trim()) {
          await joplin.views.panels.postMessage(panel, { name: 'searchResults', results: null, query: '', searchId: msg.searchId });
          return;
        }
        try {
          const lowerQuery = query.toLowerCase();
          const folderNameMap: { [id: string]: string } = {};
          for (const f of allFoldersCache) folderNameMap[f.id] = f.title;

          // ---- Notes: Joplin FTS + local title substring fallback ----
          let searchResults: any[] = [];
          let page = 1;
          let hasMore = true;
          while (hasMore && searchResults.length < 100) {
            const result = await joplin.data.get(['search'], {
              query,
              fields: ['id', 'title', 'body', 'parent_id', 'is_todo', 'todo_completed'],
              page, limit: 20,
            });
            searchResults = searchResults.concat(result.items);
            hasMore = result.has_more;
            page++;
          }
          // Local title substring (catches partial matches FTS misses)
          const ftsIds = new Set(searchResults.map((n: any) => n.id));
          const titleMatches: any[] = [];
          for (const n of allNotesCache) {
            if (!ftsIds.has(n.id) && (n.title || '').toLowerCase().indexOf(lowerQuery) >= 0) {
              titleMatches.push(n);
            }
          }
          for (let i = 0; i < titleMatches.length && i < 50; i++) {
            try {
              const full = await joplin.data.get(['notes', titleMatches[i].id], {
                fields: ['id', 'title', 'body', 'parent_id', 'is_todo', 'todo_completed'],
              });
              searchResults.push(full);
            } catch (_) { /* note may have been deleted */ }
          }

          const noteItems = [] as any[];
          for (const note of searchResults) {
            let snippet = '';
            const body = note.body || '';
            const lowerBody = body.toLowerCase();
            const matchIdx = lowerBody.indexOf(lowerQuery);
            if (matchIdx >= 0) {
              const start = Math.max(0, matchIdx - 40);
              const end = Math.min(body.length, matchIdx + lowerQuery.length + 80);
              snippet = (start > 0 ? '...' : '') + body.substring(start, end).replace(/\n/g, ' ') + (end < body.length ? '...' : '');
            } else {
              snippet = body.substring(0, 120).replace(/\n/g, ' ') + (body.length > 120 ? '...' : '');
            }
            noteItems.push({
              id: note.id,
              title: note.title || '(untitled)',
              is_todo: note.is_todo,
              todo_completed: note.todo_completed,
              snippet,
              folderName: folderNameMap[note.parent_id] || '',
            });
          }

          // ---- Tags: search by title substring ----
          let allTags: any[] = [];
          let tagPage = 1;
          let tagHasMore = true;
          while (tagHasMore) {
            const tagResult = await joplin.data.get(['tags'], {
              fields: ['id', 'title'],
              page: tagPage, limit: 100,
            });
            allTags = allTags.concat(tagResult.items);
            tagHasMore = tagResult.has_more;
            tagPage++;
          }
          const tagItems = [] as any[];
          for (const tag of allTags) {
            if ((tag.title || '').toLowerCase().indexOf(lowerQuery) >= 0) {
              // One bounded call per tag: exact count up to 100, then "100+".
              // (Full pagination per matching tag made searches crawl.)
              let noteCount: any = 0;
              try {
                const r = await joplin.data.get(['tags', tag.id, 'notes'], { fields: ['id'], limit: 100 });
                noteCount = r.has_more ? (r.items.length + '+') : r.items.length;
              } catch (_) {}
              tagItems.push({ id: tag.id, title: tag.title, noteCount });
            }
          }

          // ---- Folders: local substring search ----
          const folderItems = [] as any[];
          for (const f of allFoldersCache) {
            if ((f.title || '').toLowerCase().indexOf(lowerQuery) >= 0) {
              // Same resolution as the tree (emoji OR custom image), so a
              // notebook looks identical in search results.
              folderItems.push({ id: f.id, title: f.title, parent_id: f.parent_id, icon: parseFolderIcon(f.icon) });
            }
          }

          await joplin.views.panels.postMessage(panel, {
            name: 'searchResults',
            notes: noteItems,
            tags: tagItems,
            folders: folderItems,
            query,
            searchId: msg.searchId,
          });
        } catch (err) {
          console.error('Joplin Explorer: search error', err);
        }
    }

    async function fetchTagNotes(tagId: string): Promise<any[]> {
      let notes: any[] = [];
      let p = 1;
      let more = true;
      while (more && notes.length < 200) {
        const r = await joplin.data.get(['tags', tagId, 'notes'], {
          fields: ['id', 'title', 'is_todo', 'todo_completed', 'deleted_time'],
          page: p, limit: 50,
        });
        // Unlike /notes, the /tags/:id/notes route does NOT exclude trashed
        // notes (#15) - filter them here so the tag view matches Joplin's own.
        notes = notes.concat((r.items || []).filter((n: any) => !n.deleted_time));
        more = r.has_more;
        p++;
      }
      return notes.map((n: any) => ({
        id: n.id, title: n.title || '(untitled)',
        is_todo: n.is_todo, todo_completed: n.todo_completed,
      }));
    }

    // Deleted notebooks plus top-level deleted notes. Notes living inside a
    // deleted notebook are omitted - restoring the notebook restores them
    // (native restoreItems handles descendants). Deleted notes sort first
    // under order_by deleted_time DESC, so only the deleted prefix is paged.
    // A conflict note cannot simply go through openNote, which resolves
    // parent_id: the note list then shows the original notebook, where the
    // conflict is not listed, and openNote THROWS if that notebook is gone -
    // which is not rare, Joplin turns the notes of a notebook deleted elsewhere
    // into conflicts (Folder.markNotesAsConflict). Plugins cannot dispatch
    // FOLDER_AND_NOTE_SELECT themselves, so best available first:
    //  1. revealInNotebook: newer Joplin, selects the Conflicts view + this note.
    //  2. openNote: this exact note, in the original notebook's list.
    //  3. openNoteInNewWindow: this exact note. WINDOW_OPEN never loads the
    //     folder, so it survives a missing parent.
    //  4. openFolder on the virtual id: right view, but NOT this note - it keeps
    //     whichever note that view last had. Last resort only.
    async function openConflictNote(id: string): Promise<void> {
      selectedNoteId = id;
      const attempts: any[][] = [
        ['revealInNotebook', id],
        ['openNote', id],
        ['openNoteInNewWindow', id],
        ['openFolder', CONFLICT_FOLDER_ID],
      ];
      for (const attempt of attempts) {
        try {
          await joplin.commands.execute(attempt[0], attempt[1]);
          return;
        } catch (_) { /* command missing or refused - try the next one */ }
      }
    }

    async function fetchTrashItems(): Promise<{ folders: any[], notes: any[] }> {
      const rawFolders: any[] = [];
      const deletedFolderIds: { [id: string]: boolean } = {};
      const folderParentOf: { [id: string]: string } = {};
      try {
        let fp = 1;
        let fMore = true;
        while (fMore) {
          const fr = await joplin.data.get(['folders'], {
            fields: ['id', 'title', 'parent_id', 'deleted_time'],
            include_deleted: '1', page: fp, limit: 100,
          });
          for (const f of (fr.items || [])) {
            folderParentOf[f.id] = f.parent_id || '';
            if (f.deleted_time > 0) {
              rawFolders.push({ id: f.id, title: f.title || '(untitled)', parent_id: f.parent_id });
              deletedFolderIds[f.id] = true;
            }
          }
          fMore = fr.has_more;
          fp++;
        }
      } catch (_) { /* keep notes-only */ }
      // DFS order with depth: deleted sub-notebooks nest under their deleted
      // parents; folders whose parent is alive are trash roots.
      const folders: any[] = [];
      const byParent: { [id: string]: any[] } = {};
      const trashRoots: any[] = [];
      for (const f of rawFolders) {
        if (f.parent_id && deletedFolderIds[f.parent_id]) {
          (byParent[f.parent_id] = byParent[f.parent_id] || []).push(f);
        } else {
          trashRoots.push(f);
        }
      }
      const visitTrashFolder = (f: any, depth: number) => {
        folders.push({ id: f.id, title: f.title, depth, hasSub: !!(byParent[f.id] && byParent[f.id].length) });
        for (const c of (byParent[f.id] || [])) visitTrashFolder(c, depth + 1);
      };
      for (const r of trashRoots) visitTrashFolder(r, 0);
      // One limit:1 probe per deleted folder: empty ones get no expander.
      await Promise.all(folders.map(async (f: any) => {
        try {
          const probe = await joplin.data.get(['folders', f.id, 'notes'], { fields: ['id'], include_deleted: '1', limit: 1 });
          f.hasNotes = !!(probe.items && probe.items.length);
        } catch (_) { f.hasNotes = true; }
      }));
      const notes: any[] = [];
      let p = 1;
      let more = true;
      while (more && notes.length < 200) {
        const r = await joplin.data.get(['notes'], {
          fields: ['id', 'title', 'parent_id', 'is_todo', 'todo_completed', 'deleted_time'],
          // A deleted conflict lives in the trash; without this it would leave
          // the Conflicts section and then appear nowhere in Explorer.
          include_deleted: '1', include_conflicts: '1', order_by: 'deleted_time', order_dir: 'DESC',
          page: p, limit: 50,
        });
        let hitLive = false;
        for (const n of (r.items || [])) {
          if (!n.deleted_time) { hitLive = true; break; }
          // Walk the whole ancestor chain: a note anywhere under a deleted
          // notebook belongs to that notebook's entry, not the flat list.
          let underDeletedFolder = false;
          let cur = n.parent_id;
          let hops = 0;
          while (cur && hops++ < 50) {
            if (deletedFolderIds[cur]) { underDeletedFolder = true; break; }
            cur = folderParentOf[cur] || '';
          }
          if (underDeletedFolder) continue;
          notes.push({ id: n.id, title: n.title || '(untitled)', is_todo: n.is_todo, todo_completed: n.todo_completed });
        }
        if (hitLive) break;
        more = r.has_more;
        p++;
      }
      return { folders, notes };
    }

    // DELETE /folders/:id?permanent=1 removes just the folder row - its
    // notes survive as orphans in the flat trash list. Cascade manually:
    // subfolders (any deletion state) depth-first, then notes, then self.
    async function permanentlyDeleteFolderCascade(folderId: string): Promise<void> {
      const childrenOf: { [id: string]: string[] } = {};
      try {
        let cp = 1;
        let cMore = true;
        while (cMore) {
          const cr = await joplin.data.get(['folders'], { fields: ['id', 'parent_id'], include_deleted: '1', page: cp, limit: 100 });
          for (const cf of (cr.items || [])) {
            if (cf.parent_id) (childrenOf[cf.parent_id] = childrenOf[cf.parent_id] || []).push(cf.id);
          }
          cMore = cr.has_more;
          cp++;
        }
      } catch (_) {}
      const deleteOne = async (fid: string): Promise<void> => {
        for (const child of (childrenOf[fid] || [])) await deleteOne(child);
        try {
          let np = 1;
          let nMore = true;
          while (nMore) {
            const nr = await joplin.data.get(['folders', fid, 'notes'], { fields: ['id'], include_deleted: '1', page: np, limit: 100 });
            for (const nn of (nr.items || [])) {
              try { await joplin.data.delete(['notes', nn.id], { permanent: '1' }); } catch (_) {}
            }
            // Deleting shrinks the result set - always re-query page 1.
            nMore = (nr.items || []).length > 0 && nr.has_more;
          }
        } catch (_) {}
        try { await joplin.data.delete(['folders', fid], { permanent: '1' }); } catch (_) {}
      };
      await deleteOne(folderId);
    }

    // Built-in smart folder queries, done directly against the notes table
    // (the search endpoint is unreliable for filter-only queries).
    async function fetchRecentNotes(limit: number): Promise<any[]> {
      const r = await joplin.data.get(['notes'], {
        fields: ['id', 'title', 'is_todo', 'todo_completed', 'user_updated_time'],
        order_by: 'user_updated_time', order_dir: 'DESC', limit: Math.min(limit, 100),
      });
      return (r.items || []).map((n: any) => ({
        id: n.id, title: n.title || '(untitled)', is_todo: n.is_todo, todo_completed: n.todo_completed,
      }));
    }

    async function fetchOpenTodos(limit: number): Promise<any[]> {
      // order_by is_todo DESC puts every to-do first; stop at the first
      // non-todo row.
      const out: any[] = [];
      let p = 1;
      let more = true;
      while (more && out.length < limit && p <= 10) {
        const r = await joplin.data.get(['notes'], {
          fields: ['id', 'title', 'is_todo', 'todo_completed', 'user_updated_time'],
          order_by: 'is_todo', order_dir: 'DESC', page: p, limit: 100,
        });
        let hitNonTodo = false;
        for (const n of (r.items || [])) {
          if (!n.is_todo) { hitNonTodo = true; break; }
          if (!n.todo_completed) {
            out.push({ id: n.id, title: n.title || '(untitled)', is_todo: n.is_todo, todo_completed: n.todo_completed, user_updated_time: n.user_updated_time || 0 });
          }
        }
        if (hitNonTodo) break;
        more = r.has_more;
        p++;
      }
      out.sort((a, b) => (b.user_updated_time || 0) - (a.user_updated_time || 0));
      return out.slice(0, limit);
    }

    // Smart-folder rows are built from a lightweight search that omits the
    // body/is_shared fields the badges need. Fetch those per note (lists are
    // limited, so this is a handful of calls) and attach ready-made badge HTML.
    async function attachSmartBadges(notes: any[]): Promise<any[]> {
      await Promise.all(notes.map(async (n) => {
        try {
          const full = await joplin.data.get(['notes', n.id], { fields: ['is_shared', 'body'] });
          const cb = countCheckboxes((full as any).body || '');
          n.is_shared = (full as any).is_shared;
          n.cb_total = cb.total;
          n.cb_done = cb.done;
          n.badges = noteBadgesHtml(n);
        } catch (_) { n.badges = ''; }
      }));
      return notes;
    }

    async function handleContextMenu(msg: any): Promise<void> {

        const action = msg.action;
        const id = msg.id;
        const itemType = msg.itemType;
        try {
          if (itemType === 'folder') {
            switch (action) {
              case 'newNote': {
                const newNote = await joplin.data.post(['notes'], null, { title: t.newNote, parent_id: id });
                await joplin.commands.execute('openNote', newNote.id);
                selectedNoteId = newNote.id;
                expandToFolder(id);
                break;
              }
              case 'newTodo': {
                const newTodo = await joplin.data.post(['notes'], null, { title: t.newTodo, parent_id: id, is_todo: 1 });
                await joplin.commands.execute('openNote', newTodo.id);
                selectedNoteId = newTodo.id;
                expandToFolder(id);
                break;
              }
              case 'newSubNotebook': {
                // Native notebook dialog (name focus + icon picker), same as
                // the built-in sidebar (#16). openFolderDialog returns as soon
                // as it opens, so a short watcher refreshes when the new
                // notebook lands and keeps its parent expanded.
                try {
                  delete collapsedFolders[id];
                  await joplin.commands.execute('openFolderDialog', { isNew: true, parentId: id });
                  watchNewFolder();
                } catch (e) {
                  console.error('Joplin Explorer: newSubNotebook error', e);
                }
                break;
              }
              case 'deleteFolder': {
                const folderInfo = await joplin.data.get(['folders', id], { fields: ['title'] });
                if (await showNativeConfirm(t.confirmDeleteFolder + '\n\n' + folderInfo.title)) {
                  await joplin.data.delete(['folders', id]);
                }
                break;
              }
              case 'renameFolder': {
                // Native notebook dialog (rename + icon picker) - same one the
                // built-in sidebar's Edit opens. Falls back to a plain rename
                // prompt if the internal command ever goes away.
                try {
                  const before = (await joplin.data.get(['folders', id], { fields: ['updated_time'] })).updated_time;
                  const prevSelected = selectedNoteId;
                  await joplin.commands.execute('openFolderDialog', { folderId: id });
                  // The command returns immediately (it only opens the dialog),
                  // so watch the folder's updated_time briefly and refresh the
                  // moment a save lands. Cancel = no change = quiet timeout;
                  // the 5s signature poll still covers edits after the window.
                  void (async () => {
                    for (let i = 0; i < 240; i++) {
                      await new Promise((res) => setTimeout(res, 500));
                      try {
                        const cur = await joplin.data.get(['folders', id], { fields: ['updated_time'] });
                        if (cur.updated_time !== before) {
                          scheduleRefreshPanel(100);
                          // The native dialog dispatches FOLDER_SELECT on save,
                          // which switches the app to the edited notebook and
                          // moves the note selection. Jump back to where the
                          // user actually was.
                          if (prevSelected) {
                            await new Promise((res) => setTimeout(res, 400));
                            try {
                              const selNow = await joplin.workspace.selectedNote();
                              if (!selNow || selNow.id !== prevSelected) {
                                await joplin.commands.execute('openNote', prevSelected);
                              }
                            } catch (_) {}
                          }
                          return;
                        }
                      } catch (_) { scheduleRefreshPanel(100); return; } // folder gone
                    }
                  })();
                } catch (e) {
                  const folderData = await joplin.data.get(['folders', id], { fields: ['title'] });
                  const newFolderName = await showNativeInput(t.promptRename, folderData.title);
                  if (newFolderName && newFolderName.trim()) {
                    await joplin.data.put(['folders', id], null, { title: newFolderName.trim() });
                  }
                }
                break;
              }
              case 'copyFolderId': {
                // Mirrors the native sidebar's "Copy notebook ID" (#29) -
                // needed by plugins like Templates that target a notebook by id.
                try {
                  await (joplin as any).clipboard.writeText(id);
                } catch (e) {
                  await joplin.views.panels.postMessage(panel, { name: 'copyText', text: id });
                }
                break;
              }
              // Native share dialogs / leave command; they report their own
              // errors. Sharing or leaving changes the folder's share_id (or
              // deletes it), which fires no event the panel listens for, so
              // watch that one folder for a while and refresh when it changes.
              case 'shareFolder':
              case 'leaveFolder':
              case 'publishFolder': {
                const cmd = msg.action === 'shareFolder' ? 'showShareFolderDialog'
                  : msg.action === 'leaveFolder' ? 'leaveSharedFolder' : 'showPublishFolderDialog';
                try { await joplin.commands.execute(cmd, id); } catch (e) { console.error('Joplin Explorer: ' + cmd + ' error', e); }
                watchFolderShare(id);
                break;
              }
              case 'exportFolder': {
                // exportFolders(sourceFolderIds, format, path) needs an
                // explicit format AND target dir - without them the desktop
                // command throws (the native picker can't open from a webview
                // action), which used to look like "nothing happens". Pick the
                // directory ourselves, same as note export.
                try {
                  const dirs = await joplin.views.dialogs.showOpenDialog({ properties: ['openDirectory'] });
                  const dir = Array.isArray(dirs) ? dirs[0] : dirs;
                  const fmt = msg.format || 'jex';
                  if (dir && fmt === 'jex') {
                    // exportFolders refuses a directory for JEX; give it a file.
                    const folder = await joplin.data.get(['folders', id], { fields: ['title'] });
                    await joplin.commands.execute('exportFolders', [id], fmt, await jexPathIn(dir, folder && folder.title));
                  } else if (dir && fmt === 'html') {
                    await exportHtmlDir(dir, (target) => joplin.commands.execute('exportFolders', [id], 'html', target));
                  } else if (dir) {
                    await joplin.commands.execute('exportFolders', [id], fmt, dir);
                  }
                } catch (e) {
                  console.error('Joplin Explorer: exportFolder error', e);
                  await showNativeInfo(t.exportFailed || 'Export failed', String(e && (e as any).message ? (e as any).message : e));
                }
                break;
              }
              case 'pinFolder': {
                if (!pinnedItems.some(p => p.id === id)) {
                  pinnedItems.push({ id, type: 'folder' });
                  await savePinned();
                }
                break;
              }
              case 'unpinFolder': {
                pinnedItems = pinnedItems.filter(p => p.id !== id);
                await savePinned();
                break;
              }
            }
          } else if (itemType === 'note') {
            switch (action) {
              case 'openConflict':
                await openConflictNote(id);
                break;
              case 'openNote':
                await joplin.commands.execute('openNote', id);
                selectedNoteId = id;
                break;
              case 'openInNewWindow':
                try { await joplin.commands.execute('openNoteInNewWindow', id); }
                catch (e) { await joplin.commands.execute('openNote', id); }
                break;
              case 'editExternally':
                // Open the note first so the external-editing command targets it,
                // then hand off to Joplin's native external editor (#24.1).
                try {
                  await joplin.commands.execute('openNote', id);
                  selectedNoteId = id;
                  await joplin.commands.execute('startExternalEditing', id);
                } catch (e) {
                  await showNativeInfo('Joplin', String((e as any) && (e as any).message || e));
                }
                break;
              case 'copyLink': {
                const linkNote = await joplin.data.get(['notes', id], { fields: ['id', 'title'] });
                const mdLink = '[' + linkNote.title + '](:/' + linkNote.id + ')';
                try {
                  await (joplin as any).clipboard.writeText(mdLink);
                } catch (e) {
                  await joplin.views.panels.postMessage(panel, { name: 'copyText', text: mdLink });
                }
                break;
              }
              case 'duplicateNote': {
                // #44: go through Joplin's own "duplicateNote" command - the one
                // the native note list's Duplicate uses - so the copy is exactly
                // what Joplin makes: every field (to-do due date and state,
                // source URL, location, author, markup language...), the TAGS,
                // and the localised "%s - Copy" title. The hand-rolled version
                // copied four fields and silently dropped everything else.
                const dupSrc = await joplin.data.get(['notes', id], { fields: ['parent_id'] });
                const dupStarted = Date.now();
                let dupId = '';
                try {
                  await joplin.commands.execute('duplicateNote', [id]);
                  // The command returns nothing. The copy is the newest note
                  // created in the same notebook since we started.
                  const recent = await joplin.data.get(['folders', dupSrc.parent_id, 'notes'], {
                    fields: ['id', 'created_time'], order_by: 'created_time', order_dir: 'DESC', limit: 5,
                  });
                  const hit = (recent.items || []).find((r: any) => r.id !== id && r.created_time >= dupStarted - 50);
                  if (hit) dupId = hit.id;
                } catch (dupErr) {
                  // Older builds without the command: copy the fields Joplin's
                  // duplicate would, then re-apply the tags.
                  const full = await joplin.data.get(['notes', id], {
                    fields: ['title', 'body', 'parent_id', 'is_todo', 'todo_due', 'todo_completed', 'source_url',
                      'author', 'latitude', 'longitude', 'altitude', 'markup_language'],
                  });
                  const copy = await joplin.data.post(['notes'], null, Object.assign({}, full, { title: full.title + ' - Copy' }));
                  dupId = copy.id;
                  try {
                    let tp = 1;
                    let tMore = true;
                    while (tMore) {
                      const tr = await joplin.data.get(['notes', id, 'tags'], { fields: ['id'], page: tp, limit: 100 });
                      for (const tg of (tr.items || [])) await joplin.data.post(['tags', tg.id, 'notes'], null, { id: dupId });
                      tMore = tr.has_more;
                      tp++;
                    }
                  } catch (_) { /* the note itself is safe; tags are best-effort here */ }
                }
                if (dupId) {
                  await joplin.commands.execute('openNote', dupId);
                  selectedNoteId = dupId;
                }
                break;
              }
              case 'pinToTabs':
                // #45: hand the note to the Note Tabs plugin. The menu item is
                // only offered when that plugin is installed and enabled (see
                // noteTabsAvailable), but it can still be disabled underneath
                // us, so a failure is swallowed rather than surfaced as an error.
                try { await joplin.commands.execute('tabsPinNote', [id]); } catch (_) {}
                break;
              case 'switchNoteType': {
                const sn = await joplin.data.get(['notes', id], { fields: ['is_todo'] });
                await joplin.data.put(['notes', id], null, { is_todo: sn.is_todo ? 0 : 1 });
                break;
              }
              case 'toggleTodo': {
                const tn = await joplin.data.get(['notes', id], { fields: ['is_todo', 'todo_completed'] });
                if (tn.is_todo) {
                  await joplin.data.put(['notes', id], null, { todo_completed: tn.todo_completed ? 0 : Date.now() });
                }
                break;
              }
              case 'publishNote':
                try { await joplin.commands.execute('showShareNoteDialog', [id]); } catch (e) {}
                break;
              case 'exportPdf':
                try { await joplin.commands.execute('exportPdf', [id]); }
                catch (e) { console.error('Joplin Explorer: exportPdf error', e); }
                break;
              case 'exportNote': {
                // Pick the folder ourselves, then run the desktop exportNotes
                // command (directory formats: md, md_frontmatter, html). JEX
                // is a file format it cannot write, so it goes through raw.
                try {
                  const dirs = await joplin.views.dialogs.showOpenDialog({ properties: ['openDirectory'] });
                  const dir = Array.isArray(dirs) ? dirs[0] : dirs;
                  const fmt = msg.format || 'md';
                  if (dir && fmt === 'jex') {
                    const tmp = await nodeFs.promises.mkdtemp(nodePath.join(nodeOs.tmpdir(), 'joplin-explorer-jex-'));
                    try {
                      await joplin.commands.execute('exportNotes', [id], 'raw', tmp);
                      const note = await joplin.data.get(['notes', id], { fields: ['title'] });
                      await writeTarFromDir(tmp, await jexPathIn(dir, note && note.title));
                    } finally {
                      await nodeFs.promises.rm(tmp, { recursive: true, force: true });
                    }
                  } else if (dir && fmt === 'html_file') {
                    await exportNotesAsHtmlFiles([id], dir);
                  } else if (dir && fmt === 'html') {
                    await exportHtmlDir(dir, (target) => joplin.commands.execute('exportNotes', [id], 'html', target));
                  } else if (dir) {
                    await joplin.commands.execute('exportNotes', [id], fmt, dir);
                  }
                } catch (e) {
                  console.error('Joplin Explorer: exportNote error', e);
                  await showNativeInfo(t.exportFailed || 'Export failed', String(e && (e as any).message ? (e as any).message : e));
                }
                break;
              }
              case 'setTags':
                try { await joplin.commands.execute('setTags', [id]); } catch (e) {}
                break;
              case 'moveToFolderDialog':
                try { await joplin.commands.execute('moveToFolder', [id]); } catch (e) {}
                break;
              case 'copyExternalLink': {
                const extLink = 'joplin://x-callback-url/openNote?id=' + id;
                try {
                  await (joplin as any).clipboard.writeText(extLink);
                } catch (e) {
                  await joplin.views.panels.postMessage(panel, { name: 'copyText', text: extLink });
                }
                break;
              }
              case 'renameNote': {
                const noteData = await joplin.data.get(['notes', id], { fields: ['title'] });
                const newNoteName = await showNativeInput(t.promptRename, noteData.title);
                if (newNoteName && newNoteName.trim()) {
                  await joplin.data.put(['notes', id], null, { title: newNoteName.trim() });
                }
                break;
              }
              case 'moveNote': {
                if (msg.targetFolderName) {
                  let targetFolder: FolderItem | null = null;
                  for (const f of allFoldersCache) {
                    if (f.title === msg.targetFolderName) { targetFolder = f; break; }
                  }
                  if (targetFolder) {
                    await joplin.data.put(['notes', id], null, { parent_id: targetFolder.id });
                  }
                }
                break;
              }
              case 'noteInfo': {
                const info = await joplin.data.get(['notes', id], { fields: ['id', 'title', 'created_time', 'updated_time', 'is_todo', 'parent_id', 'body'] });
                const pTitle = folderById[info.parent_id] ? folderById[info.parent_id].title : '';
                const bodyLen = (info.body || '').length;
                const infoBody = 'ID: ' + info.id
                  + '\n' + (t.ctxRenameNote || 'Title') + ': ' + info.title
                  + '\n' + (t.newNotebook || 'Notebook') + ': ' + pTitle
                  + '\n' + (t.sortUpdatedDesc ? t.sortUpdatedDesc.replace(/[↓↑\u2193\u2191]\s*/, '') : 'Created') + ': ' + new Date(info.created_time).toLocaleString()
                  + '\n' + (t.sortUpdatedAsc ? t.sortUpdatedAsc.replace(/[↓↑\u2193\u2191]\s*/, '') : 'Updated') + ': ' + new Date(info.updated_time).toLocaleString()
                  + '\nType: ' + (info.is_todo ? 'To-do' : 'Note')
                  + '\nSize: ' + bodyLen + ' chars';
                await showNativeInfo(info.title, infoBody);
                break;
              }
              case 'deleteNote': {
                const noteForDel = await joplin.data.get(['notes', id], { fields: ['title'] });
                if (await showNativeConfirm(t.confirmDeleteNote + '\n\n' + noteForDel.title)) {
                  await joplin.data.delete(['notes', id]);
                }
                break;
              }
              case 'untagNote': {
                if (msg.tagId) {
                  await joplin.data.delete(['tags', msg.tagId, 'notes', id]);
                  // The tags section HTML is unchanged, so the follow-up
                  // refreshPanel gets de-duped - update the open list directly.
                  try {
                    const notes = await fetchTagNotes(msg.tagId);
                    await joplin.views.panels.postMessage(panel, { name: 'tagFolderNotes', tagId: msg.tagId, notes });
                  } catch (_) { /* list refreshes on next expand */ }
                }
                break;
              }
              case 'pinNote': {
                if (!pinnedItems.some(p => p.id === id)) {
                  pinnedItems.push({ id, type: 'note' });
                  await savePinned();
                }
                break;
              }
              case 'unpinNote': {
                pinnedItems = pinnedItems.filter(p => p.id !== id);
                await savePinned();
                break;
              }
            }
          } else if (itemType === 'smart') {
            // Built-ins ('recent', 'todos') are not in the setting; the panel
            // only offers "open in search bar" for them, which never gets here.
            const m = /^rule(\d+)$/.exec(String(id || ''));
            const parts = await readSmartRuleParts();
            const idx = m ? Number(m[1]) : -1;
            const rule = idx >= 0 && idx < parts.length ? parseSmartRule(parts[idx]) : null;
            if (rule) {
              if (action === 'smartEditQuery') {
                const q = await showNativeInput(fmtName(t.smartEditQueryLabel, rule.name), rule.query);
                if (q !== null && q.trim() !== rule.query) {
                  const err = smartRuleError(rule.name, q.trim());
                  if (err) await showNativeInfo(t.smartInvalidTitle, err);
                  else { parts[idx] = rule.name + ':' + q.trim(); await writeSmartRuleParts(parts); }
                }
              } else if (action === 'smartRename') {
                const n = await showNativeInput(t.smartSaveName, rule.name);
                if (n !== null && n.trim() !== rule.name) {
                  const err = smartRuleError(n.trim(), rule.query);
                  if (err) await showNativeInfo(t.smartInvalidTitle, err);
                  else { parts[idx] = n.trim() + ':' + rule.query; await writeSmartRuleParts(parts); }
                }
              } else if (action === 'smartDelete') {
                if (await showNativeConfirm(fmtName(t.smartConfirmDelete, rule.name))) {
                  parts.splice(idx, 1);
                  await writeSmartRuleParts(parts);
                }
              }
            }
          } else if (itemType === 'tag') {
            switch (action) {
              case 'renameTag': {
                const tagData = await joplin.data.get(['tags', id], { fields: ['title'] });
                const newTagName = await showNativeInput(t.ctxRenameTag, tagData.title);
                if (newTagName && newTagName.trim()) {
                  await joplin.data.put(['tags', id], null, { title: newTagName.trim() });
                }
                break;
              }
              case 'deleteTag': {
                const tagDel = await joplin.data.get(['tags', id], { fields: ['title'] });
                if (await showNativeConfirm(t.confirmDeleteTag + '\n\n' + tagDel.title)) {
                  await joplin.data.delete(['tags', id]);
                }
                break;
              }
            }
          } else if (itemType === 'trashSection') {
            if (action === 'emptyTrash') {
              if (await showNativeConfirm(t.confirmEmptyTrash)) {
                try {
                  await joplin.commands.execute('emptyTrash');
                } catch (e) {
                  // Older builds without the command: purge manually.
                  const ti0 = await fetchTrashItems();
                  for (const tf0 of ti0.folders) {
                    if (tf0.depth === 0) await permanentlyDeleteFolderCascade(tf0.id);
                  }
                  for (const tn0 of ti0.notes) {
                    try { await joplin.data.delete(['notes', tn0.id], { permanent: '1' }); } catch (_) {}
                  }
                }
                try {
                  const tiAfter = await fetchTrashItems();
                  await joplin.views.panels.postMessage(panel, { name: 'trashNotes', folders: tiAfter.folders, notes: tiAfter.notes });
                } catch (_) {}
              }
            }
          } else if (itemType === 'trashNote' || itemType === 'trashFolder') {
            const isTrashFolder = itemType === 'trashFolder';
            switch (action) {
              case 'restoreItem':
                try {
                  if (!isTrashFolder) {
                    // Restoring a note whose notebook is ALSO in the trash:
                    // the native command would drop it to the root (parent_id
                    // cleared), which reads as "the note vanished". Offer to
                    // restore the notebook too.
                    let parentDeleted: any = null;
                    try {
                      const n = await joplin.data.get(['notes', id], { fields: ['parent_id'], include_deleted: '1' });
                      if (n && n.parent_id) {
                        const pf = await joplin.data.get(['folders', n.parent_id], { fields: ['id', 'title', 'deleted_time'], include_deleted: '1' });
                        if (pf && pf.deleted_time > 0) parentDeleted = pf;
                      }
                    } catch (_) { /* fall through to plain restore */ }
                    if (parentDeleted) {
                      const msg = (t.confirmRestoreParent || 'The notebook "{folder}" that held this note is also in the trash. Restore the notebook together with the note?')
                        .replace('{folder}', parentDeleted.title || '');
                      const choice = await showRestoreChoice(
                        msg,
                        t.restoreBoth || 'Restore notebook + note',
                        t.restoreNoteOnly || 'Note only (to root)');
                      if (choice === 'cancel') break;
                      if (choice === 'both') {
                        // Restoring the folder cascades to its notes (incl. this
                        // one), so this single call restores everything.
                        await joplin.commands.execute('restoreFolder', [parentDeleted.id]);
                        break;
                      }
                      // choice === 'noteOnly' -> fall through to plain restore
                    }
                  }
                  await joplin.commands.execute(isTrashFolder ? 'restoreFolder' : 'restoreNote', [id]);
                } catch (e) {
                  console.error('Joplin Explorer: restore error', e);
                }
                break;
              case 'permanentDeleteItem': {
                const kind = isTrashFolder ? 'folders' : 'notes';
                let permaTitle = '';
                try {
                  const permaInfo = await joplin.data.get([kind, id], { fields: ['title'], include_deleted: '1' });
                  permaTitle = permaInfo ? permaInfo.title : '';
                } catch (_) {}
                if (await showNativeConfirm(t.confirmDeleteNote + '\n\n' + permaTitle)) {
                  if (isTrashFolder) {
                    await permanentlyDeleteFolderCascade(id);
                  } else {
                    try { await joplin.data.delete(['notes', id], { permanent: '1' }); } catch (e) {
                      try { await joplin.commands.execute('permanentlyDeleteNote', [id]); } catch (_) {}
                    }
                  }
                }
                break;
              }
            }
            // The trash children live only in the DOM - push the fresh list
            // (the follow-up full refresh may be de-duped by setHtml).
            try {
              const ti = await fetchTrashItems();
              await joplin.views.panels.postMessage(panel, { name: 'trashNotes', folders: ti.folders, notes: ti.notes });
            } catch (_) {}
          }
          await refreshPanel();
        } catch (err) {
          console.error('Notes In List: context menu error', err);
        }
    }

    async function reorderNoteToPosition(dragId: string, targetNoteId: string, position: 'above' | 'below'): Promise<void> {
      const targetInfo = await joplin.data.get(['notes', targetNoteId], { fields: ['parent_id'] });
      const targetFolderId = targetInfo.parent_id;
      const others: NoteItem[] = allNotesCache
        .filter((n) => n.parent_id === targetFolderId && n.id !== dragId)
        .sort((a, b) => {
          const oa = a.order || 0;
          const ob = b.order || 0;
          if (oa !== ob) return ob - oa;
          return (b.user_updated_time || 0) - (a.user_updated_time || 0);
        });
      const targetIdx = others.findIndex((n) => n.id === targetNoteId);
      const insertIdx = targetIdx < 0 ? others.length : (position === 'above' ? targetIdx : targetIdx + 1);
      const prev: NoteItem | null = insertIdx > 0 ? others[insertIdx - 1] : null;
      const next: NoteItem | null = insertIdx < others.length ? others[insertIdx] : null;
      const prevOrder = prev ? (prev.order || 0) : null;
      const nextOrder = next ? (next.order || 0) : null;
      const allZero = others.every((n) => (n.order || 0) === 0);
      const tooClose = prevOrder !== null && nextOrder !== null && prevOrder - nextOrder < 2;
      const GAP = 1000000;
      if (allZero || tooClose) {
        const base = Date.now();
        const flow: (NoteItem | null)[] = others.slice();
        flow.splice(insertIdx, 0, null);
        let dragOrder = base;
        const writes: Promise<any>[] = [];
        for (let i = 0; i < flow.length; i++) {
          const val = base - i * GAP;
          const item = flow[i];
          if (item === null) {
            dragOrder = val;
          } else {
            writes.push(joplin.data.put(['notes', item.id], null, { order: val }));
          }
        }
        await Promise.all(writes);
        await joplin.data.put(['notes', dragId], null, { parent_id: targetFolderId, order: dragOrder });
        return;
      }
      let newOrder: number;
      if (prevOrder !== null && nextOrder !== null) {
        newOrder = (prevOrder + nextOrder) / 2;
      } else if (prevOrder !== null) {
        newOrder = prevOrder - GAP;
      } else if (nextOrder !== null) {
        newOrder = nextOrder + GAP;
      } else {
        newOrder = Date.now();
      }
      await joplin.data.put(['notes', dragId], null, { parent_id: targetFolderId, order: newOrder });
    }

    // Reorder a folder to a slot above/below a sibling. Mirrors
    // reorderNoteToPosition but operates on the folders that share the target's
    // parent, and persists order into the folderOrder setting (folders have no
    // `order` column). A cycle guard prevents nesting a folder in its own subtree.
    async function reorderFolderToPosition(dragId: string, targetFolderId: string, position: 'above' | 'below'): Promise<void> {
      const targetFolder = folderById[targetFolderId];
      const dragFolder = folderById[dragId];
      if (!targetFolder || !dragFolder || dragId === targetFolderId) return;
      const parentId = targetFolder.parent_id || '';
      // Cycle guard: walk up from the destination parent; if we reach dragId,
      // the move would nest dragId inside its own descendant.
      let walk: string = parentId;
      while (walk) {
        if (walk === dragId) return;
        walk = (folderById[walk] && folderById[walk].parent_id) || '';
      }
      const siblings: FolderItem[] = allFoldersCache
        .filter((f) => (f.parent_id || '') === parentId && f.id !== dragId)
        .sort((a, b) => {
          const oa = a.order || 0;
          const ob = b.order || 0;
          if (oa !== ob) return ob - oa;
          return (a.title || '').localeCompare(b.title || '');
        });
      const targetIdx = siblings.findIndex((f) => f.id === targetFolderId);
      const insertIdx = targetIdx < 0 ? siblings.length : (position === 'above' ? targetIdx : targetIdx + 1);
      const prev: FolderItem | null = insertIdx > 0 ? siblings[insertIdx - 1] : null;
      const next: FolderItem | null = insertIdx < siblings.length ? siblings[insertIdx] : null;
      const prevOrder = prev ? (prev.order || 0) : null;
      const nextOrder = next ? (next.order || 0) : null;
      const allZero = siblings.every((f) => (f.order || 0) === 0);
      const tooClose = prevOrder !== null && nextOrder !== null && prevOrder - nextOrder < 2;
      const GAP = 1000000;
      // Reparent through the API (parent_id is a real column); persist the
      // order values into our own folderOrder setting.
      const needsReparent = (dragFolder.parent_id || '') !== parentId;
      if (needsReparent) {
        await joplin.data.put(['folders', dragId], null, { parent_id: parentId });
      }
      if (allZero || tooClose) {
        const base = Date.now();
        const flow: (FolderItem | null)[] = siblings.slice();
        flow.splice(insertIdx, 0, null);
        for (let i = 0; i < flow.length; i++) {
          const val = base - i * GAP;
          const item = flow[i];
          if (item === null) {
            folderOrder[dragId] = val;
          } else {
            folderOrder[item.id] = val;
          }
        }
        await saveFolderOrder();
        return;
      }
      let newOrder: number;
      if (prevOrder !== null && nextOrder !== null) {
        newOrder = (prevOrder + nextOrder) / 2;
      } else if (prevOrder !== null) {
        newOrder = prevOrder - GAP;
      } else if (nextOrder !== null) {
        newOrder = nextOrder + GAP;
      } else {
        newOrder = Date.now();
      }
      folderOrder[dragId] = newOrder;
      await saveFolderOrder();
    }

    // #49: Explorer's own multi-selection. A plugin cannot set Joplin's note
    // selection, so these act on the ids the panel sends. The native commands
    // used here (setTags, moveToFolder, exportNotes) all take a list.
    async function handleMultiAction(msg: any): Promise<void> {
      const ids: string[] = Array.isArray(msg.ids) ? msg.ids.map(String).filter(Boolean) : [];
      if (!ids.length) return;
      try {
        switch (msg.action) {
          case 'setTags':
            await joplin.commands.execute('setTags', ids);
            break;
          case 'move':
            await joplin.commands.execute('moveToFolder', ids);
            break;
          case 'pin':
            for (const id of ids) {
              if (!pinnedItems.some(p => p.id === id)) pinnedItems.push({ id, type: 'note' });
            }
            await savePinned();
            break;
          case 'unpin':
            pinnedItems = pinnedItems.filter(p => ids.indexOf(p.id) < 0);
            await savePinned();
            break;
          case 'toggleTodo': {
            // Like a group of checkboxes: complete the open ones first, and
            // only reopen when every selected to-do is already done.
            const todos: any[] = [];
            for (const id of ids) {
              const n = await joplin.data.get(['notes', id], { fields: ['id', 'is_todo', 'todo_completed'] });
              if (n && n.is_todo) todos.push(n);
            }
            const value = todos.some(n => !n.todo_completed) ? Date.now() : 0;
            for (const n of todos) {
              if (!!n.todo_completed !== !!value) await joplin.data.put(['notes', n.id], null, { todo_completed: value });
            }
            break;
          }
          case 'export': {
            const dirs = await joplin.views.dialogs.showOpenDialog({ properties: ['openDirectory'] });
            const dir = Array.isArray(dirs) ? dirs[0] : dirs;
            const fmt = msg.format || 'md';
            if (dir && fmt === 'jex') {
              const tmp = await nodeFs.promises.mkdtemp(nodePath.join(nodeOs.tmpdir(), 'joplin-explorer-jex-'));
              try {
                await joplin.commands.execute('exportNotes', ids, 'raw', tmp);
                await writeTarFromDir(tmp, await jexPathIn(dir, 'Notes ' + new Date().toISOString().slice(0, 10)));
              } finally {
                await nodeFs.promises.rm(tmp, { recursive: true, force: true });
              }
            } else if (dir && fmt === 'html_file') {
              await exportNotesAsHtmlFiles(ids, dir);
            } else if (dir && fmt === 'html') {
              await exportHtmlDir(dir, (target) => joplin.commands.execute('exportNotes', ids, 'html', target));
            } else if (dir) {
              await joplin.commands.execute('exportNotes', ids, fmt, dir);
            }
            break;
          }
          case 'delete':
            if (await showNativeConfirm(String(t.confirmDeleteNotes).split('{n}').join(String(ids.length)))) {
              for (const id of ids) await joplin.data.delete(['notes', id]);
            }
            break;
        }
      } catch (e) {
        console.error('Joplin Explorer: multiAction error', msg.action, e);
        if (msg.action === 'export') {
          await showNativeInfo(t.exportFailed || 'Export failed', String(e && (e as any).message ? (e as any).message : e));
        }
      }
      await refreshPanel();
    }

    async function handleDragDrop(msg: any): Promise<void> {

        try {
          const dragId = msg.dragId;
          const dragType = msg.dragType;
          const targetId = msg.targetId;
          const position = msg.position; // 'into', 'above', 'below'

          if (dragType === 'note' && Array.isArray(msg.dragIds) && msg.dragIds.length > 1) {
            // Several notes (#49): always a plain move into the target folder,
            // or into the target note's folder. No exact slot in manual sort.
            const destId = folderById[targetId]
              ? targetId
              : (await joplin.data.get(['notes', targetId], { fields: ['parent_id'] })).parent_id;
            for (const nid of msg.dragIds) {
              if (nid !== targetId) await joplin.data.put(['notes', nid], null, { parent_id: destId });
            }
          } else if (dragType === 'note') {
            const targetIsFolder = !!folderById[targetId];
            if (targetIsFolder) {
              // Dropping a note anywhere on a folder means "move into it"
              // (above/below on a folder edge is treated the same, so a note
              // dropped near a folder's border still lands inside it).
              await joplin.data.put(['notes', dragId], null, { parent_id: targetId });
            } else {
              // Target is a note. Only reorder to an exact slot when the panel
              // is actually in manual sort - otherwise the sort decides the
              // position and we just move the note into the target's folder.
              // The gate lives here (not in the webview) so a stale/missing
              // data-sort attribute can't silently drop us into a plain move
              // that bumps updated_time and makes the note jump to the top.
              const targetNote = await joplin.data.get(['notes', targetId], { fields: ['parent_id'] });
              if (currentSort === 'manual' && (position === 'above' || position === 'below')) {
                await reorderNoteToPosition(dragId, targetId, position);
              } else {
                await joplin.data.put(['notes', dragId], null, { parent_id: targetNote.parent_id });
              }
            }
          } else if (dragType === 'folder') {
            const targetIsFolder = !!folderById[targetId];
            if (position === 'into') {
              if (targetIsFolder && dragId !== targetId) {
                await joplin.data.put(['folders', dragId], null, { parent_id: targetId });
              }
            } else if (targetIsFolder && (position === 'above' || position === 'below')) {
              // Reorder among the target's siblings (and reparent if the target
              // lives under a different parent). Folder order is honoured in
              // every sort mode since folders have no time/title sort here.
              await reorderFolderToPosition(dragId, targetId, position);
            }
          }
          await refreshPanel();
        } catch (err) {
          console.error('Notes In List: drag drop error', err);
        }
    }

    await joplin.views.panels.onMessage(panel, async (msg: any) => {
      if (msg.name === 'openConflictNote') {
        await openConflictNote(msg.id);
      } else if (msg.name === 'openNote') {
        selectedNoteId = msg.id;
        await joplin.commands.execute('openNote', msg.id);
        // Locate it in the main tree. We set selectedNoteId above, so the
        // onNoteSelectionChange handler will short-circuit and NOT emit
        // selectNote - emit it here so clicking a note under a tag (or in
        // pinned/search) still jumps the tree to it.
        await joplin.views.panels.postMessage(panel, { name: 'selectNote', id: msg.id });
      } else if (msg.name === 'refresh') {
        await refreshPanel();
      } else if (msg.name === 'toggleFolder') {
        // State bookkeeping only - the webview already toggled the DOM
        // locally. Re-rendering here would refetch everything and reset
        // the scroll position for a simple collapse click.
        if (collapsedFolders[msg.id]) { delete collapsedFolders[msg.id]; }
        else { collapsedFolders[msg.id] = true; }
        saveUiState();
      } else if (msg.name === 'collapseAll') {
        // The webview already collapsed every folder in the DOM locally.
        // We must NOT refreshPanel here: Joplin's setHtml de-dupes identical
        // content, so after a manual (DOM-only) expand the re-rendered
        // "all collapsed" HTML equals the last one sent and the update is
        // silently skipped - making the collapse button appear dead. So we
        // only record state for the next real refresh (mirrors toggleFolder).
        for (const f of allFoldersCache) collapsedFolders[f.id] = true;
        if (Array.isArray(msg.prevCollapsed)) collapseSnapshot = msg.prevCollapsed.map(String);
        // collapseAllScope=allSections (#19): also fold the sections.
        if (msg.sections) { pinnedCollapsed = true; smartCollapsed = true; tagsCollapsed = true; trashCollapsed = true; conflictsCollapsed = true; treeCollapsed = true; }
        saveUiState();
      } else if (msg.name === 'expandAll') {
        // Record-only, like collapseAll. Skeleton expand: the webview keeps
        // leaf folders collapsed and reports them back.
        collapsedFolders = {};
        if (Array.isArray(msg.collapsedIds)) {
          for (const cid of msg.collapsedIds) collapsedFolders[String(cid)] = true;
        }
        // Reopen the sections that Collapse All (allSections scope) folded.
        if (msg.sections) { pinnedCollapsed = false; smartCollapsed = false; tagsCollapsed = false; trashCollapsed = false; conflictsCollapsed = false; treeCollapsed = false; }
        saveUiState();
      } else if (msg.name === 'panelReady') {
        // The webview was (re)created - e.g. after a settings roundtrip -
        // from the last SENT html, which misses DOM-local toggles recorded
        // since. Re-render from the records; identical html is de-duped.
        await refreshPanel();
      } else if (msg.name === 'notePreview') {
        try {
          if ((await joplin.settings.value('hoverPreview')) === false) return;
          const maxLen = Number((await joplin.settings.value('hoverPreviewLength'))) || 200;
          const pv = await joplin.data.get(['notes', msg.id], { fields: ['id', 'title', 'body', 'is_todo', 'user_created_time', 'user_updated_time'], include_deleted: '1' });
          if (!pv) return;
          // Crude markdown strip - enough for a plain-text snippet.
          const snippet = String(pv.body || '')
            .replace(/```[\s\S]*?```/g, ' ')
            .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
            .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
            .replace(/^#{1,6}\s+/gm, '')
            .replace(/[`*_>~]/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, maxLen);
          await joplin.views.panels.postMessage(panel, {
            name: 'notePreview', id: msg.id, title: pv.title || '(untitled)',
            created: pv.user_created_time || 0,
            updated: pv.user_updated_time || 0,
            isTodo: !!pv.is_todo,
            size: String(pv.body || '').length,
            snippet,
          });
        } catch (_) { /* note gone - no preview */ }
      } else if (msg.name === 'refreshView') {
        await refreshPanel();
      } else if (msg.name === 'newNotebook') {
        // Native "Create notebook" dialog (name focus + icon picker), #16.
        // parentId REQUIRED on newer Joplin even for root ('' = top level).
        try {
          await joplin.commands.execute('openFolderDialog', { isNew: true, parentId: '' });
          watchNewFolder();
        } catch (e) {
          console.error('Joplin Explorer: newNotebook error', e);
        }
      } else if (msg.name === 'newNote') {
        await joplin.commands.execute('newNote');
        const nn = await joplin.workspace.selectedNote();
        if (nn) { selectedNoteId = nn.id; expandToFolder(nn.parent_id); }
        await refreshPanel();
      } else if (msg.name === 'newTodo') {
        await joplin.commands.execute('newTodo');
        const nt = await joplin.workspace.selectedNote();
        if (nt) { selectedNoteId = nt.id; expandToFolder(nt.parent_id); }
        await refreshPanel();
      } else if (msg.name === 'manageSmartFolders') {
        await manageSmartFolders();
      } else if (msg.name === 'saveSmartFolder') {
        await saveSearchAsSmartFolder(msg.query, msg.defaultName);
      } else if (msg.name === 'search') {
        await handleSearch(msg);
      } else if (msg.name === 'loadTagNotes') {
        // User clicked a tag in search results -> load its notes
        try {
          const tagId = msg.tagId;
          let notes: any[] = [];
          let p = 1;
          let more = true;
          while (more && notes.length < 100) {
            const r = await joplin.data.get(['tags', tagId, 'notes'], {
              fields: ['id', 'title', 'parent_id', 'is_todo', 'todo_completed'],
              page: p, limit: 50,
            });
            notes = notes.concat(r.items);
            more = r.has_more;
            p++;
          }
          const folderNameMap: { [id: string]: string } = {};
          for (const f of allFoldersCache) folderNameMap[f.id] = f.title;
          const items = notes.map((n: any) => ({
            id: n.id,
            title: n.title || '(untitled)',
            is_todo: n.is_todo,
            todo_completed: n.todo_completed,
            snippet: '',
            folderName: folderNameMap[n.parent_id] || '',
          }));
          await joplin.views.panels.postMessage(panel, { name: 'tagNotes', tagId, notes: items });
        } catch (err) {
          console.error('Joplin Explorer: loadTagNotes error', err);
        }
      } else if (msg.name === 'toggleTagsSection') {
        // State bookkeeping only - the webview toggled the DOM locally.
        tagsCollapsed = !tagsCollapsed;
        saveUiState();
      } else if (msg.name === 'tagFolderNotes') {
        try {
          const notes = await fetchTagNotes(msg.tagId);
          await joplin.views.panels.postMessage(panel, { name: 'tagFolderNotes', tagId: msg.tagId, notes });
        } catch (err) {
          console.error('Joplin Explorer: tagFolderNotes error', err);
        }
      } else if (msg.name === 'tagNoteAdd') {
        // Note dropped onto a tag folder - assign the tag, then push the
        // fresh note list so an expanded tag updates in place.
        try {
          const tagIds = Array.isArray(msg.noteIds) && msg.noteIds.length ? msg.noteIds : [msg.noteId];
          for (const nid of tagIds) await joplin.data.post(['tags', msg.tagId, 'notes'], null, { id: nid });
          const notes = await fetchTagNotes(msg.tagId);
          await joplin.views.panels.postMessage(panel, { name: 'tagFolderNotes', tagId: msg.tagId, notes });
        } catch (err) {
          console.error('Joplin Explorer: tagNoteAdd error', err);
        }
      } else if (msg.name === 'toggleSmartSection') {
        // State bookkeeping only - the webview toggled the DOM locally.
        smartCollapsed = !smartCollapsed;
        saveUiState();
      } else if (msg.name === 'toggleTreeSection') {
        treeCollapsed = !treeCollapsed;
        saveUiState();
      } else if (msg.name === 'smartFolderNotes') {
        try {
          // The search API has no order_by: gather a batch, sort newest
          // first, then apply the configured limit.
          const smartLimit = Math.max(1, Number((await joplin.settings.value('smartFolderLimit'))) || 5);
          if (msg.smartId === 'recent' || msg.smartId === 'todos') {
            const direct = msg.smartId === 'recent'
              ? await fetchRecentNotes(smartLimit)
              : await fetchOpenTodos(smartLimit);
            await attachSmartBadges(direct);
            await joplin.views.panels.postMessage(panel, { name: 'smartFolderNotes', smartId: msg.smartId, notes: direct });
            return;
          }
          let sNotes: any[] = [];
          let sp = 1;
          let sMore = true;
          while (sMore && sNotes.length < 100) {
            const sr = await joplin.data.get(['search'], {
              query: String(msg.query || ''),
              fields: ['id', 'title', 'is_todo', 'todo_completed', 'user_updated_time'],
              page: sp, limit: 50,
            });
            sNotes = sNotes.concat((sr.items || []).map((n: any) => ({
              id: n.id, title: n.title || '(untitled)', is_todo: n.is_todo, todo_completed: n.todo_completed,
              user_updated_time: n.user_updated_time || 0,
            })));
            sMore = sr.has_more;
            sp++;
          }
          sNotes.sort((a, b) => (b.user_updated_time || 0) - (a.user_updated_time || 0));
          const sTop = sNotes.slice(0, smartLimit);
          await attachSmartBadges(sTop);
          await joplin.views.panels.postMessage(panel, { name: 'smartFolderNotes', smartId: msg.smartId, notes: sTop });
        } catch (err) {
          console.error('Joplin Explorer: smartFolderNotes error', err);
        }
      } else if (msg.name === 'toggleConflictsSection') {
        // State bookkeeping only - the webview toggled the DOM locally.
        conflictsCollapsed = !conflictsCollapsed;
        saveUiState();
      } else if (msg.name === 'toggleTrashSection') {
        // State bookkeeping only - the webview toggled the DOM locally.
        trashCollapsed = !trashCollapsed;
        saveUiState();
      } else if (msg.name === 'trashFolderNotes') {
        try {
          let tfNotes: any[] = [];
          let tfp = 1;
          let tfMore = true;
          while (tfMore && tfNotes.length < 200) {
            const tfr = await joplin.data.get(['folders', msg.folderId, 'notes'], {
              fields: ['id', 'title', 'is_todo', 'todo_completed'],
              include_deleted: '1', page: tfp, limit: 50,
            });
            tfNotes = tfNotes.concat((tfr.items || []).map((n: any) => ({
              id: n.id, title: n.title || '(untitled)', is_todo: n.is_todo, todo_completed: n.todo_completed,
            })));
            tfMore = tfr.has_more;
            tfp++;
          }
          await joplin.views.panels.postMessage(panel, { name: 'trashFolderNotes', folderId: msg.folderId, notes: tfNotes });
        } catch (err) {
          console.error('Joplin Explorer: trashFolderNotes error', err);
        }
      } else if (msg.name === 'trashNotes') {
        try {
          const ti = await fetchTrashItems();
          await joplin.views.panels.postMessage(panel, { name: 'trashNotes', folders: ti.folders, notes: ti.notes });
        } catch (err) {
          console.error('Joplin Explorer: trashNotes error', err);
        }
      } else if (msg.name === 'locateFolder') {
        // User clicked a folder in search results -> expand to it in tree
        try {
          expandToFolder(msg.folderId);
          await refreshPanel();
          // Exit search mode and scroll to the target folder
          await joplin.views.panels.postMessage(panel, {
            name: 'exitSearchAndLocate',
            folderId: msg.folderId,
          });
        } catch (err) {
          console.error('Joplin Explorer: locateFolder error', err);
        }
      } else if (msg.name === 'revealNote') {
        // The webview expanded these ancestor folders to reveal a selected
        // note; persist so a later refresh keeps them open (record-only, no
        // re-render - the DOM already reflects it).
        if (Array.isArray(msg.folderIds)) {
          for (const fid of msg.folderIds) delete collapsedFolders[String(fid)];
          saveUiState();
        }
      } else if (msg.name === 'locatePinnedFolder') {
        try {
          expandToFolder(msg.folderId);
          await refreshPanel();
          await joplin.views.panels.postMessage(panel, {
            name: 'scrollToFolder',
            folderId: msg.folderId,
          });
        } catch (err) {
          console.error('Joplin Explorer: locatePinnedFolder error', err);
        }
      } else if (msg.name === 'pinItemAt') {
        // Drop a NON-pinned item anywhere in the pinned body: pin it at that
        // exact position (before/after the hovered pinned row, or appended
        // when dropped on empty space). An already-pinned id just moves.
        try {
          const paId = String(msg.dragId || '');
          if (paId) {
            const paType = msg.dragType === 'folder' ? 'folder' : 'note';
            pinnedItems = pinnedItems.filter(p => p.id !== paId);
            let paIdx = pinnedItems.length;
            if (msg.targetId) {
              const ti = pinnedItems.findIndex(p => p.id === msg.targetId);
              if (ti >= 0) paIdx = ti + (msg.position === 'after' ? 1 : 0);
            }
            pinnedItems.splice(paIdx, 0, { id: paId, type: paType });
            await savePinned();
            await refreshPanel();
          }
        } catch (err) {
          console.error('Joplin Explorer: pinItemAt error', err);
        }
      } else if (msg.name === 'reorderPinned') {
        try {
          const dragId = msg.dragId;
          const targetId = msg.targetId;
          const position = msg.position; // 'before' or 'after'
          const dragIdx = pinnedItems.findIndex(p => p.id === dragId);
          if (dragIdx < 0) return;
          const item = pinnedItems[dragIdx];
          pinnedItems.splice(dragIdx, 1);
          let targetIdx = pinnedItems.findIndex(p => p.id === targetId);
          if (targetIdx < 0) { pinnedItems.push(item); } else {
            if (position === 'after') targetIdx++;
            pinnedItems.splice(targetIdx, 0, item);
          }
          await savePinned();
          await refreshPanel();
        } catch (err) {
          console.error('Joplin Explorer: reorderPinned error', err);
        }
      } else if (msg.name === 'togglePinnedCollapse') {
        // State bookkeeping only - the webview toggled the DOM locally.
        pinnedCollapsed = !pinnedCollapsed;
        saveUiState();
      } else if (msg.name === 'cycleSort') {
        const sortModes = ['updated_desc', 'updated_asc', 'title_asc', 'title_desc', 'manual'];
        const idx = sortModes.indexOf(currentSort);
        currentSort = sortModes[(idx + 1) % sortModes.length];
        try { await joplin.settings.setValue('noteSortMode', currentSort); } catch (_) { /* non-fatal */ }
        await refreshPanel();
      } else if (msg.name === 'syncCancel') {
        // Same call Joplin's own sidebar button makes while a sync is running.
        // execute('synchronize', true) takes the cancel branch (sync.cancel());
        // false schedules a new sync. Passing NOTHING makes the command read
        // state.syncStarted and toggle - which is what this plugin used to do,
        // and why the button could silently cancel instead of starting.
        try {
          await joplin.commands.execute('synchronize', true);
        } catch (e: any) {
          console.error('Joplin Explorer: sync cancel failed', e);
        }
      } else if (msg.name === 'sync') {
        try {
          await joplin.commands.execute('synchronize', false);
        } catch (e: any) {
          console.error('Joplin Explorer: sync command failed', e);
          await joplin.views.panels.postMessage(panel, { name: 'syncState', state: 'error' });
          const msgBody = (e && e.message) ? String(e.message) : String(e);
          await showNativeInfo(t.syncFailed, msgBody);
        }
      } else if (msg.name === 'contextMenu') {
        await handleContextMenu(msg);
      } else if (msg.name === 'dragDrop') {
        await handleDragDrop(msg);
      } else if (msg.name === 'multiAction') {
        await handleMultiAction(msg);
      } else if (msg.name === 'dragToEmpty') {
        try {
          const dragId = msg.dragId;
          const dragType = msg.dragType;
          // Native New-notebook dialog (#16 parity). NOTE: newer Joplin
          // REQUIRES parentId even with isNew (empty string = root) - without
          // it the command throws and, since plugin-host console output is
          // invisible in the window devtools, the failure looks like
          // "nothing happened". That cost a whole debugging session.
          // The dialog doesn't report the created folder, so snapshot ids
          // and poll for the newcomer, then move the dragged item into it.
          const beforeIds = new Set((await getAllFolders()).map((f: any) => f.id));
          await joplin.commands.execute('openFolderDialog', { isNew: true, parentId: '' });
          void (async () => {
            for (let i = 0; i < 240; i++) {
              await new Promise((res) => setTimeout(res, 500));
              try {
                const now = await getAllFolders();
                const created = now.find((f: any) => !beforeIds.has(f.id));
                if (created) {
                  seenFolders[created.id] = true; // panel-created: keep it expanded
                  delete collapsedFolders[created.id];
                  if (dragType === 'note') {
                    const moveIds = Array.isArray(msg.dragIds) && msg.dragIds.length ? msg.dragIds : [dragId];
                    for (const nid of moveIds) await joplin.data.put(['notes', nid], null, { parent_id: created.id });
                  } else if (dragType === 'folder' && dragId !== created.id) {
                    await joplin.data.put(['folders', dragId], null, { parent_id: created.id });
                  }
                  saveUiState();
                  await refreshPanel();
                  return;
                }
              } catch (_) { return; }
            }
          })();
        } catch (err) {
          console.error('Joplin Explorer: drag to empty error', err);
        }
      }
    });

    /* ---------- auto refresh via the data API change-events feed ---------- */
    // GET /events returns item changes since a cursor (verified against the
    // Joplin source: rest/routes/events.ts). Much cheaper and more precise
    // than re-querying: no changes means an empty round-trip every 5s.
    let eventsCursor = '';
    let eventsTimer: any = null;
    let folderSig = '';

    // The events feed only tracks NOTE changes (rest/routes/events.ts), so
    // notebook edits - rename, icon set/clear, moves - never show up in it.
    // A cheap signature over all folders catches those; notebooks number in
    // the dozens, so this is one small query per poll.
    async function foldersChanged(): Promise<boolean> {
      const parts: string[] = [];
      let page = 1;
      let hasMore = true;
      while (hasMore) {
        const r = await joplin.data.get(['folders'], {
          fields: ['id', 'title', 'parent_id', 'icon'],
          page, limit: 100,
        });
        for (const f of (r.items || [])) parts.push(f.id + '' + (f.title || '') + '' + (f.parent_id || '') + '' + (f.icon || ''));
        hasMore = r.has_more;
        page++;
      }
      const sig = parts.sort().join('\n');
      const changed = folderSig !== '' && sig !== folderSig;
      folderSig = sig;
      return changed;
    }

    // Tag changes have NO events (the /events feed tracks notes only, and
    // note_tag associations don't touch the note row), so the auto-refresh
    // poll fingerprints two cheap things instead:
    // 1. the SELECTED note's tag ids - tagging/untagging happens on the open
    //    note in practice, and it's one request;
    // 2. the tags table (id/title/updated_time) - create/rename/delete from
    //    anywhere, one request per 100 tags.
    let selTagNote = '';
    let selTagIds: string | null = null;
    let tagsTableSig: string | null = null;
    async function tagsChanged(): Promise<boolean> {
      let changed = false;
      try {
        if (selectedNoteId) {
          const r = await joplin.data.get(['notes', selectedNoteId, 'tags'], { fields: ['id'], limit: 100 });
          const ids = (r.items || []).map((x: any) => x.id).sort().join(',');
          // Only a change on the SAME note counts - switching notes just reseeds.
          if (selectedNoteId === selTagNote && selTagIds !== null && selTagIds !== ids) changed = true;
          selTagNote = selectedNoteId;
          selTagIds = ids;
        }
      } catch (_) { /* ignore */ }
      try {
        let sig = '';
        let tp = 1;
        let tMore = true;
        while (tMore && tp <= 5) {
          const r = await joplin.data.get(['tags'], { fields: ['id', 'title', 'updated_time'], page: tp, limit: 100 });
          for (const tg of (r.items || [])) sig += tg.id + (tg.title || '') + tg.updated_time + ';';
          tMore = r.has_more;
          tp++;
        }
        if (tagsTableSig !== null && tagsTableSig !== sig) changed = true;
        tagsTableSig = sig;
      } catch (_) { /* ignore */ }
      return changed;
    }

    async function pollEvents(): Promise<void> {
      try {
        if (!eventsCursor) {
          const init = await joplin.data.get(['events']);
          eventsCursor = String(init.cursor || '');
          await foldersChanged(); // seed the folder signature
          await tagsChanged();    // seed the tag signatures
          return;
        }
        let relevant = false;
        let guard = 0;
        while (guard++ < 20) {
          const r = await joplin.data.get(['events'], { cursor: eventsCursor });
          for (const ch of (r.items || [])) {
            // Skip pure updates of the selected note - that's the editor's
            // autosave, and the panel already tracks it via onNoteChange.
            if (Number(ch.type) === 2 && ch.item_id === selectedNoteId) continue;
            relevant = true;
          }
          if (r.cursor) eventsCursor = String(r.cursor);
          if (!r.has_more) break;
        }
        if (!relevant && await foldersChanged()) relevant = true;
        if (!relevant && await tagsChanged()) relevant = true;
        if (relevant) scheduleRefreshPanel(300);
      } catch (err) {
        // Events API unavailable (older Joplin) - disable quietly.
        if (eventsTimer) { clearInterval(eventsTimer); eventsTimer = null; }
        console.warn('Joplin Explorer: change-events polling disabled', err);
      }
    }

    async function applyAutoRefreshSetting(): Promise<void> {
      const on = (await joplin.settings.value('autoRefresh')) !== false;
      if (eventsTimer) { clearInterval(eventsTimer); eventsTimer = null; }
      if (on) {
        eventsCursor = '';
        await pollEvents(); // grab the initial cursor right away
        eventsTimer = setInterval(pollEvents, 5000);
      }
    }
    await applyAutoRefreshSetting();

    // Register CSV as first-class import modules (#14): both variants appear
    // in File > Import too. Formats differ ('csv' / 'csv_code') to avoid
    // registry collisions, but fullLabel shows the pre-underscore part so
    // both read "CSV - ...". Guarded: interop API may be absent on old cores.
    // NOTE: the plugin sandbox proxies joplin.* - do NOT stash namespaces in
    // variables or probe methods with property access (the proxy accumulates
    // path segments and the call breaks). Always call the full chain directly.
    try {
      {
        const csvImport = (asTable: boolean) => async (ctx: any) => {
          const src = String(ctx.sourcePath || '');
          const raw = decodeTextFile(nodeFs.readFileSync(src));
          const title = nodePath.basename(src).replace(/\.(csv|tsv)$/i, '');
          const body = asTable
            ? csvToMarkdownTable(raw, /\.tsv$/i.test(src) ? '\t' : ',')
            : '```csv\n' + raw.replace(/```/g, '`​``') + (raw.endsWith('\n') ? '' : '\n') + '```\n';
          const destId = (ctx.options && ctx.options.destinationFolderId) || '';
          const payload: any = { title, body };
          if (destId) payload.parent_id = destId;
          await joplin.data.post(['notes'], null, payload);
        };
        // Native menu renders "CSV - <description>", so strip our context
        // menu labels' own "CSV → " prefix to avoid "CSV - CSV → ...".
        const csvDesc = (s: string, fb: string) => (s || fb).replace(/^\s*CSV\s*→\s*/i, '');
        await (joplin as any).interop.registerImportModule({
          format: 'csv', description: csvDesc(t.impFmtCsvTable, 'Markdown table'),
          fileExtensions: ['csv', 'tsv'], sources: ['file'], isNoteArchive: false,
          onExec: csvImport(true),
        });
        await (joplin as any).interop.registerImportModule({
          format: 'csv_code', description: csvDesc(t.impFmtCsvCode, 'Code block'),
          fileExtensions: ['csv', 'tsv'], sources: ['file'], isNoteArchive: false,
          onExec: csvImport(false),
        });
        console.info('Joplin Explorer: CSV import modules registered');
      }
    } catch (e) {
      console.warn('Joplin Explorer: CSV import module registration failed (older Joplin without joplin.interop? context-menu CSV import still works)', e);
    }

    await joplin.workspace.onNoteSelectionChange(async () => {
      const note = await joplin.workspace.selectedNote();
      if (note && note.id !== selectedNoteId) {
        selectedNoteId = note.id;
        await joplin.views.panels.postMessage(panel, { name: 'selectNote', id: note.id });
      }
    });

    await joplin.workspace.onNoteChange(async (event: any) => {
      if (event && event.id) scheduleNoteUpdate(event.id);
      else scheduleRefreshPanel();
    });

    // One user-visible "sync" can be SEVERAL Synchronizer rounds: after
    // emitting SyncComplete, Joplin checks for items that still need syncing
    // and schedules another round if there are any (15s later on desktop).
    // Reporting the first SyncComplete as finished is what made this button
    // disagree with Joplin's own status. Completion is therefore held back
    // briefly, and a SyncStart arriving inside the window cancels it. The
    // window is short on purpose: it absorbs rounds that re-fire immediately,
    // and it deliberately does NOT try to cover the 15s follow-up - waiting
    // that long would freeze the button after every ordinary single-round
    // sync, which is worse than the flicker it would prevent.
    //
    // This CANNOT be made exact: attachment downloads and decryption run
    // outside the Synchronizer and emit no plugin events at all. The panel
    // only ever speaks for the rounds it can see - hence t.syncTip.
    const SYNC_SETTLE_MS = 800;
    let syncSettleTimer: any = null;

    try {
      await joplin.workspace.onSyncStart(async () => {
        if (syncSettleTimer) { clearTimeout(syncSettleTimer); syncSettleTimer = null; }
        await joplin.views.panels.postMessage(panel, { name: 'syncState', state: 'syncing' });
      });
    } catch (err) {
      console.warn('Joplin Explorer: onSyncStart not available', err);
    }

    try {
      await joplin.workspace.onSyncComplete(async (event: any) => {
        const withErrors = !!(event && event.withErrors);
        await refreshPanel();
        if (syncSettleTimer) clearTimeout(syncSettleTimer);
        syncSettleTimer = setTimeout(() => {
          syncSettleTimer = null;
          void joplin.views.panels.postMessage(panel, {
            name: 'syncState',
            state: withErrors ? 'error' : 'done',
          });
        }, SYNC_SETTLE_MS);
        if (withErrors) {
          await showNativeInfo(t.syncFailed,
            'Joplin reported errors during synchronisation. Open the Synchronisation Status screen (Tools → Synchronisation Status) to see the details.');
        }
      });
    } catch (err) {
      console.warn('Joplin Explorer: onSyncComplete not available', err);
    }

    await refreshPanel();
  },
});
