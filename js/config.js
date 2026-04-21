'use strict';

/**
 * Per-mode configuration objects — Stage 2: real Starship / Super Heavy physics.
 *
 * Every property read by Lander, Terrain, or Autopilot must be present in
 * both mode objects so switching modes never produces undefined values.
 *
 * Starting altitude is conservative (220 m) for Stage 2's fixed camera.
 * Stage 3 (scrolling camera) will raise startAlt to ~1200 m.
 */
const MODES = {

  // ── Starship upper stage — lands on legs on a pad ──────────────────────────
  ship: {
    name:  'SHIP',
    label: 'Starship Ship',

    // Physics — Starship sea-level landing
    gravity:        9.81,        // m/s²  Earth surface
    thrustForce:    3_000_000,   // N     3 × sea-level Raptor 2
    dryMass:        100_000,     // kg
    maxFuel:        65_000,      // kg    landing propellant reserve
    startFuel:      65_000,      // kg    full tank (temporary for playtesting)
    isp:            330,         // s     Raptor 2, sea-level
    minThrottle:    0.40,        // fraction — Raptor lower limit
    maxVarThrottle: 1.00,        // fraction — no forbidden zone
    rotAccel:       0.10,        // rad/s²  placeholder; tuned in Stage 10
    maxAngRate:     0.40,        // rad/s

    // Safe landing limits
    maxLandVy:  2.5,   // m/s  downward velocity
    maxLandVx:  0.8,   // m/s  horizontal velocity
    maxLandAng: 7,     // degrees from vertical

    // Per-engine model (3 sea-level Raptor 2 engines)
    engines: [
      { xOffset: -3, yOffset: 0 },
      { xOffset:  0, yOffset: 0 },
      { xOffset:  3, yOffset: 0 },
    ],
    engineFailureProb: 0.000005,  // per engine per frame — ~3 % chance in a 50 s descent
    failureAltitude:   400,     // m — failures only activate below this altitude
    momentOfInertia:   100,     // effective pitching MOI factor (m); tunes torque strength

    // Starting conditions
    startAlt:       800,   // m above terrain at canvas centre
    startVy:         25,   // m/s base downward velocity
    startVyRange:    10,   // m/s random spread  → 25–35 m/s  (mean ~30)
    startVxBase:     10,   // m/s base horizontal speed
    startVxRange:    20,   // m/s random spread  → ±10–30 m/s (mean ~20)
  },

  // ── Apollo Lunar Module — lands on procedural lunar terrain ───────────────
  lunar: {
    name:  'LUNAR',
    label: 'Apollo LM',
    isLunar: true,

    // Physics — Apollo Lunar Module, lunar surface
    gravity:        1.62,         // m/s²  Moon surface
    thrustForce:    45_040,       // N     single DPS engine
    dryMass:        6_567,        // kg
    maxFuel:        8_165,        // kg    max propellant
    startFuel:      2_694,        // kg    ~33% landing reserve
    isp:            311,          // s     DPS (UDMH/N2O4)
    minThrottle:    0.10,         // fraction — DPS minimum throttle
    maxVarThrottle: 0.60,         // fraction — DPS max variable; forbidden 60-100%; full at 100%
    rotAccel:       0.20,         // rad/s²  RCS authority (constant, not velocity-dependent)
    maxAngRate:     0.80,         // rad/s

    // Safe landing limits
    maxLandVy:  3.0,
    maxLandVx:  1.0,
    maxLandAng: 8,

    // Single DPS engine (centered — no offset torque, gimbal used for supplementary trim)
    engines: [{ xOffset: 0, yOffset: 0 }],
    engineFailureProb: 0,         // no random failures for the LM
    failureAltitude:   0,
    momentOfInertia:   30,        // effective pitching MOI factor (m)

    // Procedural lunar terrain generation parameters
    terrainSegments:  128,        // midpoint-displacement segment count
    terrainInitScale: 0.65,       // initial displacement as fraction of canvas height
    terrainHalving:   0.55,       // roughness halving factor per level

    // Starting conditions (match original lunar lander)
    startAlt:    1_250,           // m above terrain
    startVy:         6,           // m/s base downward velocity
    startVyRange:    8,           // m/s random spread  → 6–14 m/s
    startVxBase:    12,           // m/s base horizontal speed
    startVxRange:   20,           // m/s random spread  → ±12–32 m/s
  },

  // ── Super Heavy booster — caught by Mechazilla arms ────────────────────────
  booster: {
    name:  'BOOSTER',
    label: 'Super Heavy Booster',

    // Physics — Super Heavy sea-level landing burn
    gravity:        9.81,
    thrustForce:    3_500_000,   // N     3 × center Raptor 2 (landing cluster)
    dryMass:        200_000,     // kg
    maxFuel:        70_000,      // kg    landing propellant reserve
    startFuel:      70_000,      // kg    full tank (temporary for playtesting)
    isp:            363,         // s     Raptor 2, sea-level
    minThrottle:    0.40,
    maxVarThrottle: 1.00,
    rotAccel:       0.10,
    maxAngRate:     0.40,

    // Safe catch limits (tighter than ship — arm span is narrow)
    maxLandVy:  2.0,   // m/s
    maxLandVx:  0.5,   // m/s
    maxLandAng: 5,     // degrees

    // Per-engine model (3 center Raptor 2 engines — landing cluster)
    engines: [
      { xOffset: -3.5, yOffset: 0 },
      { xOffset:   0,  yOffset: 0 },
      { xOffset:  3.5, yOffset: 0 },
    ],
    engineFailureProb: 0.00005,
    failureAltitude:   400,
    momentOfInertia:   150,   // heavier / taller vehicle — more rotational inertia

    // Starting conditions
    startAlt:     1_500,
    startVy:         25,
    startVyRange:    10,
    startVxBase:     10,
    startVxRange:    20,
  },
};
