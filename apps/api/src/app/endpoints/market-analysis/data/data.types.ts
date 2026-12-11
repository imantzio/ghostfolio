export interface AnalysisInstrument {
  symbol: string;
  description: string;
  type: string;
  kind: 'scalar' | 'ohlcv';
  currency: string;
  unit: string;
  multiplier: number;
  frequency: string;
  source: string;
  sourceUrl: string;
  license: string;
  pointInTime: boolean;
}
export interface AnalysisPoint {
  time: number;
  value: number;
  observedAt?: number;
  availableAt?: number;
}
export interface AnalysisBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}
export interface AnalysisSeries {
  instrument: AnalysisInstrument;
  points?: AnalysisPoint[];
  bars?: AnalysisBar[];
  status: {
    state: 'historical' | 'stale' | 'missing' | 'requires_key' | 'unavailable';
    message?: string;
    asOf?: number;
  };
  warnings: string[];
  timeSemantics: {
    mode: 'availability' | 'observation' | 'bar-open';
    description: string;
    pointInTime: boolean;
  };
}
export interface AnalysisSeriesQuery {
  symbol: string;
  timeframe: string;
  from: number;
  to: number;
  limit: number;
}
export interface AnalysisCredential {
  key: string;
  secret?: string;
}
export type AnalysisCredentialProvider = 'fred' | 'alpaca' | 'coingecko';
export interface AnalysisProviderStatus {
  id: string;
  configured: boolean;
  status: string;
  message: string;
}
