import { readFileSync } from 'node:fs';

/**
 * Secret files: for each NAME below, if NAME_FILE is set (for example by
 * Docker/Kubernetes secrets mounted under /run/secrets), read the value
 * from that file so the secret never appears in the process environment
 * definition, compose file, or image. An explicit NAME wins.
 * Import this module before anything that reads these variables.
 */
export const SECRET_VARIABLES = [
  'DATABASE_URL',
  'REDIS_URL',
  'JWT_SECRET',
  'SMTP_URL',
  'SMTP_PASS',
  'VAPID_PRIVATE_KEY',
  'METRICS_TOKEN',
  'SENTRY_DSN'
] as const;

export function loadSecretFiles(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of SECRET_VARIABLES) {
    const file = env[`${name}_FILE`];
    if (!env[name] && file) {
      env[name] = readFileSync(file, 'utf8').trim();
    }
  }
}

loadSecretFiles();
