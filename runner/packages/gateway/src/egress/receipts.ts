import { exchangeId, providerRef, type BeginExchange } from '@runbook/runner-shared/gateway-operation';
import { deny } from './rules.ts';

export interface ReceiptFence {
  /** Core atomically commits sending for the active owner. Only one caller can succeed. */
  begin(input: BeginExchange): Promise<string>;
  confirm(exchange: string, providerRef: string): Promise<void>;
}

export class Exchanges {
  private attempted = false;
  private observed?: string;
  private pending?: { reference: string; promise: Promise<void> };
  private confirmed?: string;

  private readonly fence?: ReceiptFence;

  constructor(fence?: ReceiptFence) {
    this.fence = fence;
  }

  async begin(input: BeginExchange): Promise<string> {
    if (this.attempted || !this.fence) deny();
    // Even a lost acknowledgement consumes this listener's send attempt.
    // Across listeners and generations, only the durable core fence decides.
    this.attempted = true;
    const id = await this.fence.begin(input);
    if (!exchangeId(id)) deny();
    return id;
  }

  observe(id: string): void {
    this.observed = id;
  }

  /** True only once this exact exchange is confirmed with this exact reference. */
  confirmedAs(id: unknown, reference: unknown): boolean {
    return this.confirmed !== undefined && id === this.observed && reference === this.confirmed;
  }

  /**
   * Idempotent for one reference: a repeat after success returns at once,
   * and a repeat while the first is in flight shares its outcome (the
   * gateway's own declared-receipt confirmation can overlap an SDK retry).
   */
  async confirm(id: unknown, reference: unknown): Promise<void> {
    if (!this.fence || !exchangeId(id) || id !== this.observed || !providerRef(reference)) deny();
    if (this.confirmed !== undefined) {
      if (this.confirmed !== reference) deny();
      return;
    }
    if (this.pending) {
      if (this.pending.reference !== reference) deny();
      return this.pending.promise;
    }
    const promise = this.fence.confirm(id, reference)
      .then(() => { this.confirmed = reference; })
      .finally(() => { this.pending = undefined; });
    this.pending = { reference, promise };
    return promise;
  }
}
