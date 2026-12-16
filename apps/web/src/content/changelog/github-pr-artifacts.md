---
title: "Pull request screenshots in GitHub's Artifacts tab"
date: 2026-12-16
tags: [platform, github, mcp]
---

GitHub pull requests can now carry artifacts too: named Markdown documents in
an **Artifacts** tab next to the conversation, with a version for each update.

The uploads.sh GitHub App can keep one for you. Turn on **Pull request
artifacts** under **Settings → GitHub**, or set `prArtifacts: true` in a
repo's [`.uploads.yml`](/docs/comment-config#pr-artifacts), and each pull
request gets a Markdown artifact named **uploads.sh media** with the same
screenshots as the managed comment. The App writes it, so it works the same
for files from the CLI, from an agent over the hosted MCP server, and for
staged files posted when the pull request opens. It updates with the comment
and goes away when the last file comes off the pull request. The comment
stays either way.

It works in the other direction too. When a person or a CI tool adds a
Markdown artifact with images to a pull request, the App imports those images
into your workspace like images dragged into the description. They show up in
the managed comment and count toward
[Check for visuals](/docs/github-app#check).

Your files stay on uploads.sh. The artifact embeds uploads.sh URLs, so the
same images still work in Slack, in docs, and for agents that can't sign in to
the repo. See [Pull request artifacts](/docs/attach-pull-request-images#pr-artifacts).
