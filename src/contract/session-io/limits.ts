// 세션 입출력 판의 이름과 한도. 판 이름(관리자 결정 D-262)은 이 상수 한 곳에 둔다(src/contract/session-io.md).
// 봉투의 시한·시계 오차·바이트 틀 상한은 v1과 같은 값을 쓴다: 같은 연결에서 v1 봉투와 섞여 오므로 받는 쪽 경계가 하나여야 한다.

export const CONTRACT = "olive-control/v3";

// 값 틀(src/transport/framing.ts의 0x02) 하나가 나르는 값 바이트의 받는 쪽 상한. 세 동작(session_input·tool_call·tool_result)의
// value_length 상한이고 바이트 틀도 이 값으로 자른다. 근거: 가장 큰 값은 세션에 넣는 입력 원문(B-F05 입력 자료)이고 그 상한이
// 65,536바이트다(v2 SOURCE_MAX_BYTES와 같음, 시험이 대조한다). 도구 인자의 답 글(B-F04 16,384바이트)과 도구 결과(v1 결과 16KiB)는
// 이 안에 든다. 바꾸면 받는 쪽 경계가 바뀌어 새 판이다.
export const VALUE_MAX_BYTES = 64 * 1024;
