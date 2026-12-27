# 작업자 도구의 잇기(`worker-tool-wiring.ts`)

작업자 도구 넷(`start_worker`·`worker_status`·`worker_result`·`cancel_worker`)의 처리기를 세션의 도구 호출(`dispatch/tool-calls.md`)에 잇는다. 판단은 `scheduler/tools.ts`, 장부와 보관소는 `tools-adapter.md`에 있고, 여기에는 문맥 채우기와 답 쥐기만 있다.

## 언제 잇나

세션 정책과 실제 현관이 있고, 진단 설정(`diagnosis-assign.md`)이 있고, 등록표에 활성 진단 실행기가 있을 때만이다. 하나라도 없으면 넷은 `unknown_tool`이고 기록·답 글은 대화만 할 때와 같다. 본체의 MCP 도구 목록은 이미지에 고정이고 본체는 감독의 설정을 모르므로, 꺼짐은 목록에서 빼는 대신 이 거절로 드러난다. 본체 지시(`src/body/config.ts`)가 그때 할 말을 적는다.

작성 부탁(`role: code_author`)은 위에 더해 작성 설정과 활성 작성 실행기가 있을 때만 받는다(`author-assign.md`). 처리기는 동기라 기준을 스스로 묻지 못한다: 이 조각이 기준을 읽은 뒤 처리기를 처음부터 다시 부르고, 그사이 정지되거나 세션이나 입력이 바뀌었으면 거기서 거절된다. 호출이 온 연결이 끊겼거나 감독의 끝 차례(`stop()`)가 시작됐으면 다시 부르지 않고 `unknown`이다: 실행기는 끊긴 호출을 이미 실패로 답했다.

공개 PR 리뷰의 부탁(`role: pr_review`에 `repository`와 `number`)는 입력의 원문을 현관에서 읽어 관리자가 말한 PR과 견준 뒤, PR의 고정 커밋을 같은 방법으로 묻고 같은 규칙으로 다시 부른다(`pull-assign.md`). 두 묻기가 기다림 하나를 나눠 쓴다. 기다리는 것은 그 호출의 약속 하나라 다른 접수, 배정 박자, 정지는 그대로 돈다.

이은 조립에서는 답 글에도 비밀 검사를 건다(`frontdoor/reply-tool.ts`의 `screen`). 남이 쓴 로그가 섞인 메모가 세션에 들어오기 때문이다. 지난 일 찾기(`memory/search-memory.md`)를 이은 조립도 같다. 봇이 막을 꼴의 검사(`frontdoor/public-check.ts`)는 잇든 안 잇든 늘 한다.

## 답 쥐기

`worker_result`는 결과가 아직이면(`result_not_ready`) 최대 50초(`RESULT_HOLD_MS`) 쥐고 1초마다 처리기를 처음부터 다시 부른다. 세션 실행기가 도구의 답을 기다리는 60초보다 짧아야 모델이 `timeout` 대신 `result_not_ready`를 본다. 값 틀과 영수증을 기다린 시간(`waitedMs`)은 이 50초에서 뺀다.

| 쥐는 동안 일어난 일 | 모델이 받는 답 |
|---|---|
| 결과가 나옴 | `ok` |
| 실행이 실패하거나 배정 기한을 넘기거나 모델이 거둠 | `result_check_failed` |
| 관리자가 그 말을 취소하거나 기한이 지남 | `result_expired` |
| 정지 | `stopped` |
| 세션이 바뀜 | `session_retired` |
| 감독의 끝 차례(`stop()`) | 그때의 답을 바로 |

결과 없이 끝난 것까지 다음 읽기에서 드러나므로 따로 알림을 받지 않는다. 한 번의 호출은 동기라 배정 박자와 겹치지 않는다.

**쥐는 동안 본체의 턴이 끝나지 않아 다른 말은 기다린다.** 감독은 그 말을 버리지 않고 턴이 끝난 뒤 넣는다. 그래서 시작 알림은 두 시간을 말한다: 보통은 `start_worker`의 `ok` 답에 실린 `usualMinutes`(프로그램 상한을 분으로 올린 값)이고, 길면 본체가 다시 묻는 횟수(`RESULT_ASK_MAX`)에 `RESULT_HOLD_MS`를 곱한 값이다(`src/body/config.ts`). 읽기와 공개 PR 리뷰는 배정된 뒤 더 묻는 횟수(`READING_ASK_MORE`, `PULL_ASK_MORE`)까지 더한다. 앞의 것에는 배정을 기다리는 시간이 들지 않는다.

## 붙어 있는 작업자

`start_worker`는 접수 전에 진단 실행기의 연결을 본다. 배정의 고르기와 같은 자격 판정(`roles/assign.ts`)과 같은 배정 정책으로 센다(`attachedWorkersOf`).

| 붙어 있는 진단 실행기 | 답 |
|---|---|
| 자격을 지나는 것이 하나라도 있음 | `ok`, `workers` 없음 |
| 정책 revision이 모두 다름 | `executor_policy_mismatch`로 거절하고 아무것도 적지 않는다. 다시 배포해야 풀린다 |
| 정책이 맞는 것은 있지만 프로필 revision이 다름 | `ok`, `workers: "profile_mismatch"`. 프로필을 올리는 중이면 맞는 실행기가 다시 붙어 풀린다 |
| 하나도 없음 | `ok`, `workers: "none_attached"` |

이미 받은 부탁을 다시 부르면 거절하지 않고 같은 줄을 돌려준다. 그때 아직 배정 전이고 정책이 모두 다르면 `workers: "policy_mismatch"`다.

`workers`를 받은 본체는 `worker_result`를 두 번 부른 뒤 `worker_status`를 보고, 단계가 `waiting_assignment`일 때만 거둔다. 그 사이 실행기가 붙어 맡았으면 이어서 묻는다(`src/body/config.ts`).

## 남는 한계

- **감독이 다시 뜨면 쥐던 답은 사라진다.** 복원이 세션 실행을 끊긴 것으로 옮겨 새 세션이 열리고, 앞 질문은 다시 들어가지 않는다. 관리자는 그 질문의 답을 받지 못한다.
- **정지 중에 도는 진단은 곧바로 끝나지 않는다.** 감독이 임대를 갱신하지 않아 실행기가 남은 임대(최대 30초) 뒤에 스스로 끝낸다.
