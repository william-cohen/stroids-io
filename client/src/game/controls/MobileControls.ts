import { Container, Graphics, Rectangle } from 'pixi.js';
import Controls, { type ControlKey } from './Controls';
import { phoneButtons, type ButtonRect } from '../hud/layout';
import { PALETTE } from '../hud/palette';

type Button = 'laser' | 'missile' | 'left' | 'right' | 'thrust';
/** What each button holds. */
const KEY: Record<Button, ControlKey> = { laser: 'fire', missile: 'missile', left: 'left', right: 'right', thrust: 'thrust' };

/**
 * The phone's buttons (#73): LASER and MISSILE above `<` `>` and `^`, outline only over a 55%
 * black fill, so their text survives a rock drifting behind. A held button fills. What the weapon
 * buttons say (the charge line, READY) is drawn by the HUD on top of these (#98).
 */
class MobileControls extends Controls {
    private readonly root = new Container();
    private readonly pads = new Map<Button, { g: Graphics; down: boolean; rect: ButtonRect }>();

    constructor(width: number, height: number) {
        super();
        for (const b of ['laser', 'missile', 'left', 'right', 'thrust'] as Button[]) {
            const g = new Graphics();
            g.eventMode = 'static';
            const pad = { g, down: false, rect: { x: 0, y: 0, w: 0, h: 0 } };
            const press = (down: boolean) => {
                if (pad.down === down) return;
                pad.down = down;
                const key = KEY[b];
                // The weapons tap-hold as a key does (Controls.press): a quick tap still reaches the server.
                if (key === 'fire' || key === 'missile') this.press(key, down);
                else this.set(key, down);
                this.paint(b);
            };
            g.on('pointerdown', () => press(true));
            g.on('pointerup', () => press(false));
            g.on('pointerupoutside', () => press(false));
            this.pads.set(b, pad);
            this.root.addChild(g);
        }
        this.layout(width, height);
    }

    /** Place the buttons for a canvas of this size (CSS px). */
    layout(width: number, height: number): void {
        const rects = phoneButtons(width, height);
        for (const [b, pad] of this.pads) {
            pad.rect = rects[b];
            pad.g.hitArea = new Rectangle(pad.rect.x, pad.rect.y, pad.rect.w, pad.rect.h);
            this.paint(b);
        }
    }

    /** Every button up, drawn so (the name field has opened over a held thumb). */
    override releaseAll(): void {
        super.releaseAll();
        for (const [b, pad] of this.pads) {
            if (!pad.down) continue;
            pad.down = false;
            this.paint(b);
        }
    }

    /** Hidden while dead: there is nothing to press. */
    setVisible(v: boolean): void {
        this.root.visible = v;
    }

    private paint(b: Button): void {
        const pad = this.pads.get(b)!, { x, y, w, h } = pad.rect, g = pad.g;
        g.clear();
        g.rect(x, y, w, h).fill({ color: 0x000000, alpha: 0.55 });
        const weapon = b === 'laser' || b === 'missile';
        if (pad.down) g.rect(x, y, w, h).fill({ color: weapon ? PALETTE.mine : PALETTE.white, alpha: weapon ? 0.35 : 0.4 });
        if (weapon) return; // the HUD draws its outline and what it says
        g.rect(x + 0.75, y + 0.75, w - 1.5, h - 1.5).stroke({ width: 1.5, color: PALETTE.dim });
        const cx = x + w / 2, cy = y + h / 2;
        const pts = b === 'left' ? [cx + 7, cy - 14, cx - 7, cy, cx + 7, cy + 14]
            : b === 'right' ? [cx - 7, cy - 14, cx + 7, cy, cx - 7, cy + 14]
                : [cx - 16, cy + 8, cx, cy - 10, cx + 16, cy + 8];
        g.moveTo(pts[0], pts[1]).lineTo(pts[2], pts[3]).lineTo(pts[4], pts[5]).stroke({ width: 4, color: PALETTE.light });
    }

    insertInto(view: Container): void {
        view.addChild(this.root);
    }
}

export default MobileControls;
