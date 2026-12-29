// One ledger per suite. Reserve and settle run synchronously on the Node
// event loop. Keep uncertain charges at the full hold until the suite ends.
export class Budget {
  private readonly holds = new Map<string, number>();
  private remaining: number;

  constructor(max: number) {
    if (!Number.isFinite(max) || max <= 0) throw new Error('Set a positive ASSISTANT_EVAL_MAX_USD');
    this.remaining = max;
  }

  reserve(id: string, amount: number) {
    if (!Number.isFinite(amount) || amount <= 0 || this.holds.has(id) || amount > this.remaining)
      throw new Error('Reservation refused');
    this.remaining -= amount;
    this.holds.set(id, amount);
    return { reservation_id: id, amount_usd: amount };
  }

  settle(id: string, actual: number, pending: boolean) {
    const hold = this.holds.get(id);
    if (hold === undefined || !Number.isFinite(actual) || actual < 0) throw new Error('Invalid settlement');
    this.holds.delete(id);
    this.remaining += hold - (pending ? Math.max(actual, hold) : actual);
  }
}
