import { PineWorkerEngine } from '@luxalgo/vela-pinets';
import { VelaWorkspace } from '@luxalgo/vela/workspace';

import {
  LimitedPineEngine,
  validatePineSource,
  disposablePineWorker
} from './execution.mjs';
import { BUILTIN_INDICATORS } from './indicators.mjs';
import {
  canonicalSymbol,
  DATA_PROVIDERS,
  DataRpc,
  UnifiedMarketData
} from './market-data.mjs';
import { statusForMarket } from './market-status.mjs';
import { BinanceMarketProvider } from './provider.mjs';

let workspace;
let engine;
let data;
let scripts = [];
let lastStatus = 0;
let generation = 0;
const send = (type, payload) =>
  parent.postMessage(
    { channel: 'ghostfolio-market-analysis', type, payload },
    '*'
  );
const report = (error) => {
  if (error?.name !== 'AbortError')
    send('error', String(error?.message ?? error).slice(0, 2000));
};

const dataRpc = new DataRpc(send);

function snapshot() {
  if (!workspace) return;
  const state = workspace.getState();
  const active = new Set(
    state.charts.flatMap((chart) =>
      (chart.indicators?.manifest ?? []).map((entry) =>
        typeof entry === 'string' ? entry : entry.name
      )
    )
  );
  send('state', {
    schemaVersion: 1,
    allowRevised: data?.allowRevised ?? false,
    workspace: state,
    scripts: scripts.filter((entry) => active.has(entry.name))
  });
}

function start(saved, theme = 'dark', allowRevised = false) {
  document.getElementById('loading')?.remove();
  generation++;
  workspace?.destroy();
  engine?.terminate();
  const content = saved?.schemaVersion === 1 ? saved : undefined;
  scripts = (content?.scripts ?? []).slice(0, 40);
  for (const script of scripts) validatePineSource(script.script);
  const thisGeneration = generation;
  const relayStatus = (status) => {
    if (thisGeneration !== generation) return;
    const active = statusForMarket(
      status,
      workspace?.chart?.market ?? { symbol: 'BINANCE:BTCUSDT', timeframe: 'D' }
    );
    if (active) send('status', active);
  };
  const provider = new BinanceMarketProvider({
    onStatus: (status) => {
      if (thisGeneration !== generation) return;
      if (status.state !== 'live' || Date.now() - lastStatus > 1000) {
        lastStatus = Date.now();
        relayStatus({
          ...status,
          providerId: 'BINANCE',
          provider: 'Binance Spot'
        });
      }
    }
  });
  data = new UnifiedMarketData({
    binance: provider,
    rpc: (action, params) => dataRpc.request(action, params),
    allowRevised: content?.allowRevised ?? allowRevised,
    onStatus: relayStatus,
    onFeed: (feed) => {
      if (thisGeneration === generation) send('feed', feed);
    }
  });
  engine = new LimitedPineEngine(
    () => disposablePineWorker(PineWorkerEngine, __PINE_WORKER_SOURCE__),
    { provider: data }
  );
  const originalExecute = engine.execute.bind(engine);
  engine.execute = (request, handlers) =>
    originalExecute(request, {
      ...handlers,
      onModel: (model) => {
        send('executed', true);
        handlers.onModel(model);
      },
      onError: (error) => {
        report(error);
        handlers.onError?.(error);
      },
      onWarning: (warning) => {
        report(`PineTS: ${warning.message ?? JSON.stringify(warning)}`);
        handlers.onWarning?.(warning);
      }
    });
  const originalPrepare = engine.prepare.bind(engine);
  engine.prepare = async (...args) => {
    try {
      return await originalPrepare(...args);
    } catch (error) {
      report(error);
      throw error;
    }
  };
  workspace = new VelaWorkspace('#chart', {
    layout: false,
    symbol: 'binance:BTCUSDT',
    timeframe: 'D',
    bars: 5000,
    live: true,
    theme,
    persist: false,
    storage: { get: () => null, set: () => {} },
    sidebar: true,
    timeframes: ['1', '5', '15', '30', '60', '240', 'D', 'W', 'M'],
    engines: { pine: () => engine },
    indicators: [...BUILTIN_INDICATORS, ...scripts].map((entry) => ({
      ...entry,
      enabled: false
    })),
    providers: {
      binance: () => provider,
      ...Object.fromEntries(
        [...DATA_PROVIDERS, 'expr'].map((name) => [
          name,
          () => data.provider(name)
        ])
      )
    }
  });
  workspace.on('state:changed', snapshot);
  workspace.on('fullscreen:changed', ({ on }) => send('fullscreen', on));
  workspace.chart.on('load:start', ({ symbol, timeframe }) => {
    if (thisGeneration === generation) send('market', { symbol, timeframe });
  });
  workspace.chart.on('load:end', ({ symbol, timeframe, bars }) => {
    if (bars > 0)
      relayStatus({
        state: 'historical',
        ...data.statuses.get(canonicalSymbol(symbol)),
        symbol,
        timeframe,
        clearError: true
      });
  });
  workspace.chart.on('error', (error) =>
    send('chart-error', String(error?.message ?? error).slice(0, 2000))
  );
  if (content) workspace.applyState(content.workspace);
  workspace.chart
    .ready()
    .then(() => {
      if (thisGeneration === generation) {
        send('loaded', true);
        snapshot();
      }
    })
    .catch(report);
}

addEventListener('message', (event) => {
  if (
    event.source !== parent ||
    event.data?.channel !== 'ghostfolio-market-analysis'
  )
    return;
  const { type, payload } = event.data;
  if (type === 'data-result') {
    dataRpc.receive(payload);
    return;
  }
  try {
    if ((type === 'init' && !workspace) || type === 'restore')
      start(payload?.content, payload?.theme, payload?.allowRevised);
    if (type === 'symbol' && workspace)
      workspace.active.setSymbol(String(payload).slice(0, 600));
    if (type === 'research' && data) {
      start(
        {
          schemaVersion: 1,
          workspace: workspace.getState(),
          scripts,
          allowRevised: payload === true
        },
        workspace.getState().theme
      );
      snapshot();
    }
    if (type === 'refresh-data' && workspace)
      start(
        {
          schemaVersion: 1,
          workspace: workspace.getState(),
          scripts,
          allowRevised: data.allowRevised
        },
        payload?.theme
      );
    if (type === 'theme')
      workspace?.setTheme(payload === 'light' ? 'light' : 'dark');
    if (type === 'fullscreen') workspace?.setFullscreen(payload === true);
    if (type === 'snapshot') snapshot();
    if (type === 'reset') start(undefined, payload?.theme);
    if (type === 'run' && workspace) {
      validatePineSource(payload.source);
      const entry = {
        name: `${String(payload.name || 'Custom indicator').slice(0, 80)} · ${crypto.getRandomValues(new Uint32Array(2)).join('-')}`,
        script: payload.source
      };
      if (
        (workspace.getState().charts[0]?.indicators?.manifest.length ?? 0) >= 8
      )
        throw new Error(
          'At most eight Pine indicators may run simultaneously. Remove an existing indicator first.'
        );
      scripts.push(entry);
      workspace.active.addManifestInstance(entry);
      snapshot();
      send('executing', entry.name);
    }
  } catch (error) {
    report(error);
  }
});

addEventListener('error', (event) => report(event.error ?? event.message));
addEventListener('keydown', (event) => {
  if (event.key === 'Escape') workspace?.setFullscreen(false);
});
addEventListener('unhandledrejection', (event) => report(event.reason));
send('ready', true);
