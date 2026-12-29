# uploads.sh plugin

Get screenshots, GIFs, screen recordings, and other files into GitHub pull
requests and issues from inside your coding agent. The plugin hosts each file
on [uploads.sh](https://uploads.sh) and gives your agent a stable public URL
to embed, so a PR can show a before/after or a recording of the bug instead of
describing it in prose.

The plugin is two skills plus a connection to the hosted uploads.sh MCP
server. It runs no hooks or local code, and the same folder serves every
listing below.

## What it bundles

| Component                | Invocation                    | Purpose                                            |
| ------------------------ | ----------------------------- | -------------------------------------------------- |
| github-screenshots skill | `/uploads:github-screenshots` | Capture, host, and embed a visual in a PR or issue |
| uploads-cli skill        | `/uploads:uploads-cli`        | Full reference for the optional `uploads` CLI      |
| uploads MCP server       | (tools)                       | Hosted server at `https://agents.uploads.sh/mcp`   |

The slash names in the table are how Claude Code invokes the skills. Other
agents discover the same `skills/` directory by layout.

## Install

Pick your agent. The same folder serves both listings.

### Claude Code

```
/plugin marketplace add buildinternet/uploads
/plugin install uploads@uploads
```

uploads is also listed in the
[Claude directory](https://claude.ai/directory/uploads), where you can add it
on claude.ai and in Cowork.

### Grok Build

This plugin is submitted to the
[xAI plugin marketplace](https://github.com/xai-org/plugin-marketplace) as
`uploads`. Once listed, run `/plugin` in Grok Build, search for **uploads.sh**,
and install it. The marketplace pins a commit of this repo, so updates arrive
when the catalog entry is bumped.

## Sign in

On first use, the MCP server opens the uploads.sh sign-in screen in your
browser. Signing in lets your agent read and write files in the workspace you
pick.

## License

Apache-2.0, the same license as this repository (`license` in
`.claude-plugin/plugin.json`).

## Data and network access

The plugin reaches these uploads.sh services:

- **`agents.uploads.sh`**: the hosted MCP server behind the upload, list,
  metadata, and comment tools. It receives the files you ask your agent to
  upload, their file names, and metadata such as the repository, branch, and
  PR number. Uploaded files are served from a public URL on uploads.sh, so
  anyone with the link can view them.
- **`api.uploads.sh`**: used by the optional `uploads` CLI, and only if you
  install it and your agent runs it.
- **GitHub**: when you attach files to a PR or issue, one comment that embeds
  them is posted or updated. The uploads.sh GitHub App posts it in
  repositories where you install the app; otherwise the CLI posts it through
  your own GitHub sign-in on your machine.

See the [privacy policy](https://uploads.sh/privacy) and
[terms](https://uploads.sh/terms).

## Updating

Third-party marketplaces don't update automatically by default. To pick up a
new version in Claude Code:

```
/plugin marketplace update uploads
/plugin update uploads@uploads
```

Grok Build updates when the xAI catalog entry's pinned commit is bumped.
