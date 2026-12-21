# uploads

File-hosting backend for **uploads.sh**, deployed to Cloudflare Workers. The
service is public: anyone can sign up and use the CLI, and paid plans are live,
so a bug here can reach real customers' files.

This file only holds what the code doesn't show. The repo layout is in the
README's [What's in this repo](README.md#whats-in-this-repo) table, and the
operator runbook is [docs/ops.md](docs/ops.md).

## Checks

```bash
pnpm bootstrap   # one-time local setup (deps, env templates, types, local D1, default workspace)
pnpm types       # generate each worker's Env; run after any wrangler.jsonc change
pnpm check       # oxlint + format, the CI "Lint & Format" gate
pnpm typecheck   # wrangler types + tsc across workspaces
pnpm test        # the whole suite in one vitest process, the CI "Test" gate
pnpm test:api    # one package (also test:mcp, test:auth, test:web, test:cli)
```

A change is ready for a PR when `pnpm check`, `pnpm typecheck` and `pnpm test`
pass. CI runs the same jobs, and main requires them. To see a change in the
running app, follow the `verify` skill in `.claude/skills/`.

`Env` lives in generated `worker-configuration.d.ts` files, which are
gitignored, so run `pnpm types` before `pnpm check` in a fresh clone
(`pnpm typecheck` runs it for you).

## Deploys

- Workers Builds deploys every worker to production when a PR merges to main,
  so a merge is a release. Pushing a branch deploys nothing, and we don't
  upload previews by default ([docs/previews.md](docs/previews.md#no-automatic-branch-preview)).
- `.github/workflows/d1-migrations.yml` applies remote D1 migrations on merge
  when `apps/api/migrations/**` changes. A migration can't be rolled back, so
  write it to work with both the old and the new worker code.
- Use `pnpm run deploy`, not `pnpm deploy`, which is pnpm's own command.

## Local Wrangler

`wrangler … --local` boots miniflare, which can be orphaned and grow to
several GB of RAM if the parent process dies. Use `pnpm doctor`,
`pnpm workspace:add`, `pnpm workspace:limits` and `pnpm migrate:d1:local`,
which put a time limit on wrangler. To run wrangler yourself, wrap it:

```bash
node apps/api/scripts/run-timed.mjs 20 -- pnpm --filter @uploads/api exec wrangler kv key get ws:default --binding REGISTRY --local
```

Don't leave a `--local` wrangler command running in the background. If one
hangs, kill its process group after you confirm the PIDs. More in
[docs/ops.md](docs/ops.md#local-wrangler-gotchas).

## Releases (changesets)

User-visible changes to the CLI, SDK client or stdio MCP need a
`.changeset/*.md` file. Its header may name only `"@buildinternet/uploads"`
and `"@uploads/plugin"`: naming a private `@uploads/*` package produces an
empty version PR that blocks the next publish. Don't hand-edit those packages'
`version`, and don't merge a "version packages" PR unless we mean to ship.
Process: [docs/releasing.md](docs/releasing.md).

## Skills and plugins

- The root `skills/` (`github-screenshots`, `uploads-cli`) ships to users
  through `npx skills add`, `uploads install`, the plugins and the hosted MCP.
  Update both skills when CLI commands or flags change. A new root skill also
  has to be registered in `apps/mcp/src/skills.ts`.
- `plugins/claude/uploads/skills/` is a generated copy, because a plugin can't
  reference files outside its folder. Edit the root `skills/`, then run
  `pnpm plugin-skills:sync`.
- The Claude plugin directory rejects hooks, mods and `.sh`/`.ts`/`.tsx` files
  from orgs that aren't Verified. So `plugins/claude/uploads/` holds only
  skills, `.mcp.json`, Markdown, JSON and the PNG icon, and the mod and hook
  live in `plugins/claude/uploads-mod/`. Keep `.claude-plugin/plugin.json` out
  of the repo root, or the whole repo becomes the plugin.
- Skills for working on this repo (`docs-page-style`, `verify`) live in
  `.claude/skills/` so installers don't ship them. `security-audit` is in
  `.agents/skills/`; load it for a security review.

## Code rules

- All storage access goes through `createStorage()` in `packages/storage`. It
  is the one place that applies a workspace's key prefix, so route code that
  touches files-sdk or an R2 binding directly can read or write another
  workspace's files.
- No workspace is special in code, `default` included. A workspace is a KV
  record, by default a `<name>/` prefix in the shared bucket.
- Bearer-token checks return the same 401 whatever went wrong, so workspace
  names can't be enumerated.
- Throw `AppError` subclasses from `@uploads/errors` and let `respondError`
  serialize them, so every error has the same envelope.
- An upload's stored content type comes from its bytes, never the client's
  header. SVG and HTML are not allowed because they would run script on our
  hosts.
- Secrets go in `wrangler secret put` or `.dev.vars`, never in `wrangler.jsonc`
  or source. Workspace secrets live in their KV records.
- A JSON response's type lives next to its serializer and is exported through
  `package.json` `exports`. Consumers `import type` it instead of re-declaring
  the shape. Shared modules can't reference the ambient `Env`, because each
  worker declares its own.
- Four lint rules are off on purpose: `unicorn/prefer-set-has`,
  `no-array-sort` and `no-array-reverse` have autofixes that break this code,
  and `oxc/no-async-endpoint-handlers` is an Express rule that misfires on
  Hono. Before turning one back on, check that `pnpm lint:fix` leaves a clean
  tree.
- Don't edit a user's `.env` or `.dev.vars`. Change the `.example` templates.

## Screenshots

For a visible change (web UI, emails, rendered output), take screenshots as
you go. On a branch other than main, a bare `uploads put` or
`uploads screenshot` stages the file, and the PR's managed comment picks it up
when the PR opens. `skills/github-screenshots` has the workflow. README and
docs CLI demos use Charm VHS ([docs/vhs-cli-demos.md](docs/vhs-cli-demos.md)),
hosted on `embed.uploads.sh`, not committed.

Product-facing examples (PR "how to try it", skills, issue comments) use the
installed `uploads …` binary. `pnpm uploads …` is only for steps that need the
monorepo.

## Writing

Docs pages under `apps/web/src/content/docs/` follow the `docs-page-style`
skill. For `docs/`, the README and web copy: active voice, one idea per
sentence, verbs instead of nouns made from verbs, one term per concept, and
keep the articles. Strict one-step-per-sentence style is only for runbooks.

## Pull requests

The PR shape and title rules are in
[CONTRIBUTING.md](CONTRIBUTING.md#pull-requests). Use conventional-commit
format for PR titles and every commit message. Lead the description with the
problem and the outcome in plain language, not file paths or identifiers.
Don't request CodeRabbit automatically: org policy is on demand only.
[REVIEW.md](REVIEW.md) says what a reviewer should treat as serious here.

## Codex subagents

`.codex/agents/` defines `uploads_explorer` (read-only discovery),
`uploads_reviewer` (read-only review) and `uploads_implementer` (one isolated
change). Don't run two implementers on the same files. The root agent owns
integration, tests and decisions.

## Roadmap

[docs/roadmap.md](docs/roadmap.md) has what's planned. Check the code for what
exists.
