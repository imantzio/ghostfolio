import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PineTS } from 'pinets';

import { createSeriesGateway } from './execution.mjs';
import { BUILTIN_INDICATORS } from './indicators.mjs';

const DAY = 86400000;
const bars = (count, value = (i) => i + 1, step = DAY) =>
  Array.from({ length: count }, (_, i) => ({
    openTime: 1609459200000 + i * step,
    closeTime: 1609459200000 + (i + 1) * step,
    open: value(i),
    high: value(i),
    low: value(i),
    close: value(i),
    volume: 100
  }));
const last = (context, title) => context.plots[title].data.at(-1).value;

test('real PineTS SMA and EMA reproduce a constant series', async () => {
  for (const name of ['Configurable SMA', 'Configurable EMA']) {
    const context = await new PineTS(bars(100, () => 42)).run(
      BUILTIN_INDICATORS.find((item) => item.name === name).script
    );
    assert.equal(last(context, name.endsWith('SMA') ? 'SMA' : 'EMA'), 42);
  }
});

test('long-term indicators warm up on minute and hourly views with range-respecting data', async () => {
  const end = Date.UTC(2026, 11, 7);
  const weekly = Array.from({ length: 486 }, (_, i) => ({
    time: Date.UTC(2017, 7, 21) + i * 7 * DAY,
    open: 100 + i,
    high: 100 + i,
    low: 100 + i,
    close: 100 + i,
    volume: 100
  }));
  const daily = Array.from({ length: 3400 }, (_, i) => ({
    time: Date.UTC(2017, 7, 21) + i * DAY,
    open: 100 + i,
    high: 100 + i,
    low: 100 + i,
    close: 100 + i,
    volume: 100
  }));
  for (const timeframe of ['1', '60']) {
    const step = Number(timeframe) * 60000;
    const primary = Array.from({ length: 5000 }, (_, i) => ({
      openTime: end - (4999 - i) * step,
      closeTime: end - (4998 - i) * step,
      open: 100,
      high: 100,
      low: 100,
      close: 100,
      volume: 100
    }));
    for (const name of [
      '200-week Moving Average',
      'Bull Market Support Band',
      'Pi Cycle Top'
    ]) {
      const gateway = createSeriesGateway(
        {
          getBars: async (_ticker, tf, range) =>
            (/W|w/.test(tf) ? weekly : daily).filter(
              (bar) => bar.time >= range.from && bar.time < range.to
            )
        },
        new AbortController().signal
      );
      const provider = {
        configure() {},
        getSymbolInfo: async () => ({
          ticker: 'BTCUSDT',
          tickerid: 'BTCUSDT',
          timezone: 'Etc/UTC',
          session: '24x7',
          type: 'crypto',
          mintick: 0.01
        }),
        getMarketData: async (ticker, tf, limit, from, to) =>
          tf === timeframe
            ? primary
            : (await gateway(ticker, tf, { limit, from, to })).map((bar) => ({
                ...bar,
                openTime: bar.time,
                closeTime: bar.time + (/W|w/.test(tf) ? 7 * DAY : DAY)
              }))
      };
      const context = await new PineTS(
        provider,
        'BTCUSDT',
        timeframe,
        5000
      ).run(BUILTIN_INDICATORS.find((item) => item.name === name).script);
      const titles =
        name === 'Bull Market Support Band'
          ? ['Weekly SMA', 'Weekly EMA']
          : name === 'Pi Cycle Top'
            ? ['Daily SMA 111', '2 x Daily SMA 350']
            : ['Weekly SMA'];
      for (const title of titles) {
        assert.ok(
          context.plots[title].data.some((point) =>
            Number.isFinite(point.value)
          ),
          `${name} / ${title} never warmed up on ${timeframe}`
        );
      }
    }
  }
});

test('log-log regression recovers a known power law and zero residual bands', async () => {
  const origin = 1230940800000;
  const source = bars(
    500,
    (i) => 3 * ((1609459200000 + i * DAY - origin) / DAY + 1) ** 2
  );
  const context = await new PineTS(source).run(
    BUILTIN_INDICATORS.find(
      (item) => item.name === 'Logarithmic Regression Bands'
    ).script
  );
  const expected = 3 * ((1609459200000 + 499 * DAY - origin) / DAY + 1) ** 2;
  assert.ok(Math.abs(last(context, 'Log-log fit') / expected - 1) < 0.000001);
  assert.ok(
    Math.abs(last(context, '+2 sigma') / last(context, '-2 sigma') - 1) < 0.001
  );
});

test('every public formula example compiles and executes in actual PineTS', async () => {
  const daily = bars(1600, (i) => 100 + i + Math.sin(i) * 5);
  const weekly = bars(240, (i) => 100 + i, 7 * DAY);
  const provider = {
    getMarketData: async (_ticker, timeframe) =>
      /W|w/.test(timeframe) ? weekly : daily,
    getSymbolInfo: async () => ({
      ticker: 'BTCUSDT',
      tickerid: 'BTCUSDT',
      prefix: 'binance',
      timezone: 'Etc/UTC',
      session: '24x7',
      type: 'crypto',
      mintick: 0.01
    }),
    configure: () => {}
  };
  for (const example of BUILTIN_INDICATORS) {
    const context = await new PineTS(provider, 'BTCUSDT', 'D', 1600).run(
      example.script
    );
    assert.ok(
      Object.keys(context.plots).length > 0,
      `${example.name} produced no plots`
    );
    if (example.name === '200-week Moving Average')
      assert.ok(
        context.plots['Weekly SMA'].data.some((point) =>
          Number.isFinite(point.value)
        ),
        '200-week warm-up never completed'
      );
  }
  const average = await new PineTS(provider, 'BTCUSDT', 'W', 240).run(
    BUILTIN_INDICATORS.find((item) => item.name === '200-week Moving Average')
      .script
  );
  assert.equal(last(average, 'Weekly SMA'), 239.5);
});

test('exchange metadata resolves the symbol used by weekly Pine indicators', async () => {
  const { BinanceMarketProvider } = await import('./provider.mjs');
  const market = new BinanceMarketProvider({
    pause: async () => {},
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          symbols: [
            {
              symbol: 'BTCUSDT',
              baseAsset: 'BTC',
              quoteAsset: 'USDT',
              status: 'TRADING',
              filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.01' }]
            }
          ]
        })
      )
  });
  const metadata = await market.getSymbolInfo('BTCUSDT');
  const daily = bars(1600, (i) => 100 + i);
  const weekly = bars(240, (i) => 100 + i, 7 * DAY);
  let weeklyRequests = 0;
  const provider = {
    configure() {},
    getSymbolInfo: async () => metadata,
    getMarketData: async (ticker, timeframe) => {
      if (/W|w/.test(timeframe)) {
        assert.equal(ticker, 'BTCUSDT');
        weeklyRequests++;
        return weekly;
      }
      return daily;
    }
  };
  const context = await new PineTS(provider, 'BTCUSDT', 'D', 1600).run(
    BUILTIN_INDICATORS.find((item) => item.name === 'Bull Market Support Band')
      .script
  );
  assert.ok(weeklyRequests > 0, 'weekly data was never requested');
  assert.ok(
    context.plots['Weekly SMA'].data.some((point) =>
      Number.isFinite(point.value)
    )
  );
});
