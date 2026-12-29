// Pure list, safe to import from client components (no db or node imports).
export const AUDIT_ACTIONS = [
  "api_key.created",
  "api_key.revoked",
  "api_key.renamed",
  "domain.created",
  "domain.verified",
  "domain.deleted",
  "domain.receiving_enabled",
  "domain.receiving_disabled",
  "domain.catch_all_enabled",
  "domain.catch_all_disabled",
  "domain.subdomains_enabled",
  "domain.subdomains_disabled",
  "domain.limit_requested",
  // Inboxes: dashboard creates and deletes only (an API key creates inboxes
  // by the thousand; its trail is inbox_activity), safety changes, and a
  // person's release or approval. Never per-message rows: this table is never purged.
  "inbox.created",
  "inbox.deleted",
  "inbox.safety_updated",
  "inbox.email_released",
  "inbox.draft_approved",
  "received_email.deleted",
  "webhook.created",
  "webhook.updated",
  "webhook.secret_rotated",
  "webhook.deleted",
  "member.invited",
  "member.joined",
  "member.removed",
  "member.role_changed",
  "member.left",
  "invitation.revoked",
  "invitation.resent",
  "team.created",
  "team.deleted",
  "team.type_changed",
  "team.limits_updated",
  "team.broadcasts_paused",
  "team.broadcasts_resumed",
  "team.suspended",
  "team.reinstated",
  "team.sending_pause_lifted",
  // The content monitor's review hold: a suspension the team reads as a pause.
  "team.held_for_review",
  "team.ses_tenant_updated",
  "team.ses_tenant_update_failed",
  // SES stopped the tenant itself, and it sends again: instance rows too.
  "team.ses_tenant_paused",
  "team.ses_tenant_resumed",
  // A suspension's cancel and refund in Stripe, an instance row like the tenant's.
  "team.fraud_refunded",
  "team.fraud_refund_failed",
  // The instance side of a break-glass content access (team_id null, so the
  // team's own audit can never show it); "content.accessed" is the team-side
  // row older builds wrote seven days after an access, kept so those rows
  // still render.
  "content.revealed",
  "content.accessed",
  "console.flag_opened",
  "console.flag_cleared",
  "console.flag_reopened",
  "region.breaker_opened",
  "region.breaker_closed",
  "region.quota_requested",
  "free_fuse.released",
  "instance.settings_updated",
  "instance.monitor_settings_updated",
  "instance.reserve_updated",
  "monitor.override_set",
  "monitor.override_cleared",
  // An operator's vouch for a team's content; the instance's rows, never the team's.
  "monitor.vouched",
  "monitor.vouch_revoked",
  // An operator's bypass of a team's new-account limit; the instance's rows too.
  "monitor.limit_bypassed",
  "monitor.limit_bypass_revoked",
  // An operator's own hard-bounce pause line for a team; the instance's rows too.
  "monitor.bounce_pause_rate_set",
  "monitor.broadcasts_paused",
  "monitor.broadcasts_resumed",
  "warmup.trust_granted",
  "warmup.trust_revoked",
  "warmup.request_declined",
  // The review list's verdict on mail screening stopped before SES; the
  // instance's rows, as every trust & safety lever.
  "screening.released",
  "screening.canceled",
  "support.view_started",
  "support.view_ended",
  "billing.checkout_started",
  "billing.portal_opened",
  "billing.subscription_updated",
  "billing.plan_changed",
  "billing.overage_toggled",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];
