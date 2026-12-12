import assert from 'node:assert/strict';
import { test } from 'node:test';

import { statusForMarket } from './market-status.mjs';

test('a late Binance timeout cannot label a BIS chart or raise its data error', () => {
  const result = statusForMarket(
    {
      state: 'error',
      providerId: 'BINANCE',
      ticker: 'BTCUSDT',
      timeframe: 'D',
      message: 'signal timed out'
    },
    { symbol: 'BIS:WS_CBTA:M.XM.B.XDC.EUR.N', provider: 'bis', timeframe: 'M' }
  );
  assert.equal(result, null);
});
test('a previous timeframe error cannot overwrite the current chart status', () => {
  assert.equal(
    statusForMarket(
      {
        state: 'error',
        providerId: 'BINANCE',
        ticker: 'BTCUSDT',
        timeframe: 'D'
      },
      { symbol: 'binance:BTCUSDT', timeframe: 'W' }
    ),
    null
  );
});
test('real timeouts for the active market stay visible with a useful message', () => {
  const result = statusForMarket(
    {
      state: 'error',
      providerId: 'BINANCE',
      ticker: 'BTCUSDT',
      timeframe: 'D',
      message: 'signal timed out'
    },
    { symbol: 'binance:BTCUSDT', timeframe: '1D' }
  );
  assert.equal(result.state, 'error');
  assert.equal(result.symbol, 'BINANCE:BTCUSDT');
  assert.match(result.message, /BTCUSDT.*timed out/);
});
test('backend data status keeps the actual source and qualified symbol', () => {
  const result = statusForMarket(
    { state: 'historical', symbol: 'BIS:US', provider: 'BIS', timeframe: 'M' },
    { symbol: 'bis:US', provider: 'bis', timeframe: '1M' }
  );
  assert.equal(result.provider, 'BIS');
  assert.equal(result.symbol, 'BIS:US');
});

test('actual active-feed recovery clears only the data error; connecting does not', () => {
  const market = { symbol: 'BINANCE:BTCUSDT', timeframe: 'D' };
  for (const state of ['live', 'historical', 'stale'])
    assert.equal(
      statusForMarket(
        { state, providerId: 'BINANCE', ticker: 'BTCUSDT', timeframe: 'D' },
        market
      ).clearError,
      true
    );
  assert.equal(
    statusForMarket(
      {
        state: 'connecting',
        providerId: 'BINANCE',
        ticker: 'BTCUSDT',
        timeframe: 'D'
      },
      market
    ).clearError,
    false
  );
});
