---
"@buildinternet/uploads": patch
---

The `approve` MCP result schema allows `action: "failed"` with an `error`, so the hosted `approve` can report which files were approved when a later file's request fails.
