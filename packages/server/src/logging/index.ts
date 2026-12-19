import pino from "pino";

const DEFAULT_LEVEL =
  process.env.LOG_LEVEL || (process.env.NODE_ENV === "production" ? "info" : "debug");

// `bun test` sets NODE_ENV=test: pino-pretty runs on a worker thread, and
// Bun's test runner cannot construct one (thread-stream crashes on import).
const isDev = process.env.NODE_ENV !== "production" && process.env.NODE_ENV !== "test";

let traceFields: (() => object) | null = null;

/**
 * Where the tracer says which span is active. Read at log time, so it works
 * whether `configureLogging` or `configureTracing` ran first, and it never
 * builds a logger.
 */
export const setTraceLogFields = (source: (() => object) | null): void => {
  traceFields = source;
};

const withTraceFields = (options: pino.LoggerOptions): pino.LoggerOptions => ({
  ...options,
  mixin: (merge, level, log) => ({ ...traceFields?.(), ...options.mixin?.(merge, level, log) }),
});

const DEFAULT_OPTIONS: pino.LoggerOptions = {
  level: DEFAULT_LEVEL,
  ...(isDev
    ? {
        transport: {
          target: "pino-pretty",
          options: { colorize: true, translateTime: "HH:MM:ss", ignore: "pid,hostname" },
        },
      }
    : {}),
};

let _rootLogger: pino.Logger | null = null;
// A root getRootLogger built means a logger was asked for before configureLogging.
let rootIsDefault = false;

const IGNORED_WARNING =
  "custom logger ignored: a logger was created before configureLogging or Env.logger took effect, so the default logger stays in use; pass Env.logger to the process's first boot, or call configureLogging before it";

const isPinoInstance = (v: unknown): v is pino.Logger =>
  typeof v === "object" && v !== null && typeof (v as pino.Logger).info === "function";

const getRootLogger = (): pino.Logger => {
  if (!_rootLogger) {
    _rootLogger = pino(withTraceFields(DEFAULT_OPTIONS));
    rootIsDefault = true;
  }
  return _rootLogger;
};

/**
 * Inject a custom pino logger or options BEFORE the first `logger` call.
 * First call wins — subsequent calls are ignored. A call that comes after a
 * `logger` call already built the default root is ignored too, and warns
 * through that root.
 *
 * @example
 *   // Pass a pre-configured pino instance
 *   configureLogging(pino({ level: "trace", redact: ["req.headers.authorization"] }));
 *
 * @example
 *   // Pass pino options (no defaults applied — you own full config)
 *   configureLogging({ level: "trace", transport: { target: "pino/file", options: { destination: "/var/log/app.log" } } });
 */
export const configureLogging = (loggerOrOptions: pino.Logger | pino.LoggerOptions): void => {
  if (_rootLogger) {
    // first-write-wins
    if (rootIsDefault) logger("logging").warn(IGNORED_WARNING);
    return;
  }

  if (isPinoInstance(loggerOrOptions)) {
    _rootLogger = loggerOrOptions;
  } else {
    _rootLogger = pino(withTraceFields(loggerOrOptions));
  }
};

const loggers = new Map<string, pino.Logger>();

/**
 * Returns (or creates) a pino logger for the given component name.
 * Use `logger.child({ ... })` to add per-instance context.
 */
export const logger = (name: string): pino.Logger => {
  const existing = loggers.get(name);
  if (existing) return existing;

  const logger = getRootLogger().child({ component: name });
  loggers.set(name, logger);
  return logger;
};

export type { Logger } from "pino";
