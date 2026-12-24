// Runs the shared determinism replay inside workerd and returns its hash.
import { lifeReplay, scriptedReplay } from '../../shared/test/scriptedReplay';

export default {
    fetch(): Response {
        return new Response(`${scriptedReplay(10_000)},${lifeReplay(10_000)}`, { headers: { 'x-runtime': navigator.userAgent } });
    },
};
