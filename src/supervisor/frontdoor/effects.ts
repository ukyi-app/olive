// 현관 효과의 처리기: 검증된 효과를 장부의 묶음 연산 하나로 처리하고 그 기록으로 바로 답(job_status)의 결과를 만든다. link.ts의 효과
// 포트(FrontDoorEffects)의 장부 구현이다. 검증기가 쓰는 세대 권위 값의 장부 구현(ledgerAuthority)과 배정이 쓸 출처 이름(frontDoorOriginOf)도
// 여기 둔다. 조립(연결 만들기, 접수 문·장부 시계 잇기)은 이 파일 밖의 일이다.
//
// 가장 큰 함정: 처리기는 받은 효과 줄을 따로 적지 않는다. 기록·적용·확정은 장부의 묶음 연산(applyFrontDoorInput·applyFrontDoorCancel·
// applyFrontDoorMerge·applyFrontDoorForget·applyFrontDoorApproval·applyFrontDoorPublication·applyFrontDoorStopPrepare·applyFrontDoorStopCommit·
// applyFrontDoorReleasePrepare·applyFrontDoorReleaseCommit) 한 트랜잭션이라, 끝내지 못한 효과는 줄이 없고(현관의 job_lookup은 unknown)
// 같은 본문의 재전달이 처음처럼 처리한다. 기록과 확정을 따로 부르면 그 사이에 죽은 작업이 끝나지 않는 상태로 남는다.
// 함정: 현관만 내는 효과 열을 모두 처리한다. 열 밖의 동작은 던져서 답하지 않는다: 결과를 지어내지 않는다. 정지에는 거절 결과가 없어,
// 장부가 재검사에서 거절하면 던진다(답 없음). 풀기의 재검사 걸림은 장부가 refused로 확정한다.
// 함정: 재시작 신호(restart)는 풀기 확정(released)을 이번에 적용했을 때만 낸다(D-221). 풀어도 접수는 새 복원 시도가 마쳐야 열리고
// 조립은 같은 프로세스에서 새 복원 시도를 하지 않으므로 다시 여는 길이 재시작이다. 정지 준비·정지 확정은 신호를 내지 않는다: 감독은
// 끝나지 않고 닫힌 채 계속 돈다. 정지 준비가 받아들인 접수 허가를 버려도 그 폐기를 치명 사유로 읽지 않는 래치의 예외는 조립이 맡고, 처리기는 그 근거(stopsApplied)만 낸다.
// 처리기는 끝내지 않고 신호만 붙잡는다: 끝내는 것은 조립이 그 신호를 읽어서 하고(D-217: 치명 기록 없는 종료 코드), 끝내기 전에 그
// 효과의 바로 답 봉투 쓰기가 끝나기를 기다린다. 처리기 안에서 끝내거나 답을 쓰기 전에 끝내면 현관이 released를 잃고, 그 결과를 확정하기
// 전에 정지 기록에 답하면 재시작한 감독이 같은 세대를 다시 정지로 적는다(계약 v2.md "재전달과 재대조"의 현관 쪽 순서).
// 함정: 사실은 감독이 모르는 대상을 가리켜도 recorded다(D-214, 장부가 대상 모름으로 적고 적용하지 않는다). 적용했는지는 장부의 사실
// 줄(disposition)에만 있고 답에는 없다. 감독이 카드·게시를 내기 전(출력 조각 전)에는 모든 병합·승인·게시 사실이 모르는 대상이라
// 아무것에도 적용되지 않는다.
import {
  type ApprovalChanged,
  type GenerationAuthorities,
  type GenerationAuthority,
  INPUT_SOURCES,
  type InputCancel,
  type InputSubmit,
  type JobStatus,
  type MergeObserved,
  type PublicationChanged,
  type ReleaseCommit,
  type SourceForgotten,
  type StopStep,
} from "../../contract/v2/index.ts";
import type { FrontDoorApplied, FrontDoorPrepared, Ledger } from "../../ledger/index.ts";
import type { Origin } from "../scheduler/queue.ts";
import { jobStatusFrom } from "./answers.ts";
import type { FrontDoorEffects, VerifiedEffect } from "./link.ts";

// 계약의 당사자 이름. 받은 효과는 (보낸 쪽, job_id)로 하나다.
const FRONT_DOOR = "front-door";

export type EffectLedger = Pick<
  Ledger,
  | "applyFrontDoorInput"
  | "applyFrontDoorCancel"
  | "applyFrontDoorMerge"
  | "applyFrontDoorForget"
  | "applyFrontDoorApproval"
  | "applyFrontDoorPublication"
  | "applyFrontDoorStopPrepare"
  | "applyFrontDoorStopCommit"
  | "applyFrontDoorReleasePrepare"
  | "applyFrontDoorReleaseCommit"
>;

// 처리기가 붙잡은 재시작의 까닭(D-217·D-221). cause는 조립이 종료 코드를 고르는 값이고, action·jobId는 그 효과를 가리키는 기록용 값이다.
// 풀기 확정을 이번 호출에서 적용했을 때만 낸다. 정지 준비·정지 확정, 재전달(이미 확정된 작업), refused, 장부의 거절은 아니다.
export interface FrontDoorRestart {
  cause: "frontdoor_release";
  action: "release_commit";
  jobId: string;
}

// 처리기 포트(link.ts의 FrontDoorEffects)에 조립이 읽는 두 값을 더한 것. restart()는 처음 붙잡은 신호를 계속 낸다(덮지 않는다).
// stopsApplied()는 이 처리기가 정지 준비(prepared)나 정지 확정(stopped)을 적용한 횟수다(재전달 existing·거절은 세지 않는다).
// 조립의 래치는 허가를 받아들인 뒤 이 수가 늘었는지로 "정지가 버린 접수 허가"를 치명 사유가 아닌 닫힘으로 읽는다(D-221).
export interface LedgerEffects extends FrontDoorEffects {
  restart(): FrontDoorRestart | null;
  stopsApplied(): number;
}

// 처리기가 알리는 기록. release_refused: 풀기 준비·확정을 이번에 refused로 확정했고 reason은 장부가 처음 걸린 조건이다(계약 결과는 refused 그대로).
export type EffectsNote = { readonly kind: "release_refused"; readonly action: "release_prepare" | "release_commit"; readonly reason: string };

// 이번 적용이 다시 열기 위한 재시작을 부르는지. 결과 이름까지 보아 refused나 다른 결과는 고르지 않는다.
function restartOf(action: string, outcome: string | null): FrontDoorRestart["cause"] | null {
  return action === "release_commit" && outcome === "released" ? "frontdoor_release" : null;
}

// 이번 적용이 접수 허가를 버리는 정지 쪽 적용인지. 결과 이름까지 본다(장부가 정지 준비는 prepared, 정지 확정은 stopped로만 확정한다).
function stopOf(action: string, outcome: string | null): boolean {
  return (action === "stop_prepare" && outcome === "prepared") || (action === "stop_commit" && outcome === "stopped");
}

// now는 장부 시계(Unix epoch 밀리초)다. 입력의 받은 시각과 원문 만료의 재검사, 잊기가 당기는 원문 만료가 이 값을 쓴다. 잊기가 당기는
// 시각은 장부가 이 값과 장부 시계 중 이른 쪽으로 닫으므로, 이 값이 늦어도 시작 전 검사를 지나가지 않는다.
// observe는 기록용이고 던져도 무시한다(답에 영향을 주지 않는다).
// testReplyMark는 시험 고정 답의 표식 배정(test-reply.ts의 testReplyMarks)이고 시험 허용인 조립만 넘긴다. 있으면 입력마다 그 출처로 부르고,
// 값이 있으면 장부의 입력 적용에 실어 같은 트랜잭션에 대기 표식을 남긴다(장부가 새 admin 입력의 queued일 때만 적는다). 던지면 그 효과에
// 답하지 않는다.
export function ledgerEffects(
  ledger: EffectLedger,
  now: () => number,
  observe?: (note: EffectsNote) => void,
  testReplyMark?: (source: string) => { replyJobId: string } | null,
): LedgerEffects {
  let restart: FrontDoorRestart | null = null;
  let stops = 0;
  return {
    restart: () => restart,
    stopsApplied: () => stops,
    apply(effect: VerifiedEffect): JobStatus {
      const job = effect.job;
      if (job.action !== effect.action) throw new Error("effect_job_mismatch");
      let applied: FrontDoorApplied;
      if (effect.action === "input_submit") {
        const body = effect.body as InputSubmit;
        const mark = testReplyMark?.(body.source) ?? null;
        applied = ledger.applyFrontDoorInput({
          sender: FRONT_DOOR,
          jobId: job.job_id,
          requestDigest: job.request_digest,
          stopGeneration: body.stop_generation,
          source: body.source,
          // 원문 digest는 입력 줄에 함께 적는다(판 16): 재시작 뒤 현관에 원문을 물어 받은 바이트를 대조하는 근거다.
          sourceRef: { ref: body.source_ref.ref, digest: body.source_ref.digest, expiresAt: body.source_ref.expires_at },
          now: now(),
          ...(mark !== null ? { testReplyMark: { replyJobId: mark.replyJobId } } : {}),
        });
      } else if (effect.action === "input_cancel") {
        const body = effect.body as InputCancel;
        applied = ledger.applyFrontDoorCancel({ sender: FRONT_DOOR, jobId: job.job_id, requestDigest: job.request_digest, inputJobId: body.input_job_id, now: now() });
      } else if (effect.action === "merge_observed") {
        const body = effect.body as MergeObserved;
        applied = ledger.applyFrontDoorMerge({
          sender: FRONT_DOOR,
          jobId: job.job_id,
          requestDigest: job.request_digest,
          publicationJobId: body.publication_job_id,
          mergeCommit: body.merge_commit,
          mergedAt: body.merged_at,
          now: now(),
        });
      } else if (effect.action === "source_forgotten") {
        const body = effect.body as SourceForgotten;
        applied = ledger.applyFrontDoorForget({ sender: FRONT_DOOR, jobId: job.job_id, requestDigest: job.request_digest, sourceRef: body.source_ref, now: now() });
      } else if (effect.action === "approval_changed") {
        const body = effect.body as ApprovalChanged;
        applied = ledger.applyFrontDoorApproval({
          sender: FRONT_DOOR,
          jobId: job.job_id,
          requestDigest: job.request_digest,
          stopGeneration: body.stop_generation,
          cardJobId: body.card_job_id,
          candidateDigest: body.candidate_digest,
          seq: body.seq,
          state: body.state,
          now: now(),
        });
      } else if (effect.action === "publication_changed") {
        const body = effect.body as PublicationChanged;
        applied = ledger.applyFrontDoorPublication({
          sender: FRONT_DOOR,
          jobId: job.job_id,
          requestDigest: job.request_digest,
          publicationJobId: body.publication_job_id,
          candidateDigest: body.candidate_digest,
          seq: body.seq,
          state: body.state,
          now: now(),
        });
      } else if (effect.action === "stop_prepare") {
        const body = effect.body as StopStep;
        applied = ledger.applyFrontDoorStopPrepare({ sender: FRONT_DOOR, jobId: job.job_id, requestDigest: job.request_digest, stopGeneration: body.stop_generation, now: now() });
      } else if (effect.action === "stop_commit") {
        const body = effect.body as StopStep;
        applied = ledger.applyFrontDoorStopCommit({ sender: FRONT_DOOR, jobId: job.job_id, requestDigest: job.request_digest, stopGeneration: body.stop_generation, now: now() });
      } else if (effect.action === "release_prepare") {
        const body = effect.body as StopStep;
        applied = ledger.applyFrontDoorReleasePrepare({ sender: FRONT_DOOR, jobId: job.job_id, requestDigest: job.request_digest, stopGeneration: body.stop_generation, now: now() });
      } else if (effect.action === "release_commit") {
        const body = effect.body as ReleaseCommit;
        applied = ledger.applyFrontDoorReleaseCommit({
          sender: FRONT_DOOR,
          jobId: job.job_id,
          requestDigest: job.request_digest,
          stopGeneration: body.stop_generation,
          executionGeneration: body.execution_generation,
          now: now(),
        });
      } else {
        throw new Error("effect_not_handled");
      }
      if (!applied.ok) throw new Error(applied.reason);
      const cause = applied.outcome === "applied" ? restartOf(applied.job.action, applied.job.outcome) : null;
      if (cause !== null && restart === null) restart = { cause, action: applied.job.action as FrontDoorRestart["action"], jobId: applied.job.jobId };
      if (applied.outcome === "applied" && stopOf(applied.job.action, applied.job.outcome)) stops += 1;
      if (applied.outcome === "applied" && applied.job.outcome === "refused" && (applied.job.action === "release_prepare" || applied.job.action === "release_commit")) {
        try {
          observe?.({ kind: "release_refused", action: applied.job.action, reason: applied.refusedBecause ?? "unknown" });
        } catch {
          // 기록 실패는 답에 영향을 주지 않는다.
        }
      }
      // conflict면 기록된 줄의 본문이 달라 unknown이다(같은 ID 다른 digest는 confirmed로 답하지 않는다).
      return jobStatusFrom(applied.job, job);
    },
  };
}

// 배정의 originOf. 계약의 출처 이름과 배정의 출처 종류는 같은 두 이름이고, 그 밖의 이름(시험 대역의 출처 등)은 모름이다.
export function frontDoorOriginOf(source: string): Origin | undefined {
  return (INPUT_SOURCES as readonly string[]).includes(source) ? (source as Origin) : undefined;
}

// 조립의 접수 문(runtime/boot.ts의 intake와 같은 꼴). stopGeneration은 복원이 고정한 정지 세대이고 모르면 null이다.
export interface IntakeGate {
  intakeOpen(): boolean;
  stopGeneration(): number | null;
}

export type AuthorityLedger = Pick<Ledger, "runEpoch" | "frontDoorPrepared">;

// 계약의 준비 칸 값: 정지 준비는 지금 세대보다 클 때, 풀기 준비는 지금 세대와 같을 때만 준비다(확정 규칙 prepared_newer·prepared_current가
// 종류를 이 비교로 가른다). 장부의 읽기도 장부의 정지 기록으로 같은 대조를 하지만, 접수 문의 지금 세대와도 맞춰 본다.
function preparedFor(slot: FrontDoorPrepared | null, current: number): number | null {
  if (slot === null) return null;
  if (slot.kind === "stop") return slot.stopGeneration > current ? slot.stopGeneration : null;
  return slot.stopGeneration === current ? slot.stopGeneration : null;
}

// link.ts의 authority 포트. 모르는 값은 { known: false }로 준다(지어내지 않는다). 준비는 장부의 준비 칸(frontDoorPrepared)이고, 그 칸을 읽지
// 못하면 정지 세대도 모름이다: null(준비 없음)로 지어내면 늦은 낮은 준비를 받거나 준비 없는 확정 검사가 칸을 모른 채 지난다.
// 접수 문이 던지면 닫힌 쪽(접수 닫힘, 정지 세대 모름)이다.
export function ledgerAuthority(ledger: AuthorityLedger, gate: IntakeGate): () => { intakeOpen: boolean; generations: GenerationAuthorities } {
  return () => {
    let intakeOpen = false;
    let stop: GenerationAuthority = { known: false };
    try {
      const generation = gate.stopGeneration();
      if (Number.isSafeInteger(generation) && (generation as number) >= 0) {
        const slot = ledger.frontDoorPrepared();
        if (slot.known) stop = { known: true, current: generation as number, prepared: preparedFor(slot.value, generation as number) };
      }
      intakeOpen = gate.intakeOpen() === true;
    } catch {
      intakeOpen = false;
      stop = { known: false };
    }
    const epoch = ledger.runEpoch();
    const execution: GenerationAuthority = epoch.known ? { known: true, current: epoch.value, prepared: null } : { known: false };
    return { intakeOpen, generations: { stop, execution } };
  };
}
