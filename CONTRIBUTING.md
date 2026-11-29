# Contributing

1. Work on a feature branch. Keep changes small and reviewable.
2. Follow the security rules in [SECURITY.md](SECURITY.md) and [docs/security-model.md](docs/security-model.md). Never commit `.env*` files (except `.env.example`), key rings, certificates, runtime data, logs or databases. Tenant changes always go through preview, human approval with strong reauthentication and a job.
3. Before a pull request, run `npm run format:check`, `npm run lint`, `npm run typecheck`, `npx vitest run`, `npm run test:e2e:isolated` and, for script changes, the Pester suite.
4. Keep `docs/` accurate. Mark anything not tested against a real tenant as pending.
5. Never add real tenant data, identifiers, credentials or screenshots with tenant data. Use reserved example domains.
6. Microsoft endpoints, permissions and cmdlets must match current Microsoft or PnP documentation; cite the source in the change.
7. Contributions are made under the project's [MIT License](LICENSE). Submit only material you have the right to contribute and preserve existing copyright and third-party notices.
