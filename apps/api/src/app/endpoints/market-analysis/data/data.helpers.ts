import { BadRequestException } from '@nestjs/common';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes
} from 'node:crypto';

import type {
  AnalysisCredential,
  AnalysisPoint,
  AnalysisSeriesQuery
} from './data.types';

export const DAY = 86_400_000;
export function parseCsv(text: string): Record<string, string>[] {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 4 * 1024 * 1024)
    throw new BadRequestException('CSV exceeds size limit');
  const rows: string[][] = [];
  let row: string[] = [],
    cell = '',
    quoted = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i <= text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (char === '"') quoted = false;
      else if (char === undefined)
        throw new BadRequestException('Unclosed CSV quote');
      else cell += char;
    } else if (char === '"' && cell.length === 0) quoted = true;
    else if (char === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (char === '\n' || char === undefined) {
      row.push(cell.trim());
      cell = '';
      if (row.some(Boolean)) rows.push(row);
      row = [];
      if (rows.length > 20001)
        throw new BadRequestException('Too many CSV rows');
    } else if (char !== '\r') cell += char;
  }
  const header = rows.shift();
  if (
    !header?.length ||
    new Set(header).size !== header.length ||
    header.some((x) => !x)
  )
    throw new BadRequestException('CSV requires unique column names');
  return rows.map((cells) => {
    if (cells.length !== header.length)
      throw new BadRequestException('CSV row has the wrong column count');
    return Object.fromEntries(header.map((name, i) => [name, cells[i]]));
  });
}
export function parseDate(value: string): number {
  if (
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z)?$/.test(
      value
    )
  )
    throw new BadRequestException('Use ISO dates or UTC timestamps');
  const time = Date.parse(value);
  if (
    !Number.isFinite(time) ||
    new Date(time).toISOString().slice(0, 10) !== value.slice(0, 10)
  )
    throw new BadRequestException('Invalid date');
  return time;
}
export function parsePeriod(value: string): number {
  if (/^\d{4}-\d{2}$/.test(value)) {
    const year = +value.slice(0, 4),
      month = +value.slice(5);
    if (month < 1 || month > 12) throw new BadRequestException('Invalid month');
    return Date.UTC(year, month, 1) - 1;
  }
  const week = /^(\d{4})-W(\d{2})$/.exec(value);
  if (week) {
    const number = +week[2];
    if (number < 1 || number > 53)
      throw new BadRequestException('Invalid week');
    const jan4 = Date.UTC(+week[1], 0, 4);
    return (
      jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * DAY + number * 7 * DAY - 1
    );
  }
  return parseDate(value);
}
export function parseImportedCsv(csv: string): AnalysisPoint[] {
  if (typeof csv !== 'string' || Buffer.byteLength(csv) > 1024 * 1024)
    throw new BadRequestException('Import exceeds 1 MiB');
  const rows = parseCsv(csv),
    seen = new Set<number>();
  if (rows.length < 1 || rows.length > 5000)
    throw new BadRequestException('Import requires 1 to 5000 points');
  return rows
    .map((row) => {
      if (
        !row.date ||
        !row.value ||
        !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(row.value)
      )
        throw new BadRequestException(
          'CSV requires date,value and finite decimal values'
        );
      const observedAt = parseDate(row.date),
        value = Number(row.value);
      const availableAt = row.available_at
        ? parseDate(row.available_at)
        : undefined;
      if (
        !Number.isFinite(value) ||
        seen.has(observedAt) ||
        (availableAt !== undefined && availableAt < observedAt)
      )
        throw new BadRequestException('Invalid or duplicate observation');
      seen.add(observedAt);
      return {
        time: availableAt ?? observedAt,
        observedAt,
        ...(availableAt !== undefined ? { availableAt } : {}),
        value
      };
    })
    .sort((a, b) => a.time - b.time);
}
export function fredInitialRelease(row: {
  date: string;
  value: string;
  realtime_start: string;
}): AnalysisPoint | undefined {
  if (!row.value || row.value === '.') return;
  const value = Number(row.value);
  if (!Number.isFinite(value)) return;
  const observedAt = parseDate(row.date),
    availableAt = parseDate(row.realtime_start) + DAY;
  return { time: availableAt, value, observedAt, availableAt };
}
function encryptionKey(secret: string) {
  if (!secret)
    throw new BadRequestException('Server encryption secret is not configured');
  return createHash('sha256')
    .update('market-analysis-credentials-v1\0' + secret)
    .digest();
}
export function sealCredential(
  credential: AnalysisCredential,
  secret: string,
  user: string,
  provider: string
) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', encryptionKey(secret), iv);
  cipher.setAAD(Buffer.from(JSON.stringify([user, provider])));
  const data = Buffer.concat([
    cipher.update(JSON.stringify(credential), 'utf8'),
    cipher.final()
  ]);
  return {
    version: 1,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64')
  };
}
export function openCredential(
  value: { iv: string; tag: string; data: string },
  secret: string,
  user: string,
  provider: string
): AnalysisCredential {
  const cipher = createDecipheriv(
    'aes-256-gcm',
    encryptionKey(secret),
    Buffer.from(value.iv, 'base64')
  );
  cipher.setAAD(Buffer.from(JSON.stringify([user, provider])));
  cipher.setAuthTag(Buffer.from(value.tag, 'base64'));
  return JSON.parse(
    Buffer.concat([
      cipher.update(Buffer.from(value.data, 'base64')),
      cipher.final()
    ]).toString('utf8')
  );
}
export function validateSeriesQuery(
  input: Record<string, unknown>,
  now = Date.now()
): AnalysisSeriesQuery {
  const symbol = String(input.symbol ?? '').trim();
  const from =
    input.from === undefined ? now - 5 * 366 * DAY : Number(input.from);
  const to = input.to === undefined ? now : Number(input.to);
  const limit = input.limit === undefined ? 5000 : Number(input.limit);
  const timeframe = String(input.timeframe ?? '1d');
  if (
    !/^[A-Z_]{2,20}:[A-Za-z0-9._^=/:~-]{1,120}$/.test(symbol) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 5000 ||
    !Number.isFinite(from) ||
    !Number.isFinite(to) ||
    from < Date.UTC(1850, 0) ||
    to < from ||
    to > now + DAY ||
    to - from > 175 * 366 * DAY ||
    ![
      '1',
      '5',
      '15',
      '30',
      '60',
      '240',
      'D',
      'W',
      'M',
      '1m',
      '5m',
      '15m',
      '30m',
      '1h',
      '4h',
      '1d',
      '1w',
      '1M',
      '1D',
      '1W'
    ].includes(timeframe)
  )
    throw new BadRequestException(
      'Invalid symbol, timeframe, range or limit (maximum 5000)'
    );
  return { symbol, timeframe, from, to, limit };
}
