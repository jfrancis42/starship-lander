'use strict';

/**
 * SoundSystem — Web Audio API sound engine for the lunar lander.
 *
 * ARCHITECTURE
 * ────────────
 * A single looping white-noise buffer is the source for both sounds.
 * Two parallel filter chains with independent gain nodes produce:
 *
 *   Engine : noise → lowpass(130 Hz, Q 2.0) → engineGain → destination
 *            Deep, bassy rocket rumble.  Fades in slowly (τ = 80 ms),
 *            fades out a little slower (τ = 150 ms) for an afterburn feel.
 *
 *   RCS    : noise → bandpass(900 Hz, Q 3.5) → rcsGain → destination
 *            High-frequency hiss / pop.  Very fast attack/release (τ = 20 ms)
 *            so individual bang-bang firings sound crisp and staccato.
 *
 * BROWSER AUTOPLAY POLICY
 * ───────────────────────
 * Call init() on the first user keydown — at that point the browser will
 * allow an AudioContext to start.  Subsequent calls to init() are no-ops.
 * update() is safe to call every frame even before init().
 */
class SoundSystem {
  constructor() {
    this._ctx            = null;
    this._engineGain     = null;
    this._engFilter      = null;
    this._rcsGain        = null;
    this._windGain       = null;
    this._engineThrottle = 0;     // last commanded throttle (0–1)
    this._rcsOn          = false;
    this._lastSpeed      = 0;
  }

  // =========================================================================
  // Public
  // =========================================================================

  /**
   * Create the AudioContext and wire up the node graph.
   * Must be called during (or after) a user-gesture event so the browser
   * allows audio to start.  Safe to call multiple times.
   */
  init() {
    if (this._ctx) {
      // Resume if the browser suspended the context after a period of silence.
      if (this._ctx.state === 'suspended') this._ctx.resume();
      return;
    }

    try {
      this._ctx = new (window.AudioContext || window.webkitAudioContext)();
    } catch (e) {
      // Browser doesn't support Web Audio — run silently.
      return;
    }

    const ctx = this._ctx;

    // ── White noise buffer (2 s, looping) ──────────────────────────────────
    const bufLen = ctx.sampleRate * 2;
    const buf    = ctx.createBuffer(1, bufLen, ctx.sampleRate);
    const ch     = buf.getChannelData(0);
    for (let i = 0; i < bufLen; i++) ch[i] = Math.random() * 2 - 1;

    this._noiseBuf = buf;           // kept for one-shot explosion reuse

    const noise = ctx.createBufferSource();
    noise.buffer = buf;
    noise.loop   = true;
    noise.start();

    // ── Engine chain ────────────────────────────────────────────────────────
    // Raptor 2 engines: much lower fundamental than Apollo DPS.
    // Filter sweeps 65 Hz (idle/min throttle) → 180 Hz (full thrust).
    const engFilter = ctx.createBiquadFilter();
    engFilter.type            = 'lowpass';
    engFilter.frequency.value = 65;
    engFilter.Q.value         = 2.5;

    this._engFilter = engFilter;

    this._engineGain       = ctx.createGain();
    this._engineGain.gain.value = 0;

    noise.connect(engFilter);
    engFilter.connect(this._engineGain);
    this._engineGain.connect(ctx.destination);

    // ── RCS chain ────────────────────────────────────────────────────────────
    const rcsFilter = ctx.createBiquadFilter();
    rcsFilter.type            = 'bandpass';
    rcsFilter.frequency.value = 900;
    rcsFilter.Q.value         = 3.5;

    this._rcsGain       = ctx.createGain();
    this._rcsGain.gain.value = 0;

    noise.connect(rcsFilter);
    rcsFilter.connect(this._rcsGain);
    this._rcsGain.connect(ctx.destination);

    // ── Wind / atmosphere chain ──────────────────────────────────────────────
    // High-pass filtered noise produces a rushing air / wind-hiss character.
    // Gain is set proportional to total speed² each frame (zero in hover,
    // significant above ~30 m/s, loud in fast descent).
    const windFilter = ctx.createBiquadFilter();
    windFilter.type            = 'highpass';
    windFilter.frequency.value = 600;
    windFilter.Q.value         = 0.7;

    this._windGain            = ctx.createGain();
    this._windGain.gain.value = 0;

    noise.connect(windFilter);
    windFilter.connect(this._windGain);
    this._windGain.connect(ctx.destination);
  }

  // =========================================================================
  // One-shot alert tones
  // =========================================================================

  /**
   * Yellow-light caution: two short sine beeps at 880 Hz.
   * Friendly but attention-getting — "check your instruments".
   */
  playWarning() {
    if (!this._ctx) return;
    if (this._ctx.state === 'suspended') this._ctx.resume();
    const t = this._ctx.currentTime;
    this._beep(880, 'sine',   0.28, t,        0.11);
    this._beep(880, 'sine',   0.28, t + 0.19, 0.11);
  }

  /**
   * Red-light alarm: three pulsing klaxon sweeps.
   *
   * Each pulse is a sawtooth oscillator that sweeps from ~980 Hz down to
   * ~350 Hz (exponential ramp), giving the classic descending "WHOOP WHOOP
   * WHOOP" klaxon character.  Sawtooth timbre is deliberately harsh.
   */
  playAlert() {
    if (!this._ctx) return;
    if (this._ctx.state === 'suspended') this._ctx.resume();
    const t   = this._ctx.currentTime;
    const dur = 0.30;    // length of each whoop
    const gap = 0.07;    // silence between whoops

    for (let i = 0; i < 3; i++) {
      const t0  = t + i * (dur + gap);
      const osc = this._ctx.createOscillator();
      const g   = this._ctx.createGain();

      osc.type = 'sawtooth';
      // Exponential sweep: high → low gives descending klaxon character.
      osc.frequency.setValueAtTime(980, t0);
      osc.frequency.exponentialRampToValueAtTime(350, t0 + dur);

      g.gain.setValueAtTime(0,    t0);
      g.gain.linearRampToValueAtTime(0.52, t0 + 0.012);
      g.gain.setValueAtTime(0.52, t0 + dur - 0.012);
      g.gain.linearRampToValueAtTime(0,    t0 + dur);

      osc.connect(g);
      g.connect(this._ctx.destination);
      osc.start(t0);
      osc.stop(t0 + dur + 0.01);
    }
  }

  /**
   * Crash explosion: layered noise burst + low sine boom.
   *
   * Two simultaneous layers:
   *   Noise layer  — reuses the shared white-noise buffer through a lowpass
   *                  filter that sweeps from 1200 Hz → 80 Hz, simulating the
   *                  initial crack followed by a bass rumble.  Decays over ~1.4 s.
   *   Sine boom    — single low-frequency oscillator (120 Hz → 40 Hz) for the
   *                  ground-impact thud.  Decays over ~0.5 s.
   */
  playExplosion() {
    if (!this._ctx || !this._noiseBuf) return;
    if (this._ctx.state === 'suspended') this._ctx.resume();
    const t = this._ctx.currentTime;

    // ── Noise burst — filtered and decaying ────────────────────────────────
    const src  = this._ctx.createBufferSource();
    src.buffer = this._noiseBuf;
    src.loop   = false;                    // one-shot from the shared buffer

    const filt = this._ctx.createBiquadFilter();
    filt.type  = 'lowpass';
    filt.Q.value = 1.5;
    filt.frequency.setValueAtTime(1200, t);
    filt.frequency.exponentialRampToValueAtTime(80, t + 0.7);

    const ng = this._ctx.createGain();
    ng.gain.setValueAtTime(1.1, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 1.4);

    src.connect(filt);
    filt.connect(ng);
    ng.connect(this._ctx.destination);
    src.start(t);
    src.stop(t + 1.5);

    // ── Sine boom — low-frequency impact thud ─────────────────────────────
    const osc = this._ctx.createOscillator();
    const og  = this._ctx.createGain();
    osc.type  = 'sine';
    osc.frequency.setValueAtTime(110, t);
    osc.frequency.exponentialRampToValueAtTime(38, t + 0.45);
    og.gain.setValueAtTime(0.75, t);
    og.gain.exponentialRampToValueAtTime(0.001, t + 0.5);
    osc.connect(og);
    og.connect(this._ctx.destination);
    osc.start(t);
    osc.stop(t + 0.55);
  }

  /**
   * Schedule a single tone burst.
   * Short linear ramps at the edges prevent audible clicks.
   *
   * @param {number} freq       Frequency in Hz.
   * @param {string} type       OscillatorType ('sine', 'square', …).
   * @param {number} gain       Peak gain (0–1).
   * @param {number} startTime  AudioContext time to begin.
   * @param {number} duration   Duration in seconds.
   */
  _beep(freq, type, gain, startTime, duration) {
    const osc = this._ctx.createOscillator();
    const g   = this._ctx.createGain();
    const ramp = 0.008;                  // 8 ms click-prevention ramp

    osc.type            = type;
    osc.frequency.value = freq;

    g.gain.setValueAtTime(0, startTime);
    g.gain.linearRampToValueAtTime(gain, startTime + ramp);
    g.gain.linearRampToValueAtTime(gain, startTime + duration - ramp);
    g.gain.linearRampToValueAtTime(0,    startTime + duration);

    osc.connect(g);
    g.connect(this._ctx.destination);
    osc.start(startTime);
    osc.stop(startTime + duration + 0.01);   // tiny tail so the node self-destructs
  }

  // =========================================================================
  // Continuous engine / RCS tones
  // =========================================================================

  /**
   * Called every frame.  Smoothly ramps gain nodes to match the requested
   * throttle level, RCS state, and airspeed.  Safe to call before init() —
   * does nothing until ready.
   *
   * @param {number}  engineThrottle  Current throttle level (0 = off, 0.4–1.0 variable).
   * @param {boolean} rcsOn           At least one RCS thruster / grid fin is firing.
   * @param {number}  speed           Total airspeed (m/s); drives wind hiss level.
   */
  update(engineThrottle, rcsOn, speed = 0, isLunar = false) {
    if (!this._ctx || !this._engineGain) return;

    // Resume if the browser suspended the context during a silent period
    // (common during the free-fall phase of demo mode).
    if (this._ctx.state === 'suspended') this._ctx.resume();

    const t = this._ctx.currentTime;

    if (engineThrottle !== this._engineThrottle) {
      const prev = this._engineThrottle;
      this._engineThrottle = engineThrottle;

      // Cancel any still-queued automation so the new curve takes effect immediately.
      this._engineGain.gain.cancelScheduledValues(t);
      this._engFilter.frequency.cancelScheduledValues(t);

      if (engineThrottle > 0) {
        // Fade in faster than fade out; slightly longer τ for gain to avoid clicks.
        const τ = prev === 0 ? 0.08 : 0.04;
        if (isLunar) {
          // Apollo DPS: fixed 130 Hz, quieter than Raptor engines.
          this._engineGain.gain.setTargetAtTime(engineThrottle * 0.7, t, τ);
          this._engFilter.frequency.setTargetAtTime(130, t, τ);
        } else {
          // Raptor: amplitude much higher; filter sweeps 65 Hz → 180 Hz with throttle.
          this._engineGain.gain.setTargetAtTime(engineThrottle * 1.4, t, τ);
          const targetFreq = 65 + 115 * engineThrottle;
          this._engFilter.frequency.setTargetAtTime(targetFreq, t, τ);
        }
      } else {
        // Engine cut — fade out a little slower for afterburn feel.
        this._engineGain.gain.setTargetAtTime(0, t, 0.15);
        this._engFilter.frequency.setTargetAtTime(65, t, 0.15);
      }
    }

    if (rcsOn !== this._rcsOn) {
      this._rcsOn = rcsOn;
      this._rcsGain.gain.cancelScheduledValues(t);
      const τ = rcsOn ? 0.018 : 0.022;
      this._rcsGain.gain.setTargetAtTime(rcsOn ? 0.32 : 0, t, τ);
    }

    // Wind hiss — no atmosphere on the Moon; suppress for lunar.
    if (this._windGain) {
      if (isLunar) {
        // Always zero wind in vacuum.
        if (this._lastSpeed !== 0) {
          this._lastSpeed = 0;
          this._windGain.gain.setTargetAtTime(0, t, 0.10);
        }
      } else if (Math.abs(speed - this._lastSpeed) > 0.5) {
        this._lastSpeed = speed;
        // Zero below 20 m/s; rises quadratically to 0.35 at 100 m/s.
        const s          = Math.max(0, speed - 20);
        const targetWind = Math.min(0.35, (s / 80) * (s / 80) * 0.35);
        this._windGain.gain.setTargetAtTime(targetWind, t, 0.20);
      }
    }
  }
}
