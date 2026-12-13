import { useState, type FormEvent } from 'react';
import { ApiError } from '../api';

function loginMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'invalid_credentials') return 'That email and password do not match an account.';
    if (error.code === 'too_many_requests') return 'Too many sign-in attempts. Wait a few minutes and try again.';
    return `The API refused the sign-in (${error.code}).`;
  }
  return 'Could not reach the Servitor API. Check that it is running.';
}

export function LoginForm({ onLogin }: { onLogin: (email: string, password: string) => Promise<void> }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onLogin(email.trim(), password);
    } catch (caught) {
      setError(loginMessage(caught));
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center px-6">
      <form onSubmit={submit} className="w-full max-w-sm rounded-lg border border-line bg-panel p-8" aria-labelledby="login-title">
        <p className="font-mono text-xs uppercase tracking-widest text-accent">Servitor</p>
        <h1 id="login-title" className="mt-2 text-2xl font-semibold">
          Sign in to your fleet
        </h1>
        <label className="mt-6 block text-sm text-muted" htmlFor="email">
          Email
        </label>
        <input
          id="email"
          type="email"
          autoComplete="username"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="mt-1 w-full rounded border border-line bg-ink px-3 py-2 outline-none focus:border-accent"
        />
        <label className="mt-4 block text-sm text-muted" htmlFor="password">
          Password
        </label>
        <input
          id="password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="mt-1 w-full rounded border border-line bg-ink px-3 py-2 outline-none focus:border-accent"
        />
        {error && (
          <p role="alert" className="mt-4 text-sm text-danger">
            {error}
          </p>
        )}
        <button
          type="submit"
          disabled={busy}
          className="mt-6 w-full rounded bg-accent py-2 font-semibold text-ink transition hover:brightness-110 disabled:opacity-60"
        >
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </main>
  );
}
