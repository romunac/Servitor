# Contributing to Servitor

## Set up

Follow the README's development quick start: PostgreSQL and Redis from `deploy/compose.yaml`, then the API, the agent and the dashboard. [ARCHITECTURE.md](ARCHITECTURE.md) explains how the parts fit together.

## Run the checks before you push

API (`services/api`), against a separate database whose name ends in `_test`, because the tests delete every row:

```sh
createdb servitor_test   # once
DATABASE_URL=postgres://servitor:servitor-local-only@localhost:5432/servitor_test npm test
npm run typecheck
```

Dashboard (`services/dashboard`):

```sh
npm test
npm run build
```

Agent (`agent`):

```sh
gofmt -l .        # must print nothing
go vet ./...
go test ./...
```

CI runs these and more (image builds, the backup and restore drill, alert-rule tests, dependency and secret scanning) on every pull request.

## Pull requests

- Keep each pull request to one change, with a test that fails without it.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages and titles: `feat(api): ...`, `fix(agent): ...`, `docs: ...`, `test(api): ...`, `ci: ...`.
- In the description, say what was wrong before and what is true after, in plain words, then how.
- New environment variables go in `services/api/.env.example`, and in `deploy/production/compose.yaml` when production needs them.
- A new migration file is added to every place that lists migrations (see ARCHITECTURE.md).
- Some files use Windows line endings (CRLF), among them `services/api/src/store.ts`. Keep the ending a file already has.

## Security

Never commit secrets, put them on a command line, or write them to logs or audit entries. Report vulnerabilities as described in [SECURITY.md](SECURITY.md).
