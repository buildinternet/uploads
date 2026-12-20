# Hosted MCP tool review

Compare the tools the dashboard discovers with the [hosted catalog](../../apps/web/src/data/mcp-tools.json).
A connection needs OAuth in the directory. A tool can require a connection
without requiring a specific file scope. The server checks the workspace and
scope on each request. An annotation never grants permission.

| Tools                                                                                                          | Read only | Open world | Destructive | Reason                                                                                                                                               |
| -------------------------------------------------------------------------------------------------------------- | --------- | ---------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `whoami`, `usage`, `repo_link_status`                                                                          | Yes       | No         | No          | Read the connected identity, workspace usage, or stored repo binding. They change nothing.                                                           |
| `list`, `list_activity`, `list_repo_files`, `find_files`, `list_metadata_keys`, `get_metadata`, `list_held`    | Yes       | No         | No          | Query workspace records without publishing or changing them. A returned link does not make a new file public.                                        |
| `gallery_get`, `gallery_find_by_reference`, `feed_get`                                                         | Yes       | No         | No          | Read existing collections in the workspace. A reference lookup does not contact the external provider.                                               |
| `list_staged_scopes`, `list_staged_media`, `resolve_media_context`, `list_attached_media`, `open_staged_media` | Yes       | No         | No          | Read workspace media and show a scoped preview. Opening the panel stages nothing and leaves comments unchanged.                                      |
| `search_docs`, `changelog`                                                                                     | Yes       | Yes        | No          | Read public Uploads documentation or product updates without editing them.                                                                           |
| `gallery_link`, `unstage`, `reconcile`                                                                         | No        | No         | No          | Add a workspace reference, mark files out of staging, or recalculate derived usage totals. These operations neither post to GitHub nor remove files. |
| `gallery_create`, `gallery_add`, `feed_create`                                                                 | No        | Yes        | No          | Create public collections or add existing public items without replacing or deleting the underlying files.                                           |
| `put`, `sign_upload_url`                                                                                       | No        | Yes        | Yes         | Upload or issue a short-lived ticket for a public write. Using the ticket can replace an existing attachment at its stable URL.                      |
| `promote`, `comment`                                                                                           | No        | Yes        | Yes         | Promotion can replace PR files. Both operations can rewrite a managed GitHub comment.                                                                |
| `approve`                                                                                                      | No        | Yes        | Yes         | Release held files at public links and refresh comments. A later deletion cannot recall copies. Inspect each file before release.                    |
| `delete`, `purge_expired`                                                                                      | No        | Yes        | Yes         | Permanently remove a file or the workspace’s expired objects and break public links. Retention settings limit the purge.                             |
| `set_metadata`                                                                                                 | No        | Yes        | Yes         | Replace or delete tags that can appear on a public file page.                                                                                        |
| `feedback`                                                                                                     | No        | Yes        | Yes         | Send a report by email to the operator on request. The sender cannot recall it.                                                                      |

## Conversation panel

The MCP server serves the panel through a UI resource on `agents.uploads.sh`.
It allows images from `embed.uploads.sh` and `storage.uploads.sh` and lists
no additional connection domains. It uses no nested third-party frames.
Confirm the deployed allowlist in the portal and explain any frame domains
reported by the scan. Test a held image and a private placeholder with the
reviewer account.
