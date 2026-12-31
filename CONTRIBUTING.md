# Contributing to atomicassets-api

Thanks for your interest in contributing. This guide covers how to set up
a development environment, the conventions we follow, and what to expect
from the review process.

## Development setup

Use Node.js 26 (see `.nvmrc`) and the pnpm version pinned in `package.json`.
Node.js 26 omits Corepack. These commands install pnpm for your user and
add it to the current shell's search path.

```sh
git clone https://github.com/atomicassets/atomicassets-api.git
cd atomicassets-api
npm install --prefix "$HOME/.local/share/atomicassets-api" --no-save "$(node -p 'require("./package.json").packageManager')"
export PATH="$HOME/.local/share/atomicassets-api/node_modules/.bin:$PATH"
pnpm install --frozen-lockfile
```

Run the standard checks:

```sh
pnpm build         # compile TypeScript to ./build
pnpm check-types   # type-only check
pnpm test          # unit tests (Vitest)
pnpm lint          # ESLint
```

For integration / end-to-end tests, use dedicated local Postgres and Redis/Valkey
services with explicit `POSTGRES_TEST_*` / `REDIS_TEST_*` variables. Test commands
never use operator connection configs. See [README.md](./README.md#development)
for setup, coverage, and watch commands.

## Branching and commits

- Branch from `main`. Feature branches are usually named
  `feat/short-summary`, `fix/short-summary`, `chore/short-summary`,
  etc. Anything sensible works.
- Commit messages follow the
  [Conventional Commits](https://www.conventionalcommits.org/) style.
  The first line is `type(scope): summary` (under ~72 characters) and the
  body explains the *why*. Common types in this repo: `feat`, `fix`,
  `perf`, `refactor`, `chore`, `docs`, `build`, `ci`, `test`.
- Every commit must be signed off (DCO). Add `-s` to your `git commit`
  invocation, or configure git to do it by default:
  `git config --global format.signoff true`. The CI checks for sign-off
  on every commit in a PR.

## Pull requests

- Open a PR against `main`. Keep it focused on a single concern; large
  PRs that touch many areas at once are hard to review and slow to land.
- The PR description should explain what changed and why. Link any
  related issues.
- CI runs lint, typecheck, build, and the unit test suite. The PR cannot
  merge until CI is green.
- A maintainer will review and either request changes or approve. We aim
  to respond within a few business days.
- Once approved and CI is green, a maintainer will squash-merge.

## Code style

- TypeScript with strict-ish settings (see `tsconfig.json`).
- Four-space indentation, single quotes, trailing commas where Prettier
  would put them.
- Prefer `const` over `let`; avoid `any` unless interacting with
  intentionally untyped boundaries.
- Public API changes should be reflected in the OpenAPI definitions
  under `definitions/`.

## Reporting bugs

Open a [GitHub issue](https://github.com/atomicassets/atomicassets-api/issues/new)
with:

- The chain you are running against and the contract namespace involved.
- Configuration snippets (with secrets redacted).
- A minimal reproduction or the request that produced the unexpected
  result.
- Logs from the filler or server (for debug lines, set
  `LOG_LEVEL=debug` and a `NODE_ENV` other than `production`).

## Reporting security issues

Please do not file public issues for security concerns. See
[SECURITY.md](./SECURITY.md).

## License

By contributing, you agree that your contributions will be licensed
under the MIT License. See [LICENSE](./LICENSE) for the full terms.
