// ===== Select / move tool (PRD §6 V, §11 FR-GEN-2) =====
// Pick, translate, drag handles, marquee-select, double-click to edit text,
// live style override of the selection. Generic: drives every object type
// through the registry (typeFor → hitTest / handles / moveHandle / translate).

import { bboxOf, bboxIntersects } from '../geom.js';
import { snapTranslate, drawGuides } from '../snap.js';
import balloon from './balloon.js';

let drag = null;     // { kind:'move'|'handle'|'marquee', ... }
let last = null;     // last world point
const reset = () => { drag = null; last = null; };

// Objects tagged with the same `groupId` (e.g. a baseline run's edge + its
// stacked dimension segments — see tools/baseline.js) act as one unit for
// selection: clicking any member selects the whole group. `groupId` is a
// plain string tag, never an object reference (per baseline.js's red line),
// so this is just a scene scan, not a graph walk.
function groupIds(env, obj) {
  if (!obj.groupId) return [obj.id];
  return env.scene.objects.filter((o) => o.groupId === obj.groupId).map((o) => o.id);
}

// Combined bounding box of the selection, in CURRENT (pre-this-step) world
// coords — used as the mover for translate-snap.
function selectionBounds(ids, env) {
  const boxes = ids.map((id) => {
    const o = env.scene.byId(id);
    return o && env.typeFor(o.kind)?.bounds?.(o);
  }).filter(Boolean);
  if (!boxes.length) return null;
  return {
    minX: Math.min(...boxes.map((b) => b.minX)), minY: Math.min(...boxes.map((b) => b.minY)),
    maxX: Math.max(...boxes.map((b) => b.maxX)), maxY: Math.max(...boxes.map((b) => b.maxY)),
  };
}

export const tool = {
  reset,

  onPointerDown(p, env, ev) {
    last = { ...p };
    const hit = env.hitTest(p);
    if (hit && hit.part === 'handle') {
      // Endpoint/measurement handles (a, b, extA…) only drag once the object is
      // ALREADY selected, so a first click just selects and can never re-measure
      // by accident. The dimension line ('mid') and number ('label') drag on the
      // first click — that's the lift / pull-out gesture.
      const direct = env.selection.has(hit.obj.id) || hit.id === 'mid' || hit.id === 'label';
      if (direct) {
        if (!env.selection.has(hit.obj.id)) {
          // The dimension-line ('mid') and number ('label') handles are the
          // "lift" gesture and fire on the very first click — group them too,
          // so grabbing any one segment's line/number of a baseline run picks
          // the whole run, same as a plain body click does below.
          const grouped = (hit.id === 'mid' || hit.id === 'label') && hit.obj.groupId && !ev.altKey;
          env.selection.set(grouped ? groupIds(env, hit.obj) : [hit.obj.id]);
        }
        drag = { kind: 'handle', obj: hit.obj, id: hit.id, committed: false };
        return;
      }
    }
    if (hit) {
      if (ev.shiftKey) {
        if (env.selection.has(hit.obj.id)) {
          // Shift-click an already-selected object = DESELECT only; do not arm a
          // move-drag (else click jitter would drag the rest of the selection).
          env.selection.ids.delete(hit.obj.id); env.selection.set(env.selection.list());
          drag = null; return;
        }
        env.selection.add(hit.obj.id);
      } else if (!env.selection.has(hit.obj.id)) {
        // Plain click on a grouped object (baseline edge or one of its
        // segments) selects the whole group; Alt+click selects just this one.
        const grouped = hit.obj.groupId && !ev.altKey;
        env.selection.set(grouped ? groupIds(env, hit.obj) : [hit.obj.id]);
      }
      drag = { kind: 'move', committed: false };
      return;
    }
    if (!ev.shiftKey) env.selection.clear();
    drag = { kind: 'marquee', start: { ...p }, cur: { ...p } };
  },

  onPointerMove(p, env, ev) {
    if (!drag) return;
    if (drag.kind === 'marquee') { drag.cur = { ...p }; return; }
    let dx = p.x - last.x, dy = p.y - last.y;
    last = { ...p };
    if (!drag.committed) { env.scene.commit(); drag.committed = true; }
    if (drag.kind === 'handle') {
      const t = env.typeFor(drag.obj.kind);
      // Magnetic snap to align with sibling dimensions (Alt held = off).
      if (!ev?.altKey && t.snapHandle) {
        const r = t.snapHandle(drag.obj, drag.id, p, env);
        p = r.p; drag.guides = r.guides;
      } else { drag.guides = null; }
      t.moveHandle?.(drag.obj, drag.id, p, env);
    } else {
      const ids = env.selection.list();
      // Magnetic edge/center snap for the whole dragged selection (Alt held =
      // off), same convention as the handle-drag snap above.
      if (!ev?.altKey) {
        const bounds = selectionBounds(ids, env);
        if (bounds) {
          const r = snapTranslate(bounds, dx, dy, env, { excludeIds: env.selection.ids });
          dx = r.dx; dy = r.dy; drag.guides = r.guides;
        }
      } else { drag.guides = null; }
      for (const id of ids) {
        const o = env.scene.byId(id);
        env.typeFor(o.kind).translate?.(o, dx, dy);
      }
    }
  },

  onPointerUp(p, env) {
    if (drag?.kind === 'marquee') {
      const r = bboxOf([drag.start, drag.cur]);
      const ids = env.scene.objects.filter((o) => {
        const b = env.typeFor(o.kind)?.bounds?.(o);
        return b && bboxIntersects(b, r);
      }).map((o) => o.id);
      env.selection.set(ids);
    }
    reset();
  },

  onDoubleClick(p, env) {
    const hit = env.hitTest(p);
    if (!hit) return;
    const t = env.typeFor(hit.obj.kind);
    if (hit.part === 'handle') {
      // A type with no doubleClickHandle keeps the old behaviour (no text edit on
      // a handle). One that returns false (e.g. dimension line / centered number)
      // falls through so double-click opens the inline text editor.
      const handled = t.doubleClickHandle ? t.doubleClickHandle(hit.obj, hit.id) : true;
      if (handled) { env.requestRender(); return; }
    }
    if (t.beginEdit) { t.beginEdit(hit.obj, env); return; }
    const ed = t.editText?.(hit.obj);
    if (!ed) return;
    env.scene.commit();
    env.beginTextInput({
      worldPos: ed.pos() || p, fontSize: hit.obj.style.textSize, color: hit.obj.style.color,
      anchor: hit.obj.kind === 'text' ? 'top' : 'center', angle: ed.angle || 0,
      multiline: hit.obj.kind === 'leader' || hit.obj.kind === 'text', initial: ed.get(),
      onCommit: (text) => {
        const t = text.trim();
        // Empty edits would orphan the object: a text mark renders nothing (just
        // a tiny invisible pad) and a balloon loses its number. Delete the empty
        // text; keep a balloon's prior number rather than blanking it.
        if (t === '' && hit.obj.kind === 'text') { env.scene.remove(hit.obj.id); env.requestRender(); return; }
        if (t === '' && hit.obj.kind === 'balloon') { env.requestRender(); return; }
        ed.set(text);
        // Manual renumbering is allowed to collide (unlike auto-number) — just
        // surface it so the mistake doesn't go unnoticed, and keep lastPlaced
        // in sync so the NEXT auto-numbered balloon continues from this one.
        if (hit.obj.kind === 'balloon') {
          const n = balloon.api.parseNumber(text);
          if (n !== null) {
            balloon.api.noteCommitted(n);
            const dup = env.scene.objects.some((o) => o.kind === 'balloon' && o.id !== hit.obj.id && balloon.api.parseNumber(o.text) === n);
            if (dup) env.toast?.(`球標編號 ${n} 重複`, true, 3000);
          }
        }
        env.requestRender();
      },
      onCancel: () => { env.requestRender(); },
    });
  },

  drawPreview(ctx, env) {
    if (drag?.kind === 'marquee') {
      const { start, cur } = drag;
      ctx.save();
      ctx.strokeStyle = env.accent; ctx.fillStyle = 'rgba(79,70,229,0.07)';
      ctx.lineWidth = env.px(1); ctx.setLineDash([env.px(4), env.px(3)]);
      const x = Math.min(start.x, cur.x), y = Math.min(start.y, cur.y);
      ctx.fillRect(x, y, Math.abs(cur.x - start.x), Math.abs(cur.y - start.y));
      ctx.strokeRect(x, y, Math.abs(cur.x - start.x), Math.abs(cur.y - start.y));
      ctx.restore();
    }
    // Magnetic-snap alignment guides (set by snapHandle/snapTranslate above).
    drawGuides(ctx, env, drag?.guides);
  },
};

export default { id: 'select', hotkey: 'v', icon: 'ic-select', label: '選取/移動', group: 0, tool };
