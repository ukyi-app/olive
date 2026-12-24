// 관측 중계의 주소. 이름이 아니라 주소로 받는다: 진단 파드는 DNS 없이 뜨고, 중계는 자기 주소와 다른 Host를 거절한다.
import { isIP } from "node:net";

export const RELAY_ENV = "OLIVE_OBSERVATION_URL";
export const QUESTION_MAX_BYTES = 16_384;

// http://<IP>:<포트> 하나만 받는다. 아니면 null.
export function relayUrlFrom(value: string | undefined): string | null {
  if (value === undefined || !URL.canParse(value)) return null;
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  // 파서가 고쳐 읽은 값(공백, 생략한 포트, 십진수 주소)을 받아들이면 Host가 중계의 것과 달라진다.
  return url.protocol === "http:" && isIP(host) !== 0 && url.port !== "" && value === `http://${url.host}` ? value : null;
}
