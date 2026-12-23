export type Logger = Pick<Console, 'debug' | 'info' | 'warn' | 'error'>;

const noop = () => {};

export const silentLogger: Logger = { debug: noop, info: noop, warn: noop, error: noop };

/** Logs to the console; `debug` output is only shown when `debug` is true. */
export function consoleLogger(debug = false): Logger {
    return {
        debug: debug ? console.debug.bind(console) : noop,
        info: console.info.bind(console),
        warn: console.warn.bind(console),
        error: console.error.bind(console),
    };
}
