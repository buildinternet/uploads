/**
 * Auth outbound mail. Templates for invites/notifies live in `@uploads/email`;
 * this module only sends (and owns the magic-link and password templates). Sender is always
 * EMAIL_FROM, noreply@send.uploads.sh (must stay in wrangler send_email allowed addresses).
 */

import {
  EMAIL_FROM,
  EMAIL_REPLY_TO,
  type RenderedEmail,
  renderMagicLinkEmail,
  renderMemberJoinAdminNoticeEmail,
  renderMemberJoinedEmail,
  renderOrgInvitationEmail,
  renderPasswordResetEmail,
  renderStorageOperatorAlertEmail,
  renderUsageAlertEmail,
  renderWebhookDlqAlertEmail,
  renderWelcomeEmail,
  type UsageAlertEvent,
  type WorkspaceStorageMode,
} from "@uploads/email";

export type EmailBinding = {
  send: (message: {
    to: string;
    from: { name: string; email: string };
    replyTo?: string;
    subject: string;
    text?: string;
    html?: string;
  }) => Promise<unknown>;
};

export type SendAuthEmailEnv = {
  EMAIL?: EmailBinding;
  ENVIRONMENT?: string;
  WEB_ORIGIN?: string;
  /** Operator FYI. Storage at 90% or 100%, and a webhook dead-letter batch. Unset skips that mail. */
  OPERATOR_ALERT_EMAIL?: string;
};

export type SendAuthEmailArgs =
  | { to: string; template: "magic-link"; context: { url: string } }
  | { to: string; template: "password-reset"; context: { url: string } }
  | {
      to: string;
      template: "invitation";
      context: { url: string; organizationName: string; inviterEmail: string };
    }
  | {
      to: string;
      template: "member-joined";
      context: { organizationName: string; memberEmail: string };
    }
  | {
      to: string;
      template: "member-join-admin-notice";
      context: { organizationName: string; organizationSlug: string; memberEmail: string };
    }
  | {
      to: string;
      template: "usage-limit-alert";
      context: {
        organizationName: string;
        organizationSlug: string;
        events: UsageAlertEvent[];
        plan?: string;
      };
    }
  | {
      to: string;
      template: "storage-operator-alert";
      context: {
        organizationName: string;
        organizationSlug: string;
        organizationId: string;
        event: UsageAlertEvent;
        storageMode?: WorkspaceStorageMode;
        ownerEmails: string[];
      };
    }
  | {
      to: string;
      template: "webhook-dlq-alert";
      context: { events: readonly unknown[] };
    }
  | {
      to: string;
      template: "welcome";
      context: { workspaceName?: string };
    };

function render(args: SendAuthEmailArgs, webOrigin: string): RenderedEmail {
  switch (args.template) {
    case "magic-link":
      return renderMagicLinkEmail({ ...args.context, webOrigin });
    case "password-reset":
      return renderPasswordResetEmail({ ...args.context, webOrigin });
    case "invitation":
      return renderOrgInvitationEmail({ ...args.context, webOrigin });
    case "member-joined":
      return renderMemberJoinedEmail({ ...args.context, webOrigin });
    case "member-join-admin-notice":
      return renderMemberJoinAdminNoticeEmail({ ...args.context, webOrigin });
    case "usage-limit-alert":
      return renderUsageAlertEmail({ ...args.context, webOrigin });
    case "storage-operator-alert":
      return renderStorageOperatorAlertEmail({ ...args.context, webOrigin });
    case "webhook-dlq-alert":
      return renderWebhookDlqAlertEmail(args.context);
    case "welcome":
      return renderWelcomeEmail({ ...args.context, webOrigin });
  }
}

/**
 * Never throws — missing EMAIL (local) or send failures only log, so Better
 * Auth hooks/callbacks stay fire-and-forget.
 */
export async function sendAuthEmail(env: SendAuthEmailEnv, args: SendAuthEmailArgs): Promise<void> {
  const webOrigin = env.WEB_ORIGIN || "https://uploads.sh";

  // render() must not propagate — callers (e.g. notifyAdminsOfMemberJoin's
  // send loop) rely on this being genuinely fire-and-forget.
  let rendered: RenderedEmail;
  try {
    rendered = render(args, webOrigin);
  } catch (err) {
    console.error(
      `[auth email] failed to prepare email "${args.template}" for ${args.to}`,
      err instanceof Error ? err.message : String(err),
    );
    return;
  }
  const { subject, text, html } = rendered;
  const isDev = env.ENVIRONMENT !== "production";
  const magicLink =
    (args.template === "magic-link" || args.template === "password-reset") && isDev
      ? ` Link: ${args.context.url}`
      : "";

  if (!env.EMAIL) {
    // Invitation accept URLs are always logged so self-hosted operators without
    // Email Sending can copy them. Magic-link and password URLs stay dev-only (secrets).
    const inviteLink =
      args.template === "invitation" && typeof args.context.url === "string"
        ? ` Link: ${args.context.url}`
        : "";
    console.warn(
      `[auth email] no EMAIL binding — not sent. To: ${args.to}. "${subject}".${inviteLink || magicLink}`,
    );
    return;
  }

  try {
    await env.EMAIL.send({
      to: args.to,
      from: EMAIL_FROM,
      replyTo: EMAIL_REPLY_TO,
      subject,
      text,
      html,
    });
    console.log(`[auth email] sent "${subject}" to ${args.to}${magicLink}`);
  } catch (err) {
    console.error(
      `[auth email] send failed for "${subject}" to ${args.to}`,
      err instanceof Error ? err.message : String(err),
    );
  }
}
