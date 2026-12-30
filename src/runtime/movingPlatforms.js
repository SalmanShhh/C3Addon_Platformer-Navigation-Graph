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
//  2. A dynamic object gets a DANGER AREA: a rect hazard tagged moverUid over
//     its box plus its travel range (_syncMoverDangerAreas). Routes avoid it,
//     patrols turn before it, HazardCount leaves it out, and the tiles it
//     covers are flagged inMoverPath so the closest-point fallback never
//     parks a character under it. A platform WITH a ride link is still a
//     crusher for anyone under it: its area (noSpread) has no margin and
//     covers only tiles more than half a tile inside its sweep, so the
//     ledges it is boarded from keep their cost.
//     A character that must walk through one waits at the edge until the
//     obstacle will stay out of its way long enough to cross
//     (_waitForCrossingWindow, "go when the crusher is up"). Jumps and falls
//     through an area are priced like walking through it and timed the same
//     way before launch (_flightDangerFactor, _waitForFlightWindow); one an
//     obstacle blocks at every point of its travel is avoided for a while
//     (_avoidFlight). Moving hazard
//     objects (hazards.js) reuse the same envelope, swept area and timing.
//     Where a deck will be when a jump lands: its Sine settings, else its last
//     trip (_traceMover records it, _deckSwing / _swingShift read it).
//  3. Back-and-forth movers get an automatic RIDE LINK: a two-way portal of
//     type "ride" (tag "moving_platform") between the static ledges at the two
//     ends of the platform's travel, so the existing portal ACEs and triggers
//     (On portal entry, Pause at portal, PortalCountByTag...) work with it.
//     Up-and-down movers also link ledges they line up with mid-travel
//     (_levelCrossing) and get jump-up entries from ledges below their lowest
//     point (_syncJumpEntries, ride.jumpUp; one that meets a single ledge is
//     linked by such an entry alone, _syncJumpLinks), platforms in a row form one link across the chain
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

const PLATFORM_SPEED_WINDOW = 0.1; // s a platform's speed is measured over while boarding it
const TRACE_SIZE = 256;         // positions remembered of a platform's movement (one trip and a bit)
const TURNING_SPEED = 15;        // px/s below which its direction may be about to change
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
// Seconds a character keeps off a jump a moving obstacle kept blocking
const AVOID_FLIGHT_TIME = 10;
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
    for (const key of Object.getOwnPropertyNames(behaviors)) {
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
    for (const key of Object.getOwnPropertyNames(behaviors)) {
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
      jumpLink: false,          // linked by jump-up entries only (_syncJumpLinks)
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
    for (const key of Object.getOwnPropertyNames(behaviors)) {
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
        // Chain links and jump-up entries are rebuilt by the watcher
        if (portal.ride.chain || portal.ride.jumpUp) { (orphans ??= []).push(id); continue; }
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
    rec.stepY = y - rec.y; // moved up or down since the last poll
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
      this._traceMover(rec, dx, dy, elapsed, now);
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
    env.sine = { movement: sine.movement, magnitude: sine.magnitude, period: sine.period, wave: sine.wave };
    rec.linkDirty = true;
    return true;
  },

  /** Whether the Sine behind a seeded envelope changed since (an event set
   *  its movement, magnitude or period, or disabled it). Checked on every
   *  move, so a shrunk range is caught too (watching only notices growth). */
  _sineChanged(rec, seen) {
    const sine = this._findEnabledBehaviorOn(rec.inst, "Sine");
    return !sine || sine.movement !== seen.movement ||
      sine.magnitude !== seen.magnitude || sine.period !== seen.period || sine.wave !== seen.wave;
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

  /** Remembers the recent movement of a platform going back and forth
   *  (env.trace, a ring of time / x / y shared by all characters), so its
   *  next moments can be read from its last trip (_traceMatch) whatever moves
   *  it: Tween with any ease, Move To, Physics, events, with or without
   *  pauses. A Sine platform needs none (its settings say it all). Starts at
   *  the first turn, so objects that just travel or get pushed cost nothing. */
  _traceMover(rec, dx, dy, elapsed, now) {
    const env = rec.env;
    if (!env || env.sine || env.revX + env.revY < 1) return;
    let tr = env.trace;
    if (!tr) {
      tr = env.trace = {
        t: new Float64Array(TRACE_SIZE), x: new Float64Array(TRACE_SIZE), y: new Float64Array(TRACE_SIZE),
        next: 0, count: 0, dx: 0, dy: 0,
      };
    }
    const push = (t, x, y) => {
      tr.t[tr.next] = t; tr.x[tr.next] = x; tr.y[tr.next] = y;
      tr.next = (tr.next + 1) % TRACE_SIZE;
      if (tr.count < TRACE_SIZE) tr.count++;
    };
    const last = () => (tr.count ? tr.t[(tr.next + TRACE_SIZE - 1) % TRACE_SIZE] : -Infinity);
    // Sparse enough for a whole trip and a jump more to fit
    const step = Math.max(1 / 60, ((env.cycle || 0) + 2) / (TRACE_SIZE - 16));
    // Where it was a moment ago, when it turned around there or stood there
    const before = now - elapsed;
    const turned = dx * tr.dx < 0 || dy * tr.dy < 0;
    if (before > last() && (turned || before - last() > step * 2)) push(before, rec.x - dx, rec.y - dy);
    if (now - last() >= step) push(now, rec.x, rec.y);
    if (dx) tr.dx = dx;
    if (dy) tr.dy = dy;
  },

  /** Position on `axis` a trace gives for time t (between its samples). */
  _traceAt(tr, axis, t) {
    const at = (i) => (tr.next - tr.count + i + 2 * TRACE_SIZE) % TRACE_SIZE;
    let lo = 0, hi = tr.count - 1;
    if (t <= tr.t[at(lo)]) return tr[axis][at(lo)];
    if (t >= tr.t[at(hi)]) return tr[axis][at(hi)];
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (tr.t[at(mid)] <= t) lo = mid; else hi = mid;
    }
    const a = at(lo), b = at(hi);
    return tr[axis][a] + (tr[axis][b] - tr[axis][a]) * ((t - tr.t[a]) / (tr.t[b] - tr.t[a]));
  },

  /** When a platform last passed `pos` on `axis` going the way of v, one trip
   *  ago (a time inside its trace), or -1: no full trip seen yet, or it does
   *  not move as it did then (its speed there differs from v). */
  _traceMatch(env, axis, pos, v) {
    const tr = env.trace;
    if (!tr || tr.count < 8 || !(env.cycle > 0)) return -1;
    const at = (i) => (tr.next - tr.count + i + 2 * TRACE_SIZE) % TRACE_SIZE;
    const lo = axis === "x" ? env.minX.x : env.minY.y, hi = axis === "x" ? env.maxX.x : env.maxY.y;
    if (hi - lo < 4) return -1;
    const p = Math.max(lo + 1, Math.min(hi - 1, pos)); // the very ends are not hit exactly every trip
    const dir = v < 0 ? -1 : 1;
    const vals = tr[axis];
    const latest = tr.t[at(tr.count - 1)] - env.cycle * 0.4; // not the pass it is on now
    for (let i = tr.count - 2; i >= 0; i--) {
      const a = at(i), b = at(i + 1);
      if (tr.t[a] > latest) continue;
      const from = (p - vals[a]) * dir, to = (vals[b] - p) * dir;
      if (from < 0 || to < 0 || from + to === 0) continue;
      const t = tr.t[a] + (tr.t[b] - tr.t[a]) * (from / (from + to));
      if (Math.abs(v) >= TURNING_SPEED) {
        // Same speed as then, both averaged over the same time
        const then = (p - this._traceAt(tr, axis, t - PLATFORM_SPEED_WINDOW)) / PLATFORM_SPEED_WINDOW;
        if (Math.abs(then - v) > 30 + Math.abs(v) * 0.35) return -1;
      }
      return t;
    }
    return -1;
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
        // An object destroyed in the tick it was created no longer answers
        let uid;
        try { uid = inst.uid; inst.animationName; } catch (e) { continue; }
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
      this._syncJumpLinks(st);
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
    // The danger areas themselves, for pricing jumps and falls through them
    // (_flightDangerFactor)
    if (!st.costZones) st.costZones = [];
    st.costZones.length = 0;
    const cs = this.cellSize;
    for (const [uid, hid] of st.zones) {
      const rec = st.recs.get(uid);
      if (!rec || !rec.dynamic) {
        if (hazards.delete(hid)) this._markHazardCostsDirty();
        st.zones.delete(uid);
      }
    }
    for (const rec of st.active) {
      if (!rec.dynamic) continue;
      // A platform that can be ridden is still a crusher for anyone under
      // it (a deck bobbing down into the floor, a lift coming down its
      // shaft). Its area has no margin and marks only the tiles whose middle
      // lies more than half a tile inside its sweep, without Hazard Radius
      // spread: the ledges it is boarded from sit beside it and keep their
      // normal cost.
      const rideable = !!(rec.ridePortalId || rec.chainPortalId);
      const box = this._moverDangerBox(rec, rideable ? 0 : cs * 0.25);
      if (!box) continue;
      st.zoneRecs.push(rec);
      let l = box.l, r = box.r;
      if (rideable) {
        l += cs / 2 - 1; r -= cs / 2 - 1;
        if (r - l < 1) { const mid = (box.l + box.r) / 2; l = mid - 0.5; r = mid + 0.5; }
      }
      const w = r - l, h = box.b - box.t;
      let zone = hazards.get(st.zones.get(rec.uid));
      if (!zone) {
        const id = globalNavManager.nextHazardId++;
        zone = { id, type: "rect", x: l, y: box.t, width: w, height: h, severity: MOVER_DANGER_SEVERITY, moverUid: rec.uid, noSpread: rideable };
        hazards.set(id, zone);
        st.zones.set(rec.uid, id);
        this._markHazardCostsDirty();
      } else if (zone.noSpread !== rideable ||
                 Math.abs(zone.x - l) > cs / 4 || Math.abs(zone.y - box.t) > cs / 4 ||
                 Math.abs(zone.width - w) > cs / 4 || Math.abs(zone.height - h) > cs / 4) {
        zone.x = l; zone.y = box.t; zone.width = w; zone.height = h; zone.noSpread = rideable;
        this._markHazardCostsDirty();
      }
      st.costZones.push(zone);
    }
    // Moving hazard objects (Add hazard from object) get the same crossing
    // timing; hazards.js keeps their records and boxes current
    if (st.hazardMovers) for (const rec of st.hazardMovers) st.zoneRecs.push(rec);
  },

  /** The world area a moving object sweeps: its bounding box, plus its
   *  travel range once that is known, plus every angle it turns through, with
   *  a margin (a quarter cell by default; none for rideable platforms).
   *  Also caches the object's current box. Both are
   *  stored on the record and reused (no allocation per tick); called once
   *  per map per tick, for obstacles here and for hazard objects (hazards.js). */
  _moverDangerBox(rec, margin) {
    let bb;
    try { bb = rec.inst.getBoundingBox(); } catch (e) { rec.dangerBox = null; return null; }
    const cur = rec.curBox || (rec.curBox = { l: 0, t: 0, r: 0, b: 0 });
    cur.l = bb.left; cur.t = bb.top; cur.r = bb.right; cur.b = bb.bottom;
    let l = bb.left, t = bb.top, r = bb.right, b = bb.bottom;
    const env = rec.env;
    const known = env && env.established;
    if (known) {
      // The poses at the four ends of its travel (no closure per call: this
      // runs for every moving object every tick)
      for (let i = 0; i < 4; i++) {
        const p = i === 0 ? env.minX : i === 1 ? env.maxX : i === 2 ? env.minY : env.maxY;
        if (p.left < l) l = p.left;
        if (p.top < t) t = p.top;
        if (p.right > r) r = p.right;
        const pb = p.bottom ?? p.top;
        if (pb > b) b = pb;
      }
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
    const m = margin === undefined ? this.cellSize * 0.25 : margin;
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
      // The path stops before it. Under a rideable platform, a walk ending
      // within half a tile of its edge is a walk to the ledge it is boarded
      // from (the ride then times the platform itself).
      const endInset = rec.ridePortalId || rec.chainPortalId ? this.cellSize * 0.5 : 0;
      if (right ? walkEndX < zone.l + endInset : walkEndX > zone.r - endInset) continue;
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
  _crossingIsSafe(rec, bb, zone, right, now, flight) {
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
    // A jump or fall (flight) passes its own corridor: launch to landing,
    // up to the apex (_waitForFlightWindow).
    const w = bb.right - bb.left;
    const cx1 = flight ? flight.x1 : (right ? bb.left : zone.l - w);
    const cx2 = flight ? flight.x2 : (right ? zone.r + w : bb.right);
    const cy1 = flight ? flight.y1 : bb.top - 2, cy2 = flight ? flight.y2 : bb.bottom - 1;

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
    // A solid one in a flight's way at every point of its travel: no timing
    // gets the jump through ("never": the caller routes around it)
    if (flight && env.established && lo > bLo && hi < bHi) return "never";

    // Time to get across from a standstill, with a margin
    const dist = right ? zone.r - bb.left : bb.right - zone.l;
    const maxSpeed = this.platformProps.maxSpeed || 200;
    const accel = this.platformProps.acceleration || 1500;
    const crossTime = flight ? flight.time : (dist / maxSpeed + maxSpeed / (2 * accel)) * 1.15 + 0.1;

    // Window timing for this obstacle. openSince: when the way last opened
    // (-1 while blocked). window: the length of the last open window seen
    // (-1 = none yet; one that was already open on arrival is shorter than
    // the real one, which only errs on the safe side).
    let obs = this._crossObs;
    if (!obs || obs.uid !== rec.uid || obs.flight !== !!flight) {
      obs = this._crossObs = { uid: rec.uid, openSince: -1, window: -1, flight: !!flight };
    }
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
  // Flight timing: the same idea for jumps and falls. A jump that passes
  // through the space a moving obstacle sweeps (under a bobbing platform, past
  // a crusher) costs as much in the search as walking through it
  // (_flightDangerFactor), and the character waits on the ground until the
  // obstacle will stay out of the flight's corridor for the whole flight
  // (_waitForFlightWindow). A jump the obstacle blocks at every point of its
  // travel, or one that never opens, is avoided for a while (_avoidFlight)
  // and the character re-paths around it.
  // ==========================================================================

  /** MOVER_DANGER_SEVERITY when the flight from (fx, fy) to (tx, ty) rising
   *  peak px above the launch passes through a moving obstacle's danger
   *  area, otherwise 1. A few comparisons per danger area on the map;
   *  nothing on maps without moving obstacles. */
  _flightDangerFactor(fx, fy, tx, ty, peak, zoneList, union) {
    // The search passes the map's danger areas in (looked up once per
    // search), with one box around all of them that most edges miss
    let zones = zoneList;
    if (!zones) { const st = globalNavManager.movers.get(this.navKey); zones = st && st.costZones; }
    if (!zones || zones.length === 0) return 1;
    const halfW = (this.characterWidth || this.cellSize) / 2;
    const halfH = (this.characterHeight || this.cellSize) / 2;
    const l = Math.min(fx, tx) - halfW, r = Math.max(fx, tx) + halfW;
    const t = Math.min(fy, ty) - (peak || 0) - halfH, b = Math.max(fy, ty) + halfH - 2;
    if (union && (union.r <= l || union.l >= r || union.b <= t || union.t >= b)) return 1;
    for (let i = 0; i < zones.length; i++) {
      const z = zones[i];
      if (z.x < r && z.x + z.width > l && z.y < b && z.y + z.height > t) return MOVER_DANGER_SEVERITY;
    }
    return 1;
  },

  /** One box around a list of danger areas (once per search). */
  _zonesUnion(zones) {
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    for (let i = 0; i < zones.length; i++) {
      const z = zones[i];
      if (z.x < l) l = z.x;
      if (z.y < t) t = z.y;
      if (z.x + z.width > r) r = z.x + z.width;
      if (z.y + z.height > b) b = z.y + z.height;
    }
    return { l, t, r, b };
  },

  /** How high a jump edge or step really rises above its launch: the
   *  commanded peak with Jump Sustain, the full jump without it (the jump
   *  then always rises to its full height). */
  _flightRise(action, peakHeight) {
    if (action !== "jump" && action !== "coyote_jump") return 0;
    if ((this.platformProps.jumpSustain || 0) > 0 && peakHeight > 0) return Math.min(this.maxJumpHeight, peakHeight);
    return this.maxJumpHeight;
  },

  /** Called by the action dispatcher before a jump or fall leaves the
   *  ground. Returns true while the character should stand still and wait
   *  for a moving obstacle to clear the flight's corridor. Once it goes, the
   *  decision holds for that path step (_flightGo). */
  _waitForFlightWindow(waypoint, targetX, targetY) {
    if (!waypoint || this._flightGo === waypoint) return false;
    const st = globalNavManager.movers.get(this.navKey);
    const recs = st && st.zoneRecs;
    const pb = this.platformBehavior;
    if (!recs || recs.length === 0 || !this._onFloor() || this._wpWasAirborne || this.doubleJumpPhase) {
      this._flightGo = waypoint;
      return false;
    }
    let bb;
    try { bb = this.instance.getBoundingBox(); } catch (e) { return false; }
    const cs = this.cellSize;
    const g = this.platformProps.gravity || 1500;
    const prev = this.currentWaypoint > 0 ? this.currentPath[this.currentWaypoint - 1] : null;
    const fx = prev ? prev.x : this.instance.x;
    const feet = bb.bottom, w = bb.right - bb.left, h = bb.bottom - bb.top;
    const landFeet = waypoint.node ? this._cellTop(waypoint.node.gy + 1) : targetY + cs / 2;
    const rise = waypoint.requiresDoubleJump ? this.maxJumpHeight : this._flightRise(waypoint.action, waypoint.peakHeight);
    const apexFeet = feet - rise;
    // The flight's corridor (a little wider for the run-up of a momentum jump)
    const pad = waypoint.requiresMomentum ? cs / 2 : 0;
    const flight = {
      x1: Math.min(bb.left, Math.min(fx, targetX) - w / 2) - pad,
      x2: Math.max(bb.right, Math.max(fx, targetX) + w / 2) + pad,
      y1: Math.min(apexFeet, landFeet) - h - 2,
      y2: Math.max(feet, landFeet) - 1,
      time: 0,
    };
    const up = rise > 0 ? Math.sqrt(2 * rise / g) : 0;
    const down = Math.sqrt(2 * Math.max(0, landFeet - apexFeet) / g);
    const run = Math.abs(targetX - fx) / (this.platformProps.maxSpeed || 200);
    flight.time = (Math.max(up + down, run) + (waypoint.requiresMomentum ? 0.6 : 0.15)) * 1.15 + 0.1;

    const now = this.instance.runtime.gameTime;
    const cx = (bb.left + bb.right) / 2, cy = (bb.top + bb.bottom) / 2;
    let blocker = null, never = false, under = false;
    for (let i = 0; i < recs.length; i++) {
      const rec = recs[i];
      const z = rec.dangerBox;
      if (!z || !rec.env) continue;
      // A rideable deck's edge may graze the flight by a quarter tile (it
      // pushes a character aside instead of crushing it), so jumps onto
      // the ledges beside it stay usable
      const graze = rec.ridePortalId || rec.chainPortalId ? cs / 4 : 0;
      if (z.r <= flight.x1 + graze || z.l >= flight.x2 - graze || z.b <= flight.y1 || z.t >= flight.y2) continue;
      const fl = graze ? { x1: flight.x1 + graze, x2: flight.x2 - graze, y1: flight.y1, y2: flight.y2, time: flight.time } : flight;
      const verdict = this._crossingIsSafe(rec, bb, z, targetX >= fx, now, fl);
      if (verdict === true) continue;
      blocker = rec;
      never = verdict === "never";
      under = cx > z.l && cx < z.r && cy > z.t && cy < z.b;
      break;
    }
    const dt = this.instance.dt;
    if (!blocker) {
      this._flightGo = waypoint;
      this._flightWait = 0;
      this._crossObs = null;
      return false;
    }
    // Blocked at every point of its travel, or waiting where the obstacle
    // itself comes down: route around this jump instead
    if (never || under) {
      const what = waypoint.action.replace("_", " ");
      if (this.enableDebug) this._log(never
        ? "Moving obstacle (UID " + blocker.uid + ") blocks this " + what + " at every point of its travel: repathing around it"
        : "Standing in a moving obstacle's way (UID " + blocker.uid + ") with the " + what + " blocked: repathing out of it");
      this._avoidFlight(prev, waypoint);
      this._flightWait = 0;
      this._rePath();
      return true;
    }
    if (!this._flightWait && this.enableDebug) this._log("Waiting for a moving obstacle (UID " + blocker.uid + ") to clear the " + waypoint.action.replace("_", " ") + " before going");
    this._flightWait = (this._flightWait || 0) + dt;
    if (this._flightWait > this.maxWaypointTime * 3) {
      this._log("The way never cleared: repathing around this jump");
      this._avoidFlight(prev, waypoint);
      this._flightWait = 0;
      this._rePath();
      return true;
    }
    this.timeAtWaypoint = Math.max(0, this.timeAtWaypoint - dt); // waiting is not stuck
    this._walkStuckCount = 0;
    return true;
  },

  /** An idle character with part of its body inside the space a moving
   *  obstacle sweeps steps out onto its own ground, away from the obstacle,
   *  so a rising deck or a crusher cannot catch it. It happens when a path
   *  ends within arrival tolerance of a ledge flush with a moving platform's
   *  column: up to a third of the body hangs over it. Only small overlaps
   *  (at most the body's width) are stepped out of, only with ground to step
   *  onto, and for at most 1.5 seconds per spot. Returns true while
   *  stepping. Idle characters only; a few comparisons per moving obstacle. */
  _stepClearOfMovers(dt) {
    const pb = this.platformBehavior;
    if (!this.autoControl || !pb || this.hasPath || this.pathPending || this.portalState !== "none") return false;
    const st = globalNavManager.movers.get(this.navKey);
    const recs = st && st.zoneRecs;
    if (!recs || recs.length === 0 || !this._onFloor()) { this._clearT = 0; return false; }
    // Cheap pre-check on the character's position and size before asking for
    // its bounding box (this runs for every idle character every tick)
    const ix = this.instance.x, iy = this.instance.y;
    const hw = (this.characterWidth || this.cellSize) / 2 + 2, hh = (this.characterHeight || this.cellSize) + 2;
    let near = false;
    for (let i = 0; i < recs.length && !near; i++) {
      const z = recs[i].dangerBox;
      near = !!z && z.l < ix + hw && z.r > ix - hw && z.t < iy + hh && z.b > iy - hh;
    }
    if (!near) { this._clearT = 0; return false; }
    let bb;
    try { bb = this.instance.getBoundingBox(); } catch (e) { return false; }
    const w = bb.right - bb.left;
    for (let i = 0; i < recs.length; i++) {
      const rec = recs[i];
      const z = rec.dangerBox;
      if (!z) continue;
      if (z.b <= bb.top || z.t >= bb.bottom - 1) continue; // not at body height (level with the feet is fine)
      if (z.r <= bb.left || z.l >= bb.right) continue;
      if (this._standingOnPlatform(rec)) continue; // riding it (a destination on its deck)
      const right = (z.l + z.r) / 2 < this.instance.x; // step away from its middle
      const overlap = right ? z.r - bb.left : bb.right - z.l;
      if (overlap > w) continue; // well inside it: not an edge overhang
      if (overlap < 2) continue; // touching its edge: nothing to catch
      // Ground to step onto, and a little time to do it
      const targetX = right ? z.r + w / 2 + 2 : z.l - w / 2 - 2;
      if (!this.getNode(this._toGX(targetX), this._toGY(bb.bottom - 2))) continue;
      this._clearT = (this._clearT || 0) + dt;
      if (this._clearT > 1.5) return false;
      if (this._clearT <= dt) this._log("Stepping back from a moving obstacle's way (UID " + rec.uid + ", " + Math.round(overlap) + "px over its edge)");
      try { if (pb.isByWall(right ? "right" : "left")) return false; } catch (e) {}
      pb.simulateControl(right ? "right" : "left");
      return true;
    }
    this._clearT = 0;
    return false;
  },

  /** Keeps this character off one jump or fall (prev step's node to this
   *  step's node) for AVOID_FLIGHT_TIME seconds (_isEdgeAllowed). */
  _avoidFlight(prev, waypoint) {
    if (!prev || !prev.node || !waypoint.node) return;
    const now = this.instance.runtime.gameTime;
    // Keyed by the node objects themselves (from node -> to node -> until),
    // so the search's check is two object-keyed lookups, no string building
    if (!this._avoidFlights) this._avoidFlights = new Map();
    let to = this._avoidFlights.get(prev.node);
    if (!to) this._avoidFlights.set(prev.node, to = new Map());
    to.set(waypoint.node, now + AVOID_FLIGHT_TIME);
    this._avoidNow = now;
  },

  /** Whether the jump or fall from -> to is one this character avoids for
   *  now (against the time _pruneAvoids last took; the search's hot path). */
  _flightAvoided(from, to) {
    const m = this._avoidFlights.get(from);
    const until = m && m.get(to);
    return until !== undefined && until > this._avoidNow;
  },

  /** Drops avoided jumps and ride links whose time is up, once per search
   *  (_runAStar, _floodGraph), and empties the maps entirely when nothing is
   *  left, so the search's checks are skipped again. */
  _pruneAvoids() {
    if (!this._avoidFlights && !this._avoidPortals) return;
    const now = this.instance.runtime.gameTime;
    this._avoidNow = now;
    if (this._avoidFlights) {
      for (const [from, m] of this._avoidFlights) {
        for (const [to, until] of m) if (until <= now) m.delete(to);
        if (m.size === 0) this._avoidFlights.delete(from);
      }
      if (this._avoidFlights.size === 0) this._avoidFlights = null;
    }
    if (this._avoidPortals) {
      for (const [id, until] of this._avoidPortals) if (until <= now) this._avoidPortals.delete(id);
      if (this._avoidPortals.size === 0) this._avoidPortals = null;
    }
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
        const node = this._nodeBeside(this._toGX(pose.left - 1), -1, gy, 2);
        if (node) {
          const score = Math.abs(pose.left - this._cellLeft(node.gx + 1)) + dh * 0.5;
          if (score < bestScore) { best = node; bestScore = score; }
        }
      }
      if (side !== "left") {
        const node = this._nodeBeside(this._toGX(pose.right + 1), 1, gy, 2);
        if (node) {
          const score = Math.abs(this._cellLeft(node.gx) - pose.right) + dh * 0.5;
          if (score < bestScore) { best = node; bestScore = score; }
        }
      }
    }
    return best;
  },

  /** The nearest graph node in row gy, from column gx outward (step -1 or 1)
   *  up to `more` columns further. Stops at a wall: ground behind a pillar
   *  beside a platform is not beside the platform. */
  _nodeBeside(gx, step, gy, more) {
    for (let k = 0; k <= more; k++, gx += step) {
      const node = this.getNode(gx, gy);
      if (node) return node;
      if (this.isCellBlocked(gx, gy)) return null;
    }
    return null;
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
      const node = this._nodeBeside(gxStart, step, gy, 2);
      if (node) out.push({ node, groundY });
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
    if (!nodeA || !nodeB || nodeA === nodeB) {
      // A link boarded by jumping up is decided after the chains (_syncJumpLinks)
      if (!rec.jumpLink) this._removeRideLink(rec);
      return;
    }
    const unrideable = this._unrideableReason(env, horizontal, levelA, levelB);
    if (unrideable) {
      if (!rec.unrideable) this._log(`Moving platform ${rec.uid}: not rideable (${unrideable}); treated as a moving obstacle`);
      rec.unrideable = true;
      this._removeRideLink(rec);
      return;
    }
    rec.unrideable = false;

    // A deck that stops short of a ledge is only reached with a hop, so Walk
    // Only must not plan it (it would wait at the edge for good)
    const hops = [this._needsHopAcross(nodeA, this._platformDeck(rec, endA)),
                  this._needsHopAcross(nodeB, this._platformDeck(rec, endB))];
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
      hops,
      needsHop: hops[0] || hops[1],
    });
    rec.ridePortalId = portal.id;
    rec.jumpLink = false;
    if (horizontal) this._clearJumpEntries(rec);
    else this._syncJumpEntries(rec, nodeA, nodeB, levelA, levelB, speed);
    if (isNew) {
      this._log(`Moving platform ${rec.uid}: ride link ${portal.id} between (${nodeA.gx},${nodeA.gy}) and (${nodeB.gx},${nodeB.gy})${hops[0] || hops[1] ? " (needs a hop, so not for Walk Only)" : ""}`);
    }
  },

  /** Whether the crossing on one side of a platform of a ride link needs a
   *  hop: the side toward ledge B, or toward ledge A (see ride.hops in
   *  _syncRideChains). */
  _crossingNeedsHop(rideLink, platUid, sideB) {
    if (!rideLink || !rideLink.hops) return false;
    const i = (rideLink.chain || [rideLink.platUid]).indexOf(platUid);
    return i >= 0 && !!rideLink.hops[sideB ? i + 1 : i];
  },

  /** Whether the sideways gap between a ledge node's tile and a deck is too
   *  wide to walk across (same limit as platform chains, _syncRideChains). */
  _needsHopAcross(node, deck) {
    const cs = this.cellSize, l = this._cellLeft(node.gx);
    return Math.max(deck.left - (l + cs), l - deck.right) > cs * 0.5;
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
    rec.jumpLink = false;
    this._clearJumpEntries(rec);
  },

  /** Removes a platform's jump-up entries (see _syncJumpEntries). */
  _clearJumpEntries(rec) {
    if (rec.jumpPortalIds) for (const id of rec.jumpPortalIds) this._removeRidePortal(id);
    rec.jumpPortalIds = null;
    rec.jumpEntries = null;
  },

  /** Jump-up entries for a platform moving up and down: on each side, the
   *  ledge beside its column nearest in height below the deck's lowest point
   *  that the map's best jumper can jump up from (the deck at least 3/4 of a
   *  tile and at most its jump height less a quarter tile above the ground,
   *  clear air above the ledge). Each gets a ride link of its own to the
   *  higher end of the platform's link, with ride.jumpUp = that rise in px,
   *  so a path can board by jumping onto the deck as it comes low, and ride
   *  down and drop off there. Each character checks the jump against its own
   *  physics (_isEdgeAllowed, _canJumpUp). rec.jumpEntries keeps them for
   *  platform destinations (_sideBoardingLedges). */
  _syncJumpEntries(rec, nodeA, nodeB, levelA, levelB, speed) {
    const upA = nodeA.y <= nodeB.y;
    this._placeJumpEntries(rec, this._findJumpEntries(rec, nodeA, nodeB),
      upA ? nodeA : nodeB, upA ? levelA : levelB, speed);
  },

  /** The ledges _syncJumpEntries describes (at most one per side), without
   *  the link's own two nodes. */
  _findJumpEntries(rec, nodeA, nodeB) {
    const env = rec.env, cs = this.cellSize;
    const params = globalNavManager.getAgentParams(this.navKey);
    const reach = Math.max(this.maxJumpHeight || 0, params ? params.maxJumpHeight || 0 : 0) - cs / 4;
    const charH = this.characterHeight || cs;
    const entries = [];
    let low = null;
    try { low = this._platformDeck(rec, env.maxY); } catch (e) {}
    if (low && reach > cs * 0.75) {
      for (const side of ["left", "right"]) {
        const step = side === "left" ? -1 : 1;
        const gxStart = side === "left" ? this._toGX(low.left - 1) : this._toGX(low.right + 1);
        const gyFirst = this._toGY(low.top + cs * 0.75) - 1, gyLast = this._toGY(low.top + reach) - 1;
        let found = null;
        for (let gy = gyFirst; gy <= gyLast && !found; gy++) {
          const groundY = this._cellTop(gy + 1);
          const rise = groundY - low.top;
          if (rise <= cs * 0.75 || rise > reach) continue;
          const node = this._nodeBeside(gxStart, step, gy, 1);
          if (!node || node === nodeA || node === nodeB) continue;
          // The jump goes up beside the platform: clear air from the ledge
          // to a body height over the deck, also between it and the platform
          let clear = true;
          for (let gx = gxStart; clear; gx += step) {
            for (let cy = this._toGY(low.top - charH); cy < gy; cy++) {
              if (this.isCellBlocked(gx, cy)) { clear = false; break; }
            }
            if (gx === node.gx) break;
          }
          if (clear) found = { node, groundY, rise };
        }
        if (found) entries.push(found);
      }
    }
    return entries;
  },

  /** Creates or updates one jump-up link from ledge `e` to the ledge `top`
   *  (boarded with the platform at topLevel). Returns the portal's ID. */
  _placeJumpEntry(rec, portalId, e, top, topLevel, speed) {
    const env = rec.env;
    const lowPose = { x: env.maxY.x, y: env.maxY.y };
    const dist = Math.hypot(top.x - e.node.x, top.y - e.node.y);
    const cost = this._rideCost(dist / speed + (env.cycle > 0 ? env.cycle / 2 : 2)) + e.rise * (this.JUMP_COST || 1);
    const placed = this._placeRidePortal(portalId, e.node, top, cost, speed, {
      platUid: rec.uid,
      endA: lowPose,
      endB: { x: topLevel.x, y: topLevel.y },
      groundA: e.groundY,
      groundB: this._cellTop(top.gy + 1),
      cycle: env.cycle || 0,
      jumpUp: e.rise,
      hops: [false, this._needsHopAcross(top, this._platformDeck(rec, env.maxY))], // boarding is a jump of its own (jumpUp)
    });
    e.end = lowPose;
    if (placed.isNew) {
      this._log("Moving platform " + rec.uid + ": jump-up boarding link " + placed.portal.id + " from (" +
        e.node.gx + "," + e.node.gy + "), " + Math.round(e.rise) + "px below its lowest deck, to (" + top.gx + "," + top.gy + ")");
    }
    return placed.portal.id;
  },

  /** Places the jump-up links of a platform and drops the ones left over. */
  _placeJumpEntries(rec, entries, top, topLevel, speed) {
    const ids = rec.jumpPortalIds || (rec.jumpPortalIds = []);
    for (let i = 0; i < entries.length; i++) {
      ids[i] = this._placeJumpEntry(rec, ids[i] || 0, entries[i], top, topLevel, speed);
    }
    for (let i = entries.length; i < ids.length; i++) this._removeRidePortal(ids[i]);
    ids.length = entries.length;
    rec.jumpEntries = entries;
  },

  /** Links for platforms moving up and down that line up with only ONE ledge:
   *  a platform bobbing above the floor beside an upper ledge. The floor is
   *  never level with the deck, but a character can jump up onto it as it
   *  comes low, so the platform's own link (ridePortalId) is a jump-up entry
   *  from there to the ledge. Runs after the chains: a platform that is part
   *  of one belongs to the chain's link, and all its entries are extra links.
   *  rec.jumpLink marks platforms whose links are kept up here. */
  _syncJumpLinks(st) {
    const cs = this.cellSize;
    for (const rec of st.recs.values()) {
      const env = rec.env;
      if (!rec.dynamic || !env || !env.established || (rec.ridePortalId && !rec.jumpLink)) continue;
      const rangeY = env.maxY.y - env.minY.y;
      let entries = null, top = null, level = null;
      if (rangeY >= cs && rangeY > env.maxX.x - env.minX.x) {
        const hi = this._platformDeck(rec, env.minY), lo = this._platformDeck(rec, env.maxY);
        for (const side of ["left", "right"]) {
          for (const l of this._ledgesAlongTravel(hi, lo, side)) if (!top || l.groundY < top.groundY) top = l;
        }
        if (top) {
          level = { x: env.minY.x, y: env.minY.y + (top.groundY - hi.top) };
          if (!this._unrideableReason(env, false, level, level)) entries = this._findJumpEntries(rec, top.node, null);
        }
      }
      if (!entries || !entries.length) {
        if (rec.jumpLink) this._removeRideLink(rec);
        continue;
      }
      const speed = env.speed > 1 ? env.speed : 60;
      rec.jumpLink = true;
      rec.unrideable = false;
      let extra = entries;
      if (rec.chainPortalId) {
        this._removeRidePortal(rec.ridePortalId);
        rec.ridePortalId = 0;
      } else {
        rec.ridePortalId = this._placeJumpEntry(rec, rec.ridePortalId, entries[0], top.node, level, speed);
        extra = entries.slice(1); // the other side
      }
      this._placeJumpEntries(rec, extra, top.node, level, speed);
    }
  },

  /** Whether this character can jump up rise px onto a deck (never Walk
   *  Only; a single jump less a quarter tile of margin). */
  _canJumpUp(rise) {
    if (this.pathStrategy === "walk_only") return false;
    const h = this.platformProps.isDoubleJumpEnabled ? this.singleJumpHeight : this.maxJumpHeight;
    return rise <= h - this.cellSize / 4;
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
      if (!rec.dynamic || (rec.ridePortalId && !rec.jumpLink) || !env || !env.established) continue;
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

  /** Where a character stands on a platform's deck right now, offsetX from
   *  the deck's left edge (kept clear of the edges): x, and y at the same
   *  height above the surface as a ground waypoint (half a tile). Null when
   *  the platform is gone. */
  _deckSpot(rec, offsetX) {
    let deck;
    try { deck = this._platformDeck(rec, rec.inst.getBoundingBox()); } catch (e) { return null; }
    const halfW = (this.characterWidth || this.cellSize) / 2;
    const x = deck.right - deck.left > halfW * 2
      ? Math.min(deck.right - halfW, Math.max(deck.left + halfW, deck.left + offsetX))
      : (deck.left + deck.right) / 2;
    return { x, y: deck.top - this.cellSize / 2 };
  },

  /** A path step ending on a moving deck (a platform destination) stores the
   *  platform (ridePlan.deckUid) and the spot on it; this moves the step's
   *  x, y to that spot as the platform is now. Lazy: called when the path is
   *  read (waypoint expressions), at most once per tick per step, so paths
   *  nobody reads cost nothing. Returns the step. */
  _refreshDeckStep(wp) {
    const plan = wp && wp.ridePlan;
    if (!plan || plan.deckUid == null) return wp;
    const tick = this.instance.runtime.tickCount;
    if (plan.seenTick === tick) return wp;
    plan.seenTick = tick;
    const st = globalNavManager.movers.get(this.navKey);
    const rec = st && st.recs.get(plan.deckUid);
    const spot = rec ? this._deckSpot(rec, plan.offsetX) : null;
    if (spot) { wp.x = spot.x; wp.y = spot.y; }
    return wp;
  },

  /** A ride step that ends at a spot on the deck of platform rec, placed
   *  there (not at the clicked point, which may be above the deck). */
  _deckStep(portal, rec, plan) {
    plan.deckUid = rec.uid;
    const spot = this._deckSpot(rec, plan.offsetX);
    return this._refreshDeckStep(this._rideStep(portal, spot ? spot.x : rec.x, spot ? spot.y : rec.y, plan));
  },

  /** For a platform moving up and down: ledges beside it that its deck lines
   *  up with on the way, other than its link's two ends (floors a lift
   *  passes, a ledge above the floor, the floor a bobbing deck sinks to).
   *  Each with the platform position where the deck is level with it
   *  (board). Ledges where the deck passes too fast to step on are left
   *  out. The three nearest to (x, y), nearest first. */
  _sideBoardingLedges(rec, portal, x, y) {
    const env = rec.env;
    if (!env || !env.established || env.maxY.y - env.minY.y <= env.maxX.x - env.minX.x) return [];
    let hi, lo;
    try { hi = this._platformDeck(rec, env.minY); lo = this._platformDeck(rec, env.maxY); } catch (e) { return []; }
    const same = (n, px, py) => Math.abs(n.x - px) < 1 && Math.abs(n.y - py) < 1;
    const out = [];
    for (const side of ["left", "right"]) {
      for (const l of this._ledgesAlongTravel(hi, lo, side)) {
        const n = l.node;
        if (same(n, portal.entryX, portal.entryY) || same(n, portal.exitX, portal.exitY)) continue;
        const end = { x: env.minY.x, y: env.minY.y + (l.groundY - hi.top) };
        if (this._unrideableReason(env, false, end, end)) continue;
        const hop = this._needsHopAcross(n, hi); // same gap all along its travel
        if (hop && this.pathStrategy === "walk_only") continue;
        out.push({ node: n, d: this.distance(x, y, n.x, n.y), board: { x: n.x, ground: l.groundY, end, hop } });
      }
    }
    // Ledges below the deck's lowest point it can be jumped onto from
    // (not for the careful strategies: jumping onto a moving deck depends on
    // timing; they board where the deck lines up)
    if (rec.jumpEntries && this.pathStrategy !== "safest" && this.pathStrategy !== "simplest") {
      for (const e of rec.jumpEntries) {
        if (!this._canJumpUp(e.rise)) continue;
        out.push({ node: e.node, d: this.distance(x, y, e.node.x, e.node.y),
          board: { x: e.node.x, ground: e.groundY, end: e.end, jumpUp: e.rise } });
      }
    }
    out.sort((a, b) => a.d - b.d);
    return out.slice(0, 3);
  },

  /** Wait phase of a jump-up boarding: jumps when the deck is close beside
   *  the character and will be low enough at the top of the jump to land on
   *  it (its swing predicted with _deckShift from its measured speed). The
   *  wait phase keeps the character beside the platform's column, never
   *  under it. Returns true when it jumps. */
  _jumpUpBoard(rec, pbb, abb, m) {
    const pb = this.platformBehavior;
    if (!this._onFloor() || !m || !this._motionKnown(rec, m) || this.pathStrategy === "walk_only") return false;
    const cs = this.cellSize;
    const g = this.platformProps.gravity || 1500;
    const h = this.platformProps.isDoubleJumpEnabled ? this.singleJumpHeight : this.maxJumpHeight;
    const d = abb.bottom - pbb.top; // how far the deck is above the feet
    if (d <= cs * 0.25 || d > h * 3) return false;
    const right = (pbb.left + pbb.right) / 2 > this.instance.x;
    const gap = right ? pbb.left - abb.right : abb.left - pbb.right;
    if (gap > cs || gap < -2) return false; // right beside it, not under it
    // Fly the jump frame by frame against the deck's predicted swing. The
    // character cannot move sideways while its feet are below the deck top
    // (it is pressed against the platform's side), so it boards only if its
    // feet clear the deck top and then stay above it long enough to
    // accelerate over the edge (the gap plus a few pixels of overlap).
    // Checking only the deck's height at the top of the jump left jumps a few
    // pixels short of a deck that bottoms out just within reach.
    const vy = m.vy || 0;
    const head = this._headroom(abb.left + 1, abb.right - 1, abb.top, h);
    const now = this._jumpUpPlan(rec, d, vy, gap, 0, head);
    if (!now.ok) return false;
    // Jump at the best moment, not the first workable one (the first is
    // always the tightest): hold while jumping a couple of frames later
    // would clear the deck by more
    const later = this._jumpUpPlan(rec, d, vy, gap, 2 / 60, head);
    if (later.ok && later.peak > now.peak + 0.5) return false;
    pb.simulateControl("jump");
    this._log("Ride: jumping up onto the platform (" + Math.round(d) + "px up, clearing its top by " +
      Math.round(now.peak) + "px, over its edge after " + now.over.toFixed(2) + "s)");
    return true;
  },

  /** Flies a jump up onto a deck d px above the feet, launched delay
   *  seconds from now, frame by frame against the deck's predicted swing.
   *  Returns { ok, peak, over }: ok when the feet clear the deck top by 6px
   *  and stay above it long enough to accelerate over its edge (the gap plus
   *  a few pixels; the character cannot move sideways while pressed against
   *  the platform's side), peak = the most the feet clear it by, over = when
   *  they first do. Calibrated to the Platform behavior: the jump starts a
   *  frame after the key, and frame-stepped motion peaks about v0 * dt / 2
   *  below the formula height. The deck may run up to SLACK seconds early or
   *  late (the swing prediction is only as good as the measured speed, and a
   *  fast deck is tens of pixels off after a few frames of error). head: how
   *  far the character can rise before it bumps a ceiling. */
  _jumpUpPlan(rec, d, vy, gap, delay, head) {
    const g = this.platformProps.gravity || 1500;
    const h = this.platformProps.isDoubleJumpEnabled ? this.singleJumpHeight : this.maxJumpHeight;
    const dt = this.instance.dt > 0 ? this.instance.dt : 1 / 60;
    const v0 = Math.sqrt(2 * g * h);
    const k = Math.max(0.5, (h - (v0 * dt) / 2) / h); // frame-stepped apex
    const accel = this.platformProps.acceleration || 1500;
    const maxSpeed = this.platformProps.maxSpeed || 200;
    const needX = Math.max(0, gap) + 6;
    const SLACK = 0.08;
    const lag = delay + dt;
    // Near the ends of its swing the deck barely moves, so its measured
    // speed cannot tell whether it is about to rise or keep sinking: there,
    // plan for both (a wrong guess cost a whole jump: 37px of predicted
    // clearance, none in fact)
    const env = rec && rec.env;
    const amp = env && env.established ? (env.maxY.y - env.minY.y) / 2 : 0;
    const w = env && env.cycle > 0 ? (2 * Math.PI) / env.cycle : 0;
    const turning = amp > 0 && w > 0 && Math.abs(vy) < 0.4 * amp * w;
    // The swing's phase is worked out once per plan, not for every step
    const s1 = this._deckSwing(rec, vy), s2 = turning ? this._deckSwing(rec, this._otherWay(rec, vy, "y")) : null;
    const sink = (s, t) => Math.min(this._swingShift(s, Math.max(0, t - SLACK)),
      this._swingShift(s, t), this._swingShift(s, t + SLACK));
    const deckUp = (t) => d - (s2 ? Math.min(sink(s1, t), sink(s2, t)) : sink(s1, t));
    const tBump = head < k * h ? (v0 - Math.sqrt(v0 * v0 - (2 * g * head) / k)) / g : Infinity;
    const step = 1 / 60, tEnd = (2 * v0) / g;
    let over = -1, peak = -Infinity, ok = false;
    for (let t = step; t <= tEnd; t += step) {
      const up = t <= tBump ? k * (v0 * t - (g * t * t) / 2) : head - (g * (t - tBump) * (t - tBump)) / 2;
      const margin = up - deckUp(t + lag);
      if (margin > peak) peak = margin;
      if (ok) continue;
      if (over < 0) { if (margin >= 6) over = t; continue; }
      if (margin < 0) break; // back below the deck top before getting over it
      const tt = t - over;
      if (Math.min(0.5 * accel * tt * tt, maxSpeed * tt) >= needX) ok = true;
    }
    return { ok, peak, over };
  },

  /** Ends a jump-up boarding that is not working out and re-paths. A
   *  jump-up entry link is kept off for a while (_avoidPortal), so the new
   *  path takes another way; a destination ride boarding from below only
   *  re-paths (avoiding its link would block the whole platform). */
  _giveUpJumpUp(ride, reason) {
    const portal = this._getPortalsMap().get(ride.portalId);
    if (portal && portal.ride && portal.ride.jumpUp) this._avoidPortal(ride.portalId);
    this._abortRide(reason + ", trying another way");
  },

  /** Drop boarding (Shortest Distance only, the speedrunning strategy): the
   *  deck is below the ledge, close beside it, within a drop this character
   *  may take (No Falling never; the drop limit and Max Fall Distance), so
   *  it steps off onto the deck right away instead of waiting for the deck
   *  to line up with the ledge. Other strategies wait. */
  _canDropBoard(pbb, feet, gap) {
    if (this.pathStrategy !== "shortest") return false;
    const cs = this.cellSize;
    const drop = pbb.top - feet;
    if (drop <= cs * 0.5 || gap > cs * 0.75) return false;
    if (this.maxTraversalDrop >= 0 && drop > this.maxTraversalDrop) return false;
    return drop <= this.maxFallDistance;
  },

  /** Keeps this character off one ride link for AVOID_FLIGHT_TIME seconds
   *  (a jump-up boarding it kept missing). */
  _avoidPortal(portalId) {
    const now = this.instance.runtime.gameTime;
    if (!this._avoidPortals) this._avoidPortals = new Map();
    this._avoidPortals.set(portalId, now + AVOID_FLIGHT_TIME);
    this._avoidNow = now;
  },

  /** Whether this character avoids ride link portalId for now. */
  _portalAvoided(portalId) {
    const until = this._avoidPortals.get(portalId);
    return until !== undefined && until > this._avoidNow;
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
    // The three nearest platforms at most: each try is a reachability sweep
    // plus searches (a closest-point fallback runs often in chase loops)
    for (let i = 0; i < candidates.length && i < 3; i++) {
      const path = this._pathOntoPlatform(candidates[i].goal, startX, startY, null);
      if (path) return path;
    }
    return null;
  },

  /** The graph node at a world point, or null. */
  _nodeAtPoint(x, y) {
    const g = this.worldToGrid(x, y);
    return this.getNode(g.gx, g.gy);
  },

  /** Which of `nodes` this character can reach from (x, y): one flood of
   *  the moves it may make (_isEdgeAllowed, capped at Max Search Nodes),
   *  stopping as soon as all of them are found. Returns the Set of reached
   *  ones, or null when there is no start node to flood from (callers then
   *  search every candidate, as before). */
  _reachableAmong(x, y, nodes) {
    const start = this._nodeAtPoint(x, y);
    if (!start) return null;
    const want = new Set();
    for (const n of nodes) if (n) want.add(n);
    const found = new Set();
    if (want.has(start)) found.add(start);
    if (want.size === 0 || found.size === want.size) return found;
    this._floodGraph(start, (conn, from, to) => this._isEdgeAllowed(conn, from, to, false), (node) => {
      if (want.has(node)) found.add(node);
      return found.size === want.size;
    }, this.maxSearchNodes);
    return found;
  },

  /** How far (px) the feet of a character standing on a platform can be from
   *  its deck: a few pixels, or as far as it moved this tick when that is
   *  more (it may have moved after the character did, see _onFloor). */
  _deckSlack(rec) {
    return Math.max(4, (rec ? Math.abs(rec.stepY || 0) : 0) + 1.5);
  },

  /** For _onFloor: whether the character stands on a ride platform that moved
   *  up or down this tick, after the Platform behavior placed the character
   *  on it. Only asked while it neither rises nor falls. */
  _onShiftedDeck() {
    const st = globalNavManager.movers.get(this.navKey);
    if (!st || !this.platformBehavior.isEnabled) return false;
    let bb = null;
    const on = (rec) => {
      if (!rec || !rec.dynamic || !rec.stepY || !(rec.ridePortalId || rec.chainPortalId)) return false;
      try {
        if (!bb) bb = this.instance.getBoundingBox();
        const deck = this._platformDeck(rec, rec.inst.getBoundingBox());
        return Math.abs(bb.bottom - deck.top) <= Math.abs(rec.stepY) + 1.5 && bb.right > deck.left && bb.left < deck.right;
      } catch (e) { return false; }
    };
    if (this._ride && on(st.recs.get(this._ride.platUid))) return true;
    for (const rec of st.active) if (on(rec)) return true;
    return false;
  },

  /** Whether this character stands on a platform's deck right now. */
  _standingOnPlatform(rec) {
    let deck, bb;
    try {
      deck = this._platformDeck(rec, rec.inst.getBoundingBox());
      bb = this.instance.getBoundingBox();
    } catch (e) { return false; }
    const x = this.instance.x;
    return !!this.platformBehavior && this._onFloor() &&
      Math.abs(bb.bottom - deck.top) <= this._deckSlack(rec) && x >= deck.left && x <= deck.right;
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
    if (r.jumpUp && Math.min(fromStop, toStop) === 0) return true; // on or off at the ledge below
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
      return [this._hereWaypoint(), this._deckStep(portal, goal.rec, { towardB, legs, offsetX })];
    }
    let best = null, bestCost = Infinity;
    // One reachability sweep from the start first, so a full search only
    // runs toward boarding ledges that can be reached at all (a search for an
    // unreachable ledge explores everything it can, in both directions)
    const side = chain.length === 1 ? this._sideBoardingLedges(goal.rec, portal, startX, startY) : [];
    const nodeA = this._nodeAtPoint(portal.entryX, portal.entryY);
    const nodeB = this._nodeAtPoint(portal.exitX, portal.exitY);
    const reach = this._reachableAmong(startX, startY, [nodeA, nodeB].concat(side.map((c) => c.node)));
    for (const towardB of [true, false]) {
      // Boarded at ledge A when heading toward B, and the other way round
      if (this._planBlockedForWalkOnly(portal, towardB ? 0 : chain.length + 1, idx + 1)) continue;
      if (towardB && portal.ride.jumpUp && !this._canJumpUp(portal.ride.jumpUp)) continue;
      if (reach && !reach.has(towardB ? nodeA : nodeB)) continue;
      const path = this.findPath(startX, startY, towardB ? portal.entryX : portal.exitX, towardB ? portal.entryY : portal.exitY);
      if (!path) continue;
      const legs = towardB ? chain.slice(0, idx + 1) : chain.slice(idx).reverse();
      const cost = this._platformPathCost(path, legs.length);
      if (cost < bestCost) {
        bestCost = cost;
        best = { path, plan: { towardB, legs, offsetX } };
      }
    }
    // A single platform moving up and down can also be boarded from any
    // other ledge its deck lines up with (stairs or a ledge beside its
    // travel, the floor it sinks to). A candidate is searched only if it
    // could still beat the best so far (a path costs at least its straight
    // distance).
    if (chain.length === 1) {
      for (const c of side) {
        if (reach && !reach.has(c.node)) continue;
        if (c.d + this.cellSize * 8 >= bestCost) continue;
        const path = this.findPath(startX, startY, c.node.x, c.node.y);
        if (!path) continue;
        const cost = this._platformPathCost(path, 1);
        if (cost < bestCost) {
          bestCost = cost;
          best = { path, plan: { towardB: true, legs: chain.slice(), offsetX, board: c.board } };
        }
      }
    }
    if (!best) return null;
    best.step = this._deckStep(portal, goal.rec, best.plan);
    best.path.push(best.step);
    if (this.enableDebug) {
      const b = best.plan.board;
      const from = b ? ` from the ledge at (${this._toGX(b.x)},${this._toGY(b.ground) - 1}) as it lines up` : "";
      this._log(`Target is on moving platform ${goal.rec.uid}: riding ${best.plan.legs.length} platform(s) to it${from}`);
    }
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
      if (!towardB && portal.ride.jumpUp) { // off by dropping to the ledge below
        const limit = this.pathStrategy === "no_drop" ? Math.max(0, this.maxTraversalDrop) : this.maxTraversalDrop;
        if (portal.ride.jumpUp > this.maxFallDistance || (limit >= 0 && portal.ride.jumpUp > limit)) continue;
      }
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
      // Boarded at the link's ledge, or at another ledge the deck lines up
      // with (plan.board, see _sideBoardingLedges)
      boardEnd: plan && plan.board ? plan.board.end : (towardB ? r.endA : r.endB),
      boardGround: plan && plan.board ? plan.board.ground : (towardB ? r.groundA : r.groundB),
      boardX: plan && plan.board ? plan.board.x : (towardB ? portal.entryX : portal.exitX), // centre of the boarding ledge cell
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
      // Boarded by jumping up onto the deck from a ledge below its lowest
      // point (rise in px; 0 = stepped or hopped on as usual)
      jumpUp: plan && plan.board ? (plan.board.jumpUp || 0) : (towardB && r.jumpUp ? r.jumpUp : 0),
      towardB,
      // The deck never comes close enough to this ledge to walk onto it
      boardHop: plan && plan.board ? !!plan.board.hop : this._crossingNeedsHop(r, legs[0], !towardB),
      dropBoard: false,         // stepping off a higher ledge onto the deck (_canDropBoard)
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
    // Recent positions: one uneven frame can halve or double a speed taken
    // from a single frame's movement, so predictions use about 0.1s of them
    const seen = ride.platSeen || (ride.platSeen = []);
    seen.push({ x: cx, y: pbb.top, t: ride.t });
    while (seen.length > 2 && ride.t - seen[1].t >= PLATFORM_SPEED_WINDOW) seen.shift();
    const side = Math.sign(ride.boardEnd.x - ride.boardX) || (cx >= ride.boardX ? 1 : -1);
    const ledgeEdge = ride.boardX + side * cs / 2;
    const out = { side, ledgeEdge, closing: false, approaching: false, measured: false, vx: 0, vy: 0, steady: false, tReach: Infinity };
    if (!prev || !(dt > 0)) return out;
    const vx = (cx - prev.x) / dt, vy = (pbb.top - prev.y) / dt;
    if (Math.hypot(vx, vy) > ride.platSpeed * 4 + 50) { // a snap, not motion
      seen.splice(0, seen.length - 1);
      return out;
    }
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
    // How fast: the average. Which way: the last frame (exact, and an average
    // would notice a turn late)
    const over = ride.t - seen[0].t;
    const speed = (d, last) => (over > 0 && last !== 0 ? Math.sign(last) * Math.abs(d / over) : last);
    out.steady = over >= PLATFORM_SPEED_WINDOW; // measured for long enough to trust how fast
    out.vx = speed(cx - seen[0].x, vx);      // px/s, + = right
    out.vy = speed(pbb.top - seen[0].y, vy); // px/s, + = down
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
    if (!this._onFloor() || m.tReach === Infinity) return;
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

  /** Whether a platform's motion is known well enough to time a jump by it:
   *  one on the Sine behavior follows its settings, so two frames (which way
   *  it goes) do; any other must have been watched for a moment, because the
   *  first frames (and those after a hitch) can read half its real speed. */
  _motionKnown(rec, m) {
    return m.measured && (m.steady || !!(rec && rec.env && rec.env.sine));
  },

  /** How far (px, at most `height`) a body whose top is at bodyTop can rise
   *  before its head meets a solid tile above the columns x1 to x2. Jump-thru
   *  tiles and the space outside the map do not stop a jump (which is why
   *  this does not use isCellBlocked). */
  _headroom(x1, x2, bodyTop, height) {
    const map = this.obstacleMap;
    if (!map) return height;
    const gx1 = Math.max(0, this._toGX(Math.min(x1, x2)));
    const gx2 = Math.min(this.gridWidth - 1, this._toGX(Math.max(x1, x2)));
    const last = Math.max(0, this._toGY(bodyTop - height));
    for (let gy = Math.min(this.gridHeight - 1, this._toGY(bodyTop - 1)); gy >= last; gy--) {
      for (let gx = gx1; gx <= gx2; gx++) {
        if (map[gy * this.gridWidth + gx] === 1) return Math.max(0, Math.min(height, bodyTop - this._cellTop(gy + 1)));
      }
    }
    return height;
  },

  /** Seconds until a jump launched at v0 is back down at `rise` px above its
   *  start. With less headroom than its full height the head bumps the
   *  ceiling, the jump stops rising there and comes down sooner. -1 when it
   *  never gets that high. */
  _jumpAirTime(v0, g, headroom, rise) {
    const full = (v0 * v0) / (2 * g);
    const top = Math.min(full, headroom);
    if (rise > top) return -1;
    return (v0 - Math.sqrt(Math.max(0, v0 * v0 - 2 * g * top))) / g + Math.sqrt((2 * (top - rise)) / g);
  },

  /** Jumps onto a platform that is not at the ledge, when a jump from where
   *  the character stands lands on its deck: the deck is level with the
   *  ledge, and when a full jump comes down (flight time from the jump
   *  height and gravity) the deck's near edge is within the jump's reach.
   *  Where the deck will be then comes from its swing (_deckSwing).
   *  Works whichever way the platform moves (coming, leaving, or paused at
   *  its far end); one that would arrive before the jump lands is simply
   *  walked onto. Not for Walk Only (never jumps). Ground-Hugging walks
   *  whenever it can, so it only jumps where the deck never comes close
   *  enough to walk onto (ride.boardHop). Returns true when it jumped. */
  _jumpBoard(rec, m, pbb, abb) {
    if (this.pathStrategy === "walk_only") return false;
    if (this.pathStrategy === "simplest" && !(this._ride && this._ride.boardHop)) return false;
    const pb = this.platformBehavior;
    if (!this._onFloor() || !this._motionKnown(rec, m)) return false; // its speed must be known
    const cs = this.cellSize;
    if (Math.abs(pbb.top - abb.bottom) > cs * 0.25) return false; // deck not level with the ledge
    const toEdge = Math.max(0, m.side > 0 ? m.ledgeEdge - abb.right : abb.left - m.ledgeEdge);
    const halfW = (abb.right - abb.left) / 2;
    const gap = m.side > 0 ? pbb.left - m.ledgeEdge : m.ledgeEdge - pbb.right;
    if (gap <= halfW) return false; // near enough to step on
    const g = this.platformProps.gravity || 1500;
    const maxSpeed = this.platformProps.maxSpeed || 200;
    const height = this.platformProps.isDoubleJumpEnabled ? this.singleJumpHeight : this.maxJumpHeight;
    // One jump, up and back down; under a low ceiling it is a shorter one
    const v0 = Math.sqrt(2 * g * height);
    const front = m.side > 0 ? abb.right : abb.left;
    const head = this._headroom(m.side > 0 ? abb.left + 1 : abb.right - 1,
      front + m.side * Math.min(toEdge + gap, maxSpeed * (2 * v0) / g), abb.top, height);
    const flight = this._jumpAirTime(v0, g, head, 0);
    const reach = maxSpeed * flight * 0.8; // standstill launch, as the graph assumes
    const swing = this._deckSwing(rec, m.vx, "x");
    let shift = this._swingShift(swing, flight) * m.side;
    // Its way of moving is not known yet: count on a steady speed too
    if (swing.guess) shift = Math.max(shift, m.vx * m.side * flight);
    // Hardly moving (turning around, or about to): its next direction is not
    // certain, so count on the worse one
    if (Math.abs(m.vx) < TURNING_SPEED) shift = Math.max(shift, this._swingShift(this._deckSwing(rec, this._otherWay(rec, m.vx, "x"), "x"), flight) * m.side);
    const gapAtLanding = gap + shift;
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
   *   - jump: the ledge is within jump reach at its height (Ground-Hugging
   *     only where the gap can never be walked; a jump landing lower obeys the drop limit too).
   *  Never for Walk Only, and never onto a platform moving sideways (its
   *  edge moves during the flight: riders walk across when the decks meet).
   *  Sets ride.dismount (the alight phase then steers to
   *  the ledge) and returns true when it leaves. */
  _dismountEarly(ride, pbb, abb) {
    const strategy = this.pathStrategy;
    const pb = this.platformBehavior;
    if (strategy === "walk_only" || !this._onFloor() || ride.exitMoving) return false;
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
    // The careful strategies (Safest Route, Ground-Hugging) ride until the
    // deck lines up with the exit: no jumping off beyond a short hop over a
    // gap, and no dropping off more than a small step down
    const careful = strategy === "safest" || strategy === "simplest";
    const link = this._getPortalsMap().get(ride.portalId);
    // The ledge below a jump-up link is never closer than its rise
    const least = link && link.ride && link.ride.jumpUp && !ride.towardB ? link.ride.jumpUp + cs * 0.25 : 0;
    if (careful && drop > Math.max(cs, least)) return false;
    const dir = s > 0 ? "right" : "left";

    if (drop > cs * 0.5 && vy !== 0) drop = dropAt(Math.sqrt((2 * drop) / g)); // where it is on landing
    if (drop > cs * 0.5) {
      if (drop > this.maxFallDistance) return false;
      // Falling from the deck's edge: sideways drift while it falls
      const drift = maxSpeed * Math.sqrt((2 * drop) / g) * 0.8;
      if (gap + 4 - halfW > drift) return false;
      // Room to step off: the space beside the deck's edge must be clear at
      // body height, with a tile of headroom for a deck still rising (a
      // rider pressed against a ledge's underside is carried up onto it)
      const edge = s > 0 ? pbb.right : pbb.left;
      const bodyH = abb.bottom - abb.top;
      const gx1 = this._toGX(s > 0 ? edge + 1 : edge - halfW * 2), gx2 = this._toGX(s > 0 ? edge + halfW * 2 : edge - 1);
      const gy1 = this._toGY(pbb.top - bodyH - cs), gy2 = this._toGY(pbb.top - 1);
      for (let cgy = gy1; cgy <= gy2; cgy++) {
        for (let cgx = gx1; cgx <= gx2; cgx++) if (this.isCellBlocked(cgx, cgy)) return false;
      }
      ride.dismount = "drop";
      pb.simulateControl(dir);
      this._log("Ride: dropping off the platform to the exit (" + Math.round(drop) + "px down)");
      return true;
    }

    // Ground-Hugging jumps off only where the gap can never be walked
    if (strategy === "simplest") {
      if (!link || !this._crossingNeedsHop(link.ride, ride.platUid, ride.towardB)) return false;
    }
    const height = this.platformProps.isDoubleJumpEnabled ? this.singleJumpHeight : this.maxJumpHeight;
    const v0 = Math.sqrt(2 * g * height);
    // Ceiling above the way to the ledge (the ledge itself is not one)
    const head = this._headroom(s > 0 ? abb.left + 1 : abb.right - 1,
      s > 0 ? Math.max(abb.right, ledgeNear) - 1 : Math.min(abb.left, ledgeNear) + 1, abb.top, height);
    const landTime = (r) => Math.max(0, this._jumpAirTime(v0, g, head, r));
    let rise = -drop;                                    // > 0: the ledge is higher
    if (vy !== 0 && rise <= height) rise = -dropAt(landTime(rise)); // where it is on landing
    // Margin under the jump's full height: Shortest Distance (speedrunning)
    // goes as soon as the ledge is in reach with a quarter tile to spare
    if (rise > (strategy === "shortest" ? height - cs * 0.25 : height * 0.85) || rise > head - 4) return false;
    // The careful strategies jump off only for a short hop to something at
    // about the same height (a gap they cannot walk); otherwise they ride on
    if (careful && (Math.abs(rise) > cs * 0.5 || gap > cs * 2)) return false;
    const tLand = landTime(rise);
    const reach = maxSpeed * tLand * 0.8;                // standstill launch, as the graph assumes
    const travel = (ledgeNear - ax) * s + 4;             // body centre onto the ledge
    if (travel > reach) return false;
    // A ledge with open space under it: steering across before the feet are
    // above it would slip the body underneath. Jump straight up and steer
    // once above it (alight phase), if the time left above it is enough;
    // otherwise ride on until it is.
    let straightUp = false;
    if (rise > 0 && !ride.exitRec && this._openUnderLedge(ledgeNear, s, ride.exitGround, abb.top)) {
      const top = Math.sqrt(Math.max(0, 2 * g * (height - rise)));
      const lead = travel - 4 - halfW;                   // body's front edge to the ledge
      if (lead < (maxSpeed * (v0 - top)) / g) {
        const above = tLand - (v0 - top) / g;
        const accel = this.platformProps.acceleration || 1500;
        const tMax = maxSpeed / accel;
        const across = above <= tMax ? 0.5 * accel * above * above : maxSpeed * (above - tMax / 2);
        if (travel > across * 0.8) return false;
        straightUp = true;
      }
    }
    ride.dismount = "jump";
    ride.straightUp = straightUp;
    if (!straightUp) pb.simulateControl(dir);
    pb.simulateControl("jump");
    this._log("Ride: jumping off the platform to the exit (" + Math.round(Math.max(0, gap)) + "px across, " + Math.round(rise) + "px up)");
    return true;
  },

  /** Whether a body whose top is at bodyTop could slip under a higher ledge:
   *  true when any cell of the ledge's near column, from its surface down to
   *  the body's top, is open. A solid wall below the ledge is safe to jump
   *  against. */
  _openUnderLedge(ledgeNear, side, ledgeTop, bodyTop) {
    const gx = this._toGX(ledgeNear + side);
    const last = this._toGY(bodyTop);
    for (let gy = this._toGY(ledgeTop + 1); gy <= last; gy++) {
      if (!this.isCellBlocked(gx, gy)) return true;
    }
    return false;
  },

  /** How far a platform moving up and down will have moved (px, + = down)
   *  in t seconds, given its current vertical speed vy. Uses its swing (the
   *  travel range and cycle it was measured or read with): a Sine speeds up
   *  and slows down, so a straight-line guess drifts by tens of pixels over
   *  a jump. Falls back to the straight line without a known swing. */
  _deckShift(rec, vy, t) {
    return this._swingShift(this._deckSwing(rec, vy), t);
  },

  /** The swing behind _deckShift, worked out once (amplitude, angular speed,
   *  offset from the middle and phase), so a caller asking for many times
   *  (the jump-up flight plan) does the trigonometry setup once. v is the
   *  current speed on `axis` ("y", + = down; "x", + = right). Without a known
   *  swing along that axis: the straight line at v.
   *  A platform on the Sine behavior follows its settings exactly, so there
   *  only the direction of v counts, not how well it was measured. Any other
   *  is expected to do what it did on its last trip (its trace); until a trip
   *  has been seen, it is taken for a sine wave (guess: true). v 0: it stands
   *  still (paused); _otherWay gives the way it will leave. */
  _deckSwing(rec, v, axis = "y") {
    const env = rec && rec.env;
    if (!env || !env.established || !(env.cycle > 0)) return { amp: 0, v };
    const lo = axis === "x" ? env.minX.x : env.minY.y, hi = axis === "x" ? env.maxX.x : env.maxY.y;
    const across = axis === "x" ? env.maxY.y - env.minY.y : env.maxX.x - env.minX.x;
    const amp = (hi - lo) / 2;
    if (!(amp > 1) || amp < across / 2) return { amp: 0, v }; // it moves along the other axis
    let pos;
    try { pos = rec.inst[axis]; } catch (e) { return { amp: 0, v }; }
    const w = (2 * Math.PI) / env.cycle;
    const off = Math.max(-amp, Math.min(amp, pos - (lo + hi) / 2));
    if (!env.sine) {
      if (v === 0) return { amp: 0, v };
      const seen = this._traceMatch(env, axis, pos, v);
      if (seen >= 0) return { trace: env.trace, axis, seen, pos, cycle: env.cycle };
    }
    const wave = env.sine ? env.sine.wave : "";
    // Triangle: a steady speed, turning around at the ends
    if (wave === "triangle") return { amp, off, v: (4 * amp) / env.cycle, at: v < 0 ? 3 * amp - off : off + amp, line: true };
    // Phase from where it is and which way it is going (off = A sin p, v = A w cos p)
    const share = off / amp;
    const speed = wave === "sine" ? Math.sign(v) * Math.sqrt(1 - share * share) : v / (amp * w);
    return { amp, w, off, phase: Math.atan2(share, speed), v, guess: !env.sine };
  },

  /** The opposite of speed v; for a platform standing still, a hint of speed
   *  away from the end of its travel it stands at. */
  _otherWay(rec, v, axis) {
    if (v !== 0) return -v;
    const env = rec && rec.env;
    if (!env) return 0;
    const mid = axis === "x" ? (env.minX.x + env.maxX.x) / 2 : (env.minY.y + env.maxY.y) / 2;
    return (axis === "x" ? rec.x : rec.y) > mid ? -0.01 : 0.01;
  },

  /** How far a swing (from _deckSwing) has moved after t seconds. */
  _swingShift(s, t) {
    if (s.trace) return this._traceAt(s.trace, s.axis, s.seen + (t % s.cycle)) - s.pos;
    if (s.line) { // out and back over 4 amplitudes
      const at = (s.at + s.v * t) % (4 * s.amp);
      return (at <= 2 * s.amp ? at - s.amp : 3 * s.amp - at) - s.off;
    }
    return s.amp ? s.amp * Math.sin(s.phase + s.w * t) - s.off : s.v * t;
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
    const onFloor = this._onFloor();
    const onPlat = onFloor && Math.abs(feet - pbb.top) <= this._deckSlack(st ? st.recs.get(ride.platUid) : null) && ax >= pbb.left && ax <= pbb.right;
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
    // The careful strategies (Safest Route, Ground-Hugging) give a deck that
    // is a few pixels off the ledge half a second to come level before they
    // hop the step (a rising or sinking deck usually gets there); one that
    // stopped short still gets the hop after that
    const careful = this.pathStrategy === "safest" || this.pathStrategy === "simplest";
    const hopNow = () => !careful || ride.phaseT > 0.5;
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
        // A deck above the character's head comes down onto the ledge (a
        // platform bobbing into the floor, a lift coming down): wait beside
        // its column, never under it. Step back out if under it already, and
        // walk to the ledge edge only as far as the column.
        if (pbb.top < abb.top) {
          if (onFloor && abb.right > pbb.left + 2 && abb.left < pbb.right - 2) {
            pb.simulateControl(m.side > 0 ? "left" : "right");
            return;
          }
          m.ledgeEdge = m.side > 0 ? Math.min(m.ledgeEdge, pbb.left) : Math.max(m.ledgeEdge, pbb.right);
        }
        const reachable = Math.abs(pbb.top - feet) <= cs * 0.5 && gapTo() <= cs * 0.75;
        if (!(reachable && (nearEnd(ride.boardEnd) || gapTo() <= 2 || m.closing))) {
          if (ride.jumpUp) {
            const prec = st ? st.recs.get(ride.platUid) : null;
            if (this._jumpUpBoard(prec, pbb, abb, m)) {
              ride.jumpUpLaunch = feet; // for the miss log: how high it really rose
              ride.jumpUpTop = feet;
              ride.jumped = true;
              setPhase("board");
              return;
            }
            // A cycle and a half without a moment it can make: take another way
            const cycle = prec && prec.env && prec.env.cycle > 0 ? prec.env.cycle : 4;
            if (ride.phaseT > cycle * 1.5 + 1) {
              this._giveUpJumpUp(ride, "found no moment to jump up onto the platform");
              return;
            }
          }
          if (this._jumpBoard(st ? st.recs.get(ride.platUid) : null, m, pbb, abb)) {
            ride.jumped = true;
            setPhase("board");
            return;
          }
          if (this._canDropBoard(pbb, feet, gapTo())) {
            ride.dropBoard = true;
            this._log("Ride: stepping off the ledge onto the platform below (" + Math.round(pbb.top - feet) + "px down)");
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
          // Stepping off onto a deck below: keep walking off the edge while it
          // is still there to land on
          if (!reachable && ride.dropBoard) {
            if (this._canDropBoard(pbb, feet, gapTo())) { walkToward(platCX); return; }
            ride.dropBoard = false;
          }
          if (!reachable) {
            // Out of reach (it pulled away): stop pressing at once (the
            // character may arrive at full speed now), back to waiting soon.
            if (ride.phaseT > 0.1) {
              // A jump up onto the deck that fell back: twice, and this
              // character takes another way for a while
              if (ride.jumpUp && ride.jumped) {
                ride.jumped = false;
                ride.jumpUpMisses = (ride.jumpUpMisses || 0) + 1;
                const best = ride.jumpUpBest;
                ride.jumpUpBest = undefined;
                // How high the jump really rose, against the planned height:
                // far short means something stopped it (a ceiling, the deck)
                const g = this.platformProps.gravity || 1500;
                const hJ = this.platformProps.isDoubleJumpEnabled ? this.singleJumpHeight : this.maxJumpHeight;
                const v0 = Math.sqrt(2 * g * hJ);
                const planned = hJ - (v0 * (this.instance.dt || 1 / 60)) / 2;
                const rose = ride.jumpUpLaunch !== undefined && ride.jumpUpTop !== undefined ? ride.jumpUpLaunch - ride.jumpUpTop : NaN;
                ride.jumpUpLaunch = ride.jumpUpTop = undefined;
                this._log("Ride: the jump up fell back (feet got " + (best === undefined ? "?" : Math.round(Math.abs(best)) +
                  (best >= 0 ? "px above" : "px short of")) + " the deck top; rose " + (Number.isFinite(rose) ? Math.round(rose) : "?") +
                  "px of a planned " + Math.round(planned) + "px; miss " + ride.jumpUpMisses + " of 2)");
                if (ride.jumpUpMisses >= 2) {
                  this._giveUpJumpUp(ride, "missed jumping up onto the platform twice");
                  return;
                }
              }
              setPhase("wait");
            }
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
          if (canHop && (gap > halfW || (pbb.top < feet - 4 && hopNow()))) pb.simulateControl("jump");
        } else {
          // Steer onto the deck (jumping up onto one: only once the feet are
          // above it or nothing is under its edge, never into the space
          // under it)
          if (!ride.jumpUp || feet <= pbb.top + 2 || pbb.bottom >= feet - 2) walkToward(platCX);
          // How high above the deck top the feet got (for the miss log)
          if (ride.jumpUp && ride.jumped) {
            const above = pbb.top - feet;
            if (ride.jumpUpBest === undefined || above > ride.jumpUpBest) ride.jumpUpBest = above;
            if (ride.jumpUpTop === undefined || feet < ride.jumpUpTop) ride.jumpUpTop = feet;
          }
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
            // The path ends where the character stands now (on the deck,
            // moving with it: _refreshDeckStep)
            const plan = ride.waypoint.ridePlan;
            if (plan && plan.deckUid != null) plan.offsetX = ax - pbb.left;
            ride.waypoint.x = ax;
            ride.waypoint.y = pbb.top - cs / 2;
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
        } else if (onFloor && ride.dismount && ride.exitGround - feet > cs * 0.5 &&
                   (abb.right <= pbb.left || abb.left >= pbb.right)) {
          // Standing on other ground above the exit (carried up by the deck
          // onto a ledge before it could get off): end the ride, re-path from here
          this._abortRide("ended up on a ledge above the exit");
          return;
        } else if (onFloor && !overPlat && Math.abs(ax - ride.exitX) <= cs * 0.4 &&
                   Math.abs(feet - ride.exitGround) <= cs * 0.5) {
          // At the exit: its height too, not just its x (a ledge right above
          // the exit has the same x)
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
        // Jumping straight up past an overhanging ledge: steer once above it
        const under = ride.dismount === "jump" && ride.straightUp && !onFloor && feet > ride.exitGround;
        if (!under && Math.abs(ax - ride.exitX) > cs * 0.15) pb.simulateControl(dir);
        if (canHop && onFloor && ride.exitGround < feet - 4 && pb.isByWall(dir) && hopNow()) {
          if (!ride.hopLogged) {
            ride.hopLogged = true;
            this._log("Ride: hopping up the step onto the exit (" + Math.round(feet - ride.exitGround) + "px up)");
          }
          pb.simulateControl("jump");
        }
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
