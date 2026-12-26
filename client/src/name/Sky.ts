/**
 * The name screen's sky (#109): stars drifting slowly left in three depths, and a few dim rocks turning as they go, on
 * a plain 2D canvas, so it is up before the game's renderer is and costs it nothing. Dimmer than the card. Still
 * under `prefers-reduced-motion`. Returns what stops it.
 */
export function drift(canvas: HTMLCanvasElement): () => void {
    const ctx = canvas.getContext('2d');
    if (!ctx) return () => {};
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    let w = 0, h = 0;
    // Three depths: far ones are small, dim and slow.
    const stars = Array.from({ length: 130 }, (_, i) => {
        const depth = i % 3;
        return { x: Math.random(), y: Math.random(), r: 0.6 + depth * 0.4, a: 0.25 + depth * 0.2, v: 3 + depth * 5 };
    });
    const rocks = Array.from({ length: 5 }, (_, i) => {
        const r = 14 + Math.random() * 26, n = 9 + (i % 4);
        return {
            x: Math.random(), y: Math.random(), r, v: 7 + Math.random() * 7, spin: (Math.random() - 0.5) * 0.25, a: Math.random() * 6.28,
            // A lumpy outline: each corner a little nearer or farther than the radius.
            lumps: Array.from({ length: n }, () => 0.72 + Math.random() * 0.4),
        };
    });
    const size = () => {
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        w = window.innerWidth;
        h = window.innerHeight;
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    size();
    window.addEventListener('resize', size);

    const paint = (dt: number) => {
        ctx.clearRect(0, 0, w, h);
        for (const s of stars) {
            s.x -= (s.v * dt) / w;
            if (s.x < 0) s.x += 1;
            ctx.fillStyle = `rgba(226, 233, 228, ${s.a})`;
            ctx.fillRect(Math.round(s.x * w), Math.round(s.y * h), s.r * 2, s.r * 2);
        }
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = 'rgba(143, 155, 148, 0.45)';
        ctx.fillStyle = 'rgba(143, 155, 148, 0.07)';
        for (const k of rocks) {
            k.x -= (k.v * dt) / w;
            k.a += k.spin * dt;
            if (k.x * w < -k.r * 1.5) k.x += 1 + (k.r * 3) / w;
            ctx.beginPath();
            k.lumps.forEach((l, i) => {
                const t = k.a + (i / k.lumps.length) * Math.PI * 2;
                const px = k.x * w + Math.cos(t) * k.r * l, py = k.y * h + Math.sin(t) * k.r * l;
                if (i === 0) ctx.moveTo(px, py);
                else ctx.lineTo(px, py);
            });
            ctx.closePath();
            ctx.fill();
            ctx.stroke();
        }
    };
    paint(0);
    if (still) return () => window.removeEventListener('resize', size);

    let raf = 0, last = performance.now();
    const loop = (now: number) => {
        paint(Math.min(0.1, (now - last) / 1000));
        last = now;
        raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => {
        cancelAnimationFrame(raf);
        window.removeEventListener('resize', size);
    };
}
