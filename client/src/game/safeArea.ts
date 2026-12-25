import { safe } from './hud/layout';

/**
 * The game runs under a phone's notch and home bar (the page is `viewport-fit=cover`), but
 * buttons must stay clear of them. Read the browser's safe-area insets (CSS px) into `safe`:
 * a hidden element padded by `env(safe-area-inset-*)` is the one way a script can measure them.
 * Call again after a resize or rotation. Where the browser has no insets they are all 0.
 */
export function readSafeArea(): void {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;top:0;left:0;'
        + 'padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';
    document.body.appendChild(probe);
    const cs = getComputedStyle(probe);
    const px = (v: string) => Math.max(0, Math.round(parseFloat(v) || 0));
    safe.top = px(cs.paddingTop);
    safe.right = px(cs.paddingRight);
    safe.bottom = px(cs.paddingBottom);
    safe.left = px(cs.paddingLeft);
    probe.remove();
}
