/**
 * Repo-level managed-comment config parser/resolver (issue #307). The
 * published CLI (`@buildinternet/uploads`) cannot import this private
 * workspace package, so it carries its own byte-for-byte COPY at
 * packages/uploads/src/comment-config.ts. Kept in sync by
 * test/fixtures/comment-config-golden.json, asserted from both sides
 * (this package's index.test.ts and the CLI's comment-config.test.ts) —
 * change both copies together.
 */
import { parse as parseYaml } from "yaml";

export interface RepoCommentConfig {
  imageWidth?: "auto" | "full" | number;
  maxInlineImages?: number;
  metaPath?: boolean;
  metaState?: boolean;
  linkToFilePage?: boolean;
  note?: string;
  ingestGithubAttachments?: boolean;
  ingestBotAttachments?: boolean;
  adoptLinkedFiles?: boolean;
  /**
   * Issue artifacts on an issue attach. Omitted means "not set here" (the
   * workspace setting applies, and that defaults to on). `false` opts out.
   */
  issueArtifacts?: boolean;
  /** Mirror the managed comment into a pull request artifact. Off by default. */
  prArtifacts?: boolean;
  uiPaths?: string[];
  noUploadsComment?: NoUploadsCommentMode;
  checkRequire?: CheckRequirement[];
  checkSkipLabels?: string[];
  checkAi?: CheckAiNote[];
}
export interface WorkspaceCommentDefaults {
  imageWidth?: "full" | number;
  maxInlineImages?: number;
  showMetadata?: boolean; // maps to BOTH metaPath and metaState
  linkToFilePage?: boolean;
  note?: string;
  ingestGithubAttachments?: boolean;
  ingestBotAttachments?: boolean;
  adoptLinkedFiles?: boolean;
  prArtifacts?: boolean;
  uiPaths?: string[];
  /** A boolean is the older form: true = "auto", false = "never". */
  noUploadsComment?: NoUploadsCommentMode | boolean;
  /** Require at least one upload on UI changes (`check.require: [uploads]`). */
  requireUploads?: boolean;
}
export interface ResolvedCommentOptions {
  imageWidth: "auto" | "full" | number;
  maxInlineImages: number;
  metaPath: boolean;
  metaState: boolean;
  linkToFilePage: boolean;
  note: string | null;
  ingestGithubAttachments: boolean;
  ingestBotAttachments: boolean;
  adoptLinkedFiles: boolean;
  /**
   * Keep a Markdown pull request artifact (GitHub's Artifacts tab) in step
   * with the managed comment.
   */
  prArtifacts: boolean;
  /** Globs for the files that count as UI changes. */
  uiPaths: string[];
  /**
   * When a PR with no uploads gets the how-to comment: "auto" when it changes
   * `uiPaths`, "always" on every PR, "never" not at all.
   */
  noUploadsComment: NoUploadsCommentMode;
  /**
   * What a PR that changes `uiPaths` must carry for the `uploads.sh` check to
   * pass. Empty: the check never fails.
   */
  checkRequire: CheckRequirement[];
  /** Labels (matched case-insensitively) that excuse a PR from `checkRequire`. */
  checkSkipLabels: string[];
  /** AI notes the check adds (`check.ai`). Advisory: they never fail the check. */
  checkAi: CheckAiNote[];
}

/** When a PR with no uploads gets the how-to comment, in the order settings show them. */
export const NO_UPLOADS_COMMENT_MODES = ["auto", "always", "never"] as const;
export type NoUploadsCommentMode = (typeof NO_UPLOADS_COMMENT_MODES)[number];

/** A mode, or the older boolean form (true = "auto", false = "never"); undefined otherwise. */
export function toNoUploadsCommentMode(v: unknown): NoUploadsCommentMode | undefined {
  if (v === true) return "auto";
  if (v === false) return "never";
  return (NO_UPLOADS_COMMENT_MODES as readonly unknown[]).includes(v)
    ? (v as NoUploadsCommentMode)
    : undefined;
}

/** The `check.require` items, in the order the checklist shows them. */
export const CHECK_REQUIREMENTS = ["uploads", "before-after", "desktop", "mobile"] as const;
export type CheckRequirement = (typeof CHECK_REQUIREMENTS)[number];

/** The `check.ai` items, in the order the notes show them. `all` turns on every one. */
export const CHECK_AI_NOTES = ["ready-screen", "identical-before-after"] as const;
export type CheckAiNote = (typeof CHECK_AI_NOTES)[number];

/** Skip labels used when a repo doesn't list its own. */
export const DEFAULT_CHECK_SKIP_LABELS = ["uploads:skip-verify", "skip-uploads", "uploads-skip"];
export const CHECK_SKIP_LABELS_MAX = 20;
export type OptionSource = "repo" | "workspace" | "auto";

export const AUTO_COMMENT_OPTIONS: ResolvedCommentOptions = {
  imageWidth: "auto",
  maxInlineImages: 16, // MAX_INLINE_ATTACHMENT_IMAGES — renderer copies own the constant
  metaPath: true,
  metaState: true,
  linkToFilePage: true,
  note: null,
  ingestGithubAttachments: true,
  ingestBotAttachments: false,
  // Default ON for bound repos (issue #701) — binding is already an
  // explicit opt-in relationship, same posture as ingestGithubAttachments.
  adoptLinkedFiles: true,
  // Off: the Artifacts tab is a per-user GitHub preview, and the artifact
  // repeats the comment.
  prArtifacts: false,
  // Empty: the API falls back to its built-in UI file list for both the check
  // and the no-uploads comment.
  uiPaths: [],
  noUploadsComment: "auto",
  checkRequire: [],
  checkSkipLabels: DEFAULT_CHECK_SKIP_LABELS,
  checkAi: [],
};

export const NOTE_MAX_CHARS = 500;
const WIDTH_MIN = 160;
const WIDTH_MAX = 1000;
const MAX_INLINE_MIN = 1;
const MAX_INLINE_MAX = 48;
export const UI_PATHS_MAX = 50;
export const UI_PATH_MAX_CHARS = 200;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(n)));

export function parseRepoCommentConfig(
  text: string,
  format: "yaml" | "json",
): { config: RepoCommentConfig | null; warnings: string[] } {
  const warnings: string[] = [];
  let root: unknown;
  try {
    root = format === "json" ? JSON.parse(text) : parseYaml(text);
  } catch {
    return { config: null, warnings: ["config file could not be parsed; ignoring it"] };
  }
  if (typeof root !== "object" || root === null || Array.isArray(root)) {
    return { config: null, warnings };
  }
  const comment = (root as Record<string, unknown>).comment;
  if (typeof comment !== "object" || comment === null || Array.isArray(comment)) {
    return { config: null, warnings };
  }
  const c = comment as Record<string, unknown>;
  const config: RepoCommentConfig = {};

  // imageWidth: "auto" | "full" | finite number (clamped)
  if ("imageWidth" in c) {
    const v = c.imageWidth;
    if (v === "auto" || v === "full") config.imageWidth = v;
    else if (typeof v === "number" && Number.isFinite(v))
      config.imageWidth = clamp(v, WIDTH_MIN, WIDTH_MAX);
    else warnings.push(`imageWidth: expected "auto", "full", or a number; dropped`);
  }

  // maxInlineImages: finite number (clamped)
  if ("maxInlineImages" in c) {
    const v = c.maxInlineImages;
    if (typeof v === "number" && Number.isFinite(v))
      config.maxInlineImages = clamp(v, MAX_INLINE_MIN, MAX_INLINE_MAX);
    else warnings.push(`maxInlineImages: expected a number; dropped`);
  }

  // linkToFilePage: boolean
  if ("linkToFilePage" in c) {
    const v = c.linkToFilePage;
    if (typeof v === "boolean") config.linkToFilePage = v;
    else warnings.push(`linkToFilePage: expected a boolean; dropped`);
  }

  // ingestGithubAttachments: boolean
  if ("ingestGithubAttachments" in c) {
    const v = c.ingestGithubAttachments;
    if (typeof v === "boolean") config.ingestGithubAttachments = v;
    else warnings.push(`ingestGithubAttachments: expected a boolean; dropped`);
  }

  // ingestBotAttachments: boolean
  if ("ingestBotAttachments" in c) {
    const v = c.ingestBotAttachments;
    if (typeof v === "boolean") config.ingestBotAttachments = v;
    else warnings.push(`ingestBotAttachments: expected a boolean; dropped`);
  }

  // adoptLinkedFiles: boolean
  if ("adoptLinkedFiles" in c) {
    const v = c.adoptLinkedFiles;
    if (typeof v === "boolean") config.adoptLinkedFiles = v;
    else warnings.push(`adoptLinkedFiles: expected a boolean; dropped`);
  }

  // issueArtifacts: boolean. Omitted means unset (not off).
  if ("issueArtifacts" in c) {
    const v = c.issueArtifacts;
    if (typeof v === "boolean") config.issueArtifacts = v;
    else warnings.push(`issueArtifacts: expected a boolean; dropped`);
  }

  // prArtifacts: boolean
  if ("prArtifacts" in c) {
    const v = c.prArtifacts;
    if (typeof v === "boolean") config.prArtifacts = v;
    else warnings.push(`prArtifacts: expected a boolean; dropped`);
  }

  // noUploadsComment: "auto" | "always" | "never", or a boolean (true = auto, false = never)
  if ("noUploadsComment" in c) {
    const mode = toNoUploadsCommentMode(c.noUploadsComment);
    if (mode) config.noUploadsComment = mode;
    else warnings.push(`noUploadsComment: expected auto, always, or never; dropped`);
  }

  // uiPaths: list of non-empty glob strings (a bare string is one glob)
  if ("uiPaths" in c) {
    const v = typeof c.uiPaths === "string" ? [c.uiPaths] : c.uiPaths;
    if (Array.isArray(v)) {
      const paths = v
        .filter((p): p is string => typeof p === "string")
        .map((p) => p.trim())
        .filter((p) => p.length > 0 && p.length <= UI_PATH_MAX_CHARS);
      if (paths.length < v.length) warnings.push(`uiPaths: dropped entries that aren't paths`);
      if (paths.length > UI_PATHS_MAX) warnings.push(`uiPaths: kept the first ${UI_PATHS_MAX}`);
      config.uiPaths = paths.slice(0, UI_PATHS_MAX);
    } else {
      warnings.push(`uiPaths: expected a list of paths; dropped`);
    }
  }

  // check.require / check.skipLabels: nested under `check`
  if ("check" in c) {
    const v = c.check;
    if (typeof v === "object" && v !== null && !Array.isArray(v)) {
      const check = v as Record<string, unknown>;
      if ("require" in check) {
        const req = typeof check.require === "string" ? [check.require] : check.require;
        if (Array.isArray(req)) {
          // `any` is an alias for `uploads`.
          const known = req
            .map((r) => (r === "any" ? "uploads" : r))
            .filter((r): r is CheckRequirement =>
              (CHECK_REQUIREMENTS as readonly unknown[]).includes(r),
            );
          if (known.length < req.length)
            warnings.push(
              `check.require: dropped unknown items (use ${CHECK_REQUIREMENTS.join(", ")})`,
            );
          // Any requirement implies at least one upload; keep the checklist order.
          const wanted = new Set<CheckRequirement>(known.length > 0 ? ["uploads", ...known] : []);
          config.checkRequire = CHECK_REQUIREMENTS.filter((r) => wanted.has(r));
        } else {
          warnings.push(`check.require: expected a list; dropped`);
        }
      }
      if ("skipLabels" in check) {
        const labels = typeof check.skipLabels === "string" ? [check.skipLabels] : check.skipLabels;
        if (Array.isArray(labels)) {
          const names = labels
            .filter((l): l is string => typeof l === "string")
            .map((l) => l.trim())
            .filter((l) => l.length > 0 && l.length <= 50);
          if (names.length < labels.length)
            warnings.push(`check.skipLabels: dropped entries that aren't label names`);
          config.checkSkipLabels = names.slice(0, CHECK_SKIP_LABELS_MAX);
        } else {
          warnings.push(`check.skipLabels: expected a list of labels; dropped`);
        }
      }
      if ("ai" in check) {
        const ai = typeof check.ai === "string" ? [check.ai] : check.ai;
        if (Array.isArray(ai)) {
          const wanted = new Set<unknown>(ai.includes("all") ? CHECK_AI_NOTES : ai);
          const known = CHECK_AI_NOTES.filter((n) => wanted.has(n));
          if (!ai.includes("all") && known.length < ai.length)
            warnings.push(
              `check.ai: dropped unknown items (use ${CHECK_AI_NOTES.join(", ")}, or all)`,
            );
          config.checkAi = known;
        } else {
          warnings.push(`check.ai: expected a list; dropped`);
        }
      }
    } else {
      warnings.push(`check: expected an object; dropped`);
    }
  }

  // meta.path / meta.state: booleans nested under `meta`
  if ("meta" in c) {
    const v = c.meta;
    if (typeof v === "object" && v !== null && !Array.isArray(v)) {
      const meta = v as Record<string, unknown>;
      if ("path" in meta) {
        if (typeof meta.path === "boolean") config.metaPath = meta.path;
        else warnings.push(`meta.path: expected a boolean; dropped`);
      }
      if ("state" in meta) {
        if (typeof meta.state === "boolean") config.metaState = meta.state;
        else warnings.push(`meta.state: expected a boolean; dropped`);
      }
    } else {
      warnings.push(`meta: expected an object; dropped`);
    }
  }

  // note: non-empty trimmed string, max NOTE_MAX_CHARS (never truncated)
  if ("note" in c) {
    const v = c.note;
    if (typeof v === "string") {
      const trimmed = v.trim();
      if (trimmed.length === 0) {
        // empty/whitespace note is treated as absent
      } else if (trimmed.length > NOTE_MAX_CHARS) {
        warnings.push(`note: longer than ${NOTE_MAX_CHARS} characters; dropped (not truncated)`);
      } else {
        config.note = trimmed;
      }
    } else {
      warnings.push(`note: expected a string; dropped`);
    }
  }

  return { config, warnings };
}

export function resolveCommentOptions(
  repo: RepoCommentConfig | null,
  ws: WorkspaceCommentDefaults | null,
): { options: ResolvedCommentOptions; source: Record<keyof ResolvedCommentOptions, OptionSource> } {
  const wsNoUploadsComment = toNoUploadsCommentMode(ws?.noUploadsComment);
  const wsAsRepo: RepoCommentConfig = {
    ...(ws?.imageWidth !== undefined ? { imageWidth: ws.imageWidth } : {}),
    ...(ws?.maxInlineImages !== undefined ? { maxInlineImages: ws.maxInlineImages } : {}),
    ...(ws?.showMetadata !== undefined
      ? { metaPath: ws.showMetadata, metaState: ws.showMetadata }
      : {}),
    ...(ws?.linkToFilePage !== undefined ? { linkToFilePage: ws.linkToFilePage } : {}),
    ...(ws?.note ? { note: ws.note } : {}),
    ...(ws?.ingestGithubAttachments !== undefined
      ? { ingestGithubAttachments: ws.ingestGithubAttachments }
      : {}),
    ...(ws?.ingestBotAttachments !== undefined
      ? { ingestBotAttachments: ws.ingestBotAttachments }
      : {}),
    ...(ws?.adoptLinkedFiles !== undefined ? { adoptLinkedFiles: ws.adoptLinkedFiles } : {}),
    ...(ws?.prArtifacts !== undefined ? { prArtifacts: ws.prArtifacts } : {}),
    ...(ws?.uiPaths?.length ? { uiPaths: ws.uiPaths } : {}),
    ...(wsNoUploadsComment ? { noUploadsComment: wsNoUploadsComment } : {}),
    ...(ws?.requireUploads ? { checkRequire: ["uploads"] as CheckRequirement[] } : {}),
  };
  const options = { ...AUTO_COMMENT_OPTIONS };
  const source = Object.fromEntries(
    Object.keys(AUTO_COMMENT_OPTIONS).map((k) => [k, "auto"]),
  ) as Record<keyof ResolvedCommentOptions, OptionSource>;
  const apply = (cfg: RepoCommentConfig, from: OptionSource) => {
    for (const key of [
      "imageWidth",
      "maxInlineImages",
      "metaPath",
      "metaState",
      "linkToFilePage",
      "ingestGithubAttachments",
      "ingestBotAttachments",
      "adoptLinkedFiles",
      "prArtifacts",
      "uiPaths",
      "noUploadsComment",
      "checkRequire",
      "checkSkipLabels",
      "checkAi",
    ] as const) {
      if (cfg[key] !== undefined && source[key] === "auto") {
        (options as Record<string, unknown>)[key] = cfg[key];
        source[key] = from;
      }
    }
    if (cfg.note !== undefined && source.note === "auto") {
      options.note = cfg.note;
      source.note = from;
    }
  };
  // A repo config cached before noUploadsComment took modes still holds a boolean.
  if (repo)
    apply({ ...repo, noUploadsComment: toNoUploadsCommentMode(repo.noUploadsComment) }, "repo");
  apply(wsAsRepo, "workspace");
  return { options, source };
}

/** Candidate paths, checked in this order — the first hit wins. */
export const REPO_CONFIG_PATHS = [
  ".uploads.yml",
  ".uploads.yaml",
  ".uploads.json",
  ".github/uploads.yml",
  ".github/uploads.yaml",
  ".github/uploads.json",
] as const;
