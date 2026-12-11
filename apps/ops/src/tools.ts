import { fromJsonSchema, McpServer, type jsonSchemaValidator } from "@modelcontextprotocol/server";
import {
  FEEDBACK_STATUSES,
  listFeedback,
  setFeedbackStatus,
  type FeedbackFilter,
} from "./feedback";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const CHANGE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

/** Answers are unindented JSON: every byte counts against the client's tool-result cap. */
function answer(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

/** A tool error the model can read and act on. */
function refuse(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

const ISO = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/;

export function registerTools(
  server: McpServer,
  ctx: { db: D1Database; operatorId: string; validator: jsonSchemaValidator },
) {
  const schema = (s: Record<string, unknown>) =>
    fromJsonSchema<Record<string, unknown>>(
      { type: "object", additionalProperties: false, ...s },
      ctx.validator,
    );

  server.registerTool(
    "list_feedback",
    {
      title: "Feedback",
      description:
        "Feedback sent with `uploads report`, the CLI's MCP `report` tool and the hosted MCP `feedback` tool, newest first: the message (cut to 600 characters), its type and surface, the sender (workspace, account email, contact, and whether they're happy to be contacted) when known, CLI context, and our review status (open, addressed or wont_fix) with its note. Holds people's emails and their words: keep both out of public issues, PRs and commits.",
      inputSchema: schema({
        properties: {
          status: { type: "string", enum: [...FEEDBACK_STATUSES] },
          type: { type: "string", enum: ["bug", "error", "idea", "other"] },
          surface: { type: "string", enum: ["cli", "mcp"] },
          workspace: { type: "string", description: "Only feedback from this workspace slug." },
          since: { type: "string", description: "ISO 8601: only feedback sent at or after this." },
          until: { type: "string", description: "ISO 8601: only feedback sent before this." },
          limit: { type: "integer", minimum: 1, maximum: 100, default: 30 },
        },
      }),
      annotations: READ_ONLY,
    },
    async (args) => {
      const { since, until } = args as { since?: string; until?: string };
      if ((since && !ISO.test(since)) || (until && !ISO.test(until))) {
        return refuse("since and until must be ISO 8601 dates, such as 2026-12-01.");
      }
      const filter = { limit: 30, ...args } as FeedbackFilter;
      return answer(await listFeedback(ctx.db, filter));
    },
  );

  server.registerTool(
    "set_feedback_status",
    {
      title: "Mark feedback addressed",
      description:
        "Records where pieces of feedback (ids from list_feedback, up to 50) stand: open, addressed or wont_fix, with an optional note such as the PR that fixed it. Marking it open again clears the note. For our own records only: nothing is sent to the people who sent it. Only call it when the person asks.",
      inputSchema: schema({
        properties: {
          ids: {
            type: "array",
            items: { type: "string", minLength: 1, maxLength: 64 },
            minItems: 1,
            maxItems: 50,
          },
          status: { type: "string", enum: [...FEEDBACK_STATUSES] },
          note: { type: "string", maxLength: 1000 },
        },
        required: ["ids", "status"],
      }),
      annotations: CHANGE,
    },
    async (args) => {
      const { ids, status, note } = args as {
        ids: string[];
        status: (typeof FEEDBACK_STATUSES)[number];
        note?: string;
      };
      return answer(
        await setFeedbackStatus(ctx.db, { ids, status, note, operatorId: ctx.operatorId }),
      );
    },
  );
}
