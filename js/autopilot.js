'use strict';

/**
 * Autopilot — Guidance, Navigation, and Control (GNC) for Starship / Super Heavy.
 *
 * ARCHITECTURE OVERVIEW
 * ─────────────────────
 * Three independent control loops run every frame:
 *
 *   1. GUIDANCE (outer)
 *      Converts position / velocity error into a desired tilt angle.
 *      Two nested proportional loops:
 *        position error  →  desired horizontal velocity   (outer P)
 *        velocity error  →  desired tilt angle            (inner P)
 *
 *   2. ATTITUDE CONTROL (inner)
 *      Deflects grid fins / flaps (J/K) to achieve the desired tilt angle.
 *      Cascaded P-controller → bang-bang with velocity-proportional deadband:
 *        angle error     →  desired angular velocity      (outer P)
 *        angular-vel err →  fin on/off                   (inner bang-bang)
 *
 *   3. THRUST CONTROL (independent)
 *      Calls lander.setEngineCommands() to track a descent-rate schedule.
 *      Engine failure compensation (Stage 8) is embedded in setEngineCommands.
 *
 * FLIGHT PHASES  (all altitudes measured above the mode landing target)
 * ─────────────
 *   NAV   – Default. Navigate horizontally to the target while descending on
 *           the tGo-derived glide slope.  Up to 30° of tilt allowed.
 *           tGo lateral budget targets an intercept 250 m above the target.
 *
 *   BURN  – Entered when:  alt < burnEntryAlt (≥ 500 m)  AND  near target
 *                          AND  |vx| < 10 m/s
 *           Heavy braking burn to arrest descent before FINAL.
 *           Tilt limited to 12°; descent target tracks a profile that
 *           arrives at the FINAL threshold at ≤ 4.5 m/s.
 *
 *   FINAL – Entered when:  alt < 150 m  AND  |vx| < 2 m/s
 *           Level off for contact.  Tilt limited to 4°.
 *           Descent target 1.5 m/s; drops to 0.5 m/s if attitude not clean.
 *
 * BOOSTER vs SHIP
 * ───────────────
 *   All altitude measurements are relative to the mode landing target:
 *     SHIP    → feet clearance above landing pad surface (ground level)
 *     BOOSTER → feet clearance above Mechazilla catch arms (~80 m AGL)
 *   Target selected via terrain.target; the same GNC structure serves both.
 */
class Autopilot {
  constructor(cfg) {  // cfg reserved for Stage 9 GNC retuning
    this.cfg          = cfg;
    this.active       = false;
    this.target       = null;         // { x1, x2, y } — chosen landing target
    this.phase        = 'NAV';        // 'NAV' | 'GATE' | 'BURN' | 'FINAL'

    // Assist modes — partial autopilot activated by N / V / X / H / L keys.
    // Mutually exclusive with full autopilot (this.active).
    this.assistMode    = null;   // null | 'nullRot' | 'toVertical' | 'nullVx' | 'hoverInPlace' | 'flyToHover'
    this._assistPhase  = null;   // sub-phase within a multi-phase assist
    this._assistTarget = null;   // landing pad chosen at flyToHover activation

    // Position / altitude to hold in hoverInPlace mode.  Set on the frame the
    // mode transitions from 'nullVx' to 'hover' so the stored position matches
    // where the lander actually stopped drifting.
    this._hoverX        = null;  // world-x (m) to hold
    this._hoverTargetAlt = null; // altitude above terrain (m) to hold

    // Engine failure compensation (Stage 8).
    // _prevAliveCount: number of alive engines last frame; compared each frame to detect failures.
    // _reconfigTimer:  seconds remaining in RECONFIG settling period after a failure.
    //                  During RECONFIG the attitude Kp is relaxed to avoid fighting the transient.
    // _latestTorqueCmd: continuous torque signal [-1,+1] extracted by _attitudeControl each frame
    //                   and passed to lander.setEngineCommands() for gimbal compensation.
    this._prevAliveCount  = null;
    this._reconfigTimer   = 0;
    this._latestTorqueCmd = 0;

    // Water divert — set true when a BOOSTER engine failure triggers an abort to the ocean.
    this.divertActive = false;
  }

  // =========================================================================
  // Public API
  // =========================================================================

  /** Toggle autopilot on/off. */
  toggle(lander, terrain) {
    if (this.active) {
      this.deactivate(lander);
    } else {
      this.activate(lander, terrain);
    }
  }

  /**
   * Enable the autopilot.
   * Selects a target landing pad and resets internal state.
   */
  activate(lander, terrain) {
    this.active             = true;
    this.phase              = 'NAV';
    this.divertActive       = false;
    this.target             = this._selectTarget(lander, terrain);
    this._prevAliveCount    = lander.engines.filter(e => e.alive).length;
    this._reconfigTimer     = 0;
    this._latestTorqueCmd   = 0;
  }

  /**
   * Disable the autopilot and release all control outputs so the
   * lander coasts (or the player can take over immediately).
   * Also clears any active assist mode.
   */
  deactivate(lander) {
    this.active             = false;
    this.divertActive       = false;
    this.assistMode         = null;
    this._assistPhase       = null;
    this._assistTarget      = null;
    this._hoverX            = null;
    this._hoverTargetAlt    = null;
    this._prevAliveCount    = null;
    this._reconfigTimer     = 0;
    this._latestTorqueCmd   = 0;
    lander.setEngineCommands(0, 0);  // zero throttle and reset all gimbals
    lander.rotatingLeft  = false;
    lander.rotatingRight = false;
  }

  // =========================================================================
  // Assist modes  (N / 0 / X keys)
  // =========================================================================

  /**
   * Activate an assist mode.  Cancels the full autopilot if active.
   * One-shot modes (nullRot, toVertical, nullVx) self-terminate when done.
   * Persistent modes (hoverInPlace, flyToHover) run until the user cancels.
   *
   * @param {'nullRot'|'toVertical'|'nullVx'|'hoverInPlace'|'flyToHover'} mode
   * @param {Lander}  lander
   * @param {Terrain} [terrain]  Required for flyToHover (pad selection).
   */
  activateAssist(mode, lander, terrain) {
    if (this.active) this.deactivate(lander);   // cancel full autopilot first
    this.assistMode    = mode;
    this._assistPhase  = null;
    // flyToHover selects its target pad at activation time.
    this._assistTarget = (mode === 'flyToHover' && terrain)
      ? this._selectTarget(lander, terrain)
      : null;
    lander.throttle      = 0;
    lander.rotatingLeft  = false;
    lander.rotatingRight = false;
  }

  /** Stop the current assist mode and zero all outputs. */
  deactivateAssist(lander) {
    this.assistMode      = null;
    this._assistPhase    = null;
    this._assistTarget   = null;
    this._hoverX         = null;
    this._hoverTargetAlt = null;
    lander.setEngineCommands(0, 0);  // zero throttle and reset all gimbals
    lander.rotatingLeft  = false;
    lander.rotatingRight = false;
  }

  /**
   * Run the active assist mode for one frame.  Called from game.js when
   * assistMode is set but the full autopilot is not active.
   *
   * nullRot      — RCS only: bring angular velocity to zero.  Self-terminates.
   * toVertical   — RCS only: bring angle to 0° and stop spinning. Self-terminates.
   * nullVx       — tilt + engine: null horizontal velocity, return to vertical.
   *                Self-terminates.
   * hoverInPlace — null vx then maintain vy = 0 (hover at current position).
   *                Persistent: runs until user cancels.
   * flyToHover   — navigate horizontally to the target pad and vertically to
   *                300 m above it, then hover.  Persistent: runs until cancelled.
   *
   * @param {number}  dt
   * @param {Lander}  lander
   * @param {Terrain} terrain  Required by hoverInPlace and flyToHover.
   */
  updateAssist(dt, lander, terrain) {
    if (!this.assistMode) return;
    if (lander.status !== 'flying') {
      this.deactivateAssist(lander);
      return;
    }

    // ── nullRot ─────────────────────────────────────────────────────────────
    if (this.assistMode === 'nullRot') {
      const DONE_AV = 0.025;  // rad/s  — "stopped enough"
      lander.throttle = 0;
      if (Math.abs(lander.angularVel) < DONE_AV) {
        this.deactivateAssist(lander);
      } else {
        lander.rotatingLeft  = lander.angularVel >  DONE_AV;
        lander.rotatingRight = lander.angularVel < -DONE_AV;
      }
      return;
    }

    // ── toVertical ───────────────────────────────────────────────────────────
    if (this.assistMode === 'toVertical') {
      lander.throttle = 0;
      const normAng = Math.abs(((lander.angle * 180 / Math.PI) + 180) % 360 - 180);
      if (normAng < 1.5 && Math.abs(lander.angularVel) < 0.025) {
        this.deactivateAssist(lander);
      } else {
        this._attitudeControl(lander, 0);
      }
      return;
    }

    // ── nullVx ───────────────────────────────────────────────────────────────
    if (this.assistMode === 'nullVx') {
      if (!this._assistPhase) this._assistPhase = 'vx';

      if (this._assistPhase === 'vx') {
        const MAX_TILT  = 25 * Math.PI / 180;
        const VEL_GAIN  = 0.06;
        const desired   = Math.max(-MAX_TILT, Math.min(MAX_TILT, -lander.vx * VEL_GAIN));
        this._attitudeControl(lander, desired);
        this._assistThrust(lander, 2.5);
        if (Math.abs(lander.vx) < 0.4) this._assistPhase = 'vertical';
      } else {
        this._assistThrust(lander, 2.5);
        const normAng = Math.abs(((lander.angle * 180 / Math.PI) + 180) % 360 - 180);
        if (normAng < 1.5 && Math.abs(lander.angularVel) < 0.025) {
          this.deactivateAssist(lander);
        } else {
          this._attitudeControl(lander, 0);
        }
      }
      return;
    }

    // ── hoverInPlace ─────────────────────────────────────────────────────────
    // Phase 'nullVx': tilt up to ±25° to shed horizontal velocity while
    //   keeping vy ≈ 0 with the main engine.
    // Phase 'hover': P-controllers on position and altitude maintain the lander
    //   within ±5 m of the point where H was pressed.  Persists until cancelled.
    if (this.assistMode === 'hoverInPlace') {
      if (!this._assistPhase) this._assistPhase = 'nullVx';

      if (this._assistPhase === 'nullVx') {
        const MAX_TILT = 25 * Math.PI / 180;
        const desired  = Math.max(-MAX_TILT, Math.min(MAX_TILT, -lander.vx * 0.06));
        this._attitudeControl(lander, desired);
        this._assistThrust(lander, 0);   // targetVy = 0: hover while correcting vx
        if (Math.abs(lander.vx) < 0.3) {
          this._assistPhase    = 'hover';
          this._hoverX         = lander.x;
          this._hoverTargetAlt = terrain ? lander.getAltitude(terrain) : 0;
        }
      } else {
        // P-controller on horizontal position error → desired vx → tilt.
        const xError     = (this._hoverX || lander.x) - lander.x;
        const desiredVx  = Math.max(-3, Math.min(3, xError / 4));
        const velError   = desiredVx - lander.vx;
        const MAX_TILT   = 10 * Math.PI / 180;
        const desired    = Math.max(-MAX_TILT, Math.min(MAX_TILT, velError * 0.06));
        this._attitudeControl(lander, desired);

        // P-controller on altitude error → target descent rate.
        const curAlt   = terrain ? lander.getAltitude(terrain) : 0;
        const altError = curAlt - (this._hoverTargetAlt || curAlt);
        let targetVy   = Math.max(-3, Math.min(3, altError * 0.1));

        // Terrain clearance override — never descend into rising terrain ahead.
        if (terrain) {
          const clearVy = this._terrainClearanceVy(lander, terrain);
          if (clearVy !== null) targetVy = Math.min(targetVy, clearVy);
        }
        this._assistThrust(lander, targetVy);
      }
      return;
    }

    // ── flyToHover ───────────────────────────────────────────────────────────
    // Phase 'nav': guide horizontally toward the target pad while climbing or
    //   descending to 300 m using a proportional altitude controller.
    //   Transitions to 'hover' when within 40 m of pad centre, vx < 1.5 m/s,
    //   and altitude within 25 m of 300 m.
    // Phase 'hover': small attitude corrections for residual vx; altitude
    //   controller keeps the lander near 300 m.  Persists until user cancels.
    if (this.assistMode === 'flyToHover') {
      if (!this._assistPhase) this._assistPhase = 'nav';
      if (!this._assistTarget || !terrain) return;

      const TARGET_ALT = 300;   // m above terrain
      const alt   = lander.getAltitude(terrain);
      const padCx = (this._assistTarget.x1 + this._assistTarget.x2) / 2;
      const dx    = padCx - lander.x;

      // Altitude error → target vertical velocity.
      // Positive: above target → gentle descent.  Negative: below → ascend.
      const altError = alt - TARGET_ALT;
      const targetVy = Math.max(-4.0, Math.min(8.0, altError * 0.04));

      if (this._assistPhase === 'nav') {
        // Horizontal guidance: time-to-go toward pad centre.
        const mass       = lander.DRY_MASS + lander.fuel;
        const horizDecel = lander.THRUST_FORCE / mass * Math.sin(30 * Math.PI / 180);
        const excessVx   = Math.max(0, Math.abs(lander.vx) - lander.MAX_LAND_VX);
        const tNullVx    = excessVx > 0 ? (excessVx / horizDecel) * 2.5 : 0;
        const tReachPad  = Math.abs(dx) / 20;
        const tHoriz     = Math.max(4, tNullVx, tReachPad);
        const desiredVx  = Math.max(-20, Math.min(20, dx / tHoriz));
        const velError   = desiredVx - lander.vx;
        const MAX_TILT   = 25 * Math.PI / 180;
        const desired    = Math.max(-MAX_TILT, Math.min(MAX_TILT, velError * 0.06));

        this._attitudeControl(lander, desired);

        let navTargetVy = targetVy;
        if (terrain) {
          const clearVy = this._terrainClearanceVy(lander, terrain);
          if (clearVy !== null) navTargetVy = Math.min(navTargetVy, clearVy);
        }
        this._assistThrust(lander, navTargetVy);

        if (Math.abs(dx) < 40 && Math.abs(lander.vx) < 1.5 && Math.abs(altError) < 25) {
          this._assistPhase = 'hover';
        }
      } else {
        // Hover: P-controller on position error → desired vx → tilt.
        // Maintains within ±5 m of pad centre at TARGET_ALT.
        const xError         = padCx - lander.x;
        const desiredVx      = Math.max(-3, Math.min(3, xError / 4));
        const velError       = desiredVx - lander.vx;
        const MAX_HOVER_TILT = 10 * Math.PI / 180;
        const desired        = Math.max(-MAX_HOVER_TILT, Math.min(MAX_HOVER_TILT, velError * 0.06));
        this._attitudeControl(lander, desired);

        let hoverTargetVy = targetVy;
        if (terrain) {
          const clearVy = this._terrainClearanceVy(lander, terrain);
          if (clearVy !== null) hoverTargetVy = Math.min(hoverTargetVy, clearVy);
        }
        this._assistThrust(lander, hoverTargetVy);
      }
      return;
    }
  }

  /**
   * Main update — called every frame while the autopilot is active.
   *
   * @param {number}  dt      Seconds since last frame.
   * @param {Lander}  lander  Lander object; control outputs written here.
   * @param {Terrain} terrain Used for altitude measurement and pad data.
   */
  update(dt, lander, terrain) {
    // Guard: stop if the lander has settled (landed or crashed).
    if (!this.active) return;
    if (lander.status !== 'flying') {
      this.deactivate(lander);
      return;
    }

    // ── Engine failure detection (Stage 8) ───────────────────────────────
    // Count alive engines and compare to last frame.  Any decrease triggers
    // a RECONFIG settling period during which attitude gains are relaxed.
    // For BOOSTER, the first engine failure also triggers a water divert.
    const aliveNow = lander.engines.filter(e => e.alive).length;
    if (this._prevAliveCount !== null && aliveNow < this._prevAliveCount) {
      this._reconfigTimer = 0.5;  // 0.5 s settling window
      // Divert only when at least one engine remains — total engine loss is
      // unrecoverable regardless of steering; the booster free-falls.
      if (this.cfg.name === 'BOOSTER' && !this.divertActive && aliveNow > 0) {
        this._activateDivert(terrain);
      }
    }
    this._prevAliveCount = aliveNow;
    if (this._reconfigTimer > 0) this._reconfigTimer -= dt;

    // ── Navigation inputs ────────────────────────────────────────────────
    // All altitude measurements are relative to the mode landing target, not
    // ground.  For SHIP: target.y = ground → offset = 0.  For BOOSTER:
    // target.y = catch arms (≈ 80 m above ground) → offset ≈ 80 m.
    const rawAlt      = lander.getAltitude(terrain);
    const targetOffset = terrain.getHeightAt(lander.x) - this.target.y;
    const alt         = rawAlt - targetOffset;   // feet clearance above landing target
    const padCx       = (this.target.x1 + this.target.x2) / 2;
    const dx          = padCx - lander.x;        // positive → target is to the right

    // ── Phase transitions (one-way latches; phases never go backward) ────
    if (this.phase === 'NAV') {
      if (this.cfg.isLunar) {
        // Lunar: NAV → GATE when descending through 330 m.  No lateral conditions
        // here — lateral correction happens inside the GATE phase.  Only enter
        // while descending (vy > 0) so a climbing lander can't re-trigger.
        if (alt < 330 && lander.vy > 0) {
          // If already well below the gate, skip it and land directly.
          this.phase = alt < 280 ? 'FINAL' : 'GATE';
        }
      } else if (!this.divertActive) {
        // Starship / Booster: dynamic BURN entry.
        // During a divert stay in NAV — BURN limits tilt to 12° which would
        // throttle the lateral guidance needed to reach the water zone.
        const padHalfWidth = (this.target.x2 - this.target.x1) / 2;
        const nearTarget   = Math.abs(dx) < padHalfWidth + 80;
        const mass         = lander.DRY_MASS + lander.fuel;
        const maxNetDecel  = lander.THRUST_FORCE / mass - lander.GRAVITY;
        const FINAL_ENTRY_VY = 4.5;
        const brakeDist    = maxNetDecel > 0
          ? Math.max(0, lander.vy * lander.vy - FINAL_ENTRY_VY * FINAL_ENTRY_VY)
            / (2 * maxNetDecel)
          : 0;
        const burnEntryAlt = Math.max(400, brakeDist * 2.5);
        if (alt < burnEntryAlt && nearTarget && Math.abs(lander.vx) < 10) {
          this.phase = 'BURN';
        }
      }
    }

    if (this.phase === 'GATE') {
      // Hold at 300 m until centered and laterally stable, then begin final descent.
      // If the lander sinks below the gate without meeting the conditions (e.g. too
      // fast a descent), skip straight to FINAL rather than trying to climb back up.
      const gateAlt = 300;
      if (alt < gateAlt - 20 ||
          (Math.abs(alt - gateAlt) < 20 && Math.abs(dx) < 25 && Math.abs(lander.vx) < 1.5)) {
        this.phase = 'FINAL';
      }
    }

    // Divert: NAV → FINAL once near the water zone and low enough to attempt landing.
    // We stay in NAV (not BURN) during a divert to keep the 30° tilt allowance,
    // then switch to FINAL at 100 m AGL so the thrust controller can try to
    // brake the surviving engines for a soft-ish water touchdown.
    if (this.phase === 'NAV' && this.divertActive) {
      const padHalfWidth = (this.target.x2 - this.target.x1) / 2;
      const nearWater    = Math.abs(dx) < padHalfWidth + 40;
      if (alt < 100 && nearWater) {
        this.phase = 'FINAL';
      }
    }

    if (this.phase === 'BURN') {
      // With an asymmetric failure, transition to FINAL much higher so there is
      // room to absorb the lateral drift from asymmetric thrust before touchdown.
      const finalEntryAlt = this._hasAsymmetricFailure(lander) ? 80 : 25;
      if (alt < finalEntryAlt && Math.abs(lander.vx) < 2) {
        this.phase = 'FINAL';
      }
    }

    // ── Shared time-to-go budget ─────────────────────────────────────────
    // Both guidance (desired vx) and thrust control (target vy) use the
    // same tGo so the lander slows its descent when lateral corrections
    // still need time to complete — avoiding hard manoeuvres at low altitude.
    const tGo = this._computeTGo(lander, dx, alt);

    // ── Control outputs (order matters: guidance before attitude) ─────────
    const desiredAngle = this._guidance(lander, dx, alt, tGo, dt);
    this._attitudeControl(lander, desiredAngle);
    this._thrustControl(lander, alt, tGo, dx, terrain);
  }

  // =========================================================================
  // Private — Guidance
  // =========================================================================

  /**
   * Compute the desired tilt angle (radians).
   *
   * NAV / BURN — time-to-go guidance toward the 250 m intercept point:
   *   tGo is the shared budget so the entire horizontal correction completes
   *   before the lander passes through 250 m above the target.
   *   NAV allows ±30°; BURN tightens to ±12° to stay near-vertical for braking.
   *
   * FINAL — damp residual vx only; max ±4°.
   *
   * @param {Lander} lander
   * @param {number} dx   Signed distance to target centre (m); positive = target is right.
   * @param {number} alt  Feet clearance above landing target (m).
   * @param {number} tGo  Shared time-to-go budget from _computeTGo (s).
   */
  _guidance(lander, dx, alt, tGo, dt = 1/60) {
    // Lunar uses slightly stronger lateral gain and wider FINAL tilt allowance.
    const VEL_GAIN   = this.cfg.isLunar ? 0.06 : 0.04;
    const MAX_NAV_VX = 20;    // m/s cap on horizontal approach speed

    if (this.phase === 'GATE') {
      // Hold at gate altitude while nulling residual lateral velocity.
      // Allow up to 15° tilt — enough to decelerate a drifting lander without
      // disturbing the altitude hold too much.
      const MAX_GATE_TILT = 15 * Math.PI / 180;
      const desiredVx     = Math.max(-MAX_NAV_VX, Math.min(MAX_NAV_VX, dx / tGo));
      const velError      = desiredVx - lander.vx;
      return Math.max(-MAX_GATE_TILT, Math.min(MAX_GATE_TILT, velError * VEL_GAIN));
    }

    if (this.phase === 'FINAL') {
      // Level off: drive toward pad centre with a gentle proportional+derivative
      // controller.  The position term nudges a stationary lander that entered
      // FINAL slightly off-centre; the velocity term damps overshoot.
      // With an asymmetric failure, allow 6° tilt (vs 4°) so the attitude
      // controller has enough authority to counter lateral drift from the
      // redistributed thrust, and widen the desiredVx range to ±3 m/s.
      const asymFail       = !this.cfg.isLunar && this._hasAsymmetricFailure(lander);
      const MAX_FINAL_TILT = (this.cfg.isLunar || asymFail ? 6 : 4) * Math.PI / 180;
      const vxLimit        = asymFail ? 3 : 2;
      const desiredVx      = Math.max(-vxLimit, Math.min(vxLimit, dx * 0.015));
      const velError       = desiredVx - lander.vx;
      return Math.max(-MAX_FINAL_TILT, Math.min(MAX_FINAL_TILT, velError * VEL_GAIN));
    }

    // NAV and BURN use the same lateral time-to-go guidance; tilt cap differs.
    const MAX_TILT  = (this.phase === 'BURN') ? 12 * Math.PI / 180 : 30 * Math.PI / 180;
    const desiredVx = Math.max(-MAX_NAV_VX, Math.min(MAX_NAV_VX, dx / tGo));
    const velError  = desiredVx - lander.vx;
    return Math.max(-MAX_TILT, Math.min(MAX_TILT, velError * VEL_GAIN));
  }

  // =========================================================================
  // Private — Attitude control
  // =========================================================================

  /**
   * Cascaded controller to achieve the desired tilt angle via RCS:
   *
   *   Stage 1 (outer P):
   *     angle error  →  desired angular velocity
   *     Capped at MAX_ANG_VEL to avoid commanding an unreachably fast spin.
   *
   *   Stage 2 (inner bang-bang):
   *     angular-velocity error  →  fire left / fire right / coast
   *     A deadband (DEAD_ZONE) prevents thruster chatter when the
   *     angular velocity is already close to the desired value.
   *
   * Why cascade rather than direct angle → bang-bang?
   *   Direct bang-bang fires full RCS whenever angle ≠ target.  At the
   *   moment the ship crosses the target angle it is still spinning, so
   *   it overshoots, reverses, overshoots again — oscillating forever.
   *   By first computing a *desired angular velocity* we effectively add
   *   anticipatory braking: as the ship approaches the target angle, the
   *   commanded spin slows, and the RCS starts braking before the target
   *   is reached.
   */
  _attitudeControl(lander, desiredAngle) {
    // Stage 1: angle error → desired angular velocity.
    // During RECONFIG (≤ 0.5 s after an engine failure) the gain is halved so
    // the controller doesn't fight the thrust transient with aggressive RCS.
    const ANGLE_KP    = this._reconfigTimer > 0 ? 0.9 : 1.5;  // (rad/s) / rad
    const MAX_ANG_VEL = 0.30;  // rad/s  — fast enough to correct, damped enough to avoid overshoot
    const desiredAngVel = Math.max(
      -MAX_ANG_VEL,
      Math.min(MAX_ANG_VEL, ANGLE_KP * (desiredAngle - lander.angle))
    );

    // Stage 2: angular-velocity error → RCS command.
    // Dead-zone scales proportionally with the current attitude authority so
    // the ratio of deadband to per-frame authority (i.e. settling behaviour)
    // stays constant across the full speed range.
    // At old ROT_ACCEL = 0.10 rad/s² this gives the same 0.05 rad/s as before.
    const rotAuth   = lander.getRotAuthority();
    const DEAD_ZONE = 0.5 * rotAuth;
    const angVelError = desiredAngVel - lander.angularVel;
    lander.rotatingRight = angVelError >  DEAD_ZONE;
    lander.rotatingLeft  = angVelError < -DEAD_ZONE;

    // Extract a continuous torque signal for engine gimbal compensation.
    // Normalised to [-1, 1] at ±0.3 rad/s angular-velocity error.
    // This is passed to lander.setEngineCommands() in _applyThrottle() so that
    // gimbal supplements the RCS torque, particularly after a failure when the
    // redistributed thrust creates residual torque the RCS must fight.
    this._latestTorqueCmd = Math.max(-1, Math.min(1, angVelError / 0.3));
  }

  // =========================================================================
  // Private — Thrust control
  // =========================================================================

  /**
   * Compute the time-to-go budget (seconds) shared by guidance and thrust control.
   *
   * INTERCEPT STRATEGY
   * ──────────────────
   * The autopilot aims for an intercept point 300 m directly above the pad
   * centre rather than the surface itself.  The entire lateral correction budget
   * (position error + velocity excess) must be resolved before the lander passes
   * through that altitude — so the last 300 m are nearly pure vertical motion.
   *
   * The budget is the maximum of three independent estimates:
   *
   *   Nominal  — (alt − 300) ÷ glide-slope rate: time remaining until the
   *              lander reaches the intercept altitude.  When already below
   *              300 m this falls back to alt ÷ rate so there is still a
   *              sensible budget for any residual correction.
   *
   *   Vx null  — time to shed excess horizontal velocity at ~30° tilt,
   *              multiplied by 3.0 to include the return-to-vertical
   *              manoeuvre and give a comfortable margin.
   *
   *   Traverse — time to cover the remaining horizontal distance even
   *              at the maximum NAV approach speed.
   */
  _computeTGo(lander, dx, alt) {
    const FINAL_VY = this.cfg.isLunar ? 2.0 : 1.5;
    if (this.phase === 'FINAL') return Math.max(4, alt / FINAL_VY);
    if (this.phase === 'GATE')  return Math.max(8, Math.abs(lander.vx) / 0.8 + Math.abs(dx) / 5);
    // In BURN (Starship only), time-to-land follows the logarithmic profile vy = 0.08 × alt,
    // giving T = (1/0.08) × ln(alt / FINAL_ALT) = 12.5 × ln(alt / 25).
    if (this.phase === 'BURN')  return Math.max(4, alt > 25 ? 12.5 * Math.log(alt / 25) : 4);

    const INTERCEPT_ALT  = this.cfg.isLunar ? 300 : 250;   // m above landing target — lateral null altitude
    const altAboveIntercept = alt - INTERCEPT_ALT;
    // Nominal descent rate: gentler profile for lunar (low gravity, no drag);
    // aggressive SpaceX-style rates for Starship/Booster.
    const nominalRate = this.cfg.isLunar
      ? Math.max(8.0, Math.min(25.0, alt * 0.04))    // lunar: matches NAV descent profile
      : Math.max(8.0, Math.min(20.0, 5.0 + alt * 0.027));

    // If above the intercept altitude, budget only the time until we reach it.
    // Below the intercept, fall back to the remaining altitude to surface so
    // any residual dx correction still has a sensible time reference.
    const effectiveAlt = altAboveIntercept > 20 ? altAboveIntercept : alt;
    const tNominal     = effectiveAlt / nominalRate;

    // Horizontal deceleration available at ~30° tilt
    const mass       = lander.DRY_MASS + lander.fuel;
    const horizDecel = lander.THRUST_FORCE / mass * Math.sin(30 * Math.PI / 180);

    // Time to null excess vx, with 3.0× margin for return-to-vertical + residual.
    // Higher margin than before: vx must be resolved by the intercept altitude,
    // not just by touchdown.
    const excessVx = Math.max(0, Math.abs(lander.vx) - lander.MAX_LAND_VX);
    const tNullVx  = excessVx > 0 ? (excessVx / horizDecel) * 3.0 : 0;

    // Time to traverse remaining horizontal distance at max approach speed
    const tReachPad = Math.abs(dx) / 20;   // 20 m/s = MAX_NAV_VX

    return Math.max(4, tNominal, tNullVx, tReachPad);
  }

  /**
   * Descent-rate controller using Raptor throttle profile (continuous 40–100 %).
   *
   * Required throttle from proportional controller:
   *   T_vert = mass × (g + K × (vy − target))   [N, accounting for tilt]
   *   raw    = T_vert / THRUST_FORCE             [0–1 fraction]
   * Mapped to Raptor profile: 0 | [MIN_THROTTLE … 1.0] (no forbidden zone).
   *
   * FINAL  — 1.5 m/s target; drops to 0.5 m/s (near-hover) if attitude/vx
   *           not yet within 75 % of landing limits.
   * BURN   — Linear descent-rate profile: max(1.5, 1.5 + alt × 0.02).
   *           Arrives at the FINAL threshold (150 m) at ≈ 4.5 m/s — well within
   *           single-frame braking ability.
   * NAV    — tGo-derived rate (≤ 10 m/s), steeper when directly over target.
   */
  _thrustControl(lander, altitude, tGo, dx, terrain) {
    let target;

    if (this.phase === 'GATE') {
      // Altitude-hold near 300 m: proportional controller drives vy toward zero
      // as the lander approaches the gate altitude.  Positive error = above gate
      // = descend; negative = below gate = climb.
      const gateAlt  = 300;
      const altError = altitude - gateAlt;          // positive when above 300 m
      target = Math.max(-2.0, Math.min(3.0, altError * 0.06));

    } else if (this.phase === 'FINAL') {
      if (this.cfg.isLunar) {
        // Proportional profile: fast near the gate, slow near the surface.
        //   300 m → 18 m/s,  100 m → 6 m/s,  30 m → 2 m/s
        target = Math.max(2.0, altitude * 0.06);
      } else if (this._hasAsymmetricFailure(lander)) {
        // With an asymmetric failure, use a proportional profile rather than a
        // flat rate.  This avoids the large thrust pulse that would be needed to
        // arrest the BURN-exit speed all at once, and keeps thrust — and therefore
        // the asymmetric lateral force — small throughout the approach.
        //   80 m → 3.2 m/s,  40 m → 1.6 m/s,  20 m → 0.8 m/s (floor)
        target = Math.max(0.8, altitude * 0.04);
      } else {
        // Starship: flat 1.5 m/s precision approach.
        // If attitude or vx not yet clean, reduce to a safety-buffer rate.
        target = 1.5;
        const normAng   = Math.abs(((lander.angle * 180 / Math.PI) + 180) % 360 - 180);
        const readyVx   = Math.abs(lander.vx) < lander.MAX_LAND_VX  * 0.75;
        const readyTilt = normAng              < lander.MAX_LAND_ANG * 0.75;
        if (!readyVx || !readyTilt) target = 0.5;
      }

    } else if (this.phase === 'BURN') {
      // SpaceX-style descent: vy proportional to altitude — fast at height, slow near
      // the target.  Matches the real Super Heavy landing burn profile:
      //   400 m → 32 m/s,  200 m → 16 m/s,  100 m → 8 m/s,  25 m → 2 m/s (FINAL entry).
      // The vehicle falls fast and brakes late rather than hovering down slowly.
      target = Math.max(2.0, altitude * 0.08);

    } else {
      // NAV — SpaceX-style: descend fast under gravity; use engines mainly to
      // maintain control authority, not to hover slowly from high altitude.
      //
      // When well-positioned over the target, allow a steep fast descent.
      // When laterally displaced, maintain a brisk but controlled rate so the
      // vehicle has time to null its horizontal velocity before BURN entry.
      //
      // Target rates are significantly higher than the old 2–10 m/s profile:
      // vehicles should be coming in fast and braking late, not hovering down.
      if (this.divertActive) {
        // DIVERT mode (booster engine failure): T/W < 1 with surviving engines,
        // so we can't hover or arrest descent. Strategy: fire engines at 100 % in
        // a steep tilt toward the water to maximise horizontal travel. Accept a
        // fast descent — goal is to reach the water zone, not arrive gently.
        // Commanding a high target vy causes _applyThrottle to clamp to full throttle
        // while _guidance's 30° tilt converts engine thrust into horizontal velocity.
        target = Math.max(10.0, altitude * 0.12);
      } else {
        const wellPositioned = Math.abs(dx) < 60 && Math.abs(lander.vx) < 2.0;
        if (this.cfg.isLunar) {
          // Gate-referenced profile: proportional to distance above the 300 m gate,
          // not to total altitude.  Arrives at the gate at ~3 m/s regardless of
          // starting altitude, rather than blasting through at 13+ m/s.
          const distToGate = Math.max(0, altitude - 300);
          target = Math.max(3.0, Math.min(25.0, distToGate * 0.04));
        } else if (wellPositioned) {
          // SpaceX: dive steeply when on course — brake hard, land late.
          target = Math.max(8.0, Math.min(30.0, 5.0 + altitude * 0.08));
        } else {
          // SpaceX: off course — brisk descent with budget for lateral correction.
          target = Math.max(8.0, Math.min(20.0, altitude / tGo));
        }

        // Only apply terrain clearance while traversing laterally toward the pad.
        // Once well-positioned over the pad, the lander just needs to descend — it
        // has already passed any mountains between it and the target.
        if (terrain && !wellPositioned) {
          const clearVy = this._terrainClearanceVy(lander, terrain);
          if (clearVy !== null) target = Math.min(target, clearVy);
        }
      }
    }

    this._applyThrottle(lander, target);
  }

  // =========================================================================
  // Private — Assist thrust
  // =========================================================================

  /**
   * Proportional descent-rate controller for assist modes.
   * Same Apollo throttle profile as _thrustControl, but with a fixed target.
   *
   * @param {Lander} lander
   * @param {number} targetVy  Desired downward velocity (m/s, positive = down).
   */
  _assistThrust(lander, targetVy) {
    this._applyThrottle(lander, targetVy);
  }

  /**
   * Core proportional throttle computation shared by _thrustControl and
   * _assistThrust.  Calls lander.setEngineCommands() to apply the computed
   * throttle along with the current torque command from the attitude controller.
   *
   * @param {Lander} lander
   * @param {number} targetVy  Desired downward velocity (m/s).
   * @returns {number}  The throttle fraction that was applied (0–1).
   */
  _applyThrottle(lander, targetVy) {
    // Proportional gain: each 1 m/s of velocity error commands 1.5 m/s² correction.
    const GAIN = 1.5;

    const mass  = lander.DRY_MASS + lander.fuel;
    // Correct for tilt: more total thrust is needed when the ship isn't vertical.
    // Floor cos at 0.5 (≈ 60°) to avoid unreasonable demands at large tilt angles.
    const cosA  = Math.max(0.5, Math.cos(lander.angle));
    const raw   = mass * (lander.GRAVITY + (lander.vy - targetVy) * GAIN)
                  / (cosA * lander.THRUST_FORCE);

    // Map raw fraction to Raptor throttle profile: engines are either OFF (0)
    // or modulated continuously 40–100 %.  The 0–40 % range is a forbidden zone —
    // Raptors cannot sustain thrust there.  When the required throttle falls below
    // MIN_THROTTLE (e.g. as the vehicle gets light near landing), cut the engines
    // entirely rather than clamping to 40 %, which would produce net upward thrust
    // and cause a runaway climb.
    let throttle;
    if (raw < lander.MIN_THROTTLE)           throttle = 0;
    else if (raw <= lander.MAX_VAR_THROTTLE) throttle = raw;
    else                                     throttle = 1.0;

    // Apply throttle and torque through setEngineCommands so that failure
    // compensation (asymmetric throttle redistribution + gimbal) is always active.
    lander.setEngineCommands(throttle, this._latestTorqueCmd);
    return throttle;
  }

  // =========================================================================
  // Private — Terrain clearance
  // =========================================================================

  /**
   * Returns an overriding targetVy (negative = climb) if terrain ahead is too
   * close, or null if no override is needed.
   *
   * Looks in a window ±max(80, |vx|×8) m around the lander for the highest
   * terrain peak.  If the lander's feet clearance over that peak is below
   * SAFE_CLEARANCE metres, commands a climb proportional to the deficit.
   *
   * @param {Lander}  lander
   * @param {Terrain} terrain
   * @returns {number|null}  Target vy override (m/s, positive = down) or null.
   */
  /**
   * Returns true if an off-center engine (xOffset ≠ 0) has failed.
   * Used to detect situations where thrust redistribution creates a lateral
   * force that the guidance system needs extra altitude to correct.
   */
  _hasAsymmetricFailure(lander) {
    return lander.engines.some(e => !e.alive && e.xOffset !== 0);
  }

  _terrainClearanceVy(lander, terrain) {
    // Starbase is flat — no hills to avoid.
    if (!this.cfg.isLunar) return null;
    if (typeof terrain.getMinYInRange !== 'function') return null;

    const SAFE_CLEARANCE = 100;  // m — minimum feet clearance above terrain in look-ahead
    const lookAhead      = Math.max(80, Math.abs(lander.vx) * 8);

    // Only scan in the direction of travel — hills already behind the lander
    // are irrelevant; scanning both directions caused hover-lock when the lander
    // was over the pad with hills on one side.
    const scanX1 = lander.vx >= 0 ? lander.x        : lander.x - lookAhead;
    const scanX2 = lander.vx >= 0 ? lander.x + lookAhead : lander.x;

    // Minimum y (= highest terrain point) in the look-ahead window.
    const minTerrainY = terrain.getMinYInRange(scanX1, scanX2);
    // Foot y approximation (valid for small angles).
    const footY     = lander.y + lander.FOOT_LOCAL_Y * Math.cos(lander.angle);
    // Positive clearance means feet are above the terrain peak; negative = crash imminent.
    const clearance = minTerrainY - footY;

    if (clearance < SAFE_CLEARANCE) {
      const deficit = SAFE_CLEARANCE - clearance;
      return -Math.max(2, deficit * 0.12);   // negative vy = climb
    }
    return null;
  }

  // =========================================================================
  // Private — Water divert
  // =========================================================================

  /**
   * Activate the water divert procedure on BOOSTER engine failure.
   * Redirects guidance to the ocean ditching zone and resets the flight phase
   * so the autopilot re-plans its descent from the current position.
   */
  _activateDivert(terrain) {
    this.divertActive     = true;
    terrain.divertActive  = true;
    this.target           = terrain.waterDivertZone;
    // Reset to NAV so the full lateral + vertical guidance replans from scratch.
    // BURN / FINAL transitions will re-trigger naturally at the new target altitude.
    this.phase            = 'NAV';
  }

  // =========================================================================
  // Private — Target selection
  // =========================================================================

  /**
   * Choose the landing pad closest to the lander's *predicted* position.
   *
   * A simple 5-second velocity lookahead avoids selecting a pad that the
   * lander is already flying away from at high speed.  For example, a
   * lander travelling at 25 m/s rightward will be ~125 m further right
   * in 5 s; the autopilot will prefer the pad to the right rather than
   * one it has nearly passed.
   */
  _selectTarget(lander, terrain) {
    // Starbase has a single mode-appropriate target — return it directly.
    return terrain.target;
  }
}
