/**
 * Outbound mail addresses, shared by every worker that sends.
 *
 * Mail goes out from the `send.uploads.sh` subdomain (onboarded separately in
 * Cloudflare Email Sending) so its sending reputation stays apart from the
 * root domain. Replies go to the inbox on the root domain, since nothing reads
 * mail sent to the subdomain. The auth worker's `send_email` binding lists
 * `EMAIL_FROM.email` in `allowed_sender_addresses` (apps/auth/wrangler.jsonc).
 */
export const EMAIL_FROM = { name: "uploads.sh", email: "noreply@send.uploads.sh" } as const;
export const INVITE_FROM = { name: "uploads.sh", email: "invites@send.uploads.sh" } as const;
export const EMAIL_REPLY_TO = "hi@uploads.sh";
