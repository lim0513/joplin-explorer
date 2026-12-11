/* Webview script for Notes In List panel */

// Persist scroll position across setHtml calls
var _savedScrollTop = 0;
var _isFirstRender = true;

function postMsg(msg) {
  webviewApi.postMessage(msg);
}

// Announce (re)creation so the backend re-renders from its state records -
// a recreated webview otherwise replays the stale last-sent html.
postMsg({ name: 'panelReady' });

// Tag paths are user data and land inside attribute selectors ($, ., /, quotes
// are all legal in a tag name), so escape what would break the selector.
function cssEscapeAttr(v) {
  return String(v == null ? '' : v).replace(/(["\\])/g, '\\$1');
}

// #54: trash rows were 34 + 16 * depth px. Same formula over the indent
// variables: base + 8, and a step 2px narrower than the tree's, so the
// defaults (26 / 18) give exactly the old pixels.
function trashIndent(depth) {
  return depth > 0
    ? 'calc(var(--indent-base, 26px) + 8px + ' + depth + ' * (var(--indent-step, 18px) - 2px))'
    : 'calc(var(--indent-base, 26px) + 8px)';
}

function currentSortMode() {
  var root = document.getElementById('notes-in-list-root');
  return root ? (root.dataset.sort || '') : '';
}

// Save scroll position continuously
document.addEventListener('scroll', function(e) {
  if (e.target && e.target.id === 'tree-container') {
    _savedScrollTop = e.target.scrollTop;
  }
}, true);

// Observe DOM changes to restore scroll position after setHtml
var _observer = new MutationObserver(function() {
  var container = document.getElementById('tree-container');
  if (!container) return;

  if (_isFirstRender) {
    _isFirstRender = false;
    var selected = container.querySelector('.tree-item.note.selected');
    if (selected) {
      setTimeout(function() {
        selected.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      }, 30);
    }
  } else {
    container.scrollTop = _savedScrollTop;
  }
  applyHeaderStacking();
  restoreSearchAfterRefresh();
});
_observer.observe(document.body, { childList: true, subtree: true });

function loadI18n() {
  var root = document.getElementById('notes-in-list-root');
  if (root && root.dataset.i18n) {
    try { window._i18n = JSON.parse(root.dataset.i18n); } catch(e) {}
  }
}

function T(key) {
  if (!window._i18n) loadI18n();
  return (window._i18n && window._i18n[key]) || key;
}

function getPinnedData() {
  var root = document.getElementById('notes-in-list-root');
  if (root && root.dataset.pinned) {
    try { return JSON.parse(root.dataset.pinned); } catch(e) {}
  }
  return [];
}

function isPinned(id) {
  var data = getPinnedData();
  for (var i = 0; i < data.length; i++) {
    if (data[i].id === id) return true;
  }
  return false;
}

// Inline input dialog (replaces prompt() which may not work in webview)
function showInlineInput(label, defaultValue, callback) {
  var existing = document.getElementById('inline-input-overlay');
  if (existing) existing.remove();

  var overlay = document.createElement('div');
  overlay.id = 'inline-input-overlay';
  overlay.className = 'inline-input-overlay';
  overlay.innerHTML = '<div class="inline-input-dialog">'
    + '<div class="inline-input-label">' + label + '</div>'
    + '<input class="inline-input-field" type="text" value="' + (defaultValue || '').replace(/"/g, '&quot;') + '" />'
    + '<div class="inline-input-buttons">'
    + '<button class="inline-input-ok">OK</button>'
    + '<button class="inline-input-cancel">' + (T('cancel') || 'Cancel') + '</button>'
    + '</div></div>';

  document.body.appendChild(overlay);

  var input = overlay.querySelector('.inline-input-field');
  input.focus();
  input.select();

  function submit() {
    var val = input.value;
    overlay.remove();
    callback(val);
  }
  function cancel() {
    overlay.remove();
    callback(null);
  }

  overlay.querySelector('.inline-input-ok').addEventListener('click', submit);
  overlay.querySelector('.inline-input-cancel').addEventListener('click', cancel);
  input.addEventListener('keydown', function(e) {
    if (e.key === 'Enter') submit();
    if (e.key === 'Escape') cancel();
  });
  overlay.addEventListener('click', function(e) {
    if (e.target === overlay) cancel();
  });
}

// Fade/slide-in for interactively expanded containers. Applied only from
// user toggles so full re-renders don't flash the whole tree.
function animateExpand(el) {
  if (!el) return;
  el.classList.remove('anim-expand');
  void el.offsetWidth; // restart the animation
  el.classList.add('anim-expand');
}

// Collapse/expand a folder entirely in the DOM (icons swap via CSS on the
// .collapsed class). The backend is only notified for state bookkeeping.
function toggleFolderLocal(item, id) {
  var collapsed = item.classList.toggle('collapsed');
  var children = document.querySelector('.children[data-folder-id="' + id + '"]');
  if (children) children.classList.toggle('collapsed', collapsed);
  if (!collapsed) animateExpand(children);
  var toggle = item.querySelector('.toggle');
  if (toggle) {
    toggle.textContent = collapsed ? '\u25B6' : '\u25BC';
    toggle.classList.toggle('expanded', !collapsed);
  }
}

// Collapse EVERY main-tree folder in the DOM directly. Done locally (not via a
// backend refresh) because Joplin's setHtml de-dupes identical HTML: after a
// manual expand the re-rendered "all collapsed" tree matches the last one sent
// and the update is skipped, so the button would appear dead. Pinned items
// (.pinned-item) have no children container and are left untouched.
function collapseAllLocal() {
  // Scoped to #main-tree: trash folders, smart folders and tag rows have
  // their own toggle logic - flipping their arrows here desynced them.
  var container = document.getElementById('main-tree');
  if (!container) return;
  container.querySelectorAll('.tree-item.folder').forEach(function(item) {
    item.classList.add('collapsed');
    var toggle = item.querySelector('.toggle');
    if (toggle) { toggle.textContent = '\u25B6'; toggle.classList.remove('expanded'); }
  });
  container.querySelectorAll('.children').forEach(function(ch) {
    ch.classList.add('collapsed');
  });
}

// Collapse or expand the four section headers (pinned / smart / tags / trash)
// in the DOM, for the "collapse all sections" scope (#19). Returns true if any
// section was present. Backend records the state via the collapse/expand msg.
function setSectionsCollapsed(collapsed) {
  var pairs = [
    ['pinned-header', 'pinned-body'],
    ['smart-header', 'smart-body'],
    ['tree-header', 'main-tree'],
    ['tags-header', 'tags-body'],
    ['trash-header', 'trash-children'],
    ['conflicts-header', 'conflict-children'],
  ];
  var any = false;
  for (var i = 0; i < pairs.length; i++) {
    var hdr = document.getElementById(pairs[i][0]);
    var body = document.getElementById(pairs[i][1]);
    if (!hdr) continue;
    any = true;
    hdr.classList.toggle('collapsed', collapsed);
    if (body) body.classList.toggle('collapsed', collapsed);
    var arr = hdr.querySelector('.toggle');
    if (arr) arr.textContent = collapsed ? '▶' : '▼';
  }
  return any;
}

function collapseScope() {
  var root = document.getElementById('notes-in-list-root');
  return root ? (root.dataset.collapseScope || 'notebooksOnly') : 'notebooksOnly';
}

// Stacked sticky section headers (#31/#36): each header gets a cumulative
// top offset (headers passed stack under each other at the top) AND a
// cumulative bottom offset (upcoming headers park at the bottom edge). With
// both set, position:sticky produces the accordion effect natively - no
// scroll listener. Recomputed after every render; heights are measured, so
// spacing/font settings are respected. Opt-out via the stackSectionHeaders
// setting (root data attribute), which falls back to the plain CSS sticky.
// Toggling a section never re-renders (DOM-local), so re-derive the offsets
// after any header click - heights are pinned by CSS now, but this keeps the
// stack correct even if future changes let header sizes vary again.
document.addEventListener('click', function(e) {
  if (e.target && e.target.closest && e.target.closest('.pinned-section-header, .smart-section-header, .tree-section-header, .tags-section-header, .trash-section-header, .conflicts-section-header')) {
    requestAnimationFrame(applyHeaderStacking);
  }
});

function applyHeaderStacking() {
  var root = document.getElementById('notes-in-list-root');
  var stacked = root && root.dataset.stackHeaders === '1';
  var sel = '.pinned-section-header, .smart-section-header, .tree-section-header, .tags-section-header, .trash-section-header, .conflicts-section-header';
  var headers = [];
  document.querySelectorAll(sel).forEach(function(h) {
    headers.push(h);
  });
  if (!stacked) {
    headers.forEach(function(h) { h.style.top = ''; h.style.bottom = ''; });
    return;
  }
  // Stacked mode zeroes the section margins (CSS), so flow spacing equals
  // parked spacing and no gap compensation is needed - offsets are plain
  // cumulative sums of the (uniform) header heights.
  var heights = headers.map(function(h) { return h.offsetHeight; });
  for (var i = 0; i < headers.length; i++) {
    var above = 0;
    for (var a = 0; a < i; a++) above += heights[a];
    var below = 0;
    for (var b = i + 1; b < headers.length; b++) below += heights[b];
    headers[i].style.top = above + 'px';
    headers[i].style.bottom = below + 'px';
  }
}

// Skeleton expand: unfold the whole FOLDER hierarchy but keep leaf folders
// (no sub-notebooks) collapsed, so note rows mostly stay hidden and the
// tree doesn't explode in length. Returns the ids left collapsed so the
// backend can record matching state. (Mixed folders that hold notes AND
// sub-notebooks do reveal their direct notes - that's inherent to the tree.)
function expandAllLocal() {
  var container = document.getElementById('main-tree');
  if (!container) return [];
  var stillCollapsed = [];
  container.querySelectorAll('.tree-item.folder').forEach(function(item) {
    var fid = item.dataset.id;
    var kids = document.querySelector('.children[data-folder-id="' + fid + '"]');
    var hasSubfolder = kids && kids.querySelector('.tree-item.folder');
    var toggle = item.querySelector('.toggle');
    if (hasSubfolder) {
      item.classList.remove('collapsed');
      if (kids) kids.classList.remove('collapsed');
      if (toggle) { toggle.textContent = '\u25BC'; toggle.classList.add('expanded'); }
    } else {
      item.classList.add('collapsed');
      if (kids) kids.classList.add('collapsed');
      if (toggle) { toggle.textContent = '\u25B6'; toggle.classList.remove('expanded'); }
      if (fid) stillCollapsed.push(fid);
    }
  });
  return stillCollapsed;
}

// Apply an exact collapsed set to the main tree (Expand All modes
// 'restore' and 'all'). Returns the ids actually left collapsed.
function applyCollapsedSet(ids) {
  var set = {};
  for (var ai = 0; ai < ids.length; ai++) set[ids[ai]] = true;
  var applied = [];
  var container = document.getElementById('main-tree');
  if (!container) return applied;
  container.querySelectorAll('.tree-item.folder').forEach(function(item) {
    var fid = item.dataset.id;
    var kids = document.querySelector('.children[data-folder-id="' + fid + '"]');
    var toggle = item.querySelector('.toggle');
    var collapse = !!set[fid];
    item.classList.toggle('collapsed', collapse);
    if (kids) kids.classList.toggle('collapsed', collapse);
    if (toggle) { toggle.textContent = collapse ? '\u25B6' : '\u25BC'; toggle.classList.toggle('expanded', !collapse); }
    if (collapse && fid) applied.push(fid);
  });
  return applied;
}

// Snapshot taken by the Collapse All click (webview copy; the backend keeps
// the authoritative one across re-renders via the root dataset).
var _collapseSnapshot = null;

// Expand every collapsed ancestor of a tree row directly in the DOM.
// Needed before scrolling to a located folder: after a local collapse-all
// the backend's re-rendered HTML can be IDENTICAL to the last HTML it sent
// (Joplin's setHtml de-dupes), so no re-render happens, the DOM stays
// collapsed, and scrollIntoView on the hidden target row silently no-ops.
function expandAncestorsLocal(el) {
  var expanded = [];
  var ch = el.closest('.children');
  while (ch) {
    if (ch.classList.contains('collapsed')) { ch.classList.remove('collapsed'); if (ch.dataset.folderId) expanded.push(ch.dataset.folderId); }
    var row = document.querySelector('.tree-item.folder:not(.pinned-item)[data-id="' + ch.dataset.folderId + '"]');
    if (row) {
      row.classList.remove('collapsed');
      var tg = row.querySelector('.toggle');
      if (tg) { tg.textContent = '\u25BC'; tg.classList.add('expanded'); }
    }
    ch = ch.parentElement ? ch.parentElement.closest('.children') : null;
  }
  return expanded;
}

// ---- hover preview ----
var _hoverTimer = null;
var _hoverNoteId = '';

function hidePreview() {
  if (_hoverTimer) { clearTimeout(_hoverTimer); _hoverTimer = null; }
  _hoverNoteId = '';
  var pv = document.getElementById('note-preview');
  if (pv) pv.remove();
}

// #55: notebooks have no hover card, so a name cut off with "..." shows in
// full as a tooltip - only when it really is cut off. Notes get the same
// when the hover card is turned off. Rows whose title the host set itself
// (tags: their full path) are left alone.
document.addEventListener('mouseover', function(e) {
  var el = e.target;
  if (el && el.nodeType === 3) el = el.parentElement;
  var row = el && el.closest ? el.closest('#tree-container .tree-item') : null;
  if (!row) return;
  if (row.classList.contains('note') && hoverPreviewEnabled()) return;
  if (row.hasAttribute('title') && !row.dataset.autoTitle) return;
  var label = row.querySelector('.label');
  if (!label) return;
  if (label.scrollWidth > label.clientWidth + 1) {
    row.title = label.textContent;
    row.dataset.autoTitle = '1';
  } else if (row.dataset.autoTitle) {
    row.removeAttribute('title');
    delete row.dataset.autoTitle;
  }
}, true);

function hoverPreviewEnabled() {
  var root = document.getElementById('notes-in-list-root');
  return !root || root.dataset.hoverPreview !== '0';
}

// #57: delay and position come from settings, stamped on the root.
function hoverPreviewDelay() {
  var root = document.getElementById('notes-in-list-root');
  var ms = root ? parseInt(root.dataset.hoverDelay || '', 10) : NaN;
  return isFinite(ms) && ms >= 100 ? ms : 450;
}
function hoverPreviewDocked() {
  var root = document.getElementById('notes-in-list-root');
  return !!root && root.dataset.hoverPos === 'bottom';
}

document.addEventListener('mouseover', function(e) {
  if (!hoverPreviewEnabled()) return;
  // No previews while a context menu is open - they'd fight for attention.
  if (document.getElementById('ctx-menu')) { hidePreview(); return; }
  var row = e.target.closest ? e.target.closest('.tree-item.note') : null;
  if (!row) { hidePreview(); return; }
  var id = row.dataset.id;
  if (!id || id === _hoverNoteId) return;
  hidePreview();
  _hoverNoteId = id;
  _hoverTimer = setTimeout(function() {
    if (_hoverNoteId === id && !document.querySelector('.tree-item.dragging')) {
      postMsg({ name: 'notePreview', id: id });
    }
  }, hoverPreviewDelay());
});

document.addEventListener('scroll', function() { hidePreview(); }, true);
// #57: leaving the panel used to keep the card up until the pointer came back
// onto another row; a card that stays over the list was half the complaint.
document.documentElement.addEventListener('mouseleave', function() { hidePreview(); });
document.addEventListener('mousedown', function() { hidePreview(); });
document.addEventListener('dragstart', function() { hidePreview(); });

function showPreview(m) {
  if (m.id !== _hoverNoteId) return; // hover moved on
  if (document.getElementById('ctx-menu')) return; // menu open - stay quiet
  var row = document.querySelector('.tree-item.note[data-id="' + m.id + '"]');
  if (!row || !row.matches(':hover')) return;
  var old = document.getElementById('note-preview');
  if (old) old.remove();
  function fmtTime(ts) {
    if (!ts) return '';
    var d = new Date(ts);
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2)
      + ' ' + ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }
  var pv = document.createElement('div');
  pv.id = 'note-preview';
  var titleEl = document.createElement('div');
  titleEl.className = 'note-preview-title';
  titleEl.textContent = m.title;
  pv.appendChild(titleEl);
  var metaEl = document.createElement('div');
  metaEl.className = 'note-preview-meta';
  var lines = [
    T('pvType') + ': ' + (m.isTodo ? T('pvTodo') : T('pvNote')) + ' \u00B7 ' + T('pvSize') + ': ' + (m.size || 0) + ' ' + T('pvChars'),
    T('pvCreated') + ': ' + fmtTime(m.created),
    T('pvUpdated') + ': ' + fmtTime(m.updated),
  ];
  for (var li = 0; li < lines.length; li++) {
    var lineEl = document.createElement('div');
    lineEl.textContent = lines[li];
    metaEl.appendChild(lineEl);
  }
  pv.appendChild(metaEl);
  var bodyEl = document.createElement('div');
  bodyEl.className = 'note-preview-body';
  bodyEl.textContent = m.snippet || '';
  if (m.snippet) pv.appendChild(bodyEl);
  var rect = row.getBoundingClientRect();
  if (hoverPreviewDocked()) {
    // Full panel width, just above the bottom bar (or the panel's bottom
    // edge when the sync button is hidden). When the hovered note itself
    // sits in that area, dock at the top of the list instead, so the card
    // never covers the row being pointed at.
    pv.className = 'docked';
    document.body.appendChild(pv);
    var pvH = pv.getBoundingClientRect().height;
    var bar = document.querySelector('.bottom-bar');
    var limit = bar ? bar.getBoundingClientRect().top : window.innerHeight;
    var dockTop = limit - 8 - pvH;
    if (rect.bottom > dockTop - 4) {
      var tc = document.getElementById('tree-container');
      dockTop = (tc ? tc.getBoundingClientRect().top : 0) + 8;
    }
    pv.style.top = Math.max(8, dockTop) + 'px';
    return;
  }
  document.body.appendChild(pv);
  var pvRect = pv.getBoundingClientRect();
  var top = rect.bottom + 4;
  if (top + pvRect.height > window.innerHeight - 8) top = Math.max(8, rect.top - pvRect.height - 4);
  pv.style.top = top + 'px';
  pv.style.left = Math.max(8, Math.min(rect.left + 20, window.innerWidth - pvRect.width - 8)) + 'px';
}

// Close popups when focus leaves the panel (clicks in the editor or any
// other part of the app never bubble into this webview).
window.addEventListener('blur', function() {
  var openMenu = document.getElementById('ctx-menu');
  if (openMenu) openMenu.remove();
  hidePreview();
});

// ---- Single click dispatcher ----
// One listener instead of five separate document-level click handlers whose
// behaviour silently depended on registration order (the old chain removed
// the context menu in one listener and then handled the click on the
// already-detached menu item in another).
document.addEventListener('click', function(e) {
  // 1. Context menu item: act, close menu, done.
  var ctxItem = e.target.closest('.ctx-item');
  if (ctxItem) {
    if (ctxItem.dataset.smartOpen) {
      var om = document.getElementById('ctx-menu');
      if (om) om.remove();
      // Only a custom rule's name is offered back when saving: re-saving under
      // it replaces the rule, which is the edit round trip. A built-in's name
      // would just create a same-named custom folder.
      runSearch(ctxItem.dataset.query || '', ctxItem.dataset.custom === '1' ? (ctxItem.dataset.title || '') : '');
      return;
    }
    // Toolbar dropdown entries post their message name directly.
    if (ctxItem.dataset.msg) {
      postMsg({ name: ctxItem.dataset.msg });
      var tmenu = document.getElementById('ctx-menu');
      if (tmenu) tmenu.remove();
      return;
    }
    // Drill-in submenu: swap the menu content to the format list; the back
    // row restores the stashed main menu. Neither closes the menu.
    if (ctxItem.classList.contains('ctx-drill')) {
      var menuEl = document.getElementById('ctx-menu');
      // Each drill row's template is its immediate next sibling - REQUIRED
      // now that one menu can hold several drills (Export + Import).
      var tpl = (ctxItem.nextElementSibling && ctxItem.nextElementSibling.classList.contains('ctx-export-template'))
        ? ctxItem.nextElementSibling
        : (menuEl ? menuEl.querySelector('.ctx-export-template') : null);
      if (menuEl && tpl) {
        window._ctxMainHtml = menuEl.innerHTML;
        menuEl.innerHTML = '<div class="ctx-item ctx-back">\u25C2 ' + (tpl.dataset.title || '') + '</div>'
          + '<div class="ctx-sep"></div>' + tpl.innerHTML;
      }
      return;
    }
    if (ctxItem.classList.contains('ctx-back')) {
      var menuBack = document.getElementById('ctx-menu');
      if (menuBack && window._ctxMainHtml) menuBack.innerHTML = window._ctxMainHtml;
      return;
    }
    if (ctxItem.dataset.multi) {
      postMsg({ name: 'multiAction', action: ctxItem.dataset.multi, ids: _multi.slice(), format: ctxItem.dataset.format });
      var mm = document.getElementById('ctx-menu');
      if (mm) mm.remove();
      return;
    }
    if (!ctxItem.dataset.action) return;
    postMsg({
      name: 'contextMenu',
      action: ctxItem.dataset.action,
      id: ctxItem.dataset.id,
      itemType: ctxItem.dataset.type,
      tagId: ctxItem.dataset.tagId,
      format: ctxItem.dataset.format,
    });
    var openMenu = document.getElementById('ctx-menu');
    if (openMenu) openMenu.remove();
    return;
  }

  // 2. Any other click closes an open context menu.
  var existingMenu = document.getElementById('ctx-menu');
  if (existingMenu) existingMenu.remove();

  // 2b. Published-note link badge -> open the native publish dialog (the
  // share URL only exists server-side, so the dialog is where the link is).
  var sharedBadge = e.target.closest('.shared-badge');
  if (sharedBadge) {
    var badgeRow = sharedBadge.closest('.tree-item');
    if (badgeRow && badgeRow.dataset.id) {
      postMsg({ name: 'contextMenu', action: 'publishNote', id: badgeRow.dataset.id, itemType: 'note' });
    }
    return;
  }

  // 3. Tag in search results -> load its notes.
  var tagItem = e.target.closest('.search-tag-item');
  if (tagItem) {
    if (tagItem.dataset.tagId) postMsg({ name: 'loadTagNotes', tagId: tagItem.dataset.tagId });
    return;
  }

  // 4. Folder in search results -> locate in tree.
  var searchFolderItem = e.target.closest('.search-folder-item');
  if (searchFolderItem) {
    if (searchFolderItem.dataset.folderId) postMsg({ name: 'locateFolder', folderId: searchFolderItem.dataset.folderId });
    return;
  }

  // Expanding a section scrolls it to its parked slot so the freshly opened
  // content is actually on screen (clicking a bottom-stacked header used to
  // expand somewhere far below the viewport). Works in flat mode too (slot 0).
  function scrollSectionToStack(header) {
    var container = document.getElementById('tree-container');
    if (!container || !header) return;
    var inset = parseInt(header.style.top || '', 10);
    if (!isFinite(inset) || inset < 0) inset = 0;
    // A parked sticky header's rect is its STUCK position, not its flow
    // position - measuring it directly made the scroll a no-op (or land
    // short) whenever the header was parked. Un-stick it for one synchronous
    // measurement, then restore.
    var prevPos = header.style.position;
    header.style.position = 'static';
    var flowTop = header.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
    header.style.position = prevPos;
    var target = flowTop - inset;
    var max = container.scrollHeight - container.clientHeight;
    if (target > max) target = max;
    if (target < 0) target = 0;
    // Drive the animation ourselves: native smooth scrolling is silently
    // cancelled by any direct scrollTop write - and lazy sections (trash,
    // smart) re-render on expand, whose MutationObserver restore does exactly
    // that mid-flight. Writing both scrollTop AND _savedScrollTop each frame
    // makes the restore agree with us instead of undoing the jump.
    var start = container.scrollTop;
    var dist = target - start;
    if (Math.abs(dist) < 2) return;
    var t0 = performance.now();
    var DUR = 260;
    function step(now) {
      var p = Math.min(1, (now - t0) / DUR);
      var eased = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
      var v = start + dist * eased;
      container.scrollTop = v;
      _savedScrollTop = v;
      if (p < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }

  // 5. Pinned section header -> local collapse toggle, backend records state.
  var pinnedHeader = e.target.closest('.pinned-section-header');
  if (pinnedHeader) {
    var pinnedCollapsed = pinnedHeader.classList.toggle('collapsed');
    var pinnedBody = document.getElementById('pinned-body');
    if (pinnedBody) pinnedBody.classList.toggle('collapsed', pinnedCollapsed);
    if (!pinnedCollapsed) { animateExpand(pinnedBody); scrollSectionToStack(pinnedHeader); }
    var pinnedToggle = pinnedHeader.querySelector('.toggle');
    if (pinnedToggle) pinnedToggle.textContent = pinnedCollapsed ? '\u25B6' : '\u25BC';
    postMsg({ name: 'togglePinnedCollapse' });
    return;
  }

  // 5b. Tags section header -> local collapse toggle, backend records state.
  var tagsHeader = e.target.closest('.tags-section-header');
  if (tagsHeader) {
    var tagsNowCollapsed = tagsHeader.classList.toggle('collapsed');
    var tagsBody = document.getElementById('tags-body');
    if (tagsBody) tagsBody.classList.toggle('collapsed', tagsNowCollapsed);
    if (!tagsNowCollapsed) { animateExpand(tagsBody); scrollSectionToStack(tagsHeader); }
    var tagsToggle = tagsHeader.querySelector('.toggle');
    if (tagsToggle) tagsToggle.textContent = tagsNowCollapsed ? '\u25B6' : '\u25BC';
    postMsg({ name: 'toggleTagsSection' });
    return;
  }

  // 5a2. Notebooks section header -> fold the whole tree (#31).
  var treeHeader = e.target.closest('.tree-section-header');
  if (treeHeader) {
    var treeNowCollapsed = treeHeader.classList.toggle('collapsed');
    var treeBody = document.getElementById('main-tree');
    if (treeBody) treeBody.classList.toggle('collapsed', treeNowCollapsed);
    if (!treeNowCollapsed) { animateExpand(treeBody); scrollSectionToStack(treeHeader); }
    var treeToggle = treeHeader.querySelector('.toggle');
    if (treeToggle) treeToggle.textContent = treeNowCollapsed ? '▶' : '▼';
    postMsg({ name: 'toggleTreeSection' });
    return;
  }

  // 5b1. Smart folders: section header + row expand (lazy search).
  var smartHeader = e.target.closest('.smart-section-header');
  if (smartHeader) {
    var smartNowCollapsed = smartHeader.classList.toggle('collapsed');
    var smartBody = document.getElementById('smart-body');
    if (smartBody) smartBody.classList.toggle('collapsed', smartNowCollapsed);
    if (!smartNowCollapsed) { animateExpand(smartBody); scrollSectionToStack(smartHeader); }
    var smartToggle = smartHeader.querySelector('.toggle');
    if (smartToggle) smartToggle.textContent = smartNowCollapsed ? '\u25B6' : '\u25BC';
    postMsg({ name: 'toggleSmartSection' });
    return;
  }
  var smartFolderRow = e.target.closest('.smart-folder');
  if (smartFolderRow) {
    var smId = smartFolderRow.dataset.smartId;
    var smKids = document.querySelector('.smart-children[data-smart-id="' + smId + '"]');
    if (!smKids) return;
    var smCollapsed = smKids.classList.toggle('collapsed');
    smartFolderRow.classList.toggle('collapsed', smCollapsed);
    if (!smCollapsed) animateExpand(smKids);
    var smArrow = smartFolderRow.querySelector('.toggle');
    if (smArrow) smArrow.textContent = smCollapsed ? '\u25B6' : '\u25BC';
    // Re-query on every expand - smart folder contents change constantly.
    if (!smCollapsed) {
      postMsg({ name: 'smartFolderNotes', smartId: smId, query: smartFolderRow.dataset.query });
    }
    return;
  }

  // 5b1. Conflicts section header -> local toggle (rows are already rendered).
  var conflictsHeader = e.target.closest('.conflicts-section-header');
  if (conflictsHeader) {
    var conflictsNowCollapsed = conflictsHeader.classList.toggle('collapsed');
    var conflictKids = document.getElementById('conflict-children');
    if (conflictKids) conflictKids.classList.toggle('collapsed', conflictsNowCollapsed);
    if (!conflictsNowCollapsed) { animateExpand(conflictKids); scrollSectionToStack(conflictsHeader); }
    var conflictsToggle = conflictsHeader.querySelector('.toggle');
    if (conflictsToggle) conflictsToggle.textContent = conflictsNowCollapsed ? '\u25B6' : '\u25BC';
    postMsg({ name: 'toggleConflictsSection' });
    return;
  }

  // 5b2. Trash section header -> local toggle; first expand fetches notes.
  var trashHeader = e.target.closest('.trash-section-header');
  if (trashHeader) {
    var trashNowCollapsed = trashHeader.classList.toggle('collapsed');
    var trashKids = document.getElementById('trash-children');
    if (trashKids) trashKids.classList.toggle('collapsed', trashNowCollapsed);
    if (!trashNowCollapsed) { animateExpand(trashKids); scrollSectionToStack(trashHeader); }
    var trashToggle = trashHeader.querySelector('.toggle');
    if (trashToggle) trashToggle.textContent = trashNowCollapsed ? '\u25B6' : '\u25BC';
    postMsg({ name: 'toggleTrashSection' });
    if (!trashNowCollapsed && trashKids && !trashKids.dataset.loaded) {
      postMsg({ name: 'trashNotes' });
    }
    return;
  }

  // 5c. Tag folder -> expand/collapse locally; first expand fetches notes.
  // In the nested view (#28) rows are addressed by path, since virtual prefix
  // rows have no tag id at all; the container holds child tags already and
  // gets the row's own notes appended after them on first expand.
  var tagFolder = e.target.closest('.tag-folder');
  if (tagFolder) {
    var tfId = tagFolder.dataset.tagId;
    var tfPath = tagFolder.dataset.tagPath;
    var tagKids = tfPath
      ? document.querySelector('.tag-children[data-tag-path="' + cssEscapeAttr(tfPath) + '"]')
      : document.querySelector('.tag-children[data-tag-id="' + tfId + '"]');
    if (!tagKids) return;
    var tagNowCollapsed = tagKids.classList.toggle('collapsed');
    tagFolder.classList.toggle('collapsed', tagNowCollapsed);
    if (!tagNowCollapsed) animateExpand(tagKids);
    var tfToggle = tagFolder.querySelector('.toggle');
    if (tfToggle) tfToggle.textContent = tagNowCollapsed ? '\u25B6' : '\u25BC';
    // Virtual rows (no tag id) have no notes of their own - nothing to fetch.
    if (!tagNowCollapsed && tfId && !tagKids.dataset.loaded) {
      postMsg({ name: 'tagFolderNotes', tagId: tfId });
    }
    return;
  }

  // 6. Search result section header -> collapse/expand that section.
  var sectionHeader = e.target.closest('.search-section-header');
  if (sectionHeader) {
    var sectionBody = document.getElementById('search-section-' + sectionHeader.dataset.section);
    if (sectionBody) {
      var sectionToggle = sectionHeader.querySelector('.section-toggle');
      if (sectionBody.classList.contains('collapsed')) {
        sectionBody.classList.remove('collapsed');
        if (sectionToggle) sectionToggle.textContent = '\u25BC';
      } else {
        sectionBody.classList.add('collapsed');
        if (sectionToggle) sectionToggle.textContent = '\u25B6';
      }
    }
    return;
  }

  // 7. Tree item: open note / toggle folder.
  var item = e.target.closest('.tree-item');
  if (item) {
    if (item.dataset.conflict === '1') {
      document.querySelectorAll('.tree-item.note.selected').forEach(function(el) {
        el.classList.remove('selected');
      });
      item.classList.add('selected');
      postMsg({ name: 'openConflictNote', id: item.dataset.id });
      return;
    }
    if (item.dataset.trash === '1') {
      // Deleted notebooks expand to show their notes; deleted notes open
      // read-only like in Joplin's own trash; manage via the context menu.
      // Trash folders render as a FLAT DFS list with depth attributes, so
      // collapse must sweep the row's subtree region: every following row
      // with a greater depth belongs to it (fixes sub-notebooks staying
      // visible after collapsing their parent).
      if (item.dataset.type === 'folder') {
        var tfArrow = item.querySelector('.toggle');
        if (!tfArrow || !tfArrow.textContent) return; // leaf: nothing to toggle
        var tfDepth = Number(item.dataset.depth || 0);
        var collapsing = tfArrow.textContent === '\u25BC';
        var tfKids = document.querySelector('.trash-folder-children[data-folder-id="' + item.dataset.id + '"]');
        var el = item.nextElementSibling;
        while (el) {
          if (el.classList.contains('trash-folder-children')) {
            var cd = Number(el.dataset.depth || 0);
            if (el === tfKids) {
              el.classList.toggle('collapsed', collapsing);
            } else if (cd > tfDepth) {
              el.classList.add('collapsed'); // descendants re-fold
            } else { break; }
          } else if (el.classList.contains('tree-item') && el.dataset.trash === '1' && el.dataset.type === 'folder') {
            var rd = Number(el.dataset.depth || 0);
            if (rd <= tfDepth) break;
            if (collapsing) {
              el.classList.add('trash-hidden');
            } else {
              // Expanding reveals ONE level; deeper stays hidden & folded.
              el.classList.toggle('trash-hidden', rd !== tfDepth + 1);
            }
            var ca = el.querySelector('.toggle');
            if (ca && ca.textContent) ca.textContent = '\u25B6';
          } else {
            break; // reached the loose root-level notes (or the end)
          }
          el = el.nextElementSibling;
        }
        tfArrow.textContent = collapsing ? '\u25B6' : '\u25BC';
        if (!collapsing && tfKids) {
          animateExpand(tfKids);
          if (!tfKids.dataset.loaded) {
            postMsg({ name: 'trashFolderNotes', folderId: item.dataset.id });
          }
        }
      } else if (item.dataset.type === 'note') {
        postMsg({ name: 'openNote', id: item.dataset.id });
      }
      return;
    }
    var type = item.dataset.type;
    var id = item.dataset.id;
    var isPinnedItem = item.classList.contains('pinned-item');

    if (type === 'note') {
      document.querySelectorAll('.tree-item.note.selected').forEach(function(el) {
        el.classList.remove('selected');
      });
      item.classList.add('selected');
      postMsg({ name: 'openNote', id: id });
    } else if (type === 'folder') {
      if (isPinnedItem) {
        // Pinned folder: expand to it in tree and scroll
        postMsg({ name: 'locatePinnedFolder', folderId: id });
      } else {
        // Toggle locally (no re-render, keeps scroll), backend just records state.
        // NOTE: deliberately does NOT select the folder in Joplin - openFolder
        // would auto-open the folder's first note, and expanding should keep
        // focus on the notebook without opening anything.
        toggleFolderLocal(item, id);
        postMsg({ name: 'toggleFolder', id: id });
        // Browsing invalidates a pending "Expand (restore)": once the user
        // manually expands a folder, restoring the pre-collapse snapshot
        // would wipe what they just opened (#11). Flip the button back to
        // Collapse mode; the next collapse re-snapshots the current state.
        if (!item.classList.contains('collapsed')) {
          var caBtn2 = document.getElementById('btn-collapse-all');
          if (caBtn2 && caBtn2.dataset.mode === 'expand') {
            caBtn2.dataset.mode = 'collapse';
            caBtn2.textContent = '▲';
            caBtn2.title = T('collapseAll');
          }
        }
      }
    }
    return;
  }

  // 8. Toolbar buttons.
  var btn = e.target.closest('button');
  if (!btn) return;
  switch (btn.id) {
    case 'btn-new': {
      var oldMenu = document.getElementById('ctx-menu');
      if (oldMenu) { oldMenu.remove(); break; }
      var newBtn = document.getElementById('btn-new');
      if (!newBtn) break;
      var nbRect = newBtn.getBoundingClientRect();
      document.body.insertAdjacentHTML('beforeend',
        '<div id="ctx-menu" class="context-menu" style="left:' + nbRect.left + 'px;top:' + (nbRect.bottom + 2) + 'px;">'
        + '<div class="ctx-item" data-msg="newNotebook"><span class="ctx-icon">\uD83D\uDCC1</span>' + T('newNotebook') + '</div>'
        + '<div class="ctx-item" data-msg="newNote"><span class="ctx-icon">\uD83D\uDCDD</span>' + T('newNote') + '</div>'
        + '<div class="ctx-item" data-msg="newTodo"><span class="ctx-icon">\u2610</span>' + T('newTodo') + '</div>'
        + '</div>');
      break;
    }
    case 'btn-sort': postMsg({ name: 'cycleSort' }); break;
    case 'btn-collapse-all': {
      var caBtn = document.getElementById('btn-collapse-all');
      var rootEl0 = document.getElementById('notes-in-list-root');
      var caMode = rootEl0 ? (rootEl0.dataset.expandMode || 'restore') : 'restore';
      // collapseOnly (#19): always collapse, never expand; keep the button
      // fixed in Collapse state.
      var withSections = collapseScope() === 'allSections';
      if (caMode === 'collapseOnly') {
        collapseAllLocal();
        var sec0 = withSections ? setSectionsCollapsed(true) : false;
        postMsg({ name: 'collapseAll', sections: sec0 });
        if (caBtn) { caBtn.dataset.mode = 'collapse'; caBtn.textContent = '▲'; caBtn.title = T('collapseAll'); }
        break;
      }
      if (caBtn && caBtn.dataset.mode === 'expand') {
        var rootEl = document.getElementById('notes-in-list-root');
        var expandMode = rootEl ? (rootEl.dataset.expandMode || 'restore') : 'restore';
        var stillCollapsed;
        if (expandMode === 'all') {
          stillCollapsed = applyCollapsedSet([]);
        } else if (expandMode === 'restore') {
          var snap = _collapseSnapshot;
          if (!snap && rootEl) {
            try { snap = JSON.parse(rootEl.dataset.collapseSnapshot || 'null'); } catch (se) { snap = null; }
          }
          // No snapshot yet (never collapsed this session) - skeleton fallback.
          stillCollapsed = Array.isArray(snap) ? applyCollapsedSet(snap) : expandAllLocal();
        } else {
          stillCollapsed = expandAllLocal(); // skeleton
        }
        // Expand must always DO something in 'restore'/'all': a degenerate
        // snapshot ("all collapsed") would leave the tree untouched while the
        // button flips - reads as inverted. Fall back to a full expand. NOT
        // for 'skeleton': on a flat tree it legitimately expands nothing, and
        // forcing a full expand would contradict the skeleton setting (#17).
        var mainFolderCount = document.querySelectorAll('#main-tree .tree-item.folder').length;
        if (expandMode !== 'skeleton' && mainFolderCount > 0 && stillCollapsed.length >= mainFolderCount) {
          stillCollapsed = applyCollapsedSet([]);
        }
        var secX = withSections ? setSectionsCollapsed(false) : false;
        postMsg({ name: 'expandAll', collapsedIds: stillCollapsed, sections: secX });
        caBtn.dataset.mode = 'collapse';
        caBtn.textContent = '\u25B2';
        caBtn.title = T('collapseAll');
      } else {
        var pre = [];
        var mainTotal = 0;
        document.querySelectorAll('#main-tree .tree-item.folder').forEach(function(fitem) {
          if (!fitem.dataset.id) return;
          mainTotal++;
          if (fitem.classList.contains('collapsed')) pre.push(fitem.dataset.id);
        });
        collapseAllLocal();
        var secC = withSections ? setSectionsCollapsed(true) : false;
        if (pre.length >= mainTotal && mainTotal > 0) {
          // Tree was already fully collapsed - keep the previous (useful)
          // snapshot instead of overwriting it with "everything collapsed",
          // which would turn the next Restore into a no-op.
          postMsg({ name: 'collapseAll', sections: secC });
        } else {
          _collapseSnapshot = pre;
          postMsg({ name: 'collapseAll', prevCollapsed: pre, sections: secC });
        }
        if (caBtn) {
          caBtn.dataset.mode = 'expand';
          caBtn.textContent = '\u25BC';
          caBtn.title = T('expandAll');
        }
      }
      break;
    }
    case 'btn-reveal':
      // Jump to the note that's open in the editor (#32). Exits search first
      // so the tree is actually on screen to scroll.
      if (_searchMode) {
        var sInput = document.getElementById('search-input');
        if (sInput) sInput.value = '';
        exitSearchMode();
      } else {
        revealSelectedNote();
      }
      break;
    case 'btn-refresh': postMsg({ name: 'refreshView' }); break;
    case 'btn-sync':
      // While a sync is running this button is Cancel, exactly as in Joplin's
      // own sidebar. It used to disable itself here, which is why there was no
      // way to cancel: the capability was always there, just unreachable.
      if (btn.classList.contains('syncing')) {
        btn.disabled = true;
        btn.textContent = T('syncCancelling');
        postMsg({ name: 'syncCancel' });
      } else if (!btn.disabled) {
        btn.classList.add('syncing');
        btn.textContent = '\u2715 ' + T('syncCancel');
        postMsg({ name: 'sync' });
      }
      break;
  }
});

// Right click: context menu
document.addEventListener('contextmenu', function(e) {
  hidePreview();
  var existingMenu = document.getElementById('ctx-menu');
  if (existingMenu) existingMenu.remove();

  // Smart folder section header: open the manager (#43).
  var smartHdr = e.target.closest('.smart-section-header');
  if (smartHdr) {
    e.preventDefault();
    document.body.insertAdjacentHTML('beforeend',
      '<div id="ctx-menu" class="context-menu" style="left:' + e.pageX + 'px;top:' + e.pageY + 'px;">'
      + '<div class="ctx-item" data-msg="manageSmartFolders">' + T('smartManage') + '</div>'
      + '</div>');
    return;
  }

  // Trash section header: single "empty trash" action.
  var trashHdr = e.target.closest('.trash-section-header');
  if (trashHdr) {
    e.preventDefault();
    document.body.insertAdjacentHTML('beforeend',
      '<div id="ctx-menu" class="context-menu" style="left:' + e.pageX + 'px;top:' + e.pageY + 'px;">'
      + '<div class="ctx-item ctx-danger" data-action="emptyTrash" data-type="trashSection" data-id="trash">' + T('ctxEmptyTrash') + '</div>'
      + '</div>');
    return;
  }

  var item = e.target.closest('.tree-item');
  if (!item) return;

  e.preventDefault();

  if (multiActive() && multiEligible(item) && _multi.indexOf(item.dataset.id) >= 0) {
    document.body.insertAdjacentHTML('beforeend', multiMenuHtml(e.pageX, e.pageY));
    var mMenu = document.getElementById('ctx-menu');
    var mRect = mMenu.getBoundingClientRect();
    if (mRect.right > window.innerWidth) mMenu.style.left = (window.innerWidth - mRect.width - 4) + 'px';
    if (mRect.bottom > window.innerHeight) mMenu.style.top = (window.innerHeight - mRect.height - 4) + 'px';
    return;
  }
  multiClear();

  var type = item.dataset.type;
  var id = item.dataset.id;
  // Smart folder rows (#43): they are saved searches, so the menu is about
  // the search - open it in the search bar to see and tweak it, or edit,
  // rename, delete the rule. Built-ins have no rule behind them and only get
  // "open in search bar".
  if (type === 'smart') {
    var smMenu = '<div id="ctx-menu" class="context-menu" style="left:' + e.pageX + 'px;top:' + e.pageY + 'px;">'
      + '<div class="ctx-item" data-smart-open="1" data-query="' + escapeHtml(item.dataset.query || '') + '" data-title="' + escapeHtml(item.dataset.title || '') + '" data-custom="' + (item.dataset.custom || '0') + '">' + T('ctxSmartOpenSearch') + '</div>';
    if (item.dataset.custom === '1') {
      var smId = item.dataset.smartId;
      smMenu += '<div class="ctx-sep"></div>'
        + '<div class="ctx-item" data-action="smartEditQuery" data-id="' + smId + '" data-type="smart">' + T('ctxSmartEditQuery') + '</div>'
        + '<div class="ctx-item" data-action="smartRename" data-id="' + smId + '" data-type="smart">' + T('ctxSmartRename') + '</div>'
        + '<div class="ctx-sep"></div>'
        + '<div class="ctx-item ctx-danger" data-action="smartDelete" data-id="' + smId + '" data-type="smart">' + T('ctxSmartDelete') + '</div>';
    }
    smMenu += '<div class="ctx-sep"></div><div class="ctx-item" data-msg="manageSmartFolders">' + T('smartManage') + '</div>';
    smMenu += '</div>';
    document.body.insertAdjacentHTML('beforeend', smMenu);
    var smEl = document.getElementById('ctx-menu');
    var smRect = smEl.getBoundingClientRect();
    if (smRect.right > window.innerWidth) smEl.style.left = (window.innerWidth - smRect.width - 4) + 'px';
    if (smRect.bottom > window.innerHeight) smEl.style.top = (window.innerHeight - smRect.height - 4) + 'px';
    return;
  }
  var title = '';
  var labelEl = item.querySelector('.label');
  if (labelEl) title = labelEl.textContent;

  var menuHtml = '<div id="ctx-menu" class="context-menu" style="left:' + e.pageX + 'px;top:' + e.pageY + 'px;">';

  if (item.dataset.trash === '1') {
    var trashType = type === 'folder' ? 'trashFolder' : 'trashNote';
    menuHtml += '<div class="ctx-item" data-action="restoreItem" data-id="' + id + '" data-type="' + trashType + '">' + T('ctxRestoreNote') + '</div>';
    menuHtml += '<div class="ctx-sep"></div>';
    menuHtml += '<div class="ctx-item ctx-danger" data-action="permanentDeleteItem" data-id="' + id + '" data-type="' + trashType + '">' + T('ctxPermanentDelete') + '</div>';
  } else if (item.dataset.conflict === '1') {
    menuHtml += '<div class="ctx-item" data-action="openConflict" data-id="' + id + '" data-type="note">' + T('ctxOpenNote') + '</div>';
    menuHtml += '<div class="ctx-sep"></div>';
    menuHtml += '<div class="ctx-item ctx-danger" data-action="deleteNote" data-id="' + id + '" data-type="note">' + T('ctxDeleteNote') + '</div>';
  } else if (type === 'folder') {
    var isFolderPinned = isPinned(id);
    menuHtml += '<div class="ctx-item" data-action="' + (isFolderPinned ? 'unpinFolder' : 'pinFolder') + '" data-id="' + id + '" data-type="folder">' + (isFolderPinned ? T('ctxUnpin') : T('ctxPin')) + '</div>';
    menuHtml += '<div class="ctx-sep"></div>';
    menuHtml += '<div class="ctx-item" data-action="newNote" data-id="' + id + '" data-type="folder">' + T('ctxNewNoteHere') + '</div>';
    menuHtml += '<div class="ctx-item" data-action="newTodo" data-id="' + id + '" data-type="folder">' + T('ctxNewTodoHere') + '</div>';
    menuHtml += '<div class="ctx-item" data-action="newSubNotebook" data-id="' + id + '" data-type="folder">' + T('ctxNewSubNotebook') + '</div>';
    menuHtml += '<div class="ctx-sep"></div>';
    menuHtml += '<div class="ctx-item" data-action="renameFolder" data-id="' + id + '" data-type="folder" data-title="' + title.replace(/"/g, '&quot;') + '">' + T('ctxRenameFolder') + '</div>';
    menuHtml += '<div class="ctx-item" data-action="copyFolderId" data-id="' + id + '" data-type="folder">' + T('ctxCopyFolderId') + '</div>';
    // Share / Leave / Publish: the backend stamps which ones the native menu
    // would enable for this notebook (data-share-menu); same place as native,
    // right before Export.
    var shareMenu = (item.dataset.shareMenu || '').split(' ');
    if (shareMenu.indexOf('share') >= 0) menuHtml += '<div class="ctx-item" data-action="shareFolder" data-id="' + id + '" data-type="folder">' + T('ctxShareFolder') + '</div>';
    if (shareMenu.indexOf('leave') >= 0) menuHtml += '<div class="ctx-item" data-action="leaveFolder" data-id="' + id + '" data-type="folder">' + T('ctxLeaveFolder') + '</div>';
    if (shareMenu.indexOf('publish') >= 0) menuHtml += '<div class="ctx-item" data-action="publishFolder" data-id="' + id + '" data-type="folder">' + T('ctxPublishFolder') + '</div>';
    // Export drill-in (folders can't do PDF - that's a single-note command).
    menuHtml += '<div class="ctx-item ctx-drill">' + T('ctxExportFolder') + '<span class="ctx-sub-arrow">▶</span></div>';
    menuHtml += '<div class="ctx-export-template" style="display:none" data-title="' + T('ctxExportFolder') + '">'
      + '<div class="ctx-item" data-action="exportFolder" data-format="jex" data-id="' + id + '" data-type="folder">JEX</div>'
      + '<div class="ctx-item" data-action="exportFolder" data-format="md" data-id="' + id + '" data-type="folder">Markdown</div>'
      + '<div class="ctx-item" data-action="exportFolder" data-format="md_frontmatter" data-id="' + id + '" data-type="folder">Markdown + Front Matter</div>'
      + '<div class="ctx-item" data-action="exportFolder" data-format="html" data-id="' + id + '" data-type="folder">HTML Directory</div>'
      + '</div>';
    menuHtml += '<div class="ctx-sep"></div>';
    menuHtml += '<div class="ctx-item ctx-danger" data-action="deleteFolder" data-id="' + id + '" data-type="folder">' + T('ctxDeleteFolder') + '</div>';
  } else if (type === 'note') {
    var isNotePinned = isPinned(id);
    menuHtml += '<div class="ctx-item" data-action="' + (isNotePinned ? 'unpinNote' : 'pinNote') + '" data-id="' + id + '" data-type="note">' + (isNotePinned ? T('ctxUnpin') : T('ctxPin')) + '</div>';
    menuHtml += '<div class="ctx-sep"></div>';
    menuHtml += '<div class="ctx-item" data-action="openNote" data-id="' + id + '" data-type="note">' + T('ctxOpenNote') + '</div>';
    menuHtml += '<div class="ctx-item" data-action="openInNewWindow" data-id="' + id + '" data-type="note">' + T('ctxOpenInNewWindow') + '</div>';
    // #45: only when the Note Tabs plugin is installed and enabled - the
    // backend checks plugins.states and stamps data-note-tabs on the root.
    var ntRoot = document.getElementById('notes-in-list-root');
    if (ntRoot && ntRoot.dataset.noteTabs === '1') {
      menuHtml += '<div class="ctx-item" data-action="pinToTabs" data-id="' + id + '" data-type="note">' + T('ctxPinToTabs') + '</div>';
    }
    menuHtml += '<div class="ctx-item" data-action="editExternally" data-id="' + id + '" data-type="note">' + T('ctxEditExternally') + '</div>';
    menuHtml += '<div class="ctx-sep"></div>';
    // Native-menu order: tags, type switch, move, duplicate...
    menuHtml += '<div class="ctx-item" data-action="setTags" data-id="' + id + '" data-type="note">' + T('ctxSetTags') + '</div>';
    menuHtml += '<div class="ctx-item" data-action="switchNoteType" data-id="' + id + '" data-type="note">' + T('ctxSwitchNoteType') + '</div>';
    // "Toggle completed" only makes sense for to-do notes - the backend
    // ignores it for plain notes anyway, so don't offer it.
    if (item.dataset.todo === '1') {
      menuHtml += '<div class="ctx-item" data-action="toggleTodo" data-id="' + id + '" data-type="note">' + T('ctxToggleTodo') + '</div>';
    }
    menuHtml += '<div class="ctx-item" data-action="moveToFolderDialog" data-id="' + id + '" data-type="note">' + T('ctxMoveToFolder') + '</div>';
    menuHtml += '<div class="ctx-item" data-action="duplicateNote" data-id="' + id + '" data-type="note">' + T('ctxDuplicateNote') + '</div>';
    menuHtml += '<div class="ctx-sep"></div>';
    // ...then the copy pair...
    menuHtml += '<div class="ctx-item" data-action="copyLink" data-id="' + id + '" data-type="note">' + T('ctxCopyLink') + '</div>';
    menuHtml += '<div class="ctx-item" data-action="copyExternalLink" data-id="' + id + '" data-type="note">' + T('ctxCopyExternalLink') + '</div>';
    menuHtml += '<div class="ctx-sep"></div>';
    // ...then publish/export. Unlike the native menu, Delete stays LAST.
    // Native shows "Publish note..." only with Joplin Server / Cloud sync
    // (enabledCondition joplinServerConnected); the backend stamps that.
    var srvRoot = document.getElementById('notes-in-list-root');
    if (srvRoot && srvRoot.dataset.serverConnected === '1') {
      menuHtml += '<div class="ctx-item" data-action="publishNote" data-id="' + id + '" data-type="note">' + T('ctxPublishNote') + '</div>';
    }
    menuHtml += '<div class="ctx-item ctx-drill">' + T('ctxExport') + '<span class="ctx-sub-arrow">\u25B6</span></div>';
    menuHtml += '<div class="ctx-export-template" style="display:none" data-title="' + T('ctxExport') + '">'
      + '<div class="ctx-item" data-action="exportPdf" data-id="' + id + '" data-type="note">PDF</div>'
      + '<div class="ctx-item" data-action="exportNote" data-format="md" data-id="' + id + '" data-type="note">Markdown</div>'
      + '<div class="ctx-item" data-action="exportNote" data-format="md_frontmatter" data-id="' + id + '" data-type="note">Markdown + Front Matter</div>'
      + '<div class="ctx-item" data-action="exportNote" data-format="jex" data-id="' + id + '" data-type="note">JEX</div>'
      + '<div class="ctx-item" data-action="exportNote" data-format="html_file" data-id="' + id + '" data-type="note">HTML File</div>'
      + '<div class="ctx-item" data-action="exportNote" data-format="html" data-id="' + id + '" data-type="note">HTML Directory</div>'
      + '</div>';
    menuHtml += '<div class="ctx-sep"></div>';
    menuHtml += '<div class="ctx-item" data-action="renameNote" data-id="' + id + '" data-type="note" data-title="' + title.replace(/"/g, '&quot;') + '">' + T('ctxRenameNote') + '</div>';
    menuHtml += '<div class="ctx-item" data-action="noteInfo" data-id="' + id + '" data-type="note">' + T('ctxNoteInfo') + '</div>';
    menuHtml += '<div class="ctx-sep"></div>';
    menuHtml += '<div class="ctx-item ctx-danger" data-action="deleteNote" data-id="' + id + '" data-type="note">' + T('ctxDeleteNote') + '</div>';
    if (item.dataset.tagId) {
      menuHtml += '<div class="ctx-sep"></div>';
      menuHtml += '<div class="ctx-item" data-action="untagNote" data-id="' + id + '" data-type="note" data-tag-id="' + item.dataset.tagId + '">' + T('ctxUntagNote') + '</div>';
    }
  } else if (type === 'tag') {
    var ctxTagId = item.dataset.tagId;
    // Virtual prefix rows (#28) have no tag id - there is nothing on the
    // Joplin side to rename or delete, so they get no menu at all.
    if (ctxTagId) {
      menuHtml += '<div class="ctx-item" data-action="renameTag" data-id="' + ctxTagId + '" data-type="tag">' + T('ctxRenameTag') + '</div>';
      menuHtml += '<div class="ctx-sep"></div>';
      menuHtml += '<div class="ctx-item ctx-danger" data-action="deleteTag" data-id="' + ctxTagId + '" data-type="tag">' + T('ctxDeleteTag') + '</div>';
    }
  }

  menuHtml += '</div>';
  // Safety net: never render an empty shell if no branch added items.
  if (menuHtml.indexOf('ctx-item') < 0) return;
  document.body.insertAdjacentHTML('beforeend', menuHtml);

  var menu = document.getElementById('ctx-menu');
  var rect = menu.getBoundingClientRect();
  if (rect.right > window.innerWidth) menu.style.left = (window.innerWidth - rect.width - 4) + 'px';
  if (rect.bottom > window.innerHeight) menu.style.top = (window.innerHeight - rect.height - 4) + 'px';
});

// Close context menu
document.addEventListener('mousedown', function(e) {
  if (!e.target.closest('#ctx-menu')) {
    var menu = document.getElementById('ctx-menu');
    if (menu) menu.remove();
  }
});

// Listen for messages from plugin backend
webviewApi.onMessage(function(msg) {
  if (!msg || !msg.message) return;
  var m = msg.message;

  if (m.name === 'syncState') {
    var syncBtn = document.getElementById('btn-sync');
    if (!syncBtn) return;
    if (m.state === 'syncing') {
      // NOT disabled: this is the cancel affordance while the sync runs.
      syncBtn.disabled = false;
      syncBtn.classList.remove('sync-done', 'sync-error');
      syncBtn.classList.add('syncing');
      syncBtn.textContent = '\u2715 ' + T('syncCancel');
    } else if (m.state === 'done') {
      syncBtn.classList.remove('syncing', 'sync-error');
      syncBtn.classList.add('sync-done');
      syncBtn.textContent = T('syncDone');
      // Show "done" for 2 seconds, then restore
      setTimeout(function() {
        var btn = document.getElementById('btn-sync');
        if (btn) {
          btn.disabled = false;
          btn.classList.remove('sync-done');
          btn.textContent = '\uD83D\uDD04 ' + T('sync');
        }
      }, 2000);
    } else if (m.state === 'error') {
      syncBtn.classList.remove('syncing', 'sync-done');
      syncBtn.classList.add('sync-error');
      syncBtn.textContent = T('syncFailed');
      // Show "failed" for 4 seconds, then restore
      setTimeout(function() {
        var btn = document.getElementById('btn-sync');
        if (btn) {
          btn.disabled = false;
          btn.classList.remove('sync-error');
          btn.textContent = '\uD83D\uDD04 ' + T('sync');
        }
      }, 4000);
    }
  } else if (m.name === 'searchResults') {
    // Ignore stale search results
    if (m.searchId !== undefined && m.searchId !== _searchId) return;
    if (!m.notes && !m.tags && !m.folders) {
      if (_searchMode) exitSearchMode();
    } else {
      renderSearchResults(m.notes || [], m.tags || [], m.folders || [], m.query);
    }
  } else if (m.name === 'tagFolderNotes') {
    var tagKidsEl = document.querySelector('.tag-children[data-tag-id="' + m.tagId + '"]');
    if (tagKidsEl) {
      tagKidsEl.dataset.loaded = '1';
      // In the nested view this container already holds child tag rows, so the
      // notes are APPENDED after them (like notes after sub-folders), and the
      // notes are indented one level past their tag row.
      var tagPad = tagKidsEl.dataset.noteIndent;
      // A CSS value from the host (#54: calc over the indent variables).
      var tagPadStyle = tagPad ? ' style="padding-left:' + tagPad + '"' : '';
      var tagHtml = '';
      for (var tni = 0; tni < m.notes.length; tni++) {
        var tNote = m.notes[tni];
        var tIcon = tNote.is_todo ? (tNote.todo_completed ? '\u2611' : '\u2610') : '\uD83D\uDCDD';
        tagHtml += '<div class="tree-item note tag-note"' + tagPadStyle + ' data-id="' + tNote.id + '" data-type="note" data-tag-id="' + m.tagId + '" data-todo="' + (tNote.is_todo ? 1 : 0) + '">'
          + '<span class="icon note-icon">' + tIcon + '</span>'
          + '<span class="label">' + escapeHtml(tNote.title) + '</span>'
          + '</div>';
      }
      if (!m.notes.length && !tagKidsEl.children.length) tagHtml = '<div class="tag-empty">\u2014</div>';
      tagKidsEl.insertAdjacentHTML('beforeend', tagHtml);
    }
  } else if (m.name === 'trashNotes') {
    var trashEl = document.getElementById('trash-children');
    if (trashEl) {
      trashEl.dataset.loaded = '1';
      var trHtml = '';
      var trFolders = m.folders || [];
      for (var tfi = 0; tfi < trFolders.length; tfi++) {
        var trF = trFolders[tfi];
        var trDepth = trF.depth || 0;
        var trPad = trashIndent(trDepth);
        trHtml += '<div class="tree-item folder trash-note" style="padding-left:' + trPad + '" data-id="' + trF.id + '" data-type="folder" data-trash="1" data-depth="' + trDepth + '">'
          + '<span class="toggle">' + ((trF.hasNotes || trF.hasSub) ? '\u25B6' : '') + '</span>'
          + '<span class="icon">\uD83D\uDCC1</span>'
          + '<span class="label">' + escapeHtml(trF.title) + '</span>'
          + '</div>';
        if (trF.hasNotes) {
          trHtml += '<div class="trash-folder-children collapsed" data-folder-id="' + trF.id + '" data-depth="' + trDepth + '"></div>';
        }
      }
      var trNotes = m.notes || [];
      for (var tri = 0; tri < trNotes.length; tri++) {
        var trNote = trNotes[tri];
        var trIcon = trNote.is_todo ? (trNote.todo_completed ? '\u2611' : '\u2610') : '\uD83D\uDCDD';
        trHtml += '<div class="tree-item note trash-note" style="padding-left:' + trashIndent(0) + '" data-id="' + trNote.id + '" data-type="note" data-trash="1">'
          + '<span class="icon note-icon">' + trIcon + '</span>'
          + '<span class="label">' + escapeHtml(trNote.title) + '</span>'
          + '</div>';
      }
      if (!trHtml) trHtml = '<div class="tag-empty">\u2014</div>';
      trashEl.innerHTML = trHtml;
    }
  } else if (m.name === 'smartFolderNotes') {
    var smEl = document.querySelector('.smart-children[data-smart-id="' + m.smartId + '"]');
    if (smEl) {
      var smHtml = '';
      for (var smi = 0; smi < m.notes.length; smi++) {
        var smNote = m.notes[smi];
        var smIcon = smNote.is_todo ? (smNote.todo_completed ? '\u2611' : '\u2610') : '\uD83D\uDCDD';
        smHtml += '<div class="tree-item note smart-note" style="padding-left:calc(var(--indent-base, 26px) + var(--indent-step, 18px))" data-id="' + smNote.id + '" data-type="note" data-todo="' + (smNote.is_todo ? 1 : 0) + '">'
          + '<span class="icon note-icon">' + smIcon + '</span>'
          + '<span class="label">' + escapeHtml(smNote.title) + '</span>'
          + (smNote.badges || '')
          + '</div>';
      }
      if (!m.notes.length) smHtml = '<div class="tag-empty">\u2014</div>';
      smEl.innerHTML = smHtml;
    }
  } else if (m.name === 'notePreview') {
    showPreview(m);
  } else if (m.name === 'trashFolderNotes') {
    var tfcEl = document.querySelector('.trash-folder-children[data-folder-id="' + m.folderId + '"]');
    if (tfcEl) {
      tfcEl.dataset.loaded = '1';
      var tfcDepth = parseInt(tfcEl.dataset.depth || '0', 10);
      var tfcPad = trashIndent(tfcDepth + 1);
      var tfcHtml = '';
      for (var tfni = 0; tfni < m.notes.length; tfni++) {
        var tfNote = m.notes[tfni];
        var tfIcon = tfNote.is_todo ? (tfNote.todo_completed ? '\u2611' : '\u2610') : '\uD83D\uDCDD';
        tfcHtml += '<div class="tree-item note trash-note" style="padding-left:' + tfcPad + '" data-id="' + tfNote.id + '" data-type="note" data-trash="1">'
          + '<span class="icon note-icon">' + tfIcon + '</span>'
          + '<span class="label">' + escapeHtml(tfNote.title) + '</span>'
          + '</div>';
      }
      if (!m.notes.length) tfcHtml = '<div class="tag-empty" style="padding-left:' + tfcPad + '">\u2014</div>';
      tfcEl.innerHTML = tfcHtml;
    }
  } else if (m.name === 'tagNotes') {
    // Expand tag inline with its notes
    expandTagNotes(m.tagId, m.notes);
  } else if (m.name === 'scrollToFolder') {
    setTimeout(function() { locateFolderInTree(m.folderId); }, 80);
  } else if (m.name === 'exitSearch') {
    var input = document.getElementById('search-input');
    if (input) input.value = '';
    syncSearchClear();
    if (_searchMode) exitSearchMode();
  } else if (m.name === 'exitSearchAndLocate') {
    var input2 = document.getElementById('search-input');
    if (input2) input2.value = '';
    syncSearchClear();
    _searchMode = false;
    showSearchContainer(false);
    // Scroll to the folder and flash-highlight it (#33)
    setTimeout(function() { locateFolderInTree(m.folderId); }, 80);
  } else if (m.name === 'copyText') {
    // Fallback clipboard copy via webview
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(m.text);
    } else {
      var ta = document.createElement('textarea');
      ta.value = m.text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
  } else if (m.name === 'selectNote') {
    // Update selection without full re-render, and locate the note in the
    // MAIN TREE (not the tag/pinned copy): expand its collapsed ancestors so
    // it's actually visible, then scroll. Fixes clicking a note under a tag
    // not jumping the tree to it.
    document.querySelectorAll('.tree-item.note.selected').forEach(function(el) {
      el.classList.remove('selected');
    });
    var mainTree = document.getElementById('main-tree');
    var noteEl = mainTree ? mainTree.querySelector('.tree-item.note[data-id="' + m.id + '"]') : null;
    if (!noteEl) noteEl = document.querySelector('.tree-item.note[data-id="' + m.id + '"]');
    if (noteEl) {
      noteEl.classList.add('selected');
      if (mainTree && mainTree.contains(noteEl)) ensureTreeSectionExpanded(); // #35
      var opened = (mainTree && mainTree.contains(noteEl)) ? expandAncestorsLocal(noteEl) : [];
      // Auto-reveal (#27): scroll the selected note into view when it was
      // reached from outside the panel (e.g. "Go to anything"). Deferred to the
      // next frame so it runs AFTER the MutationObserver's scroll-restore (a
      // microtask) that would otherwise snap us back to _savedScrollTop, and
      // after the un-collapse reflow. Only scrolls when the row is off-screen,
      // then updates _savedScrollTop so the restore becomes a no-op.
      requestAnimationFrame(function() {
        var container = document.getElementById('tree-container');
        if (!container) { noteEl.scrollIntoView({ block: 'nearest', behavior: 'instant' }); return; }
        var cRect = container.getBoundingClientRect();
        var nRect = noteEl.getBoundingClientRect();
        if (nRect.top < cRect.top || nRect.bottom > cRect.bottom) {
          // Smooth: the scroll listener tracks _savedScrollTop during the
          // animation, so the observer's restore follows rather than fights.
          noteEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
        } else {
          _savedScrollTop = container.scrollTop;
        }
      });
      // Record the reveal so the next backend refresh doesn't re-collapse.
      if (opened.length) postMsg({ name: 'revealNote', folderIds: opened });
    }
  } else if (m.name === 'updateNote') {
    document.querySelectorAll('.tree-item.note[data-id="' + m.id + '"]').forEach(function(el) {
      var label = el.querySelector('.label');
      if (label) label.textContent = m.title;
      var resultTitle = el.querySelector('.search-result-title');
      if (resultTitle) resultTitle.textContent = m.title;
      var icon = el.querySelector('.note-icon');
      if (icon) icon.textContent = m.icon;
      // Badges (checkbox pie + published link) are re-sent as a block.
      el.querySelectorAll('.todo-pie, .shared-badge').forEach(function(b) { b.remove(); });
      if (m.badges) el.insertAdjacentHTML('beforeend', m.badges);
    });
  }
});

// Double-click a note -> open in a new window (#18), like Joplin's own note
// list. Trash/tag/pinned copies included; folders keep their toggle behavior.
document.addEventListener('dblclick', function(e) {
  var t = e.target;
  if (t && t.closest && (t.closest('#ctx-menu') || t.closest('#note-preview'))) return;
  var item = t.closest ? t.closest('.tree-item.note') : null;
  if (!item || item.dataset.trash === '1' || item.dataset.conflict === '1' || !item.dataset.id) return;
  postMsg({ name: 'contextMenu', action: 'openInNewWindow', id: item.dataset.id, itemType: 'note' });
});

// ======================== Drag & Drop ========================
// Make tree items draggable
document.addEventListener('mousedown', function(e) {
  var item = e.target.closest('.tree-item');
  if (!item || e.button !== 0) return;
  item.setAttribute('draggable', 'true');
});

document.addEventListener('dragstart', function(e) {
  var item = e.target.closest('.tree-item');
  if (!item) return;
  // Virtual rows never drag: anything in the trash, the whole smart
  // section (rows included), and tag folder rows. Notes listed INSIDE a
  // tag stay draggable (drag out = move / assign another tag).
  if (item.closest('.trash-children') || item.closest('.conflict-children') || item.closest('.smart-section-body')
    || item.classList.contains('tag-folder')) { e.preventDefault(); return; }
  var isPinned = item.classList.contains('pinned-item');
  // Internal payload lives on a CUSTOM mime, never text/plain (#21). Putting
  // it on text/plain meant dropping a note into the editor inserted the raw
  // JSON blob in front of the link. The built-in note list sets no text/plain,
  // so leaving it empty makes an editor drop insert just the clean
  // [title](:/id) link from the native mime below.
  var dragIds = !isPinned && multiActive() && multiEligible(item) && _multi.indexOf(item.dataset.id) >= 0 ? _multi.slice() : null;
  e.dataTransfer.setData('text/x-je-item', JSON.stringify({
    id: item.dataset.id,
    type: item.dataset.type,
    pinned: isPinned,
    ids: dragIds,
  }));
  // Joplin-native drag payload (#12): the same mime types the built-in note
  // list sets, so native drop targets (editor -> insert link, Canvas -> note
  // card) accept drags from this panel too.
  if (item.dataset.type === 'note') {
    e.dataTransfer.setData('text/x-jop-note-ids', JSON.stringify(dragIds || [item.dataset.id]));
  } else if (item.dataset.type === 'folder') {
    e.dataTransfer.setData('text/x-jop-folder-ids', JSON.stringify([item.dataset.id]));
  }
  e.dataTransfer.effectAllowed = 'move';
  item.classList.add('dragging');
  // Show drop zones during drag (not for pinned items). The pinned header is
  // always rendered now (#38), so it IS the permanent drag-to-pin target -
  // the injected-placeholder hack from #13 is retired.
  if (!isPinned) {
    var tc = document.getElementById('tree-container');
    if (tc) tc.classList.add('dragging-active');
  }
});

// ---- edge auto-scroll during drag ----
// dragover only reports positions; scrolling runs on its own rAF loop so
// the speed is smooth and proportional to how deep into the edge zone the
// cursor is. Direction 0 stops the loop.
var _dragScrollDir = 0;
var _dragScrollRaf = null;

function dragScrollStep() {
  var tc = document.getElementById('tree-container');
  if (!tc || !_dragScrollDir) { _dragScrollRaf = null; return; }
  tc.scrollTop += _dragScrollDir;
  _dragScrollRaf = requestAnimationFrame(dragScrollStep);
}

function updateDragScroll(clientY) {
  var tc = document.getElementById('tree-container');
  if (!tc) { _dragScrollDir = 0; return; }
  var rect = tc.getBoundingClientRect();
  // The sticky "drop to create a notebook" zone owns the very bottom of the
  // viewport during drags. The scroll band sits directly ABOVE it, so
  // hovering the band scrolls while hovering the zone itself drops.
  var bottomEdge = rect.bottom;
  var dz = document.getElementById('drop-zone-empty');
  if (dz && tc.classList.contains('dragging-active')) {
    var dzRect = dz.getBoundingClientRect();
    if (dzRect.height > 0 && dzRect.top > rect.top) bottomEdge = dzRect.top;
  }
  var EDGE = 40;
  var dir = 0;
  if (clientY < rect.top + EDGE) dir = -Math.ceil((rect.top + EDGE - clientY) / 4);
  else if (clientY > bottomEdge) dir = 0; // over the drop zone - no scrolling
  else if (clientY > bottomEdge - EDGE) dir = Math.ceil((clientY - (bottomEdge - EDGE)) / 4);
  _dragScrollDir = dir;
  if (dir && !_dragScrollRaf) _dragScrollRaf = requestAnimationFrame(dragScrollStep);
}

function clearDropIndicators() {
  document.querySelectorAll('.drop-target').forEach(function(el) { el.classList.remove('drop-target'); });
  document.querySelectorAll('.drop-above').forEach(function(el) { el.classList.remove('drop-above'); });
  document.querySelectorAll('.drop-below').forEach(function(el) { el.classList.remove('drop-below'); });
}

function endDrag() {
  _dragScrollDir = 0;
  springCancel();
  _dragHoverEl = null;
  clearDropIndicators();
  var tc = document.getElementById('tree-container');
  if (tc) tc.classList.remove('dragging-active');
}

document.addEventListener('dragend', function(e) {
  var item = e.target.closest('.tree-item');
  if (item) {
    item.classList.remove('dragging');
    item.removeAttribute('draggable');
  }
  endDrag();
});

// Spring-loaded expand: hovering a collapsed folder's "drop into" zone (or
// the collapsed pinned header) during a drag auto-expands it after a delay,
// so deep drops don't require pre-arranging the tree.
var SPRING_EXPAND_MS = 2000;
var _springEl = null;
var _springTimer = null;
var _dragHoverEl = null;
function springCancel() {
  if (_springTimer) clearTimeout(_springTimer);
  _springTimer = null;
  _springEl = null;
}
function springSchedule(el, fn) {
  if (_springEl === el) return; // already counting down on this target
  springCancel();
  _springEl = el;
  _springTimer = setTimeout(function() {
    // Fire only if the drag is still running AND the cursor is still on the
    // target (:hover is unreliable mid-drag, so track dragover's element).
    var ok = document.querySelector('.tree-item.dragging')
      && document.contains(el)
      && _dragHoverEl && el.contains(_dragHoverEl);
    springCancel();
    if (ok) fn();
  }, SPRING_EXPAND_MS);
}

document.addEventListener('dragover', function(e) {
  // Auto-scroll when the cursor nears the top/bottom edge of the tree.
  if (document.querySelector('.tree-item.dragging')) updateDragScroll(e.clientY);
  var el = e.target;
  if (el && el.nodeType === 3) el = el.parentElement; // text node -> parent element
  if (!el) return;
  _dragHoverEl = el;
  var target = el.closest('.tree-item');
  var treeContainer = document.getElementById('tree-container');

  // Drop zone (sticky bottom) — accept unless dragging a pinned item
  var onDropZone = el.closest('#drop-zone-empty');
  if (onDropZone) {
    var draggingPinnedForDZ = document.querySelector('.tree-item.dragging.pinned-item');
    if (!draggingPinnedForDZ) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
    }
    return;
  }

  // Pinned header — accept drops to pin items
  var onPinnedHeader = el.closest('.pinned-section-header');
  if (onPinnedHeader) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    clearDropIndicators();
    // Spring-expand the collapsed pinned section while hovering it.
    if (onPinnedHeader.classList.contains('collapsed')) {
      springSchedule(onPinnedHeader, function() {
        onPinnedHeader.classList.remove('collapsed');
        var pb = document.getElementById('pinned-body');
        if (pb) pb.classList.remove('collapsed');
        var ptg = onPinnedHeader.querySelector('.toggle');
        if (ptg) ptg.textContent = '▼';
        postMsg({ name: 'togglePinnedCollapse' });
      });
    }
    return;
  }

  // Pinned body — reorder for pinned items, pin-at-position for anything else
  var onPinnedBody = el.closest('.pinned-section-body');
  if (onPinnedBody) {
    var draggingPinned = document.querySelector('.tree-item.dragging.pinned-item');
    var draggingAny = document.querySelector('.tree-item.dragging');
    if (draggingPinned && target && target.classList.contains('pinned-item')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      clearDropIndicators();
      var rect2 = target.getBoundingClientRect();
      var y2 = e.clientY - rect2.top;
      if (y2 < rect2.height * 0.5) {
        target.classList.add('drop-above');
      } else {
        target.classList.add('drop-below');
      }
    } else if (draggingAny && !draggingPinned) {
      // Non-pinned drag anywhere over the body: dropping pins it right there.
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      clearDropIndicators();
      if (target && target.classList.contains('pinned-item')) {
        var rect3 = target.getBoundingClientRect();
        if (e.clientY - rect3.top < rect3.height * 0.5) target.classList.add('drop-above');
        else target.classList.add('drop-below');
      }
    }
    return;
  }

  // Tag folder - accepts notes from anywhere (assigns the tag)
  var onTagFolder = el.closest('.tag-folder');
  if (onTagFolder) {
    // Virtual prefix rows (#28) aren't real tags - nothing to assign to.
    if (document.querySelector('.tree-item.note.dragging') && onTagFolder.dataset.tagId) {
      e.preventDefault();
      // Must stay within dragstart's effectAllowed ('move') - a mismatching
      // dropEffect makes the browser show the not-allowed cursor.
      e.dataTransfer.dropEffect = 'move';
      clearDropIndicators();
      onTagFolder.classList.add('drop-target');
    }
    return;
  }
  // Collapsed Notebooks / Tags section headers spring-open on hover during a
  // drag - they're not drop targets themselves, but what's INSIDE them is
  // (folders / tag rows), so the drag needs a way in.
  var springSecHdr = el.closest('.tree-section-header, .tags-section-header');
  if (springSecHdr && springSecHdr.classList.contains('collapsed')) {
    springSchedule(springSecHdr, function() {
      var isTree = springSecHdr.classList.contains('tree-section-header');
      var body = document.getElementById(isTree ? 'main-tree' : 'tags-body');
      springSecHdr.classList.remove('collapsed');
      if (body) body.classList.remove('collapsed');
      var stg = springSecHdr.querySelector('.toggle');
      if (stg) stg.textContent = '▼';
      postMsg({ name: isTree ? 'toggleTreeSection' : 'toggleTagsSection' });
    });
    return;
  }

  // Anywhere else inside the tags/trash/smart sections is not a drop target.
  if (el.closest('.tags-section-body') || el.closest('.tags-section-header')
    || el.closest('.trash-children') || el.closest('.trash-section-header')
    || el.closest('.conflict-children') || el.closest('.conflicts-section-header')
    || el.closest('.smart-section-body') || el.closest('.smart-section-header')) return;

  // Normal tree-item not found — ignore
  if (!target) return;

  // Pinned items can ONLY be reordered within the pinned section, not dropped into the tree
  var draggingEl = document.querySelector('.tree-item.dragging');
  if (draggingEl && draggingEl.classList.contains('pinned-item')) return;

  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';

  // Clean previous indicators
  clearDropIndicators();

  var targetType = target.dataset.type;
  var rect = target.getBoundingClientRect();
  var y = e.clientY - rect.top;
  var height = rect.height;

  if (targetType === 'folder') {
    // Top 25%: drop above, middle 50%: drop into, bottom 25%: drop below
    if (y < height * 0.25) {
      target.classList.add('drop-above');
      springCancel(); // edge zones mean reorder intent, not "open this"
    } else if (y > height * 0.75) {
      target.classList.add('drop-below');
      springCancel();
    } else {
      target.classList.add('drop-target');
      // Spring-expand collapsed folders in the "into" zone.
      if (target.classList.contains('collapsed') && target !== draggingEl) {
        springSchedule(target, function() {
          toggleFolderLocal(target, target.dataset.id);
          postMsg({ name: 'toggleFolder', id: target.dataset.id });
        });
      }
    }
  } else {
    // Note target: split above/below only makes sense in manual sort mode.
    // Under time/title sort, position is decided by the sort, so we just
    // show a single drop-target highlight meaning "move to this folder".
    if (currentSortMode() === 'manual') {
      if (y < height * 0.5) {
        target.classList.add('drop-above');
      } else {
        target.classList.add('drop-below');
      }
    } else {
      target.classList.add('drop-target');
    }
  }
});

document.addEventListener('dragleave', function(e) {
  var target = e.target.closest('.tree-item');
  if (target) {
    target.classList.remove('drop-target');
    target.classList.remove('drop-above');
    target.classList.remove('drop-below');
  }
  // If leaving the tree-container entirely, clear empty-drop hint
  var treeContainer = document.getElementById('tree-container');
  if (treeContainer && e.target === treeContainer) {
    treeContainer.classList.remove('drop-empty');
  }
});

document.addEventListener('drop', function(e) {
  e.preventDefault();
  var el0 = e.target;
  if (el0 && el0.nodeType === 3) el0 = el0.parentElement;
  var target = el0 ? el0.closest('.tree-item') : null;
  var treeContainer = document.getElementById('tree-container');

  var data;
  try { data = JSON.parse(e.dataTransfer.getData('text/x-je-item')); } catch(err) { endDrag(); return; }
  if (!data || !data.id) { endDrag(); return; }

  var dragId = data.id;
  var dragType = data.type;
  var dragIds = Array.isArray(data.ids) && data.ids.length > 1 ? data.ids : null;

  var isDragFromPinned = data.pinned;

  // Drop on drop zone -> create new notebook (not for pinned items)
  var onDZ = el0 ? el0.closest('#drop-zone-empty') : null;
  if (onDZ && !isDragFromPinned) {
    postMsg({ name: 'dragToEmpty', dragId: dragId, dragType: dragType, dragIds: dragIds });
    endDrag();
    return;
  }

  // Drop on pinned header -> pin the item
  var onPinnedH2 = el0 ? el0.closest('.pinned-section-header') : null;
  if (dragIds && (onPinnedH2 || (el0 && el0.closest('.pinned-section-body')))) {
    postMsg({ name: 'multiAction', action: 'pin', ids: dragIds });
    endDrag();
    return;
  }
  if (onPinnedH2 && !isDragFromPinned) {
    if (dragType === 'note') {
      postMsg({ name: 'contextMenu', action: 'pinNote', id: dragId, itemType: 'note' });
    } else if (dragType === 'folder') {
      postMsg({ name: 'contextMenu', action: 'pinFolder', id: dragId, itemType: 'folder' });
    }
    endDrag();
    return;
  }

  // Drop on pinned body -> reorder for pinned drags, pin-at-position otherwise
  var onPinnedB2 = el0 ? el0.closest('.pinned-section-body') : null;
  if (onPinnedB2) {
    var pinnedTarget = target && target.classList.contains('pinned-item') ? target : null;
    if (isDragFromPinned) {
      if (pinnedTarget && pinnedTarget.dataset.id !== dragId) {
        var rect2 = pinnedTarget.getBoundingClientRect();
        var y2 = e.clientY - rect2.top;
        var pos2 = y2 < rect2.height * 0.5 ? 'before' : 'after';
        postMsg({ name: 'reorderPinned', dragId: dragId, dragType: dragType, targetId: pinnedTarget.dataset.id, position: pos2 });
      }
    } else {
      // Anywhere in the body pins the item at that spot (#38 follow-up):
      // before/after the hovered pinned row, or appended on empty space.
      var paMsg = { name: 'pinItemAt', dragId: dragId, dragType: dragType };
      if (pinnedTarget && pinnedTarget.dataset.id !== dragId) {
        var rect4 = pinnedTarget.getBoundingClientRect();
        paMsg.targetId = pinnedTarget.dataset.id;
        paMsg.position = (e.clientY - rect4.top) < rect4.height * 0.5 ? 'before' : 'after';
      }
      postMsg(paMsg);
    }
    endDrag();
    return;
  }

  // Note dropped on a tag folder -> assign that tag
  var onTagF = el0 ? el0.closest('.tag-folder') : null;
  if (onTagF) {
    if (dragType === 'note' && onTagF.dataset.tagId) {
      postMsg({ name: 'tagNoteAdd', tagId: onTagF.dataset.tagId, noteId: dragId, noteIds: dragIds });
    }
    endDrag();
    return;
  }
  if (el0 && (el0.closest('.tags-section-body') || el0.closest('.tags-section-header')
    || el0.closest('.trash-children') || el0.closest('.trash-section-header')
    || el0.closest('.conflict-children') || el0.closest('.conflicts-section-header')
    || el0.closest('.smart-section-body') || el0.closest('.smart-section-header'))) { endDrag(); return; }

  // Pinned items can only be reordered within pinned section
  if (isDragFromPinned) {
    endDrag();
    return;
  }

  // No target tree-item outside special zones -> ignore
  if (!target) {
    endDrag();
    return;
  }

  var targetId = target.dataset.id;
  var targetType = target.dataset.type;

  if (dragId === targetId) { endDrag(); return; } // Can't drop on self
  if (dragIds) {
    if (dragIds.indexOf(targetId) < 0) {
      postMsg({ name: 'dragDrop', dragId: dragId, dragType: dragType, dragIds: dragIds, targetId: targetId, position: 'into' });
    }
    endDrag();
    return;
  }

  var rect = target.getBoundingClientRect();
  var y = e.clientY - rect.top;
  var height = rect.height;

  if (targetType === 'folder') {
    if (y >= height * 0.25 && y <= height * 0.75) {
      postMsg({ name: 'dragDrop', dragId: dragId, dragType: dragType, targetId: targetId, position: 'into' });
    } else {
      var pos = y < height * 0.25 ? 'above' : 'below';
      postMsg({ name: 'dragDrop', dragId: dragId, dragType: dragType, targetId: targetId, position: pos });
    }
  } else if (dragType === 'note') {
    // Note dropped on a note: always report above/below from the cursor. The
    // backend decides whether that means an exact reorder (manual sort) or a
    // plain move into the target's folder (time/title sort).
    var notePos = y < height * 0.5 ? 'above' : 'below';
    postMsg({ name: 'dragDrop', dragId: dragId, dragType: dragType, targetId: targetId, position: notePos });
  } else {
    postMsg({ name: 'dragDrop', dragId: dragId, dragType: dragType, targetId: targetId, position: 'into' });
  }

  endDrag();
});

// ======================== Content Search ========================
var _searchTimer = null;
var _searchMode = false;
var _searchId = 0;

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeHtml(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function highlightText(text, query) {
  var escaped = escapeHtml(text);
  if (!query) return escaped;
  var regex = new RegExp('(' + escapeRegex(query) + ')', 'gi');
  return escaped.replace(regex, '<mark class="search-highlight">$1</mark>');
}

function showSearchContainer(show) {
  var tree = document.getElementById('tree-container');
  var search = document.getElementById('search-results');
  if (tree) tree.style.display = show ? 'none' : '';
  if (search) search.style.display = show ? '' : 'none';
}

function renderNoteItem(item, query) {
  var icon = '\uD83D\uDCDD';
  if (item.is_todo) {
    icon = item.todo_completed ? '\u2611' : '\u2610';
  }
  var html = '<div class="search-result-item tree-item note" data-id="' + item.id + '" data-type="note" data-todo="' + (item.is_todo ? 1 : 0) + '">';
  html += '<span class="icon note-icon">' + icon + '</span>';
  html += '<div class="search-result-content">';
  html += '<div class="search-result-title">' + highlightText(item.title, query) + '</div>';
  if (item.folderName) {
    html += '<div class="search-result-folder">\uD83D\uDCC2 ' + escapeHtml(item.folderName) + '</div>';
  }
  if (item.snippet) {
    html += '<div class="search-result-snippet">' + highlightText(item.snippet, query) + '</div>';
  }
  html += '</div></div>';
  return html;
}

function renderSearchResults(notes, tags, folders, query) {
  var container = document.getElementById('search-results');
  if (!container) return;

  showSearchContainer(true);

  var totalCount = notes.length + tags.length + folders.length;
  var saveBtn = '<button class="search-save-smart" title="' + escapeHtml(T('smartSaveSearch')) + '">\uD83D\uDCBE ' + escapeHtml(T('smartSaveSearch')) + '</button>';
  if (totalCount === 0) {
    container.innerHTML = '<div class="search-status search-status-row"><span>' + T('searchNoResult') + '</span>' + saveBtn + '</div>';
    return;
  }

  var countText = T('searchResultCount').replace('{count}', totalCount);
  var html = '<div class="search-status search-status-row"><span>' + countText + '</span>' + saveBtn + '</div>';

  function sectionHeader(icon, label, count, sectionId) {
    return '<div class="search-section-header" data-section="' + sectionId + '">'
      + '<span class="section-toggle">\u25BC</span> '
      + icon + ' ' + label + ' (' + count + ')'
      + '</div>';
  }

  // --- Folders section ---
  if (folders.length > 0) {
    html += sectionHeader('\uD83D\uDCC1', T('searchSectionFolders'), folders.length, 'folders');
    html += '<div class="search-section-body" id="search-section-folders">';
    for (var f = 0; f < folders.length; f++) {
      var folder = folders[f];
      // Emoji or the notebook's custom image, resolved by the backend. Both go
      // through escapeHtml - this used to splice the emoji in raw.
      var fIcon = folder.icon;
      var folderIconHtml = (fIcon && fIcon.type === 'image')
        ? '<img class="custom-icon" src="' + escapeHtml(fIcon.value) + '" />'
        : escapeHtml((fIcon && fIcon.value) || '\uD83D\uDCC1');
      html += '<div class="search-result-item search-folder-item" data-folder-id="' + folder.id + '">';
      html += '<span class="icon">' + folderIconHtml + '</span>';
      html += '<div class="search-result-content">';
      html += '<div class="search-result-title">' + highlightText(folder.title, query) + '</div>';
      html += '</div></div>';
    }
    html += '</div>';
  }

  // --- Notes section ---
  if (notes.length > 0) {
    html += sectionHeader('\uD83D\uDCDD', T('searchSectionNotes'), notes.length, 'notes');
    html += '<div class="search-section-body" id="search-section-notes">';
    for (var i = 0; i < notes.length; i++) {
      html += renderNoteItem(notes[i], query);
    }
    html += '</div>';
  }

  // --- Tags section ---
  if (tags.length > 0) {
    html += sectionHeader('\uD83C\uDFF7\uFE0F', T('searchSectionTags'), tags.length, 'tags');
    html += '<div class="search-section-body" id="search-section-tags">';
    for (var t = 0; t < tags.length; t++) {
      var tag = tags[t];
      var countLabel = T('searchTagNoteCount').replace('{count}', tag.noteCount);
      html += '<div class="search-result-item search-tag-item" data-tag-id="' + tag.id + '">';
      html += '<span class="icon">\uD83C\uDFF7\uFE0F</span>';
      html += '<div class="search-result-content">';
      html += '<div class="search-result-title">' + highlightText(tag.title, query) + '</div>';
      html += '<div class="search-result-folder">' + countLabel + '</div>';
      html += '</div>';
      html += '<span class="tag-expand-arrow">\u25B6</span>';
      html += '</div>';
      html += '<div class="tag-notes-container" id="tag-notes-' + tag.id + '"></div>';
    }
    html += '</div>';
  }

  container.innerHTML = html;
  _searchMode = true;
}

// Expand a tag in search results to show its notes
function expandTagNotes(tagId, notes) {
  var container = document.getElementById('tag-notes-' + tagId);
  if (!container) return;
  // Toggle: if already has children, collapse
  if (container.children.length > 0) {
    container.innerHTML = '';
    // Rotate arrow back
    var arrow = document.querySelector('.search-tag-item[data-tag-id="' + tagId + '"] .tag-expand-arrow');
    if (arrow) arrow.classList.remove('expanded');
    return;
  }
  var html = '';
  for (var i = 0; i < notes.length; i++) {
    html += renderNoteItem(notes[i], '');
  }
  if (notes.length === 0) {
    html = '<div class="search-status" style="padding-left:30px;">' + T('searchNoResult') + '</div>';
  }
  container.innerHTML = html;
  var arrow = document.querySelector('.search-tag-item[data-tag-id="' + tagId + '"] .tag-expand-arrow');
  if (arrow) arrow.classList.add('expanded');
}

// The Notebooks SECTION (v1.6.3) can be collapsed as a whole; every reveal
// path must open it first or the reveal silently does nothing (#35). Records
// the state flip with the backend when it actually changed.
// Locate a notebook row in the MAIN tree and scroll to it, expanding the
// Notebooks section and ancestors first (#33, #35). The lookup is scoped to
// #main-tree so a pinned copy of the same folder can't shadow the real row.
function locateFolderInTree(folderId) {
  ensureTreeSectionExpanded();
  var mainTree = document.getElementById('main-tree');
  var el = mainTree ? mainTree.querySelector('.tree-item.folder[data-id="' + folderId + '"]') : null;
  if (!el) return;
  expandAncestorsLocal(el);
  requestAnimationFrame(function() {
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.add('locate-flash');
    setTimeout(function() { el.classList.remove('locate-flash'); }, 1500);
  });
}

function ensureTreeSectionExpanded() {
  var body = document.getElementById('main-tree');
  if (!body || !body.classList.contains('collapsed')) return;
  body.classList.remove('collapsed');
  var hdr = document.getElementById('tree-header');
  if (hdr) {
    hdr.classList.remove('collapsed');
    var tg = hdr.querySelector('.toggle');
    if (tg) tg.textContent = '▼';
  }
  postMsg({ name: 'toggleTreeSection' });
}

// Scroll the currently selected note into view in the main tree, expanding
// its collapsed ancestors first. Shared by the auto-reveal on selection
// change (#27), the exit-search path and the toolbar button (#32).
function revealSelectedNote() {
  ensureTreeSectionExpanded();
  var container = document.getElementById('tree-container');
  var mainTree = document.getElementById('main-tree');
  if (!container || !mainTree) return;
  var noteEl = mainTree.querySelector('.tree-item.note.selected');
  // Selection may only exist on a pinned/tag copy - map it back to the main
  // tree row so we expand and scroll the real hierarchy.
  if (!noteEl) {
    var anySel = document.querySelector('.tree-item.note.selected');
    if (anySel && anySel.dataset.id) {
      noteEl = mainTree.querySelector('.tree-item.note[data-id="' + anySel.dataset.id + '"]');
      if (noteEl) noteEl.classList.add('selected');
    }
  }
  if (!noteEl) return;
  var opened = expandAncestorsLocal(noteEl);
  if (opened.length) postMsg({ name: 'revealNote', folderIds: opened });
  // Defer past the scroll-restoring MutationObserver. Smooth scrolling: the
  // continuous scroll listener keeps _savedScrollTop in sync throughout the
  // animation, so the restore can't yank us back to the start.
  requestAnimationFrame(function() {
    noteEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
  });
}

// The query currently shown in search mode, and the custom smart folder it
// came from (its name is the default when saving it back, see #43).
var _lastQuery = '';
var _searchFromSmart = '';

// Fill the search box and run the search now, as if typed.
function runSearch(query, fromSmartName) {
  var input = document.getElementById('search-input');
  if (!input) return;
  input.value = query;
  syncSearchClear();
  _searchFromSmart = fromSmartName || '';
  startSearch(query, 0);
  input.focus();
}

function startSearch(query, delay) {
  if (_searchTimer) clearTimeout(_searchTimer);
  _searchId++;
  var currentSearchId = _searchId;
  _lastQuery = query;
  _searchMode = true;
  var searchContainer = document.getElementById('search-results');
  if (searchContainer) {
    searchContainer.innerHTML = '<div class="search-status">' + T('searching') + '</div>';
  }
  showSearchContainer(true);
  _searchTimer = setTimeout(function() {
    postMsg({ name: 'search', query: query, searchId: currentSearchId });
  }, delay);
}

// A full refresh (setHtml) rebuilds the search box empty and hides the
// results while _searchMode stays set, so a background refresh used to wipe
// the search the user was looking at. Put it back and re-run it. Only when
// the new box is empty, so this cannot loop on its own mutations.
function restoreSearchAfterRefresh() {
  if (!_searchMode || !_lastQuery) return;
  var input = document.getElementById('search-input');
  if (!input || input.value) return;
  input.value = _lastQuery;
  syncSearchClear();
  startSearch(_lastQuery, 0);
}

function exitSearchMode() {
  _searchMode = false;
  _lastQuery = '';
  _searchFromSmart = '';
  showSearchContainer(false);
  // Clearing the search used to dump the user at the top of the tree; bring
  // the note they just opened from the results back into view (#32).
  revealSelectedNote();
}

// The ✕ clear button shows only while the box has text (#37).
function syncSearchClear() {
  var bar = document.querySelector('.search-bar');
  var input = document.getElementById('search-input');
  if (bar && input) bar.classList.toggle('has-text', !!input.value);
}

document.addEventListener('input', function(e) {
  if (e.target.id !== 'search-input') return;
  syncSearchClear();
  var query = e.target.value.trim();

  if (!query) {
    if (_searchTimer) clearTimeout(_searchTimer);
    _searchId++;
    if (_searchMode) exitSearchMode();
    return;
  }

  // Debounce: wait 400ms after typing stops
  startSearch(query, 400);
});

// "Save as smart folder" in the result status line (#43).
document.addEventListener('click', function(e) {
  if (!e.target.closest || !e.target.closest('.search-save-smart')) return;
  var input = document.getElementById('search-input');
  var q = input ? input.value.trim() : _lastQuery;
  if (!q) return;
  postMsg({ name: 'saveSmartFolder', query: q, defaultName: _searchFromSmart });
});

// Handle Escape key to clear search
document.addEventListener('keydown', function(e) {
  if (e.key === 'Escape') {
    var input = document.getElementById('search-input');
    if (input && input.value) {
      input.value = '';
      syncSearchClear();
      if (_searchMode) exitSearchMode();
    }
  }
});

// ======================== Keyboard ========================
// Everything here is document-level inside the panel iframe, so it only fires
// while focus is in Explorer and never competes with the editor. Joplin's own
// F1/F6/F10/F11 are menu accelerators and keep working.
//
// The keyboard cursor is the row (or section header) the keys act on: arrows
// move it, Enter/Space and Left/Right do what a click on it would, F2/Delete
// act on it. A click moves it too. It is kept as a selector plus an occurrence
// index rather than an element, because a re-render replaces every row and the
// same note can be listed twice (pinned and in the tree). A press anywhere
// else clears it, so Delete can never hit a row the user moved away from.
// The outline only shows once a key has moved it (body.kb-active).
var KB_HEADERS = '.pinned-section-header, .smart-section-header, .tree-section-header, .tags-section-header, .trash-section-header, .conflicts-section-header, .search-section-header';
var KB_ITEMS = '.tree-item, .search-folder-item, .search-tag-item, ' + KB_HEADERS;
var KB_KEY_ATTRS = ['id', 'type', 'tagId', 'tagPath', 'smartId', 'folderId', 'section', 'trash'];
var _kbRow = null;

function kbKeyFor(el) {
  var sel;
  if (el.id) {
    sel = '#' + el.id;
  } else {
    sel = '.' + el.classList[0];
    for (var i = 0; i < KB_KEY_ATTRS.length; i++) {
      var k = KB_KEY_ATTRS[i];
      if (el.dataset[k] === undefined) continue;
      var attr = 'data-' + k.replace(/[A-Z]/g, function(c) { return '-' + c.toLowerCase(); });
      sel += '[' + attr + '="' + cssEscapeAttr(el.dataset[k]) + '"]';
    }
  }
  var idx = Array.prototype.indexOf.call(document.querySelectorAll(sel), el);
  return { sel: sel, idx: idx < 0 ? 0 : idx };
}

function keyboardTargetRow() {
  if (!_kbRow) return null;
  var all = document.querySelectorAll(_kbRow.sel);
  return all[_kbRow.idx] || all[0] || null;
}

function kbVisibleItems() {
  var out = [];
  document.querySelectorAll(KB_ITEMS).forEach(function(el) {
    if (el.offsetParent !== null) out.push(el);
  });
  return out;
}

// Headers sit above every row, rows nest by their indent.
function kbLevel(el) {
  if (el.matches(KB_HEADERS)) return -1;
  return parseFloat(getComputedStyle(el).paddingLeft) || 0;
}

// 'expanded', 'collapsed', or null for rows a click does not fold.
function kbExpandState(el) {
  if (el.classList.contains('search-section-header')) {
    var sb = document.getElementById('search-section-' + el.dataset.section);
    return sb ? (sb.classList.contains('collapsed') ? 'collapsed' : 'expanded') : null;
  }
  if (el.matches(KB_HEADERS)) return el.classList.contains('collapsed') ? 'collapsed' : 'expanded';
  if (!el.classList.contains('tree-item') || el.dataset.type === 'note') return null;
  if (el.dataset.trash === '1') {
    var tg = el.querySelector('.toggle');
    var arrow = tg ? tg.textContent : '';
    return arrow === '▼' ? 'expanded' : arrow === '▶' ? 'collapsed' : null;
  }
  if (el.classList.contains('pinned-item')) return null;
  var kids = null;
  if (el.classList.contains('smart-folder')) {
    kids = document.querySelector('.smart-children[data-smart-id="' + el.dataset.smartId + '"]');
  } else if (el.classList.contains('tag-folder')) {
    kids = el.dataset.tagPath
      ? document.querySelector('.tag-children[data-tag-path="' + cssEscapeAttr(el.dataset.tagPath) + '"]')
      : document.querySelector('.tag-children[data-tag-id="' + el.dataset.tagId + '"]');
  } else {
    kids = document.querySelector('.children[data-folder-id="' + el.dataset.id + '"]');
    if (kids && !kids.firstElementChild) kids = null; // empty notebook
  }
  if (!kids) return null;
  return el.classList.contains('collapsed') ? 'collapsed' : 'expanded';
}

function kbScrollParent(el) {
  var c = el.parentElement;
  while (c && c !== document.body) {
    var oy = getComputedStyle(c).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && c.scrollHeight > c.clientHeight) return c;
    c = c.parentElement;
  }
  return null;
}

// scrollIntoView alone leaves a row under the sticky section headers, which
// park at the top and bottom edges in stacked mode. Bring it into view, then
// clear it of every header before it (stuck above) and after it (parked below).
function kbReveal(el) {
  el.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  if (el.matches(KB_HEADERS)) return;
  var c = kbScrollParent(el);
  if (!c) return;
  var r = el.getBoundingClientRect();
  var cr = c.getBoundingClientRect();
  var top = cr.top;
  var bottom = cr.bottom;
  c.querySelectorAll(KB_HEADERS).forEach(function(h) {
    if (h.offsetParent === null) return;
    var hr = h.getBoundingClientRect();
    if (h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) top = Math.max(top, hr.bottom);
    else bottom = Math.min(bottom, hr.top);
  });
  if (r.top < top) c.scrollTop -= top - r.top;
  else if (r.bottom > bottom) c.scrollTop += r.bottom - bottom;
  if (c.id === 'tree-container') _savedScrollTop = c.scrollTop;
}

// Marks the cursor element and gives it real focus, so Tab carries on from
// there when it leaves the sections. Never takes focus from a text field, and
// never pulls it back into the panel: re-renders also repaint while the user
// is typing in the editor.
function kbPaint() {
  document.querySelectorAll('.kb-cursor').forEach(function(old) {
    old.classList.remove('kb-cursor');
    old.removeAttribute('tabindex');
  });
  var el = keyboardTargetRow();
  if (!el || !document.body.classList.contains('kb-active')) return null;
  el.classList.add('kb-cursor');
  el.setAttribute('tabindex', '-1');
  var a = document.activeElement;
  var typing = a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable);
  if (!typing && a !== el && document.hasFocus()) el.focus({ preventScroll: true });
  return el;
}

function kbMoveTo(el) {
  _kbRow = kbKeyFor(el);
  document.body.classList.add('kb-active');
  kbPaint();
  kbReveal(el);
}

// Re-renders replace the rows; put the cursor back on the new copy.
new MutationObserver(function() {
  if (_kbRow && document.body.classList.contains('kb-active')) kbPaint();
}).observe(document.body, { childList: true, subtree: true });

document.addEventListener('mousedown', function(e) {
  document.body.classList.remove('kb-active');
  var row = e.target.closest ? e.target.closest(KB_ITEMS) : null;
  if (!row) {
    // Using a context menu or dialog is not moving away from the row.
    if (e.target.closest && e.target.closest('#ctx-menu')) return;
    _kbRow = null;
    kbPaint();
    return;
  }
  _kbRow = kbKeyFor(row);
  kbPaint();
}, true);

// Action per key for a row, or nothing. Mirrors what the context menu offers:
// trash rows, smart folders and virtual tag prefixes have no rename or delete
// here, and a conflict note can be deleted but not renamed.
function keyboardAction(key, row) {
  var type = row.dataset.type;
  if (row.dataset.trash === '1') return null;
  if (type === 'tag') {
    if (!row.dataset.tagId) return null;
    return { action: key === 'F2' ? 'renameTag' : 'deleteTag', id: row.dataset.tagId, itemType: 'tag' };
  }
  if (type === 'note') {
    if (key === 'F2' && row.dataset.conflict === '1') return null;
    return { action: key === 'F2' ? 'renameNote' : 'deleteNote', id: row.dataset.id, itemType: 'note' };
  }
  if (type === 'folder') {
    return { action: key === 'F2' ? 'renameFolder' : 'deleteFolder', id: row.dataset.id, itemType: 'folder' };
  }
  return null;
}

// Arrows, Home/End, Enter/Space and Tab (#47), laid out like Windows Explorer.
// Shift+Up/Down also extends the multi-selection (#49).
// Tab only walks the section headers while there is a header to go to; past
// the last one it is left alone, so focus can still leave the panel.
function keyboardNavigate(e) {
  var items = kbVisibleItems();
  if (!items.length) return false;
  var cur = keyboardTargetRow();
  var i = cur ? items.indexOf(cur) : -1;
  if (e.key === 'Tab') {
    if (i < 0) return false;
    var step = e.shiftKey ? -1 : 1;
    for (var t = i + step; t >= 0 && t < items.length; t += step) {
      if (items[t].matches(KB_HEADERS)) { kbMoveTo(items[t]); return true; }
    }
    return false;
  }
  if (i < 0) {
    // First key with no cursor lands on the open note, else the first row.
    if (e.key === 'Enter' || e.key === ' ') return false;
    var sel = items.filter(function(el) { return el.classList.contains('selected'); })[0];
    kbMoveTo(sel || items[0]);
    return true;
  }
  var state;
  switch (e.key) {
    case 'ArrowDown':
    case 'ArrowUp': {
      var next = items[i + (e.key === 'ArrowDown' ? 1 : -1)] || cur;
      kbMoveTo(next);
      if (e.shiftKey) multiExtendTo(next, cur);
      return true;
    }
    case 'Home': kbMoveTo(items[0]); return true;
    case 'End': kbMoveTo(items[items.length - 1]); return true;
    case 'Enter':
    case ' ':
      kbMoveTo(cur);
      cur.click();
      return true;
    case 'ArrowRight':
      state = kbExpandState(cur);
      kbMoveTo(cur);
      if (state === 'collapsed') cur.click();
      else if (state === 'expanded' && items[i + 1] && kbLevel(items[i + 1]) > kbLevel(cur)) kbMoveTo(items[i + 1]);
      return true;
    case 'ArrowLeft':
      state = kbExpandState(cur);
      kbMoveTo(cur);
      if (state === 'expanded') { cur.click(); return true; }
      var lv = kbLevel(cur);
      for (var p = i - 1; p >= 0; p--) {
        if (kbLevel(items[p]) < lv) { kbMoveTo(items[p]); break; }
      }
      return true;
  }
  return false;
}

var KB_NAV_KEYS = { ArrowUp: 1, ArrowDown: 1, ArrowLeft: 1, ArrowRight: 1, Home: 1, End: 1, Enter: 1, ' ': 1, Tab: 1 };

document.addEventListener('keydown', function(e) {
  var nav = KB_NAV_KEYS[e.key] === 1;
  if (!nav && e.key !== 'F2' && e.key !== 'F5' && e.key !== 'Delete') return;
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  if (e.shiftKey && e.key !== 'Tab' && e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
  // Text fields (search box, inline prompts) keep every one of these keys.
  var el = e.target;
  if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
  // A toolbar button keeps Enter, Space and Tab.
  if (el && el.tagName === 'BUTTON') return;
  if (document.getElementById('ctx-menu')) return;
  if (nav) {
    if (keyboardNavigate(e)) e.preventDefault();
    return;
  }
  if (e.repeat) return;
  if (e.key === 'F5') {
    e.preventDefault();
    postMsg({ name: 'refreshView' });
    return;
  }
  var row = keyboardTargetRow();
  if (e.key === 'Delete' && row && multiActive() && multiEligible(row) && _multi.indexOf(row.dataset.id) >= 0) {
    e.preventDefault();
    postMsg({ name: 'multiAction', action: 'delete', ids: _multi.slice() });
    return;
  }
  var act = row ? keyboardAction(e.key, row) : null;
  if (!act) return;
  e.preventDefault();
  postMsg({ name: 'contextMenu', action: act.action, id: act.id, itemType: act.itemType });
});

// ======================== Multi-select (#49) ========================
// Ctrl/Cmd+click toggles a note, Shift+click selects the range from the last
// Ctrl+clicked note, Shift+Up/Down extends it from the keyboard cursor. A
// plugin cannot set Joplin's own note selection, so this one is Explorer's:
// the menu, Delete and drag act on it, while other plugins' commands keep
// seeing Joplin's selection. A plain click on a row or Escape ends it.
var _multi = [];
var _multiAnchor = null;

function multiEligible(row) {
  return !!row && row.classList.contains('tree-item') && row.dataset.type === 'note' && !!row.dataset.id
    && row.dataset.trash !== '1' && row.dataset.conflict !== '1';
}

function multiVisibleNotes() {
  var out = [];
  document.querySelectorAll('.tree-item.note').forEach(function(r) {
    if (r.offsetParent !== null && multiEligible(r)) out.push(r);
  });
  return out;
}

function multiActive() { return _multi.length > 1; }

function multiPaint() {
  document.querySelectorAll('.multi-selected').forEach(function(el) { el.classList.remove('multi-selected'); });
  document.body.classList.toggle('multi-active', _multi.length > 0);
  _multi.forEach(function(id) {
    document.querySelectorAll('.tree-item.note[data-id="' + id + '"]').forEach(function(el) {
      if (multiEligible(el)) el.classList.add('multi-selected');
    });
  });
}

function multiClear() {
  if (!_multi.length) return;
  _multi = [];
  _multiAnchor = null;
  multiPaint();
}

function multiAnchorRow() {
  if (!_multiAnchor) return null;
  var all = document.querySelectorAll(_multiAnchor.sel);
  return all[_multiAnchor.idx] || all[0] || null;
}

// Ids of the visible notes between two rows, both included.
function multiRange(fromRow, toRow) {
  var rows = multiVisibleNotes();
  var a = rows.indexOf(fromRow);
  var b = rows.indexOf(toRow);
  if (a < 0 || b < 0) return [toRow.dataset.id];
  var ids = [];
  rows.slice(Math.min(a, b), Math.max(a, b) + 1).forEach(function(r) {
    if (ids.indexOf(r.dataset.id) < 0) ids.push(r.dataset.id);
  });
  return ids;
}

// The note open in the editor starts the selection, as in Joplin's list.
function multiSeed() {
  if (_multi.length) return;
  var open = document.querySelector('.tree-item.note.selected');
  if (open && multiEligible(open) && open.offsetParent !== null) {
    _multi.push(open.dataset.id);
    if (!_multiAnchor) _multiAnchor = kbKeyFor(open);
  }
}

// Capture phase, so a modified click never reaches the dispatcher that opens
// the note.
document.addEventListener('click', function(e) {
  var row = e.target.closest ? e.target.closest('.tree-item') : null;
  if (!row) return;
  var mod = e.ctrlKey || e.metaKey;
  if (!mod && !e.shiftKey) { multiClear(); return; }
  if (!multiEligible(row)) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  multiSeed();
  if (e.shiftKey) {
    var anchor = multiAnchorRow() || row;
    var range = multiRange(anchor, row);
    if (mod) range.forEach(function(id) { if (_multi.indexOf(id) < 0) _multi.push(id); });
    else _multi = range;
  } else {
    var at = _multi.indexOf(row.dataset.id);
    if (at >= 0) _multi.splice(at, 1); else _multi.push(row.dataset.id);
    _multiAnchor = kbKeyFor(row);
  }
  multiPaint();
}, true);

// Shift+Up/Down: the cursor has already moved to row; select from the anchor.
function multiExtendTo(row, fromRow) {
  if (!multiEligible(row)) return;
  if (!_multiAnchor) _multiAnchor = kbKeyFor(multiEligible(fromRow) ? fromRow : row);
  _multi = multiRange(multiAnchorRow() || row, row);
  multiPaint();
}

// Re-renders replace the rows: drop deleted notes, repaint the rest.
new MutationObserver(function() {
  if (!_multi.length) return;
  _multi = _multi.filter(function(id) { return !!document.querySelector('.tree-item.note[data-id="' + id + '"]'); });
  multiPaint();
}).observe(document.body, { childList: true, subtree: true });

document.addEventListener('keydown', function(e) {
  if (e.key !== 'Escape' || !_multi.length) return;
  var el = e.target;
  if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
  multiClear();
});

function multiMenuHtml(x, y) {
  var n = _multi.length;
  var allPinned = _multi.every(function(id) { return isPinned(id); });
  var anyTodo = _multi.some(function(id) {
    var r = document.querySelector('.tree-item.note[data-id="' + id + '"]');
    return r && r.dataset.todo === '1';
  });
  var item = function(action, label, extra) {
    return '<div class="ctx-item' + (extra || '') + '" data-multi="' + action + '">' + label + '</div>';
  };
  var html = '<div id="ctx-menu" class="context-menu" style="left:' + x + 'px;top:' + y + 'px;">'
    + '<div class="ctx-label">' + escapeHtml(T('multiSelected').split('{n}').join(String(n))) + '</div>'
    + '<div class="ctx-sep"></div>'
    + item(allPinned ? 'unpin' : 'pin', allPinned ? T('ctxUnpin') : T('ctxPin'))
    + '<div class="ctx-sep"></div>'
    + item('setTags', T('ctxSetTags'));
  if (anyTodo) html += item('toggleTodo', T('ctxToggleTodo'));
  html += item('move', T('ctxMoveToFolder'))
    + '<div class="ctx-sep"></div>'
    + '<div class="ctx-item ctx-drill">' + T('ctxExport') + '<span class="ctx-sub-arrow">▶</span></div>'
    + '<div class="ctx-export-template" style="display:none" data-title="' + T('ctxExport') + '">'
    + '<div class="ctx-item" data-multi="export" data-format="md">Markdown</div>'
    + '<div class="ctx-item" data-multi="export" data-format="md_frontmatter">Markdown + Front Matter</div>'
    + '<div class="ctx-item" data-multi="export" data-format="jex">JEX</div>'
    + '<div class="ctx-item" data-multi="export" data-format="html_file">HTML File</div>'
    + '<div class="ctx-item" data-multi="export" data-format="html">HTML Directory</div>'
    + '</div>'
    + '<div class="ctx-sep"></div>'
    + item('delete', T('ctxDeleteNotes'), ' ctx-danger')
    + '</div>';
  return html;
}

// ✕ clear button (#37): clears, hides itself, refocuses the input.
document.addEventListener('click', function(e) {
  if (!e.target.closest || !e.target.closest('#search-clear')) return;
  var input = document.getElementById('search-input');
  if (input) {
    input.value = '';
    if (_searchMode) exitSearchMode();
    input.focus();
  }
  syncSearchClear();
});
