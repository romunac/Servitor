import type { AlertPolicy, AlertPolicyInput, MetricName } from './api';

// The form keeps what the user typed as text, so a half-typed number is not
// lost; it becomes an AlertPolicyInput only after validation. The rules
// mirror the API's (server.ts policySchema and policyValid), so most
// mistakes are caught before a round trip.

export interface PolicyDraft {
  name: string;
  metric: MetricName;
  warningThreshold: string;
  criticalThreshold: string;
  sustainedSeconds: string;
  hysteresis: string;
  enabled: boolean;
}

export type PolicyField = keyof PolicyDraft;
export type PolicyErrors = Partial<Record<PolicyField, string>>;

export const MAX_SUSTAINED_SECONDS = 86_400;

export function emptyDraft(): PolicyDraft {
  return {
    name: '',
    metric: 'temperature_c',
    warningThreshold: '',
    criticalThreshold: '',
    sustainedSeconds: '0',
    hysteresis: '0',
    enabled: true
  };
}

export function draftFrom(policy: AlertPolicy): PolicyDraft {
  return {
    name: policy.name,
    metric: policy.metric,
    warningThreshold: String(policy.warningThreshold),
    criticalThreshold: String(policy.criticalThreshold),
    sustainedSeconds: String(policy.sustainedSeconds),
    hysteresis: String(policy.hysteresis),
    enabled: policy.enabled
  };
}

function number(text: string): number | null {
  const trimmed = text.trim().replace(',', '.');
  if (!trimmed) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

export function validateDraft(draft: PolicyDraft): { input: AlertPolicyInput } | { errors: PolicyErrors } {
  const errors: PolicyErrors = {};
  const name = draft.name.trim();
  if (!name) errors.name = 'Give the policy a name.';
  else if (name.length > 200) errors.name = 'Use 200 characters or fewer.';

  const warning = number(draft.warningThreshold);
  const critical = number(draft.criticalThreshold);
  const sustained = number(draft.sustainedSeconds);
  const hysteresis = number(draft.hysteresis);

  if (warning === null) errors.warningThreshold = 'Enter a number.';
  if (critical === null) errors.criticalThreshold = 'Enter a number.';
  else if (warning !== null && critical <= warning) errors.criticalThreshold = 'Must be above the warning threshold.';

  if (sustained === null || !Number.isInteger(sustained) || sustained < 0 || sustained > MAX_SUSTAINED_SECONDS) {
    errors.sustainedSeconds = `Enter whole seconds from 0 to ${MAX_SUSTAINED_SECONDS}.`;
  }

  if (hysteresis === null || hysteresis < 0) errors.hysteresis = 'Enter 0 or more.';
  else if (warning !== null && critical !== null && critical > warning && hysteresis >= critical - warning) {
    errors.hysteresis = `Must be less than the gap between the thresholds (${critical - warning}).`;
  }

  if (Object.keys(errors).length) return { errors };
  return {
    input: {
      name,
      metric: draft.metric,
      warningThreshold: warning as number,
      criticalThreshold: critical as number,
      sustainedSeconds: sustained as number,
      hysteresis: hysteresis as number,
      enabled: draft.enabled
    }
  };
}

/** "Immediately", "90 s", "5 min", "1 h 30 min". */
export function formatDuration(seconds: number): string {
  if (seconds <= 0) return 'Immediately';
  if (seconds < 60 || seconds % 60 !== 0) return seconds < 120 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  const minutes = seconds / 60;
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}
