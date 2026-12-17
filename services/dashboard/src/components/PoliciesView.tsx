import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, SessionExpiredError, type AlertPolicy, type ApiClient, type MetricName } from '../api';
import { METRICS, METRIC_ORDER } from '../format';
import {
  draftFrom,
  emptyDraft,
  formatDuration,
  validateDraft,
  type PolicyDraft,
  type PolicyErrors,
  type PolicyField
} from '../policyForm';
import { usePolled } from '../useFleet';

function saveMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return 'Only tenant admins can change alert policies.';
    if (error.code === 'invalid_policy') return 'The API refused these values. Check the thresholds and hysteresis.';
    if (error.code === 'policy_not_found') return 'This policy no longer exists. Reload the page.';
    return `The API refused the change (${error.code}).`;
  }
  return 'Could not reach the Servitor API. Try again.';
}

type Editing = { mode: 'new' } | { mode: 'edit'; policy: AlertPolicy } | null;

export function PoliciesView({
  api,
  tenantId,
  canEdit,
  onError
}: {
  api: ApiClient;
  tenantId: string;
  canEdit: boolean;
  onError: (error: unknown) => void;
}) {
  const load = useCallback(() => api.policies(tenantId).then((r) => r.policies), [api, tenantId]);
  const policies = usePolled(load, 0);
  const [editing, setEditing] = useState<Editing>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // The API resolves a policy's open incidents when it is turned off, so that
  // step asks once before it runs.
  const [confirmingOff, setConfirmingOff] = useState<AlertPolicy | null>(null);

  useEffect(() => {
    if (policies.error) onError(policies.error);
  }, [policies.error, onError]);

  async function setEnabled(policy: AlertPolicy, enabled: boolean) {
    setBusyId(policy.id);
    setToggleError(null);
    setConfirmingOff(null);
    try {
      await api.updatePolicy(tenantId, policy.id, { ...policyInput(policy), enabled });
      policies.reload();
    } catch (caught) {
      if (caught instanceof SessionExpiredError) onError(caught);
      else setToggleError(saveMessage(caught));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section aria-labelledby="policies-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 id="policies-title" className="text-2xl font-semibold">
          Alert policies
        </h1>
        {canEdit && !editing && (
          <button
            type="button"
            onClick={() => setEditing({ mode: 'new' })}
            className="rounded bg-accent px-3 py-1.5 text-sm font-semibold text-ink"
          >
            New policy
          </button>
        )}
      </div>
      <p className="mt-2 max-w-2xl text-sm text-muted">
        A policy opens a warning or critical incident when a host's reading stays at or above a threshold for the
        sustained time. The incident recovers once the reading falls below the warning threshold minus the hysteresis.
      </p>
      {!canEdit && <p className="mt-2 text-sm text-muted">Only tenant admins can change alert policies.</p>}

      {editing && (
        <PolicyForm
          key={editing.mode === 'edit' ? editing.policy.id : 'new'}
          title={editing.mode === 'edit' ? `Edit ${editing.policy.name}` : 'New policy'}
          initial={editing.mode === 'edit' ? draftFrom(editing.policy) : emptyDraft()}
          original={editing.mode === 'edit' ? editing.policy : undefined}
          onCancel={() => setEditing(null)}
          onSave={async (input) => {
            if (editing.mode === 'edit') await api.updatePolicy(tenantId, editing.policy.id, input);
            else await api.createPolicy(tenantId, input);
            setEditing(null);
            policies.reload();
          }}
          onSessionExpired={onError}
        />
      )}

      {confirmingOff && (
        <div role="alertdialog" aria-labelledby="confirm-off-text" className="mt-4 rounded-lg border border-warn bg-panel p-4">
          <p id="confirm-off-text" className="text-sm">
            Turning off {confirmingOff.name} also resolves its open incidents, and it opens no new ones until it is
            turned back on.
          </p>
          <div className="mt-3 flex gap-3">
            <button
              type="button"
              disabled={busyId === confirmingOff.id}
              onClick={() => void setEnabled(confirmingOff, false)}
              className="rounded bg-accent px-3 py-1.5 text-sm font-semibold text-ink disabled:opacity-60"
            >
              Turn off and resolve
            </button>
            <button type="button" onClick={() => setConfirmingOff(null)} className="text-sm text-muted hover:text-text">
              Keep it on
            </button>
          </div>
        </div>
      )}

      {toggleError && (
        <p role="alert" className="mt-4 text-sm text-danger">
          {toggleError}
        </p>
      )}

      {!policies.data ? (
        policies.error && !(policies.error instanceof SessionExpiredError) ? (
          <div role="alert" className="mt-6">
            <p className="text-danger">Could not load the alert policies.</p>
            <button type="button" onClick={policies.reload} className="mt-2 text-sm text-accent">
              Try again
            </button>
          </div>
        ) : (
          <p className="mt-6 text-muted">Loading alert policies…</p>
        )
      ) : policies.data.length === 0 ? (
        <div className="mt-8 rounded-lg border border-dashed border-line p-8 text-center text-muted">
          No alert policies yet, so no incidents will open.{canEdit ? ' Add one with New policy.' : ''}
        </div>
      ) : (
        <div className="mt-6 overflow-x-auto rounded-lg border border-line">
          <table className="w-full min-w-[760px] text-left text-sm">
            <thead className="bg-panel text-xs uppercase tracking-wider text-muted">
              <tr>
                <th scope="col" className="px-4 py-3 font-medium">Policy</th>
                <th scope="col" className="px-4 py-3 font-medium">Metric</th>
                <th scope="col" className="px-4 py-3 font-medium">Warning</th>
                <th scope="col" className="px-4 py-3 font-medium">Critical</th>
                <th scope="col" className="px-4 py-3 font-medium">Sustained</th>
                <th scope="col" className="px-4 py-3 font-medium">Hysteresis</th>
                <th scope="col" className="px-4 py-3 font-medium">State</th>
                {canEdit && (
                  <th scope="col" className="px-4 py-3 font-medium">
                    <span className="sr-only">Actions</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {policies.data.map((policy) => (
                <tr key={policy.id} className="border-t border-line">
                  <th scope="row" className="px-4 py-3 font-medium">
                    {policy.name}
                    <span className="ml-2 font-mono text-xs text-muted">v{policy.version}</span>
                  </th>
                  <td className="px-4 py-3">{METRICS[policy.metric].label}</td>
                  <td className="px-4 py-3 font-mono text-warn">{threshold(policy.metric, policy.warningThreshold)}</td>
                  <td className="px-4 py-3 font-mono text-danger">{threshold(policy.metric, policy.criticalThreshold)}</td>
                  <td className="px-4 py-3">{formatDuration(policy.sustainedSeconds)}</td>
                  <td className="px-4 py-3 font-mono">{threshold(policy.metric, policy.hysteresis)}</td>
                  <td className="px-4 py-3">{policy.enabled ? 'On' : <span className="text-muted">Off</span>}</td>
                  {canEdit && (
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => setEditing({ mode: 'edit', policy })}
                        className="text-accent hover:underline"
                        aria-label={`Edit ${policy.name}`}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        disabled={busyId === policy.id}
                        onClick={() => (policy.enabled ? setConfirmingOff(policy) : void setEnabled(policy, true))}
                        className="ml-4 text-muted hover:text-text disabled:opacity-60"
                        aria-label={`${policy.enabled ? 'Turn off' : 'Turn on'} ${policy.name}`}
                      >
                        {policy.enabled ? 'Turn off' : 'Turn on'}
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** Thresholds as the admin typed them, without the rounding used for readings. */
function threshold(metric: MetricName, value: number): string {
  return `${value}${METRICS[metric].unit}`;
}

function policyInput(policy: AlertPolicy) {
  const { name, metric, warningThreshold, criticalThreshold, sustainedSeconds, hysteresis, enabled } = policy;
  return { name, metric, warningThreshold, criticalThreshold, sustainedSeconds, hysteresis, enabled };
}

function PolicyForm({
  title,
  initial,
  original,
  onSave,
  onCancel,
  onSessionExpired
}: {
  title: string;
  initial: PolicyDraft;
  original?: AlertPolicy;
  onSave: (input: ReturnType<typeof policyInput>) => Promise<void>;
  onCancel: () => void;
  onSessionExpired: (error: unknown) => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<PolicyErrors>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const unit = METRICS[draft.metric].unit;
  const resolvesIncidents = closeReason(original, draft);

  function set<K extends PolicyField>(field: K, value: PolicyDraft[K]) {
    setDraft((d) => ({ ...d, [field]: value }));
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const result = validateDraft(draft);
    if ('errors' in result) {
      setErrors(result.errors);
      return;
    }
    setErrors({});
    setBusy(true);
    setSaveError(null);
    try {
      await onSave(result.input);
    } catch (caught) {
      if (caught instanceof SessionExpiredError) onSessionExpired(caught);
      else setSaveError(saveMessage(caught));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="mt-6 rounded-lg border border-line bg-panel p-4" aria-labelledby="policy-form-title">
      <h2 id="policy-form-title" className="text-lg font-semibold">
        {title}
      </h2>
      <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Field id="policy-name" label="Name" error={errors.name}>
          <input
            id="policy-name"
            value={draft.name}
            maxLength={200}
            onChange={(e) => set('name', e.target.value)}
            className={inputClass(errors.name)}
          />
        </Field>
        <Field id="policy-metric" label="Metric">
          <select
            id="policy-metric"
            value={draft.metric}
            onChange={(e) => set('metric', e.target.value as MetricName)}
            className={inputClass()}
          >
            {METRIC_ORDER.map((metric) => (
              <option key={metric} value={metric}>
                {METRICS[metric].label} ({METRICS[metric].unit})
              </option>
            ))}
          </select>
        </Field>
        <Field id="policy-enabled" label="State">
          <label className="flex items-center gap-2 py-2 text-sm">
            <input
              id="policy-enabled"
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) => set('enabled', e.target.checked)}
            />
            On
          </label>
        </Field>
        <Field id="policy-warning" label={`Warning at (${unit})`} error={errors.warningThreshold}>
          <input
            id="policy-warning"
            inputMode="decimal"
            value={draft.warningThreshold}
            onChange={(e) => set('warningThreshold', e.target.value)}
            className={inputClass(errors.warningThreshold)}
          />
        </Field>
        <Field id="policy-critical" label={`Critical at (${unit})`} error={errors.criticalThreshold}>
          <input
            id="policy-critical"
            inputMode="decimal"
            value={draft.criticalThreshold}
            onChange={(e) => set('criticalThreshold', e.target.value)}
            className={inputClass(errors.criticalThreshold)}
          />
        </Field>
        <Field id="policy-sustained" label="Sustained for (seconds)" error={errors.sustainedSeconds}>
          <input
            id="policy-sustained"
            inputMode="numeric"
            value={draft.sustainedSeconds}
            onChange={(e) => set('sustainedSeconds', e.target.value)}
            className={inputClass(errors.sustainedSeconds)}
          />
        </Field>
        <Field id="policy-hysteresis" label={`Hysteresis (${unit})`} error={errors.hysteresis}>
          <input
            id="policy-hysteresis"
            inputMode="decimal"
            value={draft.hysteresis}
            onChange={(e) => set('hysteresis', e.target.value)}
            className={inputClass(errors.hysteresis)}
          />
        </Field>
      </div>
      {resolvesIncidents && (
        <p className="mt-4 text-sm text-warn">
          Saving resolves this policy's open incidents, because {resolvesIncidents}.
        </p>
      )}
      {saveError && (
        <p role="alert" className="mt-4 text-sm text-danger">
          {saveError}
        </p>
      )}
      <div className="mt-4 flex gap-3">
        <button type="submit" disabled={busy} className="rounded bg-accent px-3 py-1.5 text-sm font-semibold text-ink disabled:opacity-60">
          {busy ? 'Saving…' : 'Save policy'}
        </button>
        <button type="button" onClick={onCancel} className="text-sm text-muted hover:text-text">
          Cancel
        </button>
      </div>
    </form>
  );
}

/** Mirrors the API: turning a policy off or changing its metric resolves its open incidents. */
function closeReason(original: AlertPolicy | undefined, draft: PolicyDraft): string | null {
  if (!original) return null;
  if (original.enabled && !draft.enabled) return 'it will be off';
  if (original.metric !== draft.metric) return 'its metric changes';
  return null;
}

function Field({ id, label, error, children }: { id: string; label: string; error?: string; children: ReactNode }) {
  return (
    <div>
      <label htmlFor={id} className="block text-sm text-muted">
        {label}
      </label>
      <div className="mt-1">{children}</div>
      {error && (
        <p id={`${id}-error`} className="mt-1 text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

function inputClass(error?: string): string {
  return `w-full rounded border bg-ink px-3 py-2 text-sm outline-none focus:border-accent ${error ? 'border-danger' : 'border-line'}`;
}
