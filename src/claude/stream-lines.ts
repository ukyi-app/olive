// Claude Code의 stream-json 줄에서 답을 믿어도 되는지 보는 규칙. 도구 없는 틀, 진단, 작성이 함께 쓴다.
// result가 API의 실패를 적는 칸. 정상으로 끝난 실행에는 없거나 null이다. 답이 오기 전의 재시도는 여기에 남지 않는다.
const API_FAILURE = ["api_error_status", "api_error", "api_error_code"] as const;

export const isStated = (value: unknown): boolean => value !== undefined && value !== null;
export const statesApiFailure = (result: Readonly<Record<string, unknown>>): boolean => API_FAILURE.some((key) => isStated(result[key]));

// API는 별칭 없는 이름에 날짜를 붙여 답하기도 한다.
export function sameModel(model: unknown, expected: string): boolean {
  if (model === expected) return true;
  return typeof model === "string" && model.startsWith(`${expected}-`) && /^\d{8}$/.test(model.slice(expected.length + 1));
}
