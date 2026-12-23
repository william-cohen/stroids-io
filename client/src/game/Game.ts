import * as PIXI from 'pixi.js';
import { Application, Graphics, loader } from 'pixi.js';
import Viewport from 'pixi-viewport';
import { isMobile } from 'is-mobile';
import WebFont from 'webfontloader';
import {
    GAME_SIZE, MsgType, NO_INPUT_LEAD,
    decodeSnapshot, decodeWelcome, encodeHello, encodeInput, messageType,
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
import DebugOverlay, { type DebugStats } from './DebugOverlay';
import { Connection, lagFromQuery } from '../net/Connection';
import { ServerClock } from '../net/ServerClock';
import { Predictor, type Pose } from '../predict/Predictor';

const IS_MOBILE: boolean = isMobile();
const CANVAS_WIDTH: number = 0.95 * window.innerWidth;
const CANVAS_HEIGHT: number = 0.95 * window.innerHeight;
const QUERY = new URLSearchParams(location.search);
const LAG = lagFromQuery(location.search);
/** No snapshot for this long and the socket is presumed dead: reconnect. */
const SILENCE_MS = 3000;
const RECONNECT_MS = 1000;
/** Further behind than this (a background tab) and prediction restarts from the server. */
const MAX_CATCH_UP_TICKS = 30;

class Game {
    constructor(username: string) {
        const app = new Application({
            width: CANVAS_WIDTH,
            height: CANVAS_HEIGHT,
            antialias: false,
            transparent: false,
            resolution: 1,
        });
        const camera = new Viewport({
            screenWidth: CANVAS_WIDTH,
            screenHeight: CANVAS_HEIGHT,
            worldWidth: GAME_SIZE,
            worldHeight: GAME_SIZE,
        });
        const gui = new Viewport({
            screenWidth: CANVAS_WIDTH,
            screenHeight: CANVAS_HEIGHT,
            worldWidth: GAME_SIZE,
            worldHeight: GAME_SIZE,
        });
        WebFont.load({ custom: { families: ['RetroComputer'] } });
        document.body.appendChild(app.view);
        app.stage.addChild(camera);
        app.stage.addChild(gui);
        camera.drag().pinch().wheel().decelerate();

        const graphics = new Graphics();
        const clock = new ServerClock();
        let conn: Connection | undefined;
        const predictor = new Predictor((seq, tick, bits) => conn?.send(encodeInput(seq, tick, bits)));
        const enemies = new Map<number, Enemy>();
        const pose: Pose = { x: GAME_SIZE / 2, y: GAME_SIZE / 2, angle: 0, thrusting: false };
        const debug = QUERY.has('debug') ? new DebugOverlay() : undefined;

        let player: Player;
        let ui: UIOverlay;
        let controls: Controls;
        let stars: Star[];
        let welcome: Welcome | undefined;
        let asteroids: AsteroidField | undefined;
        let latest: Snapshot | undefined;
        let lastSnapshotAt = 0;

        // Numbers for the overlay and for scripts (window.__stroids).
        const stats: DebugStats = {
            rttMs: 0, inputLead: 0, lastLead: 0, clockRate: 1, tick: 0,
            reconcileError: 0, maxReconcileError: 0, corrections: 0, renderOffset: 0,
            bytesInPerSec: 0, bytesOutPerSec: 0, lateInputs: 0, resyncs: 0,
            inputLatencyFrames: null, fps: 0,
        };
        let frameNo = 0;
        let keyFrame: number | null = null;
        let lastRotation = 0;
        let rateWindow = { at: performance.now(), bytesIn: 0, bytesOut: 0, frames: 0 };
        let shownAt = 0;

        function connect(): void {
            const c = Connection.sameOrigin(LAG);
            conn = c;
            let helloAt = 0;
            c.onOpen = () => {
                helloAt = performance.now();
                c.send(encodeHello(username));
            };
            c.onMessage = (data) => {
                const type = messageType(data);
                if (type === MsgType.Welcome) {
                    welcome = decodeWelcome(data) ?? undefined;
                    if (!welcome) return;
                    clock.start(welcome.tick, performance.now() - helloAt);
                    // The field is a pure function of the world's seed and the tick: build it once per world.
                    if (asteroids?.seed !== welcome.seed) {
                        asteroids?.destroy();
                        asteroids = new AsteroidField(camera, welcome.seed);
                    }
                    lastSnapshotAt = performance.now();
                } else if (type === MsgType.Snapshot) {
                    const snap = decodeSnapshot(data);
                    if (snap && welcome) onSnapshot(snap);
                }
            };
            c.onClose = () => reconnect();
        }

        function reconnect(): void {
            conn?.close();
            conn = undefined;
            welcome = undefined;
            latest = undefined;
            predictor.tick = -1;
            setTimeout(connect, RECONNECT_MS);
        }

        function onSnapshot(snap: Snapshot): void {
            latest = snap;
            lastSnapshotAt = performance.now();
            if (snap.inputLead !== NO_INPUT_LEAD) {
                stats.lastLead = snap.inputLead;
                if (snap.inputLead <= 0) stats.lateInputs++;
            }
            if (clock.onSnapshot(snap.tick, snap.inputLead)) predictor.reset(snap);
            else predictor.onSnapshot(snap);
            stats.reconcileError = predictor.lastError;
            stats.maxReconcileError = Math.max(stats.maxReconcileError, predictor.lastError);

            const seen = new Set<number>();
            for (const o of snap.others) {
                seen.add(o.id);
                if (!enemies.has(o.id)) {
                    const e = new Enemy(o.id);
                    e.insertInto(camera);
                    enemies.set(o.id, e);
                }
            }
            for (const [id, e] of enemies) {
                if (!seen.has(id)) {
                    e.removeFrom(camera);
                    enemies.delete(id);
                }
            }
        }

        function frame(): void {
            const dt = app.ticker.elapsedMS;
            const now = performance.now();
            frameNo++;
            if (conn && welcome && now - lastSnapshotAt > SILENCE_MS) reconnect();

            if (welcome && latest) {
                clock.advance(dt);
                const target = Math.floor(clock.tick);
                if (!predictor.started || target - predictor.tick > MAX_CATCH_UP_TICKS) predictor.reset(latest);
                const bits = controls.bits();
                predictor.advanceTo(target, bits);
                predictor.pose(clock.tick - target, bits, dt, pose);
                player.draw(pose);
                for (const o of latest.others) enemies.get(o.id)?.draw(o.ship);
                // Rocks at the predicted tick: the same moment the local ship is drawn at.
                asteroids?.update(clock.currentTick(), camera);
            }

            const rotation = player.getRotation();
            if (keyFrame !== null && rotation !== lastRotation) {
                stats.inputLatencyFrames = frameNo - keyFrame;
                keyFrame = null;
            }
            lastRotation = rotation;

            for (const star of stars) star.update();
            graphics.clear();
            graphics.lineStyle(2, 0xffffff, 1);
            graphics.drawRect(0, 0, GAME_SIZE, GAME_SIZE);
            graphics.endFill();
            graphics.beginFill(0xffffff);
            graphics.lineStyle(0, 0x0, 0);
            for (const star of stars) star.draw(graphics);
            graphics.endFill();

            updateStats(now);
        }

        function updateStats(now: number): void {
            rateWindow.frames++;
            const span = now - rateWindow.at;
            if (span >= 1000 && conn) {
                stats.bytesInPerSec = ((conn.bytesIn - rateWindow.bytesIn) * 1000) / span;
                stats.bytesOutPerSec = ((conn.bytesOut - rateWindow.bytesOut) * 1000) / span;
                stats.fps = (rateWindow.frames * 1000) / span;
                rateWindow = { at: now, bytesIn: conn.bytesIn, bytesOut: conn.bytesOut, frames: 0 };
            }
            stats.rttMs = clock.rttMs;
            stats.inputLead = clock.lead;
            stats.clockRate = clock.rate;
            stats.tick = clock.tick;
            stats.corrections = predictor.corrections;
            stats.renderOffset = predictor.offsetSize();
            stats.resyncs = clock.resyncs;
            if (now - shownAt > 250) {
                shownAt = now;
                ui.setPing(Math.round(clock.rttMs));
                debug?.show(stats);
            }
        }

        function setup(): void {
            camera.addChild(graphics);
            ui = new UIOverlay(CANVAS_WIDTH, username);
            ui.insertInto(gui);
            ui.setScore('-');
            ui.setLeaderText('');

            if (IS_MOBILE) {
                const mobile = new MobileControls(CANVAS_WIDTH, CANVAS_HEIGHT);
                mobile.insertInto(gui);
                controls = mobile;
            } else {
                controls = new KeyboardControls();
            }
            // A key changes what the next frame draws; note which frame saw the change.
            controls.onChange = () => { keyFrame = frameNo; };

            player = new Player();
            player.insertInto(camera);

            Star.setMaxBounds(GAME_SIZE, GAME_SIZE);
            Star.setScreenBounds(1000, 1000);
            stars = [];
            const NUM_STARS = Math.round(CANVAS_WIDTH * CANVAS_HEIGHT * 0.000045);
            for (let i = 0; i < NUM_STARS; i++) {
                stars.push(new Star(3, player), new Star(2, player), new Star(1, player));
            }

            // Before the renderer, in the same animation frame, so input shows on the next paint.
            app.ticker.add(frame, undefined, PIXI.UPDATE_PRIORITY.HIGH);
            connect();

            (window as unknown as { __stroids: unknown }).__stroids = {
                stats,
                currentTick: () => clock.currentTick(),
                pose,
                latest: () => latest,
                you: () => welcome?.you,
            };
        }

        loader.add('assets/spritesheet.json').load(setup);
    }
}

export default Game;
