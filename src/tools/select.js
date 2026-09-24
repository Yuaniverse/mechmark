// ===== Select / move tool (PRD §6 V, §11 FR-GEN-2) =====
// Pick, translate, drag handles, marquee-select, double-click to edit text,
// live style override of the selection. Generic: drives every object type
// through the registry (typeFor → hitTest / handles / moveHandle / translate).

import { bboxOf, bboxIntersects } from '../geom.js';
import { snapTranslate, drawGuides } from '../snap.js';
import balloon from './balloon.js';

let drag = null;     // { kind:'move'|'handle'|'marquee', ... }
const reset = () => { drag = null; };

// Objects tagged with the same `groupId` (e.g. a baseline run's edge + its
// stacked dimension segments — see tools/baseline.js) act as one unit for
// selection: clicking any member selects the whole group. `groupId` is a
// plain string tag, never an object reference (per baseline.js's red line),
// so this is just a scene scan, not a graph walk.
// Copy `src`'s fields onto `target` in place (same object identity, so the
// selection and handles keep pointing at it), dropping keys `src` lacks.
function replaceFields(target, src) {
  for (const k of Object.keys(target)) if (!(k in src)) delete target[k];
  Object.assign(target, src);
}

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
        // `state` is per-drag scratch space handed to moveHandle (e.g. the
        // fixed corner of a box resize), fresh for every new drag.
        drag = { kind: 'handle', obj: hit.obj, id: hit.id, committed: false, sticky: { x: null, y: null }, state: {} };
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
      // Snapshot the drag's origin ONCE, at pointer-down: the whole-selection
      // magnetic snap below must judge distance from this fixed start point/
      // box, not from the previous frame's (already-snapped) position — else
      // a slow drag re-evaluates "am I within tolerance" every single frame
      // against a bounds that snap already pulled back to the line, and the
      // per-frame delta it has to escape with shrinks to ~0 forever (the
      // object gets stuck magnetically pinned). See bug writeup: FR select
      // whole-move snap escape.
      drag = {
        kind: 'move', committed: false,
        startWorld: { ...p },
        startBounds: selectionBounds(env.selection.list(), env),
        applied: { x: 0, y: 0 },
        sticky: { x: null, y: null },
      };
      return;
    }
    if (!ev.shiftKey) env.selection.clear();
    drag = { kind: 'marquee', start: { ...p }, cur: { ...p } };
  },

  onPointerMove(p, env, ev) {
    if (!drag) return false;
    if (drag.kind === 'marquee') { drag.cur = { ...p }; return true; }
    if (!drag.committed) { env.scene.commit(); drag.committed = true; }
    if (drag.kind === 'handle') {
      // Magnetic snap to align with sibling dimensions (Alt held = off).
      // Sticky state round-trips through drag.sticky so repeated snapHandle
      // calls get hysteresis (capture/release) instead of re-judging capture
      // radius every frame. Not every type's snapHandle returns a sticky yet
      // (e.g. this is being added to linear.js separately), so only adopt it
      // when present rather than assuming the shape.
      const t = env.typeFor(drag.obj.kind);
      if (!ev?.altKey && t.snapHandle) {
        const r = t.snapHandle(drag.obj, drag.id, p, env, drag.sticky);
        p = r.p; drag.guides = r.guides;
        if (r.sticky) drag.sticky = r.sticky;
      } else { drag.guides = null; drag.sticky = { x: null, y: null }; }
      t.moveHandle?.(drag.obj, drag.id, p, env, drag.state);
    } else {
      const ids = env.selection.list();
      // Whole-selection translate: always measure the CUMULATIVE offset from
      // the fixed drag-start point/box (not a per-frame delta off the
      // previous, possibly-already-snapped position — see the note in
      // onPointerDown for why that traps the drag on a snap line), then only
      // apply the incremental step needed to reach that target this frame.
      const totalDx = p.x - drag.startWorld.x, totalDy = p.y - drag.startWorld.y;
      let targetDx = totalDx, targetDy = totalDy;
      // Magnetic edge/center snap for the whole dragged selection (Alt held =
      // off), same convention as the handle-drag snap above. Sticky state
      // round-trips through drag.sticky for capture/release hysteresis.
      if (!ev?.altKey && drag.startBounds) {
        const r = snapTranslate(drag.startBounds, totalDx, totalDy, env, { excludeIds: env.selection.ids, sticky: drag.sticky });
        targetDx = r.dx; targetDy = r.dy; drag.guides = r.guides; drag.sticky = r.sticky;
      } else { drag.guides = null; drag.sticky = { x: null, y: null }; }
      const dx = targetDx - drag.applied.x, dy = targetDy - drag.applied.y;
      drag.applied.x = targetDx; drag.applied.y = targetDy;
      for (const id of ids) {
        const o = env.scene.byId(id);
        env.typeFor(o.kind).translate?.(o, dx, dy);
      }
    }
    return true;
  },

  onPointerUp(p, env) {
    // commit() fired before the first move. Announce the final in-place
    // position as well, so a drag longer than the autosave delay is saved.
    if (drag?.committed) env.scene.notifyChanged?.();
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
      // Try it on a copy first: only a real change becomes one undo step and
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
      if (handled) { env.requestRender(); return; }
    }
    if (t.beginEdit) { t.beginEdit(hit.obj, env); return; }
    const ed = t.editText?.(hit.obj);
    if (!ed) return;
    const initial = ed.get();
    env.beginTextInput({
      worldPos: ed.pos() || p, fontSize: hit.obj.style.textSize, color: hit.obj.style.color,
      anchor: hit.obj.kind === 'text' ? 'top' : 'center', angle: ed.angle || 0,
      multiline: hit.obj.kind === 'leader' || hit.obj.kind === 'text', initial,
      onCommit: (text) => {
        const t = text.trim();
        // Empty edits would orphan the object: a text mark renders nothing (just
        // a tiny invisible pad) and a balloon loses its number. Delete the empty
        // text; keep a balloon's prior number rather than blanking it.
        if (t === '' && hit.obj.kind === 'text') {
          env.scene.commit();
          env.scene.remove(hit.obj.id);
          env.requestRender();
          return;
        }
        if (t === '' && hit.obj.kind === 'balloon') { env.requestRender(); return; }
        // Opening/closing an editor without a real change must not add history
        // or clear a pending Redo branch.
        if (text === initial) { env.requestRender(); return; }
        env.scene.commit();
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
