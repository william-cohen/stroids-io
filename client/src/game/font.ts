/** The HUD font (VT323, declared in index.css) and the HUD layout that depends on its sizes. */
export const FONT = 'VT323';

/** Text sizes in px. VT323 is small for its em, so these run larger than a usual UI font. */
export const SIZE = { name: 22, score: 22, ping: 22, leader: 27, leaderPhone: 22, enemy: 19 } as const;

/** Resolves once the font can be drawn, so Pixi text made after this never falls back. */
export const fontReady = (): Promise<unknown> => document.fonts.load(`16px "${FONT}"`).catch(() => undefined);

const ROW = SIZE.name + 8;
/** Phones get a second HUD row: the leader goes under name and score. */
const PHONE_WIDTH = 700;
export const TOP = 30;
export const SCORE_Y = TOP + ROW;
export const leaderY = (canvasWidth: number): number => (canvasWidth < PHONE_WIDTH ? TOP + 2 * ROW + 8 : TOP);
export const leaderSize = (canvasWidth: number): number => (canvasWidth < PHONE_WIDTH ? SIZE.leaderPhone : SIZE.leader);
