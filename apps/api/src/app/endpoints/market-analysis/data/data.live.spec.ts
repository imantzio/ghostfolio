import { readFileSync } from 'node:fs';

import { DAY, validateSeriesQuery } from './data.helpers';
import { MarketAnalysisDataProviders } from './data.providers';

const live =
  process.env.MARKET_ANALYSIS_LIVE_TESTS === '1' ? describe : describe.skip;
live('official provider live smoke (opt-in, no secret output)', () => {
  jest.setTimeout(60_000);
  for (const symbol of [
    'ECB:ILM.W.U2.C.T000000.Z5.Z01',
    'ECB:EURUSD',
    'BIS:CN',
    'COINMETRICS:btc:PriceUSD'
  ]) {
    it('serves native scalar observations for ' + symbol, async () => {
      const providers = new MarketAnalysisDataProviders();
      const started = Date.now();
      const response = await providers.series(
        validateSeriesQuery({
          symbol,
          from: Date.now() - 150 * DAY,
          to: Date.now(),
          limit: 300
        })
      );
      expect(response.status.state).toBe('historical');
      expect(response.points?.length).toBeGreaterThan(0);
      expect(response.instrument.kind).toBe('scalar');
      expect(response.bars).toBeUndefined();
      expect(response.timeSemantics.pointInTime).toBe(false);
      console.info(
        symbol +
          ': ' +
          response.points!.length +
          ' points, ' +
          (Date.now() - started) +
          ' ms'
      );
    });
  }
});

const fredLive = process.env.MARKET_ANALYSIS_FRED_KEY_FILE
  ? live
  : describe.skip;
fredLive('FRED private-key live check', () => {
  jest.setTimeout(60_000);
  it('serves availability-aligned WALCL initial releases in native units', async () => {
    const key = readFileSync(
      process.env.MARKET_ANALYSIS_FRED_KEY_FILE,
      'utf8'
    ).trim();
    const providers = new MarketAnalysisDataProviders();
    const result = await providers.series(
      validateSeriesQuery({
        symbol: 'FRED:WALCL',
        from: Date.now() - 400 * DAY,
        to: Date.now(),
        limit: 100
      }),
      { key }
    );
    expect(result.status.state).toBe('historical');
    expect(result.points?.length).toBeGreaterThan(20);
    expect(result.instrument.multiplier).toBe(1e6);
    expect(result.timeSemantics.pointInTime).toBe(true);
    expect(
      result.points!.every(
        (point) =>
          point.availableAt === point.time && point.time > point.observedAt
      )
    ).toBe(true);
    console.info(
      'FRED WALCL: ' +
        result.points!.length +
        ' initial-release points; key not logged'
    );
  });
});
