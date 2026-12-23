// Runs `wrangler dev` and Vite together, and stops both (with everything they started)
// when either exits or this process is interrupted. Ports: WORKER_PORT (8787), CLIENT_PORT (5173).
import { spawn } from 'node:child_process';

const workerPort = process.env.WORKER_PORT ?? '8787';
const clientPort = process.env.CLIENT_PORT ?? '5173';
const env = { ...process.env, WORKER_PORT: workerPort };

const children = [
    ['worker', ['run', 'dev', '--workspace', 'worker', '--', '--port', workerPort]],
    ['client', ['run', 'dev', '--workspace', 'client', '--', '--port', clientPort, '--strictPort']],
].map(([name, args]) => {
    // Each child leads its own process group, so one signal reaches npm, wrangler and workerd.
    const child = spawn('npm', args, { stdio: 'inherit', env, detached: true });
    child.on('exit', (code, signal) => stop(`${name} exited (${signal ?? code})`, code ?? 1));
    return child;
});

let stopping = false;
function stop(why, code) {
    if (stopping) return;
    stopping = true;
    console.log(`[dev] ${why}; stopping`);
    for (const child of children) {
        try {
            process.kill(-child.pid, 'SIGTERM');
        } catch {
            // Already gone.
        }
    }
    // Anything that ignores SIGTERM gets SIGKILL.
    setTimeout(() => {
        for (const child of children) {
            try {
                process.kill(-child.pid, 'SIGKILL');
            } catch {
                // Already gone.
            }
        }
        process.exit(code);
    }, 2000).unref();
    Promise.all(children.map((c) => (c.exitCode !== null || c.signalCode !== null ? null : new Promise((r) => c.once('exit', r))))).then(() => process.exit(code));
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stop(signal, 0));
