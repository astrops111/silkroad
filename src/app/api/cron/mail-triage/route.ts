import { timingSafeEqual } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { repostAwaitingCards, runMailTriage } from "@/lib/mail/triage";
import { startJobRun, completeJobRun } from "@/lib/logging/jobs";

// AI classification + IMAP moves for up to 40 messages.
export const maxDuration = 300;

function verifyCronSecret(authHeader: string | null): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret || !authHeader) return false;
  try {
    const expected = Buffer.from(`Bearer ${secret}`, "utf-8");
    const received = Buffer.from(authHeader, "utf-8");
    if (expected.length !== received.length) return false;
    return timingSafeEqual(expected, received);
  } catch {
    return false;
  }
}

/**
 * GET /api/cron/mail-triage
 *
 * Weekday AI triage of daily_triage mailboxes (it@silkroad.africa): one
 * Telegram summary, draft cards for replies, fyi/noise MOVED into folders.
 * Never sends, never deletes. Scheduled by pg_cron 'app-mail-triage'
 * (Mon–Fri 08:30 UTC = 10:30 Kigali, migration 00146).
 * Optional ?mailboxId=<uuid> to run one mailbox.
 */
export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // One-off: re-post open draft cards with the current buttons.
  if (request.nextUrl.searchParams.get("repost") === "1") {
    const reposted = await repostAwaitingCards();
    return NextResponse.json({ success: true, reposted });
  }

  const jobRunId = await startJobRun({ jobName: "mail-triage", jobType: "api_cron" });
  try {
    const summary = await runMailTriage({
      mailboxId: request.nextUrl.searchParams.get("mailboxId") ?? undefined,
    });
    await completeJobRun(jobRunId!, {
      status: summary.errors.length === 0 ? "success" : "partial",
      rowsAffected: summary.triaged,
      metadata: summary as unknown as Record<string, unknown>,
    });
    return NextResponse.json({ success: true, ...summary });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await completeJobRun(jobRunId!, { status: "failed", errorMessage: message });
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
