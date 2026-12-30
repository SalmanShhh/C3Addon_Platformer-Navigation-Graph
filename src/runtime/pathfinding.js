import { globalNavManager, BinaryHeap } from "./navigationManager.js";

// Pathfinding: bidirectional A*, path validation/combination/smoothing, the
// FindPath ACE entry points, and path data expressions.
// Mixed into the instance class prototype — `this` is the behavior instance.
export default {
  /** Runs bidirectional A* (forward + reverse) and returns the best combined path between two world positions. */
  findPath(startX, startY, goalX, goalY) {
    let startGrid = this.worldToGrid(startX, startY);
    let goalGrid = this.worldToGrid(goalX, goalY);

    if (this.enableDebug) this._log(`Finding path from (${startGrid.gx},${startGrid.gy}) to (${goalGrid.gx},${goalGrid.gy})`);

    let startNode = this.getNode(startGrid.gx, startGrid.gy);
    let goalNode = this.getNode(goalGrid.gx, goalGrid.gy);

    // Snap to closest adjacent node if one is nearer (handles ledge-edge positions)
    if (startNode) {
      let bestDist = this.distance(startX, startY, startNode.x, startNode.y);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          if (dx === 0 && dy === 0) continue;
          const adj = this.getNode(startGrid.gx + dx, startGrid.gy + dy);
          if (adj) {
            const adjDist = this.distance(startX, startY, adj.x, adj.y);
            if (adjDist < bestDist) {
              startNode = adj;
              startGrid = { gx: adj.gx, gy: adj.gy };
              bestDist = adjDist;
            }
          }
        }
      }
    }

    // Auto-correct to nearest ground node if exact position isn't on a node
    if (!startNode) {
      const corrected = this._correctToGround(startX, startY);
      startGrid = this.worldToGrid(corrected.x, corrected.y);
      startNode = this.getNode(startGrid.gx, startGrid.gy);
    }
    if (!goalNode) {
      const corrected = this._correctToGround(goalX, goalY);
      goalGrid = this.worldToGrid(corrected.x, corrected.y);
      goalNode = this.getNode(goalGrid.gx, goalGrid.gy);
    }

    if (!startNode || !goalNode) {
      if (!startNode) {
        this.lastPathFailReason = "no_start_node";
        this._warn(`Start node not found at grid (${startGrid.gx},${startGrid.gy}) even after ground correction`);
      } else {
        this.lastPathFailReason = "no_goal_node";
        this._warn(`Goal node not found at grid (${goalGrid.gx},${goalGrid.gy}) even after ground correction`);
      }
      return null;
    }

    // Crowd arrivals: if another living agent already claimed this goal node,
    // retarget to the nearest unclaimed node so arrivals tile onto neighboring
    // cells instead of stacking on one pixel. The claim itself is made when a
    // path is actually found (aceFindPath success).
    if (this.crowdArrivals) {
      const spread = this._resolveUnclaimedGoal(goalNode);
      if (spread !== goalNode) {
        if (this.enableDebug) this._log(`Crowd arrivals: goal (${goalNode.gx},${goalNode.gy}) is claimed — retargeting to (${spread.gx},${spread.gy})`);
        goalNode = spread;
        goalGrid = { gx: spread.gx, gy: spread.gy };
      }
    }

    // Early exit: same floor and a plain walk between (no gap, wall or hazard)
    if (Math.abs(startGrid.gy - goalGrid.gy) <= 1) {
      if (this._isPlainWalk(startGrid.gy, startGrid.gx, goalGrid.gx)) {
        const action = goalGrid.gx > startGrid.gx ? "walk_right" : "walk_left";
        if (this.enableDebug) this._log(`Early exit: direct walk ${action}`);
        return [
          { x: startNode.x, y: startNode.y, node: startNode, action: "start", requiresDoubleJump: false, requiresMomentum: false, peakHeight: 0 },
          { x: goalNode.x, y: goalNode.y, node: goalNode, action, requiresDoubleJump: false, requiresMomentum: false, peakHeight: 0 }
        ];
      }
      this._log("Same floor, but a gap, wall or hazard is in the way: searching");
    }

    if (this.enableDebug) {
      this._log(`Start node (${startNode.gx},${startNode.gy}): ${this._fmtConnections(startNode)}`);
      this._log(`Goal node (${goalNode.gx},${goalNode.gy}): ${this._fmtConnections(goalNode)}`);
    }

    // Try forward path (start → goal)
    this._lastAStarFailDetail = "";
    const forwardPath = this._runAStar(startNode, goalNode);
    const forwardFailDetail = this._lastAStarFailDetail;

    // Try reverse path (goal → start), then reverse it for a start → goal path
    this._lastAStarFailDetail = "";
    const reversePath = this._runAStar(goalNode, startNode, true);
    const reverseFailDetail = this._lastAStarFailDetail;
    let reversedPath = null;
    if (reversePath) {
      reversedPath = this._reversePathDirection(reversePath);
    }

    // Validate paths — reject any with broken connections
    const validForward = this._validatePath(forwardPath);
    const validReversed = this._validatePath(reversedPath);

    if (this.enableDebug) if (!validForward && forwardPath) this._log(`Forward path REJECTED by validation`);
    if (this.enableDebug) if (!validReversed && reversedPath) this._log(`Reversed path REJECTED by validation`);
    if (this.enableDebug) if (!validForward && !forwardPath) this._log(`Forward A* found no path: ${forwardFailDetail}`);
    if (this.enableDebug) if (!validReversed && !reversePath) this._log(`Reverse A* found no path: ${reverseFailDetail}`);

    // Combine forward and reverse paths for the best result
    let bestPath = null;
    if (validForward && validReversed) {
      bestPath = this._combinePaths(validForward, validReversed);
    } else if (validForward) {
      if (this.enableDebug) this._log(`Using forward path only (no valid reverse)\n  Path: ${this._fmtPath(validForward)}`);
      bestPath = validForward;
    } else if (validReversed) {
      if (this.enableDebug) this._log(`Using reversed path only (no valid forward)\n  Path: ${this._fmtPath(validReversed)}`);
      bestPath = validReversed;
    }

    // Validate the final combined path too
    bestPath = this._validatePath(bestPath);

    if (bestPath) {
      if (this.smoothPaths && bestPath.length > 2) {
        return this._smoothPath(bestPath);
      }
      return bestPath;
    }

    // Build informative fail reason
    const startConns = startNode.connections.length + startNode.portalConnections.length;
    const goalConns = goalNode.connections.length + goalNode.portalConnections.length;

    if (startConns === 0 && goalConns === 0) {
      this.lastPathFailReason = "both_isolated";
      this._warn(`No path: both start (${startGrid.gx},${startGrid.gy}) and goal (${goalGrid.gx},${goalGrid.gy}) have 0 connections`);
    } else if (startConns === 0) {
      this.lastPathFailReason = "start_isolated";
      this._warn(`No path: start node (${startGrid.gx},${startGrid.gy}) has 0 connections`);
    } else if (goalConns === 0) {
      this.lastPathFailReason = "goal_isolated";
      this._warn(`No path: goal node (${goalGrid.gx},${goalGrid.gy}) has 0 connections`);
    } else {
      this.lastPathFailReason = "no_path";
      this._warn(`No path found. Forward: ${forwardFailDetail || "failed"}. Reverse: ${reverseFailDetail || "failed"}`);
    }
    return null;
  },

  /** Gives a node fresh A* fields the first time a search touches it. Nodes
   *  keep their fields from earlier searches; one whose searchId is not the
   *  current search's counts as unvisited. This replaces wiping every node of
   *  the graph before each search (two per Find path), so a search costs
   *  what it explores, not the size of the map. */
  _touchSearchNode(node, searchId) {
    if (node.searchId === searchId) return;
    node.searchId = searchId;
    node.gScore = Infinity;
    node.hScore = Infinity;
    node.fScore = Infinity;
    node.parent = null;
    node.parentAction = null;
    node.parentPortalId = null;
    node.parentSpeed = null;
    node.parentPeakHeight = 0;
    node.parentRequiresDoubleJump = false;
    node.parentRequiresMomentum = false;
  },

  /** Runs A* search from startNode to goalNode; returns the reconstructed path or null if unreachable. */
  _runAStar(startNode, goalNode, isReverse) {
    const searchId = ++globalNavManager.searchCounter;
    this._touchSearchNode(startNode, searchId);
    startNode.gScore = 0;
    startNode.hScore = this.distance(
      startNode.x,
      startNode.y,
      goalNode.x,
      goalNode.y
    );
    startNode.fScore = startNode.hScore;

    const openSet = new BinaryHeap();
    openSet.push(startNode);
    const closedSet = new Set();

    let nodesExplored = 0;

    const agentGrid = this.multiAgentAvoidance
      ? globalNavManager.getAgentGrid(this.navKey, this.cellSize, this.instance.runtime) : null;
    const movers = globalNavManager.movers.get(this.navKey);
    const flightZones = movers && movers.costZones && movers.costZones.length ? movers.costZones : null;
    const flightCheck = !!flightZones;
    // One box around every danger area: most airborne edges miss it and skip
    // the per-area loop (_flightDangerFactor)
    const flightUnion = flightZones ? this._zonesUnion(flightZones) : null;
    // Per-search snapshots _isEdgeAllowed reads: expired avoided jumps
    // pruned, and whether this character's jumps need checking
    this._pruneAvoids();
    this._jumpCheckNeeded();

    while (openSet.size > 0) {
      if (nodesExplored >= this.maxSearchNodes) {
        this._lastAStarFailDetail = `search_exhausted (explored ${nodesExplored}/${this.maxSearchNodes} nodes)`;
        return null;
      }

      const current = openSet.pop();
      nodesExplored++;

      if (current === goalNode) {
        return this._reconstructPath(goalNode);
      }

      closedSet.add(current);

      // The node's walk / jump / fall connections, then its portals: two
      // plain loops, so no array is built for each node the search expands
      for (let li = 0; li < 2; li++) {
      const list = li === 0 ? current.connections : current.portalConnections;
      for (let ci = 0; ci < list.length; ci++) {
        const conn = list[ci];
        const neighbor = conn.target;
        if (closedSet.has(neighbor)) continue;
        this._touchSearchNode(neighbor, searchId);

        // Per-character traversal rules (double jump, descent limit, Walk
        // Only): shared with the Nearest fallback and reversed-path mapping.
        if (!this._isEdgeAllowed(conn, current, neighbor, isReverse)) continue;

        let hazardMultiplier = conn.ignoreHazards ? 1.0 : neighbor.hazardMultiplier || 1.0;
        // A jump or fall through a moving obstacle's sweep costs like
        // walking through it (the landing tile alone may be clear)
        if (flightCheck && conn.action !== "walk_left" && conn.action !== "walk_right" && !conn.portalId) {
          const f = this._flightDangerFactor(current.x, current.y, neighbor.x, neighbor.y,
            this._flightRise(conn.action, conn.peakHeight), flightZones, flightUnion);
          if (f > hazardMultiplier) hazardMultiplier = f;
        }

        // Crowd cost of the node: the same for every connection that leads to
        // it, so it is worked out once per search. Never kept longer: when many
        // characters are sent in one tick, each search must see the paths the
        // searches before it just found.
        let agentAvoidanceCost = 1.0;
        if (agentGrid) {
          if (neighbor.crowdSearch !== searchId) {
            neighbor.crowdSearch = searchId;
            neighbor.crowdCost = agentGrid.crowdCost(neighbor.x, neighbor.y, this.cellSize * 2);
          }
          agentAvoidanceCost = neighbor.crowdCost;
        }

        const tentativeG =
          current.gScore +
          this._edgeBaseCost(conn, current, neighbor, isReverse) * hazardMultiplier * agentAvoidanceCost *
            this._strategyEdgeFactor(
              conn.action, conn.target.y - current.y, conn.cost, conn.requiresMomentum
            ) +
          this._strategyEdgePenalty(conn.action);

        if (tentativeG < neighbor.gScore) {
          // Diagnostic: log every update to the goal node
          if (neighbor === goalNode) {
            if (this.enableDebug) this._log(`  A* goal update: from (${current.gx},${current.gy}) action=${conn.action} cost=${conn.cost.toFixed(1)} tentativeG=${tentativeG.toFixed(1)} (prev gScore=${neighbor.gScore === Infinity ? "Inf" : neighbor.gScore.toFixed(1)} action=${neighbor.parentAction || "none"})`);
          }
          neighbor.parent = current;
          neighbor.parentAction = conn.action;
          neighbor.parentPortalId = conn.portalId || null;
          neighbor.parentSpeed = conn.speed || 0;
          neighbor.parentPeakHeight = conn.peakHeight || 0;
          neighbor.parentRequiresDoubleJump = conn.requiresDoubleJump || false;
          neighbor.parentRequiresMomentum = conn.requiresMomentum || false;
          neighbor.gScore = tentativeG;
          neighbor.hScore = this.distance(
            neighbor.x,
            neighbor.y,
            goalNode.x,
            goalNode.y
          );
          neighbor.fScore = neighbor.gScore + neighbor.hScore;

          if (!openSet.contains(neighbor)) {
            openSet.push(neighbor);
          } else {
            openSet.update(neighbor);
          }
        }
      }
      }
    }

    const startConns = startNode.connections.length + startNode.portalConnections.length;
    if (startConns === 0) {
      this._lastAStarFailDetail = `start_isolated (node at ${startNode.gx},${startNode.gy} has 0 connections)`;
    } else {
      this._lastAStarFailDetail = `goal_unreachable (explored ${nodesExplored} nodes, goal at ${goalNode.gx},${goalNode.gy})`;
    }
    return null;
  },

  /** Reverses an A* path (goal→start becomes start→goal) and fixes each waypoint's action using actual graph connections. */
  _reversePathDirection(path) {
    // The path was found goal→start, so waypoints are [goal, ..., start].
    // Reverse order to get [start, ..., goal].
    const reversed = [];
    for (let i = path.length - 1; i >= 0; i--) {
      reversed.push({
        node: path[i].node,
        x: path[i].x,
        y: path[i].y,
        action: "start",
        portalId: null,
        speed: 0,
        requiresDoubleJump: false,
      });
    }
    // Fix actions: each waypoint needs the action to reach the NEXT waypoint
    // Look up actual connections between consecutive nodes in the forward direction
    for (let i = 0; i < reversed.length - 1; i++) {
      const fromNode = reversed[i].node;
      const toNode = reversed[i + 1].node;
      // allowedOnly: the cheapest parallel edge may be one this character's
      // rules forbid (e.g. a fall beside a slope walk under Walk Only)
      const conn = this._findConnectionBetween(fromNode, toNode, null, true);
      if (!conn) {
        return null;
      }
      reversed[i + 1] = this._withConnection(reversed[i + 1], conn);
    }
    reversed[0].action = "start";
    return reversed;
  },

  /** Whether a character can simply walk along row gy between two columns:
   *  ground (or a walkable slope) under every cell, nothing blocking, and no
   *  hazard cost. Shared by findPath's same-floor shortcut and the executor's
   *  jump-to-walk shortcut, so neither can turn a jump the search chose to
   *  clear a hazard into a walk through it. */
  _isPlainWalk(gy, gxA, gxB) {
    const lo = Math.min(gxA, gxB), hi = Math.max(gxA, gxB);
    if (lo < 0 || hi >= this.gridWidth || gy < 0 || gy >= this.gridHeight) return false;
    for (let gx = lo; gx <= hi; gx++) {
      if (!this._isGroundAt(gx, gy + 1) && !this._isSlopeWalkable(gx, gy)) return false;
      const cell = this.obstacleMap[gy * this.gridWidth + gx];
      if (cell === 1 || cell === 3) return false;
      const node = this.getNode(gx, gy);
      if (node && node.hazardMultiplier > 1) return false;
    }
    return true;
  },

  /** A copy of a waypoint relabelled with the connection that actually
   *  reaches it. A copy, never an edit: candidate paths share waypoint
   *  objects, and relabelling one in place silently changed the others (a
   *  jump over spikes became a walk in the forward path). */
  _withConnection(wp, conn) {
    return {
      ...wp,
      action: conn.action,
      portalId: conn.portalId || null,
      speed: conn.speed || 0,
      peakHeight: conn.peakHeight || 0,
      requiresDoubleJump: conn.requiresDoubleJump || false,
      requiresMomentum: conn.requiresMomentum || false,
    };
  },

  /** Validate that every consecutive waypoint pair has a valid graph connection.
   * Returns the path if valid, or null if any segment is unreachable. */
  _validatePath(path) {
    if (!path || path.length < 2) return path;
    for (let i = 0; i < path.length - 1; i++) {
      const fromNode = path[i].node;
      const toNode = path[i + 1].node;
      if (!fromNode || !toNode) continue; // start/end may not have nodes
      if (fromNode === toNode) continue;
      // Try to find the connection matching the path's action first; fall back to cheapest
      const conn = this._findConnectionBetween(fromNode, toNode, path[i + 1].action);
      if (!conn) {
        this._log(`Path validation failed: no connection between (${fromNode.gx},${fromNode.gy}) and (${toNode.gx},${toNode.gy}) at waypoint ${i}`);
        return null;
      }
      // Fix action only if the path's action doesn't exist for this edge
      // (can happen when _combinePaths merges at a common node)
      if (path[i + 1].action !== conn.action) path[i + 1] = this._withConnection(path[i + 1], conn);
    }
    return path;
  },

  /** Returns the best graph connection from one node to another, or null.
   *  If preferredAction is given, returns that action's connection if it exists;
   *  otherwise returns the cheapest connection to the target. */
  _findConnectionBetween(fromNode, toNode, preferredAction, allowedOnly) {
    const allConnections = [
      ...fromNode.connections,
      ...fromNode.portalConnections,
    ];
    let best = null;
    for (const conn of allConnections) {
      if (conn.target !== toNode) continue;
      if (allowedOnly && !this._isEdgeAllowed(conn, fromNode, toNode, false)) continue;
      if (preferredAction && conn.action === preferredAction) return conn;
      if (!best || conn.cost < best.cost) best = conn;
    }
    return best;
  },

  /** Per-character traversal rules for one FORWARD connection from -> to (the
   *  graph is shared, so rules that differ per character are applied at
   *  search time). isReverse: the caller is the reverse (goal->start) A*,
   *  whose traversal-frame climbs become forward-frame DESCENTS once
   *  _reversePathDirection maps segments to real forward connections, so the
   *  drop is measured in the forward frame either way. */
  _isEdgeAllowed(conn, from, to, isReverse) {
    // A jump the graph's builder needs a double jump for: a character without
    // one uses it only if its own single jump is strong enough (_jumpFits,
    // below). Reverse searches skip these; the real forward jump is checked
    // when the path is mapped back.
    const doubleOnly = conn.requiresDoubleJump && !this.platformProps.isDoubleJumpEnabled;
    if (doubleOnly && (isReverse || !this._jumpCheckNeeded())) return false;

    // No character stands where its body would touch a standing hazard
    // (isHazard, see _markHazardFootprint): it jumps over the hazard, or
    // stops in front of it. One already touching one may walk out. Moving
    // hazards are not marked: characters time their crossing instead.
    if (to.isHazard && !from.isHazard) return false;

    // Ride links: a chain of moving platforms with a gap too wide to walk
    // across needs a hop (not for Walk Only). A jump-up entry (ride.jumpUp,
    // movingPlatforms.js) is boarded with a jump this character must be able
    // to make, and left with a drop of the same height (Walk Only, No
    // Falling and the drop limit apply). Reverse searches walk the link
    // backwards, so the real direction starts at "to".
    if (conn.action === "portal_ride") {
      const portal = this._getPortalsMap().get(conn.portalId);
      const r = portal && portal.ride;
      if (r && r.needsHop && this.pathStrategy === "walk_only") return false;
      // A jump-up boarding this character kept missing, kept off for a while
      if (this._avoidPortals && this._portalAvoided(conn.portalId)) return false;
      if (r && r.jumpUp) {
        const start = isReverse ? to : from;
        const boarding = Math.abs(start.x - portal.entryX) < 1 && Math.abs(start.y - portal.entryY) < 1;
        if (boarding) {
          if (!this._canJumpUp(r.jumpUp)) return false;
        } else {
          // Down it: board from the high ledge by dropping onto the deck and
          // drop off at the floor. Only Shortest Distance boards by dropping
          // (_canDropBoard); for others it would mean waiting for the deck to
          // line up just to drop off it
          if (this.pathStrategy !== "shortest") return false;
          const limit = this.pathStrategy === "no_drop" ? Math.max(0, this.maxTraversalDrop) : this.maxTraversalDrop;
          if (limit >= 0 && r.jumpUp > limit) return false;
        }
      }
    }

    // Walk edges (slopes included) and portals are grounded: always legal
    // under the rules below, so restricted characters use ramps and lifts.
    const isGroundedEdge =
      conn.action === "walk_left" || conn.action === "walk_right" ||
      conn.action === "portal_instant" || conn.action === "portal_gradual" ||
      conn.action === "portal_ride";
    if (isGroundedEdge) return true;

    // Walk Only: no jumps and no falls in ANY direction.
    if (this.pathStrategy === "walk_only") return false;

    // A jump or fall a moving obstacle kept blocking (flight timing,
    // movingPlatforms.js): kept off for a while. Reverse searches walk the
    // edge backwards, so the real jump is to -> from.
    if (this._avoidFlights && (isReverse ? this._flightAvoided(to, from) : this._flightAvoided(from, to))) return false;

    // A map shared by characters with different jumps is built for the most
    // capable jumper: a character whose physics differ uses a jump only if
    // it can make it itself. Reverse searches skip this (the edge they walk
    // is not the jump the path will use); _reversePathDirection maps them
    // through this check with the real forward jump.
    if (!isReverse && (conn.action === "jump" || conn.action === "coyote_jump") &&
        (this._jumpCheckTick !== undefined ? this._jumpCheckNeed : this._jumpCheckNeeded()) &&
        !this._jumpFits(conn, from, to)) return false;

    // Descent limit: skip airborne edges whose NET drop exceeds the limit.
    // No Falling forces 0 (Set max traversal drop can raise it); the action
    // alone works with any strategy (-1 = off). Net drop, not edge type: a
    // jump that lands lower is a fall as far as fall damage cares. A filter,
    // not a cost, because no cost can promise "never" when a drop is the
    // only route.
    const dropLimit = this.pathStrategy === "no_drop"
      ? Math.max(0, this.maxTraversalDrop)
      : this.maxTraversalDrop;
    const forwardDrop = isReverse ? from.y - to.y : to.y - from.y;
    return !(dropLimit >= 0 && forwardDrop > dropLimit);
  },

  /** Set path strategy changed the strategy: a path already being followed
   *  was planned under the old one, so plan it again (No Falling and Walk
   *  Only must never carry out a jump or fall planned before the switch).
   *  Uses the per-tick path budget like any Find path: a whole crowd
   *  switched at once is queued, each character standing still until its
   *  turn (pathPending), instead of searching all at once. During a ride the
   *  request waits for the ride to end. Patrols plan each leg with the new
   *  strategy themselves. */
  _replanForStrategy() {
    if (!this.hasPath || this._patrolActive) return;
    if (this.enableDebug) this._log("Path strategy changed to " + this.pathStrategy + ": planning the current path again");
    if (globalNavManager.takePathBudget(this.instance.runtime)) {
      this.aceFindPath(this.pathTargetX, this.pathTargetY, true, this.lastPathMode, undefined, true);
    } else {
      globalNavManager.queuePathRequest(this, {
        targetX: this.pathTargetX, targetY: this.pathTargetY, correctToGround: true, mode: this.lastPathMode, strict: undefined,
      });
    }
  },

  /** Whether this character's physics differ from the physics its map's
   *  graph was built with, so jumps are checked per character (_jumpFits).
   *  Cached until the graph is rebuilt or this character's jump changes:
   *  a few property reads per call. */
  _jumpCheckNeeded() {
    // Called for every jump edge a search looks at: answer from a per-tick
    // cache (a rebuild or a physics change takes effect the next tick)
    const tick = this.instance.runtime.tickCount;
    if (this._jumpCheckTick === tick) return this._jumpCheckNeed;
    this._jumpCheckTick = tick;
    this._jumpCheckNeed = this._jumpCheckNeededNow();
    return this._jumpCheckNeed;
  },

  _jumpCheckNeededNow() {
    const navKey = this.navKey;
    const v = globalNavManager.graphVersion.get(navKey) || 0;
    const c = this._jumpFitState;
    if (c && c.v === v && c.h === this.maxJumpHeight && c.d === this.maxJumpDistance) return c.need;
    const built = globalNavManager.graphBuildParams.get(navKey);
    const need = !!built && !!this.platformBehavior && !this._physicsMatch(built);
    this._jumpFitState = { v, h: this.maxJumpHeight, d: this.maxJumpDistance, need };
    // This character's kind (its physics rounded, so near-identical
    // characters share results): a small id per map, one bit on each jump
    this._jumpFitKey = this._jumpClassKey();
    const id = globalNavManager.jumpClassId(navKey, this._jumpFitKey);
    this._jumpClassBit = id < 31 ? 1 << id : 0;
    return need;
  },

  /** The physics that decide whether a jump can be made, rounded so that
   *  characters with nearly the same settings count as one kind (their jump
   *  checks are shared). */
  _jumpClassKey() {
    const p = this.platformProps || {};
    const r = (v, q) => Math.round((v || 0) / q);
    return [
      r(this.maxJumpHeight, 2), r(this.maxJumpDistance, 4), r(this.singleJumpHeight, 2), r(this.singleJumpDistance, 4),
      r(p.gravity, 10), r(p.maxSpeed, 5), r(p.acceleration, 50), r(p.deceleration, 50),
      r(this.characterWidth, 2), r(this.characterHeight, 2), r((this.coyoteTime || 0) * 100, 1),
      p.isDoubleJumpEnabled ? 1 : 0, (p.jumpSustain || 0) > 0 ? 1 : 0,
    ].join(",");
  },

  /** Whether this character can make a jump edge of the shared graph with
   *  its own physics: the same flight simulation the graph build runs
   *  (_canJump / _canDoubleJump), with this character's jump, gravity,
   *  speed and size. Each result is cached on the edge per physics, so every
   *  kind of character checks each jump once; a rebuild or patch makes new
   *  edges, which drops the cache. */
  _jumpFits(conn, from, to) {
    // One bit per kind of character on the edge: known, and can make it.
    // Most are filled during the graph build (graphBuild.js jump fit phase);
    // a kind that arrives later checks each jump the first time it meets it.
    const bit = this._jumpClassBit;
    if (bit) {
      if (conn.fitKnown & bit) return (conn.fitOk & bit) !== 0;
      const ok = this._simulateJumpFit(conn, from, to);
      conn.fitKnown |= bit;
      if (ok) conn.fitOk |= bit;
      return ok;
    }
    // More than 31 kinds of character on one map: a per-edge map
    let fits = conn.fits;
    if (!fits) fits = conn.fits = new Map();
    let ok = fits.get(this._jumpFitKey);
    if (ok === undefined) { ok = this._simulateJumpFit(conn, from, to); fits.set(this._jumpFitKey, ok); }
    return ok;
  },

  /** Runs the graph build's own flight check for one jump edge with this
   *  character's physics (see _jumpFits). */
  _simulateJumpFit(conn, from, to) {
    let ok;
    const cs = this.cellSize;
    const p = this.platformProps || {};
    if (conn.action === "coyote_jump") {
      const g = p.gravity || 1500;
      const t = this.coyoteTime || 0;
      ok = from.y + 0.5 * g * t * t - to.y <= this.maxJumpHeight &&
        Math.abs(to.gx - from.gx) <= Math.ceil(this.maxJumpDistance / cs);
    } else if (conn.requiresDoubleJump) {
      ok = p.isDoubleJumpEnabled ? this._canDoubleJump(from, to) > 0 : !!this._singleJumpFor(from, to);
    } else {
      const h = p.isDoubleJumpEnabled ? this.singleJumpHeight : this.maxJumpHeight;
      const d = p.isDoubleJumpEnabled ? this.singleJumpDistance : this.maxJumpDistance;
      // The same downward cap as the build (longer drops are falls)
      if (to.gy - from.gy > Math.ceil(h / cs) + 2) ok = false;
      else if (conn.requiresMomentum) ok = this._canJump(from, to, h, d * 1.45, true) > 0;
      else ok = Math.abs(to.gx - from.gx) <= Math.ceil(d / cs) && this._canJump(from, to, h, d) > 0;
    }
    return ok;
  },

  /** How this character makes a jump with ONE jump, from a standstill or with
   *  a run-up: { peakHeight, requiresMomentum }, or null when it cannot. For
   *  links the graph's builder needs its double jump for. */
  _singleJumpFor(from, to) {
    const h = this.maxJumpHeight, d = this.maxJumpDistance;
    let peakHeight = this._canJump(from, to, h, d);
    if (peakHeight > 0) return { peakHeight, requiresMomentum: false };
    if (Math.abs(to.gx - from.gx) < 3) return null; // too short for a run-up (as in the build)
    peakHeight = this._canJump(from, to, h, d * 1.45, true);
    return peakHeight > 0 ? { peakHeight, requiresMomentum: true } : null;
  },

  /** A finished path, with every double jump a character without one planned
   *  (its single jump is strong enough) turned into that single jump, which is
   *  how it is carried out. Copies those waypoints: they can be shared. */
  _useOwnJumps(path) {
    if (!path || !this.platformProps || this.platformProps.isDoubleJumpEnabled) return path;
    for (let i = 1; i < path.length; i++) {
      const wp = path[i], from = path[i - 1].node;
      if (!wp.requiresDoubleJump || !from || !wp.node) continue;
      const own = this._singleJumpFor(from, wp.node);
      if (own) path[i] = { ...wp, ...own, requiresDoubleJump: false };
    }
    return path;
  },

  /** True when rules remove edges from the search (Walk Only, No Falling, a
   *  drop limit, standing hazards on the map, or jumps checked against
   *  physics weaker than the graph's), so off-limits targets are
   *  routine. */
  _isTraversalRestricted() {
    return this.pathStrategy === "walk_only" || this.pathStrategy === "no_drop" || this._jumpCheckNeeded() ||
      this.maxTraversalDrop >= 0 || globalNavManager.hazardBlockedMaps.has(this.navKey);
  },

  /** A connection's cost before strategy factors: its graph cost, except
   *  that Shortest Distance going DOWN a ride link boards by dropping onto
   *  the deck (no wait for it to line up) and drops off it, so the trip costs
   *  its distance, like a fall. */
  _edgeBaseCost(conn, from, to, isReverse) {
    if (conn.action !== "portal_ride") return conn.cost;
    const strategy = this.pathStrategy;
    const a = isReverse ? to : from, b = isReverse ? from : to;
    if (strategy === "shortest") {
      if (b.y - a.y <= this.cellSize) return conn.cost;
      return Math.min(conn.cost, this.distance(a.x, a.y, b.x, b.y));
    }
    // Boarding by jumping up onto a moving deck depends on timing (a miss
    // drops the character back): the careful strategies keep it as a last
    // resort, behind any route that walks, rides level or jumps between
    // fixed ledges
    if (strategy === "safest" || strategy === "simplest") {
      const portal = this._getPortalsMap().get(conn.portalId);
      const r = portal && portal.ride;
      if (r && r.jumpUp && Math.abs(a.x - portal.entryX) < 1 && Math.abs(a.y - portal.entryY) < 1) {
        return conn.cost * 20 + this.cellSize * 100;
      }
    }
    return conn.cost;
  },

  /** Flat per-connection cost, by strategy, added by the A* search and by
   *  candidate selection (_stepCost).
   *  Shortest: a stop penalty on each jump — every landing costs real time
   *  (brake, re-center, re-launch), so one long jump beats a chain of short
   *  hops covering the same pixels. This is what makes "Shortest Distance"
   *  behave like "fastest route" and actually use momentum skip-jumps.
   *  Simplest (Ground-Hugging): big flat fees on airborne actions — walking
   *  is free, so the AI stays on the ground and only jumps or falls when no
   *  walking route exists at all. */
  _strategyEdgePenalty(action) {
    if (this.pathStrategy === "simplest") {
      if (action === "jump" || action === "coyote_jump") return this.cellSize * 10;
      if (action.includes("fall")) return this.cellSize * 4;
      return 0;
    }
    if (
      this.pathStrategy === "shortest" &&
      (action === "jump" || action === "coyote_jump")
    )
      return this.cellSize * 2;
    return 0;
  },

  /** Safest strategy: extra multiplier (>= 1.0) on a JUMP connection's cost
   *  based on its length. Per-pixel pricing makes one long leap cost the same
   *  as two short hops covering the same distance, so Safest had no reason to
   *  prefer stepping-stone chains. Quadratic growth (reference: 4 tiles) makes
   *  long leaps genuinely expensive; capped so an unavoidable big jump cannot
   *  dominate the whole path cost. */
  _safestJumpRiskMultiplier(distPx) {
    if (distPx <= 0) return 1.0;
    const ref = distPx / (this.cellSize * 4);
    return Math.min(6, 1 + ref * ref);
  },

  /** Safest strategy: extra multiplier (>= 1.0) applied to a fall connection's
   *  cost based on how FAR DOWN it goes. Per-pixel pricing alone makes one
   *  6-tile drop cost the same as three 2-tile drops, so Safest had no reason
   *  to step down via intermediate ledges. Used identically by the A* search
   *  (_strategyEdgeFactor) and candidate selection (_stepCost).
   *  dropPx: vertical drop of the connection in pixels (<= 0 means not a drop). */
  _safestFallRiskMultiplier(dropPx) {
    if (dropPx <= 0) return 1.0;
    // Linear risk growth with a 3-tile reference drop: a 3-tile fall costs
    // 2x per pixel, 6 tiles 3x, and so on, capped at 5x so an unavoidable
    // huge drop can't dominate every other cost in the path. Linear (rather
    // than quadratic) keeps Safest cautious without making it refuse
    // reasonable drops entirely.
    return Math.min(5, 1 + dropPx / (this.cellSize * 3));
  },

  /** Per-connection cost factor applied DURING the A* search so the search
   *  itself follows the active strategy, not just the final pick among the
   *  forward/reverse/hybrid candidates. Without this, all strategies return
   *  identical paths whenever both searches converge on the same route (the
   *  common case), because baked connection costs always encode the balanced
   *  weighting (WALK 1.0 / JUMP 1.5 / FALL 0.5 / COYOTE 1.6 per pixel).
   *  Factors rescale relative to that baked baseline; costs only ever grow or
   *  shrink proportionally, so the distance heuristic stays admissible. */
  _strategyEdgeFactor(action, dropPx, rawCost, isMomentum) {
    switch (this.pathStrategy) {
      case "shortest":
        // Undo the action weighting AND the momentum premium — optimize raw
        // travel plus the per-jump stop penalty added at the relaxation site.
        // Without dropping the 1.25 premium, a skip-jump's raw distance ties
        // the hop chain it replaces (colinear stones), and the premium makes
        // it always lose — Shortest could never skip stones.
        if (action === "jump")
          return 1 / (this.JUMP_COST * (isMomentum ? 1.25 : 1));
        if (action === "coyote_jump") return 1 / this.COYOTE_JUMP_COST;
        if (action.includes("fall")) return 1 / this.FALL_COST;
        return 1.0;
      case "safest":
        // Rescale to the safest weights (jump 2.5, fall 1.5 per pixel),
        // matching _stepCost's candidate weighting. Falls additionally
        // scale with drop height and jumps with jump length, so chained short
        // moves beat single long ones. Jump distance is recovered from the
        // baked cost (cost = distance × action constant).
        if (action === "jump")
          return (2.5 / this.JUMP_COST) *
            this._safestJumpRiskMultiplier((rawCost || 0) / this.JUMP_COST);
        if (action === "coyote_jump")
          return (2.5 / this.COYOTE_JUMP_COST) *
            this._safestJumpRiskMultiplier((rawCost || 0) / this.COYOTE_JUMP_COST);
        if (action.includes("fall"))
          return (1.5 / this.FALL_COST) * this._safestFallRiskMultiplier(dropPx || 0);
        return 1.0;
      case "simplest":
        // Ground-Hugging: walking is the baseline, airborne pixels are
        // expensive (jumps 4x, falls 2x per pixel; flat fees come from
        // _strategyEdgePenalty), and like Safest Route each one costs more
        // the longer it is: a long leap or a big drop must save a lot of
        // walking (or riding) to be worth it. The AI walks long detours
        // before it jumps, but still jumps when the map leaves no other way.
        if (action === "jump")
          return (4 / this.JUMP_COST) * this._safestJumpRiskMultiplier((rawCost || 0) / this.JUMP_COST);
        if (action === "coyote_jump")
          return (4 / this.COYOTE_JUMP_COST) * this._safestJumpRiskMultiplier((rawCost || 0) / this.COYOTE_JUMP_COST);
        if (action.includes("fall")) return (2 / this.FALL_COST) * this._safestFallRiskMultiplier(dropPx || 0);
        return 1.0;
      default:
        // balanced uses the baked costs as-is.
        return 1.0;
    }
  },

  /** One path step's price under the active strategy, weighted like the
   *  search: the step times the hazard cost where it lands, plus the
   *  strategy's flat per-action fee. Used to choose between the forward,
   *  reverse and hybrid candidates (_combinePaths), so it must count hazards
   *  too: otherwise a candidate that walks through spikes wins on distance
   *  alone. */
  _stepCost(from, to) {
    let hazard = this._waypointHazardCost(to);
    if (to.action !== "walk_left" && to.action !== "walk_right" && !to.action.startsWith("portal") && to.action !== "start") {
      const f = this._flightDangerFactor(from.x, from.y, to.x, to.y, this._flightRise(to.action, to.peakHeight));
      if (f > hazard) hazard = f;
    }
    return this._strategyStepCost(from, to) * hazard + this._strategyEdgePenalty(to.action);
  },

  /** One path step's cost under the active strategy, before hazards and fees. */
  _strategyStepCost(from, to) {
    const dist = this.distance(from.x, from.y, to.x, to.y);
    const jump = to.action === "jump" || to.action === "coyote_jump";
    const fall = to.action.includes("fall");
    switch (this.pathStrategy) {
      case "shortest":
        return dist; // raw distance (the per-jump stop fee is the flat penalty)
      case "safest":
        if (jump) return dist * 2.5 * this._safestJumpRiskMultiplier(dist);
        if (fall) return dist * 1.5 * this._safestFallRiskMultiplier(to.y - from.y);
        return dist;
      case "simplest":
        // Ground-Hugging: walk 1x, jump 4x, fall 2x, growing with length
        // like Safest Route (plus flat fees)
        if (jump) return dist * 4 * this._safestJumpRiskMultiplier(dist);
        if (fall) return dist * 2 * this._safestFallRiskMultiplier(to.y - from.y);
        return dist;
      default:
        // balanced, and the edge-filter strategies (No Falling, Walk Only)
        return dist * (jump ? 1.5 : fall ? 1.2 : 1.0);
    }
  },

  /** The hazard cost multiplier the search applied to reaching a waypoint
   *  (1 when its portal ignores hazards). */
  _waypointHazardCost(wp) {
    if (!wp.node) return 1;
    if (wp.portalId) {
      const portal = this._getPortalsMap().get(wp.portalId);
      if (portal && portal.ignoreHazards) return 1;
    }
    return wp.node.hazardMultiplier || 1;
  },

  /** Debug text of a path: "0:(gx,gy)action → 1:..." (only built when
   *  Enable Debug Logging is on). */
  _fmtPath(path) {
    return path.map((wp, i) =>
      `${i}:(${wp.node ? wp.node.gx : "?"},${wp.node ? wp.node.gy : "?"})${wp.action}${wp.requiresDoubleJump ? "[dbl]" : ""}${wp.requiresMomentum ? "[mom]" : ""}`
    ).join(" → ");
  },

  /** Debug text of a node's connections: "N connections [walk_left:1, jump:8]". */
  _fmtConnections(node) {
    const counts = {};
    for (const c of node.connections) counts[c.action] = (counts[c.action] || 0) + 1;
    for (const c of node.portalConnections) counts[c.action] = (counts[c.action] || 0) + 1;
    const total = node.connections.length + node.portalConnections.length;
    return `${total} connections [${Object.entries(counts).map(([a, n]) => `${a}:${n}`).join(", ")}]`;
  },

  /** Selects the cheapest of the forward path, the reversed path, and the
   *  hybrids that follow one path up to a node both pass through and the
   *  other from there. Priced with running totals (cost up to and after each
   *  waypoint), so every hybrid costs a constant amount to price and only the
   *  winner is built; copying and re-pricing every hybrid made this
   *  O(length^2) per Find path. Same result as pricing each one in full: a
   *  step's cost depends only on its two waypoints. */
  _combinePaths(forwardPath, reversedPath) {
    const step = (from, to) => this._stepCost(from, to);
    // pre[i]: cost from the start to waypoint i; post[i]: from waypoint i to the end
    const totals = (path) => {
      const n = path.length;
      const pre = new Array(n).fill(0);
      for (let i = 1; i < n; i++) pre[i] = pre[i - 1] + step(path[i - 1], path[i]);
      const post = pre.map((c) => pre[n - 1] - c);
      return { pre, post };
    };
    const F = totals(forwardPath), R = totals(reversedPath);
    const forwardCost = F.pre[F.pre.length - 1], reverseCost = R.pre[R.pre.length - 1];
    // Where a hybrid switches paths, the waypoint is relabelled with the move
    // that actually reaches it from the other path's previous waypoint
    const joined = (prev, wp) => {
      const conn = this._findConnectionBetween(prev.node, wp.node, null, true);
      return conn ? this._withConnection(wp, conn) : wp;
    };
    const firstIndex = (path) => {
      const idx = new Map();
      for (let i = 0; i < path.length; i++) if (!idx.has(path[i].node)) idx.set(path[i].node, i);
      return idx;
    };
    const revIdx = firstIndex(reversedPath);

    let bestCost = Math.min(forwardCost, reverseCost);
    let pick = null; // [hybrid kind, forward index, reversed index, joined waypoint]
    for (const [node, fi] of firstIndex(forwardPath)) {
      const ri = revIdx.get(node);
      // Start and end nodes give no hybrid
      if (ri === undefined || fi === 0 || ri === 0) continue;
      if (fi === forwardPath.length - 1 || ri === reversedPath.length - 1) continue;
      // Hybrid 1: forward up to the shared node, then the reversed path
      const j1 = joined(forwardPath[fi - 1], reversedPath[ri]);
      const c1 = F.pre[fi - 1] + step(forwardPath[fi - 1], j1) + R.post[ri];
      if (c1 < bestCost) { bestCost = c1; pick = [1, fi, ri, j1]; }
      // Hybrid 2: reversed up to the shared node, then the forward path
      const j2 = joined(reversedPath[ri - 1], forwardPath[fi]);
      const c2 = R.pre[ri - 1] + step(reversedPath[ri - 1], j2) + F.post[fi];
      if (c2 < bestCost) { bestCost = c2; pick = [2, fi, ri, j2]; }
    }

    let bestPath;
    if (!pick) {
      bestPath = forwardCost <= reverseCost ? forwardPath : reversedPath;
    } else {
      const [kind, fi, ri, j] = pick;
      bestPath = kind === 1
        ? [...forwardPath.slice(0, fi), j, ...reversedPath.slice(ri + 1)]
        : [...reversedPath.slice(0, ri), j, ...forwardPath.slice(fi + 1)];
    }

    if (this.enableDebug) {
      this._log(`Combined path: cost=${Math.round(bestCost)} (fwd=${Math.round(forwardCost)}, rev=${Math.round(reverseCost)}, strategy=${this.pathStrategy})`);
      this._log(`  Forward path:  ${this._fmtPath(forwardPath)}`);
      this._log(`  Reversed path: ${this._fmtPath(reversedPath)}`);
      this._log(`  Selected path: ${this._fmtPath(bestPath)}`);
    }
    return bestPath;
  },

  /** Crowd arrivals: returns the given goal node if it is unclaimed (or claimed
   *  by this instance), otherwise the nearest unclaimed node within a few cells.
   *  Falls back to the original node when everything nearby is taken — stacking
   *  is better than failing. */
  _resolveUnclaimedGoal(goalNode) {
    const navKey = this._getNavKey();
    if (!globalNavManager.isGoalClaimedByOther(navKey, goalNode, this)) {
      return goalNode;
    }
    const graph = this._getNavigationGraph();
    if (!graph) return goalNode;
    const maxRadius = this.cellSize * 6;
    let best = null;
    let bestDist = Infinity;
    for (const [, node] of graph) {
      if (node === goalNode) continue;
      const d = this.distance(node.x, node.y, goalNode.x, goalNode.y);
      if (d > maxRadius || d >= bestDist) continue;
      if (globalNavManager.isGoalClaimedByOther(navKey, node, this)) continue;
      best = node;
      bestDist = d;
    }
    return best || goalNode;
  },

  /** Traces parent pointers from the goal back to the start, building a waypoint array with actions and metadata. */
  _reconstructPath(goalNode) {
    const path = [];
    let current = goalNode;

    while (current) {
      path.unshift({
        node: current,
        action: current.parentAction || "start",
        portalId: current.parentPortalId || null,
        speed: current.parentSpeed || 0,
        peakHeight: current.parentPeakHeight || 0,
        requiresDoubleJump: current.parentRequiresDoubleJump || false,
        requiresMomentum: current.parentRequiresMomentum || false,
        x: current.x,
        y: current.y,
      });
      current = current.parent;
    }

    return path;
  },

  /** Merges runs of walk waypoints into one (fewer stops along a straight
   *  walk). Only consecutive same-direction walks merge (_continuesWalk):
   *  merging across a jump once dropped the jump over spikes, or produced a
   *  walk_right whose target lay to the left (the character walked away). */
  _smoothPath(path) {
    if (path.length <= 2) return path;

    const smoothed = [path[0]];
    let i = 0;

    while (i < path.length - 1) {
      let farthest = i + 1;
      while (farthest + 1 < path.length &&
             this._continuesWalk(path[i], path[farthest], path[farthest + 1])) {
        farthest++;
      }
      smoothed.push(path[farthest]);
      i = farthest;
    }

    return smoothed;
  },

  /** Whether waypoint `next` can be merged into the straight walk from
   *  `from` that currently ends at `last`: `last` and `next` are walks in
   *  the same direction (so a jump, fall or portal between is never skipped,
   *  and a walk never turns back), on from's row, with a plain walk all the
   *  way (no gap, wall or hazard) and head room for the body. */
  _continuesWalk(from, last, next) {
    if (!from.action.includes("walk") || !last.action.includes("walk")) return false;
    if (next.action !== last.action) return false;
    if (!from.node || !next.node || from.node.gy !== next.node.gy) return false;

    const startGx = Math.min(from.node.gx, next.node.gx);
    const endGx = Math.max(from.node.gx, next.node.gx);
    const gy = from.node.gy;
    if (!this._isPlainWalk(gy, startGx, endGx)) return false;
    for (let gx = startGx; gx <= endGx; gx++) {
      if (this.isCellBlocked(gx, gy)) return false;
    }

    const headCells = Math.max(0, Math.ceil(this.characterHeight / this.cellSize) - 1);
    const widthCells = this._getWidthCells();
    for (let gx = startGx; gx <= endGx; gx++) {
      for (let w = -widthCells; w <= widthCells; w++) {
        for (let h = 1; h <= headCells; h++) {
          if (this.isCellBlocked(gx + w, gy - h)) return false;
        }
      }
    }

    return true;
  },

  /** For "nearest" mode: finds the closest node to the goal that is actually reachable from the start. */
  _findNearestReachableNode(startX, startY, goalX, goalY) {
    // Restricted characters (Walk Only, No Falling, drop limit): an off-limits
    // target is routine, and the ring below only searches 10 tiles around the
    // GOAL (running a full bidirectional search per cell), so a Walk Only
    // character whose platform is farther away would not move at all. One
    // forward flood of everything it may legally reach, then the closest of
    // those to the goal, is both correct at any distance and far cheaper.
    if (this._isTraversalRestricted()) {
      const startGrid = this.worldToGrid(startX, startY);
      const startNode = this.getNode(startGrid.gx, startGrid.gy);
      if (!startNode) return null;
      let best = startNode;
      let bestDist = this.distance(startNode.x, startNode.y, goalX, goalY);
      // Breadth-first and capped at Max Search Nodes, so the chosen node is
      // one the (equally capped) A* that follows can actually reach.
      this._floodGraph(
        startNode,
        (conn, from, to) => this._isEdgeAllowed(conn, from, to, false),
        (node) => {
          if (node.inMoverPath) return false; // under a moving obstacle (see below)
          const d = this.distance(node.x, node.y, goalX, goalY);
          if (d < bestDist) {
            best = node;
            bestDist = d;
          }
          return false;
        },
        this.maxSearchNodes
      );
      return best;
    }

    const goalGrid = this.worldToGrid(goalX, goalY);
    let bestNode = null;
    let bestDist = Infinity;

    for (let r = 0; r <= 10; r++) {
      for (let dx = -r; dx <= r; dx++) {
        for (let dy = -r; dy <= r; dy++) {
          if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
          const node = this.getNode(goalGrid.gx + dx, goalGrid.gy + dy);
          // Never under a moving obstacle (a crusher, or a platform coming
          // down onto the floor): standing there is waiting to be hit
          if (!node || node.inMoverPath) continue;

          const dist = this.distance(node.x, node.y, goalX, goalY);
          if (dist < bestDist) {
            const testPath = this.findPath(startX, startY, node.x, node.y);
            if (testPath !== null) {
              bestNode = node;
              bestDist = dist;
            }
          }
        }
      }
      if (bestNode) break;
    }

    return bestNode;
  },

  /** Snaps a world position to the nearest walkable ground node (used for
   *  path target correction). avoidMovers: skip tiles under a moving
   *  obstacle's sweep (inMoverPath) when any other tile is in range; used
   *  for a target on a moving platform that cannot be reached, so the
   *  character does not wait on the floor under it. */
  _correctToGround(x, y, avoidMovers) {
    const grid = this.worldToGrid(x, y);
    const searchRadius = 10;
    let fallback = null;

    for (let r = 0; r <= searchRadius; r++) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.abs(dx) + Math.abs(dy) !== r) continue;
          const node = this.getNode(grid.gx + dx, grid.gy + dy);
          if (node) {
            if (avoidMovers && node.inMoverPath) { if (!fallback) fallback = node; continue; }
            return { x: node.x, y: node.y };
          }
        }
      }
    }
    if (fallback) return { x: fallback.x, y: fallback.y };

    this._warn(`No ground node found within ${searchRadius} tiles of (${Math.round(x)}, ${Math.round(y)})`);
    return { x, y };
  },

  // ============================================================================
  // PATHFINDING - Core Actions
  // ============================================================================

  /** Simple FindPath: sensible defaults (ground correction on, "nearest" mode so it
   *  never fails outright, jump positioning from the property). */
  aceFindPathTo(x, y) {
    this.aceFindPath(x, y, true, "nearest", "default");
  },

  /** Simple FindPath to another object's position (first picked instance). */
  aceFindPathToObject(objectClass) {
    const inst = objectClass ? objectClass.getFirstPickedInstance() : null;
    if (!inst) {
      this._warn("Find path to object: no picked instance found");
      return;
    }
    this.aceFindPath(inst.x, inst.y, true, "nearest", "default");
  },

  // ============================================================================
  // PATHFINDING - Ledge, Object-Side & Same-Platform Queries (0.9.0.0)
  // Graph-flag based helpers: nearest-ledge targeting, pathing beside an
  // object (with the OnObjectSideReached arrival check), and walk-only
  // platform connectivity (flood fill over walk connections).
  // ============================================================================

  /** Finds the nearest ledge node in a horizontal direction. dir: -1 = a
   *  left-facing ledge to the character's left, 1 = a right-facing ledge to
   *  the right, 0 = the nearest ledge of either facing anywhere. The facing
   *  filter matters: "left" retreats to an edge OVERLOOKING the left
   *  approach, not just any nearby corner. Returns the node or null. */
  _findNearestLedgeNode(dir) {
    const graph = this._getNavigationGraph();
    if (!graph) return null;
    const x = this.instance.x;
    const y = this.instance.y;
    let best = null;
    let bestDist = Infinity;
    for (const [, node] of graph) {
      if (dir < 0 && !(node.isLeftLedge && node.x < x)) continue;
      if (dir > 0 && !(node.isRightLedge && node.x > x)) continue;
      if (dir === 0 && !(node.isLeftLedge || node.isRightLedge)) continue;
      const d = this.distance(node.x, node.y, x, y);
      if (d > 1 && d < bestDist) {
        best = node;
        bestDist = d;
      }
    }
    return best;
  },

  /** Paths to the nearest ledge in the given direction (Nearest mode, so the
   *  character gets as close as reachability allows). distancePx backs the
   *  stop position off the edge onto the platform: a left ledge backs off
   *  rightward, a right ledge leftward. A node flagged both ways (a platform
   *  a single tile wide) has no room to back into, so the node itself is
   *  used. Overshooting a short platform is absorbed by ground correction
   *  plus Nearest mode. */
  aceFindPathToNearestLedge(dir, distancePx) {
    this._ensureGraphReadyNow(); // safe in On start of layout
    const node = this._findNearestLedgeNode(dir);
    if (!node) {
      this.lastPathFailReason = "no_ledge_found";
      this._log("Find path to nearest ledge: no matching ledge node exists");
      this._trigger("OnPathFailed");
      return;
    }
    let targetX = node.x;
    const back = distancePx || 0;
    if (back > 0) {
      if (node.isLeftLedge && !node.isRightLedge) targetX += back;
      else if (node.isRightLedge && !node.isLeftLedge) targetX -= back;
    }
    this.aceFindPath(targetX, node.y, true, "nearest", "default");
  },

  /** Returns the nearest matching ledge node's X, or 0 when none exists. */
  aceGetNearestLedgeX(dir) {
    const node = this._findNearestLedgeNode(dir);
    return node ? node.x : 0;
  },

  /** Returns the nearest matching ledge node's Y, or 0 when none exists. */
  aceGetNearestLedgeY(dir) {
    const node = this._findNearestLedgeNode(dir);
    return node ? node.y : 0;
  },

  /** Paths to the left or right side of an object: melee flanking, standing
   *  beside a lever before using it. side: -1 = left, 1 = right, 0 = either
   *  (nearer side first, other side when it has no walkable ground). The
   *  default standing distance is half the object's width plus half the
   *  character's width; offsetPx adds to that. */
  aceFindPathToObjectSide(objectClass, side, offsetPx) {
    this._ensureGraphReadyNow(); // safe in On start of layout
    const inst = objectClass ? objectClass.getFirstPickedInstance() : null;
    if (!inst) {
      this._warn("Find path to object side: no picked instance found");
      return;
    }
    const gap =
      Math.abs(inst.width) / 2 + (this.characterWidth || this.cellSize) / 2 +
      (offsetPx || 0);
    const leftX = inst.x - gap;
    const rightX = inst.x + gap;

    // A side is viable when ground correction can find a node near it.
    const sideHasGround = (px) => {
      const corrected = this._correctToGround(px, inst.y);
      const grid = this.worldToGrid(corrected.x, corrected.y);
      return !!this.getNode(grid.gx, grid.gy);
    };

    let targetX;
    if (side < 0) targetX = leftX;
    else if (side > 0) targetX = rightX;
    else {
      // Any: nearer side first, the other side as fallback.
      const nearer = Math.abs(leftX - this.instance.x) <= Math.abs(rightX - this.instance.x) ? leftX : rightX;
      const farther = nearer === leftX ? rightX : leftX;
      targetX = sideHasGround(nearer) || !sideHasGround(farther) ? nearer : farther;
    }
    const ok = this.aceFindPath(targetX, inst.y, true, "nearest", "default");
    // Arm the side-goal check AFTER aceFindPath (which clears it for fresh
    // paths), and only when the request succeeded or was queued: a failed
    // find must not leave a stale goal that an unrelated older path's
    // arrival could satisfy. On arrival, OnObjectSideReached fires only if
    // the character really stands beside the target at the requested
    // distance.
    if (ok) {
      this._sideGoalInst = inst;
      this._sideGoalSide = targetX < inst.x ? -1 : 1;
      this._sideGoalDist = offsetPx || 0;
    }
  },

  /** Returns the graph node under a world position, ground-corrected. */
  _nodeAtCorrectedPosition(x, y) {
    const corrected = this._correctToGround(x, y);
    const grid = this.worldToGrid(corrected.x, corrected.y);
    return this.getNode(grid.gx, grid.gy);
  },

  /** Breadth-first flood over a node's outgoing connections (walk and
   *  portal). canTraverse(conn, from, to) filters edges; visit(node) sees each
   *  newly reached node and returns true to stop early; maxNodes (optional)
   *  caps how many nodes are visited. Returns the visited Set. The single
   *  flood used by platform queries and the restricted Nearest fallback. */
  _floodGraph(startNode, canTraverse, visit, maxNodes) {
    // The same per-search snapshots as _runAStar (canTraverse is usually
    // _isEdgeAllowed)
    this._pruneAvoids();
    this._jumpCheckNeeded();
    const visited = new Set([startNode]);
    const queue = [startNode];
    const cap = maxNodes > 0 ? maxNodes : Infinity;
    // Returns true when visit() asked to stop. Created once per flood, so the
    // two connection lists are walked without a per-node array allocation.
    const expand = (node, list) => {
      for (const conn of list) {
        const next = conn.target;
        if (visited.has(next) || !canTraverse(conn, node, next)) continue;
        visited.add(next);
        if (visit && visit(next)) return true;
        queue.push(next);
      }
      return false;
    };
    for (let head = 0; head < queue.length && visited.size < cap; head++) {
      const node = queue[head];
      if (expand(node, node.connections) || expand(node, node.portalConnections)) break;
    }
    return visited;
  },

  /** Flood-fills the connected stretch of walkable ground containing the
   *  node, following ALL walk connections (not a first-match chain walk:
   *  gentle slope nodes carry BOTH a diagonal and a mid-slope connection
   *  with the same walk action, so following only the first match could
   *  skip over a mid-slope node). Returns a Set of nodes; stops early once
   *  `stopAt` (optional) is reached, so a yes/no query need not flood the
   *  whole platform. */
  _collectWalkPlatform(startNode, stopAt) {
    return this._floodGraph(
      startNode,
      (conn) => conn.action === "walk_left" || conn.action === "walk_right",
      stopAt ? (node) => node === stopAt : null
    );
  },

  /** True when both nodes sit on the same connected stretch of walkable
   *  ground: reachable from one another by walk connections alone, no jumps
   *  or falls. Slope runs count because slope traversals are walk
   *  connections. */
  _isSameWalkPlatform(startNode, targetNode) {
    if (!startNode || !targetNode) return false;
    if (startNode === targetNode) return true;
    return this._collectWalkPlatform(startNode, targetNode).has(targetNode);
  },

  /** "Is on same platform as object" condition: can the character walk to the
   *  object's first picked instance without jumping or falling? */
  aceIsOnSamePlatform(objectClass) {
    if (!this._graphReadyForQuery()) return false;
    const inst = objectClass ? objectClass.getFirstPickedInstance() : null;
    if (!inst) return false;
    const myNode = this._nodeAtCorrectedPosition(this.instance.x, this.instance.y);
    const theirNode = this._nodeAtCorrectedPosition(inst.x, inst.y);
    return this._isSameWalkPlatform(myNode, theirNode);
  },

  /** OnSamePlatform(x, y) expression: 1 when the position is on the
   *  character's walkable platform, else 0. */
  aceGetOnSamePlatform(x, y) {
    if (!this._graphReadyForQuery()) return 0;
    const myNode = this._nodeAtCorrectedPosition(this.instance.x, this.instance.y);
    const theirNode = this._nodeAtCorrectedPosition(x, y);
    return this._isSameWalkPlatform(myNode, theirNode) ? 1 : 0;
  },

  /** "Find object on same platform" action: searches the object's picked
   *  instances for the nearest or furthest one on the character's walkable
   *  platform and stores its UID in _platformObjectUid (-1 when none).
   *  The platform is flooded once and every candidate tested against the
   *  Set, so many candidates stay cheap. Behaviors cannot modify C3's
   *  picked set, so events pick the result with System's 'Pick by unique
   *  ID' using the PlatformObjectUID expression. */
  aceFindObjectOnPlatform(objectClass, wantFurthest) {
    this._ensureGraphReadyNow(); // safe in On start of layout
    this._platformObjectUid = -1;
    if (!objectClass) return;
    const myNode = this._nodeAtCorrectedPosition(this.instance.x, this.instance.y);
    if (!myNode) return;
    const platform = this._collectWalkPlatform(myNode);
    let best = null;
    let bestD = 0;
    for (const inst of objectClass.getPickedInstances()) {
      if (inst === this.instance) continue; // searching own type: never pick self
      const node = this._nodeAtCorrectedPosition(inst.x, inst.y);
      if (!node || !platform.has(node)) continue;
      const d = this.distance(inst.x, inst.y, this.instance.x, this.instance.y);
      if (best === null || (wantFurthest ? d > bestD : d < bestD)) {
        best = inst;
        bestD = d;
      }
    }
    if (best) this._platformObjectUid = best.uid;
  },

  /** Takes and clears the pending side goal. The arrival code snapshots it
   *  BEFORE firing OnPathComplete: that trigger's user events run
   *  synchronously and often issue a new Find path, which would clear (or
   *  re-arm for the NEW path) the live fields and lose this arrival's
   *  trigger. */
  _takeSideGoal() {
    const inst = this._sideGoalInst;
    if (!inst) return null;
    this._sideGoalInst = null;
    return { inst, side: this._sideGoalSide, dist: this._sideGoalDist };
  },

  /** Arrival check for Find path to side of object: fires OnObjectSideReached
   *  when the character genuinely stands beside the (possibly moved) target at
   *  the requested distance, on the side that was pathed to. A Nearest-mode
   *  arrival that stopped short fires only the general OnPathComplete. */
  _checkSideGoalReached(goal) {
    if (!goal) return;
    const inst = goal.inst;
    this._reachedObjectSide = 0;
    try {
      if (inst.isDestroyed) return;
      const expectedGap =
        Math.abs(inst.width) / 2 + (this.characterWidth || this.cellSize) / 2 +
        goal.dist;
      const dx = this.instance.x - inst.x;
      const sideNow = dx < 0 ? -1 : 1;
      if (sideNow !== goal.side) return;
      // Path ends land on tile centers, so allow most of a tile of slack.
      if (Math.abs(Math.abs(dx) - expectedGap) > this.cellSize * 0.75) return;
      const dy = Math.abs(this.instance.y - inst.y);
      if (dy > Math.max(this.characterHeight, Math.abs(inst.height)) / 2 + this.cellSize) return;
      this._reachedObjectSide = sideNow;
      this._trigger("OnObjectSideReached");
    } catch (e) {
      // Target gone between issue and arrival: no side to have reached.
    }
  },

  /** Calculates a path from the character's current position to the target coordinates. Supports ground correction and jump-toward mode. */
  aceFindPath(targetX, targetY, correctToGround, mode, strict, isRePath) {
    if (!this._isNavActive()) {
      this._log(this.navEnabled
        ? "FindPath ignored: multiplayer peer (the host runs navigation)"
        : "FindPath ignored: behavior is disabled");
      return false;
    }
    // A Find path from events ends a route patrol (like the platform patrol);
    // the route's own legs, re-paths and queued replays do not.
    if (this._route && !isRePath && !this._routeFindingPath) {
      this._rememberPatrolForResume(); // "Resume after" brings it back later
      this._route = null;
    }
    // On a moving platform (boarding, riding, stepping off) or mid gradual
    // portal, a path planned from the current spot would start from the wrong
    // place (the platform is not part of the map). Hold the request and run it
    // the moment the character is back on solid ground: "Every 0.5 seconds:
    // Find path to player" chase loops keep working through rides.
    if (this.portalState === "traversing" ||
        (this.portalState === "riding" && this._ride && this._ride.phase !== "wait")) {
      this._deferredFindPath = [targetX, targetY, correctToGround, mode, strict];
      return true;
    }
    if (this.portalState === "riding" || this.portalState === "paused") {
      // Still waiting (on the ledge for a moving platform, or held by Pause at
      // portal, e.g. waiting for a lift car): the new path simply replaces the
      // wait. If it uses the same portal, the character is standing at its
      // entry, so On portal entry fires again right away and the wait restarts
      // seamlessly. Without this a held character kept the old portal: it
      // stayed frozen, and Resume portal ran the OLD trip.
      this._ride = null;
      this.portalState = "none";
      this.portalPaused = false;
      this.portalCurrentWaypoint = null;
    }
    // A fresh path supersedes any pending side-of-object goal. Re-paths and
    // queued replays (isRePath) continue the same journey, so they keep it;
    // aceFindPathToObjectSide re-arms it right after this call.
    if (!isRePath) this._sideGoalInst = null;
    // Works from "On start of layout" too: initialize if the first tick has
    // not run yet, finish any in-progress build, or build the graph now.
    this._ensureGraphReadyNow();
    // Hazards changed this tick? Re-bake node costs before searching
    this._applyHazardCostsIfDirty();

    // Time-slicing: queue if budget exhausted (unless this is a re-path, which always runs immediately)
    if (!isRePath && !globalNavManager.takePathBudget(this.instance.runtime)) {
      globalNavManager.queuePathRequest(this, { targetX, targetY, correctToGround, mode, strict });
      return true; // request accepted (runs via the queue), not a failure
    }

    this._log(`FindPath to (${Math.round(targetX)},${Math.round(targetY)}) mode=${mode || "reach"} groundCorrect=${correctToGround} strict=${strict || "default"}`);
    this.lastPathFailReason = "";

    let startX = this.instance.x;
    let startY = this.instance.y;

    // Reset re-path loop detection when target changes
    if (targetX !== this.pathTargetX || targetY !== this.pathTargetY) {
      this.rePathCount = 0;
      this.rePathBestDist = Infinity;
    }

    this.pathTargetX = targetX;
    this.pathTargetY = targetY;
    this.lastPathMode = mode || "reach";

    // Moving decks have no graph nodes (movingPlatforms.js): a character
    // standing on one starts by riding it to a ledge, and a target on (or
    // just above) one is reached by riding it there. Ground correction would
    // otherwise snap either point to fixed ground.
    const aboard = this._platformUnderfoot();
    if (correctToGround && !aboard) {
      const correctedStart = this._correctToGround(startX, startY);
      startX = correctedStart.x;
      startY = correctedStart.y;
    }
    const platformGoal = this._platformGoalAt(targetX, targetY);
    let path = platformGoal ? this._pathOntoPlatform(platformGoal, startX, startY, aboard) : null;
    if (!path && correctToGround) {
      const correctedTarget = this._correctToGround(targetX, targetY, !!platformGoal);
      targetX = correctedTarget.x;
      targetY = correctedTarget.y;
    }

    this.pathTargetCorrectedX = targetX;
    this.pathTargetCorrectedY = targetY;
    const correctedGrid = this.worldToGrid(targetX, targetY);
    this.pathTargetGridX = correctedGrid.gx;
    this.pathTargetGridY = correctedGrid.gy;

    if (!path && aboard) path = this._pathFromPlatform(aboard, targetX, targetY, platformGoal, this.lastPathMode === "nearest");
    // From a moving deck there is no ground node to search from: the ride
    // off it (with its own closest-point fallback) is the only way
    if (!path && !aboard) path = this.findPath(startX, startY, targetX, targetY);

    // "nearest" mode: if normal pathfinding fails, path to the closest reachable node
    if (!path && !aboard && this.lastPathMode === "nearest") {
      const nearest = this._findNearestReachableNode(
        startX,
        startY,
        this.pathTargetX,
        this.pathTargetY
      );
      if (nearest) {
        path = this.findPath(startX, startY, nearest.x, nearest.y);
      }
      // A reachable moving platform may get closer than any fixed ground
      const groundDist = path
        ? this.distance(path[path.length - 1].x, path[path.length - 1].y, this.pathTargetX, this.pathTargetY)
        : Infinity;
      const onDeck = this._pathToNearestDeck(startX, startY, this.pathTargetX, this.pathTargetY, groundDist);
      if (onDeck) path = onDeck;
    }

    if (path) {
      this.currentPath = this._useOwnJumps(path);
      // Skip waypoint 0 (the start node): the character is already there. A
      // one-waypoint path (already at the closest spot) therefore completes
      // at once; following its "start" step only ended at the stuck timer.
      this.currentWaypoint = 1;
      this.hasPath = true;
      this.timeAtWaypoint = 0;
      this.doubleJumpPhase = 0;
      this.isHoldingJump = false;
      this.coyoteJumpPending = false;
      this.departureCommitted = false;
      this._wpWasAirborne = false;
      this._flightWait = 0;
      this._arcTraceState = 0;
      this._momentumArmed = false;

      // Resolve strict jump positioning for this path
      // Priority: FindPath param > ACE/property setting
      if (strict === "strict") {
        this.currentPathStrict = true;
      } else if (strict === "relaxed") {
        this.currentPathStrict = false;
      } else {
        this.currentPathStrict = !!this.strictPositioning;
      }

      this.lastPathCost = 0;
      for (let i = 1; i < path.length; i++) {
        this.lastPathCost += this.distance(
          path[i - 1].x,
          path[i - 1].y,
          path[i].x,
          path[i].y
        );
      }

      // A successful path takes over movement: an active patrol ends (restart
      // it from 'On arrived' for the classic chase-and-return guard loop, or
      // let Set patrol setting "Resume after" do it).
      if (this._patrolActive && !this._routeFindingPath) this._rememberPatrolForResume();
      this._patrolActive = false;

      // Crowd arrivals: claim the path's actual final node (swaps out any
      // previous claim). The claim persists while standing at the spot and is
      // released on Stop/clear, disable, or destroy.
      if (this.crowdArrivals && path[path.length - 1].node) {
        globalNavManager.claimGoal(this._getNavKey(), path[path.length - 1].node, this);
      }

      this.lastPathFailReason = "";
      this._log(`Path found: ${path.length} waypoints, cost=${Math.round(this.lastPathCost)}`);
      this._trigger("OnPathFound");
      return true;
    }

    this._log(`Path failed: ${this.lastPathFailReason}`);
    this._trigger("OnPathFailed");
    return false;
  },

  /** Clears the current path and resets all path-following state (waypoint index, jump phase, etc.). */
  aceClearPath() {
    // Stop is an explicit abandon — give the reserved spot back to the crowd.
    globalNavManager.releaseGoalClaim(this);
    this._sideGoalInst = null;
    this.hasPath = false;
    this.currentPath = [];
    this.currentWaypoint = 0;
    this.doubleJumpPhase = 0;
    this.isHoldingJump = false;
    this.departureCommitted = false;
    this.coyoteJumpPending = false;
    this._wpWasAirborne = false;
    this._arcTraceState = 0;
    this._momentumArmed = false;
    // Reset portal state
    if (this.portalState === "traversing" && this.platformBehavior && this.platformWasEnabled) {
      this.platformBehavior.isEnabled = true;
    }
    this.portalState = "none";
    this.portalPaused = false;
    this.portalCurrentWaypoint = null;
    this._ride = null;
    this._deferredFindPath = null;
  },

  /** Stops movement along the current path without clearing the path data. */
  aceStopMovement() {
    this.hasPath = false;
    this.departureCommitted = false;
  },

  /** Stops pathfinding entirely by clearing the path and stopping movement. */
  aceStopPathfinding() {
    globalNavManager.removeQueuedRequest(this);
    this.aceClearPath();
    this.aceStopMovement();
  },

  /** Returns the active path selection strategy name. */
  aceGetPathStrategy() {
    return this.pathStrategy;
  },

  /** Sets the maximum number of path calculations per tick (0 = unlimited). */
  aceSetMaxPathsPerTick(count) {
    globalNavManager.maxPathsPerTick = Math.max(0, Math.floor(count));
  },

  /** Returns the current max paths per tick limit. */
  aceGetMaxPathsPerTick() {
    return globalNavManager.maxPathsPerTick;
  },

  /** Returns the number of path requests waiting in the queue. */
  aceGetPathQueueSize() {
    return globalNavManager.pathQueue.length;
  },

  // ============================================================================
  // PATH DATA - Current Path Expressions
  // ============================================================================

  /** The waypoint at index (valid index assumed), with a step that ends on a
   *  moving platform's deck moved to where the character will stand on it
   *  now (_refreshDeckStep), so expressions follow the platform. */
  _waypointAt(index) {
    return this._refreshDeckStep(this.currentPath[index]);
  },

  /** Returns the total number of waypoints in the current active path. Returns 0 if no path exists. */
  aceGetWaypointCount() {
    return this.currentPath.length;
  },

  /** Returns the index of the current waypoint the character is moving toward. */
  aceGetCurrentWaypoint() {
    return this.currentWaypoint;
  },

  /** Returns the world X position of the current waypoint. Returns 0 if no path or waypoint is invalid. */
  aceGetCurrentWaypointX() {
    if (!this.hasPath || this.currentWaypoint >= this.currentPath.length) return 0;
    return this._waypointAt(this.currentWaypoint).x;
  },

  /** Returns the world Y position of the current waypoint. Returns 0 if no path or waypoint is invalid. */
  aceGetCurrentWaypointY() {
    if (!this.hasPath || this.currentWaypoint >= this.currentPath.length) return 0;
    return this._waypointAt(this.currentWaypoint).y;
  },

  /** Returns the world X position of the waypoint at the given index. */
  aceGetWaypointX(index) {
    if (!this.currentPath || index < 0 || index >= this.currentPath.length) return 0;
    return this._waypointAt(index).x;
  },

  /** Returns the world Y position of the waypoint at the given index. */
  aceGetWaypointY(index) {
    if (!this.currentPath || index < 0 || index >= this.currentPath.length) return 0;
    return this._waypointAt(index).y;
  },

  /** Returns the grid X coordinate of the waypoint at the given index. */
  aceGetWaypointGridX(index) {
    if (!this.currentPath || index < 0 || index >= this.currentPath.length) return 0;
    return this.currentPath[index].node ? this.currentPath[index].node.gx : 0;
  },

  /** Returns the grid Y coordinate of the waypoint at the given index. */
  aceGetWaypointGridY(index) {
    if (!this.currentPath || index < 0 || index >= this.currentPath.length) return 0;
    return this.currentPath[index].node ? this.currentPath[index].node.gy : 0;
  },

  /** Gets the action type string for a waypoint at the given index. Returns actions like 'walk_left', 'jump', 'fall_right', etc. */
  aceGetCurrentPathAction(index) {
    if (
      !this.hasPath ||
      index < 0 ||
      index >= this.currentPath.length
    )
      return "";
    return this.currentPath[index].action || "";
  },

  /** Returns the reason the last pathfinding attempt failed. Empty string if succeeded. */
  aceGetPathFailReason() {
    return this.lastPathFailReason;
  },

  /** Returns the total estimated cost of the current path (sum of distances between waypoints). */
  aceGetPathCost() {
    return this.lastPathCost;
  },

  /** Returns the angle in degrees from the character to the current waypoint. */
  aceGetAngleToWaypoint() {
    if (!this.hasPath || this.currentWaypoint >= this.currentPath.length)
      return 0;
    const wp = this._waypointAt(this.currentWaypoint);
    return (
      (Math.atan2(wp.y - this.instance.y, wp.x - this.instance.x) * 180) /
      Math.PI
    );
  },

  /** Returns the pixel distance from the character to the current waypoint. */
  aceGetDistanceToWaypoint() {
    if (!this.hasPath || this.currentWaypoint >= this.currentPath.length)
      return 0;
    const wp = this._waypointAt(this.currentWaypoint);
    return this.distance(this.instance.x, this.instance.y, wp.x, wp.y);
  },

  /** Returns the world X of the calculated path's final position (the last
   *  waypoint — where the character will actually end up, which in Nearest
   *  mode can differ from the requested target). 0 if no path calculated. */
  aceGetPathEndX() {
    const path = this.currentPath;
    return path.length > 0 ? this._waypointAt(path.length - 1).x : 0;
  },

  /** Returns the world Y of the calculated path's final position. See aceGetPathEndX. */
  aceGetPathEndY() {
    const path = this.currentPath;
    return path.length > 0 ? this._waypointAt(path.length - 1).y : 0;
  },

  /** Returns the world X of the requested path target (as passed to Find path). */
  aceGetTargetX() {
    return this.pathTargetX;
  },

  /** Returns the world Y of the requested path target (as passed to Find path). */
  aceGetTargetY() {
    return this.pathTargetY;
  },

  /** Returns the grid X coordinate of the path target (after ground correction). */
  aceGetTargetGridX() {
    return this.pathTargetGridX;
  },

  /** Returns the grid Y coordinate of the path target (after ground correction). */
  aceGetTargetGridY() {
    return this.pathTargetGridY;
  },
};
