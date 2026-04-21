'use strict';

class Terrain {
  constructor(width, height, cfg) {
    this.width  = width;
    this.height = height;
    this.cfg    = cfg;
    this.isShip  = (cfg.name === 'SHIP');
    this.isLunar = (cfg.name === 'LUNAR');
    if (this.isLunar) {
      this._buildLunar();
    } else {
      this._buildSite();
    }
  }

  _buildLunar() {
    const W          = this.width;
    const H          = this.height;
    const cfg        = this.cfg;
    const N          = cfg.terrainSegments  || 128;
    const initScale  = (cfg.terrainInitScale || 0.65) * H;
    const halving    = cfg.terrainHalving   || 0.55;
    const PAD_SEGS   = 10;   // landing pad width in terrain segments

    this.terrainN  = N;
    this.terrainDX = W / N;

    // ── Midpoint-displacement height array ──────────────────────────────────
    const h = new Float64Array(N + 1);
    h[0] = h[N] = H * 0.86;   // boundary heights at 86 % of canvas

    const mpd = (lo, hi, scale) => {
      if (hi - lo <= 1) return;
      const mid = (lo + hi) >> 1;
      h[mid] = (h[lo] + h[hi]) / 2 + (Math.random() * 2 - 1) * scale;
      mpd(lo, mid, scale * halving);
      mpd(mid, hi, scale * halving);
    };
    mpd(0, N, initScale);

    // Clamp to visible range
    const minH = H * 0.45;
    const maxH = H * 0.93;
    for (let i = 0; i <= N; i++) h[i] = Math.max(minH, Math.min(maxH, h[i]));

    // ── Landing pad — force-flat segment 35–65 % from left ──────────────────
    const padCenter = Math.floor(N * (0.35 + Math.random() * 0.30));
    const padL      = Math.max(1,     padCenter - Math.floor(PAD_SEGS / 2));
    const padR      = Math.min(N - 1, padL + PAD_SEGS);
    const padY      = (h[padL] + h[padR]) / 2;
    for (let i = padL; i <= padR; i++) h[i] = padY;
    // Smooth one neighbour on each side to avoid vertical cliff edges
    if (padL > 1)  h[padL - 1] = (h[padL - 2] + padY) / 2;
    if (padR < N - 1) h[padR + 1] = (padY + h[padR + 2]) / 2;

    this.lunarHeights = h;

    // groundY is the pad surface — used for camera floor clamp and tgtOffset
    this.groundY = padY;

    this.lunarPad = {
      x1: padL * this.terrainDX,
      x2: padR * this.terrainDX,
      y:  padY,
    };

    // Keep field names consistent so non-mode-aware code doesn't crash
    this.landingPad = this.lunarPad;
    this.catchZone  = null;
    this.towerX     = -9999;
    this.towerTopY  = 0;
    this.towerH     = 0;
  }

  _buildSite() {
    // Flat ground
    this.groundY = this.height * 0.92;

    // Mechazilla / OLM tower — 55 % from left, 130 m tall
    this.towerX    = this.width  * 0.55;
    this.towerH    = 130;
    this.towerTopY = this.groundY - this.towerH;

    // Catch zone (BOOSTER) — arms 80 m above ground, ±15 m from tower centre
    this.catchZone = {
      x1: this.towerX - 15,
      x2: this.towerX + 15,
      y:  this.groundY - 80,
    };

    // Landing pad (SHIP) — 40 m wide at ground level, offset to the right of the tower
    this.landingPad = {
      x1: this.towerX + 30,
      x2: this.towerX + 70,
      y:  this.groundY,
    };

    // Water divert zone (BOOSTER engine failure) — in the ocean, centred at ~16 % of canvas.
    // Wide enough to be a reasonable target with degraded guidance from asymmetric thrust.
    const coastX = this.width * 0.35;
    this.waterDivertZone = {
      x1: coastX * 0.17,   // ≈ 6 % from left edge
      x2: coastX * 0.74,   // ≈ 26 % from left edge
      y:  this.groundY,    // at water surface
    };

    // Flag set by autopilot when an engine failure triggers a divert.
    this.divertActive = false;
  }

  // Mode-appropriate landing target.
  get target() {
    if (this.isLunar) return this.lunarPad;
    if (this.divertActive) return this.waterDivertZone;
    return this.isShip ? this.landingPad : this.catchZone;
  }

  // Terrain height at world-x.  Procedurally interpolated for lunar; flat for Starbase.
  getHeightAt(x) {
    if (!this.isLunar) return this.groundY;
    const t  = x / this.terrainDX;
    const lo = Math.max(0, Math.floor(t));
    const hi = Math.min(this.terrainN, lo + 1);
    const f  = t - lo;
    return this.lunarHeights[lo] * (1 - f) + this.lunarHeights[hi] * f;
  }

  // Minimum y (highest terrain) in the x-range [x1, x2].
  // Used by the autopilot terrain-clearance override for lunar.
  getMinYInRange(x1, x2) {
    if (!this.isLunar) return this.groundY;
    const lo = Math.max(0, Math.floor(x1 / this.terrainDX));
    const hi = Math.min(this.terrainN, Math.ceil(x2  / this.terrainDX));
    let minY = Infinity;
    for (let i = lo; i <= hi; i++) minY = Math.min(minY, this.lunarHeights[i]);
    return minY;
  }

  // Returns the target object if the foot x-span falls within the mode-appropriate
  // target zone (with a small tolerance), or null otherwise.
  isOnLandingPad(x1, x2) {
    const tgt = this.target;
    const TOL = 4;
    return (x1 >= tgt.x1 - TOL && x2 <= tgt.x2 + TOL) ? tgt : null;
  }

  draw(ctx, catchArmFrac = 0) {
    if (this.isLunar) {
      this._drawLunarTerrain(ctx);
      return;
    }
    ctx.save();

    const G  = this.groundY;
    const W  = this.width;
    const tX = this.towerX;

    // ── Ocean (left ~35 %) ───────────────────────────────────────────────────
    const coastX = Math.round(W * 0.35);

    ctx.fillStyle = '#1a6a9e';
    ctx.fillRect(0, G, coastX, this.height - G + 10);

    // Wave shimmer — brighter in daylight
    ctx.lineWidth = 1;
    for (let wy = G + 5; wy < G + 32; wy += 7) {
      ctx.strokeStyle = `rgba(100,185,225,${0.55 - (wy - G) / 80})`;
      ctx.beginPath(); ctx.moveTo(0, wy); ctx.lineTo(coastX, wy); ctx.stroke();
    }

    // ── Land — Boca Chica coastal plain ─────────────────────────────────────
    ctx.fillStyle = '#4a3e2c';
    ctx.fillRect(coastX, G, W - coastX, this.height - G + 10);

    // ── Ground line ──────────────────────────────────────────────────────────
    ctx.strokeStyle = '#6a5c3e';
    ctx.lineWidth   = 1;
    ctx.beginPath(); ctx.moveTo(0, G); ctx.lineTo(W, G); ctx.stroke();

    // Coastline cliff edge
    ctx.strokeStyle = '#4a7a9e';
    ctx.lineWidth   = 1.5;
    ctx.beginPath(); ctx.moveTo(coastX, G - 2); ctx.lineTo(coastX, G + 18); ctx.stroke();

    // ── Distant facility silhouettes ─────────────────────────────────────────
    ctx.fillStyle = '#3a3020';
    const bx = tX + 55;
    ctx.fillRect(bx,       G - 16,  20, 16);   // hangar
    ctx.fillRect(bx + 28,  G -  8,  12,  8);   // small building
    ctx.fillRect(bx + 46,  G - 22,   8, 22);   // tank or mast

    // ── Mechazilla / OLM tower ───────────────────────────────────────────────
    const tTop = this.towerTopY;
    const tL   = tX - 5;
    const tR   = tX + 5;

    // Main columns
    ctx.strokeStyle = '#aaaacc';
    ctx.lineWidth   = 2.5;
    ctx.beginPath(); ctx.moveTo(tL, G); ctx.lineTo(tL, tTop); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(tR, G); ctx.lineTo(tR, tTop); ctx.stroke();

    // X-brace cross-members
    ctx.strokeStyle = '#888899';
    ctx.lineWidth   = 1;
    const bStep = 18;
    for (let seg = 0, y = G; y > tTop + bStep; y -= bStep, seg++) {
      const y2 = y - bStep;
      ctx.beginPath();
      if (seg % 2 === 0) {
        ctx.moveTo(tL, y); ctx.lineTo(tR, y2);
      } else {
        ctx.moveTo(tR, y); ctx.lineTo(tL, y2);
      }
      ctx.stroke();
    }

    // Crane head / cap
    ctx.fillStyle = '#8888aa';
    ctx.fillRect(tL - 4, tTop - 10, 18, 10);

    // Crane boom extending right
    ctx.strokeStyle = '#9999bb';
    ctx.lineWidth   = 2;
    ctx.beginPath();
    ctx.moveTo(tX - 2, tTop - 5);
    ctx.lineTo(tX + 38, tTop - 5);
    ctx.stroke();
    // Hoist cable (suggestion)
    ctx.strokeStyle = '#7a7a8a';
    ctx.lineWidth   = 0.8;
    ctx.beginPath();
    ctx.moveTo(tX + 32, tTop - 5);
    ctx.lineTo(tX + 32, tTop + 15);
    ctx.stroke();

    // ── Mode-specific target ─────────────────────────────────────────────────

    if (this.isShip) {
      // ── SHIP: Landing pad at ground level ──────────────────────────────────
      const pad = this.landingPad;
      const cx  = (pad.x1 + pad.x2) / 2;

      // Pad surface marking
      ctx.strokeStyle = '#00ff88';
      ctx.lineWidth   = 3;
      ctx.beginPath(); ctx.moveTo(pad.x1, pad.y); ctx.lineTo(pad.x2, pad.y); ctx.stroke();

      // Marker posts
      ctx.lineWidth = 2;
      for (const px of [pad.x1, pad.x2]) {
        ctx.strokeStyle = '#00cc66';
        ctx.beginPath(); ctx.moveTo(px, pad.y); ctx.lineTo(px, pad.y - 12); ctx.stroke();
      }

      // LZ label
      ctx.fillStyle = '#009944';
      ctx.font      = '10px monospace';
      ctx.textAlign = 'center';
      ctx.fillText('LZ', cx, pad.y - 16);

    } else {
      // ── BOOSTER: Mechazilla catch arms ─────────────────────────────────────
      const arms = this.catchZone;
      const armY = arms.y;
      const cx   = (arms.x1 + arms.x2) / 2;

      // Vertical support from tower to arm height
      ctx.strokeStyle = '#aa8800';
      ctx.lineWidth   = 2;
      ctx.beginPath();
      ctx.moveTo(tX, armY);
      ctx.lineTo(tX, G);
      ctx.stroke();

      // Catch arms — two separate arms extending outward from the tower.
      // When catchArmFrac > 0 (post-catch), tips animate inward to grip the booster.
      // At frac=0: open at arms.x1 / arms.x2 (±15 m from tower).
      // At frac=1: closed at towerX ± 5 (just outside booster body).
      const leftTip  = arms.x1 + catchArmFrac * (tX - 5  - arms.x1);
      const rightTip = arms.x2 + catchArmFrac * (tX + 5  - arms.x2);

      ctx.strokeStyle = '#ffcc00';
      ctx.lineWidth   = 5;
      ctx.lineCap     = 'round';
      ctx.beginPath(); ctx.moveTo(tX, armY); ctx.lineTo(leftTip,  armY); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(tX, armY); ctx.lineTo(rightTip, armY); ctx.stroke();
      ctx.lineCap = 'butt';

      // Arm tip markers (vertical ticks) — follow the tips as they close
      ctx.strokeStyle = '#ffaa00';
      ctx.lineWidth   = 2;
      for (const ax of [leftTip, rightTip]) {
        ctx.beginPath(); ctx.moveTo(ax, armY - 7); ctx.lineTo(ax, armY + 7); ctx.stroke();
      }

      // CATCH label (or HOLD when arms are closed)
      ctx.fillStyle = catchArmFrac > 0.9 ? '#ffee44' : '#ffcc00';
      ctx.font      = '10px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(catchArmFrac > 0.9 ? 'HOLD' : 'CATCH', cx, armY - 12);
    }

    // ── Water divert zone ────────────────────────────────────────────────────
    if (this.divertActive) {
      const wdz = this.waterDivertZone;
      const wCx = (wdz.x1 + wdz.x2) / 2;
      const s   = 10;

      // Pulsing orange X on the water surface
      ctx.strokeStyle = '#ff5500';
      ctx.lineWidth   = 3;
      ctx.lineCap     = 'round';
      ctx.beginPath(); ctx.moveTo(wCx - s, G - s); ctx.lineTo(wCx + s, G + s); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(wCx + s, G - s); ctx.lineTo(wCx - s, G + s); ctx.stroke();
      ctx.lineCap     = 'butt';

      // Zone boundary ticks
      ctx.strokeStyle = '#ff5500';
      ctx.lineWidth   = 2;
      for (const bx of [wdz.x1, wdz.x2]) {
        ctx.beginPath(); ctx.moveTo(bx, G - 8); ctx.lineTo(bx, G + 4); ctx.stroke();
      }

      ctx.fillStyle = '#ff5500';
      ctx.font      = '10px monospace';
      ctx.textAlign = 'center';
      ctx.fillText('DITCH', wCx, G - 14);
    }

    ctx.restore();
  }

  // ── Procedural lunar terrain ───────────────────────────────────────────────
  _drawLunarTerrain(ctx) {
    const W   = this.width;
    const H   = this.height;
    const dx  = this.terrainDX;
    const h   = this.lunarHeights;
    const N   = this.terrainN;
    const pad = this.lunarPad;

    // Terrain filled polygon
    ctx.beginPath();
    ctx.moveTo(0, h[0]);
    for (let i = 1; i <= N; i++) ctx.lineTo(i * dx, h[i]);
    ctx.lineTo(W, H + 10);
    ctx.lineTo(0, H + 10);
    ctx.closePath();
    ctx.fillStyle = '#0d0f1c';
    ctx.fill();

    // Terrain surface outline
    ctx.beginPath();
    ctx.moveTo(0, h[0]);
    for (let i = 1; i <= N; i++) ctx.lineTo(i * dx, h[i]);
    ctx.strokeStyle = '#7777aa';
    ctx.lineWidth   = 1.5;
    ctx.stroke();

    // Landing pad surface
    const padCx = (pad.x1 + pad.x2) / 2;
    ctx.strokeStyle = '#00ff88';
    ctx.lineWidth   = 3;
    ctx.beginPath();
    ctx.moveTo(pad.x1, pad.y);
    ctx.lineTo(pad.x2, pad.y);
    ctx.stroke();

    // Pad marker posts
    ctx.lineWidth = 2;
    for (const px of [pad.x1, pad.x2]) {
      ctx.strokeStyle = '#00cc66';
      ctx.beginPath();
      ctx.moveTo(px, pad.y);
      ctx.lineTo(px, pad.y - 12);
      ctx.stroke();
    }

    // LZ label
    ctx.fillStyle   = '#009944';
    ctx.font        = '10px monospace';
    ctx.textAlign   = 'center';
    ctx.fillText('LZ', padCx, pad.y - 16);
  }
}
