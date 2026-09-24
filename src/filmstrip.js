// ===== Filmstrip: bottom strip UI for the recent-capture history (Phase 4b) =====
// Pure DOM/presentation layer on top of recent.js (src/recent.js) — this module
// never touches window.mechmarkHost directly, only the `recent` API object
// passed in. In the plain-browser build recent.available is false, so this
// module is a complete no-op and the layout stays byte-for-byte identical to
// before this feature existed (the <div id="filmstrip"> stays [hidden]).

import { formatBytes } from './copy-panel.js';

const COLLAPSE_KEY = 'mechmark.filmstrip.collapsed';

function readCollapsedPref() {
  try { return localStorage.getItem(COLLAPSE_KEY) === '1'; }
  catch { return false; }
}

function writeCollapsedPref(v) {
  try { localStorage.setItem(COLLAPSE_KEY, v ? '1' : '0'); }
  catch { /* localStorage unavailable (e.g. privacy mode) — collapse state just won't persist */ }
}

// entry.createdAt is epoch ms. Same calendar day -> "HH:MM"; otherwise
// "MM/DD HH:MM" so older entries stay disambiguated once the list spans days.
function formatTime(ms) {
  const d = new Date(ms);
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();
  return sameDay ? hm : `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${hm}`;
}

export function initFilmstrip({ recent, toast }) {
  const noop = { refresh() {}, toggle() {}, setCollapsed() {}, isCollapsed() { return false; } };

  const filmstripEl = document.getElementById('filmstrip');
  if (!recent.available || !filmstripEl) return noop;

  const toggleBtn = document.getElementById('filmstrip-toggle');
  const trackEl = document.getElementById('filmstrip-track');
  const countEl = document.getElementById('filmstrip-count');

  // Incremental-render cache, keyed by entry.id. Each value is
  // { node, updatedAt, url }. `updatedAt` is the cache key that decides
  // whether a row needs rebuilding: recent.onChanged() fires on *every*
  // successful save, which — thanks to the 2s autosave debounce in
  // recent.js — means roughly once every 2s while the user is actively
  // drawing. Almost always only the single entry being edited actually
  // changed, so comparing the cached updatedAt against the fresh one lets
  // refresh() skip the IPC thumb refetch + Blob/objectURL churn for every
  // other row instead of redoing all of it on a timer. `url` is the
  // objectURL backing that row's <img> (or null for a placeholder-only
  // row) so it can be revoked exactly once, whether the row is reused,
  // replaced, or dropped.
  const cache = new Map();
  // Guards against re-entrant restore() calls from rapid double-clicks / a
  // second Enter while a restore is already in flight. `busyId` is the row
  // that restore is running for: the .loading look is DERIVED from it in
  // applyVisualState() rather than being toggled by hand, because rows are
  // cached and reused across refreshes — a hand-set class on a reused node
  // would survive every later render and leave the row stuck showing a wait
  // cursor forever.
  let busy = false;
  let busyId = null;
  // Coalesces overlapping refresh() calls (mirrors the saving/pending
  // pattern in recent.js): if a refresh is already walking recent.list(),
  // a second caller just asks for one more pass once the first settles,
  // instead of both firing concurrent recent.list() IPC calls that could
  // interleave and reorder/duplicate DOM work.
  let refreshing = false;
  let refreshQueued = false;

  filmstripEl.hidden = false;
  applyCollapsed(readCollapsedPref());

  function applyCollapsed(v) {
    filmstripEl.classList.toggle('collapsed', v);
    toggleBtn.setAttribute('aria-expanded', String(!v));
  }

  function setCollapsed(v) {
    applyCollapsed(v);
    writeCollapsedPref(v);
  }

  function isCollapsed() {
    return filmstripEl.classList.contains('collapsed');
  }

  function toggle() {
    setCollapsed(!isCollapsed());
  }

  toggleBtn.addEventListener('click', () => toggle());

  // Drops one cache entry, revoking its objectURL first (no-op when the row
  // was a placeholder with url === null). Used both when an entry is
  // rebuilt with fresh thumb bytes and when it disappears from the list.
  function dropCached(id) {
    const c = cache.get(id);
    if (!c) return;
    if (c.url) URL.revokeObjectURL(c.url);
    c.node?.remove();
    cache.delete(id);
  }

  function setRoving(items, activeIdx) {
    items.forEach((it, i) => { it.tabIndex = i === activeIdx ? 0 : -1; });
  }

  // `which` is passed straight through to recent.restore(): 'scene' reattaches
  // to the entry and keeps autosaving into it, 'orig' loads the untouched
  // capture as a brand-new entry. Both go through here rather than calling
  // recent.restore() directly so the busy guard and loading state apply either
  // way.
  async function activate(item, which = 'scene') {
    if (busy || !item) return;
    const id = item.dataset.id;
    busy = true;
    busyId = id;
    // Immediate feedback: applyVisualState() only runs on the next refresh,
    // which is several awaits away.
    setLoading(item, true);
    try {
      // recent.restore() already toasts '讀取失敗' itself on a failed read
      // (see recent.js), so there is nothing else to do here on failure —
      // toasting again would just duplicate the message.
      await recent.restore(id, which);
    } finally {
      busy = false;
      busyId = null;
      // Clear it here too rather than relying on the refresh below: if that
      // refresh reuses this row from cache and something later throws, the
      // row must not be left wearing a stale wait cursor.
      setLoading(item, false);
    }
    // restore() -> loadFromBlob() -> noteRestored() does NOT emit onChanged
    // (by design — a restore isn't itself an edit), so the `.active` flag
    // needs an explicit refresh here. noteRestored() may also have raced a
    // trailing autosave's onChanged from the *previous* scene into an
    // overlapping refresh; refresh() below coalesces with that automatically.
    await refresh();
  }

  // Visual state that can change on an entry WITHOUT its updatedAt bumping
  // (currently-selected highlight tracks recent.currentId, which flips on
  // restore/activate — a save-triggered onChanged, not a save itself) or
  // that is cheap enough to just re-derive every render (badge count, pin
  // marker) rather than diffing. Applied both when building a fresh node
  // and when reusing a cached one, so the two paths can't drift apart.
  function setLoading(node, on) {
    node.classList.toggle('loading', on);
    if (on) node.setAttribute('aria-busy', 'true');
    else node.removeAttribute('aria-busy');
  }

  function applyVisualState(node, entry) {
    const isActive = entry.id === recent.currentId;
    node.classList.toggle('active', isActive);
    node.setAttribute('aria-selected', String(isActive));
    // Derived, never sticky: a row is "loading" iff a restore is in flight
    // for it right now. Reused cached nodes get normalised here, so a row
    // can't inherit a wait cursor from an earlier restore.
    setLoading(node, entry.id === busyId);

    const meta = node.querySelector('.film-meta');
    let size = meta.querySelector('.film-size');
    if (!size) {
      size = document.createElement('span');
      size.className = 'film-size';
      meta.appendChild(size);
    }
    size.textContent = `· 約 ${formatBytes(entry.copyBytes)}`;
    size.title = 'App 產生的原尺寸 PNG 大小；貼到 Outlook 或另存後可能變大';
    node.title = `${entry.name || ''}\n${formatTime(entry.createdAt)}\n原尺寸複製：約 ${formatBytes(entry.copyBytes)}`;
    let badge = meta.querySelector('.film-badge');
    if (entry.objectCount > 0) {
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'film-badge';
        meta.appendChild(badge);
      }
      badge.textContent = String(entry.objectCount);
    } else if (badge) {
      badge.remove();
    }

    let pin = node.querySelector('.film-pin');
    if (entry.pinned) {
      if (!pin) {
        pin = document.createElement('span');
        pin.className = 'film-pin';
        pin.title = '已釘選（不會被自動清除）';
        node.appendChild(pin);
      }
    } else if (pin) {
      pin.remove();
    }
  }

  // Builds a brand-new row, including the one IPC round-trip (recent.thumb)
  // needed to mint its thumbnail objectURL. Only called for entries that are
  // new or whose updatedAt has changed since the last render — see refresh().
  async function buildItem(entry) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'film-item';
    btn.dataset.id = entry.id;
    btn.setAttribute('role', 'option');
    btn.tabIndex = -1;
    btn.title = `${entry.name || ''}\n${formatTime(entry.createdAt)}`;

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'film-thumb-wrap';
    let bytes = null;
    try { bytes = await recent.thumb(entry.id); } catch { bytes = null; }
    let url = null;
    if (bytes) {
      const blob = new Blob([bytes], { type: 'image/png' });
      url = URL.createObjectURL(blob);
      const img = document.createElement('img');
      img.className = 'film-thumb';
      img.src = url;
      img.alt = entry.name || '';
      img.draggable = false;
      thumbWrap.appendChild(img);
    } else {
      const ph = document.createElement('div');
      ph.className = 'film-thumb-placeholder';
      thumbWrap.appendChild(ph);
    }
    btn.appendChild(thumbWrap);

    const meta = document.createElement('div');
    meta.className = 'film-meta';
    const time = document.createElement('span');
    time.textContent = formatTime(entry.createdAt);
    meta.appendChild(time);
    btn.appendChild(meta);

    applyVisualState(btn, entry);

    return { node: btn, url };
  }

  // Coalescing wrapper: recent.onChanged() can fire again (e.g. a trailing
  // autosave) while a previous refresh's recent.list() / buildItem() awaits
  // are still in flight. Rather than let two passes race and reorder/rebuild
  // trackEl concurrently, a refresh that arrives mid-flight just asks for one
  // more pass after the current one settles (same shape as recent.js's
  // saving/pending guard around runSave()).
  async function refresh() {
    if (refreshing) { refreshQueued = true; return; }
    refreshing = true;
    try {
      await doRefresh();
    } finally {
      refreshing = false;
      if (refreshQueued) {
        refreshQueued = false;
        await refresh();
      }
    }
  }

  async function doRefresh() {
    const entries = await recent.list();
    countEl.textContent = String(entries.length);

    if (!entries.length) {
      for (const id of Array.from(cache.keys())) dropCached(id);
      trackEl.innerHTML = '';
      const empty = document.createElement('div');
      empty.className = 'filmstrip-empty';
      empty.textContent = '尚無截圖紀錄';
      trackEl.appendChild(empty);
      return;
    }

    // Remember whichever row currently holds keyboard focus (if any) BEFORE
    // touching the DOM below. This is what keeps arrow-key browsing alive
    // through an autosave: as long as we never do trackEl.innerHTML = '',
    // reusing/reordering nodes via appendChild() only *moves* an
    // already-mounted node rather than replacing it, and moving a focused
    // node does not blur it.
    const focusedId = document.activeElement?.closest?.('.film-item')?.dataset.id ?? null;

    const items = [];
    for (const entry of entries) {
      const cached = cache.get(entry.id);
      // updatedAt is the cache key (not just entry identity) because
      // recent.onChanged() fires on every autosave — roughly once every 2s
      // while the user is mid-edit — and almost always for a single entry.
      // Comparing updatedAt lets every other row skip its recent.thumb()
      // IPC round trip and DOM rebuild entirely on each of those ticks.
      if (cached && cached.updatedAt === entry.updatedAt) {
        applyVisualState(cached.node, entry);
        items.push(cached.node);
      } else {
        const built = await buildItem(entry);
        dropCached(entry.id); // revoke the stale thumb URL (if any) before swapping it in
        cache.set(entry.id, { node: built.node, updatedAt: entry.updatedAt, url: built.url });
        items.push(built.node);
      }
    }

    // Reorder into place. appendChild() on a node already in the DOM moves
    // it rather than cloning it, so unchanged rows keep their DOM identity
    // (and, crucially, keyboard focus) instead of the whole track being torn
    // down and rebuilt on every refresh.
    for (const item of items) trackEl.appendChild(item);

    // This is the single authoritative reconciliation point between the DOM
    // and `items`: we deliberately never do trackEl.innerHTML = '' (that
    // would blow away keyboard focus — see the appendChild note above), so
    // any node that isn't one of the current `items` (e.g. an orphan left
    // behind by a rebuilt row, or a stale placeholder) has to be removed
    // here explicitly. Without this, dropCached() rebuilding a row for a
    // changed updatedAt would leave the old node stranded in trackEl forever.
    const itemSet = new Set(items);
    for (const child of Array.from(trackEl.children)) {
      if (!itemSet.has(child)) child.remove();
    }

    // Drop cache entries for ids that fell out of the list (deleted/pruned).
    const liveIds = new Set(entries.map((e) => e.id));
    for (const id of Array.from(cache.keys())) {
      if (!liveIds.has(id)) dropCached(id);
    }

    if (focusedId && liveIds.has(focusedId)) {
      // The user was actively navigating the strip; keep the roving
      // tabindex pinned to their row rather than yanking it back to
      // whatever is merely "active" right now. Deliberately not calling
      // .focus() here — the row never lost focus in the first place (see
      // the appendChild note above), and forcing it would steal focus even
      // when the user isn't interacting with the filmstrip at all.
      setRoving(items, items.findIndex((it) => it.dataset.id === focusedId));
    } else {
      const activeIdx = items.findIndex((it) => it.classList.contains('active'));
      setRoving(items, activeIdx >= 0 ? activeIdx : 0);
    }
  }

  trackEl.addEventListener('click', (e) => {
    const item = e.target.closest('.film-item');
    if (item) activate(item);
  });

  trackEl.addEventListener('keydown', (e) => {
    const items = Array.from(trackEl.querySelectorAll('.film-item'));
    if (!items.length) return;
    const current = e.target.closest?.('.film-item') || null;
    const idx = current ? items.indexOf(current) : -1;

    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation();
      const dir = e.key === 'ArrowRight' ? 1 : -1;
      const nextIdx = Math.min(items.length - 1, Math.max(0, (idx < 0 ? 0 : idx) + dir));
      setRoving(items, nextIdx);
      items[nextIdx].focus();
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      if (current) activate(current);
      return;
    }
    if (e.key === 'Delete') {
      e.preventDefault();
      e.stopPropagation();
      if (current) {
        const id = current.dataset.id;
        recent.remove(id).then(() => refresh());
      }
    }
  });

  // ---- Popup menus (item context menu + the "..." settings menu) ----
  // Both reuse .rail-flyout's markup/styling (see styles.css) so the filmstrip
  // doesn't introduce a second popup language. Only one can be open at a time.
  let openMenu = null;

  function closeMenu() {
    if (!openMenu) return;
    openMenu.remove();
    openMenu = null;
    document.removeEventListener('pointerdown', onDocPointerDown, true);
    document.removeEventListener('keydown', onMenuKey, true);
    window.removeEventListener('resize', closeMenu);
    trackEl.removeEventListener('scroll', closeMenu);
  }

  function onDocPointerDown(e) {
    if (openMenu && !openMenu.contains(e.target)) closeMenu();
  }

  function onMenuKey(e) {
    if (!openMenu) return;
    const items = Array.from(openMenu.querySelectorAll('button'));
    if (!items.length) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); e.stopPropagation();
      const idx = items.indexOf(document.activeElement);
      const dir = e.key === 'ArrowDown' ? 1 : -1;
      const next = idx < 0 ? 0 : (idx + dir + items.length) % items.length;
      items[next].focus();
      return;
    }
    // Enter/Space land on the focused <button> natively; nothing to intercept.
  }

  // rows: [{ label, active?, onPick }] — a null row renders as a note line.
  function openFlyout(x, y, rows, note) {
    closeMenu();
    const menu = document.createElement('div');
    menu.className = 'rail-flyout film-menu';
    menu.setAttribute('role', 'menu');
    for (const row of rows) {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'menuitem');
      b.textContent = row.label;
      b.classList.toggle('active', !!row.active);
      b.addEventListener('click', () => { closeMenu(); row.onPick(); });
      menu.appendChild(b);
    }
    if (note) {
      const n = document.createElement('div');
      n.className = 'film-menu-note';
      n.textContent = note;
      menu.appendChild(n);
    }
    // Park it off-screen first so offsetWidth/Height are real before we clamp
    // it back inside the viewport (a menu opened near the right/bottom edge
    // would otherwise hang off the window).
    menu.style.left = '-9999px';
    menu.style.top = '-9999px';
    document.body.appendChild(menu);
    const w = menu.offsetWidth, h = menu.offsetHeight;
    menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - w - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - h - 4))}px`;
    openMenu = menu;
    document.addEventListener('pointerdown', onDocPointerDown, true);
    document.addEventListener('keydown', onMenuKey, true);
    window.addEventListener('resize', closeMenu);
    trackEl.addEventListener('scroll', closeMenu);
    menu.querySelector('button')?.focus();
  }

  trackEl.addEventListener('contextmenu', async (e) => {
    const item = e.target.closest('.film-item');
    if (!item) return;
    e.preventDefault();
    const id = item.dataset.id;
    // Read `pinned` from the live list rather than the DOM: the label has to
    // reflect what the store actually holds, not what was last rendered.
    const entry = (await recent.list()).find((x) => x.id === id);
    if (!entry) return;
    openFlyout(e.clientX, e.clientY, [
      { label: '載入含標註', onPick: () => activate(item) },
      { label: '載入原始截圖', onPick: () => activate(item, 'orig') },
      { label: entry.pinned ? '取消釘選' : '釘選', onPick: () => recent.setPinned(id, !entry.pinned) },
      { label: '刪除', onPick: () => recent.remove(id).then(() => refresh()) },
    ]);
  });

  // ---- "..." settings menu: how many entries to keep ----
  // getLimit/setLimit live on the host bridge rather than the `recent` API
  // object, so reach for them directly and simply don't offer the button when
  // the bridge doesn't expose them.
  const menuBtn = document.getElementById('filmstrip-menu-btn');
  const limitApi = window.mechmarkHost?.recent;
  if (menuBtn && limitApi?.getLimit && limitApi?.setLimit) {
    menuBtn.hidden = false;
    menuBtn.addEventListener('click', async (e) => {
      e.stopPropagation(); // don't let the collapse toggle next to us see this
      let current = 20;
      try { current = Number(await limitApi.getLimit()) || 20; } catch { /* fall back to the default */ }
      const r = menuBtn.getBoundingClientRect();
      openFlyout(r.left, r.bottom + 2, [10, 20, 50].map((n) => ({
        label: `保留 ${n} 張`,
        active: n === current,
        onPick: async () => {
          try { await limitApi.setLimit(n); } catch { toast?.('設定失敗', true); return; }
          refresh();
        },
      })), '下次截圖時生效');
    });
  }

  recent.onChanged(() => refresh());

  return { refresh, toggle, setCollapsed, isCollapsed };
}
