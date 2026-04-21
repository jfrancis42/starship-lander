'use strict';

class Lander {
  constructor(x, y, cfg) {
    this.x = x;
    this.y = y;
    this.vx = 0;
    this.vy = 0;
    this.angle = 0;       // radians; 0 = upright
    this.angularVel = 0;  // rad/s

    this.throttle      = 0;
    this.rotatingLeft  = false;
    this.rotatingRight = false;

    this.status = 'flying'; // 'flying' | 'landed' (ship) | 'caught' (booster) | 'ditched' (booster divert) | 'crashed'

    this.isShip  = (cfg.name === 'SHIP');
    this.isLunar = (cfg.name === 'LUNAR');

    // --- All physics constants come from the mode config (config.js) ---

    this.GRAVITY          = cfg.gravity;
    this.DRY_MASS         = cfg.dryMass;
    this.fuel             = cfg.startFuel;
    this.maxFuel          = cfg.maxFuel;
    this.THRUST_FORCE     = cfg.thrustForce;
    this.ISP              = cfg.isp;
    this.G0               = 9.81;
    this.FUEL_RATE        = cfg.thrustForce / (cfg.isp * 9.81);  // kg/s at full throttle
    this.MAX_ANG_RATE     = cfg.maxAngRate;
    // ROT_ACCEL: constant for lunar RCS; for Starship/Booster getRotAuthority() is velocity-dependent.
    this.ROT_ACCEL        = cfg.rotAccel || 0.10;
    this.MIN_THROTTLE     = cfg.minThrottle;
    this.MAX_VAR_THROTTLE = cfg.maxVarThrottle;

    // Safe landing / catch constraints (read by autopilot and HUD)
    this.MAX_LAND_VY  = cfg.maxLandVy;
    this.MAX_LAND_VX  = cfg.maxLandVx;
    this.MAX_LAND_ANG = cfg.maxLandAng;

    // Local y-coordinate of foot contact points (from CoM, downward positive).
    // Used by autopilot for terrain clearance calculation.
    this.FOOT_LOCAL_Y = this.isLunar ? 14 : (this.isShip ? 16 : 20);

    // Set by _checkCollision() on a failed contact; read by game.js for overlay text.
    this.crashReason = null;

    // Per-engine model — each engine can fail independently.
    this.engines = cfg.engines.map(e => ({
      alive:    true,
      throttle: 0,
      gimbal:   0,       // radians; Stage 8 will use this for compensation
      xOffset:  e.xOffset,
      yOffset:  e.yOffset,
    }));
    this.THRUST_PER_ENGINE = cfg.thrustForce / cfg.engines.length;
    this.FUEL_RATE_PER_ENG = this.FUEL_RATE  / cfg.engines.length;
    this.MOI               = cfg.momentOfInertia;  // effective pitching MOI factor (m)
    this.FAILURE_PROB      = cfg.engineFailureProb;
    this.FAILURE_ALT       = cfg.failureAltitude;
    this._engineFlash      = [];  // { eng, timer } — brief burst drawn on failure frame

    // Maximum engine gimbal angle (radians).  Used by setEngineCommands() for
    // supplementary torque correction after failure redistribution.
    this.MAX_GIMBAL = 5 * Math.PI / 180;

    // Atmospheric drag — Earth sea-level air at Starbase (Stage 9).
    // Lunar has no atmosphere; set AIR_DENSITY = 0 to disable drag.
    // F_drag = -½ ρ Cd A v|v|  (signed quadratic, always opposes velocity)
    // At 30 m/s: ~34 kN (small vs gravity); at 100 m/s: ~374 kN (~15 % of gravity at dry mass).
    this.AIR_DENSITY = this.isLunar ? 0 : 1.2;   // kg/m³
    this.DRAG_CD     = 0.4;   // dimensionless
    this.DRAG_AREA   = 78;    // m²  — ~9 m diameter circular cross-section

    // Torque command [-1, +1] set each frame by the autopilot via setEngineCommands().
    // Resets to 0 in update() after being applied.  Manual play leaves it at 0.
    this._torqueCmd = 0;

    // Landing leg deployment fraction (SHIP only).
    // Animates 0 → 1 when altitude drops below 100 m during descent.
    this.legDeployFrac = 0;

    // User-injectable failures toggled from the systems schematic panel.
    // gridFinFailed: removes aero authority (Booster/Ship) — gimbals still work.
    // rcsFailed:     disables manual RCS rotation (Lunar).
    this.gridFinFailed = false;
    this.rcsFailed     = false;

    this.particles = [];  // exhaust plume
    this.debris    = [];  // crash fragments
  }

  update(dt, terrain) {
    // Advance exhaust particles even after landing/crash so they fade out naturally.
    this.particles = this.particles
      .map(p => ({
        ...p,
        x:    p.x  + p.vx * dt,
        y:    p.y  + p.vy * dt,
        vy:   p.vy + this.GRAVITY * dt,
        life: p.life - dt,
      }))
      .filter(p => p.life > 0);

    // Decay engine failure flash effects.
    this._engineFlash = this._engineFlash
      .map(f => ({ ...f, timer: f.timer - dt }))
      .filter(f => f.timer > 0);

    // Advance crash debris fragments.
    this.debris = this.debris
      .map(d => ({
        ...d,
        x:          d.x  + d.vx * dt,
        y:          d.y  + d.vy * dt,
        vy:         d.vy + this.GRAVITY * dt,
        angle:      d.angle + d.angularVel * dt,
        life:       d.life - dt,
      }))
      .filter(d => d.life > 0);

    if (this.status !== 'flying') return;

    // Compute mass once for the whole physics step (fuel change within the engine
    // loop is negligible at typical frame rates).
    const mass = this.DRY_MASS + this.fuel;

    // Gravity
    this.vy += this.GRAVITY * dt;

    // Atmospheric drag — quadratic, signed so it always opposes velocity.
    {
      const k = 0.5 * this.AIR_DENSITY * this.DRAG_CD * this.DRAG_AREA / mass;
      this.vx -= k * this.vx * Math.abs(this.vx) * dt;
      this.vy -= k * this.vy * Math.abs(this.vy) * dt;
    }

    // Landing leg deployment (SHIP only): animate from stowed → deployed when
    // altitude drops below 100 m.  Deployment takes ~1.5 s.
    if (this.isShip) {
      const alt = this.getAltitude(terrain);
      if (alt < 100) {
        this.legDeployFrac = Math.min(1, this.legDeployFrac + dt / 1.5);
      }
    }

    // Random engine failure — only at low altitude and only if 2+ engines survive.
    // Failure check runs BEFORE distribution so that redistribution in the same
    // frame already reflects the new alive state.
    const aliveCount = this.engines.filter(e => e.alive).length;
    if (aliveCount >= 2 && this.FAILURE_PROB > 0 && this.throttle > 0 && this.fuel > 0) {
      const alt = this.getAltitude(terrain);
      if (alt < this.FAILURE_ALT) {
        for (const eng of this.engines) {
          if (!eng.alive) continue;
          if (Math.random() < this.FAILURE_PROB) {
            eng.alive = false;
            this._engineFlash.push({ eng, timer: 0.4 });
            break;  // at most one failure per frame
          }
        }
      }
    }

    // Distribute commanded throttle with failure compensation and gimbal.
    // this._torqueCmd is set by the autopilot via setEngineCommands(); 0 for manual play.
    this._distributeThrust(this._torqueCmd);
    this._torqueCmd = 0;  // consumed; autopilot re-sets it next frame

    // Per-engine thrust + asymmetric torque.
    let anyFiring = false;
    for (const eng of this.engines) {
      if (!eng.alive || eng.throttle <= 0 || this.fuel <= 0) continue;
      anyFiring = true;
      const thrust   = this.THRUST_PER_ENGINE * eng.throttle;
      const engAngle = this.angle + eng.gimbal;
      const accel    = thrust / mass;
      this.vx        += Math.sin(engAngle)  * accel * dt;
      this.vy        -= Math.cos(engAngle)  * accel * dt;
      // 2D cross-product torque in canvas frame (x right, y down, CW positive ω):
      //   τ  = r × F  =  xOffset * F_y  -  FOOT_LOCAL_Y * F_x
      //      = xOffset * (-cos g)  -  FOOT_LOCAL_Y * (-sin g)   [body-frame thrust]
      //   Δω = +τ/I  →  angularVel -= -(xOffset cos g - FOOT_LOCAL_Y sin g) / I
      //              →  angularVel -= (xOffset cos g - FOOT_LOCAL_Y sin g) * accel / MOI
      // SIGN NOTE: FOOT_LOCAL_Y term is SUBTRACTED, not added.
      // xOffset term: asymmetric thrust from off-centre engine position.
      // FOOT_LOCAL_Y term: lever-arm torque from gimbal deflection — positive gimbal
      //   (nozzle right → thrust left at base) increases CW rotation (nose right).
      this.angularVel -= (eng.xOffset * Math.cos(eng.gimbal) - this.FOOT_LOCAL_Y * Math.sin(eng.gimbal)) * accel * dt / this.MOI;
      this.fuel        = Math.max(0, this.fuel - this.FUEL_RATE_PER_ENG * eng.throttle * dt);
    }
    if (anyFiring) this._spawnExhaust();

    // Grid fin / flap / RCS attitude control.
    // rcsFailed disables manual rotation input (Lunar); gridFinFailed is already
    // handled in getRotAuthority() by stripping the aero component.
    if (!this.rcsFailed) {
      const auth = this.getRotAuthority();
      if (this.rotatingLeft)  this.angularVel -= auth * dt;
      if (this.rotatingRight) this.angularVel += auth * dt;
    }

    this.angularVel = Math.max(-this.MAX_ANG_RATE, Math.min(this.MAX_ANG_RATE, this.angularVel));
    this.angularVel *= Math.pow(0.995, dt * 60);  // slight damping
    this.angle += this.angularVel * dt;

    // Integrate position
    this.x += this.vx * dt;
    this.y += this.vy * dt;

    // Wrap horizontally
    if (this.x < -30) this.x += terrain.width + 60;
    if (this.x > terrain.width + 30) this.x -= terrain.width + 60;

    this._checkCollision(terrain);
  }

  _spawnExhaust() {
    const cos    = Math.cos(this.angle);
    const sin    = Math.sin(this.angle);
    const spread = this.isShip ? 0.7 : (this.isLunar ? 0.5 : 1.1);
    const count  = this.isShip ? 1   : 1;  // particles per engine per frame

    for (const eng of this.engines) {
      if (!eng.alive || eng.throttle <= 0 || this.fuel <= 0) continue;

      // Nozzle position in world space (local xOffset, FOOT_LOCAL_Y)
      const nx = this.x + eng.xOffset * cos - this.FOOT_LOCAL_Y * sin;
      const ny = this.y + eng.xOffset * sin + this.FOOT_LOCAL_Y * cos;
      const engAngle = this.angle + eng.gimbal;

      for (let i = 0; i < count; i++) {
        const s     = (Math.random() - 0.5) * spread;
        const speed = 35 + Math.random() * 25;
        this.particles.push({
          x:    nx + (Math.random() - 0.5) * 3,
          y:    ny + (Math.random() - 0.5) * 3,
          vx:  -Math.sin(engAngle + s) * speed + this.vx * 0.25,
          vy:   Math.cos(engAngle + s) * speed + this.vy * 0.25,
          life:    0.30 + Math.random() * 0.30,
          maxLife: 0.60,
        });
      }
    }
  }

  // World-space foot contact points.
  // LUNAR:   LM pad feet at local (±18, +14).
  // SHIP:    leg feet at local (±16, +16).
  // BOOSTER: base contacts at local (±4, +20) — Mechazilla catch in Stage 6.
  _getFeet() {
    const pts = this.isLunar  ? [[-18, 14], [18, 14]]
              : this.isShip   ? [[-16, 16], [16, 16]]
              :                 [[-4,  20], [ 4, 20]];
    const cos = Math.cos(this.angle), sin = Math.sin(this.angle);
    return pts.map(([lx, ly]) => ({
      x: this.x + lx * cos - ly * sin,
      y: this.y + lx * sin + ly * cos,
    }));
  }

  // Contact points used for Mechazilla arm catch — body base, not leg tips.
  // SHIP arms grip the fuselage; BOOSTER arms grip the engine base spread.
  _getCatchPoints() {
    const pts = this.isShip ? [[-3, 16], [3, 16]] : [[-4, 20], [4, 20]];
    const cos = Math.cos(this.angle), sin = Math.sin(this.angle);
    return pts.map(([lx, ly]) => ({
      x: this.x + lx * cos - ly * sin,
      y: this.y + lx * sin + ly * cos,
    }));
  }

  // World-space body hull points for terrain collision (non-foot impact = crash).
  _getBodyHullPoints() {
    if (this.isLunar) {
      // Foot tips (±18, 14) are handled separately in _checkLunarLanding via _getFeet().
      // The hull check covers the body itself — body contacts terrain = tilt crash.
      const pts = [
        [  0, -14],              // top of ascent stage
        [ -6, -10], [ 6, -10],   // ascent stage upper shoulders
        [ -6,  -2], [ 6,  -2],   // ascent stage lower
        [ -8,   0], [ 8,   0],   // shoulder to descent stage
        [-10,   2], [10,   2],   // descent stage top
        [-10,  12], [10,  12],   // descent stage bottom
      ];
      const cos = Math.cos(this.angle), sin = Math.sin(this.angle);
      return pts.map(([lx, ly]) => ({
        x: this.x + lx * cos - ly * sin,
        y: this.y + lx * sin + ly * cos,
      }));
    }
    const pts = this.isShip ? [
      // Nose
      [  0, -16],
      [ -4, -10], [ 4, -10],
      // Body sides
      [ -4,  -4], [ 4,  -4],
      [ -4,   4], [ 4,   4],
      [ -4,  12], [ 4,  12],
      // Aft flap tips (the furthest-protruding parts)
      [-13,  +8], [13,  +8],
    ] : [
      // Top
      [  0, -20],
      [ -4, -20], [ 4, -20],
      // Body sides
      [ -4, -10], [ 4, -10],
      [ -4,   0], [ 4,   0],
      [ -4, +10], [ 4, +10],
      // Grid fin tips
      [-12, -16], [12, -16],
    ];
    const cos = Math.cos(this.angle), sin = Math.sin(this.angle);
    return pts.map(([lx, ly]) => ({
      x: this.x + lx * cos - ly * sin,
      y: this.y + lx * sin + ly * cos,
    }));
  }

  _checkCollision(terrain) {
    if (this.isShip)        this._checkShipLanding(terrain);
    else if (this.isLunar)  this._checkLunarLanding(terrain);
    else                    this._checkArmsCatch(terrain);
  }

  // ── SHIP: leg contact with flat ground ────────────────────────────────────
  _checkShipLanding(terrain) {
    // Body hull sanity check — catches extreme-tilt ground impacts before feet do.
    for (const pt of this._getBodyHullPoints()) {
      if (pt.y >= terrain.getHeightAt(pt.x)) {
        this.crashReason = 'tilt';
        this.status      = 'crashed';
        this.angularVel  = (Math.random() - 0.5) * 5;
        this._spawnDebris();
        return;
      }
    }

    const feet = this._getFeet();
    for (const foot of feet) {
      if (foot.y < terrain.getHeightAt(foot.x)) continue;

      const angleDeg = this.angle * 180 / Math.PI;
      const normAng  = Math.abs(((angleDeg + 180) % 360) - 180);
      const fxs      = feet.map(f => f.x);
      const onPad    = terrain.isOnLandingPad(Math.min(...fxs), Math.max(...fxs));

      if (onPad && this.vy < this.MAX_LAND_VY && Math.abs(this.vx) < this.MAX_LAND_VX && normAng < this.MAX_LAND_ANG) {
        this.status     = 'landed';
        this.vx         = this.vy = this.angularVel = 0;
        this.y = terrain.getHeightAt(this.x) - this.FOOT_LOCAL_Y * Math.cos(this.angle);
      } else {
        this.crashReason = !onPad       ? 'missed_pad'
                         : normAng >= this.MAX_LAND_ANG ? 'tilt'
                         : 'overspeed';
        this.status      = 'crashed';
        this.angularVel  = (Math.random() - 0.5) * 5;
        this._spawnDebris();
      }
      return;
    }
  }

  // ── LUNAR: LM pad feet contact procedural terrain ────────────────────────
  _checkLunarLanding(terrain) {
    // Body hull sanity check — catches extreme-tilt surface contacts.
    for (const pt of this._getBodyHullPoints()) {
      if (pt.y >= terrain.getHeightAt(pt.x)) {
        this.crashReason = 'tilt';
        this.status      = 'crashed';
        this.angularVel  = (Math.random() - 0.5) * 5;
        this._spawnDebris();
        return;
      }
    }

    const feet = this._getFeet();
    for (const foot of feet) {
      if (foot.y < terrain.getHeightAt(foot.x)) continue;

      const angleDeg = this.angle * 180 / Math.PI;
      const normAng  = Math.abs(((angleDeg + 180) % 360) - 180);
      const fxs      = feet.map(f => f.x);
      const onPad    = terrain.isOnLandingPad(Math.min(...fxs), Math.max(...fxs));

      if (onPad && this.vy < this.MAX_LAND_VY && Math.abs(this.vx) < this.MAX_LAND_VX && normAng < this.MAX_LAND_ANG) {
        this.status     = 'landed';
        this.vx         = this.vy = this.angularVel = 0;
        this.y = terrain.getHeightAt(this.x) - this.FOOT_LOCAL_Y * Math.cos(this.angle);
      } else {
        this.crashReason = !onPad                        ? 'missed_pad'
                         : normAng >= this.MAX_LAND_ANG  ? 'tilt'
                         :                                 'overspeed';
        this.status      = 'crashed';
        this.angularVel  = (Math.random() - 0.5) * 5;
        this._spawnDebris();
      }
      return;
    }
  }

  // ── BOOSTER: base contacts Mechazilla catch arms (or water surface on divert) ──
  // Uses _getCatchPoints() (body base) rather than _getFeet() (leg tips) so
  // the arm span doesn't need to accommodate deployed legs.
  _checkArmsCatch(terrain) {
    const pts     = this._getCatchPoints();
    const ptsMaxY = Math.max(...pts.map(p => p.y));

    // ── Normal arm-catch (skipped when water divert is active) ───────────────
    if (!terrain.divertActive && ptsMaxY >= terrain.catchZone.y) {
      const pxs      = pts.map(p => p.x);
      const onArms   = terrain.isOnLandingPad(Math.min(...pxs), Math.max(...pxs));
      const angleDeg = this.angle * 180 / Math.PI;
      const normAng  = Math.abs(((angleDeg + 180) % 360) - 180);

      if (onArms && this.vy < this.MAX_LAND_VY && Math.abs(this.vx) < this.MAX_LAND_VX && normAng < this.MAX_LAND_ANG) {
        this.status = 'caught';
        this.vx     = this.vy = this.angularVel = 0;
        this.y      = terrain.catchZone.y - this.FOOT_LOCAL_Y * Math.cos(this.angle);
        return;
      }

      // Missed / out-of-limits — record WHY the catch failed (only on first pass
      // through the arm zone), then keep falling toward the ground.
      if (!this.crashReason) {
        this.crashReason = !onArms                    ? 'missed_arms'
                         : normAng >= this.MAX_LAND_ANG ? 'tilt'
                         : 'overspeed';
      }
      // Fall through — ground impact check below handles the final crash.
    }

    // ── Ground / water surface impact ────────────────────────────────────────
    if (ptsMaxY >= terrain.getHeightAt(this.x)) {
      if (terrain.divertActive) {
        // Soft-landing check for water ditching.
        const pxs      = pts.map(p => p.x);
        const inZone   = terrain.isOnLandingPad(Math.min(...pxs), Math.max(...pxs));
        const angleDeg = this.angle * 180 / Math.PI;
        const normAng  = Math.abs(((angleDeg + 180) % 360) - 180);

        if (inZone && this.vy < this.MAX_LAND_VY && Math.abs(this.vx) < this.MAX_LAND_VX && normAng < this.MAX_LAND_ANG) {
          this.status = 'ditched';
          this.vx = this.vy = this.angularVel = 0;
          this.y  = terrain.getHeightAt(this.x) - this.FOOT_LOCAL_Y * Math.cos(this.angle);
          return;
        }
        // Divert but failed soft-landing constraints — still a crash.
        if (!this.crashReason) this.crashReason = 'ditching_failed';
      } else {
        if (!this.crashReason) this.crashReason = 'ground_impact';
      }
      this.status     = 'crashed';
      this.angularVel = (Math.random() - 0.5) * 5;
      this._spawnDebris();
    }
  }

  _spawnDebris() {
    if (this.isLunar) {
      const lunarSegs = [
        // Ascent stage
        [[ 0,-14],[-4,-13]], [[ 0,-14],[ 4,-13]],
        [[-6,-10],[ 6,-10]],
        [[-6,-10],[-6, -2]], [[ 6,-10],[ 6, -2]],
        [[-6, -2],[ 8,  0]], [[ 6, -2],[ 8,  0]],
        // Windows
        [[-3, -9],[-1, -7]], [[ 1, -7],[ 3, -9]],
        // Descent stage
        [[-8,  0],[-10,  2]], [[ 8,  0],[10,  2]],
        [[-10,  2],[-10, 12]], [[10,  2],[10, 12]],
        [[-10, 12],[10,  12]],
        // Engine nozzle
        [[-3, 10],[-5, 14]], [[ 3, 10],[ 5, 14]],
        [[-5, 14],[ 5, 14]],
        // Landing legs
        [[-8,  8],[-18, 14]], [[ 8,  8],[18, 14]],
        [[-5,  4],[-18, 14]], [[ 5,  4],[18, 14]],
        [[-20,14],[-14, 14]], [[14,  14],[20, 14]],
      ];
      const cos = Math.cos(this.angle), sin = Math.sin(this.angle);
      for (const [[ax, ay], [bx, by]] of lunarSegs) {
        const mx = (ax + bx) / 2, my = (ay + by) / 2;
        const wx = this.x + mx * cos - my * sin;
        const wy = this.y + mx * sin + my * cos;
        const hlx = (bx - ax) / 2, hly = (by - ay) / 2;
        const scatterA = Math.random() * Math.PI * 2;
        const speed    = 10 + Math.random() * 20;
        this.debris.push({
          x: wx, y: wy,
          vx: this.vx * 0.25 + Math.cos(scatterA) * speed,
          vy: this.vy * 0.20 + Math.sin(scatterA) * speed - 10 - Math.random() * 12,
          angle:      this.angle,
          angularVel: (Math.random() - 0.5) * 9,
          lx0: -hlx, ly0: -hly,
          lx1:  hlx, ly1:  hly,
          life:    1.6 + Math.random() * 1.2,
          maxLife: 2.8,
        });
      }
      return;
    }
    const segs = this.isShip ? [
      // Nose cone
      [[ 0, -16], [-4, -10]],
      [[ 0, -16], [ 4, -10]],
      [[-4, -10], [ 4, -10]],
      // Body outline
      [[-4, -10], [-4,  12]],
      [[ 4, -10], [ 4,  12]],
      [[-4,  12], [ 4,  12]],
      // Engine section
      [[-4,  12], [-3,  16]],
      [[ 4,  12], [ 3,  16]],
      [[-3,  16], [ 3,  16]],
      // Right canard fin
      [[ 4,  -8], [9,  -6]],
      [[ 9,  -6], [8,  -2]],
      [[ 8,  -2], [4,  -2]],
      // Left canard fin
      [[-4,  -8], [-9,  -6]],
      [[-9,  -6], [-8,  -2]],
      [[-8,  -2], [-4,  -2]],
      // Right aft flap
      [[ 4,   4], [13,   8]],
      [[13,   8], [12,  14]],
      [[12,  14], [ 4,  14]],
      // Left aft flap
      [[-4,   4], [-13,  8]],
      [[-13,  8], [-12, 14]],
      [[-12, 14], [ -4, 14]],
      // Right landing leg
      [[ 4,  10], [16,  16]],
      [[ 3,   4], [16,  16]],
      [[12,  16], [20,  16]],
      // Left landing leg
      [[-4,  10], [-16, 16]],
      [[-3,   4], [-16, 16]],
      [[-12, 16], [-20, 16]],
    ] : [
      // Body outline
      [[-4, -20], [ 4, -20]],
      [[ 4, -20], [ 4,  20]],
      [[ 4,  20], [-4,  20]],
      [[-4,  20], [-4, -20]],
      [[-4,    0], [ 4,   0]],  // color seam
      // Right grid fin
      [[ 4, -18], [12, -18]],
      [[12, -18], [12, -12]],
      [[12, -12], [ 4, -13]],
      // Left grid fin
      [[-4, -18], [-12, -18]],
      [[-12,-18], [-12, -12]],
      [[-12,-12], [ -4, -13]],
      // Engine nozzle stubs
      [[-4,  18], [-4,  22]],
      [[ 0,  18], [ 0,  22]],
      [[ 4,  18], [ 4,  22]],
    ];

    const cos = Math.cos(this.angle), sin = Math.sin(this.angle);

    for (const [[ax, ay], [bx, by]] of segs) {
      const mx = (ax + bx) / 2;
      const my = (ay + by) / 2;
      const wx = this.x + mx * cos - my * sin;
      const wy = this.y + mx * sin + my * cos;
      const hlx = (bx - ax) / 2;
      const hly = (by - ay) / 2;

      const scatterA = Math.random() * Math.PI * 2;
      const speed    = 12 + Math.random() * 25;

      this.debris.push({
        x: wx, y: wy,
        vx: this.vx * 0.25 + Math.cos(scatterA) * speed,
        vy: this.vy * 0.20 + Math.sin(scatterA) * speed - 12 - Math.random() * 15,
        angle:      this.angle,
        angularVel: (Math.random() - 0.5) * 9,
        lx0: -hlx, ly0: -hly,
        lx1:  hlx, ly1:  hly,
        life:    1.6 + Math.random() * 1.2,
        maxLife: 2.8,
      });
    }
  }

  /**
   * Velocity-proportional attitude control authority (rad/s²).
   *
   * Engine gimbaling provides a fixed base at any speed; grid fins and body
   * flaps add authority proportional to airspeed (dynamic pressure).
   *
   *   authority = 0.04  +  0.001 × |v|
   *     0.04 rad/s² — engine gimbal base (speed-independent)
   *     0.001 rad/s² per m/s — aerodynamic surfaces
   *
   *   At   0 m/s:  0.040 rad/s²  (engine gimbal only — sluggish near hover)
   *   At  30 m/s:  0.070 rad/s²  (grid fins becoming effective)
   *   At 100 m/s:  0.140 rad/s²  (fully aerodynamic)
   *
   * Exposed so the autopilot can scale its attitude deadband to match.
   */
  getRotAuthority() {
    // Lunar RCS: constant authority regardless of airspeed (no aero surfaces in vacuum).
    if (this.isLunar) return this.ROT_ACCEL;
    // Starship/Booster: engine gimbal base + velocity-dependent grid fin authority.
    // gridFinFailed removes the aero component — only base gimbal remains.
    if (this.gridFinFailed) return 0.04;
    return 0.04 + 0.001 * Math.hypot(this.vx, this.vy);
  }

  // Minimum clearance from any foot contact point to the terrain below it.
  getAltitude(terrain) {
    let min = Infinity;
    for (const foot of this._getFeet()) {
      min = Math.min(min, terrain.getHeightAt(foot.x) - foot.y);
    }
    return Math.max(0, min);
  }

  // =========================================================================
  // Engine command distribution (Stage 8)
  // =========================================================================

  /**
   * Distribute this.throttle across alive engines, applying asymmetric weighting
   * to compensate for failed engines, then apply gimbal for torque correction.
   *
   * Called internally from update() every physics frame.  Not intended for
   * direct external calls — use setEngineCommands() instead.
   *
   * @param {number} torqueCmd  Normalised desired torque [-1, +1].
   *                            negative → CCW (nose left), positive → CW (nose right).
   */
  _distributeThrust(torqueCmd = 0) {
    const alive = this.engines.filter(e => e.alive);
    const na    = alive.length;

    if (na === 0) {
      this.engines.forEach(e => { e.throttle = 0; e.gimbal = 0; });
      return;
    }

    if (na === this.engines.length) {
      // All engines alive — equal distribution, no compensation needed.
      this.engines.forEach(e => {
        e.throttle = this.throttle;
        e.gimbal   = this.throttle > 0 ? torqueCmd * this.MAX_GIMBAL : 0;
      });
      return;
    }

    // One or more engines failed — redistribute for the standard 3-engine config.
    if (this.engines.length === 3) {
      const [L, C, R] = this.engines;

      if (!L.alive && C.alive && R.alive) {
        // Left failed: bias thrust toward center (65 %) to reduce CW torque from right.
        L.throttle = 0;
        C.throttle = Math.min(1.0, this.throttle * 1.95);  // 3 × 0.65
        R.throttle = Math.min(1.0, this.throttle * 1.05);  // 3 × 0.35
      } else if (L.alive && C.alive && !R.alive) {
        // Right failed: mirror — bias toward center to reduce CCW torque.
        L.throttle = Math.min(1.0, this.throttle * 1.05);  // 3 × 0.35
        C.throttle = Math.min(1.0, this.throttle * 1.95);  // 3 × 0.65
        R.throttle = 0;
      } else if (L.alive && !C.alive && R.alive) {
        // Center failed: symmetric pair — no net engine torque, easiest case.
        L.throttle = Math.min(1.0, this.throttle * 1.5);   // 3 × 0.5
        C.throttle = 0;
        R.throttle = Math.min(1.0, this.throttle * 1.5);
      } else {
        // Single engine or unexpected combination: scale proportionally.
        const scale = this.engines.length / na;
        this.engines.forEach(e => {
          e.throttle = e.alive ? Math.min(1.0, this.throttle * scale) : 0;
        });
      }
    } else {
      // Generic fallback for non-3-engine configurations.
      const scale = this.engines.length / na;
      this.engines.forEach(e => {
        e.throttle = e.alive ? Math.min(1.0, this.throttle * scale) : 0;
      });
    }

    // Apply supplementary gimbal torque to all alive firing engines.
    this.engines.forEach(e => {
      e.gimbal = (e.alive && e.throttle > 0) ? torqueCmd * this.MAX_GIMBAL : 0;
    });
  }

  /**
   * Set commanded throttle and torque, immediately redistributing across
   * alive engines.  Called by the autopilot each frame instead of setting
   * lander.throttle directly; also available for direct control.
   *
   * The redistribution will be re-applied in update() after the failure check,
   * so any engine that fails this frame gets correctly excluded.
   *
   * @param {number} totalThrottle  Desired overall throttle fraction [0, 1].
   * @param {number} torqueCmd      Desired torque [-1, +1]; applied as gimbal.
   */
  setEngineCommands(totalThrottle, torqueCmd = 0) {
    this.throttle   = totalThrottle;
    this._torqueCmd = torqueCmd;
    this._distributeThrust(torqueCmd);
  }

  // =========================================================================
  // Rendering
  // =========================================================================

  draw(ctx) {
    // Exhaust particles
    for (const p of this.particles) {
      const a = p.life / p.maxLife;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 1.2 + a * 1.4, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(255,${Math.floor(100 + 120 * a)},${Math.floor(20 + 40 * a)},${(a * 0.85).toFixed(2)})`;
      ctx.fill();
    }

    // Crash debris — tumbling line-segment fragments
    if (this.status === 'crashed') {
      for (const d of this.debris) {
        const alpha = d.life / d.maxLife;
        const c = Math.cos(d.angle), s = Math.sin(d.angle);
        ctx.beginPath();
        ctx.moveTo(d.x + d.lx0 * c - d.ly0 * s, d.y + d.lx0 * s + d.ly0 * c);
        ctx.lineTo(d.x + d.lx1 * c - d.ly1 * s, d.y + d.lx1 * s + d.ly1 * c);
        ctx.strokeStyle = `rgba(255,${Math.floor(90 + 80 * alpha)},${Math.floor(30 * alpha)},${alpha.toFixed(2)})`;
        ctx.lineWidth   = 1.5;
        ctx.stroke();
      }
      return;
    }

    ctx.save();
    ctx.translate(this.x, this.y);
    ctx.rotate(this.angle);

    if (this.isShip)        this._drawShip(ctx);
    else if (this.isLunar)  this._drawLunar(ctx);
    else                    this._drawBooster(ctx);

    ctx.restore();
  }

  // ── SHIP — Starship upper stage ────────────────────────────────────────────
  _drawShip(ctx) {
    // RCS cold-gas jets
    if (this.rotatingLeft || this.rotatingRight) {
      const jl = 3 + Math.random() * 4;
      ctx.fillStyle = `rgba(160,215,255,${(0.75 + Math.random() * 0.2).toFixed(2)})`;
      if (this.rotatingLeft) {
        // top-right fires right
        ctx.beginPath(); ctx.moveTo( 4,-8); ctx.lineTo( 4+jl,-10); ctx.lineTo( 4+jl,-6); ctx.closePath(); ctx.fill();
        // bottom-left fires left
        ctx.beginPath(); ctx.moveTo(-4, 8); ctx.lineTo(-4-jl,  6); ctx.lineTo(-4-jl,10); ctx.closePath(); ctx.fill();
      }
      if (this.rotatingRight) {
        // top-left fires left
        ctx.beginPath(); ctx.moveTo(-4,-8); ctx.lineTo(-4-jl,-10); ctx.lineTo(-4-jl,-6); ctx.closePath(); ctx.fill();
        // bottom-right fires right
        ctx.beginPath(); ctx.moveTo( 4, 8); ctx.lineTo( 4+jl,  6); ctx.lineTo( 4+jl,10); ctx.closePath(); ctx.fill();
      }
    }

    // Per-engine flames
    for (const eng of this.engines) {
      if (!eng.alive || eng.throttle <= 0 || this.fuel <= 0) continue;
      const fl    = (8 + Math.random() * 12) * eng.throttle;
      const alpha = 0.65 + 0.35 * eng.throttle;
      const ex    = eng.xOffset;
      ctx.beginPath();
      ctx.moveTo(ex - 1.5, 16); ctx.lineTo(ex, 16 + fl); ctx.lineTo(ex + 1.5, 16);
      ctx.strokeStyle = `rgba(255,200,50,${alpha.toFixed(2)})`;
      ctx.lineWidth   = 1 + eng.throttle;
      ctx.stroke();
    }

    // Engine failure flash — bright white-orange burst
    for (const f of this._engineFlash) {
      const t = f.timer / 0.4;
      ctx.beginPath();
      ctx.arc(f.eng.xOffset, 14, 6 * t, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(255,240,180,${t.toFixed(2)})`;
      ctx.fill();
    }

    // Landing legs — animate from stowed (flush against body) to deployed.
    // legDeployFrac: 0 = stowed, 1 = fully deployed (current geometry).
    // Stowed: foot x = ±6 (near-vertical); Deployed: foot x = ±16 (spread).
    {
      const f   = this.legDeployFrac;
      const fxA = 6 + f * 10;   // foot attachment x: 6 → 16
      ctx.strokeStyle = '#888899';
      ctx.lineWidth   = 1.5;
      for (const s of [-1, 1]) {
        const fx = s * fxA;
        const fy = 16;
        ctx.beginPath(); ctx.moveTo(s * 4, 10); ctx.lineTo(fx, fy); ctx.stroke();      // main strut
        ctx.beginPath(); ctx.moveTo(s * 3,  4); ctx.lineTo(fx, fy); ctx.stroke();      // brace
        ctx.beginPath(); ctx.moveTo(fx - s * 3, fy); ctx.lineTo(fx + s * 5, fy); ctx.stroke();  // foot pad
      }
    }

    // Body fill — black stainless with nose cap
    ctx.fillStyle = '#111111';
    ctx.beginPath();
    ctx.moveTo(0, -16);
    ctx.lineTo( 4, -10);
    ctx.lineTo( 4,  12);
    ctx.lineTo( 3,  16);
    ctx.lineTo(-3,  16);
    ctx.lineTo(-4,  12);
    ctx.lineTo(-4, -10);
    ctx.closePath();
    ctx.fill();

    // Nose cap — bare stainless steel (silver)
    ctx.fillStyle = '#aaaaaa';
    ctx.beginPath();
    ctx.moveTo(0, -16); ctx.lineTo(4, -10); ctx.lineTo(-4, -10); ctx.closePath();
    ctx.fill();

    // Nose seam
    ctx.strokeStyle = '#888888';
    ctx.lineWidth   = 0.7;
    ctx.beginPath(); ctx.moveTo(-4, -10); ctx.lineTo(4, -10); ctx.stroke();

    // Body outline
    ctx.strokeStyle = '#333333';
    ctx.lineWidth   = 0.8;
    ctx.beginPath();
    ctx.moveTo(0, -16);
    ctx.lineTo( 4, -10); ctx.lineTo( 4,  12); ctx.lineTo( 3,  16);
    ctx.lineTo(-3,  16); ctx.lineTo(-4,  12); ctx.lineTo(-4, -10);
    ctx.closePath();
    ctx.stroke();

    // Heat shield tile lines on lower body
    ctx.strokeStyle = '#1e1e1e';
    ctx.lineWidth   = 0.5;
    for (let ty = -4; ty <= 10; ty += 4) {
      ctx.beginPath(); ctx.moveTo(-4, ty); ctx.lineTo(4, ty); ctx.stroke();
    }
    ctx.beginPath(); ctx.moveTo(0, -4); ctx.lineTo(0, 12); ctx.stroke();

    // Nozzle bell
    ctx.strokeStyle = '#555566';
    ctx.lineWidth   = 1.5;
    ctx.beginPath();
    ctx.moveTo(-3, 12); ctx.lineTo(-4, 16); ctx.lineTo(4, 16); ctx.lineTo(3, 12);
    ctx.stroke();

    // Canard fins (top — smaller)
    ctx.lineWidth = 0.7;
    for (const s of [-1, 1]) {
      ctx.fillStyle   = '#2e2e2e';
      ctx.strokeStyle = '#555555';
      ctx.beginPath();
      ctx.moveTo(s *  4, -8);
      ctx.lineTo(s *  9, -6);
      ctx.lineTo(s *  8, -2);
      ctx.lineTo(s *  4, -2);
      ctx.closePath();
      ctx.fill(); ctx.stroke();
    }

    // Aft flaps (bottom — larger control surfaces)
    for (const s of [-1, 1]) {
      ctx.fillStyle   = '#232323';
      ctx.strokeStyle = '#555555';
      ctx.lineWidth   = 0.7;
      ctx.beginPath();
      ctx.moveTo(s *  4,  4);
      ctx.lineTo(s * 13,  8);
      ctx.lineTo(s * 12, 14);
      ctx.lineTo(s *  4, 14);
      ctx.closePath();
      ctx.fill(); ctx.stroke();
    }
  }

  // ── BOOSTER — Super Heavy ──────────────────────────────────────────────────
  _drawBooster(ctx) {
    // RCS cold-gas jets
    if (this.rotatingLeft || this.rotatingRight) {
      const jl = 3 + Math.random() * 5;
      ctx.fillStyle = `rgba(160,215,255,${(0.75 + Math.random() * 0.2).toFixed(2)})`;
      if (this.rotatingLeft) {
        ctx.beginPath(); ctx.moveTo( 4,-12); ctx.lineTo( 4+jl,-14); ctx.lineTo( 4+jl,-10); ctx.closePath(); ctx.fill();
        ctx.beginPath(); ctx.moveTo(-4,+12); ctx.lineTo(-4-jl, +10); ctx.lineTo(-4-jl,+14); ctx.closePath(); ctx.fill();
      }
      if (this.rotatingRight) {
        ctx.beginPath(); ctx.moveTo(-4,-12); ctx.lineTo(-4-jl,-14); ctx.lineTo(-4-jl,-10); ctx.closePath(); ctx.fill();
        ctx.beginPath(); ctx.moveTo( 4,+12); ctx.lineTo( 4+jl, +10); ctx.lineTo( 4+jl,+14); ctx.closePath(); ctx.fill();
      }
    }

    // Per-engine flames
    for (const eng of this.engines) {
      if (!eng.alive || eng.throttle <= 0 || this.fuel <= 0) continue;
      const fl    = (14 + Math.random() * 18) * eng.throttle * (0.7 + Math.random() * 0.6);
      const alpha = 0.65 + 0.35 * eng.throttle;
      const nx    = eng.xOffset;
      ctx.beginPath();
      ctx.moveTo(nx - 2, 20); ctx.lineTo(nx, 20 + fl); ctx.lineTo(nx + 2, 20);
      ctx.strokeStyle = `rgba(255,${Math.floor(175 + 65 * Math.random())},30,${alpha.toFixed(2)})`;
      ctx.lineWidth   = 1.5 + eng.throttle * 1.5;
      ctx.stroke();
    }

    // Engine failure flash
    for (const f of this._engineFlash) {
      const t = f.timer / 0.4;
      ctx.beginPath();
      ctx.arc(f.eng.xOffset, 19, 7 * t, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(255,240,180,${t.toFixed(2)})`;
      ctx.fill();
    }

    // Lower half — silver/stainless steel
    ctx.fillStyle = '#cccccc';
    ctx.fillRect(-4, 0, 8, 20);

    // Upper half — black
    ctx.fillStyle = '#1a1a1a';
    ctx.fillRect(-4, -20, 8, 20);

    // Body outline
    ctx.strokeStyle = '#666666';
    ctx.lineWidth   = 1;
    ctx.strokeRect(-4, -20, 8, 40);

    // Color-change band (stainless boundary)
    ctx.strokeStyle = '#aaaaaa';
    ctx.lineWidth   = 1;
    ctx.beginPath(); ctx.moveTo(-4, 0); ctx.lineTo(4, 0); ctx.stroke();

    // Horizontal ring bands (structural detail)
    ctx.strokeStyle = '#444444';
    ctx.lineWidth   = 0.5;
    for (const ry of [-14, -7, 7, 14]) {
      ctx.beginPath(); ctx.moveTo(-4, ry); ctx.lineTo(4, ry); ctx.stroke();
    }

    // Grid fins — large paddles near top
    for (const s of [-1, 1]) {
      // Fin body
      ctx.fillStyle   = '#333333';
      ctx.strokeStyle = '#555555';
      ctx.lineWidth   = 0.7;
      ctx.beginPath();
      ctx.moveTo(s *  4, -18);
      ctx.lineTo(s * 12, -18);
      ctx.lineTo(s * 12, -12);
      ctx.lineTo(s *  4, -13);
      ctx.closePath();
      ctx.fill(); ctx.stroke();

      // Grid pattern on fin
      ctx.strokeStyle = '#444444';
      ctx.lineWidth   = 0.35;
      ctx.beginPath(); ctx.moveTo(s *  7, -18); ctx.lineTo(s *  7, -12); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(s * 10, -18); ctx.lineTo(s * 10, -12); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(s *  4, -16); ctx.lineTo(s * 12, -16); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(s *  4, -14); ctx.lineTo(s * 12, -14); ctx.stroke();
    }

    // Engine cluster nozzles
    // Outer ring (two visible nozzles)
    ctx.fillStyle = '#444444';
    ctx.beginPath(); ctx.arc(-3.5, 18.5, 1.8, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc( 3.5, 18.5, 1.8, 0, Math.PI * 2); ctx.fill();
    // Center nozzle (slightly larger)
    ctx.beginPath(); ctx.arc(0, 19.5, 2.2, 0, Math.PI * 2); ctx.fill();
    // Nozzle throats
    ctx.fillStyle = '#111111';
    ctx.beginPath(); ctx.arc(-3.5, 18.5, 0.8, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc( 3.5, 18.5, 0.8, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc( 0,   19.5, 1.0, 0, Math.PI * 2); ctx.fill();
  }

  // ── LUNAR — Apollo Lunar Module ────────────────────────────────────────────
  _drawLunar(ctx) {
    // RCS thruster jets
    if (this.rotatingLeft || this.rotatingRight) {
      const jl = 3 + Math.random() * 4;
      ctx.fillStyle = `rgba(200,230,255,${(0.75 + Math.random() * 0.2).toFixed(2)})`;
      if (this.rotatingLeft) {
        ctx.beginPath(); ctx.moveTo( 6,-4); ctx.lineTo( 6+jl,-6); ctx.lineTo( 6+jl,-2); ctx.closePath(); ctx.fill();
        ctx.beginPath(); ctx.moveTo(-6, 4); ctx.lineTo(-6-jl, 2); ctx.lineTo(-6-jl, 6); ctx.closePath(); ctx.fill();
      }
      if (this.rotatingRight) {
        ctx.beginPath(); ctx.moveTo(-6,-4); ctx.lineTo(-6-jl,-6); ctx.lineTo(-6-jl,-2); ctx.closePath(); ctx.fill();
        ctx.beginPath(); ctx.moveTo( 6, 4); ctx.lineTo( 6+jl, 2); ctx.lineTo( 6+jl, 6); ctx.closePath(); ctx.fill();
      }
    }

    // DPS engine plume
    for (const eng of this.engines) {
      if (!eng.alive || eng.throttle <= 0 || this.fuel <= 0) continue;
      const fl    = (10 + Math.random() * 16) * eng.throttle;
      const alpha = 0.60 + 0.40 * eng.throttle;
      ctx.beginPath();
      ctx.moveTo(-2.5, 13); ctx.lineTo(0, 13 + fl); ctx.lineTo(2.5, 13);
      ctx.strokeStyle = `rgba(255,220,80,${alpha.toFixed(2)})`;
      ctx.lineWidth   = 1.5 + eng.throttle * 1.5;
      ctx.stroke();
    }

    // Landing legs — main strut + brace + foot pad
    ctx.strokeStyle = '#999999';
    ctx.lineWidth   = 1.5;
    for (const s of [-1, 1]) {
      ctx.beginPath(); ctx.moveTo(s * 8, 8);  ctx.lineTo(s * 18, 14); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(s * 5, 4);  ctx.lineTo(s * 18, 14); ctx.stroke();
      // Foot pad horizontal bar
      ctx.beginPath(); ctx.moveTo(s * 14, 14); ctx.lineTo(s * 22, 14); ctx.stroke();
    }

    // ── Descent stage — gold Kapton foil ───────────────────────────────────
    ctx.fillStyle = '#1a1208';
    ctx.beginPath();
    ctx.moveTo(-10, 2);  ctx.lineTo(10, 2);
    ctx.lineTo(10, 12);  ctx.lineTo(-10, 12);
    ctx.closePath();
    ctx.fill();

    // Gold foil horizontal bands
    ctx.strokeStyle = '#5a4200';
    ctx.lineWidth   = 0.7;
    for (let fy = 4; fy < 12; fy += 2) {
      ctx.beginPath(); ctx.moveTo(-10, fy); ctx.lineTo(10, fy); ctx.stroke();
    }
    // Gold foil vertical segments
    for (const fx of [-6, -2, 2, 6]) {
      ctx.beginPath(); ctx.moveTo(fx, 2); ctx.lineTo(fx, 12); ctx.stroke();
    }

    // Descent stage outline
    ctx.strokeStyle = '#998833';
    ctx.lineWidth   = 1;
    ctx.beginPath();
    ctx.moveTo(-10, 2); ctx.lineTo(10, 2); ctx.lineTo(10, 12); ctx.lineTo(-10, 12); ctx.closePath();
    ctx.stroke();

    // DPS nozzle bell (wider at base)
    ctx.strokeStyle = '#888866';
    ctx.lineWidth   = 1.5;
    ctx.beginPath();
    ctx.moveTo(-2.5, 10);
    ctx.lineTo(-4.5, 13);
    ctx.lineTo( 4.5, 13);
    ctx.lineTo( 2.5, 10);
    ctx.stroke();
    // Nozzle throat ring
    ctx.beginPath();
    ctx.moveTo(-1.5, 10);
    ctx.lineTo( 1.5, 10);
    ctx.stroke();

    // ── Ascent stage ───────────────────────────────────────────────────────
    ctx.fillStyle = '#1c1c22';
    ctx.beginPath();
    ctx.moveTo( 0, -14);    // top
    ctx.lineTo( 4, -13);
    ctx.lineTo( 6, -10);
    ctx.lineTo( 6,  -2);
    ctx.lineTo( 8,   0);
    ctx.lineTo( 8,   2);
    ctx.lineTo(-8,   2);
    ctx.lineTo(-8,   0);
    ctx.lineTo(-6,  -2);
    ctx.lineTo(-6, -10);
    ctx.lineTo(-4, -13);
    ctx.closePath();
    ctx.fill();

    // Ascent stage outline
    ctx.strokeStyle = '#404050';
    ctx.lineWidth   = 1;
    ctx.beginPath();
    ctx.moveTo( 0, -14);
    ctx.lineTo( 4, -13); ctx.lineTo( 6, -10); ctx.lineTo( 6,  -2);
    ctx.lineTo( 8,   0); ctx.lineTo( 8,   2); ctx.lineTo(-8,   2);
    ctx.lineTo(-8,   0); ctx.lineTo(-6,  -2); ctx.lineTo(-6, -10);
    ctx.lineTo(-4, -13);
    ctx.closePath();
    ctx.stroke();

    // Forward windows (two triangular portholes)
    ctx.fillStyle   = '#3a5878';
    ctx.strokeStyle = '#6688aa';
    ctx.lineWidth   = 0.8;
    for (const s of [-1, 1]) {
      ctx.beginPath();
      ctx.arc(s * 2.5, -7, 2.0, 0, Math.PI * 2);
      ctx.fill(); ctx.stroke();
      // Window highlight
      ctx.beginPath(); ctx.arc(s * 2.0, -7.5, 0.7, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(150,200,255,0.35)'; ctx.fill();
      ctx.fillStyle = '#3a5878';   // reset for next iteration
    }

    // Docking port / rendezvous window at top centre
    ctx.fillStyle   = '#2a2a3a';
    ctx.strokeStyle = '#555566';
    ctx.lineWidth   = 0.8;
    ctx.beginPath(); ctx.arc(0, -13, 1.8, 0, Math.PI * 2);
    ctx.fill(); ctx.stroke();

    // APS engine (ascent propulsion — fires upward, stub nozzles on top)
    ctx.strokeStyle = '#445544';
    ctx.lineWidth   = 1;
    ctx.beginPath();
    ctx.moveTo(-1.5, -14); ctx.lineTo(-2.0, -16);
    ctx.moveTo( 1.5, -14); ctx.lineTo( 2.0, -16);
    ctx.stroke();
  }
}
