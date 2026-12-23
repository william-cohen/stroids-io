import { DEFAULT_SERVER_PORT } from '@stroids/shared';
import { createGameServer } from './server';
import { consoleLogger } from './logger';

const DEFAULT_CORS_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

function readPort(raw: string | undefined): number {
    if (raw === undefined || raw === '') return DEFAULT_SERVER_PORT;
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid PORT: ${raw}`);
    return port;
}

const log = consoleLogger(process.env.LOG_LEVEL === 'debug');
const corsOrigin = process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(',').map((origin) => origin.trim()).filter(Boolean)
    : DEFAULT_CORS_ORIGINS;

const server = createGameServer({
    port: readPort(process.env.PORT),
    host: process.env.HOST || '0.0.0.0',
    corsOrigin,
    staticDir: process.env.STATIC_DIR || undefined,
    log,
});

const port = await server.listen();
log.info(`stroids server listening on port ${port}`);

let shuttingDown = false;
function shutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`${signal} received, shutting down`);
    // If something refuses to close, don't hang forever.
    setTimeout(() => process.exit(1), 5000).unref();
    server.close().then(
        () => process.exit(0),
        (err) => {
            log.error('error during shutdown', err);
            process.exit(1);
        },
    );
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
