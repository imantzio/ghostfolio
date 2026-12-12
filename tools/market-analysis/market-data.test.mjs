import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  UnifiedMarketData,
  evaluateExpression,
  parseExpression
} from './market-data.mjs';

const DAY = 86400000;
const instrument = (symbol, pointInTime = true) => ({
  symbol,
  description: symbol,
  kind: 'scalar',
  type: 'macro',
  currency: 'USD',
  unit: 'millions',
  multiplier: 1e6,
  frequency: 'M',
  source: 'fixture',
  sourceUrl: 'https://example.org',
  license: 'test',
  pointInTime
});
const response = (symbol, points, pointInTime = true) => ({
  instrument: instrument(symbol, pointInTime),
  points: points.map((point) => ({
    ...point,
    time: point.time < 1000 ? point.time * DAY : point.time
  })),
  status: { state: 'historical' },
  warnings: [],
  timeSemantics: { mode: 'availability', pointInTime }
});

test('expressions are parsed without eval and reject executable or oversized inputs', () => {
  assert.equal(
    evaluateExpression(parseExpression('(FRED:WALCL - FRED:WDTGAL) * 1e6'), {
      'FRED:WALCL': 7,
      'FRED:WDTGAL': 2
    }),
    5e6
  );
  assert.ok(
    Number.isNaN(
      evaluateExpression(parseExpression('FRED:WALCL / 0'), { 'FRED:WALCL': 1 })
    )
  );
  for (const source of [
    'alert(1)',
    'constructor.constructor("x")()',
    'A'.repeat(513),
    'FRED:WALCL; fetch("x")'
  ])
    assert.throws(() => parseExpression(source));
});

test('scalar data retains sparse availability timestamps, units and no invented volume', async () => {
  const feed = new UnifiedMarketData({
    binance: {},
    rpc: async () =>
      response('FRED:WALCL', [
        { time: 20, value: 7, observedAt: 10, availableAt: 20 },
        { time: 40, value: 8, observedAt: 30, availableAt: 40 }
      ])
  });
  const bars = await feed.getBars('FRED:WALCL', 'D', { from: 0, to: 50 * DAY });
  assert.deepEqual(
    bars.map((x) => [x.time / DAY, x.close]),
    [
      [20, 7],
      [40, 8]
    ]
  );
  assert.ok(bars.every((x) => Number.isNaN(x.volume)));
  const info = await feed.getSymbolInfo('FRED:WALCL');
  assert.equal(info.ohlc, false);
  assert.equal(info.volume, false);
  assert.equal(info.unit, 'millions');
});

test('macro history without vintages is rejected by Pine unless research mode is explicit', async () => {
  const feed = new UnifiedMarketData({
    binance: {},
    rpc: async () => response('BIS:US', [{ time: 20, value: 7 }], false)
  });
  await assert.rejects(
    feed.getPineBars('BIS:US', 'M', { from: 0, to: 50 * DAY }),
    /vintage|publication/i
  );
  feed.allowRevised = true;
  assert.equal(
    (await feed.getPineBars('BIS:US', 'M', { from: 0, to: 50 * DAY }))[0].close,
    7
  );
});

test('concurrent identical cross-provider requests are deduplicated and routed without Binance remapping', async () => {
  let calls = 0;
  const feed = new UnifiedMarketData({
    binance: {},
    rpc: async (action, args) => {
      calls++;
      assert.equal(action, 'series');
      assert.equal(args.symbol, 'FRED:WALCL');
      return response(args.symbol, [{ time: 20, value: 7 }]);
    }
  });
  await Promise.all([
    feed.getBars('FRED:WALCL', 'W', { from: 0, to: 50 * DAY }),
    feed.getBars('FRED:WALCL', 'W', { from: 0, to: 50 * DAY })
  ]);
  assert.equal(calls, 1);
});

test('synthetic ratios use only observations available by each host time', async () => {
  const rows = {
    'FRED:A': [
      { time: 10, value: 20 },
      { time: 30, value: 30 }
    ],
    'FRED:B': [
      { time: 20, value: 2 },
      { time: 40, value: 3 }
    ]
  };
  const feed = new UnifiedMarketData({
    binance: {},
    rpc: async (_a, p) => response(p.symbol, rows[p.symbol])
  });
  const bars = await feed.getPineBars('EXPR:FRED:A / FRED:B', 'D', {
    from: 0,
    to: 50 * DAY
  });
  assert.deepEqual(
    bars.map((x) => [x.time / DAY, x.close]),
    [
      [20, 10],
      [30, 15],
      [40, 10]
    ]
  );
});

test('scalar resolutions sample the last actually available observation without moving it earlier', async () => {
  const monday = Date.UTC(2026, 10, 2),
    day = 86400000;
  const feed = new UnifiedMarketData({
    binance: {},
    rpc: async () =>
      response('FRED:WALCL', [
        { time: monday, value: 1 },
        { time: monday + day, value: 2 },
        { time: monday + 8 * day, value: 3 }
      ])
  });
  const bars = await feed.getBars('FRED:WALCL', 'W', {
    from: monday,
    to: monday + 10 * day
  });
  assert.deepEqual(
    bars.map((x) => [x.time, x.close]),
    [
      [monday + day, 2],
      [monday + 8 * day, 3]
    ]
  );
});

test('backend ranges exclude future dates even for monthly requested windows', async () => {
  const now = Date.now();
  const feed = new UnifiedMarketData({
    binance: {},
    rpc: async (_a, p) => {
      assert.ok(p.to <= Date.now() + 86400000);
      return response(p.symbol, [{ time: now - 1, value: 1 }]);
    }
  });
  await feed.getBars('FRED:WALCL', 'M', { limit: 5 });
});

test('synthetic market closes are unavailable until their candles complete', async () => {
  const day = 86400000,
    start = Date.UTC(2024, 0, 1);
  const feed = new UnifiedMarketData({
    binance: {
      getBars: async () => [
        { time: start, open: 100, high: 200, low: 100, close: 200 },
        { time: start + day, open: 200, high: 300, low: 200, close: 300 }
      ]
    },
    rpc: async () => response('FRED:A', [{ time: start + day / 2, value: 2 }])
  });
  const values = await feed.getPineBars('EXPR:BINANCE:BTCUSDT / FRED:A', 'D', {
    from: start,
    to: start + 3 * day
  });
  assert.deepEqual(
    values.map((x) => [x.time, x.close]),
    [
      [start + day, 100],
      [start + 2 * day, 150]
    ]
  );
});

test('cold multi-feed expressions queue below the backend concurrency budget', async () => {
  let active = 0,
    peak = 0;
  const feed = new UnifiedMarketData({
    binance: {},
    rpc: async (_a, p) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return response(p.symbol, [{ time: 20, value: 1 }]);
    }
  });
  await feed.getPineBars('EXPR:FRED:A + FRED:B + FRED:C + FRED:D', 'D', {
    from: 0,
    to: 50 * DAY
  });
  assert.ok(peak <= 2, 'provider requests exceeded the shared queue');
});

test('a primary backend chart reports the actual stale feed state', async () => {
  const statuses = [];
  const feed = new UnifiedMarketData({
    binance: {},
    onStatus: (s) => statuses.push(s),
    rpc: async () => ({
      ...response('BIS:US', [{ time: 20, value: 1 }], false),
      status: { state: 'stale', message: 'No recent release' }
    })
  });
  await feed.provider('bis').getBars('US', 'M', { from: 0, to: 50 * DAY });
  assert.equal(statuses.at(-1).state, 'stale');
  assert.equal(statuses.at(-1).provider, 'fixture');
});
