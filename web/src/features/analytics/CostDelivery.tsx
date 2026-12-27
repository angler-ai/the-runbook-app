import { Label, Checkbox } from '../../ui/primitives';
import { SearchPicker } from '../../ui/primitives/SearchPicker';
import { timeZones } from '../runbook/schedule';
import { useState } from 'react';
import { useQuery, useMutation } from '@tanstack/react-query';
import { api, ApiError, type Schemas } from '../../api/client';
import { Button } from '../../ui/primitives/button';
import { Input, nativeSelectClasses } from '../../ui/primitives/input';
import {
  Dialog,
  DialogContent,
  DialogTrigger,
  DialogTitle,
  DialogDescription,
} from '../../ui/primitives/dialog';

type Settings = Schemas['CostReportSettings'];
const path = '/v1/orgs/{org}/analytics/delivery';
export function CostDelivery({ org }: { org: string }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Settings>();
  const params = { path: { org } };
  const settings = useQuery({
    queryKey: ['analytics', org, 'delivery'],
    enabled: open,
    queryFn: async () => (await api.GET(path, { params })).data!,
  });
  const save = useMutation({
    mutationFn: async (body: Settings) => api.PUT(path, { params, body }),
    onSuccess: () => {
      void settings.refetch();
      setOpen(false);
      setDraft(undefined);
    },
  });
  const s = draft ?? settings.data;
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        setDraft(undefined);
        save.reset();
      }}
    >
      <DialogTrigger asChild>
        <Button variant="secondary">Slack cost reports</Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-auto">
        <DialogTitle>Slack cost reports</DialogTitle>
        <DialogDescription>
          Share organization totals at 09:00 in the report time zone. Clear the channel to turn off
          reports and alerts.
        </DialogDescription>
        {settings.isPending && <p role="status">Loading settings…</p>}
        {settings.error && <p role="alert">Could not load settings.</p>}
        {s?.sent_at_ms && (
          <p className="text-sm">Last sent {new Date(s.sent_at_ms).toLocaleString()}</p>
        )}
        {s?.failed_at_ms && s.failed_at_ms >= (s.sent_at_ms ?? 0) && (
          <p role="alert" className="text-sm">
            Last message failed: {s.last_error} ({new Date(s.failed_at_ms).toLocaleString()}).{' '}
            {s.last_error === 'delivery_unknown'
              ? 'Check Slack for the message. We won’t retry because it may have arrived.'
              : 'Check the channel ID and invite the app to the channel. If needed, check the Slack app permissions.'}
          </p>
        )}
        {s && (
          <form
            className="grid gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate(s);
            }}
          >
            <Label className="grid gap-1" htmlFor="delivery-channel">
              Slack channel ID
              <Input
                id="delivery-channel"
                value={s.channel}
                onChange={(e) => setDraft({ ...s, channel: e.target.value.trim() })}
              />
            </Label>
            <Label className="grid gap-1">
              Schedule
              <select
                className={nativeSelectClasses}
                value={s.cadence}
                onChange={(e) => setDraft({ ...s, cadence: e.target.value })}
              >
                <option value="weekly">Every Monday</option>
                <option value="daily">Daily</option>
                <option value="off">Off</option>
              </select>
            </Label>
            <Label htmlFor="delivery-zone">Report time zone</Label>
            <SearchPicker
              id="delivery-zone"
              label="time zones"
              options={timeZones().map((value) => ({ value, label: value }))}
              value={s.tz}
              onChange={(tz) => setDraft({ ...s, tz })}
            />
            <div className="flex items-center gap-3">
              <Checkbox
                id="delivery-alert"
                checked={s.alert}
                onCheckedChange={(checked) => setDraft({ ...s, alert: checked === true })}
              />
              <Label htmlFor="delivery-alert">Send a spend alert once per day</Label>
            </div>
            {s.alert && (
              <>
                <Label className="grid gap-1" htmlFor="delivery-multiple">
                  Above this multiple of the previous 14 days’ daily average
                  <Input
                    id="delivery-multiple"
                    type="number"
                    required
                    min="0.01"
                    step="any"
                    value={s.multiplier}
                    onChange={(e) => setDraft({ ...s, multiplier: e.target.valueAsNumber })}
                  />
                </Label>
                <Label className="grid gap-1" htmlFor="delivery-minimum">
                  Minimum spend in USD
                  <Input
                    id="delivery-minimum"
                    type="number"
                    required
                    min="0"
                    step="any"
                    value={s.minimum_usd}
                    onChange={(e) => setDraft({ ...s, minimum_usd: e.target.valueAsNumber })}
                  />
                </Label>
              </>
            )}
            {save.error && (
              <p role="alert">
                {save.error instanceof ApiError && save.error.status === 409
                  ? 'Configure the server Slack app first.'
                  : 'Could not save. Check the channel ID, time zone and thresholds.'}
              </p>
            )}
            <Button type="submit" disabled={save.isPending || !draft}>
              Save changes
            </Button>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
