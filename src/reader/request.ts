// 읽기 부탁의 꼴: 닫힌 질문 하나와 읽을 PR이나 이슈 하나. 표는 role.md에 있다.
// 글이나 주소를 받는 칸을 더하지 않는다: 글이 있으면 모델에게 남의 글과 관리자의 글이 섞여 가고, 주소가 있으면 남의 글이 고른 곳을 읽게 된다.
import type { Target } from "./collect.ts";
import { decodeJson, fieldsOf, oneOf, positive, type Rejected, settle, type ShapeReason } from "./strict.ts";
import { READ_TARGET_NAMES, READ_TARGETS, type ReadTargetName } from "./targets.ts";

export const REQUEST_FORMAT = "olive-reader-request/v2";
export const QUESTIONS = ["summary", "problems"] as const;
export type Question = (typeof QUESTIONS)[number];
export const TARGET_KINDS = ["pull_request", "issue"] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];
// 닫힌 이름과 번호뿐이라 가장 긴 부탁도 이보다 훨씬 짧다.
export const REQUEST_MAX_BYTES = 1_024;

export interface ReaderRequest {
  readonly question: Question;
  readonly target: { readonly kind: TargetKind; readonly repository: ReadTargetName; readonly number: number };
}
export type RequestReason = ShapeReason | "question_unknown" | "repository_unknown";

// target은 수집기에 줄 대상이다. 저장소의 전체 이름과 숫자 ID는 부탁이 아니라 표에서 온다.
export function readRequest(bytes: Uint8Array): { readonly ok: true; readonly question: Question; readonly target: Target } | Rejected<RequestReason> {
  return settle((refuse: (reason: RequestReason) => never) => {
    const fields = fieldsOf(decodeJson(bytes, REQUEST_MAX_BYTES), ["format", "question", "target"]);
    oneOf(fields.format, [REQUEST_FORMAT]);
    const question = QUESTIONS.find((known) => known === fields.question) ?? refuse("question_unknown");
    const target = fieldsOf(fields.target, ["kind", "repository", "number"]);
    const kind = oneOf(target.kind, TARGET_KINDS);
    const { repository, id } = READ_TARGETS[READ_TARGET_NAMES.find((name) => name === target.repository) ?? refuse("repository_unknown")];
    return { question, target: { kind, repository, repository_id: id, number: positive(target.number) } };
  });
}

// 부탁의 바이트. readRequest가 읽지 못할 부탁은 짓지 않고 null이다.
export function requestBytes({ question, target: { kind, repository, number } }: ReaderRequest): Uint8Array | null {
  const bytes = new TextEncoder().encode(JSON.stringify({ format: REQUEST_FORMAT, question, target: { kind, repository, number } }));
  return readRequest(bytes).ok ? bytes : null;
}
