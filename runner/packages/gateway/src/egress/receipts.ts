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
  private confirming = false;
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

  async confirm(id: unknown, reference: unknown): Promise<void> {
    if (!this.fence || !exchangeId(id) || id !== this.observed || !providerRef(reference) || this.confirming) deny();
    if (this.confirmed !== undefined) {
      if (this.confirmed !== reference) deny();
      return;
    }
    this.confirming = true;
    try {
      await this.fence.confirm(id, reference);
      this.confirmed = reference;
    } finally {
      this.confirming = false;
    }
  }
}
