import { ConfigurationService } from '@ghostfolio/api/services/configuration/configuration.service';
import { DataProviderService } from '@ghostfolio/api/services/data-provider/data-provider.service';
import { PrismaService } from '@ghostfolio/api/services/prisma/prisma.service';
import { RedisCacheService } from '@ghostfolio/api/services/redis-cache/redis-cache.service';

import {
  BadRequestException,
  HttpException,
  Injectable,
  NotFoundException
} from '@nestjs/common';
import { DataSource, Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';

import {
  DAY,
  openCredential,
  parseDate,
  parseImportedCsv,
  sealCredential
} from './data.helpers';
import {
  curatedInstruments,
  describeInstrument,
  MarketAnalysisDataProviders
} from './data.providers';
import type {
  AnalysisCredential,
  AnalysisCredentialProvider,
  AnalysisInstrument,
  AnalysisPoint,
  AnalysisSeries,
  AnalysisSeriesQuery
} from './data.types';

interface ImportedSource {
  points: AnalysisPoint[];
  currency: string;
  unit: string;
  frequency: string;
}
const KEY_PROVIDERS: AnalysisCredentialProvider[] = [
  'fred',
  'alpaca',
  'coingecko'
];
@Injectable()
export class MarketAnalysisDataService {
  private active = 0;
  private readonly activeByUser = new Map<string, number>();
  private readonly rate = new Map<string, { started: number; count: number }>();
  public constructor(
    private readonly prisma: PrismaService,
    private readonly cache: RedisCacheService,
    private readonly configuration: ConfigurationService,
    private readonly providers: MarketAnalysisDataProviders,
    private readonly ghostfolio: DataProviderService
  ) {}
  private credentialProvider(provider: string): AnalysisCredentialProvider {
    if (!KEY_PROVIDERS.includes(provider as AnalysisCredentialProvider))
      throw new BadRequestException('Unknown credentials provider');
    return provider as AnalysisCredentialProvider;
  }
  private envCredential(
    provider: AnalysisCredentialProvider
  ): AnalysisCredential | undefined {
    const key =
      provider === 'fred'
        ? (process.env.API_KEY_FRED ?? process.env.FRED_API_KEY)
        : provider === 'alpaca'
          ? (process.env.API_KEY_ALPACA ?? process.env.ALPACA_API_KEY)
          : this.configuration.get('API_KEY_COINGECKO_DEMO');
    const secret =
      provider === 'alpaca'
        ? (process.env.API_SECRET_ALPACA ?? process.env.ALPACA_API_SECRET)
        : undefined;
    return key ? { key, ...(secret ? { secret } : {}) } : undefined;
  }
  public async credentialsStatus(
    userId: string
  ): Promise<Record<AnalysisCredentialProvider, boolean>> {
    const rows = await this.prisma.marketAnalysisDataSource.findMany({
      where: { userId, kind: 'CREDENTIAL' },
      select: { name: true }
    });
    return Object.fromEntries(
      KEY_PROVIDERS.map((id) => [
        id,
        rows.some((r) => r.name === id) || !!this.envCredential(id)
      ])
    ) as Record<AnalysisCredentialProvider, boolean>;
  }
  public async saveCredential(
    userId: string,
    rawProvider: string,
    data: AnalysisCredential
  ) {
    const provider = this.credentialProvider(rawProvider);
    if (
      !data ||
      typeof data.key !== 'string' ||
      data.key.trim().length < 8 ||
      data.key.length > 1024 ||
      /[\r\n\0]/.test(data.key) ||
      (provider === 'alpaca' &&
        (typeof data.secret !== 'string' || data.secret.length < 8)) ||
      (data.secret !== undefined &&
        (typeof data.secret !== 'string' ||
          data.secret.length > 1024 ||
          /[\r\n\0]/.test(data.secret)))
    )
      throw new BadRequestException('Invalid credentials');
    const contentJson = sealCredential(
      {
        key: data.key.trim(),
        ...(data.secret ? { secret: data.secret.trim() } : {})
      },
      this.configuration.get('JWT_SECRET_KEY'),
      userId,
      provider
    );
    await this.prisma.marketAnalysisDataSource.upsert({
      where: {
        userId_kind_name: { userId, kind: 'CREDENTIAL', name: provider }
      },
      create: { userId, kind: 'CREDENTIAL', name: provider, contentJson },
      update: { contentJson }
    });
    return { configured: true };
  }
  public async deleteCredential(userId: string, rawProvider: string) {
    const provider = this.credentialProvider(rawProvider);
    const { count } = await this.prisma.marketAnalysisDataSource.deleteMany({
      where: { userId, kind: 'CREDENTIAL', name: provider }
    });
    return { deleted: count > 0 };
  }
  private async credential(
    userId: string,
    provider: string
  ): Promise<AnalysisCredential | undefined> {
    if (!KEY_PROVIDERS.includes(provider as AnalysisCredentialProvider)) return;
    const row = await this.prisma.marketAnalysisDataSource.findFirst({
      where: { userId, kind: 'CREDENTIAL', name: provider }
    });
    if (!row) return this.envCredential(provider as AnalysisCredentialProvider);
    try {
      return openCredential(
        row.contentJson as unknown as { iv: string; tag: string; data: string },
        this.configuration.get('JWT_SECRET_KEY'),
        userId,
        provider
      );
    } catch {
      throw new BadRequestException(
        'Stored credentials cannot be decrypted. Re-enter this provider key.'
      );
    }
  }
  private importInstrument(row: {
    id: string;
    name: string;
    contentJson: unknown;
  }): AnalysisInstrument {
    const data = row.contentJson as ImportedSource;
    return {
      symbol: 'CSV:' + row.id,
      description: row.name,
      type: 'imported',
      kind: 'scalar',
      currency: data.currency,
      unit: data.unit,
      multiplier: 1,
      frequency: data.frequency,
      source: 'CSV',
      sourceUrl: '',
      license: 'Private user import; user supplied data and availability',
      pointInTime: data.points.every((p) => p.availableAt !== undefined)
    };
  }
  public async catalog(userId: string, rawQuery = '') {
    if (typeof rawQuery !== 'string' || rawQuery.length > 160)
      throw new BadRequestException('Search query too long');
    const query = rawQuery.trim(),
      configured = await this.credentialsStatus(userId);
    const imported = await this.prisma.marketAnalysisDataSource.findMany({
      where: { userId, kind: 'CSV' },
      take: 100,
      orderBy: { name: 'asc' }
    });
    let instruments = [
      ...curatedInstruments(),
      ...imported.map((r) => this.importInstrument(r))
    ];
    if (query.includes(':') && query.length <= 145) {
      const dynamic = describeInstrument(query);
      if (
        dynamic.source !== 'UNAVAILABLE' &&
        !instruments.some((i) => i.symbol === dynamic.symbol)
      )
        instruments.unshift(dynamic);
    }
    if (query)
      instruments = instruments.filter((i) =>
        (i.symbol + ' ' + i.description)
          .toLowerCase()
          .includes(query.toLowerCase())
      );
    return {
      instruments: instruments.slice(0, 100),
      providers: [
        ...['ecb', 'bis', 'coinmetrics', 'ghostfolio'].map((id) => ({
          id,
          configured: true,
          status: 'available',
          message:
            id === 'coinmetrics'
              ? 'Selected Community metrics, CC BY-NC 4.0, latest revised observations.'
              : id === 'ghostfolio'
                ? 'Existing Ghostfolio feed: scalar close history only.'
                : 'Keyless official API; historical publication timestamps unavailable.'
        })),
        ...KEY_PROVIDERS.map((id) => ({
          id,
          configured: configured[id],
          status: configured[id] ? 'configured' : 'requires_key',
          message: configured[id]
            ? 'Credentials configured; access is checked when data is requested.'
            : 'Create a free provider account and save your API credentials.'
        })),
        {
          id: 'csv',
          configured: true,
          status: 'available',
          message:
            'Private date,value CSV; available_at optional. No external service.'
        }
      ]
    };
  }
  public async importCsv(
    userId: string,
    data: {
      name: string;
      csv: string;
      currency?: string;
      unit?: string;
      frequency?: string;
    }
  ) {
    if (
      !data ||
      typeof data.name !== 'string' ||
      !data.name.trim() ||
      data.name.length > 120 ||
      (data.currency !== undefined && !/^[A-Z]{3}$/.test(data.currency)) ||
      (data.unit !== undefined &&
        (typeof data.unit !== 'string' || data.unit.length > 120)) ||
      (data.frequency !== undefined &&
        ![
          'daily',
          'weekly',
          'monthly',
          'quarterly',
          'yearly',
          'irregular'
        ].includes(data.frequency))
    )
      throw new BadRequestException('Invalid CSV metadata');
    const points = parseImportedCsv(data.csv);
    if (
      (await this.prisma.marketAnalysisDataSource.count({
        where: { userId, kind: 'CSV' }
      })) >= 100
    )
      throw new BadRequestException('Private import limit reached (100)');
    const contentJson = {
      points,
      currency: data.currency ?? '',
      unit: data.unit?.trim() || 'Unspecified scalar units (user import)',
      frequency: data.frequency ?? 'irregular'
    };
    try {
      const row = await this.prisma.marketAnalysisDataSource.create({
        data: {
          userId,
          kind: 'CSV',
          name: data.name.trim(),
          contentJson: contentJson as unknown as Prisma.InputJsonValue
        }
      });
      return this.importInstrument(row);
    } catch (error) {
      if (error?.code === 'P2002')
        throw new BadRequestException(
          'An import with this name already exists'
        );
      throw error;
    }
  }
  public async deleteImport(userId: string, id: string) {
    const { count } = await this.prisma.marketAnalysisDataSource.deleteMany({
      where: { userId, id, kind: 'CSV' }
    });
    if (!count) throw new NotFoundException();
    return { deleted: true };
  }
  private enter(userId: string) {
    const now = Date.now(),
      limit = this.rate.get(userId);
    if (!limit || now - limit.started >= 60_000) {
      if (this.rate.size >= 2000)
        for (const [id, rate] of this.rate)
          if (now - rate.started >= 60_000) this.rate.delete(id);
      if (this.rate.size >= 2000 && !this.rate.has(userId))
        throw new HttpException('Data service busy; retry later', 429);
      this.rate.set(userId, { started: now, count: 1 });
    } else if (++limit.count > 60)
      throw new HttpException('Market data limit: 60 requests per minute', 429);
    if (this.active >= 8 || (this.activeByUser.get(userId) ?? 0) >= 3)
      throw new HttpException(
        'Market data concurrency limit; retry later',
        429
      );
    this.active++;
    this.activeByUser.set(userId, (this.activeByUser.get(userId) ?? 0) + 1);
  }
  private leave(userId: string) {
    this.active--;
    const count = (this.activeByUser.get(userId) ?? 1) - 1;
    if (count > 0) this.activeByUser.set(userId, count);
    else this.activeByUser.delete(userId);
  }
  public async series(
    userId: string,
    query: AnalysisSeriesQuery
  ): Promise<AnalysisSeries> {
    this.enter(userId);
    try {
      if (query.symbol.startsWith('CSV:')) {
        const row = await this.prisma.marketAnalysisDataSource.findFirst({
          where: { userId, id: query.symbol.slice(4), kind: 'CSV' }
        });
        if (!row) throw new NotFoundException();
        const instrument = this.importInstrument(row),
          data = row.contentJson as unknown as ImportedSource;
        const points = data.points
          .filter((p) => p.time >= query.from && p.time <= query.to)
          .slice(-query.limit);
        return {
          instrument,
          points,
          status: {
            state: points.length ? 'historical' : 'missing',
            asOf: row.updatedAt.getTime()
          },
          warnings: instrument.pointInTime
            ? [
                'Publication dates supplied by the user; not independently verified.'
              ]
            : [
                'No complete publication dates in this import; not safe for point-in-time backtests.'
              ],
          timeSemantics: {
            mode: instrument.pointInTime ? 'availability' : 'observation',
            pointInTime: instrument.pointInTime,
            description:
              'Private user supplied date,value observations; available_at determines point time when provided.'
          }
        };
      }
      const instrument = describeInstrument(query.symbol);
      const credential = await this.credential(
        userId,
        instrument.source.toLowerCase()
      );
      const key =
        'market-analysis:data:v1:' +
        userId +
        ':' +
        createHash('sha256')
          .update(JSON.stringify([query, credential ?? null]))
          .digest('hex');
      try {
        const cached = await this.cache.get(key);
        if (cached) return JSON.parse(cached);
      } catch {
        /* Redis failure must not expose or block private data. */
      }
      let result: AnalysisSeries;
      if (instrument.source === 'GHOSTFOLIO')
        result = await this.ghostfolioSeries(query, instrument);
      else result = await this.providers.series(query, credential);
      const latest = result.points?.at(-1)?.time ?? result.bars?.at(-1)?.time;
      const frequency = result.instrument.frequency;
      const staleAfter = /annual|yearly/.test(frequency)
        ? 800 * DAY
        : frequency.includes('quarterly')
          ? 200 * DAY
          : frequency.includes('monthly')
            ? 100 * DAY
            : frequency.includes('weekly')
              ? 28 * DAY
              : 14 * DAY;
      if (
        latest !== undefined &&
        result.status.state === 'historical' &&
        query.to > Date.now() - DAY &&
        latest < Date.now() - staleAfter
      )
        result.status = {
          state: 'stale',
          message:
            'The provider has no recent observation within its expected publication window.',
          asOf: result.status.asOf
        };
      if (
        result.status.state !== 'unavailable' &&
        result.status.state !== 'requires_key'
      )
        try {
          await this.cache.set(key, JSON.stringify(result), 300_000);
        } catch {}
      return result;
    } finally {
      this.leave(userId);
    }
  }
  private async ghostfolioSeries(
    query: AnalysisSeriesQuery,
    instrument: AnalysisInstrument
  ): Promise<AnalysisSeries> {
    try {
      const provider = this.ghostfolio.getDataProvider(DataSource.YAHOO);
      const request = provider.getHistorical({
        symbol: query.symbol.slice(6),
        from: new Date(query.from),
        to: new Date(query.to),
        requestTimeout: 8000
      });
      let timeout: ReturnType<typeof setTimeout>;
      const result = await Promise.race([
        request,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Timeout')), 9000);
        })
      ]).finally(() => clearTimeout(timeout));
      const points = Object.entries(result)
        .map(([date, value]) => ({
          time: parseDate(date) + DAY,
          observedAt: parseDate(date),
          value: value.marketPrice
        }))
        .filter(
          (p) =>
            Number.isFinite(p.value) &&
            p.time >= query.from &&
            p.time <= query.to
        )
        .sort((a, b) => a.time - b.time)
        .slice(-query.limit);
      return {
        instrument,
        points,
        status: {
          state: points.length ? 'historical' : 'missing',
          asOf: Date.now()
        },
        warnings: [
          'Scalar close data via the existing Ghostfolio feed. No traded OHLCV supplied. Currency/units should be verified against the asset profile.'
        ],
        timeSemantics: {
          mode: 'observation',
          pointInTime: false,
          description:
            'Latest scalar close values placed after their UTC observation day; publication timestamps and revisions not archived.'
        }
      };
    } catch {
      return {
        instrument,
        points: [],
        status: {
          state: 'unavailable',
          message: 'Existing Ghostfolio data feed unavailable for this symbol.'
        },
        warnings: [],
        timeSemantics: {
          mode: 'observation',
          pointInTime: false,
          description: 'Scalar close data only.'
        }
      };
    }
  }
}
