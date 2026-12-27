import fs from 'node:fs';
import { dirname, resolve } from 'node:path';
import pino, { DestinationStream, Level, LevelWithSilent, LoggerOptions, StreamEntry } from 'pino';
import pretty from 'pino-pretty';

type LogMethod = (message: unknown, ...metadata: unknown[]) => void;

export interface Logger {
    debug: LogMethod;
    info: LogMethod;
    warn: LogMethod;
    error: LogMethod;
    isLevelEnabled(level: Level): boolean;
}

function resolveLevel(raw: string): LevelWithSilent {
    const level = raw.toLowerCase();
    // Accept the former Winston names as well as Pino's native levels.
    if (level === 'silly') return 'trace';
    // Winston places these between info and debug. For our four methods they
    // enable info/warn/error, but must not accidentally enable debug.
    if (level === 'verbose' || level === 'http') return 'info';
    if (['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'].includes(level)) {
        return level as LevelWithSilent;
    }
    return 'info';
}

// SQL and event metadata can contain nested Errors. Preserve their otherwise
// non-enumerable message/stack, without mutating the caller's objects. Leave
// native values (Date, Buffer, etc.) to Pino's JSON serialization.
function serializeErrors(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
    if (value instanceof Error) return pino.stdSerializers.err(value);
    if (!value || typeof value !== 'object') return value;
    if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) return value;
    if (seen.has(value)) return seen.get(value);
    const result = Array.isArray(value) ? [] : {};
    seen.set(value, result);
    for (const [key, entry] of Object.entries(value)) {
        Object.defineProperty(result, key, {
            value: serializeErrors(entry, seen), enumerable: true, configurable: true, writable: true
        });
    }
    return result;
}

// The error file duplicates records that already go to stdout, so losing it must
// never reach the caller: a throw here would escape logger.error inside catch
// blocks and replace the error being handled. pino.destination is not used
// because it throws on a failed open and queues unwritten records in memory.
// Writes stay synchronous so CLI paths that call process.exit() keep them.
function bestEffortFile(path: string, onFirstFailure: (error: unknown) => void): DestinationStream {
    const file = resolve(path);
    let fd: number | undefined;
    let endsMidLine = false;
    let warned = false;

    // Without O_NONBLOCK a pipe that nobody reads stops the process here.
    const open = (): number => {
        fs.mkdirSync(dirname(file), { recursive: true });
        const { O_WRONLY, O_APPEND, O_CREAT, O_NONBLOCK = 0 } = fs.constants;
        const opened = fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NONBLOCK, 0o666);
        endsMidLine = lacksFinalNewline(file, opened);

        return opened;
    };

    const attempt = (action: (fd: number) => void): void => {
        try {
            fd ??= open();
            action(fd);
        } catch (error) {
            // The next record opens the path again: the file can be back after a
            // rotation or a remount while the old descriptor keeps failing.
            if (fd !== undefined) {
                const failed = fd;
                fd = undefined;
                try { fs.closeSync(failed); } catch { /* the descriptor is gone either way */ }
            }
            if (warned) return;
            warned = true;
            onFirstFailure(error);
        }
    };

    // Report an unusable path at startup, not at the first error.
    attempt(() => {});

    return {
        // Every record tries again, so the file resumes once the cause is gone.
        write: line => attempt(opened => {
            const data = Buffer.from(endsMidLine ? '\n' + line : line);
            let offset = 0;
            while (offset < data.length) {
                offset += fs.writeSync(opened, data, offset);
            }
            endsMidLine = false;
        })
    };
}

// A record that a full disk or a killed process cut off has no newline.
function lacksFinalNewline(file: string, fd: number): boolean {
    const stats = fs.fstatSync(fd);
    if (!stats.isFile() || stats.size === 0) return false;
    let reader: number | undefined;
    try {
        reader = fs.openSync(file, 'r');
        const last = Buffer.alloc(1);
        return fs.readSync(reader, last, 0, 1, stats.size - 1) === 1 && last[0] !== 0x0a;
    } catch {
        // A file that can only be appended to: a blank line is the lesser harm.
        return true;
    } finally {
        if (reader !== undefined) fs.closeSync(reader);
    }
}

// Reads a value of an object that may throw, as a frozen Error or a getter can.
function readText(read: () => unknown): string | undefined {
    try {
        const value = read();
        return value === undefined ? undefined : String(value);
    } catch {
        return undefined;
    }
}

export function createLogger(options: {
    level?: string;
    production?: boolean;
    output?: DestinationStream;
    errorOutput?: DestinationStream;
    errorFile?: string;
} = {}): Logger {
    const production = options.production ?? process.env.NODE_ENV === 'production';
    const configuredLevel = resolveLevel(options.level ?? process.env.LOG_LEVEL ?? 'info');
    // Keep the production console's info floor, while respecting stricter
    // LOG_LEVEL values (warn/error/silent). No sink receives disabled debug.
    const level = production && pino.levels.values[configuredLevel] < pino.levels.values.info
        ? 'info' : configuredLevel;
    const output = options.output ?? (production ? process.stdout : pretty({
        sync: true,
        colorize: Boolean(process.stdout.isTTY),
        translateTime: 'SYS:standard'
    }));
    const format: LoggerOptions = {
        // Log tools detect a level by its word. Multistream routes on the
        // numeric level it gets in memory, not on this field.
        formatters: { level: label => ({ level: label }) },
        serializers: { metadata: serializeErrors }
    };
    const streams: StreamEntry<LevelWithSilent>[] = [{ level, stream: output }];
    if (pino.levels.values.error >= pino.levels.values[level]) {
        const errorFile = options.errorFile ?? './logs/error.log';
        streams.push({
            level: 'error',
            stream: options.errorOutput ?? bestEffortFile(errorFile, err => {
                // A separate instance: it shows at LOG_LEVEL=error too and
                // cannot write back into the failing file.
                pino({ ...format, level: 'warn' }, output).warn(
                    { err }, `Cannot write ${resolve(errorFile)}, errors go to stdout only until it is writable`
                );
            })
        });
    }
    const base = pino({ ...format, level }, pino.multistream(streams));

    const write = (level: Level, first: unknown, metadata: unknown[]): void => {
        if (!base.isLevelEnabled(level)) return;
        const error = first instanceof Error ? first : metadata.find(value => value instanceof Error) as Error | undefined;
        try {
            const message = typeof first === 'string' ? first : first instanceof Error ? first.message : 'Log event';
            // The error is already written as `err`.
            const data = (typeof first === 'string' || first instanceof Error ? metadata : [first, ...metadata])
                .filter(value => value !== error || error === undefined);
            // Nest external metadata to prevent collisions with msg/level/time.
            base[level]({
                ...(error ? { err: error } : {}),
                ...(data.length ? { metadata: data.length === 1 ? data[0] : data } : {})
            }, message);
        } catch (failure) {
            // Callers log inside catch blocks, so a value that cannot be written
            // must not replace the error they handle.
            const text = typeof first === 'string' ? first : readText(() => error?.message);
            base[level]({
                ...(error ? { err: { message: readText(() => error.message), stack: readText(() => error.stack) } } : {}),
                log_failure: readText(() => failure)
            }, text ?? 'Log event');
        }
    };

    return {
        debug: (message, ...metadata) => write('debug', message, metadata),
        info: (message, ...metadata) => write('info', message, metadata),
        warn: (message, ...metadata) => write('warn', message, metadata),
        error: (message, ...metadata) => write('error', message, metadata),
        isLevelEnabled: level => base.isLevelEnabled(level)
    };
}

export default createLogger();
