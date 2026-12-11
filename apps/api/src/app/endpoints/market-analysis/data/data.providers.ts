import { Injectable } from '@nestjs/common';

import {
  DAY,
  fredInitialRelease,
  parseCsv,
  parseDate,
  parsePeriod
} from './data.helpers';
import type {
  AnalysisCredential,
  AnalysisInstrument,
  AnalysisPoint,
  AnalysisSeries,
  AnalysisSeriesQuery
} from './data.types';

const ECB = 'https://data-api.ecb.europa.eu/service/data/';
const BIS = 'https://stats.bis.org/api/v2/data/dataflow/BIS/WS_CBTA/1.0/';
const CM = 'https://community-api.coinmetrics.io/v4/';
const FRED = 'https://api.stlouisfed.org/fred/';
const ALPACA = 'https://data.alpaca.markets/v2/stocks/bars';
const CG = 'https://api.coingecko.com/api/v3/';
const COUNTRIES = {
  US: 'USD',
  XM: 'EUR',
  JP: 'JPY',
  CN: 'CNY',
  GB: 'GBP',
  CA: 'CAD',
  AU: 'AUD',
  NZ: 'NZD'
};
const CM_METRICS = [
  'PriceUSD',
  'CapMrktCurUSD',
  'AdrActCnt',
  'TxCnt',
  'SplyCur'
];
const FRED_SYMBOLS = [
  'WALCL',
  'WDTGAL',
  'RRPONTSYD',
  'ECBASSETSW',
  'JPNASSETS',
  'DFF',
  'DGS2',
  'DGS10',
  'BAA10Y',
  'DEXUSEU',
  'DEXJPUS',
  'DEXCHUS',
  'DEXUSUK',
  'DEXCAUS',
  'DEXUSAL',
  'DEXUSNZ',
  'CPIAUCSL',
  'UNRATE',
  'GDP',
  'M2SL',
  'DTWEXBGS'
];
const fxPairs = [
  'EURUSD',
  'JPYUSD',
  'CNYUSD',
  'GBPUSD',
  'CADUSD',
  'AUDUSD',
  'NZDUSD'
];
function instrument(
  symbol: string,
  source: string,
  extra: Partial<AnalysisInstrument> = {}
): AnalysisInstrument {
  return {
    symbol,
    description: symbol,
    type: 'macro',
    kind: 'scalar',
    currency: '',
    unit: 'provider native units',
    multiplier: 1,
    frequency: 'provider native frequency',
    source,
    sourceUrl: '',
    license: 'Provider terms; retain source attribution',
    pointInTime: false,
    ...extra
  };
}
export function describeInstrument(symbol: string): AnalysisInstrument {
  if (symbol === 'ECB:ILM.W.U2.C.T000000.Z5.Z01')
    return instrument(symbol, 'ECB', {
      description: 'Eurosystem total assets (weekly)',
      currency: 'EUR',
      unit: 'Millions of EUR',
      multiplier: 1e6,
      frequency: 'weekly',
      sourceUrl:
        'https://data.ecb.europa.eu/data/datasets/ILM/ILM.W.U2.C.T000000.Z5.Z01',
      license: 'ECB statistical data; source attribution required'
    });
  if (/^ECB:EXR.D.[A-Z]{3}.EUR.SP00.A$/.test(symbol))
    return instrument(symbol, 'ECB', {
      description: symbol.slice(10, 13) + ' per EUR daily reference rate',
      type: 'forex',
      currency: symbol.split('.')[2],
      unit: 'currency units per EUR',
      frequency: 'daily',
      sourceUrl: 'https://data.ecb.europa.eu/data/datasets/EXR'
    });
  if (
    /^(ECB|FX_IDC):[A-Z]{6}$/.test(symbol) &&
    fxPairs.includes(symbol.split(':')[1])
  )
    return instrument(symbol, 'ECB', {
      description: symbol.split(':')[1] + ' ECB daily reference cross rate',
      type: 'forex',
      currency: 'USD',
      unit: 'USD per one base currency',
      frequency: 'daily',
      sourceUrl: 'https://data.ecb.europa.eu/data/datasets/EXR'
    });
  const country =
    /^BIS:(?:WS_CBTA:M\.)?([A-Z]{2})(?:\.B\.XDC\.[A-Z]{3}\.N)?$/.exec(
      symbol
    )?.[1];
  if (
    country &&
    COUNTRIES[country] &&
    (symbol === 'BIS:' + country ||
      symbol ===
        'BIS:WS_CBTA:M.' + country + '.B.XDC.' + COUNTRIES[country] + '.N')
  )
    return instrument(symbol, 'BIS', {
      description:
        country + ' central bank total assets (monthly, BIS-spliced)',
      currency: COUNTRIES[country],
      unit: 'Billions of ' + COUNTRIES[country],
      multiplier: 1e9,
      frequency: 'monthly',
      sourceUrl: 'https://data.bis.org/topics/CBTA',
      license: 'BIS terms of permitted use; cite BIS and original central bank'
    });
  if (/^FRED:[A-Z0-9_]{1,60}$/.test(symbol))
    return instrument(symbol, 'FRED', {
      description: symbol.slice(5) + ' initial-release observations',
      sourceUrl: 'https://fred.stlouisfed.org/series/' + symbol.slice(5),
      pointInTime: true
    });
  const metric =
    /^(?:COINMETRICS|CM):([A-Za-z0-9]{1,20})[/:]([A-Za-z0-9]{1,30})$/.exec(
      symbol
    );
  if (metric && CM_METRICS.includes(metric[2]))
    return instrument(symbol, 'COINMETRICS', {
      description: metric[1] + ' ' + metric[2] + ' (Community)',
      type: 'crypto',
      frequency: 'daily',
      currency: metric[2].endsWith('USD') ? 'USD' : '',
      unit: metric[2].endsWith('USD')
        ? 'USD'
        : metric[2] === 'SplyCur'
          ? 'native coins'
          : 'count',
      sourceUrl:
        'https://kb.talostrading.com/coinmetrics/packages/coin-metrics-community-data',
      license: 'CC BY-NC 4.0; attribution, noncommercial use'
    });
  if (/^ALPACA:[A-Z][A-Z0-9.-]{0,14}$/.test(symbol))
    return instrument(symbol, 'ALPACA', {
      description: symbol.slice(7) + ' US stock/ETF, IEX feed',
      kind: 'ohlcv',
      type: 'equity',
      currency: 'USD',
      unit: 'USD per share',
      frequency: 'daily',
      sourceUrl: 'https://docs.alpaca.markets/us/reference/stockbars',
      pointInTime: false
    });
  if (/^COINGECKO:[a-z0-9-]{1,80}$/.test(symbol))
    return instrument(symbol, 'COINGECKO', {
      description: symbol.slice(10) + ' daily aggregate price',
      type: 'crypto',
      frequency: 'daily',
      currency: 'USD',
      unit: 'USD',
      sourceUrl:
        'https://docs.coingecko.com/demo/reference/coins-id-market-chart',
      license: 'CoinGecko API terms; attribution required'
    });
  if (/^YAHOO:[A-Za-z0-9.^=-]{1,40}$/.test(symbol))
    return instrument(symbol, 'GHOSTFOLIO', {
      description: symbol.slice(6) + ' Ghostfolio close series',
      type: 'market',
      frequency: 'daily',
      sourceUrl: 'https://finance.yahoo.com/',
      license:
        'Existing Ghostfolio feed; Yahoo terms apply; no official API or redistribution rights asserted'
    });
  return instrument(symbol, 'UNAVAILABLE', {
    description: 'Unsupported instrument'
  });
}
export function curatedInstruments(): AnalysisInstrument[] {
  return [
    'ECB:ILM.W.U2.C.T000000.Z5.Z01',
    'ECB:EXR.D.USD.EUR.SP00.A',
    ...fxPairs.map((pair) => 'ECB:' + pair),
    ...Object.entries(COUNTRIES).map(
      ([country, ccy]) => 'BIS:WS_CBTA:M.' + country + '.B.XDC.' + ccy + '.N'
    ),
    ...FRED_SYMBOLS.map((id) => 'FRED:' + id),
    ...['PriceUSD', 'CapMrktCurUSD', 'AdrActCnt'].map(
      (metric) => 'COINMETRICS:btc:' + metric
    ),
    'ALPACA:SPY',
    'ALPACA:AAPL',
    'COINGECKO:bitcoin',
    'YAHOO:SPY'
  ].map(describeInstrument);
}
function nativeMetadata(units: string) {
  const numerator = units.split(/\s+to\s+/i)[0];
  return {
    unit: units,
    multiplier: /100 Million/i.test(units)
      ? 1e8
      : /Millions/i.test(units)
        ? 1e6
        : /Billions/i.test(units)
          ? 1e9
          : /Trillions/i.test(units)
            ? 1e12
            : 1,
    currency: /Yen/i.test(numerator)
      ? 'JPY'
      : /Euro/i.test(numerator)
        ? 'EUR'
        : /U.S. Dollar|US Dollar/i.test(numerator)
          ? 'USD'
          : /Chinese Yuan/i.test(numerator)
            ? 'CNY'
            : /Canadian Dollar/i.test(numerator)
              ? 'CAD'
              : /Pound/i.test(numerator)
                ? 'GBP'
                : ''
  };
}
function scalarResult(
  item: AnalysisInstrument,
  points: AnalysisPoint[],
  warnings: string[] = []
): AnalysisSeries {
  return {
    instrument: item,
    points:
      !item.pointInTime && item.frequency === 'daily'
        ? points.map((point) => ({
            ...point,
            time: Math.floor(point.time / DAY) * DAY + DAY
          }))
        : points,
    status: {
      state: points.length ? 'historical' : 'missing',
      asOf: Date.now()
    },
    warnings,
    timeSemantics: {
      mode: item.pointInTime ? 'availability' : 'observation',
      pointInTime: item.pointInTime,
      description: item.pointInTime
        ? 'Initial release available from the next UTC day after ALFRED vintage date. Subsequent revisions excluded; not a full revision archive.'
        : 'Latest revised values at observation period ends (daily observations placed after their UTC day); historical publication timestamps unknown. Not safe for point-in-time backtests.'
    }
  };
}
@Injectable()
export class MarketAnalysisDataProviders {
  private readonly quotas = new Map<
    string,
    { started: number; count: number }
  >();
  /** Fixed hosts only; redirects, unbounded bodies and credential-bearing errors are rejected. */
  public async fetchText(
    url: URL,
    headers: Record<string, string> = {}
  ): Promise<string> {
    if (
      ![
        'data-api.ecb.europa.eu',
        'stats.bis.org',
        'community-api.coinmetrics.io',
        'api.stlouisfed.org',
        'data.alpaca.markets',
        'api.coingecko.com'
      ].includes(url.hostname) ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      (url.port && url.port !== '443')
    )
      throw new Error('Unsupported provider host');
    const now = Date.now(),
      metric = url.hostname === 'community-api.coinmetrics.io';
    const window = metric ? 6000 : 60000,
      maximum = metric ? 9 : 90;
    const quota = this.quotas.get(url.hostname);
    if (!quota || now - quota.started >= window)
      this.quotas.set(url.hostname, { started: now, count: 1 });
    else if (++quota.count > maximum)
      throw new Error('Provider request budget reached');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(url, {
        headers,
        redirect: 'error',
        signal: controller.signal
      });
      if (!response.ok || !response.body)
        throw new Error('Provider request failed');
      const reader = response.body.getReader(),
        chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 4 * 1024 * 1024) {
          await reader.cancel();
          throw new Error('Provider response too large');
        }
        chunks.push(value);
      }
      return Buffer.concat(chunks).toString('utf8');
    } finally {
      clearTimeout(timeout);
    }
  }
  public async series(
    query: AnalysisSeriesQuery,
    credential?: AnalysisCredential
  ): Promise<AnalysisSeries> {
    const item = describeInstrument(query.symbol);
    const missing = (
      state: 'requires_key' | 'unavailable',
      message: string
    ): AnalysisSeries => ({
      ...scalarResult(item, []),
      status: { state, message }
    });
    if (item.source === 'UNAVAILABLE')
      return missing(
        'unavailable',
        query.symbol.startsWith('ECONOMICS:')
          ? 'TradingView ECONOMICS symbols are not an API source. Choose an explicit BIS monthly, ECB weekly, FRED series or private CSV; frequencies and units differ.'
          : query.symbol === 'TVC:DXY'
            ? 'ICE DXY data is not supplied. FRED:DTWEXBGS is a different broad dollar index, not an equivalent.'
            : 'Unsupported symbol. Use the catalog for qualified official sources.'
      );
    if (
      ['FRED', 'ALPACA', 'COINGECKO'].includes(item.source) &&
      !credential?.key
    )
      return missing(
        'requires_key',
        'Configure your free ' +
          item.source +
          ' API credentials in Market Analysis.'
      );
    try {
      let result: AnalysisSeries;
      if (item.source === 'ECB') result = await this.ecb(query, item);
      else if (item.source === 'BIS') result = await this.bis(query, item);
      else if (item.source === 'FRED')
        result = await this.fred(query, item, credential!);
      else if (item.source === 'COINMETRICS')
        result = await this.coinmetrics(query, item);
      else if (item.source === 'ALPACA')
        result = await this.alpaca(query, item, credential!);
      else if (item.source === 'COINGECKO')
        result = await this.coingecko(query, item, credential!);
      else
        return missing(
          'unavailable',
          'Existing Ghostfolio close data is served by the account data service.'
        );
      if (result.points) {
        const byTime = new Map<number, AnalysisPoint>();
        for (const point of result.points) {
          if (
            !Number.isFinite(point.time) ||
            point.time < query.from ||
            point.time > query.to ||
            !Number.isFinite(point.value)
          )
            continue;
          const previous = byTime.get(point.time);
          // A vintage can introduce an entire historical archive together.
          // Its newest observation is the scalar known from that availability time.
          if (
            !previous ||
            (point.observedAt ?? point.time) >=
              (previous.observedAt ?? previous.time)
          )
            byTime.set(point.time, point);
        }
        const all = [...byTime.values()].sort((a, b) => a.time - b.time);
        if (all.length > query.limit)
          result.warnings.push(
            'Result limited to the latest ' +
              query.limit +
              ' points; narrow the date range for earlier data.'
          );
        result.points = all.slice(-query.limit);
        if (!result.points.length) result.status.state = 'missing';
      }
      return result;
    } catch {
      return missing(
        'unavailable',
        'Provider request failed, timed out, or this series is outside the free tier. Check configuration and retry.'
      );
    }
  }
  private async ecb(q: AnalysisSeriesQuery, item: AnalysisInstrument) {
    const from = new Date(q.from).toISOString().slice(0, 10),
      to = new Date(q.to).toISOString().slice(0, 10);
    const get = async (dataset: string, key: string) => {
      const url = new URL(ECB + dataset + '/' + key);
      url.search = new URLSearchParams({
        format: 'csvdata',
        startPeriod: from,
        endPeriod: to
      }).toString();
      return parseCsv(await this.fetchText(url));
    };
    if (q.symbol.includes('ILM.') || q.symbol.includes('EXR.')) {
      const key = q.symbol.slice(4),
        dot = key.indexOf('.');
      const rows = await get(key.slice(0, dot), key.slice(dot + 1));
      return scalarResult(
        item,
        rows
          .filter(
            (r) => r.OBS_VALUE !== '' && Number.isFinite(Number(r.OBS_VALUE))
          )
          .map((r) => ({
            time: parsePeriod(r.TIME_PERIOD),
            observedAt: parsePeriod(r.TIME_PERIOD),
            value: Number(r.OBS_VALUE)
          })),
        [
          'ECB latest revised observations; historical release timestamps unavailable.'
        ]
      );
    }
    const pair = q.symbol.split(':')[1],
      base = pair.slice(0, 3);
    const usd = await get('EXR', 'D.USD.EUR.SP00.A');
    const baseRows =
      base === 'EUR' ? [] : await get('EXR', 'D.' + base + '.EUR.SP00.A');
    const denominator = new Map(
      baseRows.map((r) => [r.TIME_PERIOD, Number(r.OBS_VALUE)])
    );
    return scalarResult(
      item,
      usd
        .filter(
          (r) =>
            Number.isFinite(Number(r.OBS_VALUE)) &&
            (base === 'EUR' || (denominator.get(r.TIME_PERIOD) ?? 0) > 0)
        )
        .map((r) => ({
          time: parseDate(r.TIME_PERIOD),
          observedAt: parseDate(r.TIME_PERIOD),
          value:
            Number(r.OBS_VALUE) /
            (base === 'EUR' ? 1 : denominator.get(r.TIME_PERIOD)!)
        })),
      [
        'Daily ECB reference cross rate, not an intraday FX_IDC trading feed; publication time unknown.'
      ]
    );
  }
  private async bis(q: AnalysisSeriesQuery, item: AnalysisInstrument) {
    const country = q.symbol.startsWith('BIS:WS_CBTA:')
      ? q.symbol.split(':')[2].split('.')[1]
      : q.symbol.slice(4);
    const key = 'M.' + country + '.B.XDC.' + COUNTRIES[country] + '.N';
    const url = new URL(BIS + key);
    url.search = new URLSearchParams({
      format: 'csv',
      startPeriod: new Date(q.from).toISOString().slice(0, 7),
      endPeriod: new Date(q.to).toISOString().slice(0, 7)
    }).toString();
    const rows = parseCsv(await this.fetchText(url));
    return scalarResult(
      item,
      rows
        .filter(
          (r) => r.OBS_VALUE !== '' && Number.isFinite(Number(r.OBS_VALUE))
        )
        .map((r) => ({
          time: parsePeriod(r.TIME_PERIOD),
          observedAt: parsePeriod(r.TIME_PERIOD),
          value: Number(r.OBS_VALUE)
        })),
      [
        'Monthly end-period BIS-spliced balances in native billions. Latest revised history, publication time unknown; not equivalent to TradingView weekly central bank data.'
      ]
    );
  }
  private async fred(
    q: AnalysisSeriesQuery,
    item: AnalysisInstrument,
    credential: AnalysisCredential
  ) {
    const id = q.symbol.slice(5),
      metadata = new URL(FRED + 'series');
    metadata.search = new URLSearchParams({
      series_id: id,
      file_type: 'json',
      api_key: credential.key
    }).toString();
    const info = JSON.parse(await this.fetchText(metadata)).seriess?.[0];
    if (!info?.units) throw new Error('Missing FRED metadata');
    Object.assign(item, nativeMetadata(info.units), {
      description: info.title + ' (initial releases)',
      frequency: String(info.frequency).toLowerCase(),
      license: 'FRED/source attribution required; original source terms apply.'
    });
    const observations: AnalysisPoint[] = [];
    let offset = 0,
      truncated = false;
    for (let page = 0; page < 4; page++) {
      const url = new URL(FRED + 'series/observations');
      url.search = new URLSearchParams({
        series_id: id,
        api_key: credential.key,
        file_type: 'json',
        realtime_start: '1776-07-04',
        realtime_end: '9999-12-31',
        output_type: '4',
        observation_start: new Date(q.from - 366 * DAY)
          .toISOString()
          .slice(0, 10),
        observation_end: new Date(q.to).toISOString().slice(0, 10),
        limit: '5000',
        offset: String(offset),
        sort_order: 'desc'
      }).toString();
      const response = JSON.parse(await this.fetchText(url));
      const rows = response.observations;
      if (!Array.isArray(rows)) throw new Error('Invalid observations');
      observations.push(
        ...rows.map(fredInitialRelease).filter((p): p is AnalysisPoint => !!p)
      );
      offset += rows.length;
      if (!rows.length || offset >= Number(response.count ?? rows.length))
        break;
      truncated = page === 3;
    }
    const warnings = [
      'Native FRED units preserved. Initial-release values only, not a revision archive. Vintage dates have no intraday publication time; delayed to next UTC day. Archive inception can be later than original historical release.'
    ];
    if (truncated)
      warnings.push(
        'FRED pagination capped at 20000 observations; narrow the range.'
      );
    return scalarResult(item, observations, warnings);
  }
  private async coinmetrics(q: AnalysisSeriesQuery, item: AnalysisInstrument) {
    const match = /^(?:COINMETRICS|CM):([A-Za-z0-9]+)[/:]([A-Za-z0-9]+)$/.exec(
      q.symbol
    )!;
    let url = new URL(CM + 'timeseries/asset-metrics');
    url.search = new URLSearchParams({
      assets: match[1].toLowerCase(),
      metrics: match[2],
      frequency: '1d',
      start_time: new Date(q.from).toISOString(),
      end_time: new Date(q.to).toISOString(),
      page_size: String(Math.min(5000, q.limit)),
      paging_from: 'end'
    }).toString();
    const rows: any[] = [];
    let truncated = false;
    for (let page = 0; page < 4; page++) {
      const response = JSON.parse(await this.fetchText(url));
      if (!Array.isArray(response.data)) throw new Error('Invalid metrics');
      rows.push(...response.data);
      if (!response.next_page_url || rows.length >= q.limit) {
        truncated = !!response.next_page_url;
        break;
      }
      const next = new URL(response.next_page_url);
      if (
        next.origin !== new URL(CM).origin ||
        next.pathname !== '/v4/timeseries/asset-metrics'
      )
        throw new Error('Invalid provider pagination');
      url = next;
    }
    return scalarResult(
      item,
      rows
        .filter(
          (r) => r[match[2]] != null && Number.isFinite(Number(r[match[2]]))
        )
        .map((r) => ({
          time: Date.parse(r.time),
          observedAt: Date.parse(r.time),
          value: Number(r[match[2]])
        })),
      [
        'Coin Metrics Community CC BY-NC 4.0: attribution and noncommercial use. Latest revised onchain values; publication time unknown.',
        ...(truncated ? ['Metric history truncated; narrow the range.'] : [])
      ]
    );
  }
  private async alpaca(
    q: AnalysisSeriesQuery,
    item: AnalysisInstrument,
    credential: AnalysisCredential
  ): Promise<AnalysisSeries> {
    if (!credential.secret) throw new Error('Missing Alpaca secret');
    const timeframes = {
      '1': '1Min',
      '1m': '1Min',
      '5': '5Min',
      '5m': '5Min',
      '15': '15Min',
      '15m': '15Min',
      '30': '30Min',
      '30m': '30Min',
      '60': '1Hour',
      '1h': '1Hour',
      '240': '4Hour',
      '4h': '4Hour',
      W: '1Week',
      '1w': '1Week',
      '1W': '1Week',
      M: '1Month',
      '1M': '1Month'
    };
    const timeframe = timeframes[q.timeframe] ?? '1Day';
    item.frequency = timeframe;
    const url = new URL(ALPACA),
      symbol = q.symbol.slice(7);
    url.search = new URLSearchParams({
      symbols: symbol,
      timeframe,
      start: new Date(Math.max(q.from, Date.UTC(2016, 0))).toISOString(),
      end: new Date(Math.min(q.to, Date.now() - 15 * 60_000)).toISOString(),
      feed: 'iex',
      adjustment: 'raw',
      limit: String(q.limit),
      sort: 'desc'
    }).toString();
    const response = JSON.parse(
      await this.fetchText(url, {
        'APCA-API-KEY-ID': credential.key,
        'APCA-API-SECRET-KEY': credential.secret
      })
    );
    const raw = response.bars?.[symbol];
    if (!Array.isArray(raw)) throw new Error('Invalid bars');
    const duration = timeframe.endsWith('Min')
      ? parseInt(timeframe, 10) * 60_000
      : timeframe.endsWith('Hour')
        ? parseInt(timeframe, 10) * 3600_000
        : timeframe === '1Week'
          ? 7 * DAY
          : timeframe === '1Month'
            ? 32 * DAY
            : DAY;
    const bars = raw
      .map((r) => ({
        time: Date.parse(r.t),
        open: r.o,
        high: r.h,
        low: r.l,
        close: r.c,
        volume: r.v
      }))
      .filter(
        (b) =>
          [b.time, b.open, b.high, b.low, b.close].every(Number.isFinite) &&
          b.time >= q.from &&
          b.time + duration <= Math.min(q.to, Date.now())
      )
      .sort((a, b) => a.time - b.time);
    return {
      instrument: item,
      bars,
      status: {
        state: bars.length ? 'historical' : 'missing',
        asOf: Date.now()
      },
      warnings: [
        'IEX exchange feed, raw unadjusted bars, not consolidated US market volume. Latest 15 minutes excluded.',
        ...(response.next_page_token
          ? ['History limited; narrow range or increase limit.']
          : [])
      ],
      timeSemantics: {
        mode: 'bar-open',
        pointInTime: false,
        description:
          'Real IEX OHLCV at bar open timestamps, only completed intervals. Provider corrections are not archived.'
      }
    };
  }
  private async coingecko(
    q: AnalysisSeriesQuery,
    item: AnalysisInstrument,
    credential: AnalysisCredential
  ) {
    const url = new URL(
      CG + 'coins/' + encodeURIComponent(q.symbol.slice(10)) + '/market_chart'
    );
    url.search = new URLSearchParams({
      vs_currency: 'usd',
      days: String(
        Math.min(365, Math.max(1, Math.ceil((Date.now() - q.from) / DAY)))
      ),
      interval: 'daily'
    }).toString();
    const response = JSON.parse(
      await this.fetchText(url, { 'x-cg-demo-api-key': credential.key })
    );
    if (!Array.isArray(response.prices)) throw new Error('Invalid prices');
    return scalarResult(
      item,
      response.prices
        .filter(
          (r) =>
            Array.isArray(r) && Number.isFinite(r[0]) && Number.isFinite(r[1])
        )
        .map(([time, value]) => ({ time, observedAt: time, value })),
      [
        'CoinGecko Demo: latest 365 days only, aggregate scalar prices; not traded OHLCV. Recent values may be revised. Attribution required.'
      ]
    );
  }
}
