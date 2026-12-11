import { canonicalSymbol } from './market-data.mjs';
import { normalizeTimeframe } from './provider.mjs';

export function validatePineSource(source) {
  if (typeof source !== 'string' || source.length > 65536)
    throw new Error('Pine Script source limit: 64 KiB');
  const declarations = source
    .replace(/\/\/[^\n]*/g, '')
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
  if (
    !/^\s*\/\/@version=[56]\s*$/m.test(source) ||
    !/\bindicator\s*\(/.test(declarations)
  )
    throw new Error(
      'Use a Pine Script v5/v6 indicator with //@version and indicator() declarations'
    );
  if (
    /\bstrategy\s*\(|\bimport\s|request\.(financial|economic|dividends|splits|earnings|currency_rate|seed|footprint)\s*\(/.test(
      declarations
    )
  )
    throw new Error(
      'Unsupported in this studio: strategies, imports, fundamental, footprint, seed or currency-rate data. Only Binance spot OHLCV is available.'
    );
}

/** Secondary series use bounded real exchange candles with explicit pre-roll. */
export function createSeriesGateway(
  provider,
  signal,
  { onWaitStart = () => {}, onWaitEnd = () => {} } = {}
) {
  const series = new Set();
  let outstanding = 0;
  return async (symbol, timeframe, range = {}) => {
    signal.throwIfAborted();
    const ticker = provider.getPineBars
      ? canonicalSymbol(symbol)
      : symbol.replace(/^binance:/i, '');
    if (!provider.getPineBars && !/^[A-Z0-9]{3,30}$/.test(ticker))
      throw new Error(
        'Only Binance spot pairs are supported by request.security'
      );
    const interval = normalizeTimeframe(timeframe);
    const units = {
      m: 60000,
      h: 3600000,
      d: 86400000,
      w: 604800000,
      M: 2678400000
    };
    const duration = Number(interval.slice(0, -1)) * units[interval.at(-1)];
    const to = Math.min(
      range.to ?? Date.now() + duration,
      Date.now() + duration
    );
    const key = `${ticker}:${interval}`;
    const historyRequest =
      range.to !== undefined ||
      range.from === undefined ||
      !series.has(key) ||
      to - range.from > 2 * duration;
    const warmup = historyRequest
      ? interval === '1w'
        ? 501
        : interval === '1d'
          ? 1001
          : 501
      : 0;
    const from =
      range.from === undefined
        ? to - duration * Math.min(5000, (range.limit ?? 1500) + warmup)
        : Math.max(0, range.from - duration * warmup);
    if (
      !Number.isFinite(from) ||
      !Number.isFinite(to) ||
      to <= from ||
      (to - from) / duration > 5000.01 ||
      (range.limit ?? 0) > 5000
    )
      throw new Error(
        'Pine secondary series limit: 5,000 candles including warm-up. Narrow the requested date range.'
      );
    series.add(key);
    if (series.size > 32 || outstanding >= 8)
      throw new Error(
        'Pine secondary data limit: 32 distinct series and eight concurrent requests per indicator'
      );
    outstanding++;
    onWaitStart();
    try {
      const bars = await (provider.getPineBars ?? provider.getBars).call(
        provider,
        ticker,
        timeframe,
        {
          from,
          to,
          limit: 5000,
          signal
        }
      );
      signal.throwIfAborted();
      if (bars.length > 5000)
        throw new Error('Pine secondary series limit: 5,000 candles');
      return bars;
    } finally {
      outstanding--;
      onWaitEnd();
    }
  };
}

/** Reuse the published worker and prevent lazy respawn after disposal. */
export function disposablePineWorker(PineWorkerEngine, workerSource) {
  let closed = false;
  const inert = {
    postMessage() {},
    addEventListener() {},
    removeEventListener() {},
    terminate() {}
  };
  const engine = new PineWorkerEngine({
    createWorker: () => {
      if (closed) return inert;
      const url = URL.createObjectURL(
        new Blob([workerSource], { type: 'text/javascript' })
      );
      const worker = new Worker(url);
      URL.revokeObjectURL(url);
      return worker;
    }
  });
  const terminate = engine.terminate.bind(engine);
  engine.terminate = () => {
    closed = true;
    terminate();
  };
  return engine;
}

export class LimitedPineEngine {
  constructor(
    createEngine,
    { timeoutMs = 15000, dataTimeoutMs = 45000, maxSessions = 8, provider } = {}
  ) {
    this.language = 'pine';
    this.capabilities = {
      streaming: true,
      visibleRange: true,
      inputs: true,
      props: true
    };
    this.createEngine = createEngine;
    this.timeoutMs = timeoutMs;
    this.dataTimeoutMs = dataTimeoutMs;
    this.maxSessions = maxSessions;
    this.provider = provider;
    this.instances = new Map();
  }

  async prepare(source, id) {
    validatePineSource(source);
    this.release(id);
    if (this.instances.size >= this.maxSessions)
      throw new Error(
        `At most ${this.maxSessions} Pine indicators may run simultaneously`
      );
    const instance = {
      engine: this.createEngine(),
      controller: new AbortController(),
      closed: false
    };
    this.instances.set(id, instance);
    let timer;
    try {
      return await Promise.race([
        instance.engine.prepare(source, id),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            this.release(id, instance);
            reject(new Error('Pine compilation exceeded the time limit'));
          }, this.timeoutMs);
        })
      ]);
    } finally {
      clearTimeout(timer);
      // PreparedScript is serialized by the official worker protocol. Hidden
      // or merely inspected declarations do not retain a running worker.
      this.release(id, instance);
    }
  }

  execute(request, handlers) {
    const id = request.prepared.token.instanceId;
    this.release(id);
    if (this.instances.size >= this.maxSessions)
      throw new Error('Pine indicator limit reached (eight)');
    const instance = {
      engine: this.createEngine(),
      controller: new AbortController(),
      closed: false
    };
    this.instances.set(id, instance);
    let timer;
    let cycleTimer;
    let waiting = 0;
    let remaining = this.timeoutMs;
    let armedAt = 0;
    const active = () =>
      !instance.closed && this.instances.get(id) === instance;
    const disarm = () => {
      clearTimeout(timer);
      clearTimeout(cycleTimer);
      timer = cycleTimer = undefined;
      remaining = this.timeoutMs;
    };
    const fail = (error) => {
      if (!active()) return;
      this.release(id, instance);
      handlers.onError?.(error);
    };
    const arm = () => {
      if (!active()) return;
      if (!cycleTimer)
        cycleTimer = setTimeout(
          () =>
            fail(
              new Error(
                'Pine data/execution time limit exceeded; worker terminated'
              )
            ),
          this.dataTimeoutMs + this.timeoutMs
        );
      if (timer || waiting) return;
      armedAt = Date.now();
      timer = setTimeout(
        () =>
          fail(
            new Error(
              'Pine execution exceeded the time limit; worker terminated. Remove this indicator to recover.'
            )
          ),
        Math.max(1, remaining)
      );
    };
    const onWaitStart = () => {
      waiting++;
      if (timer) {
        remaining -= Date.now() - armedAt;
        clearTimeout(timer);
        timer = undefined;
      }
      arm();
    };
    const onWaitEnd = () => {
      waiting = Math.max(0, waiting - 1);
      arm();
    };
    instance.stop = disarm;
    if (request.bars.length > 5000) {
      fail(new Error('Pine chart history limit: 5,000 candles'));
      throw new Error('Pine chart history limit: 5,000 candles');
    }
    if (request.historyState !== 'backfill') arm();
    let session;
    try {
      session = instance.engine.execute(
        {
          ...request,
          ...(this.provider
            ? {
                fetchSeries: createSeriesGateway(
                  this.provider,
                  instance.controller.signal,
                  { onWaitStart, onWaitEnd }
                )
              }
            : {})
        },
        {
          ...handlers,
          onModel: (model) => {
            if (active()) {
              disarm();
              handlers.onModel(model);
            }
          },
          onDone: () => {
            if (active()) {
              disarm();
              handlers.onDone?.();
            }
          },
          onError: fail
        }
      );
    } catch (error) {
      this.release(id, instance);
      throw error;
    }
    instance.stop = () => {
      disarm();
      session.stop();
    };
    return {
      stop: () => this.release(id, instance),
      update: (...args) => {
        if (active()) {
          arm();
          session.update(...args);
        }
      },
      notifyBars: (...args) => {
        if (active()) {
          if (args[0] !== 'backfill') arm();
          session.notifyBars(...args);
        }
      },
      setVisibleRange: (...args) => {
        if (active()) {
          if (request.mode === 'static' || request.prepared.reactsToViewport)
            arm();
          session.setVisibleRange(...args);
        }
      },
      getContext: (...args) =>
        active()
          ? (session.getContext?.(...args) ?? Promise.resolve(null))
          : Promise.resolve(null)
    };
  }

  release(id, expected) {
    const instance = this.instances.get(id);
    if (instance && (!expected || expected === instance)) {
      this.instances.delete(id);
      instance.closed = true;
      instance.controller.abort();
      instance.stop?.();
      instance.engine.terminate();
    }
  }

  terminate() {
    for (const id of this.instances.keys()) this.release(id);
  }
}
