/**
 * The file scopes a workspace credential can carry. Kept free of imports so
 * workers that only verify tokens (uploads-ops, via `oauth-jwt.ts`) don't
 * pull in the workspace and storage modules.
 */
export const FILE_SCOPES = ["files:read", "files:write", "files:delete"] as const;
export type FileScope = (typeof FILE_SCOPES)[number];
