// Name tags and attackers' marks that go leave nothing behind in their containers (#80's review:
// a hidden Line kept its Pixi Texts, about 20 a minute, each with a texture).
import { expect, it } from 'vitest';
(globalThis as unknown as { document: unknown }).document ??= { createElement: () => ({ getContext: () => null }) };
import { Container } from 'pixi.js';
import { Tags } from './Board';
import { Threats } from './Threats';

const toScreen = (x: number, y: number) => ({ x: 640 + x, y: 360 + y });

it('tags: the container stays bounded over many ships coming and going', () => {
    const parent = new Container();
    const tags = new Tags(parent);
    const me = { x: 0, y: 0, alive: true };
    let most = 0;
    // 16 ships, half of them on screen each frame, a different half every 30 frames; new ids now and then.
    for (let f = 0; f < 6000; f++) {
        const ships = [];
        for (let k = 1; k <= 16; k++) {
            const id = k + 16 * Math.floor(f / 600), on = (k + Math.floor(f / 30)) % 2 === 0;
            ships.push({ id, name: `[bot] B${id}`, x: on ? k * 30 - 240 : 5000, y: 0, bubble: false });
        }
        tags.draw(ships, me, undefined, new Set(), toScreen, 1280, 720);
        most = Math.max(most, parent.children.length);
    }
    // Two texts a tag ("[bot] " and the name), 8 tags on screen.
    expect(most).toBeLessThanOrEqual(16);
    expect(parent.children.length).toBeLessThanOrEqual(16);
});

it('threats: the container stays bounded over many attackers coming and going', () => {
    const world = new Container(), top = new Container();
    const th = new Threats(world, top);
    let first = -1;
    for (let f = 0; f < 3000; f++) {
        const id = 1 + Math.floor(f / 60); // a new attacker off screen every 2 s
        th.draw([{ id, name: `[bot] B${id}`, x: 3000, y: 0, progress: 0.5, locked: false, since: f }], false, { x: 640, y: 360 }, toScreen, f * 16, 1280, 720);
        if (f === 120) first = top.children.length + world.children.length;
    }
    expect(top.children.length + world.children.length).toBeLessThanOrEqual(first);
});
