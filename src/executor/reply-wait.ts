// 제어가 대리에게 보낸 끝내기·세기를 각각 기다리는 응답 상한과, 대리가 그 둘을 기다려 주는 집행 여유.
// 두 컨테이너가 이 한 곳에서 읽는다: 제어는 src/main/executor.ts의 timing.replyWaitMs(worker의 exitWaitMs, 원격의 replyWaitMs)와
// worker의 기본 exitWaitMs, 대리는 src/agent/agent.ts의 기본 exitWaitMs·enforceGraceMs.
// 함정: 대리는 제어의 설정을 받지 않는다. 제어의 replyWaitMs를 이 파일 밖에서 늘리면 대리가 제어의 끝내기·세기를 다 기다리지 않고
// lease_expired(76)로 먼저 끝나 그 실행이 모름으로 남는다(test/executor/runtime.test.ts의 "대리의 기본 집행 여유와 끝 기다림은 제품 설정의 응답 상한을 따른다"가 두 값을 견준다).
import { limits } from "../contract/v1/index.ts";

// 운영 숫자의 임시값(정지 유예 + 5초). 실측 뒤 바꾼다.
export const REPLY_WAIT_MS = limits.STOP_GRACE_MS + 5_000;
// 열린 실행의 min(기한, 임대 끝) 뒤로 대리가 제어에게 주는 여유: 끝내기·세기 상한 둘(각 REPLY_WAIT_MS)에 5초를 더한다.
export const AGENT_ENFORCE_GRACE_MS = 2 * REPLY_WAIT_MS + 5_000;
