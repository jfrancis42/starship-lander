# Starship Lander

A browser-based rocket landing simulator with three vehicles and realistic physics. A conversion and extension of the classic lunar lander game, built with vanilla JavaScript and Canvas 2D.

## Vehicles

| Mode | Vehicle | Target | Win condition |
|---|---|---|---|
| **SHIP** | Starship upper stage | Ground landing pad | Legs touch down on pad |
| **BOOSTER** | Super Heavy booster | Mechazilla catch arms | Arms catch booster mid-air |
| **LUNAR** | Apollo LM | Procedural lunar terrain | Legs touch down on flat |

## Running

```sh
cd ~/starship-lander && python3 -m http.server 8001
```

Then open `http://localhost:8001` in a browser.

## Controls

| Key | Action |
|---|---|
| Up / Z | Throttle up |
| Down / X | Throttle down |
| Left / J | Grid fin left |
| Right / K | Grid fin right |
| A | Toggle full autopilot |
| N | Assist: null rotation |
| V | Assist: point to vertical |
| X | Assist: null horizontal velocity |
| H | Assist: hover in place |
| L | Assist: fly to hover over target |
| M | Cycle vehicle mode (ship → booster → lunar) |
| D | Toggle demo mode |
| R | Restart |

Click the canvas to start (required for keyboard input and audio).

## Physics

Scale is 1 pixel = 1 metre.

**Starship Ship (SHIP mode)**
- 3 × sea-level Raptor 2 engines, 3,000,000 N total thrust
- Dry mass 100,000 kg; T/W ranges from 2.0 (full fuel) to 3.1 (dry)
- Starts at ~800 m, ~25–35 m/s downward, ±10–30 m/s horizontal
- Safe limits: ≤ 2.5 m/s vertical, ≤ 0.8 m/s horizontal, ≤ 7° tilt

**Super Heavy Booster (BOOSTER mode)**
- 3 × center Raptor 2 (landing cluster), 3,500,000 N total thrust
- Dry mass 200,000 kg; T/W ranges from 1.3 (full fuel) to 1.8 (dry)
- Starts at ~1,500 m
- Safe limits: ≤ 2.0 m/s vertical, ≤ 0.5 m/s horizontal, ≤ 5° tilt (tighter — narrow arm span)

Both Earth-atmosphere vehicles include quadratic aerodynamic drag (Cd = 0.4, 78 m² cross-section) and random engine failure events below 400 m altitude. The autopilot performs thrust redistribution across surviving engines when a failure occurs.

**Apollo LM (LUNAR mode)**
- Single DPS engine, 45,040 N; Moon gravity (1.62 m/s²)
- Procedural terrain with multiple flat landing zones

## File Structure

```
index.html          Entry point
js/
  config.js         Per-mode constants (physics, limits, engine layout)
  terrain.js        Environment: Starbase site (SHIP/BOOSTER) or lunar terrain (LUNAR)
  lander.js         Vehicle physics, rendering, per-engine model, collision
  autopilot.js      GNC: full autopilot + assist modes, engine failure compensation
  game.js           Game loop, input, HUD, state machine, camera, mode selector
  instruments.js    Analog gauge panel (spring-damper animation)
  sound.js          Web Audio engine sounds
```

## GNC Architecture

The autopilot uses a cascaded P-controller with three flight phases: NAV (lateral guidance), BURN (braking below 500 m), and FINAL (precision approach below 150 m). Attitude control authority scales with airspeed — sluggish near hover, responsive in fast descent — modelling grid fin aerodynamics. Engine failure compensation redistributes throttle across surviving engines and applies gimbal trim for residual torque.
