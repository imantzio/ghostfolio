import {
  parseCsv,
  parseImportedCsv,
  parsePeriod,
  fredInitialRelease,
  sealCredential,
  openCredential,
  validateSeriesQuery
} from './data.helpers';

describe('market analysis data safety', () => {
  it('parses quoted CSV and explicit availability without inventing OHLC', () => {
    expect(parseCsv('date,value,note\n2025-01-01,3,"a,b"')[0].note).toBe('a,b');
    const points = parseImportedCsv(
      'date,value,available_at\n2025-01-01,3,2025-01-04T10:00:00Z'
    );
    expect(points[0]).toEqual({
      observedAt: Date.parse('2025-01-01'),
      availableAt: Date.parse('2025-01-04T10:00:00Z'),
      time: Date.parse('2025-01-04T10:00:00Z'),
      value: 3
    });
    expect(
      parseImportedCsv('date,value\n2025-01-01,3')[0].availableAt
    ).toBeUndefined();
  });
  it('rejects invalid numbers, duplicate dates, backward availability and oversize imports', () => {
    for (const csv of [
      'date,value\n2025-01-01,Infinity',
      'date,value\n2025-01-01,1\n2025-01-01,2',
      'date,value,available_at\n2025-02-01,2,2025-01-01',
      'date,value\n2025-02-30,2'
    ])
      expect(() => parseImportedCsv(csv)).toThrow();
    expect(() =>
      parseImportedCsv('date,value\n' + '2025-01-01,1\n'.repeat(5001))
    ).toThrow();
  });
  it('uses monthly/weekly period ends and conservatively delays FRED first releases', () => {
    expect(parsePeriod('2025-01')).toBe(Date.parse('2025-02-01') - 1);
    expect(parsePeriod('2025-W01')).toBe(Date.parse('2025-01-06') - 1);
    const point = fredInitialRelease({
      date: '2025-01-01',
      value: '12',
      realtime_start: '2025-02-04'
    });
    expect(point?.time).toBe(Date.parse('2025-02-05'));
    expect(point?.observedAt).toBe(Date.parse('2025-01-01'));
    expect(
      fredInitialRelease({
        date: '2025-01-01',
        value: '.',
        realtime_start: '2025-02-04'
      })
    ).toBeUndefined();
  });
  it('binds authenticated encryption to user and provider', () => {
    const encrypted = sealCredential(
      { key: 'secret-key', secret: 'private' },
      'server-secret',
      'alice',
      'fred'
    );
    expect(JSON.stringify(encrypted)).not.toContain('secret-key');
    expect(
      openCredential(encrypted, 'server-secret', 'alice', 'fred').key
    ).toBe('secret-key');
    expect(() =>
      openCredential(encrypted, 'server-secret', 'bob', 'fred')
    ).toThrow();
    expect(() =>
      openCredential(encrypted, 'server-secret', 'alice', 'alpaca')
    ).toThrow();
  });
  it('bounds time ranges, limits, symbols and timeframe', () => {
    expect(
      validateSeriesQuery({
        symbol: 'FRED:WALCL',
        from: '1704067200000',
        to: '1735689600000',
        limit: '100'
      }).limit
    ).toBe(100);
    for (const patch of [
      { limit: '5001' },
      { symbol: 'https://localhost' },
      { timeframe: '1s' },
      { from: 'NaN' }
    ])
      expect(() =>
        validateSeriesQuery({ symbol: 'FRED:WALCL', ...patch })
      ).toThrow();
  });
});
