/**
 * Telegram button handlers for the it@ mail triage draft cards.
 *
 *   mt:save:<itemId> — APPEND the draft to the mailbox's Drafts folder.
 *                      Nothing is sent: the owner reviews and sends it
 *                      from webmail.
 *   mt:edit:<itemId> — ask for replacement text (force-reply); the reply is
 *                      handled by handleTriageEditReply and re-posts the card.
 *   mt:skip:<itemId> — drop the draft.
 *
 * Owner's rule: never send, never delete. There is deliberately no SMTP
 * import in this file.
 */
import MailComposer from "nodemailer/lib/mail-composer";
import { createServiceClient } from "@/lib/supabase/server";
import { telegramApi, sendTelegramMessage, tgEsc } from "@/lib/telegram/notify";
import { openImap, postDraftCard } from "./triage";

interface CallbackQuery {
  id: string;
  data?: string;
  from?: { id: number };
  message?: { message_id: number; chat: { id: number } };
}

interface IncomingMessage {
  message_id: number;
  text?: string;
  chat: { id: number };
  from?: { id: number };
  reply_to_message?: { message_id: number };
}

/** Optional allow-list of Telegram user ids who may act on drafts. */
function isApprover(userId: number | undefined): boolean {
  const list = (process.env.TELEGRAM_TRIAGE_APPROVER_IDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!list.length) return true; // any member of the allowed chat
  return userId !== undefined && list.includes(String(userId));
}

async function answer(callbackId: string, text: string) {
  await telegramApi("answerCallbackQuery", { callback_query_id: callbackId, text });
}

async function clearButtons(chatId: number | string, messageId: number) {
  await telegramApi("editMessageReplyMarkup", {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: { inline_keyboard: [] },
  });
}

/** Returns true when the callback belonged to mail triage. */
export async function handleTriageCallback(cb: CallbackQuery): Promise<boolean> {
  const match = cb.data?.match(/^mt:(save|edit|skip):([0-9a-f-]{36})$/);
  if (!match) return false;
  const [, action, itemId] = match;
  const chatId = cb.message?.chat.id;
  const cardId = cb.message?.message_id;

  if (!isApprover(cb.from?.id)) {
    await answer(cb.id, "You're not allowed to act on these drafts.");
    return true;
  }

  const supabase = createServiceClient();
  const { data: item } = await supabase
    .from("mail_triage_items")
    .select("id, mailbox_id, email_message_id, status, draft_subject, draft_body")
    .eq("id", itemId)
    .maybeSingle();
  if (!item) {
    await answer(cb.id, "This draft no longer exists.");
    return true;
  }
  if (item.status !== "awaiting" && item.status !== "editing") {
    await answer(cb.id, `Already handled (${item.status.replace("_", " ")}).`);
    if (chatId !== undefined && cardId) await clearButtons(chatId, cardId);
    return true;
  }

  const now = new Date().toISOString();

  if (action === "skip") {
    await supabase
      .from("mail_triage_items")
      .update({ status: "skipped", edit_prompt_message_id: null, updated_at: now })
      .eq("id", item.id);
    if (chatId !== undefined && cardId) await clearButtons(chatId, cardId);
    await answer(cb.id, "Skipped. No draft saved.");
    return true;
  }

  if (action === "edit") {
    const promptId = await sendTelegramMessage(
      `✏️ Reply to this message with the new text for <b>${tgEsc(item.draft_subject)}</b>.\nIt replaces the whole draft body.`,
      {
        chatId: chatId !== undefined ? String(chatId) : undefined,
        forceReply: true,
        replyToMessageId: cardId,
      }
    );
    await supabase
      .from("mail_triage_items")
      .update({ status: "editing", edit_prompt_message_id: promptId, updated_at: now })
      .eq("id", item.id);
    await answer(cb.id, "Send the new text as a reply.");
    return true;
  }

  // save → APPEND to Drafts (never sent)
  try {
    const folder = await saveDraftToMailbox(item.id);
    await supabase
      .from("mail_triage_items")
      .update({ status: "draft_saved", edit_prompt_message_id: null, updated_at: now })
      .eq("id", item.id);
    if (chatId !== undefined && cardId) {
      await clearButtons(chatId, cardId);
      await sendTelegramMessage(
        `✅ Saved to <b>${tgEsc(folder)}</b> — open webmail to review and send it yourself.`,
        { chatId: String(chatId), replyToMessageId: cardId, silent: true }
      );
    }
    await answer(cb.id, "Saved to Drafts.");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[mail/triage] save draft failed", message);
    await answer(cb.id, "Couldn't save the draft — try again.");
  }
  return true;
}

/**
 * A reply to an "edit" prompt: replace the draft body and re-post the card.
 * Returns true when the message was consumed.
 */
export async function handleTriageEditReply(msg: IncomingMessage): Promise<boolean> {
  const promptId = msg.reply_to_message?.message_id;
  if (!promptId || !msg.text) return false;

  const supabase = createServiceClient();
  const { data: item } = await supabase
    .from("mail_triage_items")
    .select("id, status, telegram_chat_id, telegram_message_id")
    .eq("edit_prompt_message_id", promptId)
    .eq("status", "editing")
    .maybeSingle();
  if (!item) return false;
  if (!isApprover(msg.from?.id)) return true;

  await supabase
    .from("mail_triage_items")
    .update({
      draft_body: msg.text.slice(0, 8000),
      status: "awaiting",
      edit_prompt_message_id: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", item.id);

  if (item.telegram_message_id) {
    await clearButtons(msg.chat.id, item.telegram_message_id);
  }
  await postDraftCard(supabase, item.id);
  return true;
}

/** APPENDs the draft as an RFC 822 message with \Draft to the Drafts folder. */
async function saveDraftToMailbox(itemId: string): Promise<string> {
  const supabase = createServiceClient();
  const { data: item } = await supabase
    .from("mail_triage_items")
    .select("mailbox_id, email_message_id, draft_subject, draft_body")
    .eq("id", itemId)
    .single();
  if (!item) throw new Error("item not found");

  const [{ data: mailbox }, { data: original }] = await Promise.all([
    supabase.from("mailboxes").select("*").eq("id", item.mailbox_id).single(),
    supabase
      .from("email_messages")
      .select("from_address, from_name, subject, message_id, references_header")
      .eq("id", item.email_message_id)
      .single(),
  ]);
  if (!mailbox || !original) throw new Error("mailbox or original message not found");

  const references = [
    ...(original.references_header ?? []),
    ...(original.message_id ? [original.message_id] : []),
  ];
  const raw = await new MailComposer({
    from: { name: mailbox.display_name, address: mailbox.address },
    to: original.from_name
      ? { name: original.from_name, address: original.from_address }
      : original.from_address,
    subject: item.draft_subject ?? `Re: ${original.subject ?? ""}`,
    text: item.draft_body ?? "",
    inReplyTo: original.message_id ?? undefined,
    references: references.length ? references : undefined,
    date: new Date(),
  })
    .compile()
    .build();

  const client = openImap(mailbox);
  try {
    await client.connect();
    const folders = await client.list();
    const drafts =
      folders.find((f) => f.specialUse === "\\Drafts")?.path ??
      folders.find((f) => /(^|[./])drafts$/i.test(f.path))?.path ??
      "INBOX.Drafts";
    const res = await client.append(drafts, raw, ["\\Draft", "\\Seen"]);
    if (!res) throw new Error(`APPEND to ${drafts} failed`);
    return drafts;
  } finally {
    await client.logout().catch(() => {});
  }
}
