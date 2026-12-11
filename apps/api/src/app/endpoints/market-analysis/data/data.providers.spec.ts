import { validateSeriesQuery } from './data.helpers';
import { MarketAnalysisDataProviders } from './data.providers';

describe('official provider normalization', () => {
  const query = (symbol: string) =>
    validateSeriesQuery({
      symbol,
      from: Date.parse('2025-01-01'),
      to: Date.parse('2025-03-01')
    });
  it('keeps ECB weekly native units and unknown publication explicit', async () => {
    const providers = new MarketAnalysisDataProviders();
    jest
      .spyOn(providers, 'fetchText')
      .mockResolvedValue(
        'TIME_PERIOD,OBS_VALUE,UNIT,UNIT_MULT\n2025-W01,6500000,EUR,6'
      );
    const result = await providers.series(
      query('ECB:ILM.W.U2.C.T000000.Z5.Z01')
    );
    expect(result.instrument.multiplier).toBe(1e6);
    expect(result.points?.[0].value).toBe(6500000);
    expect(result.points?.[0].availableAt).toBeUndefined();
    expect(result.timeSemantics.pointInTime).toBe(false);
    expect(result.bars).toBeUndefined();
  });
  it('uses exact BIS monthly key without weekly aliases', async () => {
    const providers = new MarketAnalysisDataProviders();
    jest
      .spyOn(providers, 'fetchText')
      .mockResolvedValue(
        'FREQ,REF_AREA,UNIT_MEASURE,CURRENCY,UNIT_MULT,TIME_PERIOD,OBS_VALUE\nM,CN,XDC,CNY,9,2025-01,47000'
      );
    const result = await providers.series(
      query('BIS:WS_CBTA:M.CN.B.XDC.CNY.N')
    );
    expect(result.instrument.frequency).toBe('monthly');
    expect(result.instrument.multiplier).toBe(1e9);
    expect(result.points?.[0].time).toBe(Date.parse('2025-02-01') - 1);
    expect(
      (await providers.series(query('ECONOMICS:CNCBBS'))).status.state
    ).toBe('unavailable');
  });
  it('does not request a keyed source when credentials are absent', async () => {
    const providers = new MarketAnalysisDataProviders();
    const fetch = jest.spyOn(providers, 'fetchText');
    expect((await providers.series(query('FRED:WALCL'))).status.state).toBe(
      'requires_key'
    );
    expect(fetch).not.toHaveBeenCalled();
  });
  it('uses FRED initial release dates and never backdates to the observed period', async () => {
    const providers = new MarketAnalysisDataProviders();
    const fetch = jest
      .spyOn(providers, 'fetchText')
      .mockResolvedValueOnce(
        JSON.stringify({
          seriess: [
            {
              title: 'Assets',
              units: 'Millions of U.S. Dollars',
              frequency: 'Weekly',
              notes: 'Source attribution'
            }
          ]
        })
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          observations: [
            { date: '2025-01-01', value: '12', realtime_start: '2025-01-03' }
          ]
        })
      );
    const result = await providers.series(query('FRED:WALCL'), {
      key: 'fred-key'
    });
    expect(result.points?.[0].time).toBe(Date.parse('2025-01-04'));
    expect(result.points?.[0].value).toBe(12);
    expect(result.instrument.multiplier).toBe(1e6);
    expect(fetch.mock.calls[1][0].searchParams.get('output_type')).toBe('4');
    expect(fetch.mock.calls[1][0].searchParams.get('realtime_start')).toBe(
      '1776-07-04'
    );
  });
  it('returns unavailable safely on upstream failures without leaking credentials', async () => {
    const providers = new MarketAnalysisDataProviders();
    jest
      .spyOn(providers, 'fetchText')
      .mockRejectedValue(new Error('secret-key upstream error'));
    const result = await providers.series(query('ALPACA:SPY'), {
      key: 'secret-key',
      secret: 'private'
    });
    expect(result.status.state).toBe('unavailable');
    expect(JSON.stringify(result)).not.toContain('secret-key');
  });
});
describe('pagination and point availability', () => {
  const q = (symbol: string) =>
    validateSeriesQuery({
      symbol,
      from: Date.parse('2025-01-01'),
      to: Date.parse('2025-03-01')
    });
  it('paginates Coin Metrics only on its fixed official endpoint', async () => {
    const providers = new MarketAnalysisDataProviders();
    const fetch = jest
      .spyOn(providers, 'fetchText')
      .mockResolvedValueOnce(
        JSON.stringify({
          data: [{ time: '2025-01-01T00:00:00Z', PriceUSD: '1' }],
          next_page_url:
            'https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?next_page_token=next'
        })
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          data: [{ time: '2025-01-02T00:00:00Z', PriceUSD: '2' }]
        })
      );
    const result = await providers.series(q('CM:btc:PriceUSD'));
    expect(result.points?.map((p) => p.value)).toEqual([1, 2]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('rejects hostile pagination and unknown onchain metrics', async () => {
    const providers = new MarketAnalysisDataProviders();
    const fetch = jest
      .spyOn(providers, 'fetchText')
      .mockResolvedValue(
        JSON.stringify({ data: [], next_page_url: 'http://127.0.0.1/private' })
      );
    expect((await providers.series(q('CM:btc:PriceUSD'))).status.state).toBe(
      'unavailable'
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await providers.series(q('CM:btc:CapRealUSD'))).status.state).toBe(
      'unavailable'
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('keeps only the latest observation when archive inception releases share an availability date', async () => {
    const providers = new MarketAnalysisDataProviders();
    const fetch = jest
      .spyOn(providers, 'fetchText')
      .mockResolvedValueOnce(
        JSON.stringify({
          seriess: [
            {
              title: 'USD per EUR',
              units: 'U.S. Dollars to One Euro',
              frequency: 'Daily'
            }
          ]
        })
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          count: 2,
          observations: [
            { date: '2025-01-02', value: '1.04', realtime_start: '2025-01-04' }
          ]
        })
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          count: 2,
          observations: [
            { date: '2025-01-01', value: '1.03', realtime_start: '2025-01-04' }
          ]
        })
      );
    const result = await providers.series(q('FRED:DEXUSEU'), {
      key: 'fred-key'
    });
    expect(result.instrument.currency).toBe('USD');
    expect(result.points).toHaveLength(1);
    expect(result.points?.[0].value).toBe(1.04);
    expect(fetch.mock.calls[2][0].searchParams.get('offset')).toBe('1');
  });
  it('rejects non-provider URLs before a request is attempted', async () => {
    const providers = new MarketAnalysisDataProviders();
    await expect(
      providers.fetchText(new URL('https://localhost/'))
    ).rejects.toThrow('Unsupported provider host');
    await expect(
      providers.fetchText(new URL('http://data-api.ecb.europa.eu/'))
    ).rejects.toThrow('Unsupported provider host');
  });
});
describe('daily scalar timestamps', () => {
  it('places an ECB reference observation after its UTC day without claiming publication knowledge', async () => {
    const providers = new MarketAnalysisDataProviders();
    jest
      .spyOn(providers, 'fetchText')
      .mockResolvedValue('TIME_PERIOD,OBS_VALUE\n2025-01-01,1.04');
    const result = await providers.series(
      validateSeriesQuery({
        symbol: 'ECB:EURUSD',
        from: Date.parse('2025-01-01'),
        to: Date.parse('2025-01-03')
      })
    );
    expect(result.points?.[0].observedAt).toBe(Date.parse('2025-01-01'));
    expect(result.points?.[0].time).toBe(Date.parse('2025-01-02'));
    expect(result.points?.[0].availableAt).toBeUndefined();
    expect(result.instrument.pointInTime).toBe(false);
  });
});
