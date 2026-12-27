// 모델이 쓴 글에 이 실행의 자격이 조각으로라도 있는지 보는 한 자리. 도구 없는 틀(ask.ts)은 이것을 부르지 않는다: 어느 단계의 어떤 까닭으로 끝낼지는 역할이 정한다.
const ECHO_CHARS = 16;

// 자격의 조각(16자)이 글에 있는가. 줄바꿈이나 빈칸을 끼워 넣은 것도 잡는다.
export function echoesCredential(texts: readonly string[], token: string): boolean {
  const text = texts.join("").replace(/\s+/g, "");
  for (let at = 0; at + ECHO_CHARS <= token.length; at += 1) if (text.includes(token.slice(at, at + ECHO_CHARS))) return true;
  return false;
}
