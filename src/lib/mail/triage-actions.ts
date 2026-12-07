/**
 * Telegram button handlers for the it@ mail triage draft cards.
 *
 *   mt:send:<id>    — send the suggested reply from the mailbox. Only ever
 *                     on a human tap; a status compare-and-swap makes a
 *                     double tap send once.
 *   mt:edit:<id>    — ask what should change; the owner's reply goes to the
 *                     AI, which redrafts, and a fresh card is posted.
 *   mt:discard:<id> — drop the draft; nothing else happens.
 * Cards posted before 2026-12-08 carry mt:save (append to the Drafts
 * folder) and mt:skip (= discard); both still work.
 *
 * Slow work (SMTP, AI redraft) runs in after() so Telegram gets its webhook
 * answer at once and never retries a tap. Nothing here deletes mail.
 */
import { after } from "next/server";
import MailComposer from "nodemailer/lib/mail-composer";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import { createServiceClient } from "@/lib/supabase/server";
import { sendMailboxEmail } from "./smtp";
import { telegramApi, sendTelegramMessage, tgEsc } from "@/lib/telegram/notify";
import { openImap, postDraftCard, redraftReply } from "./triage";

type DB = SupabaseClient<Database>;

interface TgUser {
  id: number;
  first_name?: string;
  username?: string;
}

interface CallbackQuery {
  id: string;
  data?: string;
  from?: TgUser;
  message?: { message_id: number; chat: { id: number } };
}

interface IncomingMessage {
  message_id: number;
  text?: string;
  chat: { id: number };
  from?: TgUser;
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

function actor(u: TgUser | undefined): string {
  if (!u) return "unknown";
  return `${u.username ? `@${u.username}` : (u.first_name ?? "user")} (${u.id})`;
}

function actorName(u: TgUser | undefined): string {
  return u?.first_name ?? (u?.username ? `@${u.username}` : "someone");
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

/** Compare-and-swap on status: true only for the one caller that won. */
async function claim(
  supabase: DB,
  itemId: string,
  from: string[],
  to: string,
  extra: Database["public"]["Tables"]["mail_triage_items"]["Update"] = {}
): Promise<boolean> {
  const { data } = await supabase
    .from("mail_triage_items")
    .update({ status: to, updated_at: new Date().toISOString(), ...extra })
    .eq("id", itemId)
    .in("status", from)
    .select("id");
  return (data?.length ?? 0) > 0;
}

/** Returns true when the callback belonged to mail triage. */
export async function handleTriageCallback(cb: CallbackQuery): Promise<boolean> {
  const match = cb.data?.match(/^mt:(send|edit|discard|save|skip):([0-9a-f-]{36})$/);
  if (!match) return false;
  const action = match[1] === "skip" ? "discard" : match[1];
  const itemId = match[2];
  const chatId = cb.message?.chat.id;
  const cardId = cb.message?.message_id;

  if (!isApprover(cb.from?.id)) {
    await answer(cb.id, "You're not allowed to act on these drafts.");
    return true;
  }

  const supabase = createServiceClient();
  const { data: item } = await supabase
    .from("mail_triage_items")
    .select("id, status, draft_subject")
    .eq("id", itemId)
    .maybeSingle();
  if (!item) {
    await answer(cb.id, "This draft no longer exists.");
    return true;
  }

  const alreadyHandled = async () => {
    const { data: now } = await supabase
      .from("mail_triage_items")
      .select("status")
      .eq("id", itemId)
      .maybeSingle();
    await answer(cb.id, `Already handled (${(now?.status ?? item.status).replace("_", " ")}).`);
  };

  if (action === "send") {
    if (!(await claim(supabase, itemId, ["awaiting"], "sending", { acted_by: actor(cb.from) }))) {
      await alreadyHandled();
      return true;
    }
    if (chatId !== undefined && cardId) await clearButtons(chatId, cardId);
    await answer(cb.id, "Sending…");
    const who = actorName(cb.from);
    after(async () => {
      const result = await sendDraft(supabase, itemId).catch((err: unknown) => ({
        success: false as const,
        error: err instanceof Error ? err.message : String(err),
        to: "",
      }));
      if (result.success) {
        await supabase
          .from("mail_triage_items")
          .update({
            status: "sent",
            sent_email_message_id: result.emailMessageId ?? null,
            updated_at: new Date().toISOString(),
          })
          .eq("id", itemId);
        if (chatId !== undefined) {
          await sendTelegramMessage(`✅ Sent to ${tgEsc(result.to)} by ${tgEsc(who)}.`, {
            chatId: String(chatId),
            replyToMessageId: cardId,
            silent: true,
          });
        }
      } else {
        await supabase
          .from("mail_triage_items")
          .update({ status: "awaiting", updated_at: new Date().toISOString() })
          .eq("id", itemId);
        if (chatId !== undefined) {
          await sendTelegramMessage(
            `❌ Couldn't send: ${tgEsc((result.error ?? "unknown error").slice(0, 300))}\nThe draft is below again.`,
            { chatId: String(chatId), replyToMessageId: cardId }
          );
        }
        await postDraftCard(supabase, itemId);
      }
    });
    return true;
  }

  if (action === "discard") {
    if (
      !(await claim(supabase, itemId, ["awaiting", "editing"], "discarded", {
        acted_by: actor(cb.from),
        edit_prompt_message_id: null,
      }))
    ) {
      await alreadyHandled();
      return true;
    }
    if (chatId !== undefined && cardId) {
      await clearButtons(chatId, cardId);
      await sendTelegramMessage(`🗑 Discarded by ${tgEsc(actorName(cb.from))}.`, {
        chatId: String(chatId),
        replyToMessageId: cardId,
        silent: true,
      });
    }
    await answer(cb.id, "Discarded. Nothing was sent.");
    return true;
  }

  if (action === "edit") {
    if (!(await claim(supabase, itemId, ["awaiting"], "editing", { acted_by: actor(cb.from) }))) {
      await alreadyHandled();
      return true;
    }
    const promptId = await sendTelegramMessage(
      [
        `✏️ What should change in <b>${tgEsc(item.draft_subject)}</b>?`,
        `Reply to this message with your instructions, e.g. “shorter, and say we'll send the documents on Friday”. The AI will redraft it.`,
      ].join("\n"),
      {
        chatId: chatId !== undefined ? String(chatId) : undefined,
        forceReply: true,
        replyToMessageId: cardId,
      }
    );
    await supabase
      .from("mail_triage_items")
      .update({ edit_prompt_message_id: promptId })
      .eq("id", itemId);
    await answer(cb.id, "Reply with what should change.");
    return true;
  }

  // Legacy "save" button: APPEND the draft to the Drafts folder (not sent).
  if (
    !(await claim(supabase, itemId, ["awaiting", "editing"], "draft_saved", {
      acted_by: actor(cb.from),
    }))
  ) {
    await alreadyHandled();
    return true;
  }
  try {
    const folder = await saveDraftToMailbox(supabase, itemId);
    if (chatId !== undefined && cardId) {
      await clearButtons(chatId, cardId);
      await sendTelegramMessage(`📝 Saved to <b>${tgEsc(folder)}</b> — not sent.`, {
        chatId: String(chatId),
        replyToMessageId: cardId,
        silent: true,
      });
    }
    await answer(cb.id, "Saved to Drafts.");
  } catch (err) {
    console.error("[mail/triage] save draft failed", err instanceof Error ? err.message : err);
    await supabase
      .from("mail_triage_items")
      .update({ status: "awaiting", updated_at: new Date().toISOString() })
      .eq("id", itemId);
    await answer(cb.id, "Couldn't save the draft — try again.");
  }
  return true;
}

/**
 * A reply to an "edit" prompt: the text is the owner's change instructions.
 * The AI redrafts in the background and a fresh card replaces the old one.
 * Returns true when the message was consumed.
 */
export async function handleTriageEditReply(msg: IncomingMessage): Promise<boolean> {
  const promptId = msg.reply_to_message?.message_id;
  if (!promptId || !msg.text) return false;

  const supabase = createServiceClient();
  const { data: item } = await supabase
    .from("mail_triage_items")
    .select("id, email_message_id, draft_subject, draft_body, telegram_message_id")
    .eq("edit_prompt_message_id", promptId)
    .eq("status", "editing")
    .maybeSingle();
  if (!item) return false;
  if (!isApprover(msg.from?.id)) return true;

  if (
    !(await claim(supabase, item.id, ["editing"], "redrafting", {
      edit_prompt_message_id: null,
      acted_by: actor(msg.from),
    }))
  ) {
    return true;
  }

  const instructions = msg.text;
  await sendTelegramMessage(`⏳ Redrafting…`, {
    chatId: String(msg.chat.id),
    replyToMessageId: msg.message_id,
    silent: true,
  });

  after(async () => {
    const { data: original } = await supabase
      .from("email_messages")
      .select("from_address, from_name, subject, text_body, snippet")
      .eq("id", item.email_message_id)
      .single();

    const redraft = await redraftReply({
      original: {
        from: original?.from_name
          ? `${original.from_name} <${original.from_address}>`
          : (original?.from_address ?? ""),
        subject: original?.subject ?? null,
        body: original?.text_body ?? original?.snippet ?? null,
      },
      draftSubject: item.draft_subject,
      draftBody: item.draft_body,
      instructions,
    }).catch((err: unknown) => {
      console.error("[mail/triage] redraft failed", err instanceof Error ? err.message : err);
      return null;
    });

    if (!redraft) {
      await supabase
        .from("mail_triage_items")
        .update({ status: "awaiting", updated_at: new Date().toISOString() })
        .eq("id", item.id);
      await sendTelegramMessage(
        `⚠️ Couldn't redraft (the AI is busy). The previous draft is still active — tap ✏️ Edit again.`,
        { chatId: String(msg.chat.id), replyToMessageId: msg.message_id }
      );
      return;
    }

    await supabase
      .from("mail_triage_items")
      .update({
        draft_subject: redraft.subject.slice(0, 300),
        draft_body: redraft.body.slice(0, 8000),
        status: "awaiting",
        updated_at: new Date().toISOString(),
      })
      .eq("id", item.id);
    if (item.telegram_message_id) await clearButtons(msg.chat.id, item.telegram_message_id);
    await postDraftCard(supabase, item.id);
  });
  return true;
}

/** Sends the item's draft as a threaded reply to the original sender. */
async function sendDraft(
  supabase: DB,
  itemId: string
): Promise<{ success: boolean; error?: string; emailMessageId?: string; to: string }> {
  const { data: item } = await supabase
    .from("mail_triage_items")
    .select("mailbox_id, email_message_id, draft_subject, draft_body")
    .eq("id", itemId)
    .single();
  if (!item) return { success: false, error: "draft not found", to: "" };
  const { data: original } = await supabase
    .from("email_messages")
    .select("from_address, subject, message_id, references_header, thread_id")
    .eq("id", item.email_message_id)
    .single();
  if (!original) return { success: false, error: "original email not found", to: "" };

  const body = item.draft_body ?? "";
  const escaped = body.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const references = [
    ...(original.references_header ?? []),
    ...(original.message_id ? [original.message_id] : []),
  ];
  const result = await sendMailboxEmail(supabase, {
    mailboxId: item.mailbox_id,
    to: [original.from_address],
    subject: item.draft_subject ?? `Re: ${original.subject ?? ""}`,
    text: body,
    html: `<div style="font-family:system-ui,sans-serif;white-space:pre-wrap;">${escaped}</div>`,
    inReplyTo: original.message_id ?? undefined,
    references: references.length ? references : undefined,
    threadId: original.thread_id ?? undefined,
  });
  return {
    success: result.success,
    error: result.error,
    emailMessageId: result.emailMessageId,
    to: original.from_address,
  };
}

/** APPENDs the draft as an RFC 822 message with \Draft to the Drafts folder. */
async function saveDraftToMailbox(supabase: DB, itemId: string): Promise<string> {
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
