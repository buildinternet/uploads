# @uploads/plugin

## 0.6.3

### Patch Changes

- 125fcb0: The skills now tell the agent to send each file to the upload link `sign_upload_url` returns, instead of telling it to run a command the server sends back. They also drop protocol detail a reader doesn't need.

## 0.6.2

### Patch Changes

- 66203d9: Skills now point to the CLI install docs instead of telling the agent to run `npm install --global`, and the directory plugin's README no longer asks you to install a second plugin. This is for the Claude directory's review.

## 0.6.1

### Patch Changes

- 5f90e37: Declare OAuth connection details in the OpenAI directory package and clarify how screenshot links work in the listing.
- a81cd51: Skills now describe GitHub pull request artifacts, so existing plugin installs pick up the new guidance.
- 5f90e37: Keep the pre-PR reminder quiet when screenshots will attach automatically. Check only the current branch, shorten manual reminders, and remove the Codex status message on unrelated commands.
- 5f90e37: Clarify who can read screenshot links, when private GitHub attachments get random URL prefixes, and when Uploads checks for sensitive content. The screenshot skill now explains what context to include for Codex Auto-review.

## 0.6.0

### Minor Changes

- 2d406c1: `uploads screenshot` now runs only in your local Chrome/Chromium, and gains `--redact <css>` to black out secrets before upload.

  - New `--redact <css>` (repeatable; MCP `redact`) paints matching elements as solid boxes before capture. A selector that matches nothing fails the capture instead of uploading the page unredacted.
  - Removed: server-side rendering (`--via remote`, `UPLOADS_SCREENSHOT_VIA`). `--via auto` and `--via local` still work; `--via remote` fails with a pointer to install Chrome.
  - Removed: `uploads annotate`, `screenshot --annotate`, and the annotate-screenshots skill. Use `--redact` for secrets and a caption to point at what changed.
  - Captured `url` metadata no longer keeps query strings or fragments, which often carry one-time tokens.

## 0.5.0

### Minor Changes

- 18b81c5: Split the Claude Code mod and pre-PR reminder hook into a separate `uploads-mod` plugin in the same marketplace, so the main `uploads` plugin is skills and the hosted MCP server only and can pass the Claude directory's checks. Existing installs that want the staged media band and reminder: `/plugin install uploads-mod@uploads`.

## 0.4.11

### Patch Changes

- 3400ceb: The Claude plugin's directory icon is now a PNG named by the manifest's `icon` field. The Claude directory refuses SVG files from plugins whose organization isn't Verified.

## 0.4.10

### Patch Changes

- 98f2939: `uploads attach` on an issue keeps one Markdown GitHub issue artifact, and a gallery link when the issue has a gallery, in sync with the managed comment. This is on unless `--no-issue-artifacts` is passed, the repo sets `comment.issueArtifacts: false`, or the workspace turns it off under Settings → GitHub. Pull requests are unchanged. The agent skills describe when `gh issue artifact create --attach` is enough and when to use uploads.

## 0.4.9

### Patch Changes

- b8b392d: `uploads staged --format json` adds `reviewUrl` to a held file when the server gives one: a 10-minute link for a workspace member to look at the file before approving. The Claude Code plugin uses it to draw the held image in the file's detail view, next to Approve.

## 0.4.8

### Patch Changes

- 2df8928: `put --help` now opens with the labels the PR comment shows (`--meta path=`, `--screen`, `--state`, `--caption`) and a labeled example. After a comment sync, `put` and `attach` end with a line saying the attachments comment already shows the files. The missing-label tip says labels show in the PR comment, and suggests `--screen` for apps. The github-screenshots skill's quick path shows labeled `put` calls.

## 0.4.7

### Patch Changes

- 0435c70: Document the read-only Uploads panel for staged files and files attached to the current PR.
- 144ce07: Prepare a portable OpenAI directory package with hosted MCP tools, shared skills, branding, and reviewer fixtures.

## 0.4.6

### Patch Changes

- 901d994: The CLI warns once a day when your login token expires within 7 days, with the date and `uploads login --force` to renew it. JSON output (`--json`, `--format json`) and `--quiet` stay silent. The Claude Code mod opens its staged attachments pane on a file when uploads.sh newly holds it for review, so its Approve is one click away.

## 0.4.5

### Patch Changes

- 865ed9a: `uploads staged` marks files held for review (`held: true` in `--format json`, "held for review" in the human listing). The Claude Code mod draws a held file as a lock card instead of fetching its thumbnail, counts held files in the band, offers Approve in the pane's detail view, and says when files it attached on `gh pr create` are held.

## 0.4.4

### Patch Changes

- 532519e: The bundled github-screenshots skill now explains a held file in the managed comment and how to check and approve it.

## 0.4.3

### Patch Changes

- e921238: The bundled CLI skill now says a failed classifier call writes `ai.classifier=failed` and `ai.error` (`timeout`, `provider_error`, or `no_answer`).
- ecb281b: The bundled CLI skill now says the classifier skips a file when it cannot see an image. A skip is `small`, `unsupported`, `resize_failed`, or `resize_timeout`, and it does not write safety flags.
- 7c130b1: The bundled CLI skill now documents the internal classifier flags (`ai.rating`, `ai.content`, `ai.secret`, `ai.pii`). An installed agent can read and search them, and it should not treat them as public chips.
- 3c3758b: Add `uploads approve`. The classifier can now hold an upload it thinks shows a secret or sensitive personal data, and the managed PR comment shows a held count in its place. `uploads approve --pr <n>` lists held files, `--all` approves them, and `uploads approve <key>` approves one file. The local-gh comment path leaves held files out the same way the bot does. The bundled CLI skill documents the flow.
- 20f978b: The bundled CLI skill now says a flagged upload is held only when it came from CLI 0.59.0 or newer.

## 0.4.2

### Patch Changes

- 4879d8a: `uploads staged --branch` returns only that branch's still-staged files on private repos, and the Claude plugin no longer reports another branch's files as waiting.
- 5da7003: Add `uploads unstage` to clear a branch's staged files without deleting them. A write token can delete `gh/` objects the server stamped as that user's. Files uploaded before that stamp still need `files:delete`. A missing-scope error names the scope and where to mint it.

## 0.4.1

### Patch Changes

- e625574: The CLI skill documents the hosted MCP tools `list_activity` and `list_repo_files`, so existing plugin installs learn those reads.
- 95ef759: The pre-PR screenshot hook finds its script through `CLAUDE_PLUGIN_ROOT`, which Claude Code, Grok Build, and Codex all set.

## 0.4.0

### Minor Changes

- 69a235b: The staged media mod now has a desktop band and a pane. On the Desktop app's Code tab, the band shows the mark, a short headline, up to four thumbnails, a View button and a Hide button. View, or the new `/uploads-staged` command, opens a "Staged attachments" pane with a thumbnail grid, per-file detail, copy-markdown, remove, and a PR feed link. All surfaces now say "attachments" and leave the branch name out of the band.

### Patch Changes

- 87c470a: Rename a local `h` variable in the staged media mod so the Claude directory's policy check passes, and list every program the mod runs in the plugin README.

## 0.3.0

### Minor Changes

- 082469d: Add a Claude Code mod to the Claude plugin. It shows the screenshots staged for the current branch above the prompt. After `gh pr create` opens a PR, it attaches them with `uploads attach --promote`, or reports that the uploads.sh GitHub App will. It needs Claude Code 2.1.287 or later; older versions skip it. An **Attach staged files on gh pr create** option turns off the automatic attach.

## 0.2.3

### Patch Changes

- 79a2ca1: Move the Claude plugin into its own folder, `plugins/claude/uploads/`, so the Claude plugin directory validates only the plugin and not the whole repository. Adds a display name, an icon, and the privacy, terms, docs, and support links to the manifest, and a data and network access section to the plugin README.

## 0.2.2

### Patch Changes

- c997e2d: The plugin no longer bundles the maintainer-only `docs-page-style` skill; it moved to `.claude/skills/`.

## 0.2.1

### Patch Changes

- Bump the Claude/Codex plugin manifests so the hooks-load fix reaches existing installs.
