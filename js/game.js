'use strict';

class Game {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');

    this.keys = {};
    this.lastTime = null;
    this.state = 'playing'; // 'playing' | 'landed' | 'caught' | 'crashing' | 'crashed'

    // Active mode — 'ship' | 'booster' | 'lunar'.  M key cycles and restarts.
    this.mode = 'ship';

    // Create autopilot before init() so it exists when init() resets it.
    this.autopilot = new Autopilot(MODES[this.mode]);

    // Sound system — AudioContext created on first click (browser autoplay policy).
    this.sound = new SoundSystem();

    // Instrument panel strip along the bottom of the canvas.
    this.PANEL_H     = 130;
    this.instruments = new InstrumentPanel(this.PANEL_H);

    // Demo mode state.
    this.demoMode        = false;
    this.demoState       = null;   // 'freeFall' | 'autopilot' | 'waiting'
    this.demoTimer       = 0;
    this._demoYellowTime = 0;      // seconds spent in yellow state this run

    // Crash animation state — holds 'crashing' until debris fades, then 'crashed'.
    this._crashTimer = 0;

    // Zoom level — smoothly ramps to 2.0 when under 200 m above the pad.
    this.zoomLevel = 1.0;

    // Feasibility tracking for audio alerts.
    this._prevFeasibility = null;

    // Click-to-start gate — keeps the game frozen and shows an overlay until the
    // user clicks the canvas.  Satisfies browser autoplay policy (AudioContext
    // requires a user gesture) and captures keyboard focus when embedded in
    // another page so keypresses don't bleed into the host document.
    this._started       = false;
    this._schemHitAreas = [];   // rebuilt each frame; checked on click

    this._resize();
    this._stars = this._buildStarfield();

    // First click: initialise audio, focus canvas for keyboard capture, start game.
    // Subsequent clicks: check schematic hit-areas to toggle failures.
    this.canvas.addEventListener('click', e => {
      if (!this._started) {
        this._started = true;
        this.sound.init();
        this.canvas.focus();
        this._toggleDemo();
        return;
      }
      const rect = this.canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      for (const area of this._schemHitAreas) {
        if (mx >= area.x && mx <= area.x + area.w && my >= area.y && my <= area.y + area.h) {
          this._toggleSchemArea(area);
          break;
        }
      }
    });

    // Keyboard events scoped to the canvas (not window) so they are silenced
    // when the canvas is not focused — important when embedded in a host page.
    this.canvas.addEventListener('keydown', e => {
      this.keys[e.code] = true;

      // Any keypress cancels an active assist mode so the player can take over immediately.
      if (this.autopilot.assistMode) this.autopilot.deactivateAssist(this.lander);

      if (e.code === 'KeyR') this.init();
      if (e.code === 'KeyD') this._toggleDemo();
      if (e.code === 'KeyM') {
        const cycle = { ship: 'booster', booster: 'lunar', lunar: 'ship' };
        this.mode = cycle[this.mode] || 'ship';
        this.autopilot.cfg = MODES[this.mode];
        this.init();
        if (this.demoMode) {
          this.autopilot.activate(this.lander, this.terrain);
          this.demoState = 'autopilot';
        }
      }

      // Controls that only apply outside demo mode.
      if (!this.demoMode) {
        if (e.code === 'KeyA') this.autopilot.toggle(this.lander, this.terrain);

        // Assist modes — only while playing; cancel full autopilot if active.
        if (this.state === 'playing') {
          if (e.code === 'KeyN') this.autopilot.activateAssist('nullRot',      this.lander);
          if (e.code === 'KeyV') this.autopilot.activateAssist('toVertical',   this.lander);
          if (e.code === 'KeyX') this.autopilot.activateAssist('nullVx',       this.lander);
          if (e.code === 'KeyH') this.autopilot.activateAssist('hoverInPlace', this.lander);
          if (e.code === 'KeyL') this.autopilot.activateAssist('flyToHover',   this.lander, this.terrain);
        }
      }

      // Prevent Space from scrolling the host page while the game has focus.
      e.preventDefault();
    });
    this.canvas.addEventListener('keyup', e => { this.keys[e.code] = false; });

    window.addEventListener('resize', () => {
      this._resize();
      this._stars = this._buildStarfield();
      this.init();
    });

    this.init();
    requestAnimationFrame(t => this._loop(t));
  }

  _resize() {
    // Size the canvas to its parent container so the game fills whatever box it
    // is placed in — both as a standalone page (parent = <body>) and when
    // embedded in a host page (parent = some positioned container or <iframe>).
    const p = this.canvas.parentElement;
    this.W = this.canvas.width  = p ? p.clientWidth  : window.innerWidth;
    this.H = this.canvas.height = p ? p.clientHeight : window.innerHeight;
  }

  init() {
    const cfg = MODES[this.mode];
    // Pass usable height (above instrument panel) so terrain stays clear of gauges.
    this.terrain = new Terrain(this.W, this.H - this.PANEL_H, cfg);

    // Place lander at cfg.startAlt metres above the terrain directly below it.
    // No screen-space clamp needed — the scrolling camera will follow wherever startY lands.
    const groundY = this.terrain.getHeightAt(this.W / 2);
    const startY  = groundY - cfg.startAlt;
    this.lander   = new Lander(this.W / 2, startY, cfg);

    // Late-descent approach: horizontal drift + downward sink rate from config.
    const dir = Math.random() < 0.5 ? 1 : -1;
    this.lander.vx = dir * (cfg.startVxBase + Math.random() * cfg.startVxRange);
    this.lander.vy = cfg.startVy + Math.random() * cfg.startVyRange;
    this.state = 'playing';
    this.lastTime = null;

    // Snap camera to the new lander position so there is no pan on the first frame.
    this.cameraY   = this.lander.y - 0.30 * (this.H - this.PANEL_H);
    this.zoomLevel = 1.0;

    // Deactivate autopilot on restart so the new lander starts under manual control.
    this.autopilot.deactivate(this.lander);
    // Seed feasibility baseline so no spurious alert fires on the first frame.
    this._prevFeasibility = this.instruments.assessFeasibility(this.lander, this.terrain);

    // Scoring state — reset on each new run.
    this._maxVy         = 0;    // peak downward speed seen during approach
    this._catchArmFrac  = 0;    // 0 = open, 1 = fully closed (animates after catch)
    this._catchArmTimer = 0;
    this._fuelAtLanding = 0;    // kg remaining at moment of success
    this._landingOffset = 0;    // horizontal distance (m) from target centre at contact
  }

  // =========================================================================
  // Demo mode
  // =========================================================================

  /** Toggle demo mode on/off. */
  _toggleDemo() {
    this.demoMode = !this.demoMode;
    if (this.demoMode) {
      // Fresh start — init resets lander, terrain, and autopilot.
      this.init();
      this.autopilot.activate(this.lander, this.terrain);
      this.demoState       = 'autopilot';
      this._demoYellowTime = 0;
    } else {
      // Hand control back to the player; stop whatever the demo was doing.
      this.demoState = null;
      this.autopilot.deactivate(this.lander);
    }
  }

  /**
   * Run one frame of demo logic.
   * freeFall : no controls; watch feasibility; engage autopilot when it turns red.
   * autopilot: hand off to the full autopilot GNC.
   */
  _stepDemo(dt, l) {
    if (this.demoState === 'freeFall') {
      l.thrusting     = false;
      l.rotatingLeft  = false;
      l.rotatingRight = false;

      const feas = this.instruments.assessFeasibility(l, this.terrain);

      if (feas === 'green') {
        // Reset the yellow timer whenever we're back to green (e.g. at run start).
        this._demoYellowTime = 0;
      } else {
        // Accumulate time spent in yellow or red.
        this._demoYellowTime += dt;

        // Engage autopilot after 1 second of yellow, or immediately on red.
        if (feas === 'red' || this._demoYellowTime >= 1.0) {
          this.autopilot.activate(l, this.terrain);
          this.demoState       = 'autopilot';
          this._demoYellowTime = 0;
        }
      }
    } else if (this.demoState === 'autopilot') {
      this.autopilot.update(dt, l, this.terrain);
    }
    // 'waiting' is handled in _loop() outside the 'playing' guard.
  }

  // =========================================================================
  // Main loop
  // =========================================================================

  _buildStarfield() {
    const stars = [];
    const count = Math.round((this.W * this.H) / 3000);
    for (let i = 0; i < count; i++) {
      stars.push({
        x: Math.random() * this.W,
        y: Math.random() * this.H * 0.8,
        r:          Math.random() < 0.07 ? 1.5 : (Math.random() < 0.3 ? 1.0 : 0.55),
        brightness: 0.25 + Math.random() * 0.65,
      });
    }
    return stars;
  }

  _loop(t) {
    if (this.lastTime === null) this.lastTime = t;
    // Keep lastTime advancing even before start so there is no stale-dt spike
    // when the user first clicks.
    const dt = this._started ? Math.min((t - this.lastTime) / 1000, 0.05) : 0;
    this.lastTime = t;
    this._lastDt = dt;

    // Before first click: render the scene (stars + terrain) with the
    // click-to-start overlay, but skip all physics and input processing.
    if (!this._started) {
      this._render();
      requestAnimationFrame(t => this._loop(t));
      return;
    }

    const l = this.lander;

    if (this.state === 'playing') {
      if (this.demoMode) {
        this._stepDemo(dt, l);
      } else if (this.autopilot.active) {
        // Autopilot owns all control outputs this frame.
        this.autopilot.update(dt, l, this.terrain);
      } else if (this.autopilot.assistMode) {
        // Assist mode: partial autopilot for nullRot / toVertical / nullVx / hover.
        this.autopilot.updateAssist(dt, l, this.terrain);
      } else {
        // Manual control — space/arrow gives full throttle (no variable control).
        l.throttle      = (this.keys['ArrowUp'] || this.keys['Space']) ? 1.0 : 0;
        l.rotatingLeft  = !!(this.keys['KeyJ']);
        l.rotatingRight = !!(this.keys['KeyK']);
      }
      // Track peak downward speed for the scoring overlay.
      if (l.vy > this._maxVy) this._maxVy = l.vy;

      l.update(dt, this.terrain);
      if (l.status !== 'flying') {
        // Kill engine and RCS immediately so sound fades before the overlay.
        l.throttle      = 0;
        l.rotatingLeft  = false;
        l.rotatingRight = false;
        this.autopilot.deactivate(l);

        if (l.status === 'crashed') {
          // Debris animation plays first; overlay shown after fragments fade.
          this.state       = 'crashing';
          this._crashTimer = 0;
          this.sound.playExplosion();
        } else {
          // 'landed' (SHIP), 'caught' (BOOSTER), or 'ditched' (BOOSTER divert)
          this._fuelAtLanding = l.fuel;
          const tgt = this.terrain.target;
          this._landingOffset = Math.abs(l.x - (tgt.x1 + tgt.x2) / 2);
          this.state = l.status;   // preserves 'landed' vs 'caught' vs 'ditched'
          if (this.demoMode) { this.demoState = 'waiting'; this.demoTimer = 3.0; }
        }
      }
    } else if (this.state === 'caught') {
      // Animate Mechazilla arms closing over ~1 second after catch.
      if (this._catchArmFrac < 1) {
        this._catchArmTimer += dt;
        this._catchArmFrac = Math.min(1, this._catchArmTimer);
      }
      // Demo restart — must live here because 'caught' never falls through to
      // the shared demo-waiting branch below.
      if (this.demoMode && this.demoState === 'waiting') {
        this.demoTimer -= dt;
        if (this.demoTimer <= 0) { this.init(); this.autopilot.activate(this.lander, this.terrain); this.demoState = 'autopilot'; }
      }
    } else if (this.state === 'crashing') {
      // Keep advancing debris particles (lander.update fast-returns after doing so).
      l.update(dt, this.terrain);
      // Wait for all debris to disappear (max 3.5 s as a safety cap).
      this._crashTimer += dt;
      if (this.lander.debris.length === 0 || this._crashTimer >= 3.5) {
        this.state = 'crashed';
        if (this.demoMode) { this.demoState = 'waiting'; this.demoTimer = 3.0; }
      }
    } else if (this.demoMode && this.demoState === 'waiting') {
      // Count down; when the timer expires, spin up a new run.
      this.demoTimer -= dt;
      if (this.demoTimer <= 0) {
        this.init();
        this.autopilot.activate(this.lander, this.terrain);
        this.demoState = 'autopilot';
      }
    }

    // Feasibility transition alerts — fire once per green→yellow and *→red crossing.
    // Only commit the state change when the audio context is ready; if it isn't,
    // leave _prevFeasibility unchanged so the transition retries next frame.
    if (l.status === 'flying') {
      const feas = this.instruments.assessFeasibility(l, this.terrain);
      if (feas !== this._prevFeasibility) {
        if (this.sound._ctx) {
          if (feas === 'yellow') this.sound.playWarning();
          if (feas === 'red')    this.sound.playAlert();
          this._prevFeasibility = feas;
        }
        // else: audio not ready yet — keep _prevFeasibility so we retry next frame
      }
    }

    // Update audio every frame (fades out smoothly after landing/crash).
    // Wind hiss uses zero speed after contact so it doesn't persist on the ground.
    const airspeed = l.status === 'flying' ? Math.hypot(l.vx, l.vy) : 0;
    this.sound.update(
      l.fuel > 0 ? l.throttle : 0,
      l.rotatingLeft || l.rotatingRight,
      airspeed,
      this.mode === 'lunar',
    );

    const playH = this.H - this.PANEL_H;

    // Smooth zoom — computed first so the camera can use the updated level.
    // Ramps to 2× when under 200 m above the landing target.
    {
      const tgt        = this.terrain.target;
      const alt        = tgt ? tgt.y - this.lander.y : 9999;
      const targetZoom = (this.state === 'playing' && alt < 200) ? 2.0 : 1.0;
      const alpha      = 1 - Math.exp(-dt / 0.8);
      this.zoomLevel  += (targetZoom - this.zoomLevel) * alpha;
    }

    // Smooth camera — blends between two targets based on zoom level.
    //
    // At zoom 1 (high altitude): keep lander at 30 % from the top.
    // At zoom 2 (under 200 m):   keep the landing pad at the bottom of the
    //                             play area so the lander descends toward it.
    // The blend is linear in zoom so the transition is spatially intuitive.
    {
      const zoom       = this.zoomLevel;
      const tgt        = this.terrain.target;

      // Normal camera: lander tracks 30 % from top.
      const landerCamY = this.lander.y - 0.30 * playH;

      // Zoomed camera: chosen anchor sits at playH - BOTTOM_MARGIN.
      // From the centered-zoom transform: screen_y = (world_y - cameraY - playH/2)*zoom + playH/2
      // Solving for cameraY when world_y=anchor and screen_y = playH - MARGIN:
      //   cameraY = anchor - playH/2 - (playH/2 - MARGIN) / zoom
      //
      // Booster: anchor is the ground — the catch arms are elevated and the ground
      //          gives a better sense of height during the approach.
      // Ship / Lunar: anchor is the landing pad itself.
      const BOTTOM_MARGIN = 20;
      const bottomAnchor  = (this.mode === 'booster') ? this.terrain.groundY : (tgt ? tgt.y : null);
      const padCamY = bottomAnchor !== null
        ? bottomAnchor - playH / 2 - (playH / 2 - BOTTOM_MARGIN) / zoom
        : landerCamY;

      // t=0 at zoom=1 (normal), t=1 at zoom=2 (fully zoomed).
      const t          = zoom - 1.0;
      const targetCamY = landerCamY + t * (padCamY - landerCamY);

      const alpha      = 1 - Math.exp(-dt / 0.4);
      this.cameraY    += (targetCamY - this.cameraY) * alpha;

      // Clamp: keep the ground inside the zoomed viewport.
      // Bottom of visible world = cameraY + playH/2 + playH/(2*zoom); ground must be ≤ that.
      const maxCamY    = this.terrain.groundY - playH / 2 - playH / (2 * zoom) + 80;
      this.cameraY     = Math.min(this.cameraY, maxCamY);
    }

    this._render();
    requestAnimationFrame(t => this._loop(t));
  }

  // =========================================================================
  // Rendering
  // =========================================================================

  _render() {
    const { ctx, W, H } = this;

    const playH = this.H - this.PANEL_H;

    if (this.mode === 'lunar') {
      // Night sky — #00000c with starfield
      ctx.fillStyle = '#00000c';
      ctx.fillRect(0, 0, W, playH);
      // Stars scroll upward as the camera descends (parallax factor 0.06 —
      // slow enough to feel infinitely distant, fast enough to show movement).
      // Wrap with modulo so stars re-enter from the bottom seamlessly.
      const starOffset = this.cameraY * 0.4;
      for (const s of this._stars) {
        const sy = ((s.y - starOffset) % playH + playH) % playH;
        ctx.beginPath();
        ctx.arc(s.x, sy, s.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(255,255,255,${s.brightness.toFixed(2)})`;
        ctx.fill();
      }
    } else {
      // Daytime sky gradient — screen space, above the instrument panel only.
      const grad = ctx.createLinearGradient(0, 0, 0, playH);
      grad.addColorStop(0,    '#1a5fb4');  // deep blue at zenith
      grad.addColorStop(0.65, '#4da6d8');  // mid blue
      grad.addColorStop(1.0,  '#c2e4f5');  // pale haze near horizon
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, W, playH);
    }
    // Instrument panel — keep dark
    ctx.fillStyle = '#06080f';
    ctx.fillRect(0, playH, W, this.PANEL_H);

    // ── World-space elements — camera + optional zoom ────────────────────────
    // Zoom is centered on (W/2, playH/2) so the lander rides up slightly and
    // more ground is visible below it during the approach — exactly what you
    // want when zooming in for a landing.
    ctx.save();
    {
      const zoom = this.zoomLevel;
      const zx = W / 2, zy = playH / 2;
      ctx.translate(zx, zy);
      ctx.scale(zoom, zoom);
      ctx.translate(-zx, -(zy + this.cameraY));
    }

    this.terrain.draw(ctx, this._catchArmFrac);

    // Dashed target-height reference line — full-width horizontal, world space.
    // For BOOSTER this marks the catch arm elevation; for SHIP it marks the
    // landing pad surface (ground level, coincides with the pad marker).
    {
      const targetY = this.terrain.target.y;
      ctx.save();
      ctx.strokeStyle = 'rgba(255,200,50,0.18)';
      ctx.lineWidth   = 1;
      ctx.setLineDash([10, 14]);
      ctx.beginPath();
      ctx.moveTo(0, targetY);
      ctx.lineTo(this.W, targetY);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

    // Autopilot target indicator: pulsing chevron above the selected landing pad.
    // Drawn in world space so it moves with the terrain.
    if (this.autopilot.active && this.autopilot.target) {
      const pad   = this.autopilot.target;
      const cx    = (pad.x1 + pad.x2) / 2;
      const pulse = 0.55 + 0.45 * Math.sin(Date.now() / 220);
      ctx.save();
      ctx.globalAlpha = pulse;
      ctx.fillStyle   = '#00ff88';
      ctx.beginPath();
      ctx.moveTo(cx,      pad.y - 42);
      ctx.lineTo(cx - 10, pad.y - 56);
      ctx.lineTo(cx + 10, pad.y - 56);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }

    this.lander.draw(ctx);

    ctx.restore();
    // ── Screen-space elements (HUD, instruments) below ───────────────────────

    // Off-screen landing site arrow — always visible when the pad is below
    // the bottom of the play area.  Drawn in screen space after restoring
    // the world transform so it never scrolls away.
    if (this.autopilot.active && this.autopilot.target) {
      const pad        = this.autopilot.target;
      const cx         = (pad.x1 + pad.x2) / 2;
      // Correct screen-space y accounting for the zoom transform.
      const zoom       = this.zoomLevel;
      const zy         = playH / 2;
      const padScreenY = (pad.y - this.cameraY - zy) * zoom + zy;
      if (padScreenY > playH - 10) {
        // Pad is off the bottom (or just at the edge) — draw a clamped arrow.
        const pulse  = 0.55 + 0.45 * Math.sin(Date.now() / 220);
        const sx     = Math.max(18, Math.min(W - 18, cx));
        const arrowY = playH - 10;
        ctx.save();
        ctx.globalAlpha = pulse;
        ctx.fillStyle   = '#00ff88';
        // Downward-pointing triangle at bottom edge
        ctx.beginPath();
        ctx.moveTo(sx,      arrowY);
        ctx.lineTo(sx - 10, arrowY - 16);
        ctx.lineTo(sx + 10, arrowY - 16);
        ctx.closePath();
        ctx.fill();
        // Stem
        ctx.fillRect(sx - 2, arrowY - 30, 4, 14);
        ctx.restore();
      }
    }

    this.instruments.draw(ctx, this.lander, this.terrain, this.autopilot, W, H, this._lastDt);
    this._drawHUD();
    this._drawSchematic();

    if (this.state === 'landed') {
      const subtitle = this.mode === 'lunar' ? 'The Eagle has landed.' : 'Successful landing!';
      this._drawOverlay('TOUCHDOWN', '#00ff88', subtitle, this._scoreLines());
    } else if (this.state === 'caught') {
      this._drawOverlay('CAUGHT', '#ffcc00', 'Mechazilla has the booster!', this._scoreLines());
    } else if (this.state === 'ditched') {
      this._drawOverlay('DITCHED', '#ff8800', 'Engine failure — emergency water landing.', this._scoreLines());
    } else if (this.state === 'crashed') {
      const CRASH_SUBTITLES = {
        missed_pad:      'Missed the landing pad.',
        missed_arms:     'Missed the catch arms.',
        ground_impact:   'Ground impact — arms not reached.',
        ditching_failed: 'Divert failed — water impact.',
        tilt:            'Excessive tilt at contact.',
        overspeed:       'Overspeed at contact.',
      };
      const sub = CRASH_SUBTITLES[this.lander.crashReason] || 'Mission failed.';
      this._drawOverlay('CRASHED', '#ff4444', sub);
    }

    if (!this._started) this._drawClickToStart();
  }

  _drawHUD() {
    const { ctx, lander: l } = this;
    let nextBoxY = 24;   // tracks y for stacking status boxes

    // Controls legend — top-left corner, always visible
    {
      const keys = [
        ['↑ / SPC', 'thrust'],
        ['J',       'grid fin ←'],
        ['K',       'grid fin →'],
        ['A',       'autopilot'],
        ['N',       'null spin'],
        ['V',       'vertical'],
        ['X',       'null vx'],
        ['H',       'hover'],
        ['L',       'fly→hover'],
        ['M',       'mode'],
        ['D',       'demo'],
        ['R',       'restart'],
      ];
      ctx.font      = '10px monospace';
      ctx.textAlign = 'left';
      const x0 = 12, keyW = 44, y0 = 16, lineH = 14;
      for (let i = 0; i < keys.length; i++) {
        const y = y0 + i * lineH;
        ctx.fillStyle = '#ffffff';
        ctx.fillText(keys[i][0], x0,          y);
        ctx.fillStyle = '#aaaaaa';
        ctx.fillText(keys[i][1], x0 + keyW,   y);
      }
    }

    // Landing limits reminder (top-right)
    if (this.state === 'playing') {
      ctx.fillStyle = '#2a2a40';
      ctx.font      = '10px monospace';
      ctx.textAlign = 'right';
      ctx.fillText(
        `safe: VY ≤${l.MAX_LAND_VY}  VX ≤${l.MAX_LAND_VX}  tilt ≤${l.MAX_LAND_ANG}°`,
        this.W - 14, 18,
      );
    }

    // Autopilot status indicator
    if (this.autopilot.active) {
      const boxW = 178, boxH = 22;
      const bx   = this.W - boxW - 10, by = nextBoxY;
      ctx.fillStyle   = 'rgba(0,255,136,0.10)';
      ctx.fillRect(bx, by, boxW, boxH);
      ctx.strokeStyle = '#00cc66';
      ctx.lineWidth   = 1;
      ctx.strokeRect(bx, by, boxW, boxH);
      ctx.font        = 'bold 13px monospace';
      ctx.textAlign   = 'right';
      ctx.fillStyle   = '#00ff88';
      ctx.fillText(`◆ AUTOPILOT  ${this.autopilot.phase}`, this.W - 14, by + 15);
      nextBoxY += boxH + 4;
    }

    // Assist mode indicator
    if (this.autopilot.assistMode) {
      const LABELS = {
        nullRot:      'NULL ROT',
        toVertical:   'TO VERTICAL',
        nullVx:       'NULL VX',
        hoverInPlace: 'HOVER',
        flyToHover:   'FLY TO HOVER',
      };
      const label = LABELS[this.autopilot.assistMode] || this.autopilot.assistMode;
      const boxW  = 178, boxH = 22;
      const bx    = this.W - boxW - 10, by = nextBoxY;
      ctx.fillStyle   = 'rgba(255,200,0,0.10)';
      ctx.fillRect(bx, by, boxW, boxH);
      ctx.strokeStyle = '#cc9900';
      ctx.lineWidth   = 1;
      ctx.strokeRect(bx, by, boxW, boxH);
      ctx.font        = 'bold 13px monospace';
      ctx.textAlign   = 'right';
      ctx.fillStyle   = '#ffc800';
      ctx.fillText(`◈ ASSIST  ${label}`, this.W - 14, by + 15);
      nextBoxY += boxH + 4;
    }

    // Engine status indicator — below mode badge, always visible
    {
      const engines  = this.lander.engines;
      const iconR    = 5;
      const spacing  = 14;
      const totalW   = (engines.length - 1) * spacing;
      const startX   = Math.round(this.W / 2 - totalW / 2);
      const iconY    = 52;

      ctx.font      = '8px monospace';
      ctx.textAlign = 'center';
      ctx.fillStyle = '#335533';
      ctx.fillText('ENGINES', this.W / 2, iconY - 7);

      engines.forEach((eng, i) => {
        const cx = startX + i * spacing;
        ctx.beginPath();
        ctx.arc(cx, iconY, iconR, 0, Math.PI * 2);
        ctx.fillStyle   = eng.alive ? '#00cc44' : '#252525';
        ctx.fill();
        ctx.strokeStyle = eng.alive ? '#00ff66' : '#404040';
        ctx.lineWidth   = 1;
        ctx.stroke();
      });
    }

    // Mode indicator — always visible, top-centre
    {
      const label = MODES[this.mode].name;
      const boxW  = 100, boxH = 20;
      const bx    = Math.round(this.W / 2 - boxW / 2), by = 6;
      ctx.fillStyle   = 'rgba(60,100,200,0.15)';
      ctx.fillRect(bx, by, boxW, boxH);
      ctx.strokeStyle = '#3355aa';
      ctx.lineWidth   = 1;
      ctx.strokeRect(bx, by, boxW, boxH);
      ctx.font        = 'bold 12px monospace';
      ctx.textAlign   = 'center';
      ctx.fillStyle   = '#6688dd';
      ctx.fillText(label, this.W / 2, by + 14);
    }

    // Demo mode indicator
    if (this.demoMode) {
      const stateLabel = {
        freeFall: 'FREE FALL',
        autopilot: 'AUTO LAND',
        waiting:  `RESTART ${Math.ceil(Math.max(0, this.demoTimer))}s`,
      }[this.demoState] || '';
      const boxW = 178, boxH = 22;
      const bx   = this.W - boxW - 10, by = nextBoxY;
      ctx.fillStyle   = 'rgba(0,180,255,0.10)';
      ctx.fillRect(bx, by, boxW, boxH);
      ctx.strokeStyle = '#0088cc';
      ctx.lineWidth   = 1;
      ctx.strokeRect(bx, by, boxW, boxH);
      ctx.font        = 'bold 13px monospace';
      ctx.textAlign   = 'right';
      ctx.fillStyle   = '#00ccff';
      ctx.fillText(`◉ DEMO  ${stateLabel}`, this.W - 14, by + 15);
    }
  }

  _toggleSchemArea(area) {
    const l = this.lander;
    if (area.type === 'engine') {
      const eng = l.engines[area.index];
      eng.alive = !eng.alive;
      if (!eng.alive) eng.throttle = 0;
    } else if (area.type === 'gridfin') {
      l.gridFinFailed = !l.gridFinFailed;
    } else if (area.type === 'rcs') {
      l.rcsFailed = !l.rcsFailed;
    }
  }

  // =========================================================================
  // Systems schematic — real-time vehicle status panel (bottom-right)
  // =========================================================================

  _drawSchematic() {
    if (!this._started) return;
    const { ctx, W } = this;
    const l      = this.lander;
    const playH  = this.H - this.PANEL_H;
    const BW = 200, BH = 290;
    const bx = W - BW - 6, by = playH - BH - 6;
    const cx = bx + BW / 2;

    // Rebuild hit areas each frame
    this._schemHitAreas = [];

    ctx.save();

    // ── Panel shell ─────────────────────────────────────────────────────────
    ctx.fillStyle   = 'rgba(2,8,18,0.92)';
    ctx.strokeStyle = '#1c3850';
    ctx.lineWidth   = 1;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(bx, by, BW, BH, 5); else ctx.rect(bx, by, BW, BH);
    ctx.fill(); ctx.stroke();

    // Header
    const title = { booster: 'SUPER HEAVY', ship: 'STARSHIP', lunar: 'APOLLO LM' }[this.mode];
    ctx.font      = 'bold 11px monospace';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#2e5878';
    ctx.fillText(title, cx, by + 13);
    ctx.strokeStyle = '#1c3850'; ctx.lineWidth = 0.5;
    ctx.beginPath(); ctx.moveTo(bx+6, by+17); ctx.lineTo(bx+BW-6, by+17); ctx.stroke();

    // ── Vehicle silhouette (scaled, upright) ────────────────────────────────
    const scale  = (this.mode === 'booster') ? 2.1 : 2.6;
    const schemCY = by + 72;
    ctx.save();
    ctx.beginPath();
    ctx.rect(bx + 2, by + 18, BW - 4, 100);   // clip to silhouette zone
    ctx.clip();
    ctx.translate(cx, schemCY);
    ctx.scale(scale, scale);
    if (l.isShip)       l._drawShip(ctx);
    else if (l.isLunar) l._drawLunar(ctx);
    else                l._drawBooster(ctx);
    ctx.restore();

    // ── Engine section ──────────────────────────────────────────────────────
    this._schemEngRow(ctx, bx, by + 130, BW, l);

    // ── Control surfaces / RCS ──────────────────────────────────────────────
    this._schemSurfaces(ctx, bx, by + 200, BW, l);

    // ── Telemetry ───────────────────────────────────────────────────────────
    this._schemTelemetry(ctx, bx, by + 248, BW, l);

    ctx.restore();
  }

  /** Draw a prominent red X over a rectangular area (marks failed components). */
  _drawRedX(ctx, x, y, w, h) {
    ctx.save();
    ctx.strokeStyle = '#dd2222';
    ctx.lineWidth   = 2.5;
    ctx.globalAlpha = 0.9;
    ctx.beginPath();
    ctx.moveTo(x + 3,     y + 3);
    ctx.lineTo(x + w - 3, y + h - 3);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x + w - 3, y + 3);
    ctx.lineTo(x + 3,     y + h - 3);
    ctx.stroke();
    ctx.restore();
  }

  /** Throttle bars + gimbal angle for every engine. */
  _schemEngRow(ctx, bx, y, BW, l) {
    const n    = l.engines.length;
    const colW = BW / n;

    // Section label
    ctx.font      = '10px monospace';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#2a4a62';
    ctx.fillText('ENGINES', bx + 8, y + 11);
    ctx.strokeStyle = '#1c3040'; ctx.lineWidth = 0.5;
    ctx.beginPath(); ctx.moveTo(bx+6, y+14); ctx.lineTo(bx+BW-6, y+14); ctx.stroke();

    l.engines.forEach((eng, i) => {
      const ex  = bx + (i + 0.5) * colW;
      const barW = 14, barH = 34, barX = ex - barW/2, barY = y + 20;

      // Hit area: label + bar + readouts below
      const hitX = barX - 8, hitY = barY - 15;
      const hitW = barW + 16, hitH = barH + 32;
      this._schemHitAreas.push({ type: 'engine', index: i, x: hitX, y: hitY, w: hitW, h: hitH });

      // Bar background
      ctx.fillStyle = '#080e18';
      ctx.fillRect(barX, barY, barW, barH);

      // Throttle fill
      if (eng.alive && eng.throttle > 0) {
        const fh = barH * eng.throttle;
        const g  = ctx.createLinearGradient(0, barY + barH - fh, 0, barY + barH);
        g.addColorStop(0, eng.throttle > 0.6 ? '#00ee66' : '#99bb00');
        g.addColorStop(1, '#005522');
        ctx.fillStyle = g;
        ctx.fillRect(barX, barY + barH - fh, barW, fh);
      }

      // Bar border
      ctx.strokeStyle = eng.alive ? '#1e4830' : '#401818';
      ctx.lineWidth   = 0.8;
      ctx.strokeRect(barX, barY, barW, barH);

      ctx.font      = '10px monospace';
      ctx.textAlign = 'center';

      // Engine label
      ctx.fillStyle = '#2a4a62';
      ctx.fillText(n === 1 ? 'DPS' : `E${i+1}`, ex, barY - 3);

      // Throttle %
      const pct = Math.round(eng.throttle * 100);
      ctx.fillStyle = eng.alive ? (pct > 0 ? '#00cc55' : '#2a4438') : '#663333';
      ctx.fillText(eng.alive ? `${pct}%` : 'FAIL', ex, barY + barH + 12);

      // Gimbal angle
      const gd    = eng.gimbal * 180 / Math.PI;
      const gdStr = Math.abs(gd) < 0.05 ? '0.0°' : `${gd > 0 ? '+' : ''}${gd.toFixed(1)}°`;
      ctx.fillStyle = Math.abs(gd) > 0.3 ? '#bbcc44' : '#2a4050';
      ctx.fillText(gdStr, ex, barY + barH + 24);

      // Red X over entire hit area if dead
      if (!eng.alive) {
        this._drawRedX(ctx, hitX, hitY, hitW, hitH);
      }
    });
  }

  /** Grid fin deflection (Booster/Ship) or RCS firing state (Lunar). */
  _schemSurfaces(ctx, bx, y, BW, l) {
    ctx.strokeStyle = '#1c3040'; ctx.lineWidth = 0.5;
    ctx.beginPath(); ctx.moveTo(bx+6, y); ctx.lineTo(bx+BW-6, y); ctx.stroke();

    ctx.font      = '10px monospace';
    ctx.textAlign = 'left';

    if (l.isLunar) {
      // ── RCS thrusters ─────────────────────────────────────────────────────
      ctx.fillStyle = '#2a4a62';
      ctx.fillText('RCS', bx + 8, y + 12);

      const rcsY = y + 28;
      const mid  = bx + BW / 2;

      // One hit area covering the whole RCS block
      this._schemHitAreas.push({ type: 'rcs', x: bx + 6, y: y + 4, w: BW - 12, h: 42 });

      for (const [active, label, ax, dir] of [
        [l.rotatingLeft,  '← CCW', mid - 52, -1],
        [l.rotatingRight, 'CW →',  mid + 52,  1],
      ]) {
        ctx.fillStyle   = (active && !l.rcsFailed) ? '#00cc88' : '#0e2018';
        ctx.strokeStyle = (active && !l.rcsFailed) ? '#00ff88' : '#1a3828';
        ctx.lineWidth   = 1;
        ctx.beginPath();
        ctx.moveTo(ax + dir * 12, rcsY);
        ctx.lineTo(ax - dir * 10, rcsY - 8);
        ctx.lineTo(ax - dir * 10, rcsY + 8);
        ctx.closePath();
        ctx.fill(); ctx.stroke();

        ctx.fillStyle = (active && !l.rcsFailed) ? '#00ff88' : '#244433';
        ctx.font      = '10px monospace';
        ctx.textAlign = 'center';
        ctx.fillText(label, ax, rcsY + 4);
      }

      // Red X over RCS block if failed
      if (l.rcsFailed) {
        this._drawRedX(ctx, bx + 6, y + 4, BW - 12, 42);
      }

      // Autopilot gimbal torque indicator
      const gd = l.engines[0]?.gimbal * 180 / Math.PI || 0;
      ctx.textAlign = 'center';
      ctx.fillStyle = Math.abs(gd) > 0.2 ? '#bbcc44' : '#2a3a2a';
      ctx.font      = '10px monospace';
      ctx.fillText(`GIMBAL ${gd > 0 ? '+' : ''}${gd.toFixed(1)}°`, bx + BW / 2, rcsY + 22);

    } else {
      // ── Grid fins ─────────────────────────────────────────────────────────
      const label = l.isShip ? 'FLAPS / FINS' : 'GRID FINS';
      ctx.fillStyle = '#2a4a62';
      ctx.fillText(label, bx + 8, y + 12);

      // Aero authority readout (top right)
      const auth    = l.getRotAuthority();
      const authPct = Math.min(100, Math.round((auth - 0.04) / 0.10 * 100));
      ctx.textAlign = 'right';
      ctx.fillStyle = authPct > 50 ? '#2a6a44' : '#2a3a3a';
      ctx.fillText(`AERO ${authPct}%`, bx + BW - 8, y + 12);

      const alive       = l.engines.filter(e => e.alive);
      const meanGimbal  = alive.length ? alive.reduce((s, e) => s + e.gimbal, 0) / alive.length : 0;
      const deflDeg     = meanGimbal * 180 / Math.PI;
      const finCY       = y + 30;
      const mid         = bx + BW / 2;

      // Hit area covering both fins
      const finHitX = mid - 58, finHitY = finCY - 12, finHitW = 116, finHitH = 36;
      this._schemHitAreas.push({ type: 'gridfin', x: finHitX, y: finHitY, w: finHitW, h: finHitH });

      // Left fin
      ctx.save();
      ctx.translate(mid - 38, finCY);
      ctx.rotate(meanGimbal * 8);
      ctx.fillStyle   = '#2e4055';
      ctx.strokeStyle = l.gridFinFailed ? '#401818' : '#4a6070';
      ctx.lineWidth   = 0.8;
      ctx.fillRect(-20, -6, 40, 12);
      ctx.strokeRect(-20, -6, 40, 12);
      for (const gx of [-10, 0, 10]) {
        ctx.strokeStyle = l.gridFinFailed ? '#300e0e' : '#3a5060'; ctx.lineWidth = 0.4;
        ctx.beginPath(); ctx.moveTo(gx, -6); ctx.lineTo(gx, 6); ctx.stroke();
      }
      ctx.restore();

      // Right fin (mirror deflection)
      ctx.save();
      ctx.translate(mid + 38, finCY);
      ctx.rotate(-meanGimbal * 8);
      ctx.fillStyle   = '#2e4055';
      ctx.strokeStyle = l.gridFinFailed ? '#401818' : '#4a6070';
      ctx.lineWidth   = 0.8;
      ctx.fillRect(-20, -6, 40, 12);
      ctx.strokeRect(-20, -6, 40, 12);
      for (const gx of [-10, 0, 10]) {
        ctx.strokeStyle = l.gridFinFailed ? '#300e0e' : '#3a5060'; ctx.lineWidth = 0.4;
        ctx.beginPath(); ctx.moveTo(gx, -6); ctx.lineTo(gx, 6); ctx.stroke();
      }
      ctx.restore();

      // Red X over fin hit area if failed
      if (l.gridFinFailed) {
        this._drawRedX(ctx, finHitX, finHitY, finHitW, finHitH);
      }

      // Deflection value
      const ds = Math.abs(deflDeg) < 0.05 ? '0.00°' : `${deflDeg > 0 ? '+' : ''}${deflDeg.toFixed(2)}°`;
      ctx.font      = '10px monospace';
      ctx.textAlign = 'center';
      ctx.fillStyle = Math.abs(deflDeg) > 0.3 ? '#bbcc44' : '#2a4050';
      ctx.fillText(ds, mid, finCY + 22);
    }
  }

  /** Tilt angle horizon indicator + angular rate. */
  _schemTelemetry(ctx, bx, y, BW, l) {
    ctx.strokeStyle = '#1c3040'; ctx.lineWidth = 0.5;
    ctx.beginPath(); ctx.moveTo(bx+6, y); ctx.lineTo(bx+BW-6, y); ctx.stroke();

    const mid     = bx + BW / 2;
    const angDeg  = (l.angle     * 180 / Math.PI).toFixed(1);
    const rateDeg = (l.angularVel * 180 / Math.PI).toFixed(1);

    // Mini horizon arc
    const hx = mid - 36, hy = y + 20, hr = 14;
    ctx.strokeStyle = '#1e3a54'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.arc(hx, hy, hr, Math.PI, 0); ctx.stroke();
    // Needle
    const needleAng = -Math.PI / 2 + l.angle;
    const tiltAbs   = Math.abs(l.angle);
    ctx.strokeStyle = tiltAbs > l.MAX_LAND_ANG * Math.PI/180 * 1.2 ? '#ff4444'
                    : tiltAbs > l.MAX_LAND_ANG * Math.PI/180 * 0.6 ? '#ffcc00'
                    : '#00ee88';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(hx, hy);
    ctx.lineTo(hx + Math.cos(needleAng) * hr, hy + Math.sin(needleAng) * hr);
    ctx.stroke();
    ctx.fillStyle = '#445566';
    ctx.beginPath(); ctx.arc(hx, hy, 2, 0, Math.PI * 2); ctx.fill();

    // Numeric values
    ctx.font      = '10px monospace';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#2a4a62';
    ctx.fillText('TILT', hx - 4, y + 10);
    ctx.fillStyle = tiltAbs > l.MAX_LAND_ANG * Math.PI/180 * 1.2 ? '#ff4444'
                  : tiltAbs > l.MAX_LAND_ANG * Math.PI/180 * 0.6 ? '#ffcc00' : '#00cc66';
    ctx.fillText(`${angDeg}°`, hx - 4, y + 33);

    const rx = mid + 10;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#2a4a62';
    ctx.fillText('ω', rx, y + 10);
    const rateAbs = Math.abs(l.angularVel);
    ctx.fillStyle = rateAbs > 0.15 ? '#ffcc00' : '#334455';
    ctx.fillText(`${rateDeg}°/s`, rx, y + 22);

    // Leg deploy (Ship only)
    if (l.isShip) {
      ctx.fillStyle = '#2a4a62';
      ctx.fillText('LEGS', rx, y + 34);
      ctx.fillStyle = l.legDeployFrac > 0.95 ? '#00cc66' : l.legDeployFrac > 0.1 ? '#ffcc00' : '#334455';
      ctx.fillText(`${Math.round(l.legDeployFrac * 100)}%`, rx + 36, y + 34);
    }
  }

  _drawClickToStart() {
    const { ctx, W, H } = this;

    // Dark vignette over the static scene.
    ctx.fillStyle = 'rgba(0,0,8,0.72)';
    ctx.fillRect(0, 0, W, H);

    ctx.textAlign    = 'center';
    ctx.textBaseline = 'middle';

    const titleText = this.mode === 'lunar' ? 'LUNAR LANDER' : 'STARSHIP LANDER';
    const titleColor = this.mode === 'lunar' ? '#aaaaff' : '#5599ff';
    ctx.font      = 'bold 52px monospace';
    ctx.fillStyle = titleColor;
    ctx.fillText(titleText, W / 2, H / 2 - 54);

    const subtitlePrefix = this.mode === 'lunar' ? 'NASA ' : 'SpaceX ';
    ctx.font      = '17px monospace';
    ctx.fillStyle = '#8899bb';
    ctx.fillText(`${subtitlePrefix}${MODES[this.mode].label}`, W / 2, H / 2 - 14);

    ctx.font      = 'bold 22px monospace';
    ctx.fillStyle = '#ffffff';
    ctx.fillText('CLICK TO PLAY', W / 2, H / 2 + 30);

    ctx.textBaseline = 'alphabetic';
  }

  /** Scoring text lines shown in the success overlay. */
  _scoreLines() {
    const fuelPct = this.lander.maxFuel > 0
      ? Math.round(this._fuelAtLanding / this.lander.maxFuel * 100)
      : 0;
    return [
      `accuracy  ${this._landingOffset.toFixed(1)} m from centre`,
      `max vy    ${this._maxVy.toFixed(1)} m/s  (limit ${this.lander.MAX_LAND_VY} m/s)`,
      `fuel left ${fuelPct}%  (${Math.round(this._fuelAtLanding)} kg)`,
    ];
  }

  _drawOverlay(title, titleColor, subtitle, scoreLines = null) {
    const { ctx, W, H } = this;
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(0, 0, W, H);

    ctx.textAlign = 'center';
    ctx.font = 'bold 52px monospace';
    ctx.fillStyle = titleColor;
    ctx.fillText(title, W / 2, H / 2 - 38);

    ctx.font = '20px monospace';
    ctx.fillStyle = '#aaaaaa';
    ctx.fillText(subtitle, W / 2, H / 2 + 4);

    if (scoreLines) {
      ctx.font      = '13px monospace';
      ctx.fillStyle = '#778899';
      for (let i = 0; i < scoreLines.length; i++) {
        ctx.fillText(scoreLines[i], W / 2, H / 2 + 36 + i * 18);
      }
    }

    if (!this.demoMode) {
      ctx.font = '14px monospace';
      ctx.fillStyle = '#555566';
      ctx.fillText('Press R to restart', W / 2, H / 2 + (scoreLines ? 36 + scoreLines.length * 18 + 16 : 58));
    }
  }
}

window.addEventListener('load', () => new Game(document.getElementById('gameCanvas')));
