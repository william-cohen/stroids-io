import {
    ANGLE_UNITS, GAME_SIZE, INPUT_FIRE_LASER, INPUT_FIRE_MISSILE, INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, SHIP_RADIUS, SPAWN_CLEAR, TICK_RATE, TURN_PER_TICK, THRUST, DRAG,
    VIEW_RADIUS, angleDelta, asteroidAt, asteroidsNear, bubbleUp, insideWalls, isSpecial, mix32, mulberry32, rockTaken, rocksInTheWay, wrapAngle,
    type InputBits, type NearIndex, type ShipState,
} from '@stroids/shared';

/**
 * Bots: ships the World flies itself so a person alone in a 10,000-unit world still meets someone.
 * A bot is a player with no socket (World.addBot). Each tick its `drive` returns the same
 * `InputBits` a keyboard would, and the bits go through the same `Lives.step`: a bot never
 * sets its own position (it is only *placed*, by `Bots`, when it spawns), and costs no messages.
 *
 * The brain thinks only every `react` ticks (6 to 15, rolled per bot), from what the bot can see:
 * its own ship, ships within view and the rocks the World's own index finds. Between thinks it
 * carries out the last decision with a thumb on the turn key, so it is a little behind, a little
 * off and sometimes late, as a person is. Everything here is decided by the server alone and
 * only its bits reach the sim, so it may use floats, `Math.atan2` and the rest.
 */

/** The bots wanted with at least one person on and four or fewer. `Env.BOTS` overrides it. */
export const BOT_TARGET = 18;
/** Each person past this many takes one bot's place. */
export const BOT_CROWD = 4;

/** How many bots to have while `people` are connected: none for an empty world. */
export function botsWanted(people: number, target = BOT_TARGET): number {
    if (people <= 0) return 0;
    return Math.max(0, target - Math.max(0, people - BOT_CROWD));
}

/** A ship, as far as a brain needs to see one. */
export interface BotShip {
    readonly id: number;
    readonly ship: ShipState;
}

/** What the World gives the bots. `H` is the World's own handle for a bot ship. */
export interface BotHost<H extends BotShip> {
    readonly tick: number;
    /** The server's own asteroid index. */
    readonly index: NearIndex;
    /** The ships of the people (not bots), alive or not. */
    people(): Iterable<BotShip>;
    /** Fill `out` (cleared first) with the ships, people and bots, within `r` of (x, y). */
    shipsNear(x: number, y: number, r: number, out: BotShip[]): BotShip[];
    addBot(name: string, drive: (t: number) => InputBits, at: { x: number; y: number }): H;
    removeBot(bot: H): void;
    /**
     * The ship that has this bot locked or is locking it, if any: #74 provides it. A bot that
     * is being locked tries to break the lock instead of whatever it was doing.
     */
    lockedBy?(bot: H): BotShip | undefined;
    /** The ship the bot's lock is on, if it is on a ship (#107): an ace looks along the line to it before it fires. */
    lockedShip?(bot: H): BotShip | undefined;
    /** Whether the bot holds a complete lock on a ship and its laser is ready at tick `t` (#76). */
    canFire?(bot: H, t: number, rocks?: boolean): boolean;
    /** The drops lying about (#77): where, and the ticks they open and expire. A bot steers for one it sees. */
    drops?(): ReadonlyArray<{ readonly x: number; readonly y: number; readonly expiryTick: number }>;
    /** Whether the bot has the launcher, a complete lock on a ship seen in its cone and its missile ready at tick `t` (#79). */
    canFireMissile?(bot: H, t: number): boolean;
    /** The nearest missile chasing the bot, if any (#79): it runs from it. */
    missileChasing?(bot: H): { id: number; born: number; x: number; y: number } | undefined;
    /** Bring the dead bot back at `at` on tick `t`, as `Lives.step` would at a point of its own. */
    respawn(bot: H, t: number, at: { x: number; y: number }): void;
    /** Whether this ship is still in the world: one that left is no target, whatever its frozen ship says. */
    has(ship: BotShip): boolean;
}

/** Names of our own, none from a game. Shown as `[bot] Vega`. */
export const BOT_NAMES = [
    'Vega', 'Rook', 'Ember', 'Juno', 'Sable', 'Pike', 'Orla', 'Quill', 'Tansy', 'Brick', 'Nova', 'Fenn',
    'Marlo', 'Zephyr', 'Cinder', 'Wren', 'Hobb', 'Isolde', 'Lark', 'Moth', 'Nettle', 'Osprey', 'Pip', 'Rune',
    'Stoat', 'Thistle', 'Umber', 'Vesper', 'Wick', 'Yarrow', 'Bram', 'Dusk',
];
const BOT_TAG = '[bot] ';
/** An ace's tag (#107): the client draws it as it does `[bot] `. */
const ACE_TAG = '[ace] ';

/** Ship speed at full thrust, units per tick: THRUST / DRAG = 30 / 1.75. */
const TOP_SPEED = 30 / 1.75;
const TAU = Math.PI * 2;
const UNITS_PER_RAD = ANGLE_UNITS / TAU;
const HALF_TURN = ANGLE_UNITS / 2;
const QUARTER_TURN = ANGLE_UNITS / 4;
/** The front arc the lock uses (#74): 30 degrees either side of the nose. */
const ARC_UNITS = ANGLE_UNITS / 12;
/** A bot must keep this far from every person when it is placed: a screen's width and more. */
export const PLACE_MIN = 1200;
/**
 * ... and, so that it has company rather than sitting somewhere empty, as near as this. This is
 * also the reach of "around a person": a bot farther than this from everyone heads back, one
 * inside it potters about. A wide ring, not a crowd on the person.
 */
export const COMPANY_RANGE = 4500;
const WALL = 600;
/** Rocks are looked for this far out; at 20 units a tick and a horizon of 60 ticks this is the reach that matters. */
const SCAN_RADIUS = 1400;
const MAX_ROCKS = 48;
/** A rock this near can hide a bot from a missile chasing it (#79); farther, it just runs. */
const FLEE_ROCK_RANGE = 450;
/**
 * A bot notices a missile chasing it this many ticks after launch, or up to MISSILE_NOTICE_SPREAD
 * more (0.3 to 1.3 s), rolled for each missile: noticed at once, flat out it would always get away.
 */
export const MISSILE_NOTICE_TICKS = 9;
export const MISSILE_NOTICE_SPREAD = 30;
/** The headings tried when the intended one is blocked: every 15 degrees. */
const PLAN_STEP = ANGLE_UNITS / 24;

/** What a bot is like, rolled once at spawn and kept for the run. */
export interface Temper {
    /**
     * Whether it goes looking for a fight. Most bots don't: they wander, and fight whoever comes
     * close. A few hunt, so the world has some danger in it without every bot after you.
     */
    hunter: boolean;
    /** 0 to 1: how readily it picks a fight, how long it stays in one, how close it gets. */
    aggression: number;
    /** Ticks between decisions (6 to 15): its reaction time. */
    react: number;
    /** Aim error, binary angle units either way, drawn again at every decision. */
    wobble: number;
    /** Ticks of look-ahead for rocks, and the room it wants to give them. */
    horizon: number;
    margin: number;
    /** Chance at each decision that its mind wanders and it stops watching the rocks, for 0.7 to 2 s. */
    lapse: number;
    /** Share of top speed it cruises at. */
    cruise: number;
    /** How many extra ticks it holds a turn past the mark, at most (overshoot). */
    overshoot: number;
    /**
     * Whether it goes after the special rocks (#77): it stalks one, locks it and shoots it for the
     * drop. Every bot picks up a drop it sees; only a forager breaks rocks to make one. Rolled from
     * the bot's own seed, not from its stream, so the rest of its temper is as it was.
     */
    forager: boolean;
}

/** Share of bots that hunt. */
export const HUNTER_SHARE = 0.2;
/** Share of the bots that don't hunt that forage instead. */
export const FORAGER_SHARE = 0.3;

/*
 * The two numbers the balance table (#80, worker/test/balance.ts) set, side by side so either can be
 * turned on its own. Against 16 bots, a careful player-like bot lived a median 44 s before and about
 * 63 s with both; lives where it held no upgrade fell from 42% to 36%, and kills fell from 10 to
 * 7.6 a minute. With 18 bots (#101) and the bubble back after 5 s the same player lived a median 55 s
 * (62 s against 16 bots), and these numbers were left alone. With no cooldowns (#111: a shot uses the
 * lock up) and bots holding a lock on a ship for the missile when they have one, the same player, with
 * #112's shields, lived a median 54 s over six seeds (49 to 60; 63 s before #111), with 8% more shots
 * a minute and about the same kills. BOT_FIRE_PAUSE was tried from 10 to 30: a seed's median moves
 * about 6 s either way on its own, more than any of those did, and 20 or more only cut kills a minute.
 */
/**
 * Ticks (0.5 s) a bot waits after its lock closes before the laser, on top of its own reaction
 * (about 0.2 to 1.2 s): the time its target has to see LOCKED BY and get out of the cone. Not the
 * missile's wait.
 */
export const BOT_FIRE_PAUSE = 15;
/**
 * Chance, each time a bot that doesn't hunt is ready for a fight, that it picks one with the
 * nearest ship: FIGHT_CHANCE_BASE, plus FIGHT_CHANCE_AGGRESSION times its aggression (0 to 1).
 * Was 0.2 and 0.5. A hunter's is 0.9.
 */
export const FIGHT_CHANCE_BASE = 0.1;
export const FIGHT_CHANCE_AGGRESSION = 0.25;

/**
 * Aces (#107): three of the bots (while the world has its full set) are better at killing. They play by
 * everyone's rules (the same keys, the cone, the lock that charges the shot, and the hit roll); what they have
 * is the flying of a good player. All their numbers are here, beside the others.
 */
export const ACE_COUNT = 3;
export const ACE = {
    /** Ticks between thoughts (an ordinary bot's is 6 to 15), the aim error either way in angle units (25 to 145), and its look-ahead for rocks and the room it gives them. */
    react: 3, wobble: 8, horizon: 90, margin: 70,
    /** It never stops watching the rocks, flies at top speed, and doesn't hold a turn past the mark. */
    lapse: 0, cruise: 1, overshoot: 0,
    /** Ticks it takes to press after the lock closes: no BOT_FIRE_PAUSE, only a thumb's reaction. */
    fireWait: 2,
    /** Ticks it will hold fire (laser or missile) on a lock that has rocks in the line of fire, looking for a clear one; then the laser goes anyway. */
    clearWait: 60,
    /** Ticks it takes to see a missile chasing it, after the launch (an ordinary bot's is 9 to 39). */
    missileNotice: 4,
    /**
     * How far it looks for a fight (a screen's radius), and how long one may last and the calm after one, in ticks.
     * The calm is the knob for how hard they are on a person: 15 s made an ace 3.3 times as deadly as an ordinary bot but cut
     * the careful player's median life by 28 to 33%; 35 s keeps that under 20% (see the README).
     */
    reach: 1000, fightTicks: 25 * TICK_RATE, calmTicks: 35 * TICK_RATE,
    /** Where it waits for a fight: this near a person (min, max), so a person meets it. */
    stationMin: 450, stationMax: 850,
} as const;
/** A bot steers for a drop this near, a forager for a special rock this near, and a forager gives a rock up after this long. */
const DROP_SIGHT = 1000;
const ROCK_SIGHT = 1100;
const FORAGE_TICKS = 20 * TICK_RATE;
/** A forager coasts in from this far: the lock needs the rock within 600 and in the arc for 2 s. */
const STAND_OFF = 480;

export function rollTemper(rand: () => number): Temper {
    const hunter = rand() < HUNTER_SHARE;
    return {
        hunter,
        aggression: hunter ? 0.75 + 0.25 * rand() : 0.1 + 0.55 * rand(),
        react: 6 + Math.floor(rand() * 10),
        wobble: 25 + rand() * 120,
        horizon: 55 + Math.floor(rand() * 35),
        margin: 30 + rand() * 40,
        lapse: 0.008 + rand() * 0.04,
        cruise: 0.55 + rand() * 0.45,
        overshoot: 1 + Math.floor(rand() * 4),
        forager: false,
    };
}

/** An ace's temper: the best of what an ordinary bot rolls, and a little aggression left over to look for a fight. */
function aceTemper(rand: () => number): Temper {
    return {
        hunter: true, aggression: 1, react: ACE.react, wobble: ACE.wobble * (0.75 + 0.5 * rand()), horizon: ACE.horizon, margin: ACE.margin,
        lapse: ACE.lapse, cruise: ACE.cruise, overshoot: ACE.overshoot, forager: true,
    };
}

type Mode = 'wander' | 'engage';

/** One bot: its handle in the World and the little it remembers. */
interface Rec<H extends BotShip> {
    h: H;
    /** Without the tag, for `names`. */
    name: string;
    rand: () => number;
    temper: Temper;
    mode: Mode;
    /** The ship it is fighting, while it is. */
    target: BotShip | undefined;
    /** Until when it stays in this fight, and when it may start another. */
    until: number;
    calmUntil: number;
    /** Where it is going while it wanders. */
    wx: number;
    wy: number;
    waypointUntil: number;
    /** The last decision: where to point, whether to thrust, and how far off the nose may be while it does. */
    aim: number;
    thrust: boolean;
    cone: number;
    nextThink: number;
    /** Coasting, not thrusting, until then: a moment's hesitation. */
    coastUntil: number;
    /** +1 or -1: which way it circles and which side it dodges a head-on rock on. */
    side: 1 | -1;
    /** The turn it is making (-1, 0, 1) and the extra ticks it will hold it. */
    turning: number;
    hold: number;
    /** Dead, last we looked. */
    dead: boolean;
    /** Not watching the rocks until then. */
    distractedUntil: number;
    /** The special rock a forager is stalking (-1: none) and when it gives it up. */
    rock: number;
    rockUntil: number;
    /** When it presses fire on the lock it has now (Infinity: no lock it can fire on). */
    fireAt: number;
    /** The same for its missile, if it has the launcher. */
    missileAt: number;
    /** It holds this lock for the missile, not the laser (#111: one shot per lock): it has the launcher, and the lock is on a ship. */
    saving: boolean;
    /** The last missile seen chasing it, and the tick it notices that one. */
    missileSeen: { id: number; at: number } | undefined;
    /** An ace (#107), and the tick it stops waiting for a clear line of fire on the lock it has now. */
    ace: boolean;
    clearBy: number;
    /** The last think, for the scripts that ask why a bot died. */
    last: { t: number; worst: number; soonest: number; lapsed: boolean; mode: Mode };
}

/** Counters for tests and tuning; not part of the game. */
export interface BotStats {
    spawns: number;
    removed: number;
    thinks: number;
    lapses: number;
    dodges: number;
    fights: number;
    lockBreaks: number;
    /** Thinks that steered for a drop, and special rocks a forager picked to stalk (#77). */
    drops: number;
    stalks: number;
    /** Thinks spent running from a missile, and how many of them made for a rock (#79). */
    flights: number;
    shelters: number;
}

export class Bots<H extends BotShip> {
    readonly stats: BotStats = { spawns: 0, removed: 0, thinks: 0, lapses: 0, dodges: 0, fights: 0, lockBreaks: 0, drops: 0, stalks: 0, flights: 0, shelters: 0 };
    private readonly recs: Rec<H>[] = [];
    private serial = 0;
    private readonly seeds: number;
    private readonly near: BotShip[] = [];

    // The rock scan's state: one bot at a time, so nothing is allocated per think.
    private readonly field;
    private sx = 0;
    private sy = 0;
    private nr = 0;
    private readonly rx = new Float64Array(MAX_ROCKS);
    private readonly ry = new Float64Array(MAX_ROCKS);
    private readonly rvx = new Float64Array(MAX_ROCKS);
    private readonly rvy = new Float64Array(MAX_ROCKS);
    /** Ship radius + rock radius + this bot's margin: how near a rock may pass. */
    private readonly rr = new Float64Array(MAX_ROCKS);
    private horizon = 0;
    private margin = 0;
    private found = false;

    /** `target` is what `botsWanted` starts from; tests and the cost benchmark change it. */
    constructor(private readonly host: BotHost<H>, seed: number, public target: number = BOT_TARGET) {
        this.seeds = mix32(seed, 0xb075);
        this.field = host.index.field;
    }

    get count(): number {
        return this.recs.length;
    }

    /** The bots now in the world, for tests and the measuring scripts. */
    get ships(): readonly H[] {
        return this.recs.map((r) => r.h);
    }

    /** What the bot was last thinking, for the scripts that ask why one died. */
    lastThought(h: H): Rec<H>['last'] | undefined {
        return this.recs.find((r) => r.h === h)?.last;
    }

    /** The aces that are in a fight, and whom with: for the tests that check no two are after one ship. */
    hunting(): Array<{ ace: H; target: BotShip }> {
        const out: Array<{ ace: H; target: BotShip }> = [];
        for (const r of this.recs) if (r.ace && r.mode === 'engage' && r.target) out.push({ ace: r.h, target: r.target });
        return out;
    }

    /** Whether this bot is one of the aces. */
    isAce(h: H): boolean {
        return this.recs.find((r) => r.h === h)?.ace ?? false;
    }

    temperOf(h: H): Temper | undefined {
        return this.recs.find((r) => r.h === h)?.temper;
    }

    /** Add or remove bots to match `botsWanted(people)`. Called whenever the number of people changes. */
    sync(people: number): void {
        const want = botsWanted(people, this.target);
        while (this.recs.length < want) this.add();
        while (this.recs.length > want) this.dropOne();
    }

    private add(): void {
        const serial = this.serial++;
        const rand = mulberry32(mix32(this.seeds, serial + 1));
        const name = this.freeName();
        const at = this.place(this.host.tick, rand);
        let rec!: Rec<H>;
        // The first ACE_COUNT bots of a full set are aces, and a bot that leaves is replaced by one if it was.
        const ace = this.target >= BOT_TARGET && this.recs.filter((r) => r.ace).length < ACE_COUNT;
        const h = this.host.addBot((ace ? ACE_TAG : BOT_TAG) + name, (t) => this.drive(rec, t), at);
        const temper = ace ? aceTemper(rand) : rollTemper(rand);
        temper.forager = ace || (!temper.hunter && (mix32(this.seeds, serial + 0xf06a) >>> 0) / 4294967296 < FORAGER_SHARE);
        rec = {
            h, name, rand, temper, mode: 'wander', target: undefined, until: 0, calmUntil: this.host.tick + 60 + Math.floor(rand() * 150),
            wx: at.x, wy: at.y, waypointUntil: 0, aim: h.ship.angle, thrust: false, cone: 600,
            nextThink: this.host.tick + Math.floor(rand() * temper.react), coastUntil: 0, side: rand() < 0.5 ? 1 : -1,
            turning: 0, hold: 0, dead: false, distractedUntil: 0, fireAt: Infinity, missileAt: Infinity, saving: false, missileSeen: undefined, rock: -1, rockUntil: 0, ace, clearBy: Infinity,
            last: { t: 0, worst: 0, soonest: Infinity, lapsed: false, mode: 'wander' },
        };
        h.ship.angle = wrapAngle(Math.floor(rand() * ANGLE_UNITS));
        this.recs.push(rec);
        this.stats.spawns++;
    }

    private freeName(): string {
        for (let i = 0; i < BOT_NAMES.length; i++) {
            const n = BOT_NAMES[(this.nameCursor + i) % BOT_NAMES.length];
            if (!this.names.has(n)) {
                this.nameCursor = (this.nameCursor + i + 1) % BOT_NAMES.length;
                this.names.add(n);
                return n;
            }
        }
        return `${BOT_NAMES[this.serial % BOT_NAMES.length]}${this.serial}`; // more bots than names
    }
    private readonly names = new Set<string>();
    private nameCursor = 0;

    /** Remove the bot that is farthest from every person, so the one that goes is the least likely to be missed. */
    private dropOne(): void {
        let worst = -1;
        let at = this.recs.length - 1;
        const spare = this.recs.some((r) => !r.ace); // aces go last: three are wanted while there are that many bots
        for (let i = 0; i < this.recs.length; i++) {
            if (spare && this.recs[i].ace) continue;
            const s = this.recs[i].h.ship;
            let near = Infinity;
            for (const p of this.host.people()) near = Math.min(near, dist2(p.ship.x - s.x, p.ship.y - s.y));
            if (near > worst) { worst = near; at = i; }
        }
        const [rec] = this.recs.splice(at, 1);
        this.names.delete(rec.name);
        this.host.removeBot(rec.h);
        this.stats.removed++;
    }

    // --- placement ---

    /**
     * A spot clear of rocks, at least PLACE_MIN from every person and, when it can, within
     * COMPANY_RANGE of one (chosen at random), so a new bot is out of sight but not far.
     */
    private place(t: number, rand: () => number): { x: number; y: number } {
        const people = [...this.host.people()];
        let best = { x: GAME_SIZE / 2, y: GAME_SIZE / 2 };
        let bestScore = -Infinity;
        for (let i = 0; i < 40; i++) {
            let x: number;
            let y: number;
            if (people.length && i < 32) {
                const p = people[Math.floor(rand() * people.length)].ship;
                const a = rand() * TAU;
                const r = PLACE_MIN + Math.sqrt(rand()) * (COMPANY_RANGE - PLACE_MIN);
                x = clamp(p.x + Math.cos(a) * r, WALL, GAME_SIZE - WALL);
                y = clamp(p.y + Math.sin(a) * r, WALL, GAME_SIZE - WALL);
            } else {
                x = WALL + rand() * (GAME_SIZE - 2 * WALL);
                y = WALL + rand() * (GAME_SIZE - 2 * WALL);
            }
            let nearest = Infinity;
            for (const p of people) nearest = Math.min(nearest, Math.sqrt(dist2(p.ship.x - x, p.ship.y - y)));
            const clearOfRocks = !this.rockWithin(t, x, y, SPAWN_CLEAR);
            if (nearest >= PLACE_MIN && clearOfRocks) return { x, y };
            // Nothing ideal yet: remember the least bad.
            const score = Math.min(nearest, PLACE_MIN) - (clearOfRocks ? 0 : 5000);
            if (score > bestScore) { bestScore = score; best = { x, y }; }
        }
        return best;
    }

    private rockWithin(t: number, x: number, y: number, r: number): boolean {
        this.found = false;
        asteroidsNear(this.host.index, t, x, y, r, this.onRock);
        return this.found;
    }

    private readonly onRock = (): void => {
        this.found = true;
    };

    // --- driving ---

    /** One bot's input for tick `t`. */
    private drive(rec: Rec<H>, t: number): InputBits {
        const s = rec.h.ship;
        if (!s.alive) {
            if (t < s.respawnTick) {
                rec.dead = true;
                return 0;
            }
            // Back on its tick, at a point of our own choosing: out of sight of everyone.
            this.host.respawn(rec.h, t, this.place(t, rec.rand));
            s.angle = wrapAngle(Math.floor(rec.rand() * ANGLE_UNITS));
            // A person's respawn tick is not flown (the ship is only put down), so neither is a bot's.
            this.reborn(rec, t);
            return 0;
        }
        if (rec.dead) this.reborn(rec, t);
        if (t >= rec.nextThink) {
            this.think(rec, t);
            rec.nextThink = t + rec.temper.react + (rec.rand() < 0.3 ? 1 : 0);
        }
        let bits: InputBits = 0;
        const err = angleDelta(rec.aim, s.angle);
        const turn = err > TURN_PER_TICK / 2 ? 1 : err < -TURN_PER_TICK / 2 ? -1 : 0;
        if (turn !== 0) {
            // A fresh turn may be held a tick or three too long: the overshoot of a thumb on a key.
            if (rec.turning !== turn) rec.hold = Math.floor(rec.rand() * (rec.temper.overshoot + 1));
            rec.turning = turn;
            bits |= turn > 0 ? INPUT_RIGHT : INPUT_LEFT;
        } else if (rec.turning !== 0 && rec.hold > 0) {
            rec.hold--;
            bits |= rec.turning > 0 ? INPUT_RIGHT : INPUT_LEFT;
        } else {
            rec.turning = 0;
        }
        if (rec.thrust && t >= rec.coastUntil && Math.abs(err) < rec.cone) bits |= INPUT_THRUST;
        return bits | this.fire(rec, t);
    }

    /**
     * Fire once it has a ship locked (#111: the lock is the charge), but not at once: a person sees the
     * lock close, then presses. The wait is rolled each time from its temper, its reaction time and a
     * share more for a calm bot (about 0.2 to 1.2 s), and for the laser BOT_FIRE_PAUSE more; it
     * holds the key until the shot goes. With the launcher, on a ship, it holds the lock for the
     * missile instead, since whichever fires uses the lock up (else the laser would always go first).
     * An ace (#107) does that only against a bubble that is up when the lock closes (it stops a bolt, not
     * a missile), and never launches into a rock on the line, which bursts the missile.
     */
    private fire(rec: Rec<H>, t: number): InputBits {
        // The missile (#79) the same way, on a wait of its own, so the two don't always go together.
        let bits: InputBits = 0;
        if (!this.host.canFireMissile?.(rec.h, t)) rec.missileAt = Infinity;
        else {
            if (rec.missileAt === Infinity) rec.missileAt = t + this.fireWait(rec);
            // An ace launches only when it chose the missile (a bubble up when the lock closed) and no rock is in the way: the missile bursts on a rock.
            if (t >= rec.missileAt && (!rec.ace || (rec.saving && !this.lineBlocked(rec, t)))) bits |= INPUT_FIRE_MISSILE;
        }
        if (!this.host.canFire?.(rec.h, t, rec.temper.forager)) {
            rec.fireAt = Infinity;
            rec.saving = false;
            return bits;
        }
        if (rec.fireAt === Infinity) {
            if (rec.ace) {
                // The laser the moment the lock closes (2 s), unless the target's bubble is up, which stops a bolt but not a missile: then,
                // with a missile, it holds for the 3 s one. Either waits up to ACE.clearWait for a line with no rock in it, and then
                // fires the laser anyway.
                const to = this.host.lockedShip?.(rec.h);
                rec.fireAt = t + ACE.fireWait;
                rec.clearBy = t + ACE.clearWait;
                rec.saving = rec.h.ship.missile && !!to && bubbleUp(to.ship, t) && !!this.host.canFire?.(rec.h, t, false);
            } else {
                rec.fireAt = t + BOT_FIRE_PAUSE + this.fireWait(rec);
                rec.saving = rec.h.ship.missile && !!this.host.canFire?.(rec.h, t, false);
            }
        }
        if (t < rec.fireAt) return bits;
        if (rec.ace) {
            // Past the wait (a rock still in the way, or the missile still not away) it fires the laser anyway.
            if (t < rec.clearBy && (rec.saving || this.lineBlocked(rec, t))) return bits;
        } else if (rec.saving) return bits;
        return bits | INPUT_FIRE_LASER;
    }

    private readonly inTheWay: number[] = [];

    /** Whether a rock is in the way of a bolt from this ship to the ship its lock is on, as the roll will count them. */
    private lineBlocked(rec: Rec<H>, t: number): boolean {
        const to = this.host.lockedShip?.(rec.h);
        if (!to) return false;
        const s = rec.h.ship;
        return rocksInTheWay(this.host.index, t, s.x, s.y, to.ship.x, to.ship.y, this.inTheWay) > 0;
    }

    private fireWait(rec: Rec<H>): number {
        const tp = rec.temper;
        return tp.react + Math.floor(rec.rand() * tp.react * 2 * (1.2 - tp.aggression));
    }

    /** It has just come back from the dead: a new fight, a new road. */
    private reborn(rec: Rec<H>, t: number): void {
        rec.dead = false;
        rec.mode = 'wander';
        rec.target = undefined;
        rec.calmUntil = t + 60 + Math.floor(rec.rand() * 120);
        rec.waypointUntil = 0;
        rec.rock = -1;
        rec.turning = 0;
        rec.nextThink = t;
    }

    /** Decide where to point and whether to thrust, until the next think. */
    private think(rec: Rec<H>, t: number): void {
        this.stats.thinks++;
        const s = rec.h.ship;
        const tp = rec.temper;

        // What would it like to do, ignoring rocks?
        let aim = s.angle;
        let thrust = false;
        let cone = 600;
        let missile = this.host.missileChasing?.(rec.h);
        if (missile && rec.missileSeen?.id !== missile.id) {
            rec.missileSeen = { id: missile.id, at: missile.born + (rec.ace ? ACE.missileNotice : MISSILE_NOTICE_TICKS + Math.floor(rec.rand() * MISSILE_NOTICE_SPREAD)) };
        }
        if (missile && t < rec.missileSeen!.at) missile = undefined;
        let locker = missile ? undefined : this.host.lockedBy?.(rec.h);
        // An ace locked by the very ship it is hunting fights it out, nose on: its own lock is closing too.
        if (rec.ace && locker && locker === rec.target) locker = undefined;
        if (missile) {
            // A missile is chasing it: run, behind a rock if one is near enough, else flat out away.
            aim = this.flee(rec, t, missile);
            thrust = true;
            cone = 1100;
            this.stats.flights++;
        } else if (locker) {
            // Someone has a lock on it: get out of their arc, hard, and put the fight second.
            aim = this.breakLock(rec, locker).aim;
            thrust = true;
            cone = 1100;
            this.stats.lockBreaks++;
        } else {
            if (rec.mode === 'engage' && !this.stillFighting(rec, t)) {
                rec.mode = 'wander';
                rec.target = undefined;
                rec.calmUntil = t + (rec.ace ? ACE.calmTicks : Math.floor((2 + 8 * rec.rand()) * TICK_RATE * (1.6 - tp.aggression)));
            }
            if (rec.mode === 'wander' && t >= rec.calmUntil) this.pickFight(rec, t);
            const r = rec.mode === 'engage' && rec.target ? this.engage(rec, t) : this.wander(rec, t);
            aim = r.aim;
            thrust = r.thrust;
        }
        aim += (rec.rand() * 2 - 1) * tp.wobble;

        // Then the rocks, which come first: if the way it means to go will pass too close to one,
        // go the nearest way that won't, and put its back into it.
        this.sx = s.x;
        this.sy = s.y;
        this.horizon = tp.horizon;
        this.margin = tp.margin;
        this.nr = 0;
        if (t >= rec.distractedUntil && rec.rand() < tp.lapse) {
            rec.distractedUntil = t + 20 + Math.floor(rec.rand() * 40);
            this.stats.lapses++;
        }
        const lapsed = t < rec.distractedUntil;
        let evading = false;
        if (!lapsed) {
            asteroidsNear(this.host.index, t, s.x, s.y, SCAN_RADIUS, this.visit);
            if (this.nr > 0) {
                const intentClear = this.clearance(s, aim, thrust, cone);
                if (intentClear < 0) {
                    evading = true;
                    this.stats.dodges++;
                    cone = 900;
                    aim = this.plan(rec, aim, cone);
                    thrust = true;
                    rec.coastUntil = 0; // no time to hesitate
                }
            }
        }
        rec.last = { t, worst: evading ? 1 : 0, soonest: 0, lapsed, mode: rec.mode };
        rec.aim = wrapAngle(Math.round(aim));
        rec.thrust = thrust;
        rec.cone = cone;
        if (thrust && !evading && rec.rand() < 0.02 + 0.05 * (1 - tp.aggression)) {
            // A moment's hesitation.
            rec.coastUntil = t + 10 + Math.floor(rec.rand() * 40);
        }
    }

    /** Collect one rock near the ship, with the room it needs. */
    private readonly visit = (i: number, x: number, y: number): void => {
        if (this.nr >= MAX_ROCKS) return;
        const f = this.field;
        const k = this.nr++;
        this.rx[k] = x - this.sx;
        this.ry[k] = y - this.sy;
        this.rvx[k] = f.vx[i];
        this.rvy[k] = f.vy[i];
        this.rr[k] = SHIP_RADIUS + f.radius[i] + this.margin;
    };

    /**
     * Fly the ship in your head: from now, under its own physics (turn at its turn rate toward
     * `aim`, thrust when within `cone` of it and `thrusting`, drag), for the planning horizon,
     * with the collected rocks flying straight. Returns the least room, over all ticks and
     * rocks, between the ship and the margin it wants (negative: it would pass too close).
     */
    private clearance(s: ShipState, aim: number, thrusting: boolean, cone: number): number {
        let vx = s.vx;
        let vy = s.vy;
        let angle = s.angle;
        let px = 0;
        let py = 0;
        let least = Infinity;
        const target = wrapAngle(Math.round(aim));
        for (let tau = 1; tau <= this.horizon; tau++) {
            const err = angleDelta(target, angle);
            if (err > TURN_PER_TICK / 2) angle = wrapAngle(angle + TURN_PER_TICK);
            else if (err < -TURN_PER_TICK / 2) angle = wrapAngle(angle - TURN_PER_TICK);
            let tx = 0;
            let ty = 0;
            if (thrusting && Math.abs(angleDelta(target, angle)) < cone) {
                const a = angle / UNITS_PER_RAD;
                tx = THRUST * Math.cos(a);
                ty = THRUST * Math.sin(a);
            }
            vx += (tx - vx * DRAG) / TICK_RATE;
            vy += (ty - vy * DRAG) / TICK_RATE;
            px += vx;
            py += vy;
            for (let k = 0; k < this.nr; k++) {
                const dx = this.rx[k] + this.rvx[k] * tau - px;
                const dy = this.ry[k] + this.rvy[k] * tau - py;
                const room = Math.sqrt(dx * dx + dy * dy) - this.rr[k];
                if (room < least) least = room;
            }
        }
        return least;
    }

    /** The heading nearest `want` that clears every rock (or, if none does, the one that clears them best). */
    private plan(rec: Rec<H>, want: number, cone: number): number {
        const s = rec.h.ship;
        let best = want;
        let bestRoom = -Infinity;
        const steps = ANGLE_UNITS / PLAN_STEP;
        for (let n = 1; n <= steps / 2; n++) {
            for (let sign = 1; sign >= -1; sign -= 2) {
                const a = want + sign * rec.side * n * PLAN_STEP;
                const room = this.clearance(s, a, true, cone);
                if (room >= 0) return a;
                if (room > bestRoom) { bestRoom = room; best = a; }
            }
        }
        return best;
    }

    // --- what it wants to do ---

    private stillFighting(rec: Rec<H>, t: number): boolean {
        const tg = rec.target;
        if (!tg || !tg.ship.alive || t >= rec.until || !this.host.has(tg)) return false;
        const s = rec.h.ship;
        return dist2(tg.ship.x - s.x, tg.ship.y - s.y) < sq(this.engageRadius(rec) * 1.5);
    }

    /** How near a ship must be before this bot takes an interest: a hunter sees the whole screen, the rest only what comes close. */
    private engageRadius(rec: Rec<H>): number {
        return rec.ace ? ACE.reach : rec.temper.hunter ? 1000 : 320 + 320 * rec.temper.aggression;
    }

    /** Pick the nearest ship in reach to fight, if it feels like it. */
    private pickFight(rec: Rec<H>, t: number): void {
        if (!rec.ace && rec.rand() > (rec.temper.hunter ? 0.9 : FIGHT_CHANCE_BASE + FIGHT_CHANCE_AGGRESSION * rec.temper.aggression)) return;
        const s = rec.h.ship;
        const reach = this.engageRadius(rec);
        const near = this.host.shipsNear(s.x, s.y, reach, this.near);
        let best: BotShip | undefined;
        let bestD = Infinity;
        for (const o of near) {
            if (o.ship === s || !o.ship.alive || !this.host.has(o) || (rec.ace && (this.huntedByAnother(rec, o) || this.isAceShip(o)))) continue;
            const d = dist2(o.ship.x - s.x, o.ship.y - s.y);
            if (d < bestD) { bestD = d; best = o; }
        }
        if (!best) return;
        rec.mode = 'engage';
        rec.target = best;
        rec.until = t + (rec.ace ? ACE.fightTicks : Math.floor((4 + 12 * rec.rand()) * TICK_RATE * (rec.temper.hunter ? 1.4 : 0.5 + rec.temper.aggression)));
        rec.side = rec.rand() < 0.5 ? 1 : -1;
        this.stats.fights++;
    }

    private isAceShip(ship: BotShip): boolean {
        for (const r of this.recs) if (r.h === ship) return r.ace;
        return false;
    }

    /** Whether another ace is after `ship` now: no two aces hunt the same ship at once. */
    private huntedByAnother(rec: Rec<H>, ship: BotShip): boolean {
        for (const r of this.recs) if (r !== rec && r.ace && r.mode === 'engage' && r.target === ship) return true;
        return false;
    }

    /** Close in until the target is in the front arc at a fighting distance, then hold it there, circling past when too near. */
    private engage(rec: Rec<H>, _t: number): { aim: number; thrust: boolean } {
        const s = rec.h.ship;
        const o = rec.target!.ship;
        const dx = o.x - s.x;
        const dy = o.y - s.y;
        const d = Math.sqrt(dx * dx + dy * dy);
        const preferred = 260 + 240 * (1 - rec.temper.aggression);
        // Lead the target by the time it takes to get there, within reason.
        const lead = Math.min(25, d / TOP_SPEED) * 0.6;
        const ax = dx + (o.vx - s.vx * 0.3) * lead;
        const ay = dy + (o.vy - s.vy * 0.3) * lead;
        const bearing = vecAngle(ax, ay);
        if (d > preferred * 1.5) return { aim: bearing, thrust: true };
        if (d > preferred * 0.55) {
            // In range: hold the target in front, thrust only if it is getting away.
            const closing = (dx * (s.vx - o.vx) + dy * (s.vy - o.vy)) / (d || 1);
            return { aim: bearing, thrust: closing < 3 };
        }
        // Too close: fly on past it and round.
        return { aim: bearing + rec.side * QUARTER_TURN * 0.8, thrust: true };
    }

    /**
     * Run from a missile at `m`: to the far side of the nearest small rock that is nearer than the
     * missile and lies within FLEE_ROCK_RANGE, so the missile's line to us goes through it; with none,
     * straight away from it (a ship's top speed beats a missile's). The rock check that follows in
     * `think` keeps it from flying into the rock itself.
     */
    private flee(rec: Rec<H>, t: number, m: { x: number; y: number }): number {
        const s = rec.h.ship;
        this.fleeFrom = m;
        this.fleeBest = -1;
        this.fleeBestD = Infinity;
        this.sx = s.x;
        this.sy = s.y;
        asteroidsNear(this.host.index, t, s.x, s.y, FLEE_ROCK_RANGE, this.visitShelter);
        if (this.fleeBest >= 0) {
            // From the missile through the rock, and out past it by its radius and some.
            const dx = this.shelterX - m.x;
            const dy = this.shelterY - m.y;
            const d = Math.sqrt(dx * dx + dy * dy) || 1;
            const out = this.shelterR + SHIP_RADIUS + 50;
            this.stats.shelters++;
            return vecAngle(this.shelterX + (dx / d) * out - s.x, this.shelterY + (dy / d) * out - s.y);
        }
        return vecAngle(s.x - m.x, s.y - m.y);
    }

    private fleeFrom: { x: number; y: number } = { x: 0, y: 0 };
    private fleeBest = -1;
    private fleeBestD = Infinity;
    private shelterX = 0;
    private shelterY = 0;
    private shelterR = 0;
    private readonly visitShelter = (i: number, x: number, y: number): void => {
        const m = this.fleeFrom;
        const d = Math.sqrt(dist2(x - this.sx, y - this.sy));
        // Nearer to us than the missile is, and not between us and it (that is flying into it).
        const toMissile = Math.sqrt(dist2(m.x - this.sx, m.y - this.sy));
        const ahead = (x - this.sx) * (m.x - this.sx) + (y - this.sy) * (m.y - this.sy) > 0;
        if (d >= toMissile || ahead || d >= this.fleeBestD) return;
        this.fleeBest = i;
        this.fleeBestD = d;
        this.shelterX = x;
        this.shelterY = y;
        this.shelterR = this.field.radius[i];
    };

    /**
     * Get out of `locker`'s arc: fly across the line between us, on the side we are already
     * off to, so the angle from their nose grows as fast as the ship can turn and thrust.
     */
    private breakLock(rec: Rec<H>, locker: BotShip): { aim: number } {
        const s = rec.h.ship;
        const o = locker.ship;
        const away = vecAngle(s.x - o.x, s.y - o.y);
        const off = angleDelta(wrapAngle(Math.round(away)), o.angle);
        return { aim: away + (off >= 0 ? 1 : -1) * QUARTER_TURN };
    }

    /** Head for a point near some person, or somewhere near where it is; dawdle on the way. */
    private wander(rec: Rec<H>, t: number): { aim: number; thrust: boolean } {
        const s = rec.h.ship;
        const found = this.forage(rec, t);
        if (found) return found;
        const dx = rec.wx - s.x;
        const dy = rec.wy - s.y;
        if (t >= rec.waypointUntil || dx * dx + dy * dy < sq(350)) this.pickWaypoint(rec, t);
        const ax = rec.wx - s.x;
        const ay = rec.wy - s.y;
        const speed = Math.sqrt(s.vx * s.vx + s.vy * s.vy);
        // Hold to its own cruising speed, but always thrust to get going.
        return { aim: vecAngle(ax, ay), thrust: speed < rec.temper.cruise * TOP_SPEED };
    }

    /**
     * A drop in sight is worth a detour to every bot; a special rock, to a forager. Returns where to
     * point and whether to thrust, or undefined to wander as usual.
     */
    private forage(rec: Rec<H>, t: number): { aim: number; thrust: boolean } | undefined {
        const s = rec.h.ship;
        const drops = this.host.drops?.();
        if (drops && drops.length > 0) {
            let best = -1;
            let bd = sq(DROP_SIGHT);
            for (let i = 0; i < drops.length; i++) {
                const d = drops[i];
                if (d.expiryTick <= t + 30) continue; // it would be gone before we arrive
                const d2 = dist2(d.x - s.x, d.y - s.y);
                if (d2 < bd) { bd = d2; best = i; }
            }
            if (best >= 0) {
                this.stats.drops++;
                return { aim: vecAngle(drops[best].x - s.x, drops[best].y - s.y), thrust: true };
            }
        }
        if (!rec.temper.forager) return undefined;
        const field = this.host.index.field;
        if (rec.rock >= 0 && (t >= rec.rockUntil || !this.worthShooting(rec.rock, t, s))) rec.rock = -1;
        if (rec.rock < 0) {
            this.bestRock = -1;
            this.bestRockD = sq(ROCK_SIGHT);
            this.sx = s.x;
            this.sy = s.y;
            asteroidsNear(this.host.index, t, s.x, s.y, ROCK_SIGHT, this.visitSpecial);
            if (this.bestRock < 0) return undefined;
            rec.rock = this.bestRock;
            rec.rockUntil = t + FORAGE_TICKS;
            this.stats.stalks++;
        }
        asteroidAt(field, rec.rock, t, this.at);
        const dx = this.at.x - s.x;
        const dy = this.at.y - s.y;
        // Close in to lock range and coast there, nose on the rock.
        return { aim: vecAngle(dx, dy), thrust: dist2(dx, dy) > sq(STAND_OFF) };
    }

    /** Whether rock `i` is still there to shoot at `t` and a ship can reach it: inside the walls with room to fly. */
    private worthShooting(i: number, t: number, s: ShipState): boolean {
        if (rockTaken(this.host.index.field, i, t)) return false;
        asteroidAt(this.host.index.field, i, t, this.at);
        return this.at.x > WALL / 2 && this.at.x < GAME_SIZE - WALL / 2 && this.at.y > WALL / 2 && this.at.y < GAME_SIZE - WALL / 2
            && dist2(this.at.x - s.x, this.at.y - s.y) < sq(ROCK_SIGHT * 1.5);
    }

    private bestRock = -1;
    private bestRockD = 0;
    private readonly at = { x: 0, y: 0 };

    private readonly visitSpecial = (i: number, x: number, y: number): void => {
        if (!isSpecial(i) || !insideWalls(x, y) || x < WALL / 2 || x > GAME_SIZE - WALL / 2 || y < WALL / 2 || y > GAME_SIZE - WALL / 2) return;
        const d = dist2(x - this.sx, y - this.sy);
        if (d < this.bestRockD || (d === this.bestRockD && i < this.bestRock)) {
            this.bestRockD = d;
            this.bestRock = i;
        }
    };

    private pickWaypoint(rec: Rec<H>, t: number): void {
        const s = rec.h.ship;
        const people = [...this.host.people()];
        let nearest = Infinity;
        for (const p of people) nearest = Math.min(nearest, dist2(p.ship.x - s.x, p.ship.y - s.y));
        // Far from every person, or by chance: go and be where somebody is. Near one: potter about.
        const company = people.length > 0 && nearest > sq(COMPANY_RANGE);
        let x: number;
        let y: number;
        const prey = rec.ace ? this.nearestUnhunted(rec, people) : undefined;
        if (prey) {
            // An ace waits near a person it can hunt, close enough to see them when it next looks for a fight.
            const a = rec.rand() * TAU;
            const r = ACE.stationMin + rec.rand() * (ACE.stationMax - ACE.stationMin);
            x = prey.ship.x + Math.cos(a) * r;
            y = prey.ship.y + Math.sin(a) * r;
        } else if (company) {
            const p = people[Math.floor(rec.rand() * people.length)].ship;
            const a = rec.rand() * TAU;
            const r = PLACE_MIN + Math.sqrt(rec.rand()) * (COMPANY_RANGE - PLACE_MIN);
            x = p.x + Math.cos(a) * r;
            y = p.y + Math.sin(a) * r;
        } else {
            const a = rec.rand() * TAU;
            const r = 600 + rec.rand() * 1400;
            x = s.x + Math.cos(a) * r;
            y = s.y + Math.sin(a) * r;
        }
        rec.wx = clamp(x, WALL, GAME_SIZE - WALL);
        rec.wy = clamp(y, WALL, GAME_SIZE - WALL);
        rec.waypointUntil = t + Math.floor((6 + 12 * rec.rand()) * TICK_RATE * (prey ? 0.25 : 1));
    }

    /** The person nearest this ace that no other ace is hunting, if any. */
    private nearestUnhunted(rec: Rec<H>, people: BotShip[]): BotShip | undefined {
        const s = rec.h.ship;
        let best: BotShip | undefined;
        let bd = Infinity;
        for (const p of people) {
            if (!p.ship.alive || this.huntedByAnother(rec, p)) continue;
            const d = dist2(p.ship.x - s.x, p.ship.y - s.y);
            if (d < bd) { bd = d; best = p; }
        }
        return best;
    }
}

function sq(v: number): number {
    return v * v;
}

function dist2(dx: number, dy: number): number {
    return dx * dx + dy * dy;
}

function clamp(v: number, lo: number, hi: number): number {
    return v < lo ? lo : v > hi ? hi : v;
}

/** The binary angle of a vector (0 along +x, clockwise on screen), as a float. */
function vecAngle(x: number, y: number): number {
    return Math.atan2(y, x) * UNITS_PER_RAD;
}

/** Angle units a thing is off the nose by: for the scripts that measure how often a ship is held in the arc. */
export function inFrontArc(from: ShipState, x: number, y: number): boolean {
    return Math.abs(angleDelta(wrapAngle(Math.round(vecAngle(x - from.x, y - from.y))), from.angle)) <= ARC_UNITS;
}

export { HALF_TURN, VIEW_RADIUS };
