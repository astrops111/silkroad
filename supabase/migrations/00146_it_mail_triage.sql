-- ============================================================
-- 00146_it_mail_triage.sql — weekday AI triage of it@silkroad.africa
--
-- /api/cron/mail-triage (Mon–Fri 08:30 UTC = 10:30 Kigali) sorts each
-- new inbound INBOX message of a daily_triage mailbox into
--   respond — needs a reply: a draft is posted to Telegram for approval
--   know    — the owner should read it
--   fyi     — informational, moved to the FYI folder
--   noise   — newsletters/receipts/notifications, moved to Notifications
--
-- The agent NEVER sends mail and NEVER deletes: it only moves fyi/noise
-- messages (IMAP UID MOVE) and, when the owner taps "Save to Drafts",
-- appends the reply to the mailbox's Drafts folder for a human to send.
-- ============================================================

ALTER TABLE mailboxes
  ADD COLUMN IF NOT EXISTS daily_triage boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS mail_triage_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_id uuid NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  email_message_id uuid NOT NULL UNIQUE REFERENCES email_messages(id) ON DELETE CASCADE,
  category text NOT NULL CHECK (category IN ('respond', 'know', 'fyi', 'noise')),
  summary text,
  draft_subject text,
  draft_body text,
  status text NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'awaiting', 'editing', 'draft_saved', 'skipped', 'filed')),
  filed_to text,
  telegram_chat_id text,
  telegram_message_id bigint,
  edit_prompt_message_id bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_mail_triage_items_mailbox
  ON mail_triage_items (mailbox_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mail_triage_items_edit_prompt
  ON mail_triage_items (edit_prompt_message_id)
  WHERE edit_prompt_message_id IS NOT NULL;

-- Service role only (cron + Telegram webhook); no client access.
ALTER TABLE mail_triage_items ENABLE ROW LEVEL SECURITY;

-- it@silkroad.africa — same Namecheap host as the other mailboxes. The
-- password lives in the MAIL_PW_IT env var (never in the database).
INSERT INTO mailboxes (
  address, display_name, mailbox_type, imap_host, imap_port,
  smtp_host, smtp_port, username, credential_ref, daily_triage
) VALUES (
  'it@silkroad.africa', 'Silkroad Africa IT', 'shared',
  'premium138.web-hosting.com', 993,
  'premium138.web-hosting.com', 465,
  'it@silkroad.africa', 'MAIL_PW_IT', true
)
ON CONFLICT (address) DO UPDATE SET daily_triage = true;

-- cron.schedule(name, ...) upserts by name — safe to re-run. UTC.
select cron.schedule(
  'app-mail-triage', '30 8 * * 1-5',
  $$select public.app_cron_call('/api/cron/mail-triage')$$
);
