import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  LimitedPineEngine,
  validatePineSource,
  createSeriesGateway
} from './execution.mjs';
import {
  BinanceMarketProvider,
  normalizeTimeframe,
  mergeCatchupBars
} from './provider.mjs';

test('weekly and monthly intervals stay distinct from minutes', () => {
  assert.equal(normalizeTimeframe('W'), '1w');
  assert.equal(normalizeTimeframe('1M'), '1M');
  assert.equal(normalizeTimeframe('1'), '1m');
  assert.throws(() => normalizeTimeframe('7x'));
});

test('reconnect catch-up preserves newer streaming candles and chronological delivery', () => {
  assert.deepEqual(
    mergeCatchupBars(
      [
        { time: 2, close: 10 },
        { time: 1, close: 9 }
      ],
      [
        { time: 2, close: 12 },
        { time: 3, close: 13 }
      ]
    ),
    [
      { time: 1, close: 9 },
      { time: 2, close: 12 },
      { time: 3, close: 13 }
    ]
  );
});

test('history paginates backward, sorts, deduplicates and caches', async () => {
  let calls = 0;
  const provider = new BinanceMarketProvider({
    pause: async () => {},
    fetchImpl: async (url) => {
      calls++;
      const end = new URL(url).searchParams.get('endTime');
      return new Response(
        JSON.stringify(
          end === null
            ? [
                [3000, '3', '4', '2', '3.5', '10'],
                [4000, '4', '5', '3', '4.5', '20']
              ]
            : [
                [1000, '1', '2', '0.5', '1.5', '5'],
                [2000, '2', '3', '1', '2.5', '6']
              ]
        )
      );
    }
  });
  const bars = await provider.getBars('BTCUSDT', 'D', { limit: 4 });
  assert.deepEqual(
    bars.map((bar) => bar.time),
    [1000, 2000, 3000, 4000]
  );
  assert.equal(bars[0].close, 1.5);
  await provider.getBars('BTCUSDT', 'D', { limit: 4 });
  assert.equal(calls, 2);
});

test('429 respects Retry-After and retries without inventing candles', async () => {
  const waits = [];
  let calls = 0;
  const provider = new BinanceMarketProvider({
    pause: async (ms) => waits.push(ms),
    fetchImpl: async () =>
      ++calls === 1
        ? new Response('', { status: 429, headers: { 'Retry-After': '2' } })
        : new Response('[]')
  });
  assert.deepEqual(await provider.getBars('BTCUSDT', 'W', { limit: 500 }), []);
  assert.ok(waits.includes(2000));
});

test('bad exchange data produces an error instead of a partial false result', async () => {
  const provider = new BinanceMarketProvider({
    pause: async () => {},
    fetchImpl: async () => new Response('[[1,"NaN",2,3,4,5]]')
  });
  await assert.rejects(
    provider.getBars('BTCUSDT', 'D', { limit: 2 }),
    /candle/i
  );
});

test('cancelled chart history does not publish an error status; real failures still do', async () => {
  const statuses = [];
  const provider = new BinanceMarketProvider({
    pause: async () => {},
    fetchImpl: async () => {
      throw new Error('market data offline');
    },
    onStatus: (status) => statuses.push(status)
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    provider.getBars('BTCUSDT', 'D', { signal: controller.signal }),
    { name: 'AbortError' }
  );
  assert.deepEqual(statuses, []);
  await assert.rejects(provider.getBars('BTCUSDT', 'D'), /market data offline/);
  assert.equal(statuses.at(-1).state, 'error');
  assert.match(statuses.at(-1).message, /market data offline/);
});
test('Pine source gate reports unsupported data features and rejects JavaScript', () => {
  validatePineSource(
    '//@version=6\nindicator("Test")\nplot(ta.sma(close, 20))'
  );
  assert.throws(
    () => validatePineSource('console.log(document.cookie)'),
    /Pine Script/i
  );
  assert.throws(
    () =>
      validatePineSource(
        '//@version=6\nindicator("F")\nplot(request.financial("X", "Y", "Z"))'
      ),
    /unsupported/i
  );
});

test('a stuck compilation is terminated and the next script gets a fresh worker', async () => {
  let terminated = 0;
  let count = 0;
  const engine = new LimitedPineEngine(
    () => ({
      capabilities: {},
      prepare: () =>
        ++count === 1 ? new Promise(() => {}) : Promise.resolve({ id: 'ok' }),
      terminate: () => terminated++
    }),
    { timeoutMs: 20 }
  );
  const source = '//@version=6\nindicator("Test")\nplot(close)';
  await assert.rejects(engine.prepare(source, 'one'), /time limit/i);
  assert.equal(terminated, 1);
  assert.equal((await engine.prepare(source, 'two')).id, 'ok');
  engine.terminate();
});

test('secondary weekly series includes warm-up and rejects oversized requests', async () => {
  let received;
  const provider = {
    getBars: async (_ticker, _timeframe, range) => {
      received = range;
      return [];
    }
  };
  const gateway = createSeriesGateway(provider, new AbortController().signal);
  const to = Date.UTC(2026, 10, 1);
  await gateway('binance:BTCUSDT', 'W', { from: to - 7 * 86400000, to });
  assert.ok(received.from <= to - 500 * 7 * 86400000);
  assert.equal(received.limit, 5000);
  await gateway('binance:BTCUSDT', 'W', { from: to - 7 * 86400000, to });
  assert.ok(
    received.from <= to - 500 * 7 * 86400000,
    'second full-history expression lost warm-up'
  );
  await assert.rejects(gateway('BTCUSDT', '1', { from: 0, to }), /5000|5,000/);
});

test('viewport recalculation has a time budget and stopped sessions stay stopped', async () => {
  let callbacks;
  let updates = 0;
  let failures = 0;
  const engine = new LimitedPineEngine(
    () => ({
      prepare: async (_source, instanceId) => ({ token: { instanceId } }),
      terminate: () => {},
      execute: (_request, handlers) => {
        callbacks = handlers;
        queueMicrotask(() => handlers.onDone());
        return {
          stop() {},
          update() {
            updates++;
          },
          setVisibleRange() {
            updates++;
          },
          notifyBars() {
            updates++;
          }
        };
      }
    }),
    { timeoutMs: 20 }
  );
  const prepared = await engine.prepare(
    '//@version=6\nindicator("V")\nplot(close)',
    'v'
  );
  const session = engine.execute(
    { prepared, bars: [], mode: 'static' },
    {
      onModel() {},
      onError() {
        failures++;
      }
    }
  );
  await new Promise((resolve) => setTimeout(resolve, 2));
  session.setVisibleRange({ left: 1, right: 2 });
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(failures, 1);
  session.update({});
  session.notifyBars();
  session.setVisibleRange({ left: 2, right: 3 });
  assert.equal(updates, 1);
  callbacks.onModel({});
  assert.equal(await session.getContext(), null);
  engine.terminate();
});

test('multi-market Pine requests keep qualified symbols and allow a bounded 32-series macro script', async () => {
  const seen = [];
  const provider = {
    getPineBars: async (symbol) => {
      seen.push(symbol);
      return [];
    }
  };
  const gateway = createSeriesGateway(provider, new AbortController().signal);
  for (let i = 0; i < 32; i++) await gateway('FRED:S' + i, 'W', { limit: 5 });
  assert.equal(seen.length, 32);
  assert.equal(seen[0], 'FRED:S0');
  await assert.rejects(gateway('FRED:EXCESS', 'W', { limit: 5 }), /32/);
});

test('Pine separates bounded data waiting from its execution budget', async () => {
  let failure;
  let model = false;
  const engine = new LimitedPineEngine(
    () => ({
      terminate() {},
      execute(request, handlers) {
        request
          .fetchSeries('FRED:WALCL', 'W', { limit: 5 })
          .then(() => handlers.onModel({}));
        return { stop() {} };
      }
    }),
    {
      timeoutMs: 10,
      dataTimeoutMs: 200,
      provider: {
        getPineBars: async () => {
          await new Promise((r) => setTimeout(r, 40));
          return [];
        }
      }
    }
  );
  engine.execute(
    { prepared: { token: { instanceId: 'macro' } }, bars: [], mode: 'static' },
    {
      onModel() {
        model = true;
      },
      onError(e) {
        failure = e;
      }
    }
  );
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(failure, undefined);
  assert.equal(model, true);
  engine.terminate();
});

test('a permanently unavailable data request still terminates its Pine worker', async () => {
  let failure;
  const engine = new LimitedPineEngine(
    () => ({
      terminate() {},
      execute(request) {
        request.fetchSeries('FRED:WALCL', 'W', { limit: 5 });
        return { stop() {} };
      }
    }),
    {
      timeoutMs: 10,
      dataTimeoutMs: 25,
      provider: { getPineBars: () => new Promise(() => {}) }
    }
  );
  engine.execute(
    {
      prepared: { token: { instanceId: 'offline' } },
      bars: [],
      mode: 'static'
    },
    {
      onModel() {},
      onError(e) {
        failure = e;
      }
    }
  );
  await new Promise((r) => setTimeout(r, 50));
  assert.match(failure?.message ?? '', /data.*time|time.*data/i);
  assert.equal(engine.instances.size, 0);
});
