// 읽기 부탁의 꼴: 닫힌 질문 하나와 원문 묶음 하나. 표는 role.md에 있다.
// 글을 받는 칸을 더하지 않는다: 부탁의 글이 있으면 모델에게 남의 글과 관리자의 글이 섞여 가고, 남의 글이 부탁인 척할 자리가 생긴다.
import { VALUE_FRAME_MAX_BYTES } from "../transport/framing.ts";
import { type Batch, type BatchReason, readBatch } from "./batch.ts";
import { decodeJson, fieldsOf, oneOf, type Rejected, settle, type ShapeReason } from "./strict.ts";

export const REQUEST_FORMAT = "olive-reader-request/v1";
export const QUESTIONS = ["summary", "problems"] as const;
export type Question = (typeof QUESTIONS)[number];
// 부탁을 역할 프로그램까지 나르는 값 틀의 상한이다. 묶음의 상한과 같은 크기라, 상한까지 찬 묶음은 부탁의 나머지 칸만큼 넘친다.
export const REQUEST_MAX_BYTES = VALUE_FRAME_MAX_BYTES;

export interface ReaderRequest {
  readonly question: Question;
  readonly batch: Batch;
}
// batch_로 시작하는 것은 묶음의 까닭이고 나머지는 부탁의 까닭이다.
export type RequestReason = ShapeReason | "question_unknown" | `batch_${BatchReason}`;

export function readRequest(bytes: Uint8Array): ({ readonly ok: true } & ReaderRequest) | Rejected<RequestReason> {
  return settle((refuse: (reason: RequestReason) => never) => {
    const fields = fieldsOf(decodeJson(bytes, REQUEST_MAX_BYTES), ["format", "question", "batch"]);
    oneOf(fields.format, [REQUEST_FORMAT]);
    const question = QUESTIONS.find((known) => known === fields.question) ?? refuse("question_unknown");
    // 묶음의 해석기는 바이트를 받는다. 중복 키와 숫자의 표기는 위의 해석에서 이미 보았다.
    const read = readBatch(new TextEncoder().encode(JSON.stringify(fields.batch)));
    return read.ok ? { question, batch: read.batch } : refuse(`batch_${read.reason}`);
  });
}

// 부탁의 바이트. 상한을 넘으면 null이다: 묶음을 더 작게 다시 모아야 한다.
export function requestBytes({ question, batch }: ReaderRequest): Uint8Array | null {
  const bytes = new TextEncoder().encode(JSON.stringify({ format: REQUEST_FORMAT, question, batch }));
  return bytes.length > REQUEST_MAX_BYTES ? null : bytes;
}
