/**
 * OAuth challenge responses for the hosted MCP resource. Token verification
 * lives in `@uploads/api/oauth-jwt`, shared with uploads-api.
 */
export {
  FILE_SCOPES,
  MCP_OAUTH_AUDIENCES,
  extractFileScopes,
  isJwtShaped,
  jwksFetcherFor,
  resetOAuthJwksCacheForTests,
  verifyOAuthJwt,
  type FileScope,
  type JwksFetchEnv,
  type JwksFetcher,
  type OAuthJwtConfig,
  type VerifiedOAuthToken,
} from "@uploads/api/oauth-jwt";

/** Origin (`scheme://host[:port]`) of a request URL — used to build the discovery challenge. */
function requestOriginOf(requestUrl: string): string {
  return new URL(requestUrl).origin;
}

/**
 * RFC 9728 §5.1 `WWW-Authenticate` challenge for an invalid/expired OAuth
 * JWT, pointing the client at this resource's protected-resource metadata so
 * a compliant MCP client can discover the AS and re-authenticate.
 */
export function wwwAuthenticateChallenge(requestUrl: string): string {
  const origin = requestOriginOf(requestUrl);
  return `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
}

/**
 * 401 for a request that presented no bearer credential at all. Per RFC 9728
 * §5.1 the challenge carries `resource_metadata` but NO `error` attribute
 * (RFC 6750 §3.1: `invalid_token` is only for a bad credential, not a missing
 * one). This is the response MCP clients bootstrap OAuth discovery from.
 */
export function missingTokenChallenge(requestUrl: string): Response {
  const origin = requestOriginOf(requestUrl);
  return new Response(
    JSON.stringify({
      error: {
        code: "unauthorized",
        type: "unauthorized",
        message: "Authentication required.",
      },
    }),
    {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      },
    },
  );
}

/** 401 JSON response carrying the RFC 9728 discovery challenge for a bad JWT. */
export function invalidTokenChallenge(requestUrl: string): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: "invalid_token",
        type: "unauthorized",
        message: "The access token is invalid or expired.",
      },
    }),
    {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        "WWW-Authenticate": wwwAuthenticateChallenge(requestUrl),
      },
    },
  );
}
