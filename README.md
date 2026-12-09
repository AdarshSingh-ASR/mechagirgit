# 🦎 Chameleon Hide 3D

A real-time online multiplayer hide-and-seek game for **2–10 players**, fully in **3D** (Three.js). Hiders paint their bodies to blend into themed 3D stages; Seekers hunt them in first person with a flashlight-cone detection volume. Fully **server-authoritative** — clients cannot cheat by editing messages or inspecting traffic.

## Run it

```bash
npm install
npm start
# → http://localhost:3000  (auto-falls back to the next free port if 3000 is busy)
```

Open the URL in **two or more browser tabs/windows**, create a room in one, join with the 4-letter room code (or via the public room browser) in the others, and the host presses **Start Round**.

For tests:

```bash
npm start                 # in one terminal
npm test                  # headless 3-bot full-round e2e (TEST_URL env overrides port)
npm run test:modes        # Increasing Oni + Score Attack mode tests
npm run test:visual       # two real browser tabs over CDP + 5-map tour (Chrome on :9222)
node test/probe-detect.js # per-second detection-geometry diagnostics
```

## How to play

**Hiders** (majority) — third-person camera, mouse-look (click the canvas to capture the mouse):
- `WASD` move (camera-relative) · `Space` **wall-stick**: snap flush against any nearby wall (raycast ±20° with a coyote margin), slide along it with `A/D`, release with `Shift`, walking away, or pressing `Space` again
- `F` paint panel → pick a body part (head/torso/arms/legs) → **click scenery near you** to sample its exact color onto that part (multi-color camouflage works best) · `G` quick-samples the surface directly behind you · recent samples stay in a palette
- `Enter` **lock pose** (press twice to confirm — irreversible for the round). The camera moves to a fixed posed angle to inspect your camouflage; a HUD icon shows how well you match your surface
- Earn **risk points** for every second spent inside a Seeker's vision cone while still undetected, **+100** for surviving the Hunt.

**Seekers** (1+) — first-person with a real spotlight:
- Eyes closed during Prep. Then patrol; your spotlight cone IS the detection volume
- A hider whose painted colors don't match **the surface behind them** (captured at lock time), in bright light, while moving, fills their suspicion meter while you watch them. Full meter = caught, +150 points. A vignette meter signals rising suspicion without revealing positions.

**Modes:** Normal (one life) · Increasing Oni (caught hiders rise as Seekers) · Score Attack (tags relocate you instead of eliminating; pure risk/reward points).

**Stages (5):** Manor House (easy) · Barn & Farmstead (easy) · Underground Sewer (dim lighting zones, medium-hard) · The Backrooms (monotone maze, harsh even light, hard) · Frost Hotel (repeating identical doors, medium).

## Architecture

```
shared/physics.js   UMD module: capsule movement, AABB collision, wall-stick
                    raycasts, 3D occlusion, floor/light lookups — runs
                    IDENTICALLY on server (authority) and client (prediction)
server/maps3d.js    Stage ground truth: surfaces (AABBs/cylinders), floor
                    zones, lighting zones — owned by the server, mirrored
                    to clients for rendering only
server/index.js     HTTP + WebSocket (ws) + all game authority @ 20 Hz
public/world.js     Three.js scene builder + characters (single UV-mapped
                    CanvasTexture skin, one region rect per body part)
public/app.js       Cameras (third-person orbit / first-person), input,
                    prediction, paint panel, HUD
test/               e2e bots, mode tests, CDP two-tab visual test + map tour
```

### Why the server is the single source of truth
- **Positions** — clients send input intent (`{t:'input', dx, dy, yaw, pitch}`); the server simulates capsule movement with AABB collision at 20 Hz, clamped to the fixed max speed. Ticks advance by **real elapsed time**, so phase timers stay true to the wall clock even under CPU load.
- **Paint** — the client sends *where it sampled* (point + surface id), never a color; the server looks up the exact color from its own stage data and broadcasts it.
- **Phases/timers** — Lobby → Role Assign → Prep → Hunt → Results state machine lives on the server; remaining time is re-broadcast every tick so clocks can't drift.
- **Detection (3D)** — per tick: vision cone (range + spherical half-angle around the seeker's look direction), occlusion raycasts against three body sample points (feet/chest/head), RGB color-distance between the painted skin and the locked reference surface, a lighting-zone intensity factor, distance falloff, and a 3.2× movement penalty. Suspicion builds gradually and decays when unseen; the catch is server-decided.
- **Roles** — assigned randomly per round and sent privately per connection.
- **Wall-stick** — the same raycast + snap math runs on both sides; the server re-validates and owns the final position.

### Anti-cheat: per-connection snapshot filtering
During Hunt, a Seeker's client is **never sent** the position, appearance, or paint of a hidden Hider (verified by test). A Hider's client never receives other Hiders' data. The Seeker's suspicion signal is quantized to 0.1 and carries no position. Caught/converted/eliminated players become spectators with full visibility. All client messages are validated and rate-limited (speed, paint distance/frequency, message rate, room creation).

### Networking
JSON over WebSockets: `join_room`, `room_state`, `input`, `state` (20 Hz filtered snapshots), `paint`/`paint_broadcast`, `lock_pose`, `stick`, `ready`, `phase_change`, `your_role`, `player_caught`, `role_change`, `round_results`, `end_results`.

### Resilience
- Reconnection tokens restore your seat mid-round (20 s grace with a live countdown overlay); a valid token evicts any stale half-open socket so reclaiming your seat always works; a client watchdog force-reconnects after 6 s of silence.
- Host migration on host disconnect/kick; host-only "Return to Lobby" skips the results screen.
- Empty rooms are garbage-collected after 45 s.

## Configuration

Per-room settings (host-editable in the lobby): stage, mode, prep seconds (15–120), hunt seconds (30–300), seeker count (1–5), public/private, optional password. Capacity 2–10, start requires 2+.
