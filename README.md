# Stroids

A browser-based multiplayer game inspired by Atari's *Asteroids*. Fly a ship
around a large shared world, avoid asteroids and other players, and stay alive
to climb the scoreboard.

Started in 2018–2019, revived in 2026. Work in progress: see [Status](#status).

## Layout

npm workspaces monorepo:

| Package | What it is |
|---|---|
| [`shared/`](shared) | Code every side runs: the deterministic simulation (`src/sim/`: ship physics, binary-angle trig, the seeded asteroid field), the binary wire codec (`src/wire/`), constants. TypeScript source, no build step. |
| [`worker/`](worker) | The game server: a Cloudflare Worker and one `World` Durable Object. 30 Hz authoritative tick, a snapshot to each player at 15 Hz. |
| [`client/`](client) | Browser client: React + PixiJS, built with Vite. Predicts your own ship; asteroids are computed, never sent. |

## Running it

Requires Node 22.12 or later (see `.nvmrc`).

```sh
npm install
npm run dev        # worker on :8787 (wrangler dev) + client on :5173 (Vite)
```

Open http://localhost:5173. Arrow keys (or WASD) to fly. On mobile there are on-screen buttons.
There is no sign-in yet: each tab plays as a random `TestDev_N`.
No Cloudflare account is needed: `wrangler dev` runs the Worker locally in workerd.
`WORKER_PORT=… CLIENT_PORT=… npm run dev` picks other ports; Ctrl-C stops both servers
and everything they started.

Add `?lag=200&jitter=30` to simulate a slow connection (milliseconds of added round
trip, and its variation), and `?debug` for the netcode overlay: round trip, input lead,
clock rate, prediction error, bytes per second and turn lag (frames from a turn key
going down to the ship drawn rotated).

```sh
npm run typecheck
npm test           # shared sim + codec, and the Worker/DO in workerd (wrangler's test harness)
npm run build      # client -> client/dist (the Worker serves it as static assets)
npm run bundle --workspace worker   # the Worker as a deploy would bundle it (--dry-run, no account)
```

## How the netcode works

One simulation, `shared/src/sim/`, runs in three places: the `World` Durable Object (the
authority), the client (prediction) and the tests (replay). It is deterministic: angles
are integers with a committed sine table, every float is kept float32 with `Math.fround`,
and only `+ - * /` are used, so the same inputs give the same bits in Node, browsers and
workerd (a golden-hash test checks this).

- **Ticks.** The world clock is a tick count from the world's epoch (stored in the DO), 30 per second.
- **Inputs are stamped with a tick.** The client runs ahead of the server by about half a
  round trip plus a small buffer, and sends each tick's keys stamped with that tick. The
  server applies each input at exactly its tick (late ones are dropped and the last input
  repeats). Each snapshot reports how early inputs arrived, and the client nudges its
  clock by up to ±5% to keep that buffer small. The buffer grows with measured jitter.
- **Prediction.** The client steps its own ship with the same code, so it moves on the very
  next frame after a keypress. When a snapshot arrives it checks its prediction for that
  tick; if they differ it restarts from the server's state, replays its later inputs, and
  hides the jump in a render offset that fades over about 100 ms.
- **Asteroids** are a pure function of the world's seed and the tick, so they are never sent.
  The client draws them at its predicted tick, the same moment its ship is in.
- **The Durable Object sleeps when empty.** The tick loop runs only while someone is connected.

## Protocol

Binary WebSocket frames on same-origin `/ws`, defined (with byte layouts) in
[`shared/src/wire/codec.ts`](shared/src/wire/codec.ts). The client sends `Hello{name}` and
`Input{seq, tick, bits}`; the server sends `Welcome{you, tick, epochMs, seed}` and
`Snapshot{tick, ackSeq, inputLead, you, others}`. Decoders reject anything malformed, and the
server caps message size and rate per socket. In development Vite proxies `/ws` to `wrangler dev`.

## Status

The 2026 revival so far:

- [x] Clean up: removed dead code (an old Node server, a pre-React client, Create React App leftovers)
- [x] Monorepo with shared protocol types; client on Vite; `npm audit` clean (socket.io since replaced by the binary socket below)
- [x] New TypeScript server skeleton: protocol handlers, validation, fixed-timestep loop, tests
- [x] Cloudflare Worker + Durable Object server, deterministic shared sim, binary protocol,
      client-side prediction with tick-stamped inputs
- [x] Seeded asteroid field, computed on every side and never sent
- [ ] Smooth other ships (interpolation) and send only nearby ones
- [ ] Collisions, death, score and leader
- [ ] Upgrade React 16 to 19 and PixiJS 4 to 8
- [ ] Gameplay: name entry, death and respawn, shooting, splitting asteroids, leaderboard, sound
- [ ] Deploy

### History

The 2019 client talked to a separate Java server,
[`stroids-io-server`](https://github.com/william-cohen/stroids-io-server). The new
TypeScript server replaces it. It keeps the Java server's design (10,000-unit world,
nearby-only snapshots, name lookups, clock sync) but uses better algorithms.

### Known issues

- The only font, `retrocomputerpersonaluse`, is probably licensed for personal use
  only. Replace it before any public release.
