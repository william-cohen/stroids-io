import { Application, Assets, Container, Graphics, UPDATE_PRIORITY, type Spritesheet } from 'pixi.js';
import { Viewport } from 'pixi-viewport';
// Pointer events (touch buttons, the camera) are the only browser extension this game needs.
import 'pixi.js/events';
import { isMobile } from 'is-mobile';
import {
    ANGLE_UNITS, GAME_SIZE, INPUT_LEFT, INPUT_RIGHT, MsgType, NO_INPUT_LEAD, asteroidsNear, makeNearIndex,
    decodeDied, decodeEffect, decodeEnter, decodeMissileGone, decodeRockBroken, decodeShot, decodeLeader, decodeLeave, decodeSnapshot, decodeWelcome, encodeHello, encodeInput, messageType,
    type Snapshot, type Welcome,
} from '@stroids/shared';

import KeyboardControls from './controls/KeyboardControls';
import MobileControls from './controls/MobileControls';
import Controls from './controls/Controls';
import UIOverlay from './UIOverlay';
import Player from './Player';
import Enemy from './Enemy';
import AsteroidField from './AsteroidField';
import Star from './Star';
import Explosion from './Explosion';
import DebugOverlay, { type DebugStats } from './DebugOverlay';
import { CombatView } from './combat/CombatView';
import { BoltView, type Scene } from './combat/BoltView';
import { MissileView } from './combat/MissileView';
import { LaserHud } from './combat/LaserHud';
import { checkProtocol } from '../net/protocol';
import { makeHowto, type Howto } from '../howto/Howto';
import { Backoff } from '../net/Backoff';
import { Connection, lagFromQuery } from '../net/Connection';
import { Session } from '../net/Session';
import type { Pose } from '../predict/Predictor';
import type { Track } from '../interp/Interpolator';

const IS_MOBILE: boolean = isMobile();
const CANVAS_WIDTH: number = 0.95 * window.innerWidth;
const CANVAS_HEIGHT: number = 0.95 * window.innerHeight;
const QUERY = new URLSearchParams(location.search);
const LAG = lagFromQuery(location.search);
/** No snapshot for this long and the socket is presumed dead: reconnect. */
const SILENCE_MS = 3000;

/** sessionStorage, or undefined where even asking for it throws (some privacy modes). */
function sessionStore(): Storage | undefined {
    try {
        return window.sessionStorage;
    } catch {
        return undefined;
    }
}

/** Start the game: make the renderer, load the sprites, connect. */
export default async function startGame(username: string): Promise<void> {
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
    new Game(app, sheet, username);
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
        let ui: UIOverlay;
        let controls: Controls;
        let stars: Star[];
        let asteroids: AsteroidField | undefined;
        let combat: CombatView;
        let bolts: BoltView;
        let missileView: MissileView;
        let laserHud: LaserHud;
        let lastSnapshotAt = 0;
        let howto: Howto | undefined;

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
            session = new Session((seq, tick, bits) => c.send(encodeInput(seq, tick, bits)));
            wasAlive = undefined;
            ownDeath = undefined;
            ui?.clearDeath();
            combat?.clear();
            bolts?.clear();
            missileView?.clear();
            laserHud?.clear();
            for (const e of explosions) e.destroy();
            explosions.clear();
            let helloAt = 0;
            c.onOpen = () => {
                helloAt = performance.now();
                c.send(encodeHello(username));
            };
            c.onMessage = (data) => {
                const type = messageType(data);
                if (type === MsgType.Welcome) {
                    // A server on another protocol (a deploy while this tab was open): reload, at most once a minute.
                    if (checkProtocol(data, sessionStore(), Date.now(), () => location.reload())) return;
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
                } else if (type === MsgType.Leave) {
                    const leave = decodeLeave(data);
                    if (leave) session.onLeave(leave);
                } else if (type === MsgType.Died) {
                    const died = decodeDied(data);
                    if (died) session.onDied(died);
                } else if (type === MsgType.Leader) {
                    const leader = decodeLeader(data);
                    if (leader) session.onLeader(leader);
                } else if (type === MsgType.Shot) {
                    const shot = decodeShot(data);
                    if (shot) session.onShot(shot);
                } else if (type === MsgType.RockBroken) {
                    const breaks = decodeRockBroken(data);
                    if (breaks) session.onRockBroken(breaks);
                } else if (type === MsgType.Effect) {
                    const effect = decodeEffect(data);
                    if (effect) session.onEffect(effect);
                } else if (type === MsgType.MissileGone) {
                    const gone = decodeMissileGone(data);
                    if (gone) session.onMissileGone(gone);
                }
            };
            c.onClose = () => reconnect();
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
            if (wasAlive === undefined) {
                // A new session (say, a reconnect while dead): show where we are, but don't replay the explosion.
                if (!pose.alive) ui.notifyOfDeath();
            } else if (wasAlive && !pose.alive) {
                const boom = new Explosion(camera, pose.x, pose.y, 0);
                explosions.add(boom);
                ownDeath = { boom, respawnTick: state.respawnTick };
                ui.notifyOfDeath();
            } else if (!wasAlive && pose.alive) {
                ui.clearDeath();
                // Alive again before the respawn tick: the server says we never died. Take the explosion back.
                if (ownDeath && state.respawnTick < ownDeath.respawnTick && explosions.delete(ownDeath.boom)) ownDeath.boom.destroy();
                ownDeath = undefined;
            }
            wasAlive = pose.alive;
            session.takeDeaths(session.clock.interpTick(now), (d) => {
                explosions.add(new Explosion(camera, d.x, d.y, d.id));
            });
        }

        /** Bolts, rock breaks and the laser's line, once the session has a field. */
        function drawLaser(tick: number, now: number, dt: number): void {
            const field = session.field;
            const you = session.welcome?.you;
            if (!live || !field || you === undefined || !session.latest) {
                bolts.clear();
                missileView.clear();
                laserHud.clear();
                return;
            }
            const scene: Scene = { you, own: pose, tick, interpTick: session.clock.interpTick(now), interp: session.interp, field };
            session.takeShots((s) => bolts.addShot(s, scene));
            session.takeBreaks((b) => bolts.addBreak(b, scene));
            bolts.update(dt, scene);
            session.takeBursts((b) => missileView.burst(b, you));
            missileView.update(dt, you, session.missiles);
            const lock = session.latest.lock;
            // Until the new HUD (#83) shows them: the missile's numbers on the laser's line.
            const m = session.missileHud(tick, pose);
            const owned = session.predictor.state.missile;
            const missile = (owned ? (m.left > 0 ? `   MISSILE ${m.left.toFixed(1)}s` : '   MISSILE READY') : '') + (m.inbound ? '   MISSILE INBOUND' : '');
            laserHud.draw(pose, lock, session.latest.laserReady, combat.targetAt(lock.kind, lock.id, session.interp, field, tick), field, tick, missile);
        }

        function frame(): void {
            const dt = app.ticker.elapsedMS;
            const now = performance.now();
            frameNo++;
            if (conn && now - lastSnapshotAt > SILENCE_MS) reconnect();

            const bits = controls.bits();
            howto?.frame(bits);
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
                    asteroids?.update(tick, camera);
                    if (live && session.latest) combat.draw(pose, session.latest.lock, session.threats, session.interp, session.field, tick, now);
                    else combat.clear();
                    drawLaser(tick, now, dt);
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
                ui.setPing(Math.round(clock.rttMs));
                ui.setScore(predictor.state.score);
                const leader = session.leaderNow();
                ui.setLeaderText(leader ? `Leader: ${leader.name} (${leader.score})` : '');
                debug?.show(stats);
            }
        }

        function setup(): void {
            camera.addChild(graphics);
            camera.addChild(rockLayer);
            ui = new UIOverlay(CANVAS_WIDTH, username);
            ui.insertInto(gui);
            combat = new CombatView(camera, gui, CANVAS_WIDTH);
            bolts = new BoltView(camera);
            missileView = new MissileView(camera);
            laserHud = new LaserHud(gui, 16, CANVAS_HEIGHT - (IS_MOBILE ? 200 : 16));
            ui.setScore('-');
            ui.setLeaderText('');

            if (IS_MOBILE) {
                const mobile = new MobileControls(CANVAS_WIDTH, CANVAS_HEIGHT);
                mobile.insertInto(gui);
                controls = mobile;
            } else {
                controls = new KeyboardControls();
            }

            player = new Player(sheet);
            player.insertInto(camera);
            howto = makeHowto({ canvas: app.canvas, mobile: IS_MOBILE });

            Star.setMaxBounds(GAME_SIZE, GAME_SIZE);
            Star.setScreenBounds(1000, 1000);
            stars = [];
            const NUM_STARS = Math.round(CANVAS_WIDTH * CANVAS_HEIGHT * 0.000045);
            for (let i = 0; i < NUM_STARS; i++) {
                stars.push(new Star(3, player), new Star(2, player), new Star(1, player));
            }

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
                        predictedDeaths: [...predictedDeaths], serverDeaths: [...session.serverDeaths], lifeMispredictions,
                    };
                },
                leader: () => session.leaderNow(),
                hud: () => ui.texts(),
                explosions: () => explosions.size,
                /** Our lock and who is locking us, as the server last said and as drawn this frame. */
                /** Bolts and rock breaks drawn so far, and the laser's line. */
                bolts: () => ({ ...bolts.shown, laser: laserHud.shown }),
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
                    shown: combat.shown,
                }),
            };
        }

        setup();
    }
}
