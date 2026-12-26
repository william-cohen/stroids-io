/**
 * The HUD's colours (#98, "Quiet"): one soft green for what is yours, red for what can kill you,
 * and greys. One meaning each; nothing on screen outside these but the game's own art.
 * The how-to card's CSS (howto/howto.css) uses the same values.
 */
export const PALETTE = {
    /** Yours and good for you: your weapons and lock, the cone, ready, your bolts and missiles, drops, a special rock's glow and ring, YOU, KILL. */
    mine: 0x9ee6b4,
    /** What can kill you: a lock or a missile on you, a bolt at you, the edge glow, the death words. */
    danger: 0xff3b3b,
    /** Shields: the bubble, its hit flash and refill, a bolt it takes, the shield drop (the owner: "shields should be blue"). Nothing else. */
    shield: 0x5ab4ff,
    /** The score, a ready weapon's name, SHIELDED and SHIELD. */
    light: 0xe2e9e4,
    /** A weapon charging, and a shot that did nothing: MISS, BLOCKED, LOST. */
    mid: 0xaab6ae,
    /** Name tags, the top 3, a charging weapon's name, the hit chance while a press wouldn't fire. */
    dim: 0x8f9b94,
    /** Empty charge tracks, a weapon you don't own. */
    faint: 0x3c4741,
    /** Flashes (ready, a lock snapping), LAG, the death screen's ring. */
    white: 0xffffff,
    /** A special rock's body: its art tinted toward the green, under its glow. */
    specialTint: 0xd8f5e0,
} as const;
