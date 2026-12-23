# Stroids

A browser-based multiplayer game inspired by Atari's *Asteroids*. Fly a ship
around a large shared world, avoid asteroids and other players, and stay alive
to climb the scoreboard.

Started in 2018–2019, revived in 2026. Work in progress: see [Status](#status).

## Layout

npm workspaces monorepo:

| Package | What it is |
|---|---|
| [`shared/`](shared) | Code both sides use: the wire protocol (typed socket.io events and payloads), game constants, `Vector2`. TypeScript source, no build step. |
| [`server/`](server) | Authoritative game server: Node, socket.io 4, express 5. Fixed-timestep loop at 30 Hz, a state snapshot to each player at 6 Hz. |
| [`client/`](client) | Browser client: React + PixiJS, built with Vite. Interpolates other players between snapshots and predicts your own ship. |

## Running it

Requires Node 22.12 or later (see `.nvmrc`).

```sh
npm install
npm run dev        # server on :3001 (tsx watch) + client on :5173 (Vite)
```

Open http://localhost:5173. Arrow keys to fly. On mobile there are on-screen buttons.

Other scripts, run from the root (they run in every workspace):

```sh
npm run typecheck
npm test           # server tests (vitest)
npm run build      # client -> client/dist, server -> server/dist
```

To serve a production build from a single process, run
`STATIC_DIR=../client/dist npm start -w server` and open http://localhost:3001.

### Configuration

| Variable | Where | Default | |
|---|---|---|---|
| `PORT` | server | `3001` | |
| `HOST` | server | `0.0.0.0` | |
| `CORS_ORIGIN` | server | Vite dev origins | Comma-separated origins allowed to connect. |
| `STATIC_DIR` | server | unset | Directory of a built client to serve at `/`. |
| `LOG_LEVEL` | server | `info` | `debug` logs joins and malformed packets. |
| `VITE_SERVER_URL` | client (build time) | `http://<page host>:3001` | Game server URL. |

## Protocol

Defined in [`shared/src/protocol.ts`](shared/src/protocol.ts). In short, the client sends
`join(name)`, `input([w, a, s, d])`, `nameOf(id)`, `ts_0({t0})` (clock sync) and
`latency(ack)`. The server sends `message`, `state` (a per-player snapshot culled to
nearby entities), `nameIs({id, username})` and `ts_1({t0, t1})`. The server
validates every payload and never trusts client positions.

## Status

The 2026 revival so far:

- [x] Clean up: removed dead code (an old Node server, a pre-React client, Create React App leftovers)
- [x] Monorepo with shared protocol types; client on Vite and socket.io 4; `npm audit` clean
- [x] New TypeScript server skeleton: protocol handlers, validation, fixed-timestep loop, tests
- [ ] Port the simulation into the new server: player physics, asteroids, collisions and
      nearby-only culling, all on a spatial grid
- [ ] Fix client netcode bugs: time sync, `nameOf` spam, interpolation, dead enemies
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
