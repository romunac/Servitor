import type pg from 'pg';
import { audit, incidentEvent, recordNotificationIntent, setTenant } from './evaluate.js';
import { reportError } from './observability.js';

// Opt-in alerting for hosts that stop reporting. Metric policies only run
// when telemetry arrives, so a host that goes silent never breaches one and
// only shows as "offline" on the fleet screen. With
// HOST_OFFLINE_ALERT_AFTER_SECONDS set, a periodic check opens a critical
// incident (rule host_offline, no policy or metric) for every host whose
// last accepted batch is older than that, notifies like any other incident,
// and resolves it when the host reports again. Unset, nothing changes.

type Db = Pick<pg.Pool, 'connect' | 'query'>;

export const HOST_OFFLINE_RULE_KEY = 'host_offline';
export const MIN_OFFLINE_ALERT_SECONDS = 120;
export const MAX_OFFLINE_ALERT_SECONDS = 7 * 24 * 60 * 60;
/** How often the check runs when enabled. */
export const OFFLINE_CHECK_INTERVAL_MS = 60 * 1000;

/**
 * The silence, in seconds, after which a host is alerted on, or null when
 * the feature is off (unset or empty). Anything else that is not a whole
 * number within the bounds is a configuration error.
 */
export function hostOfflineAlertSecondsFromEnv(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.HOST_OFFLINE_ALERT_AFTER_SECONDS?.trim();
  if (!raw) return null;
  const seconds = Number(raw);
  if (!Number.isInteger(seconds) || seconds < MIN_OFFLINE_ALERT_SECONDS || seconds > MAX_OFFLINE_ALERT_SECONDS) {
    throw new Error(
      `HOST_OFFLINE_ALERT_AFTER_SECONDS must be a whole number of seconds from ${MIN_OFFLINE_ALERT_SECONDS} to ${MAX_OFFLINE_ALERT_SECONDS}`
    );
  }
  return seconds;
}

export interface OfflineCheckResult {
  tenantsChecked: number;
  incidentsOpened: number;
  incidentsRecovered: number;
}

/**
 * One pass over every live tenant. A host whose offline incident someone
 * resolved by hand is skipped until it reports again: that is how a retired
 * host is silenced.
 */
export async function checkOfflineHosts(db: Db, afterSeconds: number, now = new Date()): Promise<OfflineCheckResult> {
  const tenants = await db.query('SELECT id FROM tenants WHERE deleted_at IS NULL ORDER BY id');
  const result: OfflineCheckResult = { tenantsChecked: 0, incidentsOpened: 0, incidentsRecovered: 0 };
  for (const row of tenants.rows as { id: string }[]) {
    const counts = await checkTenant(db, row.id, afterSeconds, now);
    result.tenantsChecked += 1;
    result.incidentsOpened += counts.opened;
    result.incidentsRecovered += counts.recovered;
  }
  return result;
}

async function checkTenant(
  db: Db,
  tenantId: string,
  afterSeconds: number,
  now: Date
): Promise<{ opened: number; recovered: number }> {
  const cutoff = new Date(now.getTime() - afterSeconds * 1000);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await setTenant(client, tenantId);

    // Hosts back within the limit: close their offline incident.
    const back = await client.query(
      `SELECT i.id, i.host_id AS "hostId", i.severity
       FROM incidents i JOIN hosts h ON h.id = i.host_id AND h.tenant_id = i.tenant_id
       WHERE i.tenant_id = $1 AND i.rule_key = $2 AND i.status IN ('open', 'in_progress')
         AND h.last_seen_at >= $3
       ORDER BY i.id
       FOR UPDATE OF i`,
      [tenantId, HOST_OFFLINE_RULE_KEY, cutoff]
    );
    for (const incident of back.rows as { id: string; hostId: string; severity: string }[]) {
      await client.query(`UPDATE incidents SET status = 'resolved', resolved_at = $2 WHERE id = $1`, [incident.id, now]);
      await incidentEvent(client, { tenantId, incidentId: incident.id, eventType: 'recovered', fromValue: incident.severity, toValue: 'resolved' });
      await audit(client, {
        tenantId,
        action: 'incident_recovered',
        subjectType: 'incident',
        subjectId: incident.id,
        details: { hostId: incident.hostId, ruleKey: HOST_OFFLINE_RULE_KEY }
      });
    }

    // Hosts silent for longer than the limit, not already alerted on, and
    // not silenced by a manual resolve after their last report.
    const silent = await client.query(
      `SELECT h.id, EXTRACT(EPOCH FROM $3::timestamptz - h.last_seen_at)::float8 AS "silentSeconds"
       FROM hosts h
       WHERE h.tenant_id = $1 AND h.last_seen_at < $2
         AND NOT EXISTS (
           SELECT 1 FROM incidents i
           WHERE i.tenant_id = h.tenant_id AND i.host_id = h.id AND i.rule_key = $4
             AND (i.status IN ('open', 'in_progress')
                  OR (i.resolved_at >= h.last_seen_at
                      -- only a resolve by a person silences; recovering
                      -- here after a short report must not
                      AND NOT EXISTS (SELECT 1 FROM incident_events e
                                      WHERE e.incident_id = i.id AND e.event_type = 'recovered'))))
       ORDER BY h.id`,
      [tenantId, cutoff, now, HOST_OFFLINE_RULE_KEY]
    );
    let opened = 0;
    for (const host of silent.rows as { id: string; silentSeconds: number }[]) {
      const inserted = await client.query(
        `INSERT INTO incidents (tenant_id, host_id, rule_key, severity, status, current_value, opened_at)
         VALUES ($1, $2, $3, 'critical', 'open', $4, $5)
         ON CONFLICT (tenant_id, host_id, rule_key) WHERE status IN ('open', 'in_progress') DO NOTHING
         RETURNING id`,
        [tenantId, host.id, HOST_OFFLINE_RULE_KEY, Math.round(host.silentSeconds), now]
      );
      if (!inserted.rowCount) continue;
      const incidentId = inserted.rows[0].id as string;
      await incidentEvent(client, { tenantId, incidentId, eventType: 'opened', toValue: 'critical' });
      await audit(client, {
        tenantId,
        action: 'incident_opened',
        subjectType: 'incident',
        subjectId: incidentId,
        details: { hostId: host.id, ruleKey: HOST_OFFLINE_RULE_KEY, severity: 'critical', silentSeconds: Math.round(host.silentSeconds) }
      });
      await recordNotificationIntent(client, tenantId, incidentId, 'critical');
      opened += 1;
    }
    await client.query('COMMIT');
    return { opened, recovered: back.rowCount ?? 0 };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Runs the check every minute when HOST_OFFLINE_ALERT_AFTER_SECONDS is set,
 * never two passes at once in this process. Several API instances may run
 * it together: the unique open-incident index keeps one incident per host,
 * and `kick` asks the dispatcher to deliver new ones at once.
 */
export function scheduleOfflineHostChecks(db: Db, kick: () => void, env: NodeJS.ProcessEnv = process.env): (() => void) | null {
  const afterSeconds = hostOfflineAlertSecondsFromEnv(env);
  if (afterSeconds === null) return null;
  console.log('host_offline_alerts', JSON.stringify({ afterSeconds }));
  let running = false;
  const tick = (): void => {
    if (running) return;
    running = true;
    checkOfflineHosts(db, afterSeconds)
      .then((r) => {
        if (r.incidentsOpened + r.incidentsRecovered > 0) console.log('host_offline_check', JSON.stringify(r));
        if (r.incidentsOpened > 0) kick();
      })
      .catch((error: unknown) => {
        console.error('host_offline_check_failed', error instanceof Error ? error.message : String(error));
        reportError(error, 'evaluate');
      })
      .finally(() => {
        running = false;
      });
  };
  const timer = setInterval(tick, OFFLINE_CHECK_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
