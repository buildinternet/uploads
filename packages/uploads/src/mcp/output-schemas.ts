/**
 * JSON Schema for MCP tool `structuredContent`. The SDK validates successful
 * results against the advertised `outputSchema`, so every property a handler
 * actually returns must be listed. Roots are always `type: object` — a
 * oneOf/anyOf root is treated as non-object by the 2025-era codec and wraps
 * the result as `{ result: … }`.
 */
export type JsonSchema = Record<string, unknown>;

function objectSchema(properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema {
  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

const stringMap: JsonSchema = {
  type: "object",
  additionalProperties: { type: "string" },
};

const nullableString: JsonSchema = { type: ["string", "null"] };
const nullableNumber: JsonSchema = { type: ["number", "null"] };

/** Hosted + stdio `comment` / `put.comment` — all PostCommentResult variants. */
export const commentResultSchema: JsonSchema = objectSchema(
  {
    posted: { type: "boolean" },
    reason: {
      type: "string",
      enum: [
        "app_unconfigured",
        "not_installed",
        "not_authorized",
        "actor_not_authorized",
        "unavailable",
        "forbidden",
      ],
    },
    message: { type: "string" },
    fixUrl: { type: "string" },
    required: { type: "array", items: { type: "string" } },
    action: { type: "string", enum: ["skipped", "created", "updated"] },
    count: { type: "number" },
    commentUrl: { type: "string" },
    held: { type: "number" },
  },
  ["posted"],
);

const promoteResultSchema: JsonSchema = objectSchema(
  {
    promoted: { type: "array", items: { type: "string" } },
    skipped: {
      type: "array",
      items: objectSchema({ key: { type: "string" }, reason: { type: "string" } }, [
        "key",
        "reason",
      ]),
    },
  },
  ["promoted", "skipped"],
);

/** Hosted `promote` tool's `attached[]` entry (issue #702, `AttachExistingResponse`). */
const attachExistingResultSchema: JsonSchema = objectSchema(
  {
    key: { type: "string" },
    url: nullableString,
    embedUrl: nullableString,
    pageUrl: { type: "string" },
    moved: { type: "boolean" },
    source: objectSchema({ key: { type: "string" } }, ["key"]),
    comment: commentResultSchema,
  },
  ["key", "url", "embedUrl", "moved", "source", "comment"],
);

/** Hosted `promote` tool's `attachFailures[]` entry — one per bad `keys` source. */
const attachFailureSchema: JsonSchema = objectSchema(
  {
    key: { type: "string" },
    error: objectSchema(
      {
        message: { type: "string" },
        code: { type: "string" },
        status: { type: "number" },
      },
      ["message"],
    ),
  },
  ["key", "error"],
);

const putObjectFields: Record<string, JsonSchema> = {
  key: { type: "string" },
  url: nullableString,
  embedUrl: nullableString,
  size: { type: "number" },
  contentType: { type: "string" },
  replaced: { type: "boolean" },
  markdown: { type: "string" },
  provenance: stringMap,
  metadata: stringMap,
  visibility: { type: "string" },
  holdCheck: { type: "string", enum: ["pending"] },
};

const issueArtifactSchema: JsonSchema = objectSchema({
  media: { type: "string", enum: ["created", "updated"] },
  gallery: { type: "string", enum: ["created", "updated"] },
  warning: { type: "string" },
});

/** Hosted `PostCommentResult` or stdio `AttachmentsCommentResult` (`via`/`action`). */
const putCommentSchema: JsonSchema = objectSchema({
  posted: { type: "boolean" },
  reason: {
    type: "string",
    enum: [
      "app_unconfigured",
      "not_installed",
      "not_authorized",
      "actor_not_authorized",
      "unavailable",
      "forbidden",
    ],
  },
  message: { type: "string" },
  fixUrl: { type: "string" },
  required: { type: "array", items: { type: "string" } },
  action: { type: "string", enum: ["skipped", "created", "updated"] },
  count: { type: "number" },
  commentUrl: { type: "string" },
  via: { type: "string", enum: ["bot", "gh"] },
  held: { type: "number" },
  issueArtifact: issueArtifactSchema,
});

const putExtras: Record<string, JsonSchema> = {
  comment: putCommentSchema,
  commentError: { type: "string" },
  promotion: promoteResultSchema,
  promoteError: { type: "string" },
};

const putFailure: JsonSchema = objectSchema(
  {
    file: { type: "string" },
    error: objectSchema(
      {
        message: { type: "string" },
        code: { type: "string" },
        status: { type: "number" },
      },
      ["message"],
    ),
  },
  ["file", "error"],
);

/** Single-file put (flat) or multi-file `{ uploads, failures }`, plus optional comment/promote extras. */
export const putResultSchema: JsonSchema = objectSchema({
  workspace: { type: "string" },
  ...putObjectFields,
  file: { type: "string" },
  uploads: {
    type: "array",
    items: {
      type: "object",
      properties: { file: { type: "string" }, ...putObjectFields },
      additionalProperties: true,
    },
  },
  failures: { type: "array", items: putFailure },
  ...putExtras,
  // stdio put adds client-side optimize/frame provenance and dry-run flags.
  optimize: { type: "object", additionalProperties: true },
  frame: { type: "object", additionalProperties: true },
  dryRun: { type: "boolean" },
  hint: { type: "string" },
});

export const listResultSchema: JsonSchema = objectSchema({
  items: {
    type: "array",
    items: objectSchema({
      key: { type: "string" },
      url: nullableString,
      embedUrl: nullableString,
      size: { type: "number" },
      contentType: { type: "string" },
      uploaded: { type: "string" },
      visibility: { type: "string" },
      pageUrl: { type: "string" },
    }),
  },
  cursor: nullableString,
  prefixes: { type: "array", items: { type: "string" } },
});

export const deleteResultSchema: JsonSchema = objectSchema(
  {
    key: { type: "string" },
    deleted: { type: "boolean" },
    dryRun: { type: "boolean" },
    commentRefreshed: { type: "boolean" },
    commentHint: { type: "string" },
  },
  ["key"],
);

export const unstageResultSchema: JsonSchema = objectSchema(
  {
    dryRun: { type: "boolean" },
    repo: { type: "string" },
    branch: { type: "string" },
    files: {
      type: "array",
      items: objectSchema(
        {
          key: { type: "string" },
          url: nullableString,
          action: { type: "string", enum: ["unstaged", "unchanged"] },
        },
        ["key", "url", "action"],
      ),
    },
    truncated: { type: "boolean" },
  },
  ["dryRun", "files"],
);

export const metadataResultSchema: JsonSchema = objectSchema({ metadata: stringMap }, ["metadata"]);

const holdAreaSchema: JsonSchema = {
  type: ["object", "null"],
  properties: {
    top: { type: "number" },
    left: { type: "number" },
    bottom: { type: "number" },
    right: { type: "number" },
  },
};

/** Hosted + stdio `list_held`. `area` is hosted-only (fractions of the image). */
export const listHeldResultSchema: JsonSchema = objectSchema(
  {
    items: {
      type: "array",
      items: objectSchema(
        {
          key: { type: "string" },
          reason: { type: "string" },
          area: holdAreaSchema,
          sha: nullableString,
        },
        ["key", "reason"],
      ),
    },
  },
  ["items"],
);

/** Hosted + stdio `approve`. */
export const approveResultSchema: JsonSchema = objectSchema(
  {
    files: {
      type: "array",
      items: objectSchema(
        {
          key: { type: "string" },
          action: { type: "string", enum: ["approved", "not_held", "failed"] },
          reason: { type: "string" },
          /** Set when `action` is `failed`: this file's request failed and later files still ran. */
          error: {
            type: "object",
            properties: {
              message: { type: "string" },
              code: { type: "string" },
              status: { type: "number" },
            },
            required: ["message"],
          },
        },
        ["key", "action"],
      ),
    },
  },
  ["files"],
);

export const findFilesResultSchema: JsonSchema = objectSchema(
  {
    items: {
      type: "array",
      items: objectSchema(
        {
          key: { type: "string" },
          url: nullableString,
          metadata: stringMap,
        },
        ["key"],
      ),
    },
    cursor: nullableString,
    truncated: { type: "boolean" },
  },
  ["items"],
);

/** `meta keys` or `meta values <key>`. */
export const metadataFacetsResultSchema: JsonSchema = objectSchema({
  keys: {
    type: "array",
    items: objectSchema(
      {
        key: { type: "string" },
        count: { type: "number" },
        distinctValues: { type: "number" },
      },
      ["key", "count", "distinctValues"],
    ),
  },
  truncated: { type: "boolean" },
  key: { type: "string" },
  values: {
    type: "array",
    items: objectSchema({ value: { type: "string" }, count: { type: "number" } }, [
      "value",
      "count",
    ]),
  },
});

export const repoLinkStatusResultSchema: JsonSchema = objectSchema(
  { binding: { type: "string", enum: ["self", "other", "none"] } },
  ["binding"],
);

export const usageResultSchema: JsonSchema = objectSchema({
  workspace: { type: "string" },
  bytes: { type: "number" },
  objects: { type: "number" },
  sharedBytes: { type: "number" },
  sharedObjects: { type: "number" },
  uploadsInPeriod: { type: "number" },
  periodStart: { type: "string" },
  updatedAt: { type: "string" },
  storageBudgetBasis: { type: "string", enum: ["total", "shared"] },
  maxStorageBytes: { type: "number" },
  storageRemainingBytes: { type: "number" },
  maxUploadsPerPeriod: { type: "number" },
  uploadsRemaining: { type: "number" },
  // GET /:workspace/usage (routes/workspace-usage.ts) also stamps these on
  // every response — not part of `usageWithLimits`'s return, so easy to miss.
  scopes: { type: "array", items: { type: "string" } },
  plan: { type: "string" },
  storage: objectSchema(
    {
      mode: { type: "string", enum: ["shared", "byo"] },
      fallbackLanes: { type: "number" },
      health: objectSchema(
        {
          ok: { type: "boolean" },
          code: { type: "string" },
          message: { type: "string" },
          since: { type: "string" },
        },
        ["ok"],
      ),
    },
    ["mode", "fallbackLanes", "health"],
  ),
});

export const reconcileResultSchema: JsonSchema = objectSchema({
  workspace: { type: "string" },
  bytes: { type: "number" },
  objects: { type: "number" },
  previous: objectSchema({ bytes: { type: "number" }, objects: { type: "number" } }, [
    "bytes",
    "objects",
  ]),
  changed: { type: "boolean" },
  usage: usageResultSchema,
  unprefixedBucket: { type: "boolean" },
});

export const purgeExpiredResultSchema: JsonSchema = objectSchema({
  skipped: { type: "boolean" },
  reason: { type: "string" },
  workspace: { type: "string" },
  retentionDays: { type: "number" },
  cutoff: { type: "string" },
  deleted: { type: "number" },
  freedBytes: { type: "number" },
  keys: { type: "array", items: { type: "string" } },
  keysTruncated: { type: "boolean" },
  reconcile: reconcileResultSchema,
});

export const whoamiResultSchema: JsonSchema = objectSchema(
  {
    ok: { type: "boolean" },
    workspace: { type: "string" },
    workspaces: { type: "array", items: { type: "string" } },
    scopes: { type: "array", items: { type: "string" } },
    userId: nullableString,
    serviceToken: objectSchema({ label: { type: "string" } }, ["label"]),
    signedIn: { type: "boolean" },
    apiUrl: { type: "string" },
  },
  ["ok", "workspace"],
);

const changelogEntrySchema: JsonSchema = objectSchema(
  {
    id: { type: "string" },
    kind: { type: "string", enum: ["platform", "cli"] },
    title: { type: "string" },
    date: { type: "string" },
    url: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    summary: { type: "string" },
    body: { type: "string" },
  },
  ["id", "kind", "title", "date", "url", "tags", "summary", "body"],
);

export const changelogResultSchema: JsonSchema = objectSchema(
  {
    url: { type: "string" },
    feed: { type: "string" },
    entries: { type: "array", items: changelogEntrySchema },
  },
  ["url", "entries"],
);

const docsSearchHitSchema: JsonSchema = objectSchema(
  {
    title: { type: "string" },
    url: { type: "string" },
    page: { type: "string" },
    snippet: { type: "string" },
    body: { type: "string" },
    truncated: { type: "boolean" },
  },
  ["title", "url", "page", "snippet"],
);

export const searchDocsResultSchema: JsonSchema = objectSchema(
  {
    url: { type: "string" },
    query: { type: "string" },
    results: { type: "array", items: docsSearchHitSchema },
    total: { type: "number" },
  },
  ["url", "results", "total"],
);

export const promoteToolResultSchema: JsonSchema = objectSchema({
  // `promotion` is optional (issue #702): a `keys`-only call (no `branch`)
  // never runs the branch sweep, so there's nothing to report under it.
  promotion: promoteResultSchema,
  attached: { type: "array", items: attachExistingResultSchema },
  attachFailures: { type: "array", items: attachFailureSchema },
  comment: commentResultSchema,
  commentError: { type: "string" },
  hint: { type: "string" },
});

const galleryItemSchema: JsonSchema = objectSchema({
  id: { type: "string" },
  objectKey: { type: "string" },
  filename: { type: "string" },
  position: { type: "number" },
  caption: nullableString,
  altText: nullableString,
  createdAt: { type: "string" },
  status: { type: "string", enum: ["available", "missing", "withheld"] },
  url: nullableString,
  embedUrl: nullableString,
  pageUrl: { type: "string" },
  contentType: nullableString,
  size: nullableNumber,
  uploaded: nullableString,
  modified: nullableString,
  posterUrl: { type: "string" },
  videoDimensions: {
    type: "object",
    additionalProperties: true,
  },
});

const galleryReferenceSchema: JsonSchema = objectSchema({
  id: { type: "string" },
  provider: { type: "string" },
  resourceType: { type: "string" },
  coordinate: { type: "string" },
  canonicalUrl: nullableString,
  createdAt: { type: "string" },
  title: { type: "string" },
  kind: { type: "string", enum: ["pull", "issue"] },
});

export const galleryResultSchema: JsonSchema = objectSchema({
  id: { type: "string" },
  url: { type: "string" },
  workspace: { type: "string" },
  title: { type: "string" },
  description: nullableString,
  visibility: { type: "string" },
  coverItemId: nullableString,
  version: { type: "number" },
  createdAt: { type: "string" },
  updatedAt: { type: "string" },
  items: { type: "array", items: galleryItemSchema },
  itemCount: { type: "number" },
  references: { type: "array", items: galleryReferenceSchema },
});

export const galleryFindResultSchema: JsonSchema = objectSchema({
  galleries: { type: "array", items: galleryResultSchema },
  nextCursor: nullableString,
});

const feedItemSchema: JsonSchema = objectSchema({
  id: { type: "string" },
  objectKey: { type: "string" },
  filename: { type: "string" },
  status: { type: "string" },
  url: nullableString,
  embedUrl: nullableString,
  pageUrl: { type: "string" },
  contentType: nullableString,
  size: { type: ["number", "null"] },
  uploaded: nullableString,
  modified: nullableString,
  path: nullableString,
  state: nullableString,
  posterUrl: { type: "string" },
  videoDimensions: {
    type: "object",
    additionalProperties: true,
  },
});

const activityRepoSchema: JsonSchema = objectSchema(
  {
    repo: { type: "string" },
    lastUpdatedAt: { type: "string" },
  },
  ["repo", "lastUpdatedAt"],
);

const activityPullSchema: JsonSchema = objectSchema(
  {
    ref: { type: "string" },
    repo: { type: "string" },
    number: { type: "number" },
    branch: nullableString,
    state: nullableString,
    lastMediaAt: { type: "string" },
    title: nullableString,
  },
  ["ref", "repo", "number", "branch", "state", "lastMediaAt", "title"],
);

/** Hosted `list_activity`. Only the array for `by` is present. */
const listActivityResultSchema: JsonSchema = objectSchema(
  {
    by: { type: "string", enum: ["pull", "repo"] },
    repos: { type: "array", items: activityRepoSchema },
    pulls: { type: "array", items: activityPullSchema },
    cursor: nullableString,
  },
  ["by", "cursor"],
);

const repoFileSchema: JsonSchema = objectSchema(
  {
    key: { type: "string" },
    url: nullableString,
    embedUrl: nullableString,
    updatedAt: { type: "string" },
    path: nullableString,
    state: nullableString,
    kind: { type: "string", enum: ["screenshot", "video", "other"] },
  },
  ["key", "url", "embedUrl", "updatedAt", "path", "state", "kind"],
);

/** Hosted `list_repo_files`. */
const listRepoFilesResultSchema: JsonSchema = objectSchema(
  {
    items: { type: "array", items: repoFileSchema },
    cursor: nullableString,
  },
  ["items", "cursor"],
);

export const feedResultSchema: JsonSchema = objectSchema({
  id: { type: "string" },
  url: { type: "string" },
  workspace: { type: "string" },
  repo: { type: "string" },
  path: nullableString,
  number: { type: ["number", "null"] },
  kind: nullableString,
  title: { type: "string" },
  createdAt: { type: "string" },
  updatedAt: { type: "string" },
  items: { type: "array", items: feedItemSchema },
});

/** Hosted catalog — every tool must have an entry. */
/** Hosted-only `sign_upload_url`: one upload URL and curl line per file. */
const signUploadUrlResultSchema: JsonSchema = objectSchema(
  {
    workspace: { type: "string" },
    expiresAt: { type: "string" },
    uploads: {
      type: "array",
      items: objectSchema(
        {
          file: { type: "string" },
          uploadUrl: { type: "string" },
          curl: { type: "string" },
          maxBytes: { type: "number" },
        },
        ["file", "uploadUrl", "curl", "maxBytes"],
      ),
    },
    next: { type: "string" },
    hint: { type: "string" },
  },
  ["workspace", "expiresAt", "uploads", "hint"],
);

export const hostedOutputSchemas: Record<string, JsonSchema> = {
  gallery_create: galleryResultSchema,
  gallery_get: galleryResultSchema,
  gallery_add: galleryItemSchema,
  gallery_link: galleryReferenceSchema,
  gallery_find_by_reference: galleryFindResultSchema,
  feed_create: feedResultSchema,
  feed_get: feedResultSchema,
  put: putResultSchema,
  sign_upload_url: signUploadUrlResultSchema,
  list: listResultSchema,
  list_activity: listActivityResultSchema,
  list_repo_files: listRepoFilesResultSchema,
  delete: deleteResultSchema,
  unstage: unstageResultSchema,
  comment: commentResultSchema,
  promote: promoteToolResultSchema,
  get_metadata: metadataResultSchema,
  list_held: listHeldResultSchema,
  approve: approveResultSchema,
  set_metadata: metadataResultSchema,
  find_files: findFilesResultSchema,
  list_metadata_keys: metadataFacetsResultSchema,
  repo_link_status: repoLinkStatusResultSchema,
  usage: usageResultSchema,
  reconcile: reconcileResultSchema,
  purge_expired: purgeExpiredResultSchema,
  whoami: whoamiResultSchema,
  changelog: changelogResultSchema,
  search_docs: searchDocsResultSchema,
  feedback: objectSchema(
    {
      ok: { type: "boolean" },
      id: { type: "string" },
    },
    ["ok"],
  ),
};

/** Shared-shape stdio tools. Hosted-only tools (`promote`, `repo_link_status`) omitted. */
export const stdioOutputSchemas: Record<string, JsonSchema> = {
  gallery_create: galleryResultSchema,
  gallery_get: galleryResultSchema,
  gallery_add: galleryItemSchema,
  gallery_link: galleryReferenceSchema,
  gallery_find_by_reference: galleryFindResultSchema,
  feed_create: feedResultSchema,
  feed_get: feedResultSchema,
  put: putResultSchema,
  list: listResultSchema,
  unstage: unstageResultSchema,
  delete: deleteResultSchema,
  comment: objectSchema({
    posted: { type: "boolean" },
    reason: { type: "string" },
    message: { type: "string" },
    fixUrl: { type: "string" },
    required: { type: "array", items: { type: "string" } },
    action: { type: "string", enum: ["skipped", "created", "updated"] },
    count: { type: "number" },
    commentUrl: { type: "string" },
    repo: { type: "string" },
    kind: { type: "string" },
    num: { type: "number" },
    via: { type: "string", enum: ["bot", "gh"] },
    held: { type: "number" },
    issueArtifact: issueArtifactSchema,
  }),
  get_metadata: metadataResultSchema,
  list_held: listHeldResultSchema,
  approve: approveResultSchema,
  set_metadata: metadataResultSchema,
  find_files: findFilesResultSchema,
  list_metadata_keys: metadataFacetsResultSchema,
  usage: usageResultSchema,
  reconcile: reconcileResultSchema,
  purge_expired: purgeExpiredResultSchema,
  whoami: whoamiResultSchema,
  changelog: changelogResultSchema,
  search_docs: searchDocsResultSchema,
  report: objectSchema(
    {
      ok: { type: "boolean" },
      id: { type: "string" },
      hasAttachment: { type: "boolean" },
    },
    ["ok"],
  ),
};

export function withOutputSchemas<T extends { name: string }>(
  tools: T[],
  schemas: Record<string, JsonSchema>,
  opts: { required: boolean },
): Array<T & { outputSchema?: JsonSchema }> {
  return tools.map((tool) => {
    const outputSchema = schemas[tool.name];
    if (!outputSchema) {
      if (opts.required) {
        throw new Error(`missing output schema for MCP tool ${tool.name}`);
      }
      return tool;
    }
    return { ...tool, outputSchema };
  });
}
