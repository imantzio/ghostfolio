const REST = 'https://data-api.binance.vision/api/v3';
const STREAM = 'wss://data-stream.binance.vision:443/ws';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function normalizeTimeframe(value) {
  if (['M', '1M'].includes(value)) return '1M';
  if (['W', '1W', '1w'].includes(value)) return '1w';
  if (['D', '1D', '1d'].includes(value)) return '1d';
  const minutes = {
    1: '1m',
    3: '3m',
    5: '5m',
    15: '15m',
    30: '30m',
    60: '1h',
    120: '2h',
    240: '4h',
    360: '6h',
    480: '8h',
    720: '12h'
  };
  const interval = minutes[value] ?? value;
  if (
    ![
      '1m',
      '3m',
      '5m',
      '15m',
      '30m',
      '1h',
      '2h',
      '4h',
      '6h',
      '8h',
      '12h',
      '1d',
      '3d',
      '1w'
    ].includes(interval)
  )
    throw new Error(`Unsupported Binance timeframe: ${value}`);
  return interval;
}

export function parseCandle(row) {
  const values = row.slice(0, 6).map(Number);
  if (
    values.length !== 6 ||
    !values.every(Number.isFinite) ||
    values[1] <= 0 ||
    values[4] <= 0 ||
    values[2] < values[3] ||
    values[5] < 0
  )
    throw new Error('Invalid candle received from Binance');
  const [time, open, high, low, close, volume] = values;
  return { time, open, high, low, close, volume };
}

/** Vela DataProvider: public spot data only; no portfolio or credential access. */
export class BinanceMarketProvider {
  constructor({
    fetchImpl = globalThis.fetch.bind(globalThis),
    pause = delay,
    onStatus = () => {}
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.pause = pause;
    this.onStatus = onStatus;
    this.cache = new Map();
    this.queue = Promise.resolve();
  }

  info() {
    return {
      name: 'binance',
      displayName: 'Binance Spot',
      capabilities: { enumerate: true, stream: true, symbolInfo: true },
      supportedTimeframes: [
        '1',
        '3',
        '5',
        '15',
        '30',
        '60',
        '120',
        '240',
        '360',
        '480',
        '720',
        'D',
        'W',
        'M'
      ]
    };
  }

  async json(path, signal) {
    const request = async () => {
      for (let attempt = 0; attempt < 4; attempt++) {
        signal?.throwIfAborted();
        await this.pause(250);
        const response = await this.fetchImpl(`${REST}/${path}`, {
          credentials: 'omit',
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
            : AbortSignal.timeout(15000)
        });
        if (
          [418, 429, 502, 503, 504].includes(response.status) &&
          attempt < 3
        ) {
          const retry = Number(response.headers.get('Retry-After'));
          await this.pause(
            Math.min(
              120000,
              Math.max(
                1000 * 2 ** attempt,
                Number.isFinite(retry) ? retry * 1000 : 0
              )
            )
          );
          continue;
        }
        if (!response.ok)
          throw new Error(
            `Binance HTTP ${response.status}: market data unavailable`
          );
        return response.json();
      }
      throw new Error('Binance rate limit: retry later');
    };
    const pending = this.queue.then(request);
    this.queue = pending.catch(() => {});
    return pending;
  }

  async listSymbols() {
    if (!this.symbols) {
      this.symbols = this.json('exchangeInfo?permissions=SPOT')
        .then((data) => {
          this.metadata = new Map(data.symbols.map((s) => [s.symbol, s]));
          return data.symbols
            .filter(
              (s) => s.status === 'TRADING' && s.isSpotTradingAllowed !== false
            )
            .map((s) => ({
              ticker: s.symbol,
              description: `${s.baseAsset} / ${s.quoteAsset}`,
              type: 'crypto'
            }));
        })
        .catch((error) => {
          this.symbols = undefined;
          this.onStatus({ state: 'error', message: error.message });
          throw error;
        });
    }
    return this.symbols;
  }

  async getSymbolInfo(ticker) {
    await this.listSymbols();
    const info = this.metadata.get(ticker);
    if (!info) throw new Error(`Unknown Binance spot pair ${ticker}`);
    const tick =
      Number(
        info.filters.find((filter) => filter.filterType === 'PRICE_FILTER')
          ?.tickSize
      ) || 0.01;
    return {
      ticker,
      tickerid: `BINANCE:${ticker}`,
      prefix: 'BINANCE',
      root: info.baseAsset,
      description: `${info.baseAsset} / ${info.quoteAsset}`,
      type: 'crypto',
      timezone: 'Etc/UTC',
      session: '24x7',
      currency: info.quoteAsset,
      basecurrency: info.baseAsset,
      mintick: tick,
      pricescale: Math.round(1 / tick),
      minmove: 1
    };
  }

  async getBars(ticker, timeframe, range = {}) {
    if (!/^[A-Z0-9]{3,30}$/.test(ticker))
      throw new Error('Invalid Binance spot pair');
    const interval = normalizeTimeframe(timeframe);
    const limit = Math.max(1, Math.min(5000, Math.trunc(range.limit ?? 1500)));
    const key = JSON.stringify([ticker, interval, range.from, range.to, limit]);
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.at < 15000) return cached.bars;
    try {
      let end = range.to === undefined ? undefined : range.to - 1;
      let start = range.from;
      const byTime = new Map();
      while (byTime.size < limit) {
        range.signal?.throwIfAborted();
        const count = Math.min(1000, limit - byTime.size);
        const params = new URLSearchParams({
          symbol: ticker,
          interval,
          limit: String(count)
        });
        if (start !== undefined) params.set('startTime', String(start));
        if (end !== undefined) params.set('endTime', String(end));
        const rows = await this.json(`klines?${params}`, range.signal);
        if (!Array.isArray(rows))
          throw new Error('Invalid Binance candle response');
        if (!rows.length) break;
        const bars = rows.map(parseCandle);
        const oldSize = byTime.size;
        for (const bar of bars) byTime.set(bar.time, bar);
        if (oldSize === byTime.size) break;
        if (range.from !== undefined) {
          const next = bars.at(-1).time + 1;
          if (next <= start || (end !== undefined && next > end)) break;
          start = next;
        } else {
          const next = bars[0].time - 1;
          if (end !== undefined && next >= end) break;
          end = next;
        }
      }
      const bars = [...byTime.values()]
        .filter(
          (bar) =>
            (range.from === undefined || bar.time >= range.from) &&
            (range.to === undefined || bar.time < range.to)
        )
        .sort((a, b) => a.time - b.time);
      if (this.cache.size >= 24)
        this.cache.delete(this.cache.keys().next().value);
      this.cache.set(key, { bars, at: Date.now() });
      this.onStatus({
        state: 'historical',
        ticker,
        timeframe,
        bars: bars.length,
        oldest: bars[0]?.time
      });
      return bars;
    } catch (error) {
      // Switching layouts/timeframes cancels obsolete history requests.
      if (error?.name !== 'AbortError')
        this.onStatus({
          state: 'error',
          ticker,
          timeframe,
          message: error.message
        });
      throw error;
    }
  }

  subscribe(ticker, timeframe, onBar) {
    const interval = normalizeTimeframe(timeframe);
    let stopped = false;
    let socket;
    let reconnect;
    let attempts = 0;
    let lastReceived = 0;
    let lastTime;
    let catchingUp = false;
    let buffered = [];
    const status = (state, message) =>
      this.onStatus({
        state,
        ticker,
        timeframe,
        message,
        lastUpdate: lastReceived || undefined
      });
    const open = () => {
      if (stopped) return;
      status('connecting');
      socket = new WebSocket(
        `${STREAM}/${ticker.toLowerCase()}@kline_${interval}`
      );
      socket.onopen = () => {
        attempts = 0;
        if (lastTime) {
          catchingUp = true;
          this.getBars(ticker, timeframe, { from: lastTime, limit: 5000 })
            .then((bars) => {
              if (!stopped) mergeCatchupBars(bars, buffered).forEach(onBar);
            })
            .catch(() => {
              if (!stopped) mergeCatchupBars([], buffered).forEach(onBar);
            })
            .finally(() => {
              catchingUp = false;
              buffered = [];
            });
        }
      };
      socket.onmessage = (event) => {
        if (stopped) return;
        try {
          const k = JSON.parse(event.data).k;
          const bar = parseCandle([k.t, k.o, k.h, k.l, k.c, k.v]);
          lastTime = bar.time;
          lastReceived = Date.now();
          if (catchingUp) buffered.push(bar);
          else onBar(bar);
          status('live');
        } catch {
          status('error', 'Invalid Binance live candle');
        }
      };
      socket.onerror = () => socket.close();
      socket.onclose = () => {
        if (!stopped) {
          status('reconnecting');
          reconnect = setTimeout(
            open,
            Math.min(30000, 1000 * 2 ** Math.min(attempts++, 5))
          );
        }
      };
    };
    const watchdog = setInterval(() => {
      if (lastReceived && Date.now() - lastReceived <= 30000) return;
      status('delayed', 'Waiting for WebSocket; using REST snapshots');
      this.getBars(ticker, timeframe, { limit: 2 })
        .then((bars) => {
          if (!stopped) bars.forEach(onBar);
        })
        .catch(() => {});
      if (socket?.readyState === WebSocket.OPEN) socket.close();
    }, 30000);
    open();
    return () => {
      stopped = true;
      clearTimeout(reconnect);
      clearInterval(watchdog);
      socket?.close();
    };
  }
}

export function mergeCatchupBars(history, live) {
  const merged = new Map(history.map((bar) => [bar.time, bar]));
  for (const bar of live) merged.set(bar.time, bar);
  return [...merged.values()].sort((a, b) => a.time - b.time);
}
