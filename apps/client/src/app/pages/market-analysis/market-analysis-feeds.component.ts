import { HttpClient } from '@angular/common/http';
import {
  ChangeDetectorRef,
  Component,
  Input,
  OnInit,
  inject,
  output
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';

@Component({
  selector: 'gf-market-analysis-feeds',
  imports: [FormsModule],
  template: ` <section aria-label="Market data feeds" class="feeds">
    <h2>Market data</h2>
    <form class="feed-controls" (ngSubmit)="search()">
      <label
        >Instrument or expression<input
          aria-label="Market symbol or expression"
          maxlength="600"
          name="query"
          placeholder="FRED:WALCL or BINANCE:BTCUSDT / ALPACA:SPY"
          [(ngModel)]="query"
      /></label>
      <button type="submit" [disabled]="busy">Search</button>
      <button
        type="button"
        [disabled]="!query"
        (click)="selectSymbol.emit(query)"
      >
        Open chart
      </button>
    </form>
    <p>
      Use provider-qualified names such as FRED:WALCL. Pine indicators can
      request these feeds with request.security(). Expressions use + − × ÷ and
      parentheses; currencies and units are not converted automatically.
    </p>
    <div class="results">
      @for (item of instruments; track item.symbol) {
        <button type="button" (click)="selectSymbol.emit(item.symbol)">
          <strong>{{ item.symbol }}</strong> {{ item.description
          }}<small
            >{{ item.kind }} · {{ item.frequency }} · {{ item.unit }}</small
          >
        </button>
      }
    </div>
    <label class="policy"
      ><input
        type="checkbox"
        [ngModel]="allowRevised"
        (ngModelChange)="researchChanged.emit($event)"
      />
      Allow latest-revised macro history for research</label
    >
    <p>
      Off: Pine rejects macro history without verified historical availability.
      On: revised series are usable, but are unsuitable for point-in-time
      backtests. Missing feeds remain missing.
    </p>
    <details>
      <summary>Free API credentials</summary>
      <p>
        Saved privately for your account and encrypted on the server. Keys are
        never sent to the chart frame.
      </p>
      <div class="feed-controls">
        <label
          >Provider<select [(ngModel)]="provider">
            <option value="fred">FRED</option>
            <option value="alpaca">Alpaca IEX</option>
            <option value="coingecko">CoinGecko Demo</option>
          </select></label
        >
        <label
          >API key<input
            aria-label="Data provider API key"
            autocomplete="off"
            type="password"
            [(ngModel)]="key"
        /></label>
        @if (provider === 'alpaca') {
          <label
            >API secret<input
              aria-label="Data provider API secret"
              autocomplete="off"
              type="password"
              [(ngModel)]="secret"
          /></label>
        }
        <button type="button" [disabled]="busy || !key" (click)="saveKey()">
          Save key
        </button>
        <button
          type="button"
          [disabled]="busy || !credentials[provider]"
          (click)="removeKey()"
        >
          Remove key
        </button>
      </div>
      <p>
        FRED: {{ credentials.fred ? 'configured' : 'not configured' }} · Alpaca:
        {{ credentials.alpaca ? 'configured' : 'not configured' }} · CoinGecko:
        {{ credentials.coingecko ? 'configured' : 'not configured' }}
      </p>
      <p>
        Use free plans only. Alpaca IEX is a limited venue feed. CoinGecko Demo
        history is limited. Coin Metrics Community data requires attribution and
        noncommercial use.
      </p>
    </details>
    <details>
      <summary>Import a private CSV series</summary>
      <div class="feed-controls">
        <label>Name<input maxlength="120" [(ngModel)]="csvName" /></label
        ><label
          >Currency<input maxlength="12" [(ngModel)]="csvCurrency" /></label
        ><label>Unit<input maxlength="80" [(ngModel)]="csvUnit" /></label>
        <label
          >CSV file<input
            accept=".csv,text/csv"
            aria-label="Import market data CSV"
            type="file"
            [disabled]="busy"
            (change)="importCsv($event)"
        /></label>
      </div>
      <p>
        Columns: date,value,available_at (optional). Dates must be ISO dates or
        timestamps. No candles or trading volume are inferred. Without
        available_at, historical publication timing is unverified. Limit: 1 MiB
        and 5,000 observations.
      </p>
    </details>
    @if (message) {
      <p role="status">{{ message }}</p>
    }
    @if (error) {
      <p class="error" role="alert">{{ error }}</p>
    }
    <details>
      <summary>Feed status and source information</summary>
      @for (providerStatus of providers; track providerStatus.id) {
        <p>
          <strong>{{ providerStatus.id }}</strong> ·
          {{ providerStatus.status }} · {{ providerStatus.message }}
        </p>
      }
      @for (feed of feeds; track feed.symbol) {
        <div class="source">
          <strong>{{ feed.symbol }}</strong> · {{ feed.status?.state }}
          <p>
            {{ feed.instrument?.source }} · {{ feed.instrument?.unit }} ·
            {{ feed.instrument?.frequency }} ·
            {{ feed.timeSemantics?.description }}
          </p>
          @if (feed.instrument?.sourceUrl) {
            <a
              rel="noopener noreferrer"
              target="_blank"
              [href]="feed.instrument.sourceUrl"
              >Original source</a
            >
          }
          <p>{{ feed.instrument?.license }}</p>
          <p>{{ feed.status?.message }}</p>
          @for (warning of feed.warnings; track warning) {
            <p>{{ warning }}</p>
          }
        </div>
      }
    </details>
  </section>`,
  styles: [
    `
      :host {
        display: block;
      }
      .feeds {
        padding: 1rem 1.25rem;
        border-block: 1px solid var(--border);
        background: var(--panel);
      }
      h2 {
        font-size: 1rem;
        margin: 0 0 0.75rem;
      }
      .feed-controls {
        display: flex;
        align-items: end;
        flex-wrap: wrap;
        > * {
          flex: 0 1 auto;
          width: auto;
        }
        gap: 0.5rem;
      }
      label {
        display: flex;
        flex-direction: column;
        gap: 0.25rem;
        font-size: 0.8rem;
      }
      input,
      select,
      button {
        background: var(--field);
        color: var(--text);
        border: 1px solid var(--border);
        border-radius: 5px;
        padding: 0.5rem;
        font: inherit;
        max-width: 100%;
      }
      input[name='query'] {
        width: 440px;
      }
      button {
        cursor: pointer;
      }
      p,
      small {
        font-size: 0.76rem;
        color: var(--muted);
      }
      small {
        display: block;
      }
      .results {
        display: flex;
        flex-wrap: wrap;
        gap: 0.4rem;
        max-height: 180px;
        overflow: auto;
        margin: 0.75rem 0;
      }
      .results button {
        text-align: start;
        font-size: 0.75rem;
      }
      .policy {
        flex-direction: row;
        align-items: center;
        margin-top: 0.75rem;
      }
      details {
        margin-top: 0.75rem;
      }
      summary {
        cursor: pointer;
        font-size: 0.8rem;
      }
      .error {
        color: #e77b7b;
      }
      .source {
        border-top: 1px solid var(--border);
        padding: 0.5rem 0;
      }
      a {
        color: #6997ed;
      }
    `
  ]
})
export class GfMarketAnalysisFeedsComponent implements OnInit {
  @Input() public allowRevised = false;
  @Input() public feeds: any[] = [];
  public readonly selectSymbol = output<string>();
  public readonly feedsChanged = output<void>();
  public readonly researchChanged = output<boolean>();
  public query = '';
  public instruments: any[] = [];
  public providers: any[] = [];
  public credentials: Record<string, boolean> = {};
  public provider = 'fred';
  public key = '';
  public secret = '';
  public csvName = 'My data';
  public csvCurrency = 'USD';
  public csvUnit = 'value';
  public busy = false;
  public error = '';
  public message = '';
  private readonly http = inject(HttpClient);
  private readonly changeDetector = inject(ChangeDetectorRef);
  private readonly base = '/api/v1/market-analysis/data';
  public ngOnInit() {
    void this.search();
    void this.refreshKeys();
  }
  public async search() {
    await this.perform(async () => {
      const result = await firstValueFrom(
        this.http.get<any>(this.base + '/catalog', {
          params: { query: this.query }
        })
      );
      this.instruments = result.instruments;
      this.providers = result.providers;
    });
  }
  public async saveKey() {
    await this.perform(async () => {
      await firstValueFrom(
        this.http.put(this.base + '/credentials/' + this.provider, {
          key: this.key,
          secret: this.secret || undefined
        })
      );
      this.key = this.secret = '';
      await this.refreshKeys();
      this.feedsChanged.emit();
      this.message = 'Credential saved. Reload the selected chart to use it.';
    });
  }
  public async removeKey() {
    await this.perform(async () => {
      await firstValueFrom(
        this.http.delete(this.base + '/credentials/' + this.provider)
      );
      await this.refreshKeys();
      this.feedsChanged.emit();
      this.message = 'Credential removed.';
    });
  }
  public async importCsv(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    if (file.size > 1048576) {
      this.error = 'CSV limit: 1 MiB';
      return;
    }
    await this.perform(async () => {
      const instrument = await firstValueFrom(
        this.http.post<any>(this.base + '/import', {
          name: this.csvName,
          csv: await file.text(),
          currency: this.csvCurrency,
          unit: this.csvUnit,
          frequency: 'daily'
        })
      );
      this.message = 'Imported ' + instrument.symbol;
      await this.search();
      this.feedsChanged.emit();
      this.selectSymbol.emit(instrument.symbol);
    });
    input.value = '';
  }
  private async refreshKeys() {
    this.credentials = await firstValueFrom(
      this.http.get<Record<string, boolean>>(this.base + '/credentials')
    );
  }
  private async perform(action: () => Promise<void>) {
    this.busy = true;
    this.error = '';
    try {
      await action();
    } catch (e) {
      this.error = e?.error?.message ?? e?.message ?? 'Data request failed';
    } finally {
      this.busy = false;
      this.changeDetector.detectChanges();
    }
  }
}
