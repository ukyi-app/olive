// 현관의 조회에 줄 값과 복원 4단계의 게시 원 요청을 장부의 현관 작업 기록(판 11)에서 읽는다. link.ts의 두 포트(FrontDoorAnswers,
// PublicationRequestOf)의 장부 구현이고, 쓰기는 하지 않는다.
//
// 가장 큰 함정: 모르는 것을 지어내지 않는다. 장부를 읽지 못했거나 기록이 없으면 unknown이고, 같은 job_id에 동작이나 request_digest가
// 다르게 기록돼 있어도 unknown이다(계약 "같은 ID에 다른 request_digest가 기록돼 있으면 confirmed로 답하지 않는다"). pending으로 답하지
// 않는 까닭: pending은 "그 작업을 받았다"는 뜻인데, 물은 본문(digest)은 받은 적이 없다.
import type { JobRef, JobStatus } from "../../contract/v2/index.ts";
import type { FrontDoorReceivedJob, Ledger } from "../../ledger/index.ts";
import type { FrontDoorAnswers, PublicationRequestOf } from "./link.ts";

// 계약의 당사자 이름. 작업은 (보낸 쪽, job_id)로 찾고, v2의 현관은 하나다.
const FRONT_DOOR = "front-door";

export type AnswerLedger = Pick<Ledger, "frontDoorJob" | "frontDoorSentJob" | "runEpoch">;

// 확정된 기록의 계약 결과 꼴. 풀기 준비의 prepared만 실행 세대를 싣는다(stop.ts의 확정 결과).
function resultOf(job: FrontDoorReceivedJob): unknown {
  return job.executionGeneration === null ? { outcome: job.outcome } : { outcome: job.outcome, execution_generation: job.executionGeneration };
}

export function jobStatusFrom(job: FrontDoorReceivedJob | null, asked: JobRef): JobStatus {
  if (job === null || job.action !== asked.action || job.requestDigest !== asked.request_digest) return { state: "unknown" };
  if (job.state === "pending") return { state: "pending" };
  if (job.state === "confirmed" && job.outcome !== null) return { state: "confirmed", result: resultOf(job) };
  return { state: "unknown" };
}

export function ledgerAnswers(ledger: AnswerLedger): FrontDoorAnswers {
  return {
    jobStatus(job) {
      const read = ledger.frontDoorJob({ sender: FRONT_DOOR, jobId: job.job_id });
      return read.known ? jobStatusFrom(read.value, job) : { state: "unknown" };
    },
    executionGeneration() {
      const read = ledger.runEpoch();
      return read.known ? read.value : undefined;
    },
  };
}

// 게시 연결의 작업 ID로 감독이 낸 게시 후보의 원 요청을 찾는다. 읽지 못했거나, 없거나, 게시 후보가 아니면 undefined(모름)다.
// 게시 연결의 작업 ID 꼴(REF)이 UUID보다 넓어 장부 읽기가 입력을 거절하면 던지고, 포트를 부르는 쪽이 모름으로 받는다.
export function ledgerPublicationRequests(ledger: AnswerLedger): PublicationRequestOf {
  return (frontJobId) => {
    const read = ledger.frontDoorSentJob({ recipient: FRONT_DOOR, jobId: frontJobId });
    if (!read.known || read.value === null || read.value.action !== "publication_candidate") return undefined;
    return { job_id: read.value.jobId, action: read.value.action, request_digest: read.value.requestDigest };
  };
}
