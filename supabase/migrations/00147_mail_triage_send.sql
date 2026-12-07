-- ============================================================
-- 00147_mail_triage_send.sql — Send / Edit / Discard on triage drafts
--
-- The owner asked (2026-12-08) for draft cards with:
--   Send    — sends the suggested reply from the mailbox (only on a tap)
--   Edit    — owner types what to change, the AI redrafts, a new card
--   Discard — drops the draft, nothing else happens
-- The agent itself still never sends on its own and never deletes mail.
-- ============================================================

ALTER TABLE mail_triage_items DROP CONSTRAINT IF EXISTS mail_triage_items_status_check;
ALTER TABLE mail_triage_items ADD CONSTRAINT mail_triage_items_status_check
  CHECK (status IN (
    'new', 'awaiting', 'editing', 'redrafting', 'sending', 'sent',
    'draft_saved', 'skipped', 'discarded', 'filed'
  ));

ALTER TABLE mail_triage_items
  -- the outbound email_messages row a Send produced
  ADD COLUMN IF NOT EXISTS sent_email_message_id uuid
    REFERENCES email_messages(id) ON DELETE SET NULL,
  -- who tapped Send / Discard / Edit in Telegram ("Name (user id)")
  ADD COLUMN IF NOT EXISTS acted_by text;
