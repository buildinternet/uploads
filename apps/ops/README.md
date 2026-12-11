# uploads.sh ops

The operator MCP server at `https://agents.uploads.sh/ops`. uploads.sh platform admins connect an agent to it to read and triage what people send with `uploads report`, the CLI's MCP `report` tool and the hosted MCP `feedback` tool.

```
agent ──▶ uploads-ops (zone routes on agents.uploads.sh/ops)
   │        verifies the token, reads user.role from D1 on every call
   │        reads and writes uploads_cli_reports in the shared D1
   │
   └─ OAuth sign-in ──▶ uploads.sh/api/auth (uploads-auth)
```

## Hosting

The worker has no custom domain. It owns two exact zone routes on `agents.uploads.sh`: `/ops` and `/.well-known/oauth-protected-resource/ops`. A route runs ahead of uploads-mcp's Custom Domain on the same host, as uploads-slack's `/slack/*` does, so only these paths reach this worker and the public server never holds operator code. The routes have no wildcard, so workspace-pinned public URLs such as `/ops-team/mcp` still reach uploads-mcp.

## Signing in

Operators sign in the same way as for the public server: add the URL, and the client finds the auth server at `/.well-known/oauth-protected-resource/ops`. The token is for this server's own resource, `https://agents.uploads.sh/ops` (`OPS_RESOURCES` in `apps/auth/src/auth.ts`, `MCP_URL` in `wrangler.jsonc`):

1. Only a platform admin (`user.role` includes `admin`, not banned) gets a token for it. uploads-auth refuses one to anyone else, on issue and on refresh (`isOpsTokenFor`).
2. On every call the worker verifies the token for that resource and reads the role from D1 again, so removing admin cuts off the next call.
3. Tokens for the public server (`/mcp`) don't open this one, and ops tokens don't open the public server: their `aud` differs.

Each operator gets 60 calls a minute.

## Tools

| Tool                  | What it does                                                                                       |
| --------------------- | -------------------------------------------------------------------------------------------------- |
| `list_feedback`       | Feedback newest first, with the sender (workspace, account email, contact) and our review status   |
| `set_feedback_status` | Marks feedback `open`, `addressed` or `wont_fix`, with an optional note. The sender is never told. |

Feedback lives in `uploads_cli_reports` (written by `apps/api/src/routes/reports.ts`, which also emails each one to the team). The review columns come from migration `20261211120000_report_review_status.sql`. A CLI report names its sender when the CLI is signed in, unless it was sent with `--anonymous`.

## Setup

The Workers Builds trigger for `uploads-ops` runs `pnpm run deploy:ops` from the repository root on pushes to main that touch `apps/ops/**`, `apps/mcp/src/oauth.ts` or the root manifests. Deploy uploads-auth first, so the authorization server knows the ops resource.

## Local development

```bash
pnpm dev:ops      # wrangler dev on :8791
pnpm test:ops
```
