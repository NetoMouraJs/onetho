# Testing strategy — Onetho

Reference for coverage, tooling choice, and gaps in the Tauri 2 + React desktop app (Alethe fork).

The detailed inventory (stack comparison, PTY strategy, coverage matrix, optional smokes) is maintained in Portuguese in [`TESTING.pt-BR.md`](./TESTING.pt-BR.md).

## Quick commands

| Suite | Command |
|-------|---------|
| Frontend unit/integration | `npm test` |
| Rust lib tests | `npm run test:rust` |
| Lint / format / typecheck | `npm run lint`, `npm run format:check`, `npm run build` |
| Optional Playwright smoke | `npm run test:playwright:smoke` |
| Desktop E2E (local) | `npm run test:e2e:build` then `npm run test:e2e` |

CI runs frontend checks plus Rust on Windows and Linux (`ci.yml`).
