// Command-line arguments of `npm run jobs`, parsed apart from the job runner
// so that they can be tested without running a job.

export const JOB_COMMANDS = ['dispatch', 'retention', 'deletions', 'purge-tenant'] as const;
export type JobCommand = (typeof JOB_COMMANDS)[number];

export interface JobArgs {
  command: JobCommand;
  apply: boolean;
  tenantId?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const JOB_USAGE =
  'usage: jobs dispatch | retention [--tenant <uuid>] [--apply] | deletions [--apply] | purge-tenant --tenant <uuid> [--apply]';

/**
 * Returns the parsed arguments, or null when they are not valid. `--tenant`
 * must be followed by a UUID: a bare `--tenant` used to be read as "no
 * tenant", which turned a one-tenant retention run into one for every tenant.
 */
export function parseJobArgs(args: readonly string[]): JobArgs | null {
  const [command, ...rest] = args;
  if (!JOB_COMMANDS.includes(command as JobCommand)) return null;
  let apply = false;
  let tenantId: string | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--apply') {
      apply = true;
    } else if (arg === '--tenant' && tenantId === undefined) {
      const value = rest[i + 1];
      if (value === undefined || !UUID.test(value)) return null;
      tenantId = value.toLowerCase();
      i += 1;
    } else {
      return null;
    }
  }
  if (tenantId !== undefined && command !== 'retention' && command !== 'purge-tenant') return null;
  if (command === 'purge-tenant' && tenantId === undefined) return null;
  return { command: command as JobCommand, apply, tenantId };
}
