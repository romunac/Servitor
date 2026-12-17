import pg from 'pg';
import { reportError } from './observability.js';

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000
});

// pg emits 'error' on the pool when an idle client loses its connection (a
// database restart or failover). Without a listener Node treats that as an
// uncaught exception and the process exits; the pool already discards the
// broken client and opens a new one on the next query.
pool.on('error', (error) => {
  console.error('postgres_idle_client_error', error.message);
  reportError(error, 'database');
});
