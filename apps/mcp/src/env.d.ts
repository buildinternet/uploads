// Runtime Worker secrets are not declared in wrangler.jsonc, so Wrangler does
// not generate them. Keep this augmentation aligned with the shared API code.
interface Env {
  WORKSPACE_SECRETS_KEY?: string;
  WORKSPACE_SECRETS_KEY_PREVIOUS?: string;
  /*
   * Type-only. This worker has no D1, KV, R2, or Slack binding (see
   * wrangler.jsonc): every read and write goes through uploads-api. These
   * are declared only because shared apps/api modules it imports for pure
   * helpers (key and metadata validation, limits) also hold functions that
   * use them. test/no-bindings.test.ts runs the tools on an Env without
   * them, so a call that reaches one fails there.
   */
  DB: D1Database;
  REGISTRY: KVNamespace;
  GITHUB_CACHE: KVNamespace;
  UPLOADS: R2Bucket;
  UPLOADS_DEFAULT: R2Bucket;
  SLACK?: Fetcher;
  AUTH_INTERNAL_KEY?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_APP_HOME_INSTALLATION_ID?: string;
  // Public OpenAI plugin domain-verification token. Served as raw text at
  // /.well-known/openai-apps-challenge. Set with `wrangler secret put
  // OPENAI_APPS_CHALLENGE --config apps/mcp/wrangler.jsonc` when submitting
  // the plugin; unset or blank → 404.
  OPENAI_APPS_CHALLENGE?: string;
  WRITE_LIMITER?: RateLimit;
}
