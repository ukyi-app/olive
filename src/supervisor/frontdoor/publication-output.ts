// 낸 게시 후보 하나의 본문. 게시 도구(publication-tool.ts)가 이 칸으로 내고, 그 도구의 다시 묻기와 후보 내용 조회(candidates.ts)가 장부의 줄에서
// 같은 본문을 다시 짓는다. 장부는 본문 대신 지문만 둔다: 다시 지은 본문의 지문이 같을 때만 종류, 작업, 실행, 입력, 내용, 두 세대가 모두 그 후보의 것이다.
import { digestOf } from "../../contract/v1/index.ts";
import type { Ledger, Publication } from "../../ledger/index.ts";
import type { OutputAttempt } from "./outputs.ts";

const FRONT_DOOR = "front-door";
const ACTION = "publication_candidate";

// 입력이 끝났는지를 장부에 이 시각으로 물으면 만료는 빠지고 취소와 잊음만 남는다. 둘은 관리자가 거둔 것이고 만료는 원문을 두는 시간이 끝난 것이다.
export const WITHDRAWN_ONLY_AT = 1;

export type PublicationKind = "pull_request" | "pull_request_review";
export const publicationFields = <Kind extends PublicationKind = "pull_request">(runId: string, digest: string, owner: string, kind: Kind = "pull_request" as Kind) => ({ kind, candidate_digest: digest, run_id: runId, input_job_id: owner }) as const;

// 게시 줄 하나가 실제로 현관에 낸 그 후보이면 낸 본문이다. null은 낸 적 없거나 어긋난 줄, "unknown"은 장부를 읽지 못한 것이다.
export function issuedPublication(
  ledger: Pick<Ledger, "frontDoorSentOutput" | "frontDoorSentJob">,
  { frontJobId, candidateDigest }: Publication,
  runId: string,
  owner: string,
  kind: PublicationKind = "pull_request",
): OutputAttempt | null | "unknown" {
  const query = { recipient: FRONT_DOOR, jobId: frontJobId };
  const output = ledger.frontDoorSentOutput(query);
  const job = ledger.frontDoorSentJob(query);
  if (!output.known || !job.known) return "unknown";
  if (output.value === null || job.value === null || job.value.action !== ACTION) return null;
  const { stopGeneration, executionGeneration } = output.value;
  const body = { ...publicationFields(runId, candidateDigest, owner, kind), job_id: frontJobId, stop_generation: stopGeneration, execution_generation: executionGeneration };
  if (digestOf(body) !== job.value.requestDigest) return null;
  return { job: { job_id: frontJobId, action: ACTION, request_digest: job.value.requestDigest }, body, stopGeneration, executionGeneration };
}
