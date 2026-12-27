// 모델이 쓴 글에 이 실행의 자격이 조각으로라도 있는지 보는 한 자리. 도구 없는 틀(ask.ts)은 이것을 부르지 않는다: 어느 단계의 어떤 까닭으로 끝낼지는 역할이 정한다.
import { withoutInvisible } from "../secret-scan/scan.ts";

const ECHO_CHARS = 16;

// 자격의 조각(16자)이 글에 있는가. 줄바꿈, 빈칸, 제어 글자, 보이지 않는 글자를 끼워 넣은 것도 잡는다: 결과에 실을 때 떼거나 빈칸으로 바꾸는 역할이 있다.
// 받은 글도 함께 본다: 보이지 않는 글자를 떼는 규칙이 색 이스케이프의 끝 글자로 조각의 첫 글자를 먹을 수 있다.
export function echoesCredential(texts: readonly string[], token: string): boolean {
  const joined = texts.join("");
  const forms = [joined, withoutInvisible(joined)].map((text) => text.replace(/[\s\p{Cc}]+/gu, ""));
  for (let at = 0; at + ECHO_CHARS <= token.length; at += 1) if (forms.some((text) => text.includes(token.slice(at, at + ECHO_CHARS)))) return true;
  return false;
}
