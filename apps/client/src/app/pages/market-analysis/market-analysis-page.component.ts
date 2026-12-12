import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import {
  AfterViewInit,
  ChangeDetectorRef,
  Component,
  ElementRef,
  OnDestroy,
  ViewChild,
  inject
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { StreamLanguage } from '@codemirror/language';
import { basicSetup, EditorView } from 'codemirror';
import { firstValueFrom } from 'rxjs';

import { GfMarketAnalysisFeedsComponent } from './market-analysis-feeds.component';

interface AnalysisDocument {
  id: string;
  kind: 'SCRIPT' | 'LAYOUT';
  name: string;
  version: number;
  content?: Record<string, any>;
}

const STARTER =
  '//@version=6\nindicator("My moving average", overlay=true)\nlength = input.int(20, "Length", minval=1, maxval=3000)\nplot(ta.sma(close, length), "SMA", color=color.orange, linewidth=2)\n';
const pineLanguage = StreamLanguage.define({
  token(stream) {
    if (stream.match('//')) {
      stream.skipToEnd();
      return 'comment';
    }
    if (stream.match(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/)) return 'string';
    if (
      stream.match(
        /\b(?:if|else|for|while|var|varip|int|float|bool|string|true|false|na|and|or|not|switch|type|method|export|import)\b/
      )
    )
      return 'keyword';
    if (
      stream.match(
        /\b(?:ta|math|input|color|request|syminfo|barstate|array|matrix|str|plot|indicator|hline|fill)\b/
      )
    )
      return 'variableName.special';
    if (stream.match(/\b\d+(?:\.\d+)?\b/)) return 'number';
    stream.next();
    return null;
  }
});

@Component({
  host: { class: 'page' },
  imports: [FormsModule, GfMarketAnalysisFeedsComponent],
  selector: 'gf-market-analysis-page',
  templateUrl: './market-analysis-page.html',
  styleUrls: ['./market-analysis-page.scss']
})
export class GfMarketAnalysisPageComponent implements AfterViewInit, OnDestroy {
  @ViewChild('chartFrame') private frame: ElementRef<HTMLIFrameElement>;
  @ViewChild('editorHost') private editorHost: ElementRef<HTMLDivElement>;

  public documents: AnalysisDocument[] = [];
  public examples: { name: string; script: string }[] = [];
  public layoutId = '';
  public scriptId = '';
  public layoutName = 'Bitcoin analysis';
  public scriptName = 'My moving average';
  public theme: 'dark' | 'light' =
    document.body.classList.contains('theme-dark') ||
    matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light';
  public error = '';
  public dataError = '';
  public notice = '';
  public connection = 'Connecting to Binance Spot…';
  public studioOpen = true;
  public feedsOpen = false;
  public allowRevised = false;
  public feeds: any[] = [];
  private dataRequests = 0;
  public loaded = false;
  public chartFullscreen = false;
  public busy = false;
  private destroyed = false;
  private previousOverflow = '';
  private layout?: AnalysisDocument;
  private script?: AnalysisDocument;
  private chartState?: Record<string, unknown>;
  private editor?: EditorView;
  private snapshotWaiters: ((state: Record<string, unknown>) => void)[] = [];
  private readonly http = inject(HttpClient);
  private readonly changeDetector = inject(ChangeDetectorRef);
  private readonly endpoint = '/api/v1/market-analysis/documents';
  private readonly onMessage = (event: MessageEvent) => {
    if (
      event.source !== this.frame?.nativeElement.contentWindow ||
      event.data?.channel !== 'ghostfolio-market-analysis'
    )
      return;
    const { type, payload } = event.data;
    if (type === 'data-request') {
      void this.handleDataRequest(payload);
      return;
    }
    if (type === 'feed' && payload?.symbol) {
      this.feeds = [
        ...this.feeds.filter((feed) => feed.symbol !== payload.symbol),
        payload
      ].slice(-40);
    }
    if (type === 'market') {
      this.dataError = '';
      this.connection = String(payload.symbol) + ' · loading';
    }
    if (type === 'chart-error') this.dataError = String(payload).slice(0, 2000);
    if (type === 'ready')
      this.send('init', {
        theme: this.theme,
        content: this.layout?.content,
        allowRevised: this.allowRevised
      });
    if (type === 'loaded') this.loaded = true;
    if (type === 'fullscreen') {
      if (payload === true && !this.chartFullscreen)
        this.previousOverflow = document.documentElement.style.overflow;
      this.chartFullscreen = payload === true;
      document.documentElement.style.overflow = this.chartFullscreen
        ? 'hidden'
        : this.previousOverflow;
    }
    if (type === 'state' && payload?.schemaVersion === 1) {
      this.chartState = payload;
      this.allowRevised = payload.allowRevised === true;
      this.snapshotWaiters.splice(0).forEach((resolve) => resolve(payload));
    }
    if (type === 'error') {
      this.error = String(payload).slice(0, 2000);
      this.notice = '';
    }
    if (type === 'executing') {
      this.notice = 'Compiling Pine Script…';
      this.error = '';
    }
    if (type === 'executed') {
      this.notice =
        'Pine indicator is running. Use its chart settings to edit inputs and style.';
    }
    if (type === 'status') {
      const state = String(payload.state ?? 'unknown');
      this.connection = `${String(payload.provider ?? 'Market data')} · ${String(payload.symbol ?? payload.ticker ?? '')} · ${state}`;
      if (payload.lastUpdate)
        this.connection += ` · ${new Date(payload.lastUpdate).toLocaleTimeString()}`;
      if (payload.state === 'error')
        this.dataError = String(payload.message).slice(0, 1000);
      else if (payload.clearError) this.dataError = '';
    }
    this.changeDetector.detectChanges();
  };

  public get scripts() {
    return this.documents.filter((item) => item.kind === 'SCRIPT');
  }
  public get layouts() {
    return this.documents.filter((item) => item.kind === 'LAYOUT');
  }

  public ngAfterViewInit() {
    addEventListener('message', this.onMessage);
    this.editor = new EditorView({
      parent: this.editorHost.nativeElement,
      doc: STARTER,
      extensions: [
        basicSetup,
        pineLanguage,
        EditorView.lineWrapping,
        EditorView.theme({
          '&': { height: '270px', fontSize: '13px' },
          '.cm-scroller': {
            overflow: 'auto',
            fontFamily: 'ui-monospace, monospace'
          }
        })
      ]
    });
    this.perform(async () => {
      const results = await Promise.allSettled([
        this.refresh(),
        firstValueFrom(
          this.http.get<{ name: string; script: string }[]>(
            '/assets/market-analysis/indicators.json'
          )
        )
      ]);
      if (results[1].status === 'fulfilled') this.examples = results[1].value;
      if (results[0].status === 'rejected') throw results[0].reason;
      if (results[1].status === 'rejected') throw results[1].reason;
    });
  }

  public ngOnDestroy() {
    this.destroyed = true;
    if (this.chartFullscreen)
      document.documentElement.style.overflow = this.previousOverflow;
    removeEventListener('message', this.onMessage);
    this.editor?.destroy();
  }

  public exitFullscreen() {
    this.send('fullscreen', false);
  }

  public frameLoaded() {
    this.send('init', { theme: this.theme, content: this.layout?.content });
  }

  public selectMarketSymbol(symbol: string) {
    this.send('symbol', symbol.trim());
  }
  public setResearchMode(value: boolean) {
    this.allowRevised = value;
    this.send('research', value);
  }
  public refreshMarketData() {
    this.dataError = '';
    this.loaded = false;
    this.send('refresh-data', { theme: this.theme });
  }
  private async handleDataRequest(payload: any) {
    const id = payload?.id;
    if (
      !Number.isSafeInteger(id) ||
      !['catalog', 'series'].includes(payload.action)
    )
      return;
    if (this.dataRequests >= 16) {
      this.send('data-result', {
        id,
        error: 'Market data concurrency limit reached'
      });
      return;
    }
    const params: Record<string, string> = {};
    if (payload.action === 'series') {
      const source = payload.params;
      if (
        typeof source?.symbol !== 'string' ||
        source.symbol.length > 600 ||
        typeof source.timeframe !== 'string' ||
        source.timeframe.length > 6
      ) {
        this.send('data-result', { id, error: 'Invalid data request' });
        return;
      }
      params.symbol = source.symbol;
      params.timeframe = source.timeframe;
      for (const field of ['from', 'to', 'limit']) {
        if (!Number.isFinite(source[field])) {
          this.send('data-result', { id, error: 'Invalid data range' });
          return;
        }
        params[field] = String(source[field]);
      }
    }
    this.dataRequests++;
    try {
      const result = await firstValueFrom(
        this.http.get('/api/v1/market-analysis/data/' + payload.action, {
          params
        })
      );
      if (!this.destroyed) this.send('data-result', { id, result });
    } catch (error) {
      if (!this.destroyed)
        this.send('data-result', {
          id,
          error: String(
            error?.error?.message ?? 'Market data request failed'
          ).slice(0, 1000)
        });
    } finally {
      this.dataRequests--;
    }
  }

  public toggleTheme() {
    this.theme = this.theme === 'dark' ? 'light' : 'dark';
    this.send('theme', this.theme);
  }

  public run() {
    this.error = '';
    this.send('run', { name: this.scriptName, source: this.source() });
  }

  public resetChart() {
    this.layout = undefined;
    this.layoutId = '';
    this.layoutName = 'New analysis';
    this.chartState = undefined;
    this.loaded = false;
    this.send('reset', { theme: this.theme });
  }

  public newScript() {
    this.script = undefined;
    this.scriptId = '';
    this.scriptName = 'New indicator';
    this.setSource(STARTER);
  }

  public useExample(name: string) {
    const example = this.examples.find((item) => item.name === name);
    if (example) {
      this.script = undefined;
      this.scriptId = '';
      this.scriptName = example.name;
      this.setSource(example.script);
    }
  }

  public openScript() {
    if (this.busy) {
      this.scriptId = this.script?.id ?? '';
      return;
    }
    if (!this.scriptId) return this.newScript();
    this.perform(async () => {
      let item;
      try {
        item = await this.get(this.scriptId);
      } catch (error) {
        this.scriptId = this.script?.id ?? '';
        throw error;
      }
      this.script = item;
      this.scriptName = item.name;
      this.setSource(item.content.source);
    });
  }

  public openLayout() {
    if (this.busy) {
      this.layoutId = this.layout?.id ?? '';
      return;
    }
    if (!this.layoutId) return this.resetChart();
    this.perform(async () => {
      let item;
      try {
        item = await this.get(this.layoutId);
      } catch (error) {
        this.layoutId = this.layout?.id ?? '';
        throw error;
      }
      this.layout = item;
      this.layoutName = item.name;
      this.chartState = item.content;
      this.loaded = false;
      this.send('restore', { content: item.content, theme: this.theme });
    });
  }

  public saveScript(copy = false) {
    this.perform(async () => {
      const item = await this.save(
        'SCRIPT',
        copy ? `${this.scriptName} copy` : this.scriptName,
        { source: this.source() },
        copy ? undefined : this.script
      );
      this.script = item;
      this.scriptId = item.id;
      this.scriptName = item.name;
      await this.refresh();
      this.notice = 'Script saved to your library.';
    });
  }

  public saveLayout(copy = false) {
    this.perform(async () => {
      if (!this.chartState || !this.loaded)
        throw new Error('Wait for the chart to finish loading before saving.');
      const state = await new Promise<Record<string, unknown>>(
        (resolve, reject) => {
          const timer = setTimeout(() => {
            this.snapshotWaiters = this.snapshotWaiters.filter(
              (item) => item !== receive
            );
            reject(new Error('Chart snapshot timed out. Please retry.'));
          }, 3000);
          const receive = (value: Record<string, unknown>) => {
            clearTimeout(timer);
            resolve(value);
          };
          this.snapshotWaiters.push(receive);
          this.send('snapshot', null);
        }
      );
      const item = await this.save(
        'LAYOUT',
        copy ? `${this.layoutName} copy` : this.layoutName,
        state,
        copy ? undefined : this.layout
      );
      this.layout = item;
      this.layoutId = item.id;
      this.layoutName = item.name;
      await this.refresh();
      this.notice = 'Complete chart layout saved.';
    });
  }

  public deleteDocument(kind: 'SCRIPT' | 'LAYOUT') {
    const item = kind === 'SCRIPT' ? this.script : this.layout;
    if (!item || !confirm(`Delete “${item.name}” from your library?`)) return;
    this.perform(async () => {
      await firstValueFrom(this.http.delete(`${this.endpoint}/${item.id}`));
      if (kind === 'SCRIPT') this.newScript();
      else {
        this.layout = undefined;
        this.layoutId = '';
      }
      await this.refresh();
      this.notice = 'Document deleted.';
    });
  }

  public async importSource(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    if (file.size > 65536) {
      this.error = 'Import limit: 64 KiB.';
      return;
    }
    const source = await file.text();
    this.script = undefined;
    this.scriptId = '';
    this.scriptName = file.name.replace(/\.[^.]+$/, '').slice(0, 120);
    this.setSource(source);
    input.value = '';
  }

  public exportSource() {
    const url = URL.createObjectURL(
      new Blob([this.source()], { type: 'text/plain;charset=utf-8' })
    );
    const link = document.createElement('a');
    link.href = url;
    link.download = `${this.scriptName.replace(/[^\w -]/g, '_') || 'indicator'}.pine`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  private source() {
    return this.editor?.state.doc.toString() ?? STARTER;
  }
  private setSource(source: string) {
    this.editor?.dispatch({
      changes: { from: 0, to: this.editor.state.doc.length, insert: source }
    });
  }
  private send(type: string, payload: unknown) {
    this.frame?.nativeElement.contentWindow?.postMessage(
      { channel: 'ghostfolio-market-analysis', type, payload },
      '*'
    );
  }
  private get(id: string) {
    return firstValueFrom(
      this.http.get<AnalysisDocument & { content: Record<string, any> }>(
        `${this.endpoint}/${id}`
      )
    );
  }
  private async refresh() {
    this.documents = await firstValueFrom(
      this.http.get<AnalysisDocument[]>(this.endpoint)
    );
  }
  private save(
    kind: 'SCRIPT' | 'LAYOUT',
    name: string,
    content: Record<string, unknown>,
    previous?: AnalysisDocument
  ) {
    const body = {
      kind,
      name,
      content,
      ...(previous ? { version: previous.version } : {})
    };
    return firstValueFrom(
      previous
        ? this.http.put<AnalysisDocument>(
            `${this.endpoint}/${previous.id}`,
            body
          )
        : this.http.post<AnalysisDocument>(this.endpoint, body)
    );
  }
  private async perform(action: () => Promise<void>) {
    if (this.busy || this.destroyed) return;
    this.error = '';
    this.busy = true;
    try {
      await action();
    } catch (error) {
      this.error =
        error instanceof HttpErrorResponse
          ? String(error.error?.message ?? error.message)
          : String(error.message ?? error);
    } finally {
      this.busy = false;
      if (!this.destroyed) this.changeDetector.detectChanges();
    }
  }
}
