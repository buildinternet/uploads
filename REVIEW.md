# Review instructions

uploads.sh hosts other people's files, and a merge to main deploys to
production. Failure here means one of these, and each is always Important:

- One workspace can read, write, list or delete another workspace's files or
  records.
- A held file's bytes, or a private repo's file listing, reach someone who
  isn't a member.
- A token, key or secret ends up in a log, a response, a URL or a commit.
- An auth check is skipped, or a 401 tells the caller whether a workspace
  exists.
- A D1 migration can't run against the worker version that is live while it
  applies.

How to review:

- Back every claim about behavior with a file and a line.
- If a bug is part of a pattern, say so, so every case gets fixed.
- When storage code changes, check that it still goes through `createStorage()`
  in `packages/storage`, which applies the workspace prefix.
- When upload handling changes, check that the stored content type still comes
  from the bytes and that SVG and HTML are still refused.
- When a hold or classifier path changes, check that it still fails open for
  uploads and closed for reads of held bytes.
- Skip lockfiles, generated files (`worker-configuration.d.ts`,
  `plugins/claude/uploads/skills/`) and anything CI already checks: lint,
  format, types and tests.
- Style and naming are Nits. Report five at most.
- On a second review of the same PR, look only at what changed since the last
  one.
