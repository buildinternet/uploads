---
name: verify
description: Check a change in uploads.sh by running it the way a person would use it, then post screenshots of visible changes to the PR with uploads.sh itself. Use before you call a change done, for web UI, emails, API behavior or CLI output, in a local checkout or a cloud session.
---

# Verify a change by running it

Tests tell you the code does what the tests say. This skill checks that the
change works when you use it. Go through the part that changed, try one thing
that should fail, and show the output or a screenshot in your report.

## 1. Set up (once per checkout)

Node 24 or later and pnpm 11 are required (`.nvmrc`). Check with `node -v`.
In a cloud session where the machine has an older Node, unpack the official
Linux build into `/tmp` and put its `bin` first on `PATH`.

```bash
pnpm bootstrap   # deps, .dev.vars with local secrets, types, local D1, a local `default` workspace
```

`bootstrap` is safe to run again and never overwrites a value that is set.
It writes the local workspace token to the root `.env`. Every value is local
and fake, so you can use them freely, but don't print them into PR text.

## 2. Start what the change needs

| Change                          | Start                                     | Open                                |
| ------------------------------- | ----------------------------------------- | ----------------------------------- |
| API route or upload handling    | `pnpm dev` (API on `127.0.0.1:8787`)      | `curl` against `/v1/default/...`    |
| Public web page, docs, homepage | `pnpm dev:web` (`127.0.0.1:4321`)         | the page in a browser or screenshot |
| Signed-in page (`/account/*`)   | `pnpm dev:stack:raw` (auth + API + web)   | the `previewUrl` it prints          |
| CLI                             | `pnpm build:cli`, then `pnpm uploads ...` | its output against the local API    |

Run servers in the background and stop them when you're done. Never leave a
`wrangler ... --local` process running: see "Local Wrangler" in AGENTS.md.

`pnpm dev:stack:raw` signs in a `dev-demo` member for you and runs a smoke
check. If it stops with `Worker "uploads-auth" not found`, the web worker
can't see the auth worker through the local dev registry. That is a known
problem in cloud sessions (Dec 2026): `@cloudflare/vite-plugin` and
`wrangler` pin different miniflare versions. Say so in your report and verify
the parts that don't need a session instead.

To check an API change, upload with the local token and read it back:

```bash
set -a; . ./.env; set +a
curl -sS -X PUT "http://127.0.0.1:8787/v1/default/files/verify.txt" \
  -H "Authorization: Bearer $UPLOADS_TOKEN" -H "Content-Type: text/plain" --data-binary "hello"
```

Then send something that should fail, like a wrong token, an SVG, or a file
over the limit, and check that the error is the one you expect.

## 3. Capture what changed

Capture with the CLI from the repo, against the local server, without
uploading yet. `--env-file` goes before the subcommand.

```bash
pnpm uploads --env-file .env screenshot http://127.0.0.1:4321/settings --no-upload --out /tmp/settings-after.png
```

Look at every image before you share it. Hide the Astro dev toolbar if it
shows, and make sure no token, email or other personal data is in frame.
Capture the "before" too when the change replaces something visible. A
"before" from production (`https://uploads.sh/...`) is fine for public pages.

## 4. Post the screenshots to the PR with uploads.sh

This is the product's own job, so use it. Read `repo` from
`git remote get-url origin` (`buildinternet/uploads`) and `branch` from
`git branch --show-current`.

- **Hosted MCP (cloud sessions and any agent with the Uploads connector).**
  Call `sign_upload_url` with `repo`, `branch` (or `pr` once it exists),
  `state` and `caption`, and `metadata: { "path": "/settings" }`. Run each
  `curl` line it returns from the folder that holds the file. Files staged on
  the branch move into the PR's managed comment when the PR opens. If you used
  `pr`, call `comment` once after every upload succeeds.
- **Installed CLI (your Mac, signed in).** A bare `uploads put` or
  `uploads screenshot` on a branch stages the file for the PR:

  ```bash
  uploads put /tmp/settings-after.png --state after --meta path=/settings --caption "Settings after the change"
  ```

Use the local token in `.env` only for the local API. Real uploads go to the
signed-in uploads.sh workspace, never to a customer workspace.

## 5. Report

In the PR's test plan, and in your reply, list what you ran and what you saw:
the commands with their output (trimmed), the failure you tried and its error,
and the managed comment with the screenshots. Say what you couldn't check and
why.
