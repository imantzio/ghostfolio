import { normalizeTimeframe } from './provider.mjs';

export const DATA_PROVIDERS = [
  'fred',
  'ecb',
  'bis',
  'coinmetrics',
  'cm',
  'coingecko',
  'alpaca',
  'yahoo',
  'ghostfolio',
  'csv',
  'fx_idc',
  'economics',
  'tvc'
];
const DAY = 86400000;
const unavailable = (message) =>
  Object.assign(new Error(message), {
    name: 'DataUnavailableError',
    reason: 'symbol'
  });
const scalar = (time, value) => ({
  time,
  open: value,
  high: value,
  low: value,
  close: value,
  volume: NaN,
  __scalarAvailability: true
});

export function canonicalSymbol(symbol) {
  if (typeof symbol !== 'string' || symbol.length > 600)
    throw Error('Invalid market symbol');
  if (/^expr:/i.test(symbol)) return 'EXPR:' + symbol.slice(5);
  const match = /^([A-Za-z_]+):([A-Za-z0-9_.:/^=~-]+)$/.exec(symbol);
  if (match) return match[1].toUpperCase() + ':' + match[2];
  if (/^[A-Z0-9]{3,30}$/.test(symbol)) return 'BINANCE:' + symbol;
  throw Error('Use a provider-qualified ticker, for example FRED:WALCL');
}

/** Small arithmetic grammar: no JavaScript evaluation, function calls or property access. */
export function parseExpression(source) {
  if (typeof source !== 'string' || source.length > 512)
    throw Error('Expression limit: 512 characters');
  const tokens = [];
  let cursor = 0;
  while (cursor < source.length) {
    if (/\s/.test(source[cursor])) {
      cursor++;
      continue;
    }
    const tail = source.slice(cursor);
    const token =
      /^(?:(?:CSV|COINBASE):[A-Za-z0-9_.-]+|[A-Za-z_]+:[A-Za-z0-9_.:]+|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|[()+*/-])/i.exec(
        tail
      )?.[0];
    if (!token)
      throw Error(
        'Expressions support qualified symbols, numbers and + - * / only'
      );
    tokens.push(token);
    cursor += token.length;
    if (tokens.length > 64) throw Error('Expression limit: 64 tokens');
  }
  let index = 0;
  const atom = () => {
    const token = tokens[index++];
    if (token === '(') {
      const tree = sum();
      if (tokens[index++] !== ')') throw Error('Unclosed expression');
      return tree;
    }
    if (token === '-' || token === '+')
      return { op: token === '-' ? 'neg' : 'pos', left: atom() };
    if (token && /^[A-Za-z_]+:/.test(token))
      return { symbol: canonicalSymbol(token) };
    if (token && /^\d|^\.\d/.test(token) && Number.isFinite(Number(token)))
      return { value: Number(token) };
    throw Error('Invalid expression operand');
  };
  const product = () => {
    let tree = atom();
    while (['*', '/'].includes(tokens[index]))
      tree = { op: tokens[index++], left: tree, right: atom() };
    return tree;
  };
  const sum = () => {
    let tree = product();
    while (['+', '-'].includes(tokens[index]))
      tree = { op: tokens[index++], left: tree, right: product() };
    return tree;
  };
  const tree = sum();
  if (index !== tokens.length) throw Error('Invalid expression suffix');
  if (expressionSymbols(tree).length > 12)
    throw Error('Expression limit: 12 instruments');
  return tree;
}
export function expressionSymbols(tree) {
  return [
    ...new Set(
      tree.symbol
        ? [tree.symbol]
        : [
            ...(tree.left ? expressionSymbols(tree.left) : []),
            ...(tree.right ? expressionSymbols(tree.right) : [])
          ]
    )
  ];
}
export function evaluateExpression(tree, values) {
  if (tree.symbol) return values[tree.symbol] ?? NaN;
  if ('value' in tree) return tree.value;
  const a = evaluateExpression(tree.left, values),
    b = tree.right ? evaluateExpression(tree.right, values) : NaN;
  switch (tree.op) {
    case 'neg':
      return -a;
    case 'pos':
      return a;
    case '+':
      return a + b;
    case '-':
      return a - b;
    case '*':
      return a * b;
    case '/':
      return b === 0 ? NaN : a / b;
    default:
      return NaN;
  }
}

/** Credentials stay in the authenticated parent; this broker passes only data. */
export class DataRpc {
  constructor(send, { timeoutMs = 25000, maxPending = 16 } = {}) {
    this.send = send;
    this.timeoutMs = timeoutMs;
    this.maxPending = maxPending;
    this.sequence = 0;
    this.pending = new Map();
  }
  request(action, params = {}) {
    if (!['catalog', 'series'].includes(action))
      return Promise.reject(Error('Unsupported data action'));
    if (this.pending.size >= this.maxPending)
      return Promise.reject(Error('Market data concurrency limit reached'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error('Market data request timed out'));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send('data-request', { id, action, params });
    });
  }
  receive(payload) {
    const p = this.pending.get(payload?.id);
    if (!p) return;
    this.pending.delete(payload.id);
    clearTimeout(p.timer);
    if (payload.error) p.reject(Error(String(payload.error).slice(0, 1000)));
    else p.resolve(payload.result);
  }
  destroy() {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new DOMException('Chart closed', 'AbortError'));
    }
    this.pending.clear();
  }
}

function sampleScalar(points, timeframe) {
  const interval = normalizeTimeframe(timeframe),
    groups = new Map();
  for (const point of points) {
    const date = new Date(point.time);
    let bucket;
    if (interval === '1M')
      bucket = Date.UTC(date.getUTCFullYear(), date.getUTCMonth());
    else if (interval === '1w')
      bucket = Math.floor((point.time - 4 * DAY) / (7 * DAY));
    else bucket = Math.floor(point.time / DAY);
    const previous = groups.get(bucket);
    if (!previous || point.time >= previous.time) groups.set(bucket, point);
  }
  return [...groups.values()].sort((a, b) => a.time - b.time);
}

export class UnifiedMarketData {
  constructor({
    binance,
    rpc,
    onFeed = () => {},
    onStatus = () => {},
    allowRevised = false
  }) {
    this.binance = binance;
    this.rpc = rpc;
    this.onFeed = onFeed;
    this.onStatus = onStatus;
    this.allowRevised = allowRevised;
    this.cache = new Map();
    this.inflight = new Map();
    this.networkActive = 0;
    this.networkQueue = [];
    this.metadata = new Map();
    this.statuses = new Map();
    this.catalogPromise = undefined;
  }
  async catalog() {
    if (!this.catalogPromise)
      this.catalogPromise = this.rpc('catalog', {}).catch((e) => {
        this.catalogPromise = undefined;
        throw e;
      });
    return this.catalogPromise;
  }
  async getBars(symbol, timeframe, range = {}) {
    return this.load(symbol, timeframe, range, false);
  }
  async getPineBars(symbol, timeframe, range = {}) {
    return this.load(symbol, timeframe, range, true);
  }
  async load(raw, timeframe, range, pine) {
    range.signal?.throwIfAborted();
    const symbol = canonicalSymbol(raw);
    if (symbol.startsWith('BINANCE:'))
      return this.binance.getBars(symbol.slice(8), timeframe, range);
    if (symbol.startsWith('EXPR:'))
      return this.expression(symbol.slice(5), timeframe, range, pine);
    const result = await this.series(symbol, timeframe, range);
    range.signal?.throwIfAborted();
    if (
      ['requires_key', 'unavailable', 'missing'].includes(result.status.state)
    )
      throw unavailable(result.status.message || `No feed for ${symbol}`);
    const macro =
      result.instrument.type === 'macro' ||
      ['FRED', 'BIS', 'ECONOMICS'].includes(symbol.split(':')[0]);
    if (
      pine &&
      macro &&
      !result.timeSemantics.pointInTime &&
      !this.allowRevised
    )
      throw unavailable(
        `${symbol}: historical publication/vintage data is unavailable. Use an availability-aware feed, or explicitly enable latest-revised research mode.`
      );
    if (result.instrument.kind === 'ohlcv')
      return (result.bars ?? []).slice(-5000);
    // Vela's documented scalar representation; ohlc:false prevents candle rendering.
    // No market opens/highs/lows or trading volume are inferred from these observations.
    return sampleScalar(result.points ?? [], timeframe)
      .filter(
        (p) =>
          Number.isFinite(p.value) &&
          p.time >= (range.from ?? -Infinity) &&
          p.time < (range.to ?? Infinity)
      )
      .slice(-5000)
      .map((p) => scalar(p.time, p.value));
  }
  requestSeries(params) {
    if (this.networkQueue.length >= 64)
      return Promise.reject(Error('Market data queue is full'));
    return new Promise((resolve, reject) => {
      const task = () => {
        this.networkActive++;
        Promise.resolve()
          .then(() => this.rpc('series', params))
          .then(resolve, reject)
          .finally(() => {
            this.networkActive--;
            this.networkQueue.shift()?.();
          });
      };
      if (this.networkActive < 2) task();
      else this.networkQueue.push(task);
    });
  }
  async series(symbol, timeframe, range) {
    const interval = normalizeTimeframe(timeframe);
    const duration = interval.endsWith('M')
      ? 31 * DAY
      : interval.endsWith('w')
        ? 7 * DAY
        : interval.endsWith('d')
          ? DAY
          : Number(interval.slice(0, -1)) *
            (interval.endsWith('h') ? 3600000 : 60000);
    const to = Math.min(range.to ?? Date.now(), Date.now() + DAY);
    const from =
      range.from ??
      Math.max(0, to - duration * Math.min(5000, range.limit ?? 1500));
    const params = {
      symbol,
      timeframe,
      from: Math.max(Date.UTC(1850, 0), Math.trunc(from)),
      to: Math.trunc(to),
      limit: Math.min(5000, range.limit ?? 5000)
    };
    const key = JSON.stringify(params),
      cached = this.cache.get(key);
    if (cached && Date.now() - cached.at < 15000) return cached.value;
    if (!this.inflight.has(key)) {
      this.inflight.set(
        key,
        this.requestSeries(params)
          .then((result) => {
            if (
              !result?.instrument ||
              !result?.status ||
              !result?.timeSemantics
            )
              throw Error('Invalid market data response');
            this.metadata.set(symbol, result.instrument);
            this.statuses.set(symbol, result.status);
            this.onFeed({
              symbol,
              instrument: result.instrument,
              status: result.status,
              warnings: result.warnings ?? [],
              timeSemantics: result.timeSemantics
            });
            if (this.cache.size >= 48)
              this.cache.delete(this.cache.keys().next().value);
            this.cache.set(key, { at: Date.now(), value: result });
            return result;
          })
          .finally(() => this.inflight.delete(key))
      );
    }
    return this.inflight.get(key);
  }
  async getSymbolInfo(raw) {
    const symbol = canonicalSymbol(raw);
    if (symbol.startsWith('BINANCE:'))
      return this.binance.getSymbolInfo(symbol.slice(8));
    if (symbol.startsWith('EXPR:'))
      return {
        ticker: symbol.slice(5),
        tickerid: symbol,
        description: symbol.slice(5),
        type: 'synthetic',
        timezone: 'Etc/UTC',
        session: '24x7',
        ohlc: false,
        volume: false
      };
    let info = this.metadata.get(symbol);
    if (!info) {
      const catalog = await this.catalog();
      info = catalog.instruments.find(
        (i) => i.symbol.toUpperCase() === symbol.toUpperCase()
      );
    }
    if (!info) info = (await this.series(symbol, 'D', { limit: 2 })).instrument;
    return {
      ...info,
      ticker: symbol.slice(symbol.indexOf(':') + 1),
      tickerid: symbol,
      prefix: symbol.split(':')[0],
      type: info.type,
      timezone: 'Etc/UTC',
      session: info.kind === 'scalar' ? '24x7' : '0930-1600',
      ohlc: info.kind !== 'scalar',
      volume: info.kind !== 'scalar',
      timeframes: {
        finest: info.kind === 'scalar' ? 'D' : '1',
        default: /month|quarter|year/i.test(info.frequency)
          ? 'M'
          : /week/i.test(info.frequency)
            ? 'W'
            : 'D'
      },
      description: `${info.description} · ${info.unit}`,
      mintick: 0.000001,
      pricescale: 1000000,
      minmove: 1
    };
  }
  provider(name) {
    return {
      info: () => ({
        name,
        displayName: name.toUpperCase(),
        capabilities: { enumerate: true, stream: false, symbolInfo: true },
        supportedTimeframes: ['D', 'W', 'M']
      }),
      listSymbols: async () =>
        (await this.catalog()).instruments
          .filter((i) => i.symbol.toLowerCase().startsWith(name + ':'))
          .map((i) => ({
            ticker: i.symbol.slice(i.symbol.indexOf(':') + 1),
            description: `${i.description} (${i.unit})`,
            type: i.type
          })),
      getSymbolInfo: (ticker) => this.getSymbolInfo(name + ':' + ticker),
      getBars: async (ticker, timeframe, range) => {
        const symbol = canonicalSymbol(name + ':' + ticker);
        this.onStatus({
          state: 'loading',
          symbol,
          timeframe,
          provider: name.toUpperCase()
        });
        try {
          const bars = await this.getBars(symbol, timeframe, range);
          this.onStatus({
            ...this.statuses.get(symbol),
            state: bars.length
              ? (this.statuses.get(symbol)?.state ?? 'historical')
              : 'missing',
            symbol,
            timeframe,
            provider: this.metadata.get(symbol)?.source ?? name.toUpperCase()
          });
          return bars;
        } catch (error) {
          if (error?.name !== 'AbortError')
            this.onStatus({
              state: 'error',
              symbol,
              timeframe,
              provider: name.toUpperCase(),
              message: error.message
            });
          throw error;
        }
      }
    };
  }
  async expression(source, timeframe, range, pine) {
    const tree = parseExpression(source),
      symbols = expressionSymbols(tree);
    if (!symbols.length)
      throw Error('A synthetic expression needs at least one instrument');
    const rows = await Promise.all(
      symbols.map(async (symbol) => {
        const bars = await this.load(symbol, timeframe, range, pine);
        if (
          !symbol.startsWith('BINANCE:') &&
          this.metadata.get(symbol)?.kind !== 'ohlcv'
        )
          return bars;
        const interval = normalizeTimeframe(timeframe);
        const duration = interval.endsWith('w')
          ? 7 * DAY
          : interval.endsWith('d')
            ? Number(interval.slice(0, -1)) * DAY
            : Number(interval.slice(0, -1)) *
              (interval.endsWith('h') ? 3600000 : 60000);
        return bars
          .map((bar) => {
            const date = new Date(bar.time);
            const time =
              bar.closeTime ??
              (interval === '1M'
                ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1)
                : bar.time + duration);
            return { ...bar, time };
          })
          .filter(
            (bar) => bar.time <= Math.min(Date.now(), range.to ?? Infinity)
          );
      })
    );
    const times = [...new Set(rows.flatMap((r) => r.map((b) => b.time)))].sort(
        (a, b) => a - b
      ),
      positions = rows.map(() => 0),
      values = {};
    const out = [];
    for (const time of times) {
      rows.forEach((row, i) => {
        while (positions[i] < row.length && row[positions[i]].time <= time) {
          values[symbols[i]] = row[positions[i]].close;
          positions[i]++;
        }
      });
      const value = evaluateExpression(tree, values);
      if (Number.isFinite(value)) out.push(scalar(time, value));
    }
    this.onFeed({
      symbol: 'EXPR:' + source,
      status: { state: 'historical' },
      warnings: [
        'As-of alignment uses only earlier available observations; currencies and units are not automatically converted.'
      ],
      instrument: {
        kind: 'scalar',
        description: source,
        source: 'Synthetic expression'
      }
    });
    return out.slice(-5000);
  }
}
