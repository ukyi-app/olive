// 작성 역할 프로그램의 환경에서 읽는 스위치 둘. 없거나 빈 글이면 꺼진 것이고, 그때 Claude Code에 넘기는 것과 결과는 스위치가 없을 때와 바이트까지 같다.
// 틀린 값을 꺼진 것으로 읽지 않는다: 멈추게 해 두었다고 믿는 실행이 멈추지 않는다.
export const STOP_TOKENS_ENV = "OLIVE_AUTHOR_STOP_TOKENS";
export const GIT_NOTES_ENV = "OLIVE_AUTHOR_GIT_NOTES";

export interface AuthorSwitches {
  // 흐름에서 센 입력이 이 수를 넘으면 멈춘다. null이면 멈추지 않는다.
  readonly stopTokens: number | null;
  // Claude Code가 붙이는 git 안내와 커밋 표시 안내를 두는가.
  readonly gitNotes: boolean;
}

const COUNT = /^[1-9][0-9]*$/;

export function switchesFrom(env: Readonly<Record<string, string | undefined>>): { readonly ok: true; readonly switches: AuthorSwitches } | { readonly ok: false; readonly name: string } {
  const stop = env[STOP_TOKENS_ENV] ?? "";
  if (stop !== "" && !(COUNT.test(stop) && Number.isSafeInteger(Number(stop)))) return { ok: false, name: STOP_TOKENS_ENV };
  const notes = env[GIT_NOTES_ENV] ?? "";
  if (notes !== "" && notes !== "on" && notes !== "off") return { ok: false, name: GIT_NOTES_ENV };
  return { ok: true, switches: { stopTokens: stop === "" ? null : Number(stop), gitNotes: notes !== "off" } };
}
