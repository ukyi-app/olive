// 봉투의 머리. 칸과 서명 규칙은 v1(src/contract/v1/header.ts)과 같고 contract 값과 동작 목록만 이 판의 것이다.
import { type RejectReason } from "../v1/index.ts";
import { CONTRACT } from "./limits.ts";
import { int, literal, object, pattern, sha256, time, uuid } from "./schema.ts";

// 이름 칸은 ASCII만 받는다(v1과 같은 꼴). 주체의 종류는 v1의 parsePrincipal로 가른다.
const PRINCIPAL = /^(supervisor|front-door|executor\/[a-z_]+\/[a-z0-9][a-z0-9-]{0,62}\/[a-z0-9][a-z0-9-]{0,62})$/;

export const parseHeader = object({
  contract: literal(CONTRACT),
  sender: pattern(PRINCIPAL),
  recipient: pattern(PRINCIPAL),
  action: pattern(/^[a-z_]{1,40}$/),
  request_id: uuid,
  stop_generation: int(0),
  run_generation: int(0),
  body_digest: sha256,
  issued_at: time,
  expires_at: time,
  nonce: pattern(/^[0-9a-f]{32}$/),
});
export type Header = ReturnType<typeof parseHeader>;
export const HEADER_FIELDS = parseHeader.fields;

export interface BodyContext {
  header: Header;
}

export class BodyReject extends Error {
  constructor(readonly reason: RejectReason) {
    super(reason);
  }
}
