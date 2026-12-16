import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import {
  NOTIFICATION_MESSAGES,
  getNotificationByDay as fallbackGetByDay,
} from "@/lib/notification-messages";
import { sendAlimtalk } from "@/lib/notifications/solapi";
import { claimNotificationSlot } from "@/lib/notifications/claim-slot";

/**
 * 카카오 알림톡 발송 cron.
 * Vercel Cron이 매시 정각에 호출하면 — 그 시각에 발송하기로 한 유저들 추려서 발송.
 *
 * F86: 일차별 본문은 notification_messages 테이블에서 fetch
 *      (마이그레이션 미적용 시 lib/notification-messages.ts fallback)
 *
 * 트리거 조건 (모두 만족):
 *   - users.phone_number IS NOT NULL
 *   - users.notifications_started_at IS NOT NULL
 *   - users.notification_hour == 현재 시각(KST)
 *   - 가입(결제)일+N일차가 1~100 사이
 *   - 이번 주기에 같은 일차를 보낸 적 없음 (중복 방지 — claimNotificationSlot)
 *
 * 보안: Vercel Cron 호출만 허용 (`CRON_SECRET` 검증).
 */

export const dynamic = "force-dynamic";

interface UserRow {
  id: string;
  phone_number: string | null;
  notification_hour: number;
  notifications_started_at: string | null;
  plan_started_at?: string | null;
}

/**
 * 100일치 메시지를 한 번에 fetch해서 Map으로 캐싱.
 * 마이그레이션 미적용 또는 빈 테이블이면 fallback 코드 박힘 데이터 사용.
 */
async function loadMessageMap(): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  try {
    const { data, error } = await supabaseAdmin
      .from("notification_messages")
      .select("day_number, content");
    if (!error && data && data.length > 0) {
      for (const row of data) {
        if (typeof row.day_number === "number" && typeof row.content === "string") {
          map.set(row.day_number, row.content);
        }
      }
      return map;
    }
  } catch {
    // 테이블 미존재 등 — fallback 사용
  }
  for (const m of NOTIFICATION_MESSAGES) {
    map.set(m.day, m.content);
  }
  return map;
}

export async function GET(request: Request) {
  // Vercel Cron(Authorization 헤더) 또는 외부 cron-job.org(?key= 쿼리) 허용.
  // cron-job.org는 헤더 설정이 번거로워 쿼리 파라미터 인증도 지원.
  const expected = process.env.CRON_SECRET;
  if (expected) {
    const auth = request.headers.get("authorization");
    const keyParam = new URL(request.url).searchParams.get("key");
    if (auth !== `Bearer ${expected}` && keyParam !== expected) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
  }

  const templateId = process.env.SOLAPI_ALIMTALK_TEMPLATE_ID;
  if (!templateId) {
    return NextResponse.json({ error: "SOLAPI_ALIMTALK_TEMPLATE_ID 미설정" }, { status: 500 });
  }

  // KST 현재 시(0~23)
  const kstNow = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const currentHour = kstNow.getUTCHours();
  const today = kstNow.toISOString().slice(0, 10);

  // 발송 대상 조회 — 이 시각에 보내기로 한 유저들 (소프트 삭제 사용자 제외)
  const buildUserQuery = (withDeletedFilter: boolean, withPlanStarted: boolean) => {
    let qb = supabaseAdmin
      .from("users")
      .select(
        withPlanStarted
          ? "id, phone_number, notification_hour, notifications_started_at, plan_started_at"
          : "id, phone_number, notification_hour, notifications_started_at",
      )
      .eq("notification_hour", currentHour)
      .not("phone_number", "is", null)
      .not("notifications_started_at", "is", null);
    if (withDeletedFilter) qb = qb.is("deleted_at", null);
    return qb;
  };

  let { data: users, error } = await buildUserQuery(true, true);
  // plan_started_at / deleted_at 컬럼 미적용 환경 fallback
  if (error && (error.code === "42703" || /plan_started_at/.test(error.message))) {
    const r1 = await buildUserQuery(true, false);
    users = r1.data;
    error = r1.error;
  }
  if (error && (error.code === "42703" || /deleted_at/.test(error.message))) {
    const r2 = await buildUserQuery(false, false);
    users = r2.data;
    error = r2.error;
  }

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  // 100개 메시지 일괄 fetch + 캐싱 (N+1 회피)
  const messageMap = await loadMessageMap();

  let sent = 0;
  let failed = 0;
  let skipped = 0;
  let errored = 0;
  const errorSamples: string[] = [];

  for (const u of (users ?? []) as unknown as UserRow[]) {
    if (!u.phone_number || !u.notifications_started_at) {
      skipped++;
      continue;
    }

    // 경과 일수 — 결제일(plan_started_at) 기준이 원칙 (2026-08-26 고객 결정: 화면 차수와 통일).
    // plan_started_at 없는 유저(무료·백필 전)는 기존대로 등록일 기준.
    const start = new Date((u.plan_started_at ?? u.notifications_started_at) + "T00:00:00Z");
    const todayDate = new Date(today + "T00:00:00Z");
    const elapsedDays =
      Math.floor((todayDate.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)) + 1;

    if (elapsedDays < 1 || elapsedDays > 100) {
      skipped++;
      continue;
    }

    const content = messageMap.get(elapsedDays) ?? fallbackGetByDay(elapsedDays)?.content ?? null;
    if (!content) {
      skipped++;
      continue;
    }

    // 중복 발송 방지 — 이번 주기의 (user, day) 슬롯 선점
    const claim = await claimNotificationSlot(
      u.id,
      elapsedDays,
      u.plan_started_at ?? u.notifications_started_at,
    );
    if (claim.status === "duplicate") {
      skipped++;
      continue;
    }
    if (claim.status === "error") {
      // 테이블 없음/DB 장애 등은 묻지 말고 드러냄 — 조용한 전수 스킵 방지
      errored++;
      if (errorSamples.length < 3) errorSamples.push(claim.message);
      continue;
    }

    const result = await sendAlimtalk({
      to: u.phone_number.replace(/[^0-9]/g, ""),
      templateId,
      variables: {
        "#{day}": String(elapsedDays),
        "#{content}": content,
      },
    });

    if (result.ok) {
      sent++;
      await supabaseAdmin
        .from("notification_logs")
        .update({
          status: "sent",
          external_message_id: result.messageId ?? null,
          sent_at: new Date().toISOString(),
        })
        .eq("user_id", u.id)
        .eq("day_number", elapsedDays);
    } else {
      failed++;
      await supabaseAdmin
        .from("notification_logs")
        .update({
          status: "failed",
          error_message: result.error ?? "unknown",
        })
        .eq("user_id", u.id)
        .eq("day_number", elapsedDays);
    }
  }

  return NextResponse.json({
    hour: currentHour,
    candidates: users?.length ?? 0,
    sent,
    failed,
    skipped,
    errored,
    ...(errorSamples.length > 0 ? { errors: errorSamples } : {}),
  });
}
