import { Application, Assets, Container, Graphics, UPDATE_PRIORITY, type Spritesheet } from 'pixi.js';
import { Viewport } from 'pixi-viewport';
// Pointer events (touch buttons, the camera) are the only browser extension this game needs.
import 'pixi.js/events';
import { isMobile } from 'is-mobile';
import {
    ANGLE_UNITS, BUBBLE_RECHARGE_TICKS, GAME_SIZE, INPUT_LEFT, INPUT_RIGHT, MsgType, asteroidsNear, makeNearIndex, rockTaken, TELEGRAPH_TICKS,
    decodeDied, decodeDropTaken, decodeDrops, decodeEffect, decodeEnter, decodeMissileGone, decodeRenamed, decodeRockBroken, decodeShot, decodeTop, decodeLeave, decodeSnapshot, decodeWelcome, encodeHello, encodeInput, encodeRename, messageType,
    type Snapshot,
} from '@stroids/shared';

import KeyboardControls from './controls/KeyboardControls';
import MobileControls from './controls/MobileControls';
import Controls from './controls/Controls';
import Player from './Player';
import Enemy from './Enemy';
import AsteroidField from './AsteroidField';
import Star, { fitSky } from './Star';
import Explosion from './Explosion';
import DebugOverlay, { type DebugStats } from './DebugOverlay';
import { DropsView } from './combat/DropsView';
import { BubbleView } from './combat/Bubble';
import { BoltView, type Scene } from './combat/BoltView';
import { MissileView } from './combat/MissileView';
import { Hud } from './hud/Hud';
import { addNote } from './hud/HudState';
import { topRect, type Rect } from './hud/layout';
import { PALETTE } from './hud/palette';
import { HudFeed } from './HudFeed';
import { readSafeArea } from './safeArea';
import { checkProtocol } from '../net/protocol';
import { makeHowto, type Howto } from '../howto/Howto';
import { makeRename } from '../name/Name';
import { NameStore } from '../name/store';
import { Backoff } from '../net/Backoff';
import { Connection, lagFromQuery } from '../net/Connection';
import { Session } from '../net/Session';
import type { Pose } from '../predict/Predictor';
import type { Track } from '../interp/Interpolator';

const IS_MOBILE: boolean = isMobile();
/** The canvas fills the whole window, and follows it when it resizes. */
const canvasSize = () => ({ width: window.innerWidth, height: window.innerHeight });
const { width: CANVAS_WIDTH, height: CANVAS_HEIGHT } = canvasSize();
const QUERY = new URLSearchParams(location.search);
const LAG = lagFromQuery(location.search);
/** No snapshot for this long and the socket is presumed dead: reconnect. */
const SILENCE_MS = 3000;

/**
 * Start the game: make the renderer, load the sprites, connect. `name` may still be being chosen (the first visit's
 * screen, #109): the renderer loads meanwhile, and the game joins when the name is in.
 */
export default async function startGame(name: string | Promise<string>): Promise<void> {
    const app = new Application();
    await app.init({
        width: CANVAS_WIDTH,
        height: CANVAS_HEIGHT,
        preference: 'webgl',
        antialias: false,
        background: 0x000000,
        // Crisp on phones: one canvas pixel per device pixel (capped at 2), CSS size unchanged.
        resolution: Math.min(window.devicePixelRatio || 1, 2),
        autoDensity: true,
        // Skip the accessibility, DOM and filter extensions Pixi loads by default: about 10 kB unused.
        skipExtensionImports: true,
    });
    const sheet: Spritesheet = await Assets.load('assets/spritesheet.json');
    new Game(app, sheet, await name);
}

class Game {
    constructor(app: Application, sheet: Spritesheet, username: string) {
        const viewport = () => new Viewport({
            screenWidth: CANVAS_WIDTH,
            screenHeight: CANVAS_HEIGHT,
            worldWidth: GAME_SIZE,
            worldHeight: GAME_SIZE,
            events: app.renderer.events,
        });
        const camera = viewport();
        const gui = viewport();
        document.body.appendChild(app.canvas);
        app.stage.addChild(camera);
        app.stage.addChild(gui);
        camera.drag().pinch().wheel().decelerate();

        const graphics = new Graphics();
        // Rocks under the ships: their sprites are made lazily, so give them their own layer.
        const rockLayer = new Container();
        let conn: Connection | undefined;
        // Every failed reconnect waits longer (1 s up to 30 s); a Welcome starts it over.
        const backoff = new Backoff();
        let session: Session;
        /** What we are called now: a rename changes it, and a reconnect says Hello under it. */
        let name = username;
        const names = new NameStore();
        /** The name this socket said Hello as (undefined until it has), so a later rename knows to send a Rename. */
        let helloName: string | undefined;
        /** The name field is open: a phone's keyboard may be changing the window, so the canvas keeps its size until it shuts. */
        let typing = false;
        let resizeWhileTyping = false;
        /** One sprite per interpolated track (a re-entered ship has two while the old one plays out). */
        const enemies = new Map<Track, Enemy>();
        const present = new Set<Track>();
        /** Between Welcome and the socket dying: only then is the session's view of other ships current. */
        let live = false;
        const pose: Pose = { x: GAME_SIZE / 2, y: GAME_SIZE / 2, angle: 0, thrusting: false, alive: true, shielded: false };
        const explosions = new Set<Explosion>();
        /** Our own death as drawn: its explosion and the respawn tick it waits for, to tell a respawn from a death undone. */
        let ownDeath: { boom: Explosion; respawnTick: number } | undefined;
        /** Whether our ship was alive last frame; undefined until a session's first frame. */
        let wasAlive: boolean | undefined;
        let frameErrors = 0;
        const debug = QUERY.has('debug') ? new DebugOverlay() : undefined;

        let player: Player;
        let hud: Hud;
        const feed = new HudFeed(CANVAS_WIDTH, CANVAS_HEIGHT, IS_MOBILE, username);
        let mobile: MobileControls | undefined;
        let controls: Controls;
        let stars: Star[];
        let asteroids: AsteroidField | undefined;
        let bubbles: BubbleView;
        let dropsView: DropsView;
        let bolts: BoltView;
        let missileView: MissileView;
        let lastSnapshotAt = 0;
        let howto: Howto | undefined;
        let renameCard: ReturnType<typeof makeRename> | undefined;

        // Numbers for the overlay and for scripts (window.__stroids).
        const stats: DebugStats = {
            rttMs: 0, inputLead: 0, lastLead: 0, clockRate: 1, tick: 0,
            reconcileError: 0, maxReconcileError: 0, reconcileAngle: 0, maxReconcileAngle: 0, corrections: 0, renderOffset: 0,
            bytesInPerSec: 0, bytesOutPerSec: 0, messagesOutPerSec: 0, lateInputs: 0, resyncs: 0,
            turnLatencyFrames: null, fps: 0,
            shipsInView: 0, interpDepth: 0, held: 0, interpDelay: 3, jitter: 0, interpRate: 1,
        };
        let frameNo = 0;
        // Turn lag: frames from the one that first sees a turn key held to the first that
        // draws the ship rotated. Only turns count: thrust changes nothing visible at once,
        // and a moving ship's position changes every frame anyway.
        let turnFrame: number | null = null;
        let turnFrom = 0;
        let turning = false;
        let rateWindow = { at: performance.now(), bytesIn: 0, bytesOut: 0, messagesOut: 0, frames: 0 };
        let shownAt = 0;

        function connect(): void {
            const c = Connection.sameOrigin(LAG, QUERY.get('spawn'), QUERY.get('loadout'));
            conn = c;
            lastSnapshotAt = performance.now(); // the watchdog also covers a Welcome that never comes
            clearEnemies();
            session = new Session((seq, tick, bits, viewLag) => c.send(encodeInput(seq, tick, bits, viewLag)));
            session.ownName = name;
            helloName = undefined;
            wasAlive = undefined;
            ownDeath = undefined;
            feed.clear();
            bubbles?.clear();
            dropsView?.clear();
            bolts?.clear();
            missileView?.clear();
            for (const e of explosions) e.destroy();
            explosions.clear();
            let helloAt = 0;
            c.onOpen = () => {
                helloAt = performance.now();
                helloName = name;
                c.send(encodeHello(name));
            };
            c.onMessage = (data) => {
                const type = messageType(data);
                if (type === MsgType.Welcome) {
                    // A server on another protocol (a deploy while this tab was open): reload, once the page has been open a minute.
                    if (checkProtocol(data, performance.now(), () => location.reload())) return;
                    const welcome = decodeWelcome(data);
                    if (!welcome) return;
                    backoff.reset();
                    session.onWelcome(welcome, performance.now() - helloAt, performance.now());
                    live = true;
                    // Draw the session's field: it knows which rocks are broken.
                    if (asteroids?.field !== session.field) {
                        asteroids?.destroy();
                        asteroids = new AsteroidField(rockLayer, sheet, session.field!);
                    }
                    lastSnapshotAt = performance.now();
                } else if (type === MsgType.Snapshot) {
                    const snap = decodeSnapshot(data);
                    if (snap && session.welcome) onSnapshot(snap);
                } else if (type === MsgType.Enter) {
                    const enter = decodeEnter(data);
                    if (enter) session.onEnter(enter);
                } else if (type === MsgType.Renamed) {
                    const renamed = decodeRenamed(data);
                    if (renamed) session.onRenamed(renamed);
                } else if (type === MsgType.Leave) {
                    const leave = decodeLeave(data);
                    if (leave) session.onLeave(leave);
                } else if (type === MsgType.Died) {
                    const died = decodeDied(data);
                    if (died) {
                        session.onDied(died);
                        feed.onDied(died, session);
                    }
                } else if (type === MsgType.Top) {
                    const top = decodeTop(data);
                    if (top) session.onTop(top);
                } else if (type === MsgType.Shot) {
                    const shot = decodeShot(data);
                    if (shot) session.onShot(shot);
                } else if (type === MsgType.RockBroken) {
                    const breaks = decodeRockBroken(data);
                    if (breaks) session.onRockBroken(breaks);
                } else if (type === MsgType.Effect) {
                    const effect = decodeEffect(data);
                    if (effect) {
                        session.onEffect(effect);
                        feed.onEffect(effect);
                    }
                } else if (type === MsgType.MissileGone) {
                    const gone = decodeMissileGone(data);
                    if (gone) session.onMissileGone(gone);
                } else if (type === MsgType.Drops) {
                    const drops = decodeDrops(data);
                    if (drops) session.onDrops(drops);
                } else if (type === MsgType.DropTaken) {
                    const taken = decodeDropTaken(data);
                    if (taken) session.onDropTaken(taken);
                }
            };
            c.onClose = () => reconnect();
        }

        /**
         * A new name (#109). The ship, score and upgrades stay: if this socket has said Hello, a Rename tells the server;
         * if not, the Hello about to go carries it, and a reconnect says Hello under it, not the first name.
         */
        function rename(next: string): void {
            if (next === name) return;
            name = next;
            names.save(next);
            feed.state.me.name = next;
            // Nothing else on screen says who you are: the feedback slot says it once.
            addNote(feed.state, `NAME  ${next}`, PALETTE.light, performance.now());
            if (session) session.ownName = next;
            if (conn && helloName !== undefined) {
                conn.send(encodeRename(next));
                helloName = next;
            }
        }

        function reconnect(): void {
            // The ships we were drawing are the last we heard of, not where anyone is now.
            live = false;
            clearEnemies();
            conn?.close();
            conn = undefined;
            setTimeout(connect, backoff.next());
        }

        function onSnapshot(snap: Snapshot): void {
            lastSnapshotAt = performance.now();
            session.onSnapshot(snap, lastSnapshotAt);
        }

        function clearEnemies(): void {
            for (const e of enemies.values()) e.removeFrom(camera);
            enemies.clear();
        }

        /** Keep one sprite per track the interpolator holds, and pose them. */
        function drawEnemies(): void {
            present.clear();
            for (const track of session.interp.values()) present.add(track);
            for (const [track, e] of enemies) {
                if (!present.has(track)) {
                    e.removeFrom(camera);
                    enemies.delete(track);
                }
            }
            for (const track of present) {
                let e = enemies.get(track);
                if (!e) {
                    e = new Enemy(track, sheet);
                    e.insertInto(camera);
                    enemies.set(track, e);
                }
                e.draw();
            }
        }

        /** Our death and respawn as predicted, and other ships' deaths once they are drawn at that tick. */
        function drawLife(now: number): void {
            const state = session.predictor.state;
            // A new session (say, a reconnect while dead) shows where we are, but doesn't replay the explosion.
            if (wasAlive && !pose.alive) {
                const boom = new Explosion(camera, pose.x, pose.y, 0);
                explosions.add(boom);
                ownDeath = { boom, respawnTick: state.respawnTick };
            } else if (wasAlive === false && pose.alive) {
                // Alive again before the respawn tick: the server says we never died. Take the explosion back.
                if (ownDeath && state.respawnTick < ownDeath.respawnTick && explosions.delete(ownDeath.boom)) ownDeath.boom.destroy();
                ownDeath = undefined;
            }
            wasAlive = pose.alive;
            session.takeDeaths(session.clock.interpTick(now), (d) => {
                explosions.add(new Explosion(camera, d.x, d.y, d.id));
            });
        }

        /** The last rock our bubble was shown stopping, and on which tick (#112). */
        const shownRam = { index: -1, tick: -1 };

        /**
         * The rock to hide (#112): the one our bubble stopped, as prediction has it now. Once we are dead (killed
         * after the touch) the one we were shown shattering stays hidden while it is due to break, so it doesn't come
         * back where we died until the break takes it; one the server never broke (killed on the touch tick) shows again.
         */
        function rammedShown(): number {
            const state = session.predictor.state;
            if (state.alive) return state.rammed;
            const field = session.field;
            const tick = session.clock.currentTick();
            const i = shownRam.index;
            return field && i >= 0 && i < field.count && tick < shownRam.tick + TELEGRAPH_TICKS + 1 && rockTaken(field, i, tick) ? i : -1;
        }

        /** Bolts and rock breaks, once the session has a field. */
        function drawLaser(tick: number, now: number, dt: number): void {
            const field = session.field;
            const you = session.welcome?.you;
            if (!live || !field || you === undefined || !session.latest) {
                bolts.clear();
                missileView.clear();
                return;
            }
            const scene: Scene = { you, own: pose, tick, interpTick: session.clock.interpTick(now), interp: session.interp, field, diedBefore: (id, t) => session.diedBefore(id, t) };
            session.takeShots((s) => {
                feed.onShot(s, session);
                bolts.addShot(s, scene);
            });
            // Our bubble stopped a rock (#112): it shatters at once on our screen, before any break of it is taken.
            const state = session.predictor.state;
            if (state.alive && state.rammed >= 0) {
                const at = state.bubbleReadyTick - BUBBLE_RECHARGE_TICKS;
                if (state.rammed !== shownRam.index || at !== shownRam.tick) {
                    shownRam.index = state.rammed;
                    shownRam.tick = at;
                    bolts.ram(state.rammed, at, scene);
                }
            }
            session.takeBreaks((b) => bolts.addBreak(b, scene));
            bolts.update(dt, scene);
            session.takeBursts((b) => missileView.burst(b, you));
            missileView.update(dt, you, session.missiles);
        }

        /** A rock behind the HUD's text is drawn fainter (the camera turns world into screen px). */
        const rockAlpha = (x: number, y: number, r: number): number => {
            const k = camera.scale.x, { width, height } = feed.state;
            return hud.rockAlpha((x - camera.center.x) * k + width / 2, (y - camera.center.y) * k + height / 2, r * k, width, height);
        };

        /** The HUD, from this frame's state. Between sessions it shows the corner block only. */
        function drawHud(tick: number, now: number): void {
            const state = live && session?.latest ? feed.update(session, pose, camera, tick, now, session.clock.rttMs) : feed.state;
            if (!(live && session?.latest)) {
                state.nowMs = now;
                state.me.alive = false;
            }
            state.cardOverTop = cardOver(topRect(state.width));
            hud.draw(state);
            mobile?.setVisible(state.me.alive);
        }

        /** Whether a page card (how to play, rename) is over `r`, a rectangle of the canvas, so the top 3 can step aside. */
        function cardOver(r: Rect): boolean {
            for (const b of [howto?.box(), renameCard?.box()]) {
                if (b && b.left < r[2] && b.right > r[0] && b.top < r[3] && b.bottom > r[1]) return true;
            }
            return false;
        }

        function frame(): void {
            const dt = app.ticker.elapsedMS;
            const now = performance.now();
            frameNo++;
            if (conn && now - lastSnapshotAt > SILENCE_MS) reconnect();

            const bits = controls.bits();
            howto?.frame(bits);
            feed.pressed(bits, now);
            const turnHeld = (bits & (INPUT_LEFT | INPUT_RIGHT)) !== 0;
            if (turnHeld && !turning) {
                turnFrame = frameNo;
                turnFrom = player.getRotation();
            }
            turning = turnHeld;

            try {
                if (session?.frame(now, dt, bits, pose)) {
                    player.draw(pose);
                    drawLife(now);
                    if (live) drawEnemies();
                    // Rocks at the predicted tick: the same moment the local ship is drawn at.
                    const tick = session.clock.currentTick();
                    // The rock our bubble stopped is shattered on our screen from the touch (#112), whole in the field until its break.
                    asteroids?.update(tick, camera, rockAlpha, now, live ? rammedShown() : -1);
                    if (live && session.welcome) {
                        bubbles.draw(pose, session.welcome.you, session.interp, tick, session.clock.interpTick(now), now);
                        dropsView.draw(session, pose, session.welcome.you, session.interp, tick, session.clock.interpTick(now), now);
                    } else {
                        bubbles.clear();
                        dropsView.clear();
                    }
                    drawLaser(tick, now, dt);
                    drawHud(tick, now);
                }
            } catch (err) {
                // One bad frame must not stop the game.
                if (frameErrors++ < 5) console.error('frame failed', err);
            }
            for (const e of explosions) if (!e.update(dt)) explosions.delete(e);

            if (turnFrame !== null && player.getRotation() !== turnFrom) {
                stats.turnLatencyFrames = frameNo - turnFrame;
                turnFrame = null;
            }

            Star.setView(camera.center.x, camera.center.y, camera.worldScreenWidth, camera.worldScreenHeight, camera.scale.x);
            for (const star of stars) star.update();
            graphics.clear();
            for (const star of stars) star.draw(graphics);
            graphics.fill(0xffffff);
            // The border after the stars: in Pixi 8 a fill() with nothing new drawn since the last
            // stroke() would fill the stroke's shape, here the whole world, white.
            graphics.rect(0, 0, GAME_SIZE, GAME_SIZE).stroke({ width: 2, color: 0xffffff });

            updateStats(now);
        }

        function updateStats(now: number): void {
            rateWindow.frames++;
            const span = now - rateWindow.at;
            if (span >= 1000 && conn) {
                stats.bytesInPerSec = ((conn.bytesIn - rateWindow.bytesIn) * 1000) / span;
                stats.bytesOutPerSec = ((conn.bytesOut - rateWindow.bytesOut) * 1000) / span;
                stats.messagesOutPerSec = ((conn.messagesOut - rateWindow.messagesOut) * 1000) / span;
                stats.fps = (rateWindow.frames * 1000) / span;
                rateWindow = { at: now, bytesIn: conn.bytesIn, bytesOut: conn.bytesOut, messagesOut: conn.messagesOut, frames: 0 };
            }
            const { clock, predictor } = session;
            stats.rttMs = clock.rttMs;
            stats.inputLead = clock.lead;
            stats.clockRate = clock.rate;
            stats.tick = clock.tick;
            stats.reconcileError = predictor.lastError;
            stats.maxReconcileError = session.maxError;
            stats.reconcileAngle = (predictor.lastAngleError * 360) / ANGLE_UNITS;
            stats.maxReconcileAngle = (session.maxAngleError * 360) / ANGLE_UNITS;
            stats.corrections = predictor.corrections;
            stats.renderOffset = predictor.offsetSize();
            stats.lastLead = session.lastLead;
            stats.lateInputs = session.lateInputs;
            stats.shipsInView = session.interp.size;
            stats.interpDepth = session.interp.minDepth(clock.interpTick(now));
            stats.held = session.interp.held;
            stats.interpDelay = clock.interpDelay(now);
            stats.jitter = clock.jitterTicks;
            stats.interpRate = clock.interpRate;
            stats.resyncs = clock.resyncs;
            if (now - shownAt > 250) {
                shownAt = now;
                debug?.show(stats);
            }
        }

        /** The window changed size: the canvas, both cameras, the touch buttons and the HUD follow. */
        function resize(): void {
            if (typing) {
                resizeWhileTyping = true;
                return;
            }
            readSafeArea();
            const { width, height } = canvasSize();
            app.renderer.resize(width, height);
            camera.resize(width, height, GAME_SIZE, GAME_SIZE);
            gui.resize(width, height, GAME_SIZE, GAME_SIZE);
            feed.resize(width, height);
            fitSky(stars, width, height);
            mobile?.layout(width, height);
        }

        function setup(): void {
            camera.addChild(graphics);
            camera.addChild(rockLayer);
            bubbles = new BubbleView(camera);
            dropsView = new DropsView(camera, (text, color, nowMs) => addNote(feed.state, text, color, nowMs));
            bolts = new BoltView(camera);
            missileView = new MissileView(camera);
            bolts.onLanded = (shot, absorbed, past) => feed.onLanded(shot, absorbed, performance.now(), past);

            readSafeArea();
            if (IS_MOBILE) {
                mobile = new MobileControls(CANVAS_WIDTH, CANVAS_HEIGHT);
                mobile.insertInto(gui);
                controls = mobile;
            } else {
                controls = new KeyboardControls();
            }

            player = new Player(sheet);
            player.insertInto(camera);
            // The cone goes under the rocks (over the stars); the rest over everything, touch buttons included.
            hud = new Hud(camera, camera.getChildIndex(rockLayer), gui);
            window.addEventListener('resize', resize);
            howto = makeHowto({ canvas: app.canvas, mobile: IS_MOBILE });
            renameCard = makeRename({
                canvas: app.canvas,
                current: () => name,
                onRename: rename,
                onTyping: (open) => {
                    // No key or button reaches the ship while the field is open, and what was held is let go.
                    controls.hold(open);
                    howto?.hush(open); // one card at a time
                    typing = open && IS_MOBILE;
                    if (!typing && resizeWhileTyping) {
                        resizeWhileTyping = false;
                        resize();
                    }
                },
            });

            Star.setMaxBounds(GAME_SIZE, GAME_SIZE);
            stars = [];
            fitSky(stars, CANVAS_WIDTH, CANVAS_HEIGHT);

            // Before the renderer, in the same animation frame, so input shows on the next paint.
            app.ticker.add(frame, undefined, UPDATE_PRIORITY.HIGH);
            connect();

            (window as unknown as { __stroids: unknown }).__stroids = {
                stats,
                currentTick: () => session.clock.currentTick(),
                interpTick: () => session.clock.interpTick(performance.now()),
                enemies: () => [...enemies.values()].map((e) => ({ id: e.track.id, name: e.track.name, drawn: e.track.drawn, x: e.track.pose.x, y: e.track.pose.y })),
                interp: () => session.interp,
                pose,
                latest: () => session.latest,
                you: () => session.welcome?.you,
                life: () => {
                    const { state, predictedDeaths, lifeMispredictions } = session.predictor;
                    return {
                        alive: state.alive, shielded: state.shielded, shieldLinger: state.shieldLinger, score: state.score, respawnTick: state.respawnTick, x: state.x, y: state.y,
                        bubble: state.bubble, bubbleReadyTick: state.bubbleReadyTick,
                        predictedDeaths: [...predictedDeaths], serverDeaths: [...session.serverDeaths], lifeMispredictions,
                    };
                },
                top: () => session.topNow(),
                /** What the HUD shows, and the state it was drawn from. */
                hud: () => ({ ...hud.shown(), state: feed.state }),
                explosions: () => explosions.size,
                /** The asteroid field, for scripts that steer at special rocks. */
                field: () => session.field,
                /** What we own (as predicted), and the drops about and what drawing them did this frame. */
                loadout: () => {
                    const { lasers, thrusters, missile, bubble, score } = session.predictor.state;
                    return { lasers, thrusters, missile, bubble, score };
                },
                drops: () => ({ known: [...session.drops.values()], shown: dropsView.shown }),
                /** Bolts and rock breaks drawn so far, and what the HUD says of the lock (status, hit chance). */
                bolts: () => ({ ...bolts.shown, laser: hud.shown().lock }),
                /** Our lock and who is locking us, as the server last said and as drawn this frame. */
                /** Missiles drawn so far and this frame, and the HUD's missile numbers (#83). */
                missiles: () => ({
                    ...missileView.shown,
                    now: session.missiles.map((m) => ({ ...m })),
                    hud: session.missileHud(session.clock.currentTick(), pose),
                    predicted: session.predictor.missiles.length,
                    contested: [...session.predictor.contested],
                }),
                /** Rocks within `r` of our ship as drawn (index, centre, radius), for scripts. */
                rocksNear: (r: number) => {
                    const field = session.field;
                    if (!field) return [];
                    const out: Array<{ index: number; x: number; y: number; r: number }> = [];
                    asteroidsNear(makeNearIndex(field), session.clock.currentTick(), pose.x, pose.y, r, (index, x, y) => out.push({ index, x, y, r: field.radius[index] }));
                    return out;
                },
                lock: () => ({
                    server: session.latest?.lock,
                    threats: [...session.threats].map(([id, t]) => ({ id, ...t })),
                    shown: hud.shown().lock,
                }),
                /** Every bubble as drawn this frame: whose, what phase, how far through it. */
                bubbles: () => bubbles.shown,
            };
        }

        setup();
    }
}
