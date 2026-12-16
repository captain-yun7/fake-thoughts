import "server-only";
import { supabaseAdmin } from "@/lib/supabase-admin";

export type ClaimResult =
  | { status: "claimed" }
  | { status: "duplicate" }
  | { status: "error"; message: string };

/**
 * (회원, 일차) 발송 슬롯 선점 — 중복 발송 방지.
 *
 * notification_logs는 (user_id, day_number) unique라, 재결제로 일차가 1부터 다시 시작하면
 * 지난 주기의 같은 일차 기록에 막혀 발송이 영영 건너뛰어졌음 (2026-12-16 고객 제보).
 * → 기존 기록이 이번 주기 시작일(KST 자정) 전에 만들어진 것이면 지난 주기 것이므로
 *   그 행을 이번 발송용으로 다시 선점한다. 조건부 update라 동시 실행에도 한 번만 성공.
 *
 * cycleStartYmd: 이번 주기 시작일 "YYYY-MM-DD" (plan_started_at ?? notifications_started_at)
 */
export async function claimNotificationSlot(
  userId: string,
  dayNumber: number,
  cycleStartYmd: string | null | undefined,
): Promise<ClaimResult> {
  const { error } = await supabaseAdmin.from("notification_logs").insert({
    user_id: userId,
    day_number: dayNumber,
    channel: "kakao_alimtalk",
    status: "pending",
  });
  if (!error) return { status: "claimed" };
  if (error.code !== "23505") return { status: "error", message: `${error.code}: ${error.message}` };

  if (!cycleStartYmd || !/^\d{4}-\d{2}-\d{2}$/.test(cycleStartYmd)) return { status: "duplicate" };

  const { data, error: reclaimErr } = await supabaseAdmin
    .from("notification_logs")
    .update({
      status: "pending",
      created_at: new Date().toISOString(),
      sent_at: null,
      external_message_id: null,
      error_message: null,
    })
    .eq("user_id", userId)
    .eq("day_number", dayNumber)
    .lt("created_at", `${cycleStartYmd}T00:00:00+09:00`)
    .select("id");
  if (reclaimErr) return { status: "error", message: `${reclaimErr.code}: ${reclaimErr.message}` };
  return data && data.length > 0 ? { status: "claimed" } : { status: "duplicate" };
}
