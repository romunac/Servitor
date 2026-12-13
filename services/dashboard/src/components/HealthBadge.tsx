import type { HealthState } from '../api';
import { HEALTH } from '../format';

export function HealthBadge({ health }: { health: HealthState }) {
  const meta = HEALTH[health];
  return (
    <span className={`inline-flex items-center gap-2 text-sm ${meta.text}`} title={meta.description}>
      <span className={`h-2 w-2 rounded-full ${meta.dot}`} aria-hidden="true" />
      {meta.label}
    </span>
  );
}
