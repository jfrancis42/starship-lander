'use strict';

/**
 * InstrumentPanel — seven round analogue cockpit gauges in a strip along
 * the bottom of the canvas.
 *
 * GAUGE SWEEP CONVENTION
 * ──────────────────────
 * All dials share the same angular layout:
 *   Start  = 135° from east (south-west, "7–8 o'clock") — fraction 0 / min value
 *   Sweep  = 270° clockwise
 *   End    = 45°  from east (north-east, "1–2 o'clock") — fraction 1 / max value
 *
 * The 90° gap (from NE → SE → SW counterclockwise, i.e. the bottom arc) has
 * no tick marks, leaving a natural space for the instrument label and live
 * numeric readout.
 *
 * For bipolar gauges (ATT, LAT) the zero point falls at the 12 o'clock
 * position — exactly halfway through the sweep — which is visually intuitive.
 */

const GAUGE_START = (3 * Math.PI) / 4;  // 135° from east — SW
const GAUGE_SWEEP = (3 * Math.PI) / 2;  // 270° clockwise

class InstrumentPanel {
  /**
   * @param {number} panelH  Height of the panel strip in pixels.
   */
  constructor(panelH) {
    this.panelH = panelH;
    // Spring-damper state for needle animation — initialised lazily on first draw.
    // Each entry: { pos: <displayed value>, vel: <rate of change in value units/s> }
    this._gaugeState = null;
  }

  // =========================================================================
  // Public
  // =========================================================================

  /**
   * Draw the panel background and all six gauges.
   *
   * @param {CanvasRenderingContext2D} ctx
   * @param {Lander}    lander
   * @param {Terrain}   terrain
   * @param {Autopilot} autopilot
   * @param {number}    W   Canvas width
   * @param {number}    H   Canvas height
   * @param {number}    dt  Seconds since last frame (for needle physics)
   */
  draw(ctx, lander, terrain, autopilot, W, H, dt) {
    const PH = this.panelH;
    const py = H - PH;

    // ── Panel background ────────────────────────────────────────────────────
    ctx.fillStyle = '#06080f';
    ctx.fillRect(0, py, W, PH);

    // Top separator — thin blue-tinted highlight line
    ctx.strokeStyle = '#1a2060';
    ctx.lineWidth   = 1;
    ctx.beginPath();
    ctx.moveTo(0, py);
    ctx.lineTo(W, py);
    ctx.stroke();

    // ── Compute instrument values ───────────────────────────────────────────
    // ALT: altitude above the mode landing target (catch arms or pad surface).
    // SHIP: target.y = groundY → offset = 0.  BOOSTER: target.y = groundY − 80 → offset = 80.
    const tgtOffset = terrain.groundY - terrain.target.y;
    const alt  = Math.max(0, lander.getAltitude(terrain) - tgtOffset);
    const vy   = lander.vy;                          // positive = downward
    const angD = lander.angle * 180 / Math.PI;
    // Normalise to (−180, +180] for tilt display
    const tilt = ((angD + 180) % 360 + 360) % 360 - 180;
    const vx   = lander.vx;
    const fuel = (lander.fuel / lander.maxFuel) * 100;  // %
    const thr  = lander.throttle * 100;                 // % of full thrust

    // Per-vehicle safe limits used to scale zone arcs dynamically.
    const maxVy  = lander.MAX_LAND_VY;   // m/s  (2.5 SHIP / 2.0 BOOSTER)
    const maxVx  = lander.MAX_LAND_VX;   // m/s  (0.8 SHIP / 0.5 BOOSTER)
    const maxAng = lander.MAX_LAND_ANG;  // deg  (7 SHIP  / 5 BOOSTER)
    const minThr = lander.MIN_THROTTLE * 100;  // %  (40 both)

    // Range: distance to autopilot target pad, or nearest pad when AP is off
    let rng = 0;
    const tgt = autopilot.target || terrain.target;
    if (tgt) rng = Math.abs(((tgt.x1 + tgt.x2) / 2) - lander.x);

    // ── Gauge geometry ──────────────────────────────────────────────────────
    const slots = 7;
    const slot  = W / slots;
    // Radius: fit inside panel height, slot width; cap so gauges don't grow huge
    const R  = Math.max(28, Math.min(
      52,
      Math.floor(PH  / 2) - 8,
      Math.floor(slot / 2) - 6,
    ));
    const cy = py + PH / 2;

    // ── Gauge definitions ───────────────────────────────────────────────────
    // Zones are expressed in actual value units (v0, v1); fractions are
    // computed inside _drawGauge so the data stays human-readable here.
    // Caution boundaries derived from safe limits.
    const cautAng = Math.min(maxAng * 2, 28);
    const cautVx  = Math.min(maxVx * 4, 9);

    const defs = [
      {
        label: 'ALT', valStr: `${Math.round(alt)} m`,
        value: alt, min: 0, max: 500,
        zones: [
          { v0:   0, v1:  50, color: '#882222' },   // very low  — danger
          { v0:  50, v1: 150, color: '#886600' },   // low       — caution
          { v0: 150, v1: 500, color: '#226644' },   // normal    — safe
        ],
        ticks: { major: 5, minor: 5 },
      },
      {
        label: 'VVI', valStr: `${vy.toFixed(1)} m/s`,
        value: Math.max(0, vy),                      // clamp: gauge reads downward rate
        min: 0, max: 15,
        zones: [
          { v0: 0,         v1: maxVy,     color: '#226644' },  // ≤ limit  — safe
          { v0: maxVy,     v1: maxVy * 2, color: '#886600' },  // 1–2×limit — caution
          { v0: maxVy * 2, v1: 15,        color: '#882222' },  // > 2×limit — danger
        ],
        ticks: { major: 5, minor: 3 },
      },
      {
        label: 'ATT', valStr: `${Math.round(tilt)}\u00b0`,
        value: tilt, min: -30, max: 30,
        zones: [
          { v0: -30,      v1: -cautAng, color: '#882222' },  // > 2×limit CW  — danger
          { v0: -cautAng, v1: -maxAng,  color: '#886600' },  // 1–2×limit CW  — caution
          { v0: -maxAng,  v1:  maxAng,  color: '#226644' },  // within limit   — safe
          { v0:  maxAng,  v1:  cautAng, color: '#886600' },  // 1–2×limit CCW — caution
          { v0:  cautAng, v1:  30,      color: '#882222' },  // > 2×limit CCW — danger
        ],
        ticks: { major: 6, minor: 4 },
      },
      {
        label: 'LAT', valStr: `${vx.toFixed(1)} m/s`,
        value: vx, min: -10, max: 10,
        zones: [
          { v0: -10,    v1: -cautVx, color: '#882222' },
          { v0: -cautVx, v1: -maxVx, color: '#886600' },
          { v0: -maxVx,  v1:  maxVx, color: '#226644' },  // within limit — safe
          { v0:  maxVx,  v1:  cautVx, color: '#886600' },
          { v0:  cautVx, v1:  10,     color: '#882222' },
        ],
        ticks: { major: 4, minor: 5 },
      },
      {
        label: 'FUEL', valStr: `${Math.round(fuel)}%`,
        value: fuel, min: 0, max: 100,
        zones: [
          { v0:   0, v1:  25, color: '#882222' },   // < 25%  — bingo fuel
          { v0:  25, v1:  50, color: '#886600' },   // 25–50% — caution
          { v0:  50, v1: 100, color: '#226644' },   // > 50%  — normal
        ],
        ticks: { major: 4, minor: 5 },
      },
      {
        label: 'RNG', valStr: `${Math.round(rng)} m`,
        value: rng, min: 0, max: 600,
        zones: [
          { v0:   0, v1:  60, color: '#226644' },   // on approach — nearly there
          { v0:  60, v1: 200, color: '#886600' },
          { v0: 200, v1: 600, color: '#334466' },   // far out — neutral
        ],
        ticks: { major: 6, minor: 5 },
      },
      {
        label: 'THR', valStr: `${Math.round(thr)}%`,
        value: thr, min: 0, max: 100,
        // Raptor throttle profile: 0–40 % below min (off), 40–100 % commandable.
        // No forbidden zone (unlike Apollo DPS).
        zones: [
          { v0:    0, v1: minThr, color: '#1a2230' },  // below min throttle — off
          { v0: minThr, v1: 100,  color: '#226644' },  // variable throttle range
        ],
        ticks: { major: 5, minor: 2 },
      },
    ];

    // ── Needle spring-damper ────────────────────────────────────────────────
    // Models a slightly underdamped second-order system (ζ ≈ 0.65) so needles
    // swing past the target and settle, like a real d'Arsonval movement.
    // ω₀ ≈ 2π × 3 Hz → SPRING ≈ 355; DAMPING = 2 × ζ × ω₀ ≈ 23.
    const SPRING  = 355;
    const DAMPING = 23;

    if (!this._gaugeState || this._gaugeState.length !== defs.length) {
      // First draw, or gauge count changed — seed positions from live values.
      this._gaugeState = defs.map(d => ({ pos: d.value, vel: 0 }));
    } else if (dt > 0) {
      for (let i = 0; i < defs.length; i++) {
        const s = this._gaugeState[i];
        s.vel += ((defs[i].value - s.pos) * SPRING - s.vel * DAMPING) * dt;
        s.pos += s.vel * dt;
        defs[i].value = s.pos;   // replace raw value with smoothed one for rendering
      }
    } else {
      // dt === 0 on the very first frame — just sync positions, skip physics.
      for (let i = 0; i < defs.length; i++) {
        this._gaugeState[i].pos = defs[i].value;
      }
    }

    for (let i = 0; i < defs.length; i++) {
      this._drawGauge(ctx, slot * (i + 0.5), cy, R, defs[i]);
    }

    // Status lights — drawn in the left end of the instrument panel.
    this._drawStatusLights(ctx, lander, terrain, py);
  }

  // =========================================================================
  // Private
  // =========================================================================

  /**
   * Draw a single round analogue gauge.
   *
   * @param {CanvasRenderingContext2D} ctx
   * @param {number} cx     Dial centre x
   * @param {number} cy     Dial centre y
   * @param {number} R      Dial radius (to outer face edge)
   * @param {object} g      Gauge spec — see 'defs' array above for shape
   */
  _drawGauge(ctx, cx, cy, R, g) {
    ctx.save();

    // ── Bezel ───────────────────────────────────────────────────────────────
    const bz = ctx.createRadialGradient(
      cx - R * 0.15, cy - R * 0.25, R * 0.4,
      cx,            cy,            R + 4,
    );
    bz.addColorStop(0, '#2c2c44');
    bz.addColorStop(1, '#0c0c1a');
    ctx.beginPath();
    ctx.arc(cx, cy, R + 4, 0, Math.PI * 2);
    ctx.fillStyle = bz;
    ctx.fill();
    ctx.strokeStyle = '#28283e';
    ctx.lineWidth   = 1.5;
    ctx.stroke();

    // Bezel inner shadow ring
    ctx.beginPath();
    ctx.arc(cx, cy, R + 1, 0, Math.PI * 2);
    ctx.strokeStyle = '#080810';
    ctx.lineWidth   = 2;
    ctx.stroke();

    // ── Dial face ───────────────────────────────────────────────────────────
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.fillStyle = '#06080e';
    ctx.fill();

    // ── Coloured zone arcs ──────────────────────────────────────────────────
    const arcR = R - 6;
    ctx.lineWidth = 4;
    const range = g.max - g.min;
    for (const z of g.zones) {
      const f0 = (z.v0 - g.min) / range;
      const f1 = (z.v1 - g.min) / range;
      ctx.beginPath();
      ctx.arc(cx, cy, arcR, GAUGE_START + f0 * GAUGE_SWEEP, GAUGE_START + f1 * GAUGE_SWEEP, false);
      ctx.strokeStyle = z.color;
      ctx.stroke();
    }

    // ── Tick marks ──────────────────────────────────────────────────────────
    const { major, minor } = g.ticks;
    const totalTicks = major * minor;
    for (let t = 0; t <= totalTicks; t++) {
      const isMaj = t % minor === 0;
      const a     = GAUGE_START + (t / totalTicks) * GAUGE_SWEEP;
      const r0    = isMaj ? R - 12 : R - 7;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * r0,      cy + Math.sin(a) * r0);
      ctx.lineTo(cx + Math.cos(a) * (R - 1), cy + Math.sin(a) * (R - 1));
      ctx.strokeStyle = isMaj ? '#bbbbd0' : '#2e2e44';
      ctx.lineWidth   = isMaj ? 1.5 : 0.8;
      ctx.stroke();
    }

    // ── Tick labels ─────────────────────────────────────────────────────────
    const fs = Math.max(6, Math.round(R * 0.175));
    ctx.font         = `${fs}px monospace`;
    ctx.textAlign    = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle    = '#ffffff';
    const lbR = R - 21;
    for (let t = 0; t <= major; t++) {
      const a   = GAUGE_START + (t / major) * GAUGE_SWEEP;
      const val = g.min + (t / major) * range;
      ctx.fillText(Math.round(val), cx + Math.cos(a) * lbR, cy + Math.sin(a) * lbR);
    }

    // ── Needle ──────────────────────────────────────────────────────────────
    const clamped  = Math.max(g.min, Math.min(g.max, g.value));
    // +π/2 compensates for the needle being drawn as (0, -nLen) in local space
    // (pointing straight up = canvas angle −π/2). To land at canvas angle α the
    // rotation must be α + π/2, not α.
    const needleA  = GAUGE_START + ((clamped - g.min) / range) * GAUGE_SWEEP + Math.PI / 2;
    const nLen     = R - 11;   // tip distance from centre
    const tailLen  = R * 0.20; // counterweight distance behind centre

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(needleA);

    // Main shaft — narrow white line
    ctx.beginPath();
    ctx.moveTo(0,  tailLen);
    ctx.lineTo(0, -nLen);
    ctx.strokeStyle = '#dde0f0';
    ctx.lineWidth   = 1.5;
    ctx.stroke();

    // Counterweight — fat red lozenge behind the pivot
    ctx.beginPath();
    ctx.moveTo(-3,  tailLen * 0.25);
    ctx.lineTo( 3,  tailLen * 0.25);
    ctx.lineTo( 2,  tailLen);
    ctx.lineTo(-2,  tailLen);
    ctx.closePath();
    ctx.fillStyle = '#cc2222';
    ctx.fill();

    ctx.restore();

    // Centre pivot cap
    ctx.beginPath();
    ctx.arc(cx, cy, 4, 0, Math.PI * 2);
    ctx.fillStyle = '#3a3a50';
    ctx.fill();
    ctx.strokeStyle = '#606075';
    ctx.lineWidth = 1;
    ctx.stroke();

    // ── Label + live readout (in the bottom gap of the sweep) ───────────────
    // The 90° gap falls at the south (6 o'clock) — no ticks here.
    const labelFs = Math.max(7, Math.round(R * 0.22));
    ctx.font         = `bold ${labelFs}px monospace`;
    ctx.textAlign    = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle    = '#ffffff';
    ctx.fillText(g.label, cx, cy + R * 0.58);

    const valFs = Math.max(6, Math.round(R * 0.175));
    ctx.font      = `${valFs}px monospace`;
    ctx.fillStyle = '#ffffff';
    ctx.fillText(g.valStr, cx, cy + R * 0.80);

    ctx.restore();
  }

  // =========================================================================
  // Status lights
  // =========================================================================

  /**
   * Draw three round vintage incandescent indicator lights in the left end of
   * the instrument panel, vertically centred.  Exactly one is illuminated:
   *
   *   Green  — comfortable margin: ample altitude, velocity, and fuel to land
   *   Yellow — possible but tight: at least one parameter is marginal
   *   Red    — impossible: cannot shed excess velocity in remaining altitude/fuel
   *
   * Lights are sized at ¼ the gauge diameter and stacked vertically.
   *
   * @param {number} py  Top y-coordinate of the instrument panel.
   */
  _drawStatusLights(ctx, lander, terrain, py) {
    const status = this.assessFeasibility(lander, terrain);

    // Derive light radius from panel height (same cap as gauge radius).
    const gaugeR  = Math.min(52, Math.floor(this.panelH / 2) - 8);
    const R       = Math.max(10, Math.round(gaugeR * 0.25));  // ¼ gauge diameter
    const spacing = R * 2 + 8;                                // centre-to-centre

    // Centre the three lights vertically within the panel.
    const totalSpan = 2 * spacing;                            // first → last centre
    const startY    = py + (this.panelH - totalSpan) / 2;
    const cx        = 14 + R;                                 // near left edge

    const defs = [
      { key: 'green',  bright: '#66ffaa', mid: '#22bb55', dim: '#071a0c' },
      { key: 'yellow', bright: '#ffee88', mid: '#cc8800', dim: '#1c1200' },
      { key: 'red',    bright: '#ff8866', mid: '#cc2211', dim: '#1c0806' },
    ];

    for (let i = 0; i < defs.length; i++) {
      this._drawBulb(ctx, cx, startY + i * spacing, R, defs[i], defs[i].key === status);
    }
  }

  /**
   * Draw one round incandescent-style indicator light.
   *
   * Lit   — bright radial-gradient lens, warm specular highlight, outer bloom.
   * Unlit — dark tinted glass with faint colour ghost (shows what colour it is).
   *
   * @param {object} def  { bright, mid, dim } hex colour strings
   * @param {boolean} lit
   */
  _drawBulb(ctx, cx, cy, R, def, lit) {
    ctx.save();

    // ── Outer bloom (lit only) ──────────────────────────────────────────────
    if (lit) {
      const bloom = ctx.createRadialGradient(cx, cy, R * 0.8, cx, cy, R * 3.8);
      bloom.addColorStop(0, def.mid + 'aa');   // ~67 % alpha at inner edge
      bloom.addColorStop(1, def.mid + '00');   // transparent at outer edge
      ctx.beginPath();
      ctx.arc(cx, cy, R * 3.8, 0, Math.PI * 2);
      ctx.fillStyle = bloom;
      ctx.fill();
    }

    // ── Bezel ───────────────────────────────────────────────────────────────
    const bz = ctx.createRadialGradient(cx - R * 0.3, cy - R * 0.4, 0, cx, cy, R + 3);
    bz.addColorStop(0, '#2c2c40');
    bz.addColorStop(1, '#0c0c18');
    ctx.beginPath();
    ctx.arc(cx, cy, R + 3, 0, Math.PI * 2);
    ctx.fillStyle = bz;
    ctx.fill();
    ctx.strokeStyle = '#383850';
    ctx.lineWidth = 0.8;
    ctx.stroke();

    // ── Lens ─────────────────────────────────────────────────────────────────
    if (lit) {
      // Bright radial gradient — hot spot at upper-left, rich colour outward
      const lens = ctx.createRadialGradient(
        cx - R * 0.3, cy - R * 0.35, R * 0.05,
        cx,           cy,            R,
      );
      lens.addColorStop(0,    def.bright);
      lens.addColorStop(0.40, def.mid);
      lens.addColorStop(1,    def.dim);
      ctx.beginPath();
      ctx.arc(cx, cy, R, 0, Math.PI * 2);
      ctx.fillStyle = lens;
      ctx.fill();

      // Specular highlight — tiny bright oval, simulates filament reflection
      const spec = ctx.createRadialGradient(
        cx - R * 0.35, cy - R * 0.42, 0,
        cx - R * 0.20, cy - R * 0.28, R * 0.48,
      );
      spec.addColorStop(0, 'rgba(255,255,255,0.75)');
      spec.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.beginPath();
      ctx.arc(cx, cy, R, 0, Math.PI * 2);
      ctx.fillStyle = spec;
      ctx.fill();
    } else {
      // Dark tinted glass — very dim, shows potential colour faintly
      ctx.beginPath();
      ctx.arc(cx, cy, R, 0, Math.PI * 2);
      ctx.fillStyle = def.dim;
      ctx.fill();

      // Faint colour ghost so you can tell which colour it would be when lit
      const ghost = ctx.createRadialGradient(cx - R * 0.3, cy - R * 0.3, 0, cx, cy, R);
      ghost.addColorStop(0, def.mid + '22');   // ~13 % alpha
      ghost.addColorStop(1, 'transparent');
      ctx.beginPath();
      ctx.arc(cx, cy, R, 0, Math.PI * 2);
      ctx.fillStyle = ghost;
      ctx.fill();
    }

    // ── Rim inner-edge shadow (gives bezel depth) ────────────────────────────
    const shadow = ctx.createRadialGradient(cx, cy, R * 0.65, cx, cy, R);
    shadow.addColorStop(0, 'transparent');
    shadow.addColorStop(1, 'rgba(0,0,0,0.45)');
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.fillStyle = shadow;
    ctx.fill();

    ctx.restore();
  }

  // =========================================================================
  // Physics assessment
  // =========================================================================

  /**
   * Assess whether a safe landing is still achievable given the lander's
   * current state.  Returns 'green', 'yellow', or 'red'.
   *
   * THREE INDEPENDENT CHECKS:
   *
   *   Vertical — can the lander brake from current vy to MAX_LAND_VY before
   *     hitting the ground at full thrust?
   *     Kinematic stop distance: d = (vy² − vy_min²) / (2 × net_decel)
   *
   *   Horizontal — can the lander shed excess vx in the time available?
   *     Best-case time budget: alt / MAX_LAND_VY  (descent at minimum safe speed).
   *     Best-case horizontal decel: F/m × sin(30°)  (~30° tilt in NAV phase).
   *
   *   Fuel — does the lander have enough propellant to hover-descend to the
   *     ground?  Minimum consumption = hover duty cycle × FUEL_RATE × descent time.
   *
   *   Margin = min( alt/altToStop,  timeAvail/timeToStopVx,  fuel/fuelNeeded )
   *   GREEN  when margin > 3   (comfortable)
   *   YELLOW when margin > 1   (tight but possible)
   *   RED    when margin ≤ 1   (impossible)
   */
  assessFeasibility(lander, terrain) {
    // After a successful outcome the feasibility is always green.
    if (lander.status === 'landed' || lander.status === 'caught') return 'green';
    if (lander.status === 'crashed') return 'red';

    const alt  = lander.getAltitude(terrain);
    const mass = lander.DRY_MASS + lander.fuel;

    // Net upward acceleration with full vertical thrust
    const maxNetDecel = lander.THRUST_FORCE / mass - lander.GRAVITY;

    // ── Vertical ───────────────────────────────────────────────────────────
    const excessVy    = Math.max(0, lander.vy - lander.MAX_LAND_VY);
    // Kinematic: how much altitude needed to brake vy down to MAX_LAND_VY?
    const altToStopVy = excessVy > 0
      ? (lander.vy ** 2 - lander.MAX_LAND_VY ** 2) / (2 * maxNetDecel)
      : 0;

    // ── Horizontal ─────────────────────────────────────────────────────────
    // At ~30° tilt, horizontal decel ≈ F/m × sin(30°) = F/m × 0.5
    const horizDecel   = lander.THRUST_FORCE / mass * 0.5;
    const excessVx     = Math.max(0, Math.abs(lander.vx) - lander.MAX_LAND_VX);
    const timeToStopVx = horizDecel > 0 ? excessVx / horizDecel : (excessVx > 0 ? Infinity : 0);
    // Maximum time available even at the slowest safe descent rate
    const maxTimeAvail = alt / lander.MAX_LAND_VY;

    // ── Fuel ───────────────────────────────────────────────────────────────
    // Minimum delta-V to null all excess velocity (vector magnitude of excess
    // vy and excess vx).  Tsiolkovsky gives the minimum propellant for that dV.
    // This correctly handles Starship's high T/W (no hover-descent assumption).
    const excessDv   = Math.hypot(
      Math.max(0, lander.vy  - lander.MAX_LAND_VY),
      Math.max(0, Math.abs(lander.vx) - lander.MAX_LAND_VX),
    );
    const fuelNeeded = mass * (1 - Math.exp(-excessDv / (lander.ISP * lander.G0)));

    // ── RED? ───────────────────────────────────────────────────────────────
    if (altToStopVy  >= alt)           return 'red';  // can't stop vertically
    if (timeToStopVx >  maxTimeAvail)  return 'red';  // can't stop horizontally
    if (fuelNeeded   >  lander.fuel)   return 'red';  // insufficient propellant

    // ── Margin ─────────────────────────────────────────────────────────────
    const vertMargin  = altToStopVy > 0 ? alt          / altToStopVy  : Infinity;
    const horizMargin = timeToStopVx > 0 ? maxTimeAvail / timeToStopVx : Infinity;
    const fuelMargin  = fuelNeeded   > 0 ? lander.fuel  / fuelNeeded   : Infinity;
    const margin      = Math.min(vertMargin, horizMargin, fuelMargin);

    return margin > 3 ? 'green' : 'yellow';
  }
}
