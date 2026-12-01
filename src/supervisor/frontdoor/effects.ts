// 현관 효과의 처리기: 검증된 효과를 장부의 묶음 연산 하나로 처리하고 그 기록으로 바로 답(job_status)의 결과를 만든다. link.ts의 효과
// 포트(FrontDoorEffects)의 장부 구현이다. 검증기가 쓰는 세대 권위 값의 장부 구현(ledgerAuthority)과 배정이 쓸 출처 이름(frontDoorOriginOf)도
// 여기 둔다. 조립(연결 만들기, 접수 문·장부 시계 잇기)은 이 파일 밖의 일이다.
//
// 가장 큰 함정: 처리기는 받은 효과 줄을 따로 적지 않는다. 기록·적용·확정은 장부의 묶음 연산(applyFrontDoorInput·applyFrontDoorCancel·
// applyFrontDoorMerge·applyFrontDoorForget·applyFrontDoorApproval·applyFrontDoorPublication·applyFrontDoorStopPrepare·applyFrontDoorStopCommit)
// 한 트랜잭션이라, 끝내지 못한 효과는 줄이 없고(현관의 job_lookup은 unknown) 같은 본문의 재전달이 처음처럼 처리한다. 기록과 확정을
// 따로 부르면 그 사이에 죽은 작업이 끝나지 않는 상태로 남는다.
// 함정: 지금 처리하는 효과는 입력·취소, 사실 넷(병합 관측·원문 잊기·승인 변화·게시 변화), 정지 준비·정지 확정이다. 나머지(풀기의
// 준비·확정)는 던져서 답하지 않는다: 결과를 지어내지 않는다. 정지에는 거절 결과가 없어, 장부가 재검사에서 거절하면 던진다(답 없음).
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
>;

// now는 장부 시계(Unix epoch 밀리초)다. 입력의 받은 시각과 원문 만료의 재검사, 잊기가 당기는 원문 만료가 이 값을 쓴다. 잊기가 당기는
// 시각은 장부가 이 값과 장부 시계 중 이른 쪽으로 닫으므로, 이 값이 늦어도 시작 전 검사를 지나가지 않는다.
export function ledgerEffects(ledger: EffectLedger, now: () => number): FrontDoorEffects {
  return {
    apply(effect: VerifiedEffect): JobStatus {
      const job = effect.job;
      if (job.action !== effect.action) throw new Error("effect_job_mismatch");
      let applied: FrontDoorApplied;
      if (effect.action === "input_submit") {
        const body = effect.body as InputSubmit;
        applied = ledger.applyFrontDoorInput({
          sender: FRONT_DOOR,
          jobId: job.job_id,
          requestDigest: job.request_digest,
          stopGeneration: body.stop_generation,
          source: body.source,
          // 원문 digest는 장부 입력에 칸이 없다. 본문 digest(request_digest)가 그 값까지 묶는다.
          sourceRef: { ref: body.source_ref.ref, expiresAt: body.source_ref.expires_at },
          now: now(),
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
      } else {
        throw new Error("effect_not_handled");
      }
      if (!applied.ok) throw new Error(applied.reason);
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
