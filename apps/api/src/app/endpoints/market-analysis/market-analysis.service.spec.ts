import { PrismaService } from '@ghostfolio/api/services/prisma/prisma.service';

import { MarketAnalysisService } from './market-analysis.service';

describe('market analysis ownership and revisions', () => {
  const record = {
    id: 'alice-script',
    userId: 'alice',
    kind: 'SCRIPT' as const,
    name: 'Private script',
    version: 3,
    content: { source: '//@version=6\nindicator("A")\nplot(close)' }
  };
  let service: MarketAnalysisService;
  let rows: (typeof record)[];

  beforeEach(() => {
    rows = [structuredClone(record)];
    const matches = (row: typeof record, where: Record<string, unknown>) =>
      Object.entries(where).every(([key, value]) => row[key] === value);
    service = new MarketAnalysisService({
      marketAnalysisDocument: {
        findFirst: async ({ where }) => rows.find((row) => matches(row, where)),
        findMany: async ({ where }) =>
          rows.filter((row) => matches(row, where)),
        count: async ({ where }) =>
          rows.filter((row) => matches(row, where)).length,
        updateManyAndReturn: async ({ where, data }) => {
          const selected = rows.filter((row) => matches(row, where));
          selected.forEach((row) =>
            Object.assign(row, data, { version: row.version + 1 })
          );
          return structuredClone(selected);
        },
        deleteMany: async ({ where }) => {
          const selected = rows.filter((row) => matches(row, where));
          rows = rows.filter((row) => !selected.includes(row));
          return { count: selected.length };
        }
      }
    } as unknown as PrismaService);
  });

  it('does not disclose or change another user document by known id', async () => {
    expect(await service.list('bob')).toEqual([]);
    await expect(service.get('bob', record.id)).rejects.toThrow();
    await expect(
      service.save('bob', { ...record, version: 3 }, record.id)
    ).rejects.toThrow();
    await expect(service.delete('bob', record.id)).rejects.toThrow();
    expect((await service.get('alice', record.id)).name).toBe('Private script');
  });

  it('rejects stale updates and preserves the previous source', async () => {
    await expect(
      service.save('alice', { ...record, version: 2, name: 'Stale' }, record.id)
    ).rejects.toThrow();
    expect((await service.get('alice', record.id)).name).toBe('Private script');
    const updated = await service.save(
      'alice',
      { ...record, name: 'Renamed' },
      record.id
    );
    expect(updated.version).toBe(4);
    expect(updated.content).toEqual({ source: record.content.source });
  });
});
