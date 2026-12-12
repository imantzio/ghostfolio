import { canonicalSymbol } from './market-data.mjs';
import { normalizeTimeframe } from './provider.mjs';

/** Status belongs to the chart's requested market, never a discarded or secondary feed. */
export function statusForMarket(status, market) {
  if (!market?.symbol) return null;
  const symbol = canonicalSymbol(
    market.symbol.includes(':')
      ? market.symbol
      : (market.provider ? market.provider + ':' : '') + market.symbol
  );
  const providerId = (
    status.providerId ??
    status.symbol?.split(':')[0] ??
    'BINANCE'
  ).toUpperCase();
  const requested =
    status.symbol ?? (status.ticker ? providerId + ':' + status.ticker : null);
  if (requested && canonicalSymbol(requested) !== symbol) return null;
  if (!requested && providerId !== symbol.split(':')[0]) return null;
  if (
    status.timeframe &&
    market.timeframe &&
    normalizeTimeframe(status.timeframe) !==
      normalizeTimeframe(market.timeframe)
  )
    return null;
  let message = status.message;
  if (status.state === 'error' && /timed?\s*out|timeout/i.test(message ?? ''))
    message = `The data request for ${symbol} timed out. Retry or choose another feed.`;
  return {
    ...status,
    clearError:
      status.clearError === true ||
      status.state === 'live' ||
      status.state === 'stale' ||
      (status.state === 'historical' && status.bars !== 0),
    symbol,
    ticker: symbol,
    provider: status.provider ?? providerId,
    message
  };
}
