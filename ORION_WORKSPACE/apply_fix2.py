# -*- coding: utf-8 -*-
import re, sys, io, os
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
ROOT = r'D:\Coding Project\mechmark'
E = []
def rep(f, old, new, count=1): E.append((f, old, new, count))

# ---------- 4. double-click handle: undoable + autosave ----------
rep('src/tools/select.js',
"""function groupIds(env, obj) {""",
"""// Copy `src`'s fields onto `target` in place (same object identity, so the
// selection and handles keep pointing at it), dropping keys `src` lacks.
function replaceFields(target, src) {
  for (const k of Object.keys(target)) if (!(k in src)) delete target[k];
  Object.assign(target, src);
}

function groupIds(env, obj) {""")
rep('src/tools/select.js',
"""      const handled = t.doubleClickHandle ? t.doubleClickHandle(hit.obj, hit.id) : true;
      if (handled) { env.requestRender(); return; }""",
"""      // Try it on a copy first: only a real change becomes one undo step and
      // an autosave notification; a no-op or fall-through adds no history.
      let handled = true;
      if (t.doubleClickHandle) {
        const before = JSON.stringify(hit.obj);
        const draft = JSON.parse(before);
        handled = t.doubleClickHandle(draft, hit.id);
        if (handled && JSON.stringify(draft) !== before) {
          env.scene.commit();
          replaceFields(hit.obj, draft);
          env.scene.notifyChanged?.();
        }
      }
      if (handled) { env.requestRender(); return; }""")

# ---------- 5. resize handles: fixed corner chosen once per drag ----------
rep('src/tools/select.js',
"""        drag = { kind: 'handle', obj: hit.obj, id: hit.id, committed: false, sticky: { x: null, y: null } };""",
"""        // `state` is per-drag scratch space handed to moveHandle (e.g. the
        // fixed corner of a box resize), fresh for every new drag.
        drag = { kind: 'handle', obj: hit.obj, id: hit.id, committed: false, sticky: { x: null, y: null }, state: {} };""")
rep('src/tools/select.js',
"""      t.moveHandle?.(drag.obj, drag.id, p, env);""",
"""      t.moveHandle?.(drag.obj, drag.id, p, env, drag.state);""")
BOX_OLD = """  moveHandle(o, id, p) {
    const opp = { nw: 'se', ne: 'sw', se: 'nw', sw: 'ne' }[id];
    const fixed = corners(o).find((c) => c.id === opp);
    o.x = fixed.x; o.y = fixed.y; o.w = p.x - fixed.x; o.h = p.y - fixed.y;
  },"""
BOX_NEW = """  // The fixed corner is picked once per drag (kept in select.js's per-drag
  // `drag` state), so dragging past the opposite corner flips the box instead
  // of letting the "fixed" corner drift with the pointer.
  moveHandle(o, id, p, env, drag) {
    let fixed = drag?.fixed;
    if (!fixed) {
      const opp = { nw: 'se', ne: 'sw', se: 'nw', sw: 'ne' }[id];
      const c = corners(o).find((h) => h.id === opp);
      fixed = { x: c.x, y: c.y };
      if (drag) drag.fixed = fixed;
    }
    o.x = fixed.x; o.y = fixed.y; o.w = p.x - fixed.x; o.h = p.y - fixed.y;
  },"""
rep('src/tools/rect.js', BOX_OLD, BOX_NEW)
rep('src/tools/revcloud.js', BOX_OLD, BOX_NEW)
rep('src/tools/ellipse.js',
"""  moveHandle(o, id, p, env) {
    const opp = { nw: 'se', ne: 'sw', se: 'nw', sw: 'ne' }[id];
    const c = corners(o);
    const fixed = c.find((h) => h.id === opp);
    let nx = p.x, ny = p.y;""",
"""  // The fixed corner is picked once per drag (select.js's per-drag `drag`
  // state), so crossing the opposite corner no longer makes it drift.
  moveHandle(o, id, p, env, drag) {
    let fixed = drag?.fixed;
    if (!fixed) {
      const opp = { nw: 'se', ne: 'sw', se: 'nw', sw: 'ne' }[id];
      const c = corners(o).find((h) => h.id === opp);
      fixed = { x: c.x, y: c.y };
      if (drag) drag.fixed = fixed;
    }
    let nx = p.x, ny = p.y;""")

# ---------- 6. balloon bounds follow the real text width ----------
rep('src/tools/balloon.js',
"""// ctx-free estimate for bounds/hit-test (measureLabel needs a ctx).
const radiusEstimate = (o) => o.style.textSize * 1.25 + (String(o.text || '').length > 2 ? o.style.textSize * 0.4 : 0);""",
"""// ctx-free estimate, kept as the minimum hit/bounds radius (and the fallback
// when no canvas is available, e.g. headless tests).
const radiusEstimate = (o) => o.style.textSize * 1.25 + (String(o.text || '').length > 2 ? o.style.textSize * 0.4 : 0);

// Radius used for bounds/hit-test: never smaller than the drawn ring, so a long
// part code is fully included in export and selection. Uses a private
// measuring canvas so it never touches the live canvas's font state.
let measureCtx = null;
function extentRadius(o) {
  if (!measureCtx && typeof document !== 'undefined') measureCtx = document.createElement('canvas')?.getContext?.('2d') || null;
  const drawn = measureCtx?.measureText ? radiusFor(measureCtx, o) : 0;
  return Math.max(radiusEstimate(o), drawn) + (o.style.lineWidth || 0) / 2;
}""")
rep('src/tools/balloon.js',
"""    const r = radiusEstimate(o), c = o.center;""",
"""    const r = extentRadius(o), c = o.center;""")
rep('src/tools/balloon.js',
"""    if (dist(p, o.center) <= radiusEstimate(o) + env.px(2)) return { part: 'body' };""",
"""    if (dist(p, o.center) <= extentRadius(o) + env.px(2)) return { part: 'body' };""")

# ---------- 7. validate an editable PNG before touching the scene ----------
rep('src/io.js',
"""async function tryRestoreScene(scene, blob) {""",
"""// An embedded scene is only restored when every object can actually be used:
// a registered kind, a style, and geometry whose bounds compute to finite
// numbers. Anything else falls back to loading the flat PNG pixels, instead of
// installing objects that would break drawing, export or selection.
function isRestorableObject(o, boundsEnv) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
  if (typeof o.kind !== 'string' || !o.style || typeof o.style !== 'object') return false;
  const t = typeFor(o.kind);
  if (!t) return false;
  try {
    const b = t.bounds?.(JSON.parse(JSON.stringify(o)), boundsEnv);
    if (b && ![b.minX, b.minY, b.maxX, b.maxY].every(Number.isFinite)) return false;
  } catch {
    return false;
  }
  return true;
}

function isRestorableScene(parsed) {
  const size = parsed.imageSize;
  if (size != null && !(Number.isFinite(size.w) && size.w > 0 && Number.isFinite(size.h) && size.h > 0)) return false;
  const boundsEnv = { ctx: document.createElement('canvas').getContext('2d'), px: (n) => n, zoom: 1 };
  return parsed.objects.every((o) => isRestorableObject(o, boundsEnv));
}

async function tryRestoreScene(scene, blob) {""")
rep('src/io.js',
"""  if (!parsed || parsed.app !== 'mechmark' || !(parsed.version <= 1) || !Array.isArray(parsed.objects)) {
    return { handled: false };
  }""",
"""  if (!parsed || parsed.app !== 'mechmark' || !(parsed.version <= 1) || !Array.isArray(parsed.objects)) {
    return { handled: false };
  }
  if (!isRestorableScene(parsed)) {
    console.warn('[mechmark] editable PNG scene is invalid; loading the flat image instead');
    return { handled: false };
  }""")

contents = {}
for f, *_ in E:
    if f not in contents:
        contents[f] = open(os.path.join(ROOT, f), 'rb').read().decode('utf-8')
for f, old, new, count in E:
    text = contents[f]
    pat = re.escape(old).replace('\n', '\r?\n')
    ms = list(re.finditer(pat, text))
    if len(ms) != count:
        print(f'ABORT {f}: {len(ms)} matches for: {old[:70]!r}'); sys.exit(1)
    m = ms[0]
    g = m.group(0)
    nl = ('\r\n' if '\r\n' in g else '\n') if '\n' in g else ('\r\n' if text.count('\r\n') * 2 > text.count('\n') else '\n')
    contents[f] = text[:m.start()] + new.replace('\n', nl) + text[m.end():]
for f, text in contents.items():
    p = os.path.join(ROOT, f); before = os.path.getsize(p)
    open(p, 'wb').write(text.encode('utf-8'))
    print(f'OK {f}: {before} -> {os.path.getsize(p)} bytes')
