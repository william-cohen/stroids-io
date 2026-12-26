# Stroids

A browser-based multiplayer game inspired by Atari's *Asteroids*. Fly a ship
around a large shared world, dodge the asteroids, lock on to other ships and shoot them down,
and build up your ship from what the special rocks leave behind.

Started in 2018–2019, revived in 2026. Work in progress: see [Status](#status).

## How to play

**Controls.** W or ↑ thrusts, A/D or ←/→ turn. Q fires the laser, E a missile. On a phone: the ^ and < > buttons,
LASER and MISSILE. The ship drifts: there is no brake, only turning round and thrusting.

**Staying alive.** One hit kills: a rock, a bolt or a missile. You are back 3 s later at a clear spot, with
your score at 0 and none of your upgrades. A new ship is shielded from rocks until your first thrust, and for 1 s
after it. You score 10 points a second alive, 250 for a kill and 100 for a Points drop.

**Locking and firing.** Combat is semi-realtime, as in *FTL*: you aim with your nose, not your thumb.
The lock is the charge: there are no cooldowns.
- Keep a ship (or a glowing rock with a ring round it) in the dotted cone ahead of you, within 600. A dashed
  ring closes on it over 2 s, then goes solid with the chance to hit over it (80%): `Q  80%` in green means Q
  fires now, and the corner says `Q LASER READY`. Hold a ship 1 s more and a finer arc fills over the ring: E
  fires the missile, if you have one. Each shot starts the lock again from nothing, on the same target; losing
  the target loses the charge. Q too soon says `LOCKING 1.2` (the seconds left); with nothing locked, NO LOCK.
  Holding the key fires as soon as the lock allows; Q and E together on a full lock fire the missile.
- Each rock near the bolt's path (a rock past the target counts too) may take it instead: the chance falls to
  0.65 times as much for each. A bolt lands 0.5 s after it is fired, and says how it went: MISS,
  BLOCKED (a rock took it), SHIELDED (their bubble took it). KILL +250 is said once per kill the server pays for, as
  the ship blows up, whichever weapon did it: the later bolts of a volley fly on through a ship already dead and say
  nothing.
- Someone locking on to you shows in red: LOCKING, then LOCKED, at the top, a ring round you and round them (their
  name tag says who), the screen's edge glowing, and a pointer if they are off screen. Turn out of their cone
  and fly, or put a rock between you, before they fire.

**Upgrades.** A glowing rock you shoot, and a ship you kill, leave a drop: fly into it within 20 s to take it.
Your shield and thrusters show by your score as the drops' own signs: the blue shield, its bar filling while it
recharges, and a chevron lit for each thruster level out of three.
- A laser: one more bolt a shot, up to 3.
- Thrusters: 12% more thrust a level, up to 3.
- A shield bubble: it takes a bolt, or stops a small rock (the smallest size; the rock shatters), then is down for 5 s.
  Two rocks at once, or a bigger one, still kill. A glowing rock it stops leaves no drop: shoot those.
- A missile launcher: E fires a missile at the ship you have held locked 3 s. It homes, but slowly,
  and a ship at full speed can outrun it; a rock stops it, and it goes through a bubble. MISSILE, framed and
  flashing, means one is after you. E with no launcher says NO MISSILE; E without a ship locked says NO LOCK (a
  missile needs a ship, not a rock).
- Points: 100. An upgrade you already have the most of is worth 100 points instead.

The how-to card says the short version the first time you play (and once more for anyone who closed the old card).

**Your name.** The first time, a screen asks what to call you (a suggestion is already in the field, so Enter works) before you join the
world. It is kept in this browser, so later visits go straight in, as the how-to card does; with storage blocked the screen shows each
time. The pencil key in the top right corner changes it without leaving: your ship, score and upgrades stay, and everyone sees the new
name on your tag and in the top 3. At most 16 characters; a leading `[bot]` or `[ace]` is taken off, as bots wear them.
`?name=…` skips the screen and is not kept (the test scripts use it).

## Layout

npm workspaces monorepo:

| Package | What it is |
|---|---|
| [`shared/`](shared) | Code every side runs: the deterministic simulation (`src/sim/`: ship physics, binary-angle trig, the seeded asteroid field), the binary wire codec (`src/wire/`), constants. TypeScript source, no build step. |
| [`worker/`](worker) | The game server: a Cloudflare Worker and one `World` Durable Object. 30 Hz authoritative tick, a snapshot to each player at 15 Hz. |
| [`client/`](client) | Browser client: PixiJS 8 (WebGL), built with Vite. Predicts your own ship; asteroids are computed, never sent. |

## Running it

Requires Node 22.12 or later (see `.nvmrc`).

```sh
npm install
npm run dev        # worker on :8787 (wrangler dev) + client on :5173 (Vite)
```

Open http://localhost:5173 (see [How to play](#how-to-play)). On mobile there are on-screen buttons.
There is no sign-in: a tab plays as the name its browser kept (asked for on the first visit), or as `?name=…` (not kept).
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
npm run deploy:check               # the Worker as a deploy would bundle it (--dry-run, no account)
```

## Deploying

The game runs on Cloudflare Workers at a public `workers.dev` URL, from the owner's account. Deploys
are manual: no API token, and nothing deploys from CI (CI only builds the bundle, with `--dry-run`).

```sh
npx wrangler login      # once, as the account owner (a browser sign-in; nothing is stored in the repo)
npm run deploy:check    # builds the Worker as a deploy would, with --dry-run: no account needed
npm run deploy          # builds the client, runs deploy:check, then `wrangler deploy`
```

`npm run deploy` prints the URL, `https://stroids.<account>.workers.dev` (the name is `name` in
[`worker/wrangler.jsonc`](worker/wrangler.jsonc)). If the login has several accounts, set `CLOUDFLARE_ACCOUNT_ID`.

**What a deploy does to players.**
- The World is a Durable Object, and a code update drops every WebSocket and wipes the in-memory ships.
  The client reconnects on its own and rejoins (the world clock and the asteroid
  field live in storage, so they carry on; your ship starts again at a new spot). A stricter update (a Cloudflare runtime update, an
  `immediate` deploy) does the same at any time.
- `wrangler.jsonc` asks for a *deferred* update with `max_delay` 86400: the new code reaches the World when it next
  sleeps (a few seconds after the last player leaves), or after at most a day with players still connected,
  and then those players drop. So a deploy takes effect when the world next empties, or after at most a day.
  ([Code updates](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/))
- **Don't run `wrangler tail`, and don't turn on Workers logs in the dashboard, while people are playing:** either one
  forces a Durable Object update, which restarts the world.
  ([Known issues](https://developers.cloudflare.com/durable-objects/platform/known-issues/))
  `observability` is off in `wrangler.jsonc` so a deploy doesn't switch logs on.

**Where it lives.** The World is created on the first connection, in Oceania (`WORLD_NAME = "world-oc"`,
`locationHint: "oc"` in [`worker/src/placement.ts`](worker/src/placement.ts)), because most players are in
Australia. A Durable Object never moves, and the hint is honoured only when the object is first created, so to move
the world, give it a new name and a new hint. The old World stays put, empty, at no cost.
([Data location](https://developers.cloudflare.com/durable-objects/reference/data-location/))
The World is stored in SQLite (`new_sqlite_classes` in the migration): a class can't switch storage after its first deploy.

**Production vs local.** `wrangler.jsonc` is the production config: `ENV=production`, so the server's dev-only
features are off (the `/__stats` endpoint on the World) and each IP may hold 8 sockets open (`MAX_CONNECTIONS_PER_IP`, a
flood guard, not a fairness rule: a household or a dorm shares one address; from `CF-Connecting-IP`; a ninth gets HTTP 429).
The client reconnects with backoff, 1 s, 2, 4 … up to 30 s, each varied by ±20%, starting over after a Welcome,
because every upgrade request is billed and a crowd dropped by a deploy shouldn't return all at once. `npm run dev` runs
`wrangler dev --var ENV:development`: no cap, and all the dev features. Running bare `wrangler dev` behaves as
production, and local tabs all come from 127.0.0.1, so the ninth tab is turned away. The in-browser `?debug` overlay,
`?lag=` simulator and `window.__stroids` stay on in production: they only touch your own tab.

**What it costs** (Workers Paid, prices as of 2026-12-23; the research is on
[#34](https://github.com/william-cohen/stroids-io/issues/34)).
- Workers Paid is $5 a month for the account. The free plan's 100,000 Durable Object requests a day is under one player
  flying at 30 inputs a second, so it can't host the game.
- Incoming WebSocket messages are billed as requests, 20 to 1, at $0.15 per million after the first million a month;
  outgoing messages and bandwidth are free. At 30 inputs a second that is about $0.60 per player-month of continuous play
  (about $64 a month at 100 players online all month; about $11 at 10). Sending inputs only when they change (#49) cuts it
  to a fifth or less.
- One awake World uses about 328,500 GB-s of the 400,000 included per month, so duration costs nothing until the world is
  busy around the clock. An empty world costs nothing.
- Set a spend limit in the dashboard before the first deploy ([Spend management](https://developers.cloudflare.com/durable-objects/platform/spend-management/)).
  Pricing: [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/),
  [Workers](https://developers.cloudflare.com/workers/platform/pricing/).

**Rolling back.** `npx wrangler rollback` (the account owner, or someone they have told to) redeploys the previous
version. It is a code update, so it drops players the same way. Add `--durable-objects-code-update-mode immediate`
to make it land at once instead of waiting for the world to empty.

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
- **Shots are telegraphed.** The server decides a laser bolt on the tick it is fired: it hits
  the target with 0.8, after passing each rock within 80 of its path with 0.65 (one that
  doesn't pass takes the bolt and breaks), else it flies wide. What happens lands 15 ticks
  (0.5 s) later, and the news (`Shot`, `RockBroken`, `Effect`) is sent at once. A client
  more than 15 ticks ahead (about 350 ms of lag with 60 ms of jitter) hears it late and replays
  from the landing tick. Hits, points and upgrades reach your ship as effects applied by
  `stepPlayer` on their tick, so the client predicts them exactly. A broken rock is gone until
  it next crosses the world's seam, the same on every client, and a joiner is told the broken
  ones before its first snapshot.
- **A shield stops a small rock** (#112). Until now only a shot broke a rock, decided on the server; a ship flying into one
  is known first to its own client. So the bubble's part is in `stepPlayer`: a ship whose bubble is up, touching one small rock
  and nothing else, keeps flying, and its bubble pops on that tick (predicted exactly by its own client, like a bolt). The ship
  remembers the rock (`rammed`, in its snapshot) and can't touch it again while the bubble is down. The server breaks the rock
  `TELEGRAPH_TICKS` after the touch and tells everyone at once, as for a bolt, with no drop and no points. Everyone else meets that
  rock whole until then (it still kills them), and sees it shatter when their predicted tick reaches the break; the rammer sees it
  shatter at the touch and no more of it.
- **Drops** (#77). A special rock a laser breaks, or a ship a weapon kills, leaves one drop (a laser, thrusters,
  points, a shield or a missile). The server rolls it when the shot is decided and tells everyone before the drop
  *opens* (a rock's opens when it breaks, a kill's 15 ticks after the kill), so every client has it before its own
  prediction reaches that tick. From then on, each tick, an open drop goes to the live ship within 60 units (the nearest,
  then the lower id): positions are the server's ticks, which are the ticks every client stepped its ship at, so
  who gets there first doesn't depend on lag. A claim is told to everyone (`DropTaken`) and lands on the claimer 15 ticks
  later as an `Effect`, like a laser's hit, so thrusters (which change flight) stay predicted. You see yourself on a
  drop about a round trip before you hear who got it: the price of that fairness, with no optimistic pickup.
- **Bots** are ships with no socket, flown by the World itself (`worker/src/bots.ts`): each tick a bot's brain returns
  the same input bits a keyboard would, and they go through the same `stepPlayer` as anyone's. Clients draw them like
  any other ship, from the snapshot, under a `[bot] Name`; nothing about a bot is predicted, so nothing in the netcode
  changes. They exist only while a person is connected (the first Hello adds them, the last leave removes them, so an
  empty world still sleeps), 18 of them, one fewer for each person past the fourth. `BOTS=n` overrides the 18; tests and
  load runs use `BOTS=0`. They never count toward `MAX_PLAYERS`. How hard they fight is two numbers side by side in
  `bots.ts`: `BOT_FIRE_PAUSE` (the ticks a bot waits once its lock closes, on top of its reaction time) and
  `FIGHT_CHANCE_BASE`/`FIGHT_CHANCE_AGGRESSION` (how often one picks a fight); `worker/test/balance.test.ts`
  measures a change (`BAL_WORLDS=48 BAL_SECONDS=300 npx vitest run test/balance.test.ts` in `worker/`), and
  `worker/test/company.test.ts` what one person alone meets: how soon a bot is on screen, how many, and the load
  (`COMPANY_WORLDS=48 COMPANY_BOTS=16,18 COMPANY_TIME=1 npx vitest run test/company.test.ts`).
- **Aces** (#107) are three of the 18 bots (always three, while the world has its full set), under an `[ace]` tag where
  the others say `[bot]`. They play by everyone's rules, through the same input bits, cone, lock (2 s laser, 3 s missile) and hit
  roll; what they have is a good player's flying: a thought every 3 ticks (a bot's is 6 to 15), steady aim, no lapses over
  rocks, a press 2 ticks after the lock closes (no `BOT_FIRE_PAUSE`), holding fire up to 2 s for a line with no rock in it
  (each rock in the way takes the hit chance down by a third, and a missile bursts on one), and the missile only for a ship whose
  bubble is up when the lock closes (a bubble stops a bolt, not a missile), else the laser at 2 s, looking for a fight within a screen's radius, and building up
  by breaking violet rocks and taking drops. They wait 35 s between fights, and no two are after the same ship at once. Their numbers are the `ACE`
  object in `bots.ts`; `worker/test/balance.test.ts` reports their kills per minute alive beside an ordinary bot's. Measured (6 seeds × 64 worlds × 300 s, the careful player, new lock rules): an ace kills about 1.05 per minute alive against 0.49 for an ordinary bot (2.1 times), and the careful player's median life goes from 51.6 s to 41.6 s (−19%). Their calm between fights is what sets that: 15 s made them 3.3 times as deadly and cost 28 to 33%, 60 s only 1.6 times and 13%.
- **Names** (#109) touch nothing the sim predicts. A name goes out once, in `Enter` (and in `Top` for the top 3); a rename is a
  `Rename` to the server, which tells whoever has the ship in view (`Renamed`), and everyone if it is in the top 3 (`Top` again). The ship
  is the same one, so no prediction is corrected. A reconnect says `Hello` under the new name, not the first.
- **Locks** are the server's (`worker/src/Combat.ts`): hold a ship or a special rock in your 60° arc within 600
  for 2 s for the laser, a ship 3 s for the missile. A shot sets the lock's start to its own tick (#111), and the
  snapshot carries the start, so a client draws the charge from it. Your HUD restarts the ring on the press it
  expects to fire, a round trip before the snapshot says so; it drops that guess when the snapshot shows the
  lock went on, and until a snapshot from after the press arrives it doesn't say READY for a target its own
  screen has out of the cone. Your screen draws other ships a few ticks in the past, so each input reports how many (`viewLag`)
  and the server tests ship targets where your screen drew them, from a 16-tick history of positions, up to
  0.5 s back. Your own ship and the rocks are tested at your predicted tick, as you see them.
- **Missiles** (#79) are the one weapon that can't be telegraphed, since where one lands depends on how its target
  flies. A missile is a real object in the server's world, flown in the sim's bit-exact math. Every snapshot carries
  the missiles in view; a client runs one chasing its own ship forward to its predicted tick, exactly as the server
  will fly it, so you see it where it really is. A hit on a ship lands as an effect (a Pierce) on the next tick, and
  the victim hears of it as a MissileGone; its own prediction has usually shown the hit already. What prediction
  can't see is another ship taking the missile first, so a missile with another ship within 150 of its path is drawn
  behind like any other and the server's word settles it (`MISSILE_CONTEST_RANGE`). Rarely a ship outside that range
  crosses in time and takes it: the wrong death shown is undone within the lead (up to 7 ticks at 200 ms), about 2 in
  20,000 missiles fired. A rock a missile hits breaks 15 ticks later, announced at once like a bolt's, so every
  prediction meets the same rocks.
- **Why prediction stays exact.** Everything that changes your ship comes either from your own inputs, through the
  shared sim, or as news the server sends before the tick it lands on: a bolt's Shot, a RockBroken, an Effect (points,
  an upgrade, a claim on a drop). So the client applies it on the same tick the server does and its prediction never
  has to be corrected. The only exceptions are a missile's hit (late, as above) and news that comes later than the
  client's lead (more than 15 ticks ahead), which the client replays from the tick it landed on.
- **The Durable Object sleeps when empty.** The tick loop runs only while someone is connected.

## Protocol

Binary WebSocket frames on same-origin `/ws`, defined (with byte layouts) in
[`shared/src/wire/codec.ts`](shared/src/wire/codec.ts).

| From | Message | What it says |
|---|---|---|
| client | `Hello{name}` | Join. |
| client | `Rename{name}` | A new name for the ship you have (#109). Costs 20 of the socket's 120-message flood budget. |
| client | `Input{seq, tick, bits, viewLag}` | That tick's keys (thrust, turn, laser, missile), and how many ticks behind it draws other ships. |
| server | `Welcome{protocol, you, tick, epochMs, seed}` | Your id, the world's clock and seed. |
| server | `Snapshot` | 15 a second: your ship, the ships and missiles in view (each ship with whether it is locking you), your lock and when it began, the top 3 and your place. |
| server | `Enter{id, name}`, `Leave{id}` | A ship comes into or goes out of view (the name once, before any snapshot that has it). |
| server | `Renamed{id, name}` | A ship already in view has a new name. Sent to those who have it in view; if it is in the top 3, `Top` goes to everyone again. |
| server | `Top{entries}` | The top 3's names, whenever who is in it changes. |
| server | `Shot{shooter, aim, result, struck, fireTick, landTick}` | A laser bolt, decided when fired: wide, a ship, or the rock that took it. |
| server | `RockBroken{index, tick}[]` | Which rocks break on which tick. |
| server | `Effect{tick, kind, value}` | Something landing on your own ship: points, an upgrade, a hit. |
| server | `Drops`, `DropTaken{id, ship, tick}` | Drops, announced before they open, and who took one. |
| server | `MissileGone{id, shooter, tick, x, y, why, struck}` | How a missile ended: it expired, hit a ship or a rock, or left the walls. |
| server | `Died{id, tick, x, y, killer, cause}` | A ship died, and what of: a rock, a bolt or a missile. |

Decoders reject anything malformed, and the server caps message size and rate
per socket. `PROTOCOL_VERSION` goes up with every change to the wire: a tab left open across a
deploy meets a new one in the Welcome and reloads (once the page has been open a minute). In development Vite proxies `/ws` to `wrangler dev`.

## Status

The 2026 revival so far:

- [x] Clean up: removed dead code (an old Node server, a pre-React client, Create React App leftovers)
- [x] Monorepo with shared protocol types; client on Vite; `npm audit` clean (socket.io since replaced by the binary socket below)
- [x] New TypeScript server skeleton: protocol handlers, validation, fixed-timestep loop, tests
- [x] Cloudflare Worker + Durable Object server, deterministic shared sim, binary protocol,
      client-side prediction with tick-stamped inputs
- [x] Seeded asteroid field, computed on every side and never sent
- [x] Smooth other ships (interpolation) and send only nearby ones
- [x] Collisions, death, respawn, score and the top 3
- [x] Drop React; upgrade PixiJS 4 to 8
- [x] Deploy: live on Cloudflare Workers (#34)
- [x] Bots, so someone alone still meets someone (#75)
- [x] Combat, FTL-style (#72): lock-on, the laser, telegraphed shots, glowing rocks and their drops,
      upgrades, missiles, the HUD and the how-to card
- [x] Name entry: a screen on the first visit, and a rename key (#109)
- [ ] Sound

### History

The 2019 client talked to a separate Java server,
[`stroids-io-server`](https://github.com/william-cohen/stroids-io-server). The new
TypeScript server replaces it. It keeps the Java server's design (10,000-unit world,
nearby-only snapshots, name lookups, clock sync) but uses better algorithms.

### Fonts

The HUD font is Share Tech Mono (SIL OFL 1.1), self-hosted from
`client/public/assets/fonts/share-tech-mono/` with its `OFL.txt`.
