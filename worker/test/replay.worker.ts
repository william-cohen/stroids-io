// Runs the shared determinism replay inside workerd and returns its hash.
import { scriptedReplay } from '../../shared/test/scriptedReplay';

export default {
    fetch(): Response {
        return new Response(String(scriptedReplay(10_000)), { headers: { 'x-runtime': navigator.userAgent } });
    },
};
