# Rules
- Do not use Python; it is not installed on this computer. Use Node.js or TypeScript for scripts instead.
- Write direct, flat code. Do NOT create wrapper classes, factories, or interfaces unless used in 3+ places.
- Keep files small and minimal.
- ONLY write integration tests for core happy-path and critical failure flows. Do NOT test trivial helpers, types, or mocked internals.
- Complete ONE task at a time, then stop for human review.

## Task lists

- Never add `Progress:` paragraphs or historical logs to any `tasks.md`.
  Only change task checkboxes from `[ ]` to `[x]`.
- A service task is done when that service works against mocks, simulators, or
  the local Controller API, as applicable. Physical hardware, deployment
  checks, and another service's UI do not block service tasks.
- A Controller task is done when its route, PostgreSQL logic, and parser
  client call work against the simulator, where applicable. Physical Arduino,
  website UI, and mobile app work do not block Controller tasks.

## Verification

- Verify changes with typechecks and high-value happy-path and error
  integration checks.
- For the Controller, do not write new unit tests; CT-080 through CT-086 are
  frozen. Use `npm run typecheck` and existing integration tests only.

## Architecture

- Avoid speculative abstractions, offline replay queues, and complex recovery
  state machines unless explicitly requested.
- For the Controller, assume local PostgreSQL is available and return a clean
  HTTP 503 on database connection errors. Do not build offline disk replay
  queues.
