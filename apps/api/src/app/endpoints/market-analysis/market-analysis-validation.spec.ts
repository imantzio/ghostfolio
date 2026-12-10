import { validateAnalysisContent } from './market-analysis-validation';

describe('market analysis document validation', () => {
  it('accepts a source document without changing Pine source', () => {
    expect(() =>
      validateAnalysisContent('SCRIPT', {
        source: '//@version=6\nindicator("EMA")\nplot(ta.ema(close, 20))'
      })
    ).not.toThrow();
  });

  it('rejects source larger than the execution limit', () => {
    expect(() =>
      validateAnalysisContent('SCRIPT', { source: 'a'.repeat(65537) })
    ).toThrow();
  });

  it('requires a versioned layout and bounds chart depth', () => {
    expect(() =>
      validateAnalysisContent('LAYOUT', {
        schemaVersion: 1,
        workspace: { version: 1, charts: [{ id: 'c1', bars: 5000 }] },
        scripts: []
      })
    ).not.toThrow();
    expect(() =>
      validateAnalysisContent('LAYOUT', {
        schemaVersion: 1,
        workspace: { version: 1, charts: [{ id: 'c1', bars: 10000000 }] },
        scripts: []
      })
    ).toThrow();
    expect(() => validateAnalysisContent('LAYOUT', { charts: [] })).toThrow();
  });

  it('rejects overlarge and deeply nested payloads before database storage', () => {
    expect(() =>
      validateAnalysisContent('LAYOUT', { x: 'a'.repeat(1048577) })
    ).toThrow();
    let nested: Record<string, unknown> = {};
    for (let i = 0; i < 40; i++) nested = { nested };
    expect(() =>
      validateAnalysisContent('SCRIPT', { source: 'plot(close)', nested })
    ).toThrow();
  });
});
