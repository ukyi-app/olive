// 세션 실행기의 세대 판단(D-50·D-51). 기동 때 감독에 붙기 전에 한 번 부른다(src/session/runtime.ts).
//
// 세대 표식은 init(src/main/agent-install.ts의 writeGeneration)이 파드가 (다시) 뜰 때마다 제어 전용 폴더에 새로 쓰는 64자 난수다.
// 표식이 바뀌었으면 파드 전체가 다시 떴고(init이 돌았다), 같으면 제어 컨테이너만 다시 떴다.
//
// 판단 차례:
// 1. 지금 세대에 받은 session_stop이 있으면 그 뒤의 전체 재시작이 아직 없었다 → restart(stop_unrestarted, 94).
// 2. 저장소의 규칙 확인이 없거나 다른 파드의 것이면 새 파드다 → 첫 표식을 적고 restart(rule_probe, 94).
// 3. 이 파드의 규칙 확인이 결과를 기다리면: 표식이 바뀌었으면 rule_present(첫 표식, 지금 표식, 이 세대의 시작 허가),
//    같으면 rule_missing(재시작 규칙이 없다)을 outbox에 넣는다.
// 4. 결과가 rule_missing이면 rule_missing을 돌려준다(부르는 쪽이 그 보고를 보내고 71로 끝난다).
// 5. 이 세대에 낸 인수가 없고 정지를 받고 아직 인수하지 않은 실행이 있으면 그 하나의 인수 영수증을 outbox에 넣는다.
//    모르는 실행의 session_stop도 같다(I7). 이 세대의 표식을 실은 규칙 확인이 아직 없으면 rule_present 하나를 같은 commit에 더한다:
//    정지 뒤의 94도 의도한 전체 재시작이고(1이 표식이 바뀐 것을 확인했다), 감독은 교체 때 인수의 새 표식을 실은 규칙 확인만 쓴다
//    (src/supervisor/dispatch/session-loop.ts의 choose). 새 파드의 첫 교체 세대는 3이 이미 그 확인을 냈으므로 더하지 않는다.
//    그다음 ready.
//
// 규칙 확인의 checked_at은 이 저장소가 낸 앞 확인들보다 늘 늦다(checkTime). 감독은 가장 늦은 시각을 둘이 나누면 고르지 않는다.
//
// 시작 허가: 세대 표식에서 이끌어 낸 UUID다(startPermitOf). 세대마다 다르고, 제어만 다시 떠도 같은 세대면 같다.
// 장부가 한 번만 쓰게 한다(start_permit_uses, 다른 인수의 같은 허가는 permit_used). 같은 세대의 rule_present와 인수는 같은 허가를 싣는다.
import { createHash, randomUUID } from "node:crypto";
import type { NewSessionEvent, SessionStore } from "./store.ts";

export type GenerationVerdict =
  | { readonly kind: "ready" }
  | { readonly kind: "restart"; readonly reason: "rule_probe" | "stop_unrestarted" }
  | { readonly kind: "rule_missing"; readonly reportId: string }
  // 기록을 적지 못했다. 부르는 쪽은 저장소 장애(83)로 끝난다.
  | { readonly kind: "unsaved"; readonly step: "rule_probe" | "rule_check" | "takeover" };

export interface GenerationInput {
  readonly marker: string;
  readonly podUid: string;
  readonly now: number;
  // 시험이 영수증·보고 ID를 고정하는 자리. 기본은 randomUUID다.
  readonly newId?: () => string;
}

// 장부·계약이 쓰는 표식의 digest: 표식 글자(64자 ASCII)의 SHA-256 16진수.
export const markerDigest = (marker: string): string => createHash("sha256").update(marker, "utf8").digest("hex");

// 세대의 시작 허가. 표식에 묶인 SHA-256에서 판 4·변형 10의 UUID 꼴로 만든다(계약의 uuid 꼴).
export function startPermitOf(marker: string): string {
  const hex = createHash("sha256").update(`olive-start-permit\n${marker}`, "utf8").digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

// 규칙 확인의 시각: 지금, 단 앞서 낸 확인보다 적어도 1ms 늦게(같은 밀리초의 기동이나 뒤로 간 시계에서도 순서가 갈리지 않게).
function checkTime(store: SessionStore, now: number): number {
  return Math.max(now, ...store.ruleChecks().map((check) => check.checkedAt + 1));
}

export async function settleGeneration(store: SessionStore, input: GenerationInput): Promise<GenerationVerdict> {
  const digest = markerDigest(input.marker);
  const newId = input.newId ?? randomUUID;
  if (store.runs().some((run) => run.stops.some((stop) => stop.marker_digest === digest))) return { kind: "restart", reason: "stop_unrestarted" };

  const rule = store.rule();
  if (rule === null || rule.pod_uid !== input.podUid) {
    const saved = await store.commit((doc) => ({ doc: { ...doc, rule: { pod_uid: input.podUid, first_marker_digest: digest, outcome: null, report_id: null } } }));
    return saved ? { kind: "restart", reason: "rule_probe" } : { kind: "unsaved", step: "rule_probe" };
  }

  if (rule.outcome === null) {
    const present = digest !== rule.first_marker_digest;
    const reportId = newId();
    const checkedAt = checkTime(store, input.now);
    const event: NewSessionEvent = {
      id: reportId,
      action: "report_rule_check",
      run_id: null,
      run_generation: 0,
      body: {
        report_id: reportId,
        outcome: present ? "rule_present" : "rule_missing",
        first_marker_digest: rule.first_marker_digest,
        restarted_marker_digest: present ? digest : null,
        start_permit_id: present ? startPermitOf(input.marker) : null,
        checked_at: checkedAt,
      },
    };
    const outcome = present ? "rule_present" : "rule_missing";
    const saved = await store.commit((doc) => ({ doc: { ...doc, rule: { ...rule, outcome, report_id: reportId } }, events: [event] }));
    if (!saved) return { kind: "unsaved", step: "rule_check" };
  }

  const settled = store.rule()!;
  if (settled.outcome === "rule_missing") return { kind: "rule_missing", reportId: settled.report_id! };

  if (!store.tookOverIn(digest)) {
    // 인수 대상은 정지를 받은 실행이다. 접수만 한 실행은 감독이 정지를 적은 뒤에 인수한다(장부가 session_stop 없는 인수를 쓰지 않는다).
    const target = store.runs().find((run) => run.takeover_receipt_id === null && run.stops.length > 0);
    if (target !== undefined) {
      const at = checkTime(store, input.now);
      const events: NewSessionEvent[] = [];
      // 1이 지금 세대의 정지를 막았으므로 정지를 받은 세대의 표식은 지금 표식과 다르다(rule_present의 조건).
      const stoppedIn = target.stops[0]!.marker_digest;
      if (!store.ruleChecks().some((check) => check.restarted === digest) && stoppedIn !== digest) {
        const reportId = newId();
        events.push({
          id: reportId,
          action: "report_rule_check",
          run_id: null,
          run_generation: 0,
          body: {
            report_id: reportId,
            outcome: "rule_present",
            first_marker_digest: stoppedIn,
            restarted_marker_digest: digest,
            start_permit_id: startPermitOf(input.marker),
            checked_at: at,
          },
        });
      }
      const receiptId = newId();
      events.push({
        id: receiptId,
        action: "receipt_session_takeover",
        run_id: target.run_id,
        run_generation: target.run_generation,
        body: {
          receipt_id: receiptId,
          previous_run_id: target.run_id,
          new_generation_marker_digest: digest,
          start_permit_id: startPermitOf(input.marker),
          taken_over_at: at,
        },
      });
      const saved = await store.commit((doc) => ({
        doc: {
          ...doc,
          runs: doc.runs.map((run) => (run.run_id === target.run_id ? { ...run, takeover_receipt_id: receiptId } : run)),
          takeovers: [...doc.takeovers, digest],
        },
        events,
      }));
      if (!saved) return { kind: "unsaved", step: "takeover" };
    }
  }
  return { kind: "ready" };
}
