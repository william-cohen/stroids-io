/**
 * The HUD's colours (#73, BC1): one meaning each. Nothing outside these is drawn by the HUD.
 */
export const PALETTE = {
    /** You: your weapons, your lock, the cone, FIRE, ready, your top-3 row, thrusters, drops but the shield. */
    green: 0x5dff8a,
    /** Score, the label of a ready weapon, other names in the top 3. */
    text: 0xe8f5ec,
    /** Your name, TOP 3, a charging weapon's label, ship name tags, the `[bot]` prefix. */
    dim: 0xa6bcae,
    /** Empty segment outlines, a weapon you don't own. */
    faint: 0x4a6454,
    /** Segments while a weapon charges (green once ready). */
    charge: 0xcfe0d4,
    /** The bubble and the shield drop, nothing else. */
    blue: 0x5ab4ff,
    /** Someone is locking you (building); the lag warning. */
    amber: 0xffb02e,
    /** Locked on you, a missile inbound, the death text: "this can kill you". */
    red: 0xff3b3b,
    /** Special rocks only: the body's tint and its glow. */
    violet: 0xe9a6ff,
    violetGlow: 0xd98bff,
    /** Lag, the death-wait ring, the white flash on the ready pop and the lock snap. */
    white: 0xffffff,
    /** A bolt's grey result (MISS, BLOCKED). */
    grey: 0xcfd6dc,
} as const;
