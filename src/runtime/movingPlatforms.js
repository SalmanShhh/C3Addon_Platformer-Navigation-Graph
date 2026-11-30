import { globalNavManager } from "./navigationManager.js";

// Moving platforms, fully automatic (no ACEs of its own):
//  1. A per-map WATCHER tracks every Solid / Jump-thru instance. Instances that
//     move (any cause: Sine, Tween, MoveTo, Bullet, Timeline, events), appear or
//     disappear are detected; movers are kept OUT of the static obstacle map,
//     one-shot movers (a drawbridge) are added back once they settle, and the
//     map regenerates itself (debounced) from the map's remembered scan rule.
//     Classification (_isDynamicSolid): something that moves once and then
//     stands still for SETTLE_TIME is added back; something that moves twice
//     or more stays dynamic. The watcher also catches resizes, animation
//     frames with a different collision footprint, Solid / Jump-thru /
//     collision switches (_checkMoverShape) and tilemap tile edits
//     (_sweepTilemaps).
//  2. A dynamic object WITHOUT a ride link (crusher, saw, moving spike block)
//     gets a DANGER AREA: a rect hazard tagged moverUid over its box plus its
//     travel range (_syncMoverDangerAreas). Routes avoid it, patrols turn
//     before it, HazardCount leaves it out.
//     A character that must walk through one waits at the edge until the
//     obstacle will stay out of its way long enough to cross
//     (_waitForCrossingWindow, "go when the crusher is up"). Moving hazard
//     objects (hazards.js) reuse the same envelope, swept area and timing.
//  3. Back-and-forth movers get an automatic RIDE LINK: a two-way portal of
//     type "ride" (tag "moving_platform") between the static ledges at the two
//     ends of the platform's travel, so the existing portal ACEs and triggers
//     (On portal entry, Pause at portal, PortalCountByTag...) work with it.
//     Up-and-down movers also link ledges they line up with mid-travel
//     (_levelCrossing), platforms in a row form one link across the chain
//     (_syncRideChains; sideways neighbours are learned by watching them
//     meet, _watchPlatformMeetings), and platforms too fast to ride get none
//     (_unrideableReason).
//  4. The RIDE state machine (_updateRide, portalState "riding") has four
//     phases: WAIT at the ledge for the platform, BOARD, RIDE (Platform physics
//     carries the character), ALIGHT at the far ledge. A Find path issued
//     during board / ride / alight is held in _deferredFindPath and runs once
//     the character is back on solid ground.
//     Platform surfaces come from the collision shape, not the image box
//     (_platformDeck: probed once per shape, cached on the watcher record).
// Mixed into the instance class prototype; `this` is the behavior instance.

const SETTLE_TIME = 0.75;        // s without motion before a one-shot mover counts as settled
const REGEN_DEBOUNCE = 0.15;     // s to coalesce map changes into one regeneration
const REGEN_MIN_INTERVAL = 0.25; // s minimum between automatic regenerations of one map
                                 // (regions are small and time-sliced, so this can be short)
const PASSIVE_SLICES = 8;        // plain solids (no other behaviors) are polled 1/8 per tick
// Tile-edit detection: tiles compared per tick, shared by every watched
// tilemap on the map (each gets an equal share, at least one row).
const TILE_CHECK_BUDGET = 2000;
const TILE_UNKNOWN = -2;         // snapshot cell not read yet (empty tiles read -1)
// Danger areas over moving obstacles you cannot ride (crushers, saws, moving
// spike blocks): hazard severity (a cost multiplier: routes avoid it, but still
// cross when there is no other way).
const MOVER_DANGER_SEVERITY = 8;
const RIDE_TAG = "moving_platform";
// A platform is only ridden if, where it lines up with a ledge, its deck stays
// within a step of it for at least two frames at 60 fps (speed <= step / (2/60))
const STEP_WINDOW_RATE = 30;
// Sine movements that never change the collision shape or position
const NON_GEOMETRIC_SINE = new Set(["opacity", "value-only", "z-elevation"]);

export default {
  // ==========================================================================
  // Classification helpers
  // ==========================================================================

  /** Enabled behavior instance of a plugin type on ANY world instance,
   *  handling editor-renamed behaviors (same lookup as _GetBehaviorByType). */
  _findEnabledBehaviorOn(inst, typeName) {
    const behaviors = inst && inst.behaviors;
    if (!behaviors) return null;
    const direct = behaviors[typeName];
    if (direct) return direct.isEnabled ? direct : null;
    for (const key in behaviors) {
      const b = behaviors[key];
      if (b?.behaviorType?.name === typeName) return b.isEnabled ? b : null;
    }
    return null;
  },

  /** Cheap first-sight guess that an instance moves continuously, from its
   *  movement behaviors, so a platform that is already moving on the first
   *  frame never lands in the map (avoids a scan-then-rescan at startup).
   *  Only a guess: the watcher corrects it either way (a guessed mover that
   *  never moves is added back after SETTLE_TIME). Tween and event movement
   *  are left to the watcher, since tweens are mostly one-shot. */
  _looksLikeMover(inst) {
    const sine = this._findEnabledBehaviorOn(inst, "Sine");
    if (sine) {
      const m = sine.movement;
      if (typeof m !== "string" || !NON_GEOMETRIC_SINE.has(m)) return true;
    }
    const bullet = this._findEnabledBehaviorOn(inst, "Bullet");
    if (bullet && bullet.speed !== 0) return true;
    if (this._findEnabledBehaviorOn(inst, "Orbit")) return true;
    const moveTo = this._findEnabledBehaviorOn(inst, "MoveTo");
    if (moveTo && moveTo.isMoving) return true;
    const rotate = this._findEnabledBehaviorOn(inst, "Rotate");
    if (rotate && rotate.speed !== 0) return true;
    return false;
  },

  /** Whether an instance is currently treated as a moving obstacle, so the
   *  obstacle scan must skip it. Watched instances use the watcher's verdict;
   *  unknown ones (first scan, just created) use the behavior guess. */
  _isDynamicSolid(inst) {
    const navKey = this._getNavKey();
    const st = navKey !== null ? globalNavManager.movers.get(navKey) : null;
    const rec = st ? st.recs.get(inst.uid) : null;
    if (rec) return rec.dynamic;
    return this._looksLikeMover(inst);
  },

  /** True when the instance has any behavior besides Solid / Jump-thru, i.e.
   *  something that could move it: such instances are polled every tick. */
  _hasOtherBehavior(inst) {
    const behaviors = inst.behaviors;
    if (!behaviors) return false;
    for (const key in behaviors) {
      const typeName = behaviors[key]?.behaviorType?.name || key;
      if (typeName !== "Solid" && typeName !== "Jumpthru") return true;
    }
    return false;
  },

  // ==========================================================================
  // Watcher
  // ==========================================================================

  _getMoverState(navKey) {
    let st = globalNavManager.movers.get(navKey);
    if (!st) {
      st = {
        stamp: -1,
        populated: false,
        recs: new Map(),        // uid -> rec
        active: [],             // polled every tick
        passive: [],            // polled in slices
        listsDirty: true,
        passiveCursor: 0,
        created: [],            // filled by the manager's instancecreate hook
        destroyed: [],          // uids, filled by the instancedestroy hook
        regenDue: -1,
        lastRegen: -Infinity,
        dirtyBox: null,         // union of changed WORLD rects (pixels) awaiting a region rescan
        graphVersion: -1,
      };
      globalNavManager.movers.set(navKey, st);
    }
    return st;
  },

  _makeMoverRec(inst, now) {
    let x = 0, y = 0, angle = 0, w = 0, h = 0;
    try { x = inst.x; y = inst.y; angle = inst.angle; w = inst.width; h = inst.height; } catch (e) {}
    return {
      uid: inst.uid,
      inst,
      x, y, angle, w, h,
      hasOther: this._hasOtherBehavior(inst),
      dynamic: this._looksLikeMover(inst),
      moving: false,
      lastMove: -Infinity,
      lastPoll: -1,        // game time of the last poll (speed measurement)
      moveCount: 0,
      since: now,
      env: null,
      linkDirty: false,
      ridePortalId: 0,
      box: this._moverBox(inst),     // world bounding box while it was last static
      // Shape/state tracking for obstacles that change WITHOUT moving
      solidB: this._behaviorOn(inst, "Solid"),
      jtB: this._behaviorOn(inst, "Jumpthru"),
      flags: 0,
      anim: typeof inst.animationFrame === "number" ? `${inst.animationName}:${inst.animationFrame}` : null,
      sig: undefined,                // collision footprint of the current frame (lazy)
      shapeShifter: false,
      shapeChanges: 0,
      shapeWindowStart: now,
      lastShapeChange: -Infinity,
    };
  },

  /** A behavior instance of a plugin type on an instance, enabled or not. */
  _behaviorOn(inst, typeName) {
    const behaviors = inst && inst.behaviors;
    if (!behaviors) return null;
    if (behaviors[typeName]) return behaviors[typeName];
    for (const key in behaviors) {
      if (behaviors[key]?.behaviorType?.name === typeName) return behaviors[key];
    }
    return null;
  },

  /** Bit flags of the switches that decide whether an obstacle blocks:
   *  Solid enabled, Jump-thru enabled, collisions enabled. */
  _obstacleFlags(rec) {
    let f = 0;
    if (rec.solidB && rec.solidB.isEnabled) f |= 1;
    if (rec.jtB && rec.jtB.isEnabled) f |= 2;
    try { if (rec.inst.isCollisionEnabled !== false) f |= 4; } catch (e) {} // destroyed: reads as off
    return f;
  },

  /** Collision footprint of an instance as it is now: the covered-sample
   *  count (0-9) of every cell it touches. null when too big to fingerprint
   *  cheaply (every frame change then counts as a shape change). */
  _footprintSignature(inst) {
    let r;
    try { r = this._instanceCellRange(inst); } catch (e) { return null; }
    const cells = (r.x2 - r.x1) * (r.y2 - r.y1);
    if (cells <= 0) return "";
    if (cells > 400 || r.geo) return null;
    let sig = "";
    for (let gy = r.y1; gy < r.y2; gy++) {
      for (let gx = r.x1; gx < r.x2; gx++) sig += this._countCoveredSamples(inst, gx, gy);
    }
    return sig;
  },

  /** Static obstacles can change WITHOUT moving: an animation frame with a
   *  different collision polygon (crumbling floors, opening doors), or Solid /
   *  Jump-thru / collisions switched on or off. Their area is rescanned; the
   *  object stays static. Animation frames with the same polygon cost nothing
   *  after the first change. An object that changes shape constantly (8+ times
   *  in 2 seconds) is left out of the map like a moving platform until its
   *  shape holds still for 2 seconds. Returns true when the map is affected. */
  _checkMoverShape(st, rec, now) {
    const inst = rec.inst;
    let changed = false;
    const flags = this._obstacleFlags(rec);
    if (flags !== rec.flags) { rec.flags = flags; changed = true; }
    const anim = typeof inst.animationFrame === "number" ? `${inst.animationName}:${inst.animationFrame}` : null;
    if (anim !== rec.anim) {
      rec.anim = anim;
      const sig = this._footprintSignature(inst);
      if (sig === null || sig !== rec.sig) {
        rec.sig = sig;
        changed = true;
        if (now - rec.shapeWindowStart > 2) { rec.shapeWindowStart = now; rec.shapeChanges = 0; }
        rec.shapeChanges++;
        rec.lastShapeChange = now;
      }
    }
    if (rec.shapeShifter) {
      if (now - rec.lastShapeChange <= 2) return false; // still changing: stays out of the map
      rec.shapeShifter = false;
      rec.dynamic = false;
      rec.box = this._moverBox(inst);
      this._markMoverDirty(st, rec.box);
      st.listsDirty = true;
      return true;
    }
    if (!changed) return false;
    if (rec.shapeChanges >= 8) {
      rec.shapeShifter = true;
      rec.dynamic = true;
      st.listsDirty = true;
    }
    this._markMoverDirty(st, rec.box);
    return true;
  },

  /** World bounding box of an instance in pixels, or null. */
  _moverBox(inst) {
    try {
      const bb = inst.getBoundingBox();
      return { l: bb.left, t: bb.top, r: bb.right, b: bb.bottom };
    } catch (e) { return null; }
  },

  /** Adds a changed area to the map's pending region rescan. Kept in WORLD
   *  pixels, not cells: before the rescan runs the grid may be replaced (full
   *  rescan, Build obstacle map) or grow (streaming), and a world rect stays
   *  valid through all of that. */
  _markMoverDirty(st, box) {
    if (!box) return;
    const d = st.dirtyBox;
    st.dirtyBox = d
      ? { l: Math.min(d.l, box.l), t: Math.min(d.t, box.t), r: Math.max(d.r, box.r), b: Math.max(d.b, box.b) }
      : { l: box.l, t: box.t, r: box.r, b: box.b };
  },

  /** Rescans a changed world area. Grows the map first when the area itself
   *  (not its safety margin) reaches past an edge, then rescans its cells
   *  plus a 1-cell margin (polygon edges, slope probes). */
  _regenerateDirtyBox(box) {
    const cellsOf = (pad) => {
      const x1 = this._toGX(box.l) - pad, y1 = this._toGY(box.t) - pad;
      const x2 = this._toGX(box.r - 0.001) + 1 + pad, y2 = this._toGY(box.b - 0.001) + 1 + pad;
      return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
    };
    const core = cellsOf(0);
    if (core.w <= 0 || core.h <= 0) return;
    if (core.x < 0 || core.y < 0 || core.x + core.w > this.gridWidth || core.y + core.h > this.gridHeight) {
      this._growGridToInclude(core); // streaming (all-solids maps only)
    }
    this._autoRegenerateObstacleMap(cellsOf(1)); // cells in the (possibly grown) grid
  },

  /** Called when a FULL rescan lands: changes made while it ran were kept as
   *  world areas, so apply them now (the rescan's object snapshot predates them). */
  _resyncMoversAfterFullScan() {
    const navKey = this._getNavKey();
    const st = navKey !== null ? globalNavManager.movers.get(navKey) : null;
    if (st && st.dirtyBox && st.regenDue < 0) st.regenDue = this.instance.runtime.gameTime;
  },

  /** Starts watching a map's obstacles right away (startup scan), so objects
   *  created, destroyed or moved while the first scan runs are caught. */
  _ensureMoversPopulated() {
    const navKey = this._getNavKey();
    if (navKey === null) return;
    const st = this._getMoverState(navKey);
    if (!st.populated) this._populateMovers(st, this.instance.runtime.gameTime);
  },

  /** First run for a map: start watching every Solid / Jump-thru instance. */
  _populateMovers(st, now) {
    st.populated = true;
    // Danger areas restored from a savegame are rebuilt by this watcher
    const hazards = this._peekMapStore(globalNavManager.sharedHazards);
    if (hazards) for (const [id, h] of hazards) if (h.moverUid != null) hazards.delete(id);
    const classes = new Set([
      ...this._findObjectClassesWithBehavior("Solid"),
      ...this._findObjectClassesWithBehavior("Jumpthru"),
    ]);
    for (const cls of classes) {
      let insts;
      try { insts = cls.getAllInstances(); } catch (e) { continue; }
      for (const inst of insts) {
        if (!st.recs.has(inst.uid)) st.recs.set(inst.uid, this._makeMoverRec(inst, now));
      }
    }
    // Ride links that already exist (restored from a savegame) are adopted by
    // their platform, so the watcher updates them instead of adding a second
    // link; links whose platform no longer exists are removed.
    const portalsMap = this._peekMapStore(globalNavManager.sharedPortals);
    if (portalsMap) {
      let orphans = null;
      for (const [id, portal] of portalsMap) {
        if (!portal.ride) continue;
        // Chain links are rebuilt by the watcher's first chain pass
        if (portal.ride.chain) { (orphans ??= []).push(id); continue; }
        const rec = st.recs.get(portal.ride.platUid);
        if (rec && !rec.ridePortalId) rec.ridePortalId = id;
        else (orphans ??= []).push(id);
      }
      if (orphans) {
        const wired = this.graphGenerated && !this._graphBuild;
        for (const id of orphans) {
          if (wired) this._removePortalConnections(id, portalsMap.get(id));
          portalsMap.delete(id);
        }
      }
    }
    st.listsDirty = true;
  },

  _rebuildMoverLists(st) {
    st.active.length = 0;
    st.passive.length = 0;
    for (const rec of st.recs.values()) {
      if (rec.flags === 0) rec.flags = this._obstacleFlags(rec); // first sight
      if (rec.hasOther || rec.dynamic || rec.moveCount > 0) st.active.push(rec);
      else st.passive.push(rec);
    }
    st.passiveCursor = 0;
    st.listsDirty = false;
    this._syncTileWatches(st);
  },

  // ---------------------------------------------------------------------------
  // Tile-edit detection. Construct raises no event when a tile is set or
  // erased, so every Solid / Jump-thru tilemap keeps a snapshot of its raw
  // tile values and a few rows are compared each tick (TILE_CHECK_BUDGET
  // tiles per tick across all tilemaps). The snapshot fills in during the
  // first sweep without reporting changes, so there is no startup spike.
  // Changed tiles are rescanned as a world-space region like any other change.
  // ---------------------------------------------------------------------------

  /** Keeps one watch per tilemap record (added on first sight, dropped when
   *  the tilemap is destroyed). */
  _syncTileWatches(st) {
    if (!st.tileWatches) { st.tileWatches = new Map(); st.tileWatchList = []; st.tileWatchCursor = 0; }
    let changed = false;
    for (const [uid, rec] of st.recs) {
      if (st.tileWatches.has(uid) || typeof rec.inst.getTileAt !== "function") continue;
      st.tileWatches.set(uid, { rec, mw: 0, mh: 0, snap: null, row: 0 });
      changed = true;
    }
    for (const uid of st.tileWatches.keys()) {
      if (!st.recs.has(uid)) { st.tileWatches.delete(uid); changed = true; }
    }
    if (changed) {
      st.tileWatchList = Array.from(st.tileWatches.values());
      st.tileWatchCursor = 0;
    }
  },

  /** Compares the next rows of every watched tilemap with its snapshot.
   *  Returns true when a tile edit was found (its area is marked dirty). */
  _sweepTilemaps(st) {
    const list = st.tileWatchList;
    if (!list || list.length === 0) return false;
    const n = list.length;
    const share = Math.max(1, Math.floor(TILE_CHECK_BUDGET / n));
    let budget = TILE_CHECK_BUDGET;
    let found = false;
    let visited = 0;
    let i = st.tileWatchCursor % n;
    while (budget > 0 && visited < n) {
      const res = this._sweepTilemap(st, list[i], Math.min(share, budget));
      budget -= Math.max(1, res.checked);
      if (res.changed) found = true;
      visited++;
      i = (i + 1) % n;
    }
    st.tileWatchCursor = i;
    return found;
  },

  /** Sweeps rows of one tilemap. Moving tilemaps are skipped (left out of the
   *  map anyway); a resized tile area restarts its snapshot. */
  _sweepTilemap(st, w, maxTiles) {
    const rec = w.rec;
    if (rec.dynamic) return { checked: 0, changed: false };
    const inst = rec.inst;
    const geo = this._getTilemapGeometry(inst);
    if (!geo || geo.mw <= 0 || geo.mh <= 0) return { checked: 0, changed: false };
    if (!w.snap || geo.mw !== w.mw || geo.mh !== w.mh) {
      w.mw = geo.mw;
      w.mh = geo.mh;
      w.snap = new Int32Array(w.mw * w.mh).fill(TILE_UNKNOWN);
      w.row = 0;
    }
    const rows = Math.min(w.mh, Math.max(1, Math.floor(maxTiles / w.mw)));
    let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
    for (let k = 0; k < rows; k++) {
      const ty = w.row;
      const base = ty * w.mw;
      for (let tx = 0; tx < w.mw; tx++) {
        let v;
        try { v = inst.getTileAt(tx, ty); } catch (e) { v = -1; }
        const old = w.snap[base + tx];
        if (old !== v) {
          w.snap[base + tx] = v;
          if (old !== TILE_UNKNOWN) {
            if (tx < minX) minX = tx;
            if (tx > maxX) maxX = tx;
            if (ty < minY) minY = ty;
            if (ty > maxY) maxY = ty;
          }
        }
      }
      w.row = (w.row + 1) % w.mh;
    }
    const checked = rows * w.mw;
    if (maxX < 0) return { checked, changed: false };
    this._markMoverDirty(st, {
      l: geo.ox + minX * geo.tw, t: geo.oy + minY * geo.th,
      r: geo.ox + (maxX + 1) * geo.tw, b: geo.oy + (maxY + 1) * geo.th,
    });
    return { checked, changed: true };
  },

  /** Polls one watched instance. Returns true when the STATIC map is affected
   *  (an obstacle started moving, or a one-shot mover settled somewhere new). */
  _pollMover(st, rec, now) {
    // Game time since this record was last polled. Passive solids are polled
    // every few ticks, so this (not one tick of dt) matches the distance
    // moved. It is game time, not the owning character's dt: a character
    // with its own time scale must not skew a platform's measured speed.
    const elapsed = rec.lastPoll >= 0 ? now - rec.lastPoll : 0;
    rec.lastPoll = now;
    let x, y, angle, w, h;
    try {
      x = rec.inst.x; y = rec.inst.y; angle = rec.inst.angle; w = rec.inst.width; h = rec.inst.height;
    } catch (e) {
      st.destroyed.push(rec.uid); // destroyed without an event reaching us
      return false;
    }
    let affected = false;
    const moved = x !== rec.x || y !== rec.y || angle !== rec.angle || w !== rec.w || h !== rec.h;
    if (moved) {
      const dx = x - rec.x, dy = y - rec.y, turned = angle !== rec.angle;
      if (!rec.moving) {
        rec.moving = true;
        rec.moveCount++;
        if (!rec.hasOther && !rec.dynamic) st.listsDirty = true; // promote to active polling
      }
      rec.lastMove = now;
      if (!rec.dynamic) {
        // Leaves the static map: its old cells must be cleared
        rec.dynamic = true;
        this._markMoverDirty(st, rec.box);
        affected = true;
      }
      rec.x = x; rec.y = y; rec.angle = angle; rec.w = w; rec.h = h;
      this._trackMoverEnvelope(rec, dx, dy, elapsed, now, turned);
    } else if (rec.moving && now - rec.lastMove >= SETTLE_TIME) {
      rec.moving = false;
    }
    // One-shot movers (moved at most once, now still) and guessed movers that
    // never moved go back into the static map. Recurring movers stay out.
    if (rec.dynamic && !rec.moving && rec.moveCount <= 1 && !rec.shapeShifter &&
        now - Math.max(rec.lastMove, rec.since) >= SETTLE_TIME) {
      rec.dynamic = false;
      rec.env = null;
      this._removeRideLink(rec);
      st.listsDirty = true;
      // Joins the static map where it settled
      rec.box = this._moverBox(rec.inst);
      this._markMoverDirty(st, rec.box);
      affected = true;
    }
    // Shape and on/off changes of obstacles that did not move
    if (!moved && (!rec.dynamic || rec.shapeShifter)) {
      if (this._checkMoverShape(st, rec, now)) affected = true;
    }
    return affected;
  },

  /** Completes a new envelope at once for an object moved by an enabled
   *  horizontal or vertical Sine behavior, from its documented scripting
   *  properties (ISineBehaviorInstance): the centre is the current position
   *  minus `value` (the offset Sine applies now), the ends are centre ±
   *  `magnitude` for every wave type, and `period` is the cycle. So a Sine
   *  platform gets its ride link (or a Sine hazard its full swept area) on
   *  its first move instead of after one full trip. Returns false for any
   *  other movement, which is learned by watching as before. */
  _seedSineEnvelope(rec, env, pose) {
    const sine = this._findEnabledBehaviorOn(rec.inst, "Sine");
    if (!sine) return false;
    const horizontal = sine.movement === "horizontal";
    if (!horizontal && sine.movement !== "vertical") return false;
    const magnitude = Math.abs(sine.magnitude), period = sine.period, offset = sine.value;
    if (!(magnitude > 0) || !(period > 0) || !Number.isFinite(offset)) return false;
    const end = (d) => {
      const dx = horizontal ? d : 0, dy = horizontal ? 0 : d;
      return { x: pose.x + dx, y: pose.y + dy, left: pose.left + dx, right: pose.right + dx, top: pose.top + dy, bottom: pose.bottom + dy };
    };
    const lo = end(-magnitude - offset), hi = end(magnitude - offset);
    if (horizontal) { env.minX = lo; env.maxX = hi; } else { env.minY = lo; env.maxY = hi; }
    env.cycle = period;
    env.speed = (4 * magnitude) / period; // average speed over a cycle
    env.established = true;
    env.sine = { movement: sine.movement, magnitude: sine.magnitude, period: sine.period };
    rec.linkDirty = true;
    return true;
  },

  /** Whether the Sine behind a seeded envelope changed since (an event set
   *  its movement, magnitude or period, or disabled it). Checked on every
   *  move, so a shrunk range is caught too (watching only notices growth). */
  _sineChanged(rec, seen) {
    const sine = this._findEnabledBehaviorOn(rec.inst, "Sine");
    return !sine || sine.movement !== seen.movement ||
      sine.magnitude !== seen.magnitude || sine.period !== seen.period;
  },

  /** Records the travel envelope of a moving object (rec.x / rec.y already
   *  hold its new position): its poses at the extremes of each axis, direction
   *  reversals, average speed, cycle time and, while it rotates (turned), how
   *  far its box reaches around its origin at every angle seen (spin). The
   *  envelope is "established" once the dominant axis has reversed twice
   *  (both ends visited), which is when a ride link can be made. Shared by
   *  the watcher and moving hazard objects (hazards.js). */
  _trackMoverEnvelope(rec, dx, dy, elapsed, now, turned = false) {
    const x = rec.x, y = rec.y;
    // A pose (with bounding box) is only captured at a NEW extreme, so a
    // platform cycling inside its known range allocates nothing per tick.
    const capture = () => {
      let bb;
      try { bb = rec.inst.getBoundingBox(); } catch (e) { return null; }
      return { x, y, left: bb.left, right: bb.right, top: bb.top, bottom: bb.bottom };
    };
    let env = rec.env;
    // A Sine that was changed: start over (re-seeded from its new settings,
    // or learned by watching if it no longer moves the object back and forth)
    const sineChanged = !!(env && env.sine && this._sineChanged(rec, env.sine));
    if (sineChanged) env = rec.env = null;
    const fresh = !env;
    if (fresh) {
      const pose = capture();
      if (!pose) return;
      env = rec.env = {
        minX: pose, maxX: pose, minY: pose, maxY: pose,
        sx: 0, sy: 0, revX: 0, revY: 0,
        lastRevT: -1, cycle: 0, speed: 0, established: false,
        spin: null, // box reach around the origin while rotating (relative l/t/r/b)
      };
      // A Sine platform states its range up front: no full trip to watch
      if (this._seedSineEnvelope(rec, env, pose)) return;
      // No longer a Sine back-and-forth: drop its ride link until watching
      // learns the new range (hazard records have none)
      if (sineChanged) this._removeRideLink(rec);
    }
    if (turned) {
      let bb;
      try { bb = rec.inst.getBoundingBox(); } catch (e) { bb = null; }
      if (bb) {
        const s = env.spin;
        if (!s) {
          env.spin = { l: bb.left - x, t: bb.top - y, r: bb.right - x, b: bb.bottom - y };
        } else {
          if (bb.left - x < s.l) s.l = bb.left - x;
          if (bb.top - y < s.t) s.t = bb.top - y;
          if (bb.right - x > s.r) s.r = bb.right - x;
          if (bb.bottom - y > s.b) s.b = bb.bottom - y;
        }
      }
    }
    if (fresh) return;
    const grew =
      (x < env.minX.x - 1) || (x > env.maxX.x + 1) ||
      (y < env.minY.y - 1) || (y > env.maxY.y + 1);
    if (x < env.minX.x || x > env.maxX.x || y < env.minY.y || y > env.maxY.y) {
      const pose = capture();
      if (pose) {
        if (x < env.minX.x) env.minX = pose;
        if (x > env.maxX.x) env.maxX = pose;
        if (y < env.minY.y) env.minY = pose;
        if (y > env.maxY.y) env.maxY = pose;
      }
    }

    const horizontal = (env.maxX.x - env.minX.x) >= (env.maxY.y - env.minY.y);
    const sgnX = Math.abs(dx) > 0.01 ? Math.sign(dx) : 0;
    const sgnY = Math.abs(dy) > 0.01 ? Math.sign(dy) : 0;
    let domReversed = false;
    if (sgnX) {
      if (env.sx && sgnX !== env.sx) { env.revX++; if (horizontal) domReversed = true; }
      env.sx = sgnX;
    }
    if (sgnY) {
      if (env.sy && sgnY !== env.sy) { env.revY++; if (!horizontal) domReversed = true; }
      env.sy = sgnY;
    }
    if (domReversed) {
      if (env.lastRevT >= 0) {
        const full = 2 * (now - env.lastRevT);
        env.cycle = env.cycle ? env.cycle * 0.7 + full * 0.3 : full;
      }
      env.lastRevT = now;
    }
    if (elapsed > 0) {
      const v = Math.hypot(dx, dy) / elapsed;
      env.speed = env.speed ? env.speed * 0.9 + v * 0.1 : v;
    }
    const revs = horizontal ? env.revX : env.revY;
    if (!env.established && revs >= 2) {
      env.established = true;
      rec.linkDirty = true;
    } else if (env.established && grew) {
      rec.linkDirty = true;
    }
  },

  /** Per-tick watcher, once per map per tick (first ticking instance does it). */
  _updateMoversIfOwner() {
    const navKey = this.navKey;
    if (navKey === null || !this.obstacleMap) return;
    const now = this.instance.runtime.gameTime;
    const st = this._getMoverState(navKey);
    if (st.stamp === now) return;
    st.stamp = now;
    if (!st.populated) this._populateMovers(st, now);

    let mapChanged = false;

    // Instances created since last tick (pre-filtered to Solid/Jump-thru types)
    if (st.created.length) {
      for (const inst of st.created) {
        let uid;
        try { uid = inst.uid; } catch (e) { continue; }
        if (st.recs.has(uid)) continue;
        const rec = this._makeMoverRec(inst, now);
        st.recs.set(uid, rec);
        st.listsDirty = true;
        if (!rec.dynamic) { mapChanged = true; this._markMoverDirty(st, rec.box); } // a new static obstacle
      }
      st.created.length = 0;
    }
    // Destroyed instances
    if (st.destroyed.length) {
      for (const uid of st.destroyed) {
        const rec = st.recs.get(uid);
        if (!rec) continue;
        if (!rec.dynamic) { mapChanged = true; this._markMoverDirty(st, rec.box); } // a static obstacle vanished
        this._removeRideLink(rec);
        st.recs.delete(uid);
        st.listsDirty = true;
      }
      st.destroyed.length = 0;
    }

    if (st.listsDirty) {
      this._rebuildMoverLists(st);
      st.chainsDirty = true; // a platform appeared, vanished, started or settled
    }
    for (const rec of st.active) {
      if (this._pollMover(st, rec, now)) mapChanged = true;
    }
    const pn = st.passive.length;
    if (pn > 0) {
      const slice = Math.ceil(pn / PASSIVE_SLICES);
      for (let i = 0; i < slice; i++) {
        const rec = st.passive[(st.passiveCursor + i) % pn];
        if (this._pollMover(st, rec, now)) mapChanged = true;
      }
      st.passiveCursor = (st.passiveCursor + slice) % pn;
    }
    // Tile edits on Solid / Jump-thru tilemaps (Set tile, Erase tile)
    if (this._sweepTilemaps(st)) mapChanged = true;

    // Debounced automatic regeneration of the static map
    if (mapChanged && st.regenDue < 0) {
      st.regenDue = Math.max(now + REGEN_DEBOUNCE, st.lastRegen + REGEN_MIN_INTERVAL);
    }
    if (st.regenDue >= 0 && now >= st.regenDue) {
      // Changes made during a FULL rescan wait for it to land (it may replace
      // the grid); their world areas stay valid meanwhile.
      const job = globalNavManager.scanJobs.get(navKey);
      if (!job || job.rect) {
        st.regenDue = -1;
        st.lastRegen = now;
        const box = st.dirtyBox;
        st.dirtyBox = null;
        if (box) this._regenerateDirtyBox(box); // region rescan + graph patch
      }
    }

    // Danger areas over moving obstacles that cannot be ridden
    this._syncMoverDangerAreas(st);
    // Platforms that might meet (for chains of sideways platforms)
    this._watchPlatformMeetings(st);

    // Ride links: (re)place after every graph rebuild and whenever an
    // envelope changes. Only on a fully built graph.
    if (!this.graphGenerated || this._graphBuild || globalNavManager.isBuildInProgress(navKey)) return;
    const version = globalNavManager.graphVersion.get(navKey) || 0;
    const rebuilt = version !== st.graphVersion;
    st.graphVersion = version;
    for (const rec of (rebuilt ? st.recs.values() : st.active)) {
      if (rebuilt || rec.linkDirty) {
        // Its motion changed: meet its neighbours again before chaining it
        if (rec.linkDirty) this._forgetMeetings(st, rec.uid);
        rec.linkDirty = false;
        st.chainsDirty = true;
        if (rec.dynamic && rec.env && rec.env.established) this._syncRideLink(rec);
      }
    }
    // Chains of platforms (after single links: a platform with its own link
    // is not part of a chain)
    if (rebuilt || st.chainsDirty) {
      st.chainsDirty = false;
      this._syncRideChains(st);
    }
  },

  // ==========================================================================
  // Danger areas: a moving Solid / Jump-thru object that has no ride link
  // (a crusher, a swinging block, a patrolling spike block, a rotating saw)
  // gets a rect hazard over the space it sweeps through: its travel range once
  // known, otherwise where it is now (following it). Characters then prefer
  // other routes, and patrolling guards turn before it. Managed automatically:
  // removed when the object stops, gets a ride link, or is destroyed. Marked
  // with moverUid so HazardCount leaves them out.
  // ==========================================================================

  _syncMoverDangerAreas(st) {
    const hazards = this._getHazardsMap();
    if (!st.zones) st.zones = new Map(); // object uid -> hazard id
    // Records with a danger area, with their boxes cached for this tick
    // (rec.dangerBox, rec.curBox), so walking characters read numbers
    // instead of each querying every obstacle (crossing timing).
    if (!st.zoneRecs) st.zoneRecs = [];
    st.zoneRecs.length = 0;
    const cs = this.cellSize;
    for (const [uid, hid] of st.zones) {
      const rec = st.recs.get(uid);
      if (!rec || !rec.dynamic || rec.ridePortalId || rec.chainPortalId) {
        if (hazards.delete(hid)) this._markHazardCostsDirty();
        st.zones.delete(uid);
      }
    }
    for (const rec of st.active) {
      if (!rec.dynamic || rec.ridePortalId || rec.chainPortalId) continue;
      const box = this._moverDangerBox(rec);
      if (!box) continue;
      st.zoneRecs.push(rec);
      const w = box.r - box.l, h = box.b - box.t;
      let zone = hazards.get(st.zones.get(rec.uid));
      if (!zone) {
        const id = globalNavManager.nextHazardId++;
        zone = { id, type: "rect", x: box.l, y: box.t, width: w, height: h, severity: MOVER_DANGER_SEVERITY, moverUid: rec.uid };
        hazards.set(id, zone);
        st.zones.set(rec.uid, id);
        this._markHazardCostsDirty();
      } else if (Math.abs(zone.x - box.l) > cs / 4 || Math.abs(zone.y - box.t) > cs / 4 ||
                 Math.abs(zone.width - w) > cs / 4 || Math.abs(zone.height - h) > cs / 4) {
        zone.x = box.l; zone.y = box.t; zone.width = w; zone.height = h;
        this._markHazardCostsDirty();
      }
    }
    // Moving hazard objects (Add hazard from object) get the same crossing
    // timing; hazards.js keeps their records and boxes current
    if (st.hazardMovers) for (const rec of st.hazardMovers) st.zoneRecs.push(rec);
  },

  /** The world area a moving object sweeps: its bounding box, plus its
   *  travel range once that is known, plus every angle it turns through, with
   *  a quarter-cell margin. Also caches the object's current box. Both are
   *  stored on the record and reused (no allocation per tick); called once
   *  per map per tick, for obstacles here and for hazard objects (hazards.js). */
  _moverDangerBox(rec) {
    let bb;
    try { bb = rec.inst.getBoundingBox(); } catch (e) { rec.dangerBox = null; return null; }
    const cur = rec.curBox || (rec.curBox = { l: 0, t: 0, r: 0, b: 0 });
    cur.l = bb.left; cur.t = bb.top; cur.r = bb.right; cur.b = bb.bottom;
    let l = bb.left, t = bb.top, r = bb.right, b = bb.bottom;
    const env = rec.env;
    const known = env && env.established;
    if (known) {
      const grow = (p) => {
        if (p.left < l) l = p.left;
        if (p.top < t) t = p.top;
        if (p.right > r) r = p.right;
        const pb = p.bottom ?? p.top;
        if (pb > b) b = pb;
      };
      grow(env.minX); grow(env.maxX); grow(env.minY); grow(env.maxY);
    }
    const s = env && env.spin;
    if (s) {
      // Rotating (a saw, a swinging bar): its reach at every angle seen,
      // around each end of its travel
      l = Math.min(l, (known ? env.minX.x : rec.x) + s.l);
      t = Math.min(t, (known ? env.minY.y : rec.y) + s.t);
      r = Math.max(r, (known ? env.maxX.x : rec.x) + s.r);
      b = Math.max(b, (known ? env.maxY.y : rec.y) + s.b);
    }
    const m = this.cellSize * 0.25;
    const box = rec.dangerBox || (rec.dangerBox = { l: 0, t: 0, r: 0, b: 0 });
    box.l = l - m; box.t = t - m; box.r = r + m; box.b = b + m;
    return box;
  },

  // ==========================================================================
  // Crossing timing ("go when the crusher is up"). A walking character about
  // to enter a danger area stops at its edge until the obstacle will stay out
  // of its body's way long enough to get across, then walks through.
  //
  // Two sources of timing, best first:
  //  1. MEASURED: while waiting, the character times how long the way stays
  //     open (_crossObs). From then on it goes when the remaining open time
  //     covers the crossing, or, if the window is always too short, right as
  //     the way opens (the best moment there is). Works for any movement:
  //     Sine, Tween, Timeline pauses, events.
  //  2. PREDICTED (before anything is measured): the obstacle moves back and
  //     forth between the measured ends of its travel (env) at a high-side
  //     speed. Deliberately cautious; if it says no, the character simply
  //     waits one cycle and uses the measurement.
  // ==========================================================================

  /** Called every tick by the walk executor. Returns true while the character
   *  should stand still and wait for a crossing window. walkEndX: where the
   *  current stretch of walking ends (_walkRunEndX), not just the next tile. */
  _waitForCrossingWindow(direction, walkEndX) {
    // Cost: nothing on maps without moving obstacles; otherwise a few
    // comparisons per obstacle on cached boxes, and the timing check only for
    // an obstacle right ahead.
    const st = globalNavManager.movers.get(this.navKey);
    const recs = st && st.zoneRecs;
    if (!recs || recs.length === 0) { this._crossWait = 0; this._crossObs = null; return false; }
    let bb;
    try { bb = this.instance.getBoundingBox(); } catch (e) { return false; }
    const right = direction === "right";
    const speedNow = Math.abs(this.platformBehavior.vectorX || 0);
    const decel = this.platformProps.deceleration || 1500;
    // Start checking early enough to stop before the area's edge
    const lookahead = (speedNow * speedNow) / (2 * decel) + this.cellSize * 0.5;
    const now = this.instance.runtime.gameTime;
    // _crossGo: the obstacle this character already decided to cross. Not
    // re-checked until it is inside the area, so a "go" cannot flip back to
    // "wait" while it speeds up (the check assumes a standing start).
    // _crossObs.uid: the obstacle it is waiting for. Kept in view whatever the
    // distance, so a character that stopped a little early does not creep
    // forward (and reset its measurement) every time the lookahead shrinks.
    let blocker = null, goSeen = false;
    for (let i = 0; i < recs.length; i++) {
      const rec = recs[i];
      const zone = rec.dangerBox;
      if (!zone || !rec.env) continue;
      if (zone.b <= bb.top || zone.t >= bb.bottom) continue;          // not at body height
      const gap = right ? zone.l - bb.right : bb.left - zone.r;
      const watching = this._crossObs && this._crossObs.uid === rec.uid;
      // Inside (keep going) or still far. The area has a quarter-cell safety
      // margin: standing in it is still "at the edge", not crossing.
      if (gap < -this.cellSize * 0.25 || (gap > lookahead && !watching)) continue;
      if (right ? walkEndX < zone.l : walkEndX > zone.r) continue;        // the path stops before it
      if (rec.uid === this._crossGo) { goSeen = true; continue; }       // already going
      if (this._crossingIsSafe(rec, bb, zone, right, now)) {
        this._crossGo = rec.uid; goSeen = true;
        this._crossObs = null;
      } else {
        blocker = rec;
        break;
      }
    }
    if (!goSeen || blocker) this._crossGo = null; // null, not 0: 0 is a valid UID
    if (!blocker) { this._crossWait = 0; if (!goSeen) this._crossObs = null; return false; }

    const dt = this.instance.dt;
    if (!this._crossWait) this._log(`Waiting for a moving obstacle (UID ${blocker.uid}) to leave the way before crossing`);
    this._crossWait = (this._crossWait || 0) + dt;
    if (this._crossWait > this.maxWaypointTime * 3) {
      // Never opens (it stopped in the way, or never moves far enough)
      this._crossWait = 0;
      this._crossObs = null;
      this._log("Moving obstacle never left the way: repathing");
      this._rePath();
      return true;
    }
    this.timeAtWaypoint = Math.max(0, this.timeAtWaypoint - dt); // waiting is not stuck
    this._walkStuckCount = 0;
    return true;
  },

  /** Whether the character (bounding box bb) can walk across `zone` starting
   *  now without the obstacle reaching its body. Also times the obstacle's
   *  open windows while the character waits (see the section comment). */
  _crossingIsSafe(rec, bb, zone, right, now) {
    const env = rec.env;
    const horizontal = (env.maxX.x - env.minX.x) >= (env.maxY.y - env.minY.y);
    const lo = horizontal ? env.minX.x : env.minY.y;
    const hi = horizontal ? env.maxX.x : env.maxY.y;
    if (hi - lo < 2) return true; // only rotates or resizes in place: nothing to time
    const mb = rec.curBox; // cached this tick by _moverDangerBox
    if (!mb) return true;
    let p;
    try { p = horizontal ? rec.inst.x : rec.inst.y; } catch (e) { return true; }

    // The space the body sweeps while crossing: from where it stands to past
    // the area's far edge; from just above its head down to (not including)
    // the floor it walks on, so a block level with the floor does not count.
    const w = bb.right - bb.left;
    const cx1 = right ? bb.left : zone.l - w, cx2 = right ? zone.r + w : bb.right;
    const cy1 = bb.top - 2, cy2 = bb.bottom - 1;

    // Positions p' (along the axis) at which the obstacle overlaps that space
    let bLo, bHi;
    if (horizontal) {
      if (mb.b <= cy1 || mb.t >= cy2) return true; // never at body height
      bLo = p + (cx1 - mb.r); bHi = p + (cx2 - mb.l);
    } else {
      if (mb.r <= cx1 || mb.l >= cx2) return true; // never over the path
      bLo = p + (cy1 - mb.b); bHi = p + (cy2 - mb.t);
    }
    // A hazard (passable, unlike a solid) whose whole travel stays in the way
    // never leaves a gap: waiting cannot help, so go (its cost already made
    // this the route of last resort)
    if (rec.passable && env.established && lo > bLo && hi < bHi) return true;

    // Time to get across from a standstill, with a margin
    const dist = right ? zone.r - bb.left : bb.right - zone.l;
    const maxSpeed = this.platformProps.maxSpeed || 200;
    const accel = this.platformProps.acceleration || 1500;
    const crossTime = (dist / maxSpeed + maxSpeed / (2 * accel)) * 1.15 + 0.1;

    // Window timing for this obstacle. openSince: when the way last opened
    // (-1 while blocked). window: the length of the last open window seen
    // (-1 = none yet; one that was already open on arrival is shorter than
    // the real one, which only errs on the safe side).
    let obs = this._crossObs;
    if (!obs || obs.uid !== rec.uid) obs = this._crossObs = { uid: rec.uid, openSince: -1, window: -1 };
    if (p > bLo && p < bHi) {
      // In the way right now
      if (obs.openSince >= 0) { obs.window = now - obs.openSince; obs.openSince = -1; }
      return false;
    }
    const justOpened = obs.openSince < 0 && obs.window >= 0;
    if (obs.openSince < 0) obs.openSince = now;

    if (obs.window >= 0) {
      const openFor = now - obs.openSince;
      if (obs.window - openFor > crossTime) return true; // enough of the window left
      // The window is too short to cross with margin: go right as it opens,
      // the best moment there is (a character standing there forever helps
      // nobody, and the cost of the area already made the route a last resort).
      return justOpened && obs.window < crossTime;
    }

    // Nothing measured yet: cautious prediction. Speed on the high side: 1.6x
    // the average (Sine peaks at ~1.57x), at least what the cycle implies.
    const dir = (horizontal ? env.sx : env.sy) || 1;
    let v = (env.speed || 0) * 1.6;
    if (env.cycle > 0) v = Math.max(v, (2 * (hi - lo) / env.cycle) * 1.6);
    if (v < 1) return true;
    const t = env.established
      ? this._timeUntilInRange(p, dir, lo, hi, bLo, bHi, v)
      : (p >= bHi ? p - bHi : bLo - p) / v; // ends not known yet: assume it heads our way now
    return t > crossTime;
  },

  /** Seconds until a point moving back and forth between lo and hi at speed v
   *  (now at p, heading dir) enters the open range (bLo, bHi). Infinity when
   *  the range lies outside its travel. */
  _timeUntilInRange(p, dir, lo, hi, bLo, bHi, v) {
    if (bHi <= lo || bLo >= hi) return Infinity;
    let t = 0, pos = Math.min(hi, Math.max(lo, p)), d = dir > 0 ? 1 : -1;
    for (let leg = 0; leg < 3; leg++) {
      if (d > 0) {
        if (bLo >= pos) return t + (bLo - pos) / v; // ahead: reaches it on this leg
        t += (hi - pos) / v; pos = hi; d = -1;      // behind: on the way back
      } else {
        if (bHi <= pos) return t + (pos - bHi) / v;
        t += (pos - lo) / v; pos = lo; d = 1;
      }
    }
    return Infinity;
  },

  // ==========================================================================
  // Ride links
  // ==========================================================================

  /** The walkable deck of a moving platform: `box` (its bounding box, now or
   *  at a recorded pose) trimmed to its collision shape, so empty image
   *  padding above or beside the deck is ignored. Returns `box` itself when
   *  the shape fills it (the common case). */
  _platformDeck(rec, box) {
    const d = rec ? this._deckInsets(rec) : null;
    if (!d) return box;
    return { left: box.left + d.l, top: box.top + d.t, right: box.right - d.r, bottom: box.bottom };
  },

  /** How far a platform's collision shape sits inside its bounding box on
   *  the top, left and right ({ t, l, r } in pixels, or null when it fills
   *  the box). Probed with the documented containsPoint, then cached on the
   *  watcher record until the size, angle or animation frame changes, so a
   *  ride frame costs a few property reads. */
  _deckInsets(rec) {
    const inst = rec.inst;
    let w, h, a, anim, frame;
    try {
      w = inst.width; h = inst.height; a = inst.angle;
      anim = inst.animationName; frame = inst.animationFrame;
    } catch (e) { return null; }
    const c = rec.deck;
    if (c && c.w === w && c.h === h && c.a === a && c.anim === anim && c.frame === frame) return c.insets;
    let insets = null;
    try { insets = this._probeDeckInsets(inst, inst.getBoundingBox()); } catch (e) {}
    rec.deck = { w, h, a, anim, frame, insets };
    return insets;
  },

  /** Finds the deck inside a bounding box: the highest solid point over the
   *  middle of the platform (three columns), then the solid extent of the
   *  row just below it. Coarse 4 px steps refined to 1 px: a few dozen
   *  point tests, once per shape. */
  _probeDeckInsets(inst, bb) {
    const w = bb.right - bb.left, h = bb.bottom - bb.top;
    if (!(w >= 2) || !(h >= 2)) return null;
    const solid = (x, y) => inst.containsPoint(x, y);
    // Index (0..n-1) of the first solid pixel, where at(i) tests pixel i:
    // every 4th pixel, then back to the exact first one (-1 = none)
    const firstSolid = (n, at) => {
      for (let i = 0; i < n; i += 4) {
        if (at(i)) {
          while (i > 0 && at(i - 1)) i--;
          return i;
        }
      }
      return -1;
    };
    let t = Infinity;
    for (const f of [0.25, 0.5, 0.75]) {
      const x = bb.left + w * f;
      const k = firstSolid(h, (i) => solid(x, bb.top + i + 0.5));
      if (k >= 0 && k < t) t = k;
    }
    if (t === Infinity) return null; // no shape found: keep the box
    const y = bb.top + Math.min(t + 2, h - 1) + 0.5;
    const l = Math.max(0, firstSolid(w, (i) => solid(bb.left + i + 0.5, y)));
    const r = Math.max(0, firstSolid(w, (i) => solid(bb.right - i - 0.5, y)));
    if (t === 0 && l === 0 && r === 0) return null;
    return { t, l, r };
  },

  /** Nearest static graph node a character can step between and the platform
   *  when the platform sits at `pose`: same height as the platform surface
   *  (within half a tile), beside the platform within two tiles. side "left" /
   *  "right" restricts which side (horizontal movers board from the ledge they
   *  approach); "any" picks the closer side (lifts). */
  _findBoardingNode(pose, side) {
    const cs = this.cellSize;
    const top = pose.top;
    let best = null;
    let bestScore = Infinity;
    const gyMin = this._toGY(top - cs * 0.5) - 1;
    const gyMax = this._toGY(top + cs * 0.5) - 1;
    for (let gy = gyMin; gy <= gyMax; gy++) {
      const groundY = this._cellTop(gy + 1);
      const dh = Math.abs(groundY - top);
      if (dh > cs * 0.5) continue;
      if (side !== "right") {
        const gxStart = this._toGX(pose.left - 1);
        for (let gx = gxStart; gx >= gxStart - 2; gx--) {
          const node = this.getNode(gx, gy);
          if (!node) continue;
          const score = Math.abs(pose.left - this._cellLeft(gx + 1)) + dh * 0.5;
          if (score < bestScore) { best = node; bestScore = score; }
          break; // nearest node in this row on this side
        }
      }
      if (side !== "left") {
        const gxStart = this._toGX(pose.right + 1);
        for (let gx = gxStart; gx <= gxStart + 2; gx++) {
          const node = this.getNode(gx, gy);
          if (!node) continue;
          const score = Math.abs(this._cellLeft(gx) - pose.right) + dh * 0.5;
          if (score < bestScore) { best = node; bestScore = score; }
          break;
        }
      }
    }
    return best;
  },

  /** Ledges beside a vertical mover's deck that the deck lines up with
   *  somewhere along its travel (not only at its ends): the nearest static
   *  node within two tiles on `side`, per row whose ground lies between the
   *  deck's highest (hi) and lowest (lo) positions. Top row first. */
  _ledgesAlongTravel(hi, lo, side) {
    const cs = this.cellSize;
    const out = [];
    const step = side === "left" ? -1 : 1;
    const gxStart = side === "left" ? this._toGX(hi.left - 1) : this._toGX(hi.right + 1);
    const gyMin = this._toGY(hi.top - cs * 0.5) - 1, gyMax = this._toGY(lo.top + cs * 0.5) - 1;
    for (let gy = gyMin; gy <= gyMax; gy++) {
      const groundY = this._cellTop(gy + 1);
      if (groundY < hi.top - cs * 0.5 || groundY > lo.top + cs * 0.5) continue;
      for (let k = 0; k <= 2; k++) {
        const node = this.getNode(gxStart + step * k, gy);
        if (node) { out.push({ node, groundY }); break; }
      }
    }
    return out;
  },

  /** For a platform moving up and down whose ends meet no ledge: two ledges
   *  its deck lines up with on the way, as a bridge bobbing through floor
   *  level (a ledge on each side, the pair closest in height) or a lift
   *  passing floors (the highest and lowest ledge on one side). Returns the
   *  two nodes and the platform positions where the deck is level with
   *  each, or null. */
  _levelCrossing(rec, hiPose, loPose) {
    const hi = this._platformDeck(rec, hiPose), lo = this._platformDeck(rec, loPose);
    const left = this._ledgesAlongTravel(hi, lo, "left");
    const right = this._ledgesAlongTravel(hi, lo, "right");
    let a = null, b = null;
    if (left.length && right.length) {
      let best = Infinity;
      for (const l of left) {
        for (const r of right) {
          const d = Math.abs(l.groundY - r.groundY);
          if (d < best) { best = d; a = l; b = r; }
        }
      }
    } else {
      const one = left.length ? left : right;
      if (one.length < 2) return null;
      a = one[0]; b = one[one.length - 1];
    }
    const levelWith = (ledge) => ({ x: hiPose.x, y: hiPose.y + (ledge.groundY - hi.top) });
    return { nodeA: a.node, nodeB: b.node, endA: levelWith(a), endB: levelWith(b) };
  },

  /** Why a moving platform cannot be ridden reliably ("" when it can), from
   *  its measured or Sine-read motion (amplitude, cycle):
   *   - moving up and down, it accelerates downward faster than gravity: the
   *     deck drops away from the rider at the top of its travel;
   *   - where it lines up with a ledge (levelA / levelB, platform positions),
   *     it moves too fast for its deck to stay within a step of the ledge for
   *     two frames. Up and down: the speed at that height (zero at the ends
   *     of travel, so lifts that stop at floors always pass). Sideways: a
   *     Sine slows to a stop at its ends; other movements arrive at their
   *     average speed.
   *  Unrideable platforms get no ride link and are moving obstacles instead
   *  (danger area, crossing timing). */
  _unrideableReason(env, horizontal, levelA, levelB) {
    const cs = this.cellSize;
    const lo = horizontal ? env.minX.x : env.minY.y;
    const hi = horizontal ? env.maxX.x : env.maxY.y;
    const amp = (hi - lo) / 2, centre = (hi + lo) / 2;
    // Angular speed of the back-and-forth (a sine's average speed is 2/pi of its peak)
    const omega = env.cycle > 0 ? (2 * Math.PI) / env.cycle
      : (env.speed > 0 && amp > 0 ? (env.speed * Math.PI) / (2 * amp) : 0);
    if (!(omega > 0) || !(amp > 0)) return "";
    if (horizontal) {
      const arrival = env.sine ? 0 : env.speed;
      if (arrival > cs * 0.75 * STEP_WINDOW_RATE) {
        return "it reaches the ledges at " + Math.round(arrival) + " px/s, too fast to step on";
      }
      return "";
    }
    const gravity = this.platformProps.gravity || 1500;
    const accel = amp * omega * omega;
    if (accel > gravity * 0.9) {
      return "it accelerates downward at " + Math.round(accel) + " px/s per second, faster than gravity";
    }
    for (const level of [levelA, levelB]) {
      const d = Math.min(amp, Math.abs(level.y - centre));
      const v = omega * Math.sqrt(amp * amp - d * d);
      if (v > cs * 0.5 * STEP_WINDOW_RATE) {
        return "it passes a ledge at " + Math.round(v) + " px/s, too fast to step on";
      }
    }
    return "";
  },

  /** Creates, moves, or removes the ride link of one moving platform so it
   *  joins the static ledges at the two ends of its travel (or, for one
   *  moving up and down, two ledges it lines up with on the way). The portal keeps
   *  its ID across updates; its geometry and cost are managed automatically. */
  _syncRideLink(rec) {
    const env = rec.env;
    const cs = this.cellSize;
    const rangeX = env.maxX.x - env.minX.x;
    const rangeY = env.maxY.y - env.minY.y;
    if (Math.max(rangeX, rangeY) < cs) { this._removeRideLink(rec); return; }
    const horizontal = rangeX >= rangeY;
    const endA = horizontal ? env.minX : env.minY;
    const endB = horizontal ? env.maxX : env.maxY;
    // Board from the deck (collision shape), not the image's box
    let nodeA = this._findBoardingNode(this._platformDeck(rec, endA), horizontal ? "left" : "any");
    let nodeB = this._findBoardingNode(this._platformDeck(rec, endB), horizontal ? "right" : "any");
    let levelA = endA, levelB = endB; // platform positions where each ledge is boarded
    if ((!nodeA || !nodeB || nodeA === nodeB) && !horizontal) {
      const c = this._levelCrossing(rec, env.minY, env.maxY);
      if (c) { nodeA = c.nodeA; nodeB = c.nodeB; levelA = c.endA; levelB = c.endB; }
    }
    if (!nodeA || !nodeB || nodeA === nodeB) { this._removeRideLink(rec); return; }
    const unrideable = this._unrideableReason(env, horizontal, levelA, levelB);
    if (unrideable) {
      if (!rec.unrideable) this._log(`Moving platform ${rec.uid}: not rideable (${unrideable}); treated as a moving obstacle`);
      rec.unrideable = true;
      this._removeRideLink(rec);
      return;
    }
    rec.unrideable = false;

    const speed = env.speed > 1 ? env.speed : 60;
    const dist = Math.hypot(nodeB.x - nodeA.x, nodeB.y - nodeA.y);
    const cost = this._rideCost(dist / speed + (env.cycle > 0 ? env.cycle / 2 : 2));
    const { portal, isNew } = this._placeRidePortal(rec.ridePortalId, nodeA, nodeB, cost, speed, {
      platUid: rec.uid,
      endA: { x: levelA.x, y: levelA.y },
      endB: { x: levelB.x, y: levelB.y },
      groundA: this._cellTop(nodeA.gy + 1),
      groundB: this._cellTop(nodeB.gy + 1),
      cycle: env.cycle || 0,
    });
    rec.ridePortalId = portal.id;
    if (isNew) {
      this._log(`Moving platform ${rec.uid}: ride link ${portal.id} between (${nodeA.gx},${nodeA.gy}) and (${nodeB.gx},${nodeB.gy})`);
    }
  },

  /** A ride link's path cost from its expected time in seconds (riding plus
   *  average waiting), converted to the graph's walk-cost units through the
   *  walking speed, so A* weighs waiting for platforms honestly against
   *  walking around. */
  _rideCost(seconds) {
    const walkCellsPerSecond = (this.platformProps.maxSpeed || 200) / this.cellSize;
    return Math.max(1, seconds * walkCellsPerSecond * this.WALK_COST);
  },

  /** Creates or updates a ride-link portal (type "ride", tag moving_platform)
   *  between two ledge nodes and wires it into the graph. The portal keeps
   *  its ID across updates. Returns { portal, isNew }. */
  _placeRidePortal(portalId, nodeA, nodeB, cost, speed, ride) {
    const portalsMap = this._getPortalsMap();
    const wired = this.graphGenerated && !this._graphBuild && !globalNavManager.isBuildInProgress(this.navKey);
    let portal = portalId ? portalsMap.get(portalId) : null;
    const isNew = !portal;
    if (portal) {
      if (wired) this._removePortalConnections(portal.id, portal);
    } else {
      portal = {
        id: globalNavManager.nextPortalId++,
        type: "ride",
        twoWay: true,
        tag: RIDE_TAG,
        ignoreHazards: false,
        entryUid: null, // fixed ledge points, moved by this watcher
        exitUid: null,
      };
      portalsMap.set(portal.id, portal);
    }
    Object.assign(portal, {
      entryX: nodeA.x, entryY: nodeA.y,
      exitX: nodeB.x, exitY: nodeB.y,
      cost, speed, ride,
    });
    if (wired) this._connectPortalToGraph(portal);
    return { portal, isNew };
  },

  /** Removes a ride-link portal by ID (0 = none). */
  _removeRidePortal(portalId) {
    if (!portalId) return;
    const portalsMap = this._peekMapStore(globalNavManager.sharedPortals);
    const portal = portalsMap ? portalsMap.get(portalId) : null;
    if (portal) {
      if (this.graphGenerated && !this._graphBuild) this._removePortalConnections(portal.id, portal);
      portalsMap.delete(portal.id);
    }
  },

  /** Removes a platform's ride link (platform destroyed, settled, or its ends
   *  no longer meet a ledge). */
  _removeRideLink(rec) {
    this._removeRidePortal(rec.ridePortalId);
    rec.ridePortalId = 0;
  },

  /** Ride links across two or more moving platforms in a row: a ledge on
   *  the left, each platform in turn, a ledge on the right. Neighbours must
   *  line up with at most a short hop between their decks:
   *   - two platforms moving up and down: their sideways position never
   *     changes, so it is geometry (side by side, height ranges overlap);
   *   - any pair with a sideways mover: whether they ever meet depends on
   *     timing, so it is learned by watching (_watchPlatformMeetings) and a
   *     chain through them appears once they have been seen to meet.
   *  One link per chain, rebuilt when the graph is rebuilt or a platform's
   *  motion or meetings change (st.chainsDirty). Platforms with a link of
   *  their own, or too fast to ride, are not used. ride.hops[k]: crossing k
   *  (0 = ledge A onto the first platform, then platform to platform, last =
   *  onto ledge B) is too wide to walk across. ride.needsHop: some gap
   *  is too wide to walk across, so Walk Only does not use it. Also lists
   *  the pairs worth watching (st.meetPairs). */
  _syncRideChains(st) {
    const cs = this.cellSize;
    const WALK_GAP = cs * 0.5;   // gaps any character can walk across
    const HOP_GAP = cs * 2;      // widest gap between neighbouring decks
    const meetings = st.meetings || (st.meetings = new Map());
    const stops = [];
    for (const rec of st.recs.values()) {
      rec.chainPortalId = 0;
      const env = rec.env;
      if (!rec.dynamic || rec.ridePortalId || !env || !env.established) continue;
      const rangeX = env.maxX.x - env.minX.x, rangeY = env.maxY.y - env.minY.y;
      if (Math.max(rangeX, rangeY) < cs) continue;
      const sideways = rangeX > rangeY;
      if (sideways ? this._unrideableReason(env, true, env.minX, env.maxX)
                   : this._unrideableReason(env, false, env.minY, env.maxY)) continue;
      // Deck at the ends of its travel; the ledges it can be boarded from on
      // each side, with the platform position where it lines up with each
      const a = this._platformDeck(rec, sideways ? env.minX : env.minY);
      const b = this._platformDeck(rec, sideways ? env.maxX : env.maxY);
      let leftLedges, rightLedges;
      if (sideways) {
        const ledgeAt = (deck, pose, side) => {
          const node = this._findBoardingNode(deck, side);
          return node ? [{ node, groundY: this._cellTop(node.gy + 1), level: { x: pose.x, y: pose.y } }] : [];
        };
        leftLedges = ledgeAt(a, env.minX, "left");
        rightLedges = ledgeAt(b, env.maxX, "right");
      } else {
        const level = (l) => ({ ...l, level: { x: env.minY.x, y: env.minY.y + (l.groundY - a.top) } });
        leftLedges = this._ledgesAlongTravel(a, b, "left").map(level);
        rightLedges = this._ledgesAlongTravel(a, b, "right").map(level);
      }
      stops.push({
        rec, sideways, leftLedges, rightLedges,
        left: Math.min(a.left, b.left), right: Math.max(a.right, b.right),
        topMin: Math.min(a.top, b.top), topMax: Math.max(a.top, b.top),
        next: null, gapNext: Infinity,
      });
    }
    // Each platform's nearest neighbour to the right that it lines up with;
    // pairs with a sideways mover that could meet are watched
    const pairs = [];
    for (const a of stops) {
      for (const b of stops) {
        if (a === b) continue;
        if (a.topMin > b.topMax + cs * 0.5 || b.topMin > a.topMax + cs * 0.5) continue; // never level
        let gap;
        if (!a.sideways && !b.sideways) {
          gap = b.left - a.right;
          if (gap < -2 || gap > HOP_GAP) continue;
        } else {
          if (a.rec.uid < b.rec.uid && b.left - a.right <= HOP_GAP && a.left - b.right <= HOP_GAP) {
            pairs.push([a.rec, b.rec]); // travel ranges come within a hop
          }
          gap = meetings.get(a.rec.uid + ">" + b.rec.uid);
          if (gap === undefined) continue; // not seen to meet (yet)
        }
        if (gap < a.gapNext) { a.next = b; a.gapNext = gap; }
      }
    }
    st.meetPairs = pairs;

    // Chains: start beside a ledge on the left, follow the neighbours until
    // one has a ledge on its right
    const desired = new Map(); // "uid,uid,..." -> chain
    for (const a of stops) {
      if (!a.next || !a.leftLedges.length) continue;
      const chain = [a];
      let last = null;
      for (let cur = a; cur.next && !chain.includes(cur.next); ) {
        cur = cur.next;
        chain.push(cur);
        if (cur.rightLedges.length) { last = cur; break; }
      }
      if (!last) continue;
      // The two ledges closest in height
      let la = null, lb = null, best = Infinity;
      for (const l of a.leftLedges) {
        for (const r of last.rightLedges) {
          const d = Math.abs(l.groundY - r.groundY);
          if (d < best) { best = d; la = l; lb = r; }
        }
      }
      // Crossings in riding order: ledge A, platform to platform, ledge B
      const gaps = [a.left - (this._cellLeft(la.node.gx) + cs)];
      for (let i = 0; i < chain.length - 1; i++) gaps.push(chain[i].gapNext);
      gaps.push(this._cellLeft(lb.node.gx) - last.right);
      const hops = gaps.map((g) => g > WALK_GAP);
      desired.set(chain.map((c) => c.rec.uid).join(","), {
        chain, la, lb, hops, needsHop: hops.includes(true),
      });
    }

    const live = st.chainPortals || (st.chainPortals = new Map()); // key -> portal id
    for (const [key, id] of live) {
      if (!desired.has(key)) { this._removeRidePortal(id); live.delete(key); }
    }
    for (const [key, c] of desired) {
      const first = c.chain[0], last = c.chain[c.chain.length - 1];
      const nodeA = c.la.node, nodeB = c.lb.node;
      // Expected time: walking across plus waiting half a cycle per platform
      let wait = 0, cycle = 0;
      for (const stop of c.chain) {
        const t = stop.rec.env.cycle || 0;
        wait += t > 0 ? t / 2 : 2;
        cycle = Math.max(cycle, t);
      }
      const walkSpeed = this.platformProps.maxSpeed || 200;
      const cost = this._rideCost(Math.hypot(nodeB.x - nodeA.x, nodeB.y - nodeA.y) / walkSpeed + wait);
      const speed = first.rec.env.speed > 1 ? first.rec.env.speed : 60;
      const { portal, isNew } = this._placeRidePortal(live.get(key), nodeA, nodeB, cost, speed, {
        platUid: first.rec.uid,
        chain: c.chain.map((stop) => stop.rec.uid),
        endA: c.la.level,
        endB: c.lb.level,
        groundA: c.la.groundY,
        groundB: c.lb.groundY,
        cycle,
        hops: c.hops,
        needsHop: c.needsHop,
      });
      live.set(key, portal.id);
      for (const stop of c.chain) stop.rec.chainPortalId = portal.id;
      if (isNew) {
        this._log(`Moving platforms ${key}: ride link ${portal.id} across ${c.chain.length} platforms between (${nodeA.gx},${nodeA.gy}) and (${nodeB.gx},${nodeB.gy})${c.needsHop ? " (needs a hop, so not for Walk Only)" : ""}`);
      }
    }
  },

  /** Watches the pairs of platforms that might meet (st.meetPairs, set by
   *  the chain pass: at least one moves sideways and their travel comes
   *  within a hop). When their decks are level and within a hop of each
   *  other, the meeting is remembered (st.meetings: "left>right" uid pair ->
   *  smallest gap seen) and the chains are rebuilt. Once per map per tick:
   *  two box reads and a few comparisons per pair, whatever the number of
   *  characters. */
  _watchPlatformMeetings(st) {
    const pairs = st.meetPairs;
    if (!pairs || pairs.length === 0) return;
    const cs = this.cellSize;
    for (const [ra, rb] of pairs) {
      let da, db;
      try {
        da = this._platformDeck(ra, ra.inst.getBoundingBox());
        db = this._platformDeck(rb, rb.inst.getBoundingBox());
      } catch (e) {
        continue; // destroyed: the next chain pass drops the pair
      }
      if (Math.abs(da.top - db.top) > cs * 0.5) continue;
      this._noteMeeting(st, ra.uid, rb.uid, db.left - da.right);
      this._noteMeeting(st, rb.uid, ra.uid, da.left - db.right);
    }
  },

  /** Records that platform `rightUid` met platform `leftUid` on its right
   *  with `gap` px between their decks (within a hop). Chains are rebuilt
   *  when a pair meets for the first time, or first comes close enough to
   *  walk across. */
  _noteMeeting(st, leftUid, rightUid, gap) {
    const cs = this.cellSize;
    if (gap < -cs || gap > cs * 2) return;
    gap = Math.max(0, gap);
    const meetings = st.meetings || (st.meetings = new Map());
    const key = leftUid + ">" + rightUid;
    const seen = meetings.get(key);
    if (seen !== undefined && gap >= seen) return;
    meetings.set(key, gap);
    if (seen === undefined || (seen > cs * 0.5 && gap <= cs * 0.5)) st.chainsDirty = true;
  },

  /** Forgets the meetings of a platform whose motion changed. */
  _forgetMeetings(st, uid) {
    if (!st.meetings) return;
    const prefix = uid + ">", suffix = ">" + uid;
    for (const key of st.meetings.keys()) {
      if (key.startsWith(prefix) || key.endsWith(suffix)) st.meetings.delete(key);
    }
  },

  // ==========================================================================
  // Ride execution (portalState "riding")
  // ==========================================================================

  // ==========================================================================
  // Paths that end or start on a moving platform's deck. The graph has no
  // nodes on moving decks, so such paths use a ride step with a plan
  // (waypoint.ridePlan: { towardB, legs, offsetX? }): which way to ride the
  // link, which platforms, and optionally a spot on the last deck to stop at.
  // ==========================================================================

  /** The rideable moving platform (one with a ride link, or part of a chain)
   *  whose deck is at (x, y): over the deck from its surface up to a
   *  character height plus a tile above it, or inside the platform. For a
   *  platform moving up and down, anywhere in that column over its whole
   *  travel counts (its sideways position never changes, so a click where it
   *  will be is clear). Returns { rec, portal, x, y, offsetX } (offsetX from
   *  the deck's left edge, so the spot moves with the platform), or null. */
  _platformGoalAt(x, y) {
    const st = globalNavManager.movers.get(this.navKey);
    if (!st) return null;
    const portals = this._peekMapStore(globalNavManager.sharedPortals);
    if (!portals) return null;
    const above = (this.characterHeight || this.cellSize) + this.cellSize;
    for (const rec of st.recs.values()) {
      const portalId = rec.ridePortalId || rec.chainPortalId;
      if (!rec.dynamic || !portalId) continue;
      const portal = portals.get(portalId);
      if (!portal || !portal.ride) continue;
      let deck;
      try { deck = this._platformDeck(rec, rec.inst.getBoundingBox()); } catch (e) { continue; }
      let top = deck.top, bottom = deck.bottom;
      const env = rec.env;
      if (env && env.established && env.maxY.y - env.minY.y > env.maxX.x - env.minX.x) {
        top = Math.min(top, this._platformDeck(rec, env.minY).top);
        bottom = Math.max(bottom, this._platformDeck(rec, env.maxY).bottom);
      }
      if (x < deck.left || x > deck.right || y < top - above || y > bottom) continue;
      return { rec, portal, x, y, offsetX: x - deck.left };
    }
    return null;
  },

  /** The rideable moving platform this character stands on, or null. */
  _platformUnderfoot() {
    const st = globalNavManager.movers.get(this.navKey);
    if (!st) return null;
    for (const rec of st.recs.values()) {
      if (rec.dynamic && (rec.ridePortalId || rec.chainPortalId) && this._standingOnPlatform(rec)) return rec;
    }
    return null;
  },

  /** A ride step following `plan` (see the section comment), ending at (x, y). */
  _rideStep(portal, x, y, plan) {
    return {
      x, y, node: null, action: "portal_ride", portalId: portal.id,
      speed: 0, peakHeight: 0, requiresDoubleJump: false, requiresMomentum: false,
      ridePlan: plan,
    };
  },

  /** The first waypoint of a path that starts where the character stands. */
  _hereWaypoint() {
    return { x: this.instance.x, y: this.instance.y, node: null, action: "start",
      speed: 0, peakHeight: 0, requiresDoubleJump: false, requiresMomentum: false };
  },

  /** For the closest-point fallback (Find path in nearest mode): a path to
   *  the point on a reachable platform's deck nearest the target, when that
   *  is clearly closer to the target than `bestDist` (the best point on
   *  fixed ground). Platforms are tried nearest first; null when none helps.
   *  Platforms moving up and down count at any height of their travel. */
  _pathToNearestDeck(startX, startY, targetX, targetY, bestDist) {
    const st = globalNavManager.movers.get(this.navKey);
    if (!st) return null;
    const cs = this.cellSize;
    const halfW = (this.characterWidth || cs) / 2;
    const candidates = [];
    for (const rec of st.recs.values()) {
      if (!rec.dynamic || !(rec.ridePortalId || rec.chainPortalId)) continue;
      const link = this._rideLinkOf(rec);
      if (!link) continue;
      let deck;
      try { deck = this._platformDeck(rec, rec.inst.getBoundingBox()); } catch (e) { continue; }
      if (deck.right - deck.left < halfW * 2) continue;
      // Nearest standing spot on the deck, at the height nearest the target
      let top = deck.top, low = deck.top;
      const env = rec.env;
      if (env && env.established && env.maxY.y - env.minY.y > env.maxX.x - env.minX.x) {
        top = this._platformDeck(rec, env.minY).top;
        low = this._platformDeck(rec, env.maxY).top;
      }
      const x = Math.min(deck.right - halfW, Math.max(deck.left + halfW, targetX));
      const y = Math.min(low, Math.max(top, targetY));
      const d = this.distance(x, y, targetX, targetY);
      if (d < bestDist - cs) candidates.push({ d, goal: { rec, portal: link.portal, x, y: deck.top, offsetX: x - deck.left } });
    }
    candidates.sort((a, b) => a.d - b.d);
    for (const c of candidates) {
      const path = this._pathOntoPlatform(c.goal, startX, startY, null);
      if (path) return path;
    }
    return null;
  },

  /** Whether this character stands on a platform's deck right now. */
  _standingOnPlatform(rec) {
    let deck, bb;
    try {
      deck = this._platformDeck(rec, rec.inst.getBoundingBox());
      bb = this.instance.getBoundingBox();
    } catch (e) { return false; }
    const x = this.instance.x;
    return !!this.platformBehavior && this.platformBehavior.isOnFloor &&
      Math.abs(bb.bottom - deck.top) <= 4 && x >= deck.left && x <= deck.right;
  },

  /** The ride link a platform belongs to (its own or its chain's), with the
   *  platform's place in the chain; null without one. */
  _rideLinkOf(rec) {
    const portals = this._peekMapStore(globalNavManager.sharedPortals);
    const portal = portals ? portals.get(rec.ridePortalId || rec.chainPortalId) : null;
    if (!portal || !portal.ride) return null;
    const chain = portal.ride.chain || [portal.ride.platUid];
    const idx = chain.indexOf(rec.uid);
    return idx < 0 ? null : { portal, chain, idx };
  },

  /** Whether riding a link between two stops needs a hop that Walk Only
   *  cannot make. Stops: 0 = ledge A, i + 1 = platform i of the chain, last
   *  = ledge B; only the crossings between the two stops count. */
  _planBlockedForWalkOnly(portal, fromStop, toStop) {
    if (this.pathStrategy !== "walk_only") return false;
    const r = portal.ride;
    if (!r.hops) return !!r.needsHop;
    for (let k = Math.min(fromStop, toStop); k < Math.max(fromStop, toStop); k++) {
      if (r.hops[k]) return true;
    }
    return false;
  },

  /** Walking cost of a path, plus a rough cost per platform ridden. */
  _platformPathCost(path, platforms) {
    let cost = platforms * this.cellSize * 8;
    for (let i = 1; i < path.length; i++) cost += this._stepCost(path[i - 1], path[i]);
    return cost;
  },

  /** A path to a spot on a moving platform's deck: walk to a ledge it is
   *  boarded from (whichever side is cheaper to reach; through the chain up
   *  to it when it is part of one), then a ride step that stops at the spot.
   *  Standing on that deck, or on another platform of the same link: a ride
   *  step along the link to it. Null when it cannot be reached this way
   *  (Walk Only and a crossing on the way that needs a hop, standing on a platform of
   *  another link (see _pathFromPlatform), or no boarding ledge reachable). */
  _pathOntoPlatform(goal, startX, startY, aboard) {
    const link = this._rideLinkOf(goal.rec);
    if (!link) return null;
    const { portal, chain, idx } = link;
    const offsetX = goal.offsetX;
    if (aboard) {
      const from = chain.indexOf(aboard.uid);
      if (from < 0) return null; // on a platform of another link
      if (this._planBlockedForWalkOnly(portal, from + 1, idx + 1)) return null;
      const towardB = idx >= from;
      const legs = towardB ? chain.slice(from, idx + 1) : chain.slice(idx, from + 1).reverse();
      return [this._hereWaypoint(), this._rideStep(portal, goal.x, goal.y, { towardB, legs, offsetX })];
    }
    let best = null, bestCost = Infinity;
    for (const towardB of [true, false]) {
      // Boarded at ledge A when heading toward B, and the other way round
      if (this._planBlockedForWalkOnly(portal, towardB ? 0 : chain.length + 1, idx + 1)) continue;
      const path = this.findPath(startX, startY, towardB ? portal.entryX : portal.exitX, towardB ? portal.entryY : portal.exitY);
      if (!path) continue;
      const legs = towardB ? chain.slice(0, idx + 1) : chain.slice(idx).reverse();
      const cost = this._platformPathCost(path, legs.length);
      if (cost < bestCost) {
        bestCost = cost;
        best = { path, step: this._rideStep(portal, goal.x, goal.y, { towardB, legs, offsetX }) };
      }
    }
    if (!best) return null;
    best.path.push(best.step);
    this._log(`Target is on moving platform ${goal.rec.uid}: riding ${best.step.ridePlan.legs.length} platform(s) to it`);
    return best.path;
  },

  /** A path for a character standing on a moving platform: ride it to the
   *  ledge at one end of its link (whichever gives the cheaper way on to the
   *  target), then the normal path from that ledge, or, when the target is
   *  on another platform (goal), the path from that ledge onto it. nearest
   *  (Find path in nearest mode): when the target cannot be reached from a
   *  ledge, the closest point that can; the side ending closest to the
   *  target wins. Null when neither ledge leads anywhere useful. */
  _pathFromPlatform(aboard, targetX, targetY, goal, nearest) {
    const link = this._rideLinkOf(aboard);
    if (!link) return null;
    const { portal, chain, idx } = link;
    let best = null, bestCost = Infinity;
    for (const towardB of [true, false]) {
      if (this._planBlockedForWalkOnly(portal, idx + 1, towardB ? chain.length + 1 : 0)) continue;
      const ex = towardB ? portal.exitX : portal.entryX, ey = towardB ? portal.exitY : portal.entryY;
      let rest = goal ? this._pathOntoPlatform(goal, ex, ey, null) : this.findPath(ex, ey, targetX, targetY);
      if (!rest && !goal && nearest) {
        const closest = this._findNearestReachableNode(ex, ey, targetX, targetY);
        if (closest) rest = this.findPath(ex, ey, closest.x, closest.y);
      }
      if (!rest) continue;
      const legs = towardB ? chain.slice(idx) : chain.slice(0, idx + 1).reverse();
      // Getting closer to the target matters most, then the effort
      const end = rest[rest.length - 1];
      const shortfall = goal ? 0 : this.distance(end.x, end.y, targetX, targetY);
      const cost = shortfall * 10 + this._platformPathCost(rest, legs.length) + Math.abs(this.instance.x - ex);
      if (cost < bestCost) {
        bestCost = cost;
        best = [this._hereWaypoint(), this._rideStep(portal, ex, ey, { towardB, legs }), ...rest.slice(1)];
      }
    }
    if (best) this._log(`Starting on moving platform ${aboard.uid}: riding it to a ledge first`);
    return best;
  },

  /** Starts riding: called by _executePortalBehavior for a "portal_ride" waypoint. */
  _startRide(waypoint) {
    const portal = waypoint ? this._getPortalsMap().get(waypoint.portalId) : null;
    if (!portal || !portal.ride) {
      this._abortRide("the ride link no longer exists");
      return;
    }
    const r = portal.ride;
    const tx = this.portalTraverseTargetX;
    const ty = this.portalTraverseTargetY;
    // A ride step with a plan (a path ending or starting on a deck) says
    // which way to ride and which platforms; otherwise the side comes from
    // the path's target and the whole link is ridden
    const plan = waypoint.ridePlan || null;
    const towardB = plan ? plan.towardB
      : Math.hypot(tx - portal.exitX, ty - portal.exitY) <= Math.hypot(tx - portal.entryX, ty - portal.entryY);
    // Platforms in riding order (one, or a chain)
    const chain = r.chain || [r.platUid];
    const legs = plan ? plan.legs.slice() : (towardB ? chain.slice() : chain.slice().reverse());
    // Where it steps off at the end (a planned ride uses the link's ledge)
    const exitX = plan ? (towardB ? portal.exitX : portal.entryX) : tx;
    const exitY = plan ? (towardB ? portal.exitY : portal.entryY) : ty;
    this._ride = {
      waypoint,                 // the path step being ridden (marked done on arrival)
      portalId: portal.id,
      legs,
      leg: 0,                   // index of the platform being ridden
      platUid: legs[0],
      phase: "wait",
      t: 0,
      phaseT: 0,
      boardEnd: towardB ? r.endA : r.endB,
      boardGround: towardB ? r.groundA : r.groundB,
      boardX: towardB ? portal.entryX : portal.exitX, // centre of the boarding ledge cell
      platSpeed: portal.speed || 60,                  // measured average speed
      prevPlat: null,                                 // platform position last tick (speed)
      exitEnd: towardB ? r.endB : r.endA,
      exitGround: towardB ? r.groundB : r.groundA,
      exitX,
      exitY,
      exitNear: exitX,          // near edge of what to step onto (set every tick)
      finalExitX: exitX,        // the exit ledge, after the last platform
      finalExitGround: towardB ? r.groundB : r.groundA,
      limit: Math.max(15, ((r.cycle || 0) * 3 + 5) * legs.length),
      stay: plan && plan.offsetX !== undefined ? { offsetX: plan.offsetX } : null, // destination on the last deck
    };
    this.portalState = "riding";
  },

  /** Ends a ride early and re-paths from wherever the character is. */
  _abortRide(reason) {
    this._log(`Ride aborted: ${reason}; repathing`);
    this._ride = null;
    this.portalState = "none";
    this.portalPaused = false;
    this.portalCurrentWaypoint = null;
    this.justUsedPortal = true;
    // A Find path issued during the ride wins over re-pathing the old route
    if (this._deferredFindPath) this._runDeferredFindPath();
    else if (this.hasPath) this._rePath();
  },

  /** Where the platform is heading, relative to the boarding ledge, measured
   *  from its movement since last tick (works for any movement: Sine waves,
   *  Tween, Move To, events). side: +1 when the platform lies right of the
   *  ledge. closing: it is moving toward the ledge (or toward level with it,
   *  for lifts). approaching: it is closing the horizontal gap. tReach: seconds until it is close and level enough to step
   *  on, Infinity when it is not on its way. Snaps (square / sawtooth waves,
   *  events that teleport it) are not anticipated. */
  _ridePlatformMotion(ride, pbb, dt) {
    const cs = this.cellSize;
    const cx = (pbb.left + pbb.right) / 2;
    const prev = ride.prevPlat;
    ride.prevPlat = { x: cx, y: pbb.top };
    const side = Math.sign(ride.boardEnd.x - ride.boardX) || (cx >= ride.boardX ? 1 : -1);
    const ledgeEdge = ride.boardX + side * cs / 2;
    const out = { side, ledgeEdge, closing: false, approaching: false, measured: false, speedToward: 0, tReach: Infinity };
    if (!prev || !(dt > 0)) return out;
    const vx = (cx - prev.x) / dt, vy = (pbb.top - prev.y) / dt;
    if (Math.hypot(vx, vy) > ride.platSpeed * 4 + 50) return out; // a snap, not motion
    // Horizontal: gap between the ledge edge and the platform's near edge
    const gap = side > 0 ? pbb.left - ledgeEdge : ledgeEdge - pbb.right;
    const towardH = side > 0 ? -vx : vx;
    // Vertical: how far the platform top is from level with the ledge
    const level = pbb.top - ride.boardGround;
    const towardV = level > 0 ? -vy : vy;
    const needH = Math.max(0, gap - cs * 0.5), needV = Math.max(0, Math.abs(level) - cs * 0.5);
    const tH = needH === 0 ? 0 : (towardH > 1 ? needH / towardH : Infinity);
    const tV = needV === 0 ? 0 : (towardV > 1 ? needV / towardV : Infinity);
    out.tReach = Math.max(tH, tV);
    out.approaching = towardH > 1;
    out.measured = true;
    out.speedToward = towardH; // px/s toward the ledge (negative: moving away)
    out.closing = towardH > 1 || towardV > 1 || (Math.abs(vx) < 1 && Math.abs(vy) < 1);
    return out;
  },

  /** While waiting at the ledge: start walking to its edge early enough to
   *  get there just as the platform does, so the character steps on moving
   *  instead of from a standstill. Never walks off: it releases the controls
   *  in time to stop at the edge (Platform's own deceleration) unless the
   *  platform is already reachable, which the wait phase turns into boarding. */
  _anticipateBoarding(ride, m, abb) {
    const pb = this.platformBehavior;
    if (!pb.isOnFloor || m.tReach === Infinity) return;
    const toEdge = m.side > 0 ? m.ledgeEdge - abb.right : abb.left - m.ledgeEdge;
    if (toEdge <= 1) return; // already at the edge
    const maxSpeed = this.platformProps.maxSpeed || 200;
    const accel = this.platformProps.acceleration || 1500;
    const decel = this.platformProps.deceleration || 1500;
    const v = Math.abs(pb.vectorX || 0);
    // Time to reach the edge from here (accelerating to full speed)
    const tWalk = toEdge / maxSpeed + Math.max(0, maxSpeed - v) / (2 * accel);
    if (m.tReach > tWalk) return; // too early: keep standing
    // Go, but leave room to stop at the edge
    const stopDist = (v * v) / (2 * decel);
    if (toEdge - stopDist > 1) pb.simulateControl(m.side > 0 ? "right" : "left");
  },

  /** Jumps onto a platform that is not at the ledge, when a jump from where
   *  the character stands lands on its deck: the deck is level with the
   *  ledge, and when a full jump comes down (flight time from the jump
   *  height and gravity) the deck's near edge is within the jump's reach.
   *  Works whichever way the platform moves (coming, leaving, or paused at
   *  its far end); one that would arrive before the jump lands is simply
   *  walked onto. Not for Walk Only (never jumps) or Ground-Hugging (walks
   *  whenever it can). Returns true when it jumped. */
  _jumpBoard(m, pbb, abb) {
    if (this.pathStrategy === "walk_only" || this.pathStrategy === "simplest") return false;
    const pb = this.platformBehavior;
    if (!pb.isOnFloor || !m.measured) return false; // its speed must be known
    const cs = this.cellSize;
    if (Math.abs(pbb.top - abb.bottom) > cs * 0.25) return false; // deck not level with the ledge
    const toEdge = Math.max(0, m.side > 0 ? m.ledgeEdge - abb.right : abb.left - m.ledgeEdge);
    const halfW = (abb.right - abb.left) / 2;
    const gap = m.side > 0 ? pbb.left - m.ledgeEdge : m.ledgeEdge - pbb.right;
    if (gap <= halfW) return false; // near enough to step on
    const g = this.platformProps.gravity || 1500;
    const maxSpeed = this.platformProps.maxSpeed || 200;
    const height = this.platformProps.isDoubleJumpEnabled ? this.singleJumpHeight : this.maxJumpHeight;
    const flight = 2 * Math.sqrt((2 * height) / g); // one jump, up and back down
    const reach = maxSpeed * flight * 0.8; // standstill launch, as the graph assumes
    const gapAtLanding = gap - m.speedToward * flight;
    if (gapAtLanding <= 0) return false; // it gets here first: walk on
    // The body centre must travel from here to a few pixels onto the deck
    if (toEdge + halfW + gapAtLanding + 4 > reach) return false;
    pb.simulateControl(m.side > 0 ? "right" : "left");
    pb.simulateControl("jump");
    this._log("Ride: jumping onto the platform (gap " + Math.round(gap) + "px, " + Math.round(gapAtLanding) + "px at landing)");
    return true;
  },

  /** Leaves a platform early when the exit (the exit ledge, or the next
   *  platform of a chain) can be reached from the deck right now, instead of
   *  waiting for the deck to line up with it:
   *   - drop: the ledge is lower, and walking off the deck's edge falls far
   *     enough sideways to land on it (not No Falling, within the drop limit
   *     and Max Fall Distance);
   *   - jump: the ledge is within jump reach at its height (not
   *     Ground-Hugging; a jump landing lower obeys the drop limit too).
   *  Never for Walk Only, and never onto a platform moving sideways (its
   *  edge moves during the flight: riders walk across when the decks meet).
   *  Sets ride.dismount (the alight phase then steers to
   *  the ledge) and returns true when it leaves. */
  _dismountEarly(ride, pbb, abb) {
    const strategy = this.pathStrategy;
    const pb = this.platformBehavior;
    if (strategy === "walk_only" || !pb.isOnFloor || ride.exitMoving) return false;
    const cs = this.cellSize;
    const ax = this.instance.x;
    const halfW = (abb.right - abb.left) / 2;
    const s = ride.exitX >= ax ? 1 : -1;                 // direction of the exit
    const ledgeNear = ride.exitNear;                     // the exit's edge facing us
    const gap = s > 0 ? ledgeNear - pbb.right : pbb.left - ledgeNear;
    const g = this.platformProps.gravity || 1500;
    // Height of the exit below the deck (> 0: lower) when the character gets
    // there: the next platform of a chain moves up or down during the fall or
    // the jump (exitVy), so aim where it will be
    const vy = ride.exitVy || 0;
    const dropAt = (t) => ride.exitGround + this._deckShift(ride.exitRec, vy, t) - pbb.top;
    let drop = dropAt(0);
    if (Math.abs(drop) <= cs * 0.5 && gap <= 2) return false; // a plain step: alight walks it
    const maxSpeed = this.platformProps.maxSpeed || 200;
    const dropLimit = strategy === "no_drop" ? Math.max(0, this.maxTraversalDrop) : this.maxTraversalDrop;
    if (drop > 0 && dropLimit >= 0 && drop > dropLimit) return false;
    const dir = s > 0 ? "right" : "left";

    if (drop > cs * 0.5 && vy !== 0) drop = dropAt(Math.sqrt((2 * drop) / g)); // where it is on landing
    if (drop > cs * 0.5) {
      if (drop > this.maxFallDistance) return false;
      // Falling from the deck's edge: sideways drift while it falls
      const drift = maxSpeed * Math.sqrt((2 * drop) / g) * 0.8;
      if (gap + 4 - halfW > drift) return false;
      ride.dismount = "drop";
      pb.simulateControl(dir);
      this._log("Ride: dropping off the platform to the exit (" + Math.round(drop) + "px down)");
      return true;
    }

    if (strategy === "simplest") return false;
    const height = this.platformProps.isDoubleJumpEnabled ? this.singleJumpHeight : this.maxJumpHeight;
    const v0 = Math.sqrt(2 * g * height);
    const landTime = (r) => (v0 + Math.sqrt(Math.max(0, 2 * g * (height - r)))) / g;
    let rise = -drop;                                    // > 0: the ledge is higher
    if (vy !== 0 && rise <= height) rise = -dropAt(landTime(rise)); // where it is on landing
    if (rise > height * 0.85) return false;
    const tLand = landTime(rise);
    const reach = maxSpeed * tLand * 0.8;                // standstill launch, as the graph assumes
    const travel = (ledgeNear - ax) * s + 4;             // body centre onto the ledge
    if (travel > reach) return false;
    ride.dismount = "jump";
    pb.simulateControl(dir);
    pb.simulateControl("jump");
    this._log("Ride: jumping off the platform to the exit (" + Math.round(Math.max(0, gap)) + "px across, " + Math.round(rise) + "px up)");
    return true;
  },

  /** How far a platform moving up and down will have moved (px, + = down)
   *  in t seconds, given its current vertical speed vy. Uses its swing (the
   *  travel range and cycle it was measured or read with): a Sine speeds up
   *  and slows down, so a straight-line guess drifts by tens of pixels over
   *  a jump. Falls back to the straight line without a known swing. */
  _deckShift(rec, vy, t) {
    const env = rec && rec.env;
    if (!env || !env.established || !(env.cycle > 0)) return vy * t;
    const amp = (env.maxY.y - env.minY.y) / 2;
    if (!(amp > 1) || amp < (env.maxX.x - env.minX.x) / 2) return vy * t; // not up and down
    let y;
    try { y = rec.inst.y; } catch (e) { return vy * t; }
    const w = (2 * Math.PI) / env.cycle;
    const off = Math.max(-amp, Math.min(amp, y - (env.minY.y + env.maxY.y) / 2));
    // Phase from where it is and which way it is going (off = A sin p, vy = A w cos p)
    const phase = Math.atan2(off / amp, vy / (amp * w));
    return amp * Math.sin(phase + w * t) - off;
  },

  /** Ride state machine, one step per tick while portalState is "riding":
   *  wait (stand at the ledge until the platform arrives), board (step or hop
   *  on), ride (Platform physics carries the character; it waits at the
   *  deck's exit-side edge), alight (step, drop or jump off). On a chain of
   *  platforms, alighting onto the next platform starts riding it (the next
   *  leg); the exit ledge follows the last one. */
  _updateRide(dt) {
    const ride = this._ride;
    const pb = this.platformBehavior;
    if (!ride || !pb) { this._abortRide("no Platform behavior"); return; }
    const plat = this.instance.runtime.getInstanceByUid(ride.platUid);
    if (!plat) { this._abortRide("the platform was destroyed"); return; }
    ride.t += dt;
    ride.phaseT += dt;
    if (ride.t > ride.limit) { this._abortRide("timed out waiting for the platform"); return; }

    const cs = this.cellSize;
    // The deck the character stands on (collision shape, not the image box)
    const st = globalNavManager.movers.get(this.navKey);
    const pbb = this._platformDeck(st ? st.recs.get(ride.platUid) : null, plat.getBoundingBox());
    const abb = this.instance.getBoundingBox();
    const ax = this.instance.x;
    const feet = abb.bottom;
    const platCX = (pbb.left + pbb.right) / 2;
    const platW = pbb.right - pbb.left;
    const halfW = (abb.right - abb.left) / 2;
    const onFloor = pb.isOnFloor;
    const onPlat = onFloor && Math.abs(feet - pbb.top) <= 4 && ax >= pbb.left && ax <= pbb.right;
    const tol = Math.max(4, cs * 0.35);
    const nearEnd = (e) => Math.abs(plat.x - e.x) <= tol && Math.abs(plat.y - e.y) <= tol;
    // Horizontal gap between the character and the platform edge facing it
    const gapTo = () => (platCX > ax ? pbb.left - abb.right : abb.left - pbb.right);
    const setPhase = (p) => {
      this._log(`Ride: ${ride.phase} -> ${p} after ${ride.phaseT.toFixed(2)}s (${ride.t.toFixed(2)}s since reaching the ledge)`);
      ride.phase = p;
      ride.phaseT = 0;
    };
    const walkToward = (x) => { pb.simulateControl(x < ax ? "left" : "right"); };
    // Move to x on the deck, braking in time to stop there (the Platform
    // behavior's own deceleration; letting go at an edge slid a running
    // character off), and stepping back if it overshot
    const holdAt = (x) => {
      const d = x - ax;
      const v = Math.abs(pb.vectorX || 0);
      const stopDist = (v * v) / (2 * (this.platformProps.deceleration || 1500));
      if (Math.abs(d) > stopDist + 2) pb.simulateControl(d > 0 ? "right" : "left");
    };
    // Whether a character can step from a surface at y `from` onto one at y
    // `to` (y grows downward). Walk Only never jumps, so it only steps onto a
    // surface that is level or a little lower (stepping up is a hop); others
    // also hop up to half a tile.
    const canHop = this.pathStrategy !== "walk_only";
    const steppable = (from, to) => canHop
      ? Math.abs(to - from) <= cs * 0.5
      : to - from >= -1 && to - from <= cs * 0.5;

    // What to step onto from this deck: the next platform of a chain, or the
    // exit ledge after the last (ride.exitX = where to stand, exitNear = its
    // near edge, exitGround = its surface)
    const lastLeg = ride.leg >= ride.legs.length - 1;
    let nextDeck = null;
    if (lastLeg) {
      ride.exitMoving = false;
      ride.exitVy = 0;
      ride.exitRec = null;
      ride.exitX = ride.finalExitX;
      ride.exitGround = ride.finalExitGround;
      ride.exitNear = ride.exitX + (ride.exitX >= platCX ? -cs / 2 : cs / 2);
    } else {
      const nextUid = ride.legs[ride.leg + 1];
      const next = this.instance.runtime.getInstanceByUid(nextUid);
      if (!next) { this._abortRide("a platform of the chain was destroyed"); return; }
      const nextRec = st ? st.recs.get(nextUid) : null;
      ride.exitRec = nextRec;
      nextDeck = this._platformDeck(nextRec, next.getBoundingBox());
      const env = nextRec && nextRec.env;
      // Its edge moves during a jump's flight: walk across when the decks meet
      ride.exitMoving = !!env && env.maxX.x - env.minX.x > env.maxY.y - env.minY.y;
      const toRight = (nextDeck.left + nextDeck.right) / 2 >= platCX;
      ride.exitNear = toRight ? nextDeck.left : nextDeck.right;
      // Vertical speed of the next deck (px/s, + = down), to aim at where it
      // will be when a jump or drop lands
      ride.exitVy = ride.prevExitTop !== undefined && dt > 0 ? (nextDeck.top - ride.prevExitTop) / dt : 0;
      ride.prevExitTop = nextDeck.top;
      ride.exitGround = nextDeck.top;
      ride.exitX = ride.exitNear + (toRight ? 1 : -1) * (halfW + cs * 0.25);
    }
    const exitGap = ride.exitX >= platCX ? ride.exitNear - pbb.right : pbb.left - ride.exitNear;
    const walkGap = halfW * 2 - 4; // widest gap the body can walk across

    // Platform motion: read once per tick (it measures speed from last tick)
    const m = ride.phase === "wait" || ride.phase === "board" ? this._ridePlatformMotion(ride, pbb, dt) : null;

    switch (ride.phase) {
      case "wait": {
        if (onPlat) { setPhase("ride"); return; }
        const reachable = Math.abs(pbb.top - feet) <= cs * 0.5 && gapTo() <= cs * 0.75;
        if (!(reachable && (nearEnd(ride.boardEnd) || gapTo() <= 2 || m.closing))) {
          if (this._jumpBoard(m, pbb, abb)) {
            ride.jumped = true;
            setPhase("board");
            return;
          }
          this._anticipateBoarding(ride, m, abb);
          return; // keep waiting (possibly walking to the edge to meet it)
        }
        setPhase("board");
      }
      // falls through: start boarding this tick
      case "board": {
        if (onPlat) {
          // Ride once the whole body is on the deck (a deck narrower than the
          // body: once centred). The ride phase then moves to where it waits.
          const onDeck = platW <= halfW * 2 + 2
            ? Math.abs(ax - platCX) <= 4
            : ax >= pbb.left + halfW && ax <= pbb.right - halfW;
          if (onDeck) setPhase("ride");
          else walkToward(platCX);
          return;
        }
        if (onFloor) {
          // Still on the ledge: if the platform pulled away, wait for the next pass
          const reachable = Math.abs(pbb.top - feet) <= cs * 0.5 && gapTo() <= cs * 0.75;
          if (!reachable) {
            // Out of reach (it pulled away): stop pressing at once (the
            // character may arrive at full speed now), back to waiting soon.
            if (ride.phaseT > 0.1) setPhase("wait");
            return;
          }
          // A gap too wide to step across while the platform is still coming:
          // wait at the edge rather than hop over it. Any narrower gap is
          // walked straight away (waiting for it to close fully stalled
          // boarding whenever the platform stops a few pixels short).
          const gap = gapTo();
          if (gap > halfW && m.approaching) { this._anticipateBoarding(ride, m, abb); return; }
          // Walk Only: stand until the deck is level or a little lower and
          // close enough to walk onto (it never hops)
          if (!canHop && (!steppable(feet, pbb.top) || gap > halfW)) return;
          walkToward(platCX);
          // Platform surface above our feet, or a wide gap it is not closing: hop on
          if (canHop && (pbb.top < feet - 4 || gap > halfW)) pb.simulateControl("jump");
        } else {
          walkToward(platCX); // steer in the air
          // A jump onto an approaching platform: hold for full height (Jump Sustain)
          if (ride.jumped && (pb.vectorY || 0) < 0) pb.simulateControl("jump");
          // Missed: fell past the deck, or into the gap beside it (a deck
          // moving down takes a moment to catch up with)
          const overDeck = abb.right > pbb.left && abb.left < pbb.right;
          const falling = (pb.vectorY || 0) > 0;
          if (falling && (overDeck ? feet > pbb.top + cs * 0.5 : feet > ride.boardGround + cs)) this._abortRide("missed the platform");
        }
        return;
      }
      case "ride": {
        if (!onPlat) {
          // Briefly airborne on a bumpy ride is fine; well below the deck is a fall
          if (feet > pbb.top + cs || (onFloor && ride.phaseT > 0.2)) this._abortRide("fell off the platform");
          return;
        }
        ride.phaseT = 0;
        if (ride.stay && lastLeg) {
          // The destination is on this deck: walk to the spot (kept relative
          // to the deck, so it moves with the platform) and arrive there
          const spot = Math.min(pbb.right - halfW, Math.max(pbb.left + halfW, pbb.left + ride.stay.offsetX));
          if (Math.abs(ax - spot) <= cs * 0.2 && Math.abs(pb.vectorX || 0) < 20) {
            // The path ends where the character stands now
            ride.waypoint.x = ax;
            ride.waypoint.y = this.instance.y;
            this._log("Ride: arrived at the destination on the platform");
            this._ride = null;
            this._completePortal();
            return;
          }
          holdAt(spot);
          return;
        }
        if (this._dismountEarly(ride, pbb, abb)) { setPhase("alight"); return; }
        // Wait where the exit is quickest to reach: the exit-side edge of a
        // deck clearly wider than the character, otherwise its middle
        const wide = platW >= halfW * 4 + cs * 0.25;
        const exitRight = ride.exitX >= platCX;
        holdAt(wide ? (exitRight ? pbb.right - halfW - 2 : pbb.left + halfW + 2) : platCX);
        const lined = steppable(pbb.top, ride.exitGround) && exitGap <= walkGap;
        if (lined && (!lastLeg || nearEnd(ride.exitEnd))) setPhase("alight");
        return;
      }
      case "alight": {
        const overPlat = ax >= pbb.left && ax <= pbb.right && Math.abs(feet - pbb.top) <= 4;
        if (!lastLeg) {
          // Standing on the next platform of the chain: ride it
          if (onFloor && Math.abs(feet - nextDeck.top) <= 4 && ax >= nextDeck.left && ax <= nextDeck.right) {
            ride.leg++;
            ride.platUid = ride.legs[ride.leg];
            ride.dismount = null;
            ride.prevExitTop = undefined;
            this._log(`Ride: onto platform ${ride.leg + 1} of ${ride.legs.length}`);
            setPhase("ride");
            return;
          }
        } else if (onFloor && !overPlat && Math.abs(ax - ride.exitX) <= cs * 0.4) {
          this._ride = null;
          // Runs a Find path deferred during the ride, and marks the ride step
          // of the path done (the arrival check alone misses it for characters
          // taller than a tile, whose centre stands above the node).
          this._completePortal();
          return;
        }
        if (lastLeg && onPlat && !ride.dismount && !nearEnd(ride.exitEnd) && ride.phaseT > 0.1) {
          // The platform left before we got off: ride the next pass
          if (exitGap > cs * 0.75) { setPhase("ride"); return; }
        }
        const dir = ride.exitX < ax ? "left" : "right";
        if (onPlat && !ride.dismount && (!steppable(pbb.top, ride.exitGround) || exitGap > walkGap)) {
          // The deck is not lined up with the exit (a platform moving up and
          // down passes it), or a gap too wide to walk is left: drop or jump
          // off if that reaches it, otherwise wait at the deck's edge
          if (this._dismountEarly(ride, pbb, abb)) return;
          holdAt(dir === "right" ? pbb.right - halfW : pbb.left + halfW);
          return;
        }
        // Jumping off: hold for full height (Jump Sustain)
        if (ride.dismount === "jump" && !onFloor && (pb.vectorY || 0) < 0) pb.simulateControl("jump");
        if (Math.abs(ax - ride.exitX) > cs * 0.15) pb.simulateControl(dir);
        if (canHop && onFloor && ride.exitGround < feet - 4 && pb.isByWall(dir)) pb.simulateControl("jump");
        // A miss only while falling: a jump up to a higher exit starts with
        // the feet below it (checking then cancelled every upward jump off)
        if (!onFloor && !overPlat && (pb.vectorY || 0) > 0 && feet > ride.exitGround + cs) {
          this._abortRide(lastLeg ? "missed the exit ledge" : "missed the next platform");
        }
        return;
      }
    }
  },
};
