/**
 * Points a test env's `API` service binding at the real uploads-api worker,
 * over the same fake bindings, so tools that write through uploads-api
 * (`src/api-client.ts`) run its routes end to end. Paths outside `/v1/`
 * still reach whatever `API` stub the test set first.
 */
// Imported by name at runtime: typechecking uploads-api's entry against this
// worker's Env would fail on bindings only uploads-api has.
const API_MODULE = "@uploads/api";

export function bindApi<E extends object>(env: E): E {
  const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} };
  const previous = (env as { API?: { fetch: typeof fetch } }).API;
  (env as { API?: unknown }).API = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (previous && !new URL(request.url).pathname.startsWith("/v1/")) {
        return previous.fetch(request);
      }
      const { default: apiWorker } = (await import(/* @vite-ignore */ API_MODULE)) as {
        default: { fetch(request: Request, env: E, ctx: unknown): Promise<Response> };
      };
      return apiWorker.fetch(request, env, ctx);
    },
  };
  return env;
}
