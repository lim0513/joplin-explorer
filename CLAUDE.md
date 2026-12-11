# Joplin Explorer — Project Notes

Things that aren't obvious from the code or the Joplin docs. If you're about to release, start with **Release pipeline**.

---

## Toolbar / command icons

Joplin desktop bundles `@fortawesome/fontawesome-free@5.15.4` - **Font Awesome 5, not 6**. An `iconName` that only exists in FA6 (e.g. `fa-folder-tree`) produces a button that is present and clickable but renders NO glyph, with no warning in the console. Check a candidate against the installed app before shipping:
```
grep -a -c "fa-sitemap:before" "$LOCALAPPDATA/Programs/Joplin/resources/app.asar"
```

Confirmed present in 5.15.4: `fa-sitemap`, `fa-folder-open`, `fa-columns`, `fa-stream`. Absent: `fa-folder-tree`.

---

## Workflow with the user (IMPORTANT)

- **Do not publish eagerly.** Default loop while iterating: edit → `npx webpack --env production` → `node scripts/pack-jpl.js` → tell the user it's in `publish/`, and let them test. Only bump the version, tag, GitHub-release and `npm publish` **when the user says 发布 / "release"**.
- If testing through **Development plugins**: a dev-loaded plugin conflicts with the store-installed copy (same id); one must be disabled.
- Commit locally during development; push together with the release.

## Release pipeline (CRITICAL)

`publish/plugin.jpl` is a **plain, UNCOMPRESSED tar archive** (never gzip it - Joplin mobile/web reject a gzipped .jpl with "Invalid tar header"; desktop only tolerates it because its reader sniffs for gzip) containing its own copy of `manifest.json`. Joplin uses the **outer** manifest (or the npm registry metadata) to decide whether an update is available, but reads the version actually installed from the **inner** manifest inside the `.jpl`.

If these disagree, Joplin gets stuck in an update loop: it sees a newer outer version, downloads and installs the `.jpl`, the inner manifest still reports the old version, on next restart Joplin prompts again — forever.

**Before every release:**

1. Bump version in BOTH `src/manifest.json` AND `package.json`.
2. Run `npm run dist` — this MUST regenerate `publish/plugin.jpl` so the inner manifest matches.
3. Verify the inner manifest:
   ```
   tar -xf publish/plugin.jpl -C /tmp/check && cat /tmp/check/manifest.json
   ```
   Inner version MUST equal `src/manifest.json`'s version.
4. Only then `npm publish` and upload `publish/plugin.jpl` to the GitHub release.

`publish/plugin.jpl` is NOT tracked in git (`.gitignore` covers the whole `publish/` directory). `scripts/pack-jpl.js` is the only thing that rebuilds it. **Do not skip it, do not hand-edit the .jpl.**

Between v1.2.0 and v1.2.3 nothing refreshed `publish/plugin.jpl`. The outer manifest advanced; the inner one was frozen at v1.2.2. Users got trapped in the update loop. v1.2.4 fixed the build. Do not let this recur.

### Semver

`1.2.1.1` is **not** a valid semver — npm will reject it. Use `1.2.2`. Patch bumps only have three components.

### npm publishing

- npm Granular Access Tokens default to **7-day expiration**. Set longer if you need.
- For security-key users, the token MUST have **"Bypass 2FA when publishing"** checked. Without it, `npm publish` errors with `EOTP` and a security-key user cannot satisfy the prompt.
- `npm unpublish` is only allowed within 24h. After that, the broken version stays forever — bump and move on, optionally `npm deprecate`.
- Default to one-shot tokens: generate → publish → delete.
- The token lives in `C:\Users\user\source\repos\.npm-publish-token.txt` (one level above the repos, so it is never git-tracked). That file is a **memo**, not a bare token — extract the value with a regex (`npm_[A-Za-z0-9]+`) before writing `.npmrc`. Dumping the whole file in makes `npm publish` fail with a misleading **404** (npm masks auth failures as 404).
- **npm STAGES a publish before it lands, and the CLI lies about it.** The first `npm publish` uploads the tarball into a staging queue for malware scanning; the version is NOT live yet. Publishing again while the scan runs fails with `E409 Cannot publish over previously staged version`. Nothing is broken and nothing needs clearing - wait a few minutes and publish again. Do NOT bump the version to escape it, and do NOT go hunting for a way to discard the stage: `npm stage list` reports "No staged versions" the whole time, because a package still being scanned is invisible to it.
- **Never filter the output of `npm publish`.** It prints `+ package@version` BEFORE the upload is accepted, so grepping for that line reports success on a failed publish. Read the whole output, and confirm against the registry itself:

  ```
  curl -s https://registry.npmjs.org/<pkg> | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);console.log(j['dist-tags'].latest)})"
  ```

  `npm view <pkg> version` is cached and can report the OLD version for a while after a successful publish, so disagreement between the two means "check again", not "it failed".
- `npm stage` (list / approve / reject) needs a newer CLI than 11.11. Run it with `npx npm@latest stage ...` rather than upgrading npm globally.

---

## Plugin runtime context

- The plugin entry (`src/index.ts`) runs in **Node.js context** inside Joplin's plugin host — `fs`, `path`, `crypto`, `process`, etc. are all available.
- `joplin` is injected as a **global** at runtime. Use `declare const joplin: any;` at the top of `src/index.ts`. **Do NOT add `import joplin from 'api'`** — it breaks the build with "Cannot find module 'api'". The `api/` stub was removed in commit c84a518.
- The webview (`src/webview/panel.js`) runs in a sandboxed browser-like context. It cannot import npm packages — it's loaded as a plain script via `copy-webpack-plugin`. Communicate with the host via `webviewApi.postMessage` / `joplin.views.panels.postMessage`.
- `process.env.HOME` is not set on Windows (it's `USERPROFILE`). Code that expands `~/` paths must handle this — currently `normalizeLocalIconPath` only expands on POSIX. Acceptable since `~/` is a Unix convention.

## Joplin API quirks

- `SettingItemType` numeric values: `Int=1`, `String=2`, `Bool=3`, `Array=4`, `Object=5`, `Button=6`.
- Settings registration must use `joplin.settings.registerSettings({...})` (**plural**). The singular `registerSetting()` is deprecated and silently fails — manifest as the panel hanging at "Loading..." with no error.
- `joplin.workspace.onNoteChange(handler)` fires very frequently while a user is typing in the editor. **Always debounce** (we use 600 ms) — direct refresh per fire is unusable.
- `joplin.settings.onChange` event payload has `event.keys: string[]`.
- `joplin.data.get(['search'], { query, ... })` uses **FTS5 with tokenization** — it does **not** substring-match. Querying `"8121R"` will not find `"KY8121R"`. We combine FTS results with a local case-insensitive title substring scan against `allNotesCache` to compensate. Don't lose that fallback.
- `joplin.plugins.dataDir()` returns a per-plugin persistent directory. Use it for caches like icon files; never write under the install location.

## Theming (CSS variables)

- **`--joplin-color2` is the SIDEBAR TEXT colour, not an accent.** In light themes Joplin's sidebar is dark with white text, so `color2` is *white* — using it for borders/outlines/text on the panel background makes them invisible on light themes. Use **`--joplin-url-color`** as the accent (it is guaranteed readable against the background in every theme). Fixed across all 10 usages in PR #30; don't reintroduce it.
- `--joplin-selected-color` works well for focus rings / soft highlights.
- **Always sanity-check new CSS against a light theme.** The whole `color2` class of bugs shipped because development only ever happened on a dark theme.

## Import / export via the native engine

- Plugins **cannot enumerate** `InteropService.modules()`, so a plugin can never reproduce the full File > Import list (which is built per module × source).
- `importFrom` **with no arguments** shows a generic type prompt. For multi-source formats (md/html/enex, which accept both file and directory) `sourceType` is then unset and the picker degrades to *directory selection* on Windows. Passing partial options is worse: the block that auto-fills `destinationFolderId`/`outputFormat` is skipped entirely. If calling it programmatically, pass **all** of `{sourcePath, importFormat, outputFormat, sourceType, destinationFolderId}`.
- **`joplin.interop.registerImportModule` is the supported way to add a format.** Registered modules appear in File > Import (MenuBar listens for `modulesChanged`). `onExec` receives `{sourcePath, options, warnings}`; the target notebook is `options.destinationFolderId`. The native menu label renders as `FORMAT - description`, so don't repeat the format name in the description.
- We deliberately **do not ship our own importer**: the native one converts *and* attaches images as resources. Explorer only contributes the CSV modules (Markdown table / code block). See v1.6.0.
- **`openFolder` selects the folder AND opens its first note.** That side effect makes it unsuitable for "sync the panel's clicked folder to Joplin's selection" — expanding a notebook must not open a note.

## The plugin API sandbox proxy

`joplin.*` is an IPC proxy that accumulates the property path. **Never stash a namespace in a variable or probe a method with property access:**

```ts
const interop = joplin.interop;
if (interop.registerImportModule) { ... }   // WRONG: path becomes
                                            // "joplin.interop.registerImportModule.registerImportModule"
await joplin.interop.registerImportModule({ ... });  // RIGHT: full chain, every call
```

Wrap in try/catch for older cores instead of feature-detecting by property access.

## Webview drag-and-drop pitfalls

- HTML5 `effectAllowed` and `dropEffect` must agree. `effectAllowed='move'` **rejects** `dropEffect='copy'` and produces a "forbidden" cursor with no visible error. If you see the forbidden cursor on a drop target you think you set up correctly, this is almost always the cause.
- `event.target` inside `dragover`/`drop` can be a **Text node** (`nodeType === 3`) — Text nodes have no `.closest()` method. Always do `if (el && el.nodeType === 3) el = el.parentElement;` before calling `.closest()`.
- For drag highlights, use CSS `outline` (not `border`) — `border` shifts layout and causes content to jump during drag-over.
- **Keep the internal payload OFF `text/plain`.** It used to carry our `{id,type,pinned}` JSON, which meant dropping a note into the editor inserted that blob in front of the link. The native note list sets no `text/plain` at all. We now use the custom mime **`text/x-je-item`** and leave `text/plain` empty, so external drops see only Joplin's own `text/x-jop-note-ids` payload and produce a clean `[title](:/id)` link (#21).
- Position drop-zone hints with `position: sticky; bottom: 0` (gated by a `dragging-active` class on the container) for the bottom create-notebook zone — `position: fixed` works for hover overlays but won't scroll with the tree.
- The dragging-active class is added on `dragstart` and removed on `dragend`/`drop`. Splitting `clearDropIndicators()` (visual only) from `endDrag()` (also removes `dragging-active`) prevents flickering when moving between targets.

## XSS

- The webview is HTML built from JS strings (`setHtml`). Anything that came from a user-controlled source (note title, folder name, search query, pinned label) must go through `escapeHtml` before being concatenated into HTML.
- `highlightText(text, query)` must escape `text` **always**, including when `query` is empty — the early-return path bit us once. Treat `escapeHtml` as the default and `<mark>` injection as the deliberate exception.
- For image icons sourced from user settings: the `src` attribute value still goes through `escapeHtml`. `data:image/svg+xml` is acceptable because browsers disable scripts inside SVG loaded via `<img>`.

## v1.3.0 refactor notes (2026-07)

- **Notes are fetched with ONE paginated `['notes']` query** (`getAllNotes`) and grouped by `parent_id` locally. Do not reintroduce per-folder `['folders', id, 'notes']` loops - that was O(folder count) API call series.
- **Folder collapse/expand never re-renders the panel.** The webview toggles `.collapsed` on the row + children (`toggleFolderLocal`), both open/closed icon variants are always in the DOM (CSS picks one), and the backend `toggleFolder`/`togglePinnedCollapse` handlers ONLY record state. Full refresh on a toggle would refetch everything and reset scroll.
- **Icon setting resolution is cached** (`resolveIconSettingCached`, keyed settingKey:value). The settings onChange handler calls `clearIconResolveCache()` - keep that pairing.
- **`scripts/pack-jpl.js` asserts version consistency** across src/manifest.json, package.json and publish/manifest.json and exits non-zero on mismatch. This is the guard against the v1.2.0-1.2.3 update-loop incident; never bypass it.
- **Big message branches live in named functions** (`handleSearch`, `handleContextMenu`, `handleDragDrop`) inside onStart; the onMessage chain stays thin. i18n tables live in `src/i18n.ts`.
- **panel.js has a single document-level click dispatcher** (ordered: ctx-item, menu close, search tag/folder, pinned header, section header, tree item, toolbar). The old five separate listeners depended on registration order and handled clicks on already-detached menu items.
- Folder lookups go through the `folderById` map rebuilt in `refreshPanel`; don't add linear `allFoldersCache` scans for id lookups.
- Tag search shows counts from ONE bounded call per tag (`limit: 100`, `"100+"` when has_more). Exact counting via full pagination made searches crawl.

## Project conventions

- **Not based on `generator-joplin`.** This project has its own simplified webpack config plus `scripts/pack-jpl.js`. The official template's gulp pipeline, plugin config file, and helper scripts are absent — don't assume they exist.
- **Pinned items** are stored as a **single ordered array** `[{id, type}]`, not split into `{notes: [], folders: []}`. Single array is required for arbitrary cross-type reordering. `loadPinned()` has migration logic for the old shape — don't remove it.
- **Deleted pinned items are auto-cleaned** every `refreshPanel` by filtering against current folder/note id sets. If you change the refresh path, keep this filter.
- **Native dialogs** (`showNativeInput`, `showNativeConfirm`, `showNativeInfo`) are this project's reusable wrappers around `joplin.views.dialogs`. Use them instead of `window.prompt`/`confirm` (which don't exist in the plugin host).
- **`updateNote` postMessage** updates one note's title/icon in place without rebuilding the whole tree. Falls back to full `refreshPanel` when the change moves the note to another folder or breaks current sort order.

## #23 per-note / per-folder icons — settled design (NOT yet implemented)

Verified 2026-07-28 against a live Joplin (test profile), correcting an earlier wrong assumption:

- **`user_data` IS bulk-readable**: it's a plain column on notes/folders/tags, accepted in the `fields=` list of paginated GET queries. Confirmed empirically: write via `PUT /notes/:id {user_data}`, then `GET /notes?fields=id,user_data` returns it. The old claim "user_data needs one API call per note" was false — do NOT re-reject the design on those grounds.
- **Storage**: per-note icon AND per-folder open-state icon both live in `user_data`. Syncs across devices, invisible in every Joplin UI, zero migration.
- **Write** with the official plugin API `joplin.data.userDataSet(ModelType, id, key, value)` — it namespaces per-plugin and carries sync-merge metadata. Do not hand-write the raw JSON envelope (my test did; fine for a probe, wrong for production).
- **Read** in bulk: add `user_data` to the `fields` of `getAllNotes` / folder fetch, parse the envelope in the same pass that counts checkboxes. Zero extra API calls.
- **UI**: context-menu "Set icon… / Clear icon" on notes and folders, reusing `showNativeInput` + `resolveIconSettingCached` (emoji / URL / file path all work already). In-place refresh via the `updateNote` path.
- Per-folder pairing completes the global open/close pair: `getFolderIcon` currently returns the same native emoji for both states (line ~380) — the user_data open-variant overrides the open state only.
- Rejected alternatives (kept for the record): title-leading-emoji convention and frontmatter `icon:` (both pollute user content; frontmatter parse would have been free since getAllNotes already fetches body); plugin-settings map + config-note sync (doesn't sync natively / extra machinery).

## SOLVED: the "vanishing dragToEmpty message" (2026-07-31, fixed in v1.6.7)

The message never vanished. Two compounding facts created a phantom transport bug and burned a whole debugging session:

1. **Plugin-HOST console output (info AND error alike) is INVISIBLE in the window devtools.** Only webview console output shows there. Every host-side probe was blind, which made "handler never runs" look proven when the handler was running and throwing. **When debugging host-side code, use `showNativeInfo` dialogs (or write to a file) — never console.**
2. **Newer Joplin requires `parentId` on `openFolderDialog` even with `isNew: true`** (`''` = root). Without it the command throws `parentId must be specified when creating a new folder` — invisibly, per fact 1. The toolbar's newNotebook (#16) had been silently broken by the same Joplin upgrade; nobody noticed for the same reason.

Every `openFolderDialog` call must pass `parentId` (all three call sites do now). The decisive experiment was replacing console probes with `showNativeInfo` dialogs — console-free, cannot be invisible; do that FIRST next time a host-side handler "isn't running".

## Conflicts section (#46)

- Conflicts is a **virtual notebook**: no folders row, fixed id `c04f1c7c04f1c7c04f1c7c04f1c7c04f`. `GET /notes` hides `is_conflict = 1` unless `include_conflicts=1`, and the API cannot filter on it, so they are fetched inside `getAllNotes` and split out in `refreshPanel`. The trash queries need the same flag or a deleted conflict appears nowhere.
- **Opening one is the hard part** - measured in a real instance. `openNote` resolves `parent_id`, so the list shows the original notebook (the note opens, but the editor toolbar is greyed because it is not in that list), and it throws if the notebook is gone. That is not rare: `Folder.markNotesAsConflict` makes conflicts of a remotely deleted notebook's notes. `openFolder` on the virtual id does NOT select the clicked note. `openNoteInNewWindow` works with a missing parent (WINDOW_OPEN never loads the folder). `revealInNotebook` is exact but newer than Joplin as installed here, so that first step of the chain is untested.
- `POST /notes` drops `is_conflict`; `PUT` accepts it. That is how to make test conflicts.

## Multi-select (#49)

- **Explorer's own selection, not Joplin's.** `joplin.workspace` can only read `selectedNoteIds`, and no command selects several notes (checked in 3.7.22), so other plugins' commands never see it. #25 was closed on that limit; #49 got the Explorer-side version because the bulk actions are real: `setTags`, `moveToFolder` and `exportNotes` all take a list of ids.
- Ctrl/Shift+click is caught in a **capture-phase** click listener with `stopImmediatePropagation`, so the dispatcher that opens notes never sees it. A plain click on a row, Escape, or a right click outside the selection ends it.
- Stored as ids (a note can be listed twice) and repainted by a MutationObserver after every re-render; ids whose rows are gone are dropped. The open note seeds the selection, as in Joplin's list, and while a selection exists the open-note highlight only shows if it is part of it.
- Backend: `multiAction` message (pin, unpin, setTags, move, toggleTodo, export, delete), plus `dragIds` / `noteIds` on `dragDrop`, `tagNoteAdd` and `dragToEmpty`. A multi drag is always a plain move into the target folder; no exact slot in manual sort.

## Export

- `exportNotes(noteIds, format, dir)` hardwires a **directory** target, so it can only run directory formats (md, md_frontmatter, html, raw). JEX is a file format: a note's JEX is its `raw` export tarred by `writeTarFromDir` (files at the archive root, like Joplin's own exporter). Verified by re-importing with `importFrom` in a test instance, attachment included.
- `exportFolders(folderIds, format, path)` switches to a file target when `path` is not a directory, and refuses a directory for JEX. Hence `jexPathIn`: the plugin API has a folder picker but no save dialog, so the archive is written as "<title>.jex" inside the chosen folder.
- **HTML File (#50)** is the native "HTML - HTML File": the note's `html` directory export, written to a temp dir, then packed by `@joplin/htmlpack` (bundled; the same packer Joplin's file exporter runs) into "<title>.html" in the chosen folder. One file per note, also for multi-select; notebooks don't get it, as in Joplin (the file exporter is not a note archive). Pinned to an htmlpack version at least two weeks old.
- **userstyle.css (#52).** The native note list and File > Export pass `customCss: state.customViewerCss` (and `plugins`) to the exporter; the `exportNotes` / `exportFolders` commands pass neither, so our HTML came out unstyled. `MdToHtml.render` appends customCss at the END of the note's inline `<style>` (after the theme CSS, inside `<div class="exported-note">`) - NOT as a pluginAssets link; `allAssets()` is the other path, not the exporter's. `addUserCssToExport` puts it there; `readUserNoteCss` reads `<rootProfileDir>/userstyle.css` (`globalValue('rootProfileDir')` works: Setting.value returns constants). Applied to HTML File and HTML Directory (note, multi, notebook). Directory exports go through a temp dir only when there is CSS, then `copyExportInto` mimics Joplin writing into an existing folder (note pages `Title (1).html`, folders merge). Verified byte-identical to the native export in a test instance, except checkbox ids (a render-wide counter).
- Still unreachable, so still different from native: CSS other plugins add with `joplin.window.loadNoteCssFile` (it lives in `customViewerCss`, which a plugin cannot read), and other plugins' Markdown renderer rules (`plugins`).
- **Getting native export output in a test instance** (to diff against): the renderer bundles its own `@electron/remote`, so stubbing `getGlobal('joplinBridge')` from CDP does not reach Joplin's code. Patch the main process instead: `require('@electron/remote').require('vm').runInThisContext("global.joplinBridge.showOpenDialog = async () => ['<dir>']")`, then click File > Export all > HTML Directory via `Menu.getApplicationMenu()`.
- #48: formats added by other plugins (docx exporters) cannot be offered. The plugin API can register an exporter but not list them, and a file-target exporter could not be reached through `exportNotes` anyway.
- The folder picker is a native dialog CDP cannot answer. To test exports, pack a copy of `publish/` whose `showOpenDialog({properties:["openDirectory"]})` calls are replaced by a fixed path; overriding `joplin.views.dialogs` from DevTools does nothing (every access returns a fresh proxy).

## Notebook sort (#51)

- `folderSortMode` setting; `manual` (the `folderOrder` drag order, title on ties) stays the default, it was the only order before. Ordering is a rank per folder from `rankFolders`, and `buildTree` compares siblings by it.
- `joplin` mirrors `Folder.allForDisplay`: title (natural collator) in the chosen direction, then for `last_note_user_updated_time` a stable re-sort by the newest note in the notebook or any sub-notebook; a notebook without notes uses its own `user_updated_time`. Note that Joplin's "not reversed" updated order is OLDEST first. Verified identical to the native sidebar in a test instance.
- Joplin's notebook sort is changed from its View menu and fires no plugin event: `folders.sortOrder.field` / `.reverse` are read with `globalValue` on every render and polled every 2 s while the mode is `joplin`.
- To flip it in a test instance over CDP: `require("@electron/remote").Menu.getApplicationMenu()` in the main page, find the item and call `item.click(null, remote.getCurrentWindow(), {})`.

## Shared notebooks (#53)

- Native rule (FolderItem): a folder with `share_id` gets the warning text colour; the `fa-share-alt` icon only when it also has no `parent_id` (sub-notebooks of a share carry the same share_id but no icon). `folderShareClass` / `folderShareHtml` do the same, in the tree and on pinned rows. `share_id` is a normal `fields=` column; `PUT /folders/:id {share_id}` sets a fake one for testing. API folder edits fire no change event the panel listens for, so refresh by hand when testing (a real sync refreshes it).
- Icon is an inline SVG (plugin panels don't load Joplin's Font Awesome) at 13px. The native glyph is 11-12px (measured side by side at 4x); the user tried 9px (too small) and 11px and asked for bigger. Nudged down 1px (`top: 1px`): flex centres the boxes and the label box keeps descender room, so the icon sat 0.75px above the letters; after the nudge 0.25px below (ink measured from a 4x CDP screenshot).
- **Folder menu: Share / Leave / Publish notebook** run the native `showShareFolderDialog` / `leaveSharedFolder` / `showPublishFolderDialog` with the folder id, offered exactly when native enables them: share = `joplinServerConnected && joplinCloudAccountType != 1 && (folderIsShareRootAndOwnedByUser || !folderIsShared)`, leave = `joplinServerConnected && folderIsShareRootAndNotOwnedByUser`, publish = `joplinServerConnected && (folderIsShareRootAndOwnedByUser || !folderIsShared)`. "Publish note" is gated on `joplinServerConnected` too (it was always shown).
- Everything those need is readable with `globalValue`: `sync.target` (connected = 9/10/11), `sync.10.accountType` (1 = Cloud Basic, no sharing), `sync.userId`, and `sync.shareCache` - Joplin stores `state.shareService` there as JSON; owner = `shares.find(folder_id).user.id === sync.userId`. `readShareContext` runs per render; the host stamps `data-share-menu` on folder rows and `data-server-connected` on the root.
- After an action, `watchFolderShare` polls that folder (2 s, up to 2 min) and refreshes when its share_id / deleted_time changes - share changes fire no event the panel listens for.
- Testing without a server: with the instance stopped, write `sync.target`, `sync.10.accountType`, `sync.userId`, `sync.shareCache` (and `sync.interval` 0) into the profile's `database.sqlite` `settings` table (Node's built-in `node:sqlite`). Joplin keeps the fake cache. Don't click Leave there: its confirmation is a native message box on the user's screen.
- **Colour:** `--joplin-color-warn2` is the sidebar variant (light orange, invisible on a light panel); `--joplin-color-warn` is #9A5B00 on the default dark theme (brown on near-black); `--joplin-color-warn3` fits the main background on dark themes but is #ff7626 on light, only 2.7:1 on white. Used: warn3 mixed 60/40 with `--joplin-color` - measured 4.8:1 light, ~11:1 dark, Dracula and Nord similar, 3.2:1 on Solarized Light (whose own body text is 4.1:1).
- Spacing: the row has `gap: 5px`, so `margin-left: 3px` gives native's 8px.
- Test windows were visible this time, so `Page.captureScreenshot` worked; switch themes by writing `theme` (1 light, 2 dark, 3 solarized light, 5 dracula, 6 nord) and `themeAutoDetect: false` into the test profile's settings.json and restarting.

## Indents (#54)

- Every row indent is a formula over `--indent-base` / `--indent-step`, set on `#notes-in-list-root` from the advanced settings `indentBase` (0-60, default 26) and `indentStep` (4-40, default 18). Host: `indentCss(level, extra)`; panel: `trashIndent(depth)`; CSS for pinned rows and the flat tag list. A user cannot do this with CSS themselves: Joplin's userchrome.css does not reach plugin panels.
- The old constants are reproduced exactly at the defaults, measured per row type in a test instance: tree / tags / smart / pinned = base + level*step (26, 44, 62...), conflicts = base + 8 (34), trash = base + 8 + depth*(step - 2) (34, 50, 66 - trash used 16 per level). Search results keep their own fixed indents.
- Keyboard Left/Right nesting reads computed padding-left, so step must stay > 0 (minimum 4; trash's step-2 stays positive).
- `data-note-indent` on tag containers now holds a CSS value (calc), not a px number.
- A hidden (covered) test window throttles page timers: `await sleep()` inside a CDP-evaluated script can stall for minutes. Drive multi-step UI tests from Node with the sleeps there.

## Wrap long names (#55)

- `wrapNames` setting (off by default) -> `data-wrap-names` on the root. The label wraps; every other row item (toggle, icon, count, badges, share icon) is given one text line's height (`--wrap-lh` = 1.4 x row font) and `align-self: flex-start`, so it sits centred on the FIRST line. No max-lines option (the user decided against it).
- Rows get `box-sizing: border-box` in wrap mode: `min-height: --row-h` applies to the content box otherwise, and the top/bottom padding made one-line rows 29.8px instead of 24. Measured after the fix: one-line rows 24px in every section, offsets of toggle/icon/count from the first line 0.
- Never set `display` on row children there: the open/closed folder icon variants switch with `display: none`, and an id-specific rule would override it.
- Tooltip: notebooks have no hover card, so a `mouseover` listener puts the full name in `title` only when the label is really cut off (`scrollWidth > clientWidth`), and removes it again otherwise. Notes get it only when the hover card is turned off. Rows whose title the host set (tags: full path) are left alone.

## Sync button setting (#56)

- `showSyncButton` (default on). Off: the whole `.bottom-bar` is left out of the HTML (the button is its only content), and `#tree-container` takes the space (+42px measured). The panel's `syncState` handler already returns when `#btn-sync` is missing; a sync run with the button hidden was tested. Joplin's sync shortcut is Ctrl+S / Cmd+S (default keymap in app.asar), so syncing stays reachable without it.

## Hover card delay and position (#57)

- `hoverPreviewDelay` (100-3000 ms, default 450 = the old constant) and `hoverPreviewPosition` (`row` default / `bottom`), stamped on the root as `data-hover-delay` / `data-hover-pos`.
- "Beside the list" (what the reporter asked for) is impossible: a plugin panel is an iframe and nothing in it can draw outside it; the plugin API has panels, dialogs (modal), editors, menus and toolbar buttons, no floating view. Docked is the in-panel substitute: full panel width just above the bottom bar (or the panel edge when the sync button is hidden); if the hovered row itself is in that area, the card docks at the top of the tree instead.
- The card now also hides on `mouseleave` of the document: before, it stayed up when the pointer left the panel, until the pointer came back onto another row.
- Measured with real CDP mouse moves (a synthetic mouseover does not set `:hover`, which showPreview checks): 494 ms at 450, 1544 ms at 1500; docked card 8px above the bar; with a bottom row hovered, at the top of the list; no overlap with the hovered row in any case.
- Timing tests in a covered test window: page timers are throttled (5.6 s for a 450 ms delay). `require("@electron/remote").getCurrentWebContents().setBackgroundThrottling(false)` from CDP fixes it without bringing the window to the front.

## Keyboard shortcuts

- Every key is a plain keydown listener in the panel document, so it only fires while focus is in Explorer. Clicking a row leaves focus in the panel iframe (measured with real input events), and Joplin's F1/F6/F10/F11 are menu accelerators that keep working.
- **The keyboard cursor is separate from the open note** (#47): arrows move it without opening anything. Folders have no selected state, so it is stored as a selector plus occurrence index (a re-render replaces every row, and a note can be listed twice, pinned and in the tree). A click moves it; a press outside any row clears it on purpose, so Delete never reaches a row the user moved away from. There is deliberately no fallback to the selected note for F2/Delete.
- **Enter, Space, Left and Right call `row.click()`** instead of re-implementing each row type's toggle (main tree, tags with lazy notes, smart folders, trash's flat DFS list, search sections). Expand state is read per type in `kbExpandState`; nesting for Left/Right comes from the row's padding-left, with section headers above every row.
- **Tab only moves between section headers while there is one to go to.** Past the last (or first) it is not prevented, otherwise keyboard users could never leave the panel. The cursor row gets real focus (tabindex -1) so that default Tab continues from it.
- The cursor takes focus only when `document.hasFocus()`: the MutationObserver repaints it after every re-render, and without that check a re-render pulled focus out of the editor.
- `scrollIntoView` alone leaves a row under the sticky section headers in stacked mode; `kbReveal` then clears it of the headers stuck above and parked below.
- Outline only after a key moved the cursor (`body.kb-active`), never on click.

## Testing in a real Joplin

A second instance runs beside the user's own and shares nothing with it:

```
Joplin.exe --profile <empty dir> --remote-debugging-port=9333
```

**Never pass Chromium switches** (e.g. `--disable-features=...`) to Joplin.exe: it rejects unknown flags with a blocking "Unknown flag" error window on the user's screen. If the test window is fully covered by other windows, Chromium marks it hidden (`document.visibilityState === 'hidden'`): Joplin's own dialogs (move to notebook, tags) then don't render and `Page.captureScreenshot` hangs. Check visibility before testing dialogs; that environment can't verify them.

When the shell is a VS Code terminal it inherits `ELECTRON_RUN_AS_NODE`, and Joplin.exe then starts as plain Node (`bad option: --profile`): launch it with `env -u ELECTRON_RUN_AS_NODE`. The test profile's UI may come up in the system language whatever `locale` says, so do not match buttons or labels by English text.

Put `api.token` and `clipperServer.autoStart` in that profile's settings.json and the `.jpl` in its plugins/. The API lands on the next free port (41185); a token of its own means a request sent to the user's 41184 by mistake is rejected. Over CDP (Node's global WebSocket is enough): `joplin.*` works in the `plugin_index.html?pluginId=...` target, the panel is a same-origin iframe of the main page (`#plugin-view-com.github.joplin-explorer-notesInListPanel`), and `Browser.close` stops only this instance. Never close it by process name - that kills the user's Joplin.

## Stacked sticky headers (v1.6.5, #31)

- Accordion stacking is pure sticky CSS: each header gets inline `top` = sum of header heights above it, `bottom` = sum below (`applyHeaderStacking`, recomputed on render + header clicks). Requires: uniform forced header height (31px — ANY per-header variance opens seams), zeroed section margins in stacked mode (or spacing visibly compresses at park time), zero container top/bottom padding (content leaks through it past the parked headers), opaque `color-mix` divider + square corners (the translucent border/rounded corners leak scrolling rows at the seams).
- **A parked sticky element's `getBoundingClientRect()`/`offsetTop` is its STUCK position, not its flow position.** To measure flow, set `style.position='static'`, read the rect (forces sync layout), restore.
- **Native `scrollTo({behavior:'smooth'})` is silently cancelled by any direct `scrollTop` write.** Lazy sections re-render on expand and the MutationObserver's scroll-restore does exactly that mid-animation. For scrolls that must survive, drive the animation manually per rAF frame, writing BOTH `scrollTop` and `_savedScrollTop` so the restore agrees instead of undoing it.

## Panel scrolling & reveal

- A `MutationObserver` restores `_savedScrollTop` after every `setHtml`. **Any programmatic scroll must run after it** (`requestAnimationFrame`) *and* update `_savedScrollTop` afterwards, or the restore silently undoes it. This is why the original auto-reveal appeared to do nothing.
- Two deliberately different behaviours: auto-reveal on selection change scrolls **only when the row is off-screen** (`block:'nearest'`-ish, avoids jitter); explicit actions (toolbar reveal button, exiting search) **always centre** the note. Don't unify them.
- Dialog HTML built for `joplin.views.dialogs` must use a fixed `width` + `max-width:100%` with `word-break`, not `min-width` — `min-width` overflows the auto-sized dialog webview and clips text on the right (#22/#26).
- **How a fit-to-content dialog is sized** (read from Joplin 3.x app.asar, verified by replaying it): the webview measures `getBoundingClientRect()` of its own block-level `#joplin-plugin-content` and sets the iframe to that. A block is as wide as the iframe already is (~300px at first), so a wider child NEVER grows the dialog - with `max-width:100%` it just gets squeezed to ~300px. The small confirm/input dialogs above are fine with that; anything wider must add `#joplin-plugin-content { width: max-content; }` in its own stylesheet and give its root a fixed width WITHOUT `max-width:100%` (see `webview/smart-dialog.css`). The smart folder manager first shipped to testing at ~300px with a sideways-scrolling list because of this.
- Joplin's dialog script submits the form (= OK) on Enter in any `<input type="text">`, from its own document keydown listener. Blocking the form's `submit` event does not stop it.

## Icons and glyphs

- Font glyphs sit at font-determined positions inside their em box, so `align-items:center` centres the *box*, not the visible mark — pixel-nudging is guesswork. For small UI arrows, draw a **geometric CSS triangle** (zero-size box + borders) instead; flex centring is then exact. Applied to `.ctx-sub-arrow`.
- Multiple drill-in submenus can coexist in one context menu; the template must be resolved as the drill row's **immediate next sibling**, not by `querySelector` on the menu (which always returned the first one).

## Build outputs

- `publish/index.js` — webpack-bundled plugin host code
- `publish/manifest.json` — copied from `src/manifest.json` by webpack
- `publish/webview/` — copied from `src/webview/` by webpack
- `publish/plugin.jpl` — plain (uncompressed) tar of the three above, produced by `scripts/pack-jpl.js`

The `files` field in `package.json` includes the whole `publish/` directory — anything in there ships to npm.

## npm 发布方式迁移备忘（截止 2027-01）

npm 安全策略收紧（github.blog changelog 2026-07-08）：

- 2026-08 起：绕过 2FA 的 token 不能再做账号/包管理操作（本仓库只用它 publish，无影响）
- **2027-01 起：绕过 2FA 的 token 不能再直接 npm publish —— 当前发布流程会失效**
- 届时迁移到 trusted publishing（OIDC）：GitHub Actions 打 tag 触发构建+发布，npm 包与仓库绑定，无需长期 token
- 当前流程：发布时写临时 .npmrc + Automation token（token 位置见 C:\Users\user\source\repos\.npm-publish-token.txt，短期有效，过期找用户要新的）
- 另：npm v12 起 install 默认禁用依赖的 postinstall/git/remote —— 升级 npm 后构建异常先查这个（npm approve-scripts）
