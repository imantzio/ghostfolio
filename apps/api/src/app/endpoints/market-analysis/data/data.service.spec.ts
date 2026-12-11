import { validateSeriesQuery } from './data.helpers';
import { MarketAnalysisDataProviders } from './data.providers';
import { MarketAnalysisDataService } from './data.service';

describe('private market data persistence', () => {
  let service: MarketAnalysisDataService;
  let rows: any[];
  let upstream: MarketAnalysisDataProviders;
  beforeEach(() => {
    rows = [];
    const matches = (row, where) =>
      Object.entries(where).every(([key, value]) => row[key] === value);
    const prisma = {
      marketAnalysisDataSource: {
        findMany: async ({ where }) =>
          rows.filter((row) => matches(row, where)),
        findFirst: async ({ where }) => rows.find((row) => matches(row, where)),
        count: async ({ where }) =>
          rows.filter((row) => matches(row, where)).length,
        create: async ({ data }) => {
          const row = {
            ...data,
            id: 'csv-' + rows.length,
            updatedAt: new Date()
          };
          rows.push(row);
          return row;
        },
        upsert: async ({ where, create, update }) => {
          let row = rows.find((r) => matches(r, where.userId_kind_name));
          if (row) Object.assign(row, update);
          else {
            row = {
              ...create,
              id: 'key-' + rows.length,
              updatedAt: new Date()
            };
            rows.push(row);
          }
          return row;
        },
        deleteMany: async ({ where }) => {
          const selected = rows.filter((r) => matches(r, where));
          rows = rows.filter((r) => !selected.includes(r));
          return { count: selected.length };
        }
      }
    };
    upstream = new MarketAnalysisDataProviders();
    const cache = {
      get: jest.fn().mockResolvedValue(undefined),
      set: jest.fn().mockResolvedValue(undefined)
    };
    service = new MarketAnalysisDataService(
      prisma as any,
      cache as any,
      {
        get: (key) => (key === 'JWT_SECRET_KEY' ? 'server-secret' : '')
      } as any,
      upstream,
      { getDataProvider: () => ({ getHistorical: async () => ({}) }) } as any
    );
  });
  it('encrypts credentials and only returns configuration flags', async () => {
    await service.saveCredential('alice', 'fred', { key: 'secret-key' });
    expect(JSON.stringify(rows)).not.toContain('secret-key');
    expect(await service.credentialsStatus('alice')).toEqual({
      fred: true,
      alpaca: false,
      coingecko: false
    });
    expect(await service.credentialsStatus('bob')).toEqual({
      fred: false,
      alpaca: false,
      coingecko: false
    });
    expect(await service.deleteCredential('bob', 'fred')).toEqual({
      deleted: false
    });
    expect((await service.credentialsStatus('alice')).fred).toBe(true);
  });
  it('isolates imported records by owner and exposes scalar points only', async () => {
    const item = await service.importCsv('alice', {
      name: 'Private series',
      csv: 'date,value,available_at\n2025-01-01,2,2025-01-03',
      unit: 'Millions of USD',
      currency: 'USD'
    });
    const q = validateSeriesQuery({
      symbol: item.symbol,
      from: Date.parse('2025-01-01'),
      to: Date.parse('2025-02-01')
    });
    const result = await service.series('alice', q);
    expect(result.points?.[0].value).toBe(2);
    expect(result.instrument.unit).toBe('Millions of USD');
    expect(result.bars).toBeUndefined();
    await expect(service.series('bob', q)).rejects.toThrow();
    await expect(
      service.deleteImport('bob', item.symbol.slice(4))
    ).rejects.toThrow();
    expect(
      (await service.catalog('bob', '')).instruments.find(
        (i) => i.symbol === item.symbol
      )
    ).toBeUndefined();
  });
  it('makes no network call without a free API key and does not expose ciphertext', async () => {
    const fetch = jest.spyOn(upstream, 'fetchText');
    const result = await service.series(
      'alice',
      validateSeriesQuery({ symbol: 'FRED:WALCL' })
    );
    expect(result.status.state).toBe('requires_key');
    expect(fetch).not.toHaveBeenCalled();
    const catalog = await service.catalog('alice', 'FRED:WALCL');
    expect(catalog.instruments[0].symbol).toBe('FRED:WALCL');
    expect(JSON.stringify(catalog)).not.toContain('cipher');
  });
});
