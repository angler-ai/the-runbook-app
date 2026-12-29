import { statusLabel } from '../../ui/status/StatusPill';
import { choices, type Filters } from './filters';

const sources: Record<NonNullable<Filters['start_kind']>[number], string> = {
  schedule: 'Schedule',
  webhook: 'Webhook',
  call: 'Another runbook',
  person: 'Person',
  agent: 'Agent',
  token: 'API token',
  other: 'Other',
};
export function valueLabel(field: string, key: string, fallback = key) {
  if (field === 'project' && !key) return 'No project';
  if (field === 'status') {
    const status = choices.status.find((choice) => choice === key);
    if (status) return statusLabel(status);
  }
  if (field === 'start_kind') {
    const source = choices.start_kind.find((choice) => choice === key);
    if (source) return sources[source];
  }
  return fallback;
}

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
export function money(value: number) {
  return value > 0 && value < 0.01 ? '<$0.01' : usd.format(value);
}
export function percent(value: number) {
  return value.toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 1 });
}
