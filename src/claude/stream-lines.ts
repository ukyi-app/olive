// Claude Code의 stream-json 줄에서 답을 믿어도 되는지 보는 규칙. 도구 없는 틀, 진단, 작성이 함께 쓴다.
type Line = Readonly<Record<string, unknown>>;

export const isStated = (value: unknown): boolean => value !== undefined && value !== null;
// api_error로 시작하는 칸은 정상으로 끝난 실행에는 없거나 null이다. 답이 오기 전의 재시도는 여기에 남지 않는다.
const statesApiFailure = (result: Line): boolean => Object.entries(result).some(([key, value]) => key.startsWith("api_error") && isStated(value));

// 턴이 끝까지 간 result의 꼴. 이 꼴이 아니면 까닭의 이름을 몰라도 끝까지 간 것이 아니다. 칸이 빠진 것도 그렇다: 잰 판(version.ts)은 정상 끝에 늘 적는다.
// stop_reason은 정상인 이름이 역할마다 달라 부르는 쪽이 본다.
export const isCompleted = (result: Line): boolean => result.subtype === "success" && result.is_error === false && result.terminal_reason === "completed" && !statesApiFailure(result);
// 끝까지 가지 못한 result가 API의 실패인가. 아니면 중단이나 로컬 상한처럼 실행이 멈춘 것이다. API가 실패한 턴의 subtype도 success다.
export const failedByApi = (result: Line): boolean => result.subtype === "success" && (result.terminal_reason === "api_error" || statesApiFailure(result));

// API는 별칭 없는 이름에 날짜를 붙여 답하기도 한다.
export function sameModel(model: unknown, expected: string): boolean {
  if (model === expected) return true;
  return typeof model === "string" && model.startsWith(`${expected}-`) && /^\d{8}$/.test(model.slice(expected.length + 1));
}
