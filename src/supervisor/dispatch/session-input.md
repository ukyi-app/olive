# 세션 입력 보내기 (`session-input.ts`)

지금 세션이 `running`이면 장부의 대기 입력 가운데 맨 앞의 한 건을 세션 입출력 판(`olive-control/v3` 후보, `src/contract/session-io.md`)의 `session_input`(서명 메타)과 값 틀(0x02, 원문)로 세션 실행기에 보내고, `receipt_input`을 받아 장부의 처리 위치에 반영한다. 받는 쪽의 판 고르기(`checkSessionIo`)도 여기에 있다. 시험은 `test/supervisor/dispatch/session-input.test.ts`(실제 임시 장부, 가짜 세션 실행기 연결, 가짜 시계)다.

**잇는 자리.** 판 고르기(`checkSessionIo`)는 연결 판단(`transport/connections.ts`)이 인사 뒤 세션 실행기 연결의 봉투에 부르고, 송신기(`createSessionInput`)는 조립(`runtime/boot.ts`)이 세션 정책과 실제 현관이 함께 있을 때만 하나 만든다(`runtime/boot.md` "세션 입출력 받기·보내기"). 이 밖의 호출처는 없다(같은 시험의 정적 사례가 지킨다). 실제 TLS 위의 한 바퀴는 `test/supervisor/dispatch/session-input-loopback.test.ts`다.

## 보낼지 정하기(`tick(policy)`)

1. **정책.** `null`(세션 대상 없음)이면 어떤 포트도 읽지 않고 `no_session_target`.
2. **문.** 정지 세대를 모르면 `stop_generation_unknown`, 접수가 닫혔으면(정지 포함) `intake_closed`.
3. **지금 세션.** 장부 `liveSession()`이 `null`이면 `no_live_session`(`session_stop`을 적은 실행 포함). 그 실행이 `running`이 아니면 `run_not_running`(접수만 된 `preparing`), 지정 실행기가 정책의 실행기가 아니면 `other_executor`. 봉투의 `run_id`와 머리 `run_generation`은 이 실행 줄의 것이다.
4. **연결.** 서버의 `recognized(실행기)`가 없으면 `not_linked`.
5. **한 번에 한 건.** 같은 실행에 답을 기다리는 전달이 있고, 같은 연결이고, 보낸 뒤 `INPUT_RECEIPT_WAIT_MS`(메타 수명 30,000 + 전달 상한 + 시계 차이) 안이면 `awaiting_receipt`. 연결이 바뀌었거나 그 시간이 지났으면 새 전달을 보낸다.
6. **입력.** 장부 `queueView()`의 처리 위치 뒤 대기 입력(취소·만료 뺌) 맨 앞 하나. 없으면 `no_pending_input`. 그 입력이 이 감독에서 다시 보내지 않는 거절을 받았으면 `refused_hold`(뒤 입력으로 건너뛰지 않는다: 처리 위치는 최댓값이라 건너뛰면 앞 입력을 처리한 것으로 적는다). 그 입력이 같은 실행·같은 연결에서 `busy`를 받고 쉬는 중이면 `session_busy`(아래 "busy 뒤의 쉼"). 현관 원문 근거(`frontDoorInputSource`)가 없으면 `no_source`.
7. **원문.** 원문 요청기(`frontdoor/sources.ts`)로 읽고(`await` 하나), 길이(1~65,536)와 SHA-256이 장부의 원문 digest와 같을 때만 쓴다(`value_mismatch`).
8. **다시 보기.** `await` 뒤에 정지 세대·접수·지금 세션·실행 상태·끝낼 세션인지·연결을 다시 본다. 끝낼 세션은 넣은 말을 하나라도 잊었거나(`input_forgotten`) 가장 이른 만료가 가까운(`input_expiring`) 세션이고, 읽지 못하면 `session_source_unknown`이다. 세션 박자와 같은 판단(`session-source.ts`)이다: 넣으면 다음 박자가 그 턴을 끊는다. 보내지 않은 말은 대기열에 남아 새 세션이 받는다. 쓰기 직전의 `lastCheck`도 같은 함수이고, `finalCheck`는 시계로 봉투 시한과 입력 만료의 여유(전달 상한 + 시계 차이)를 본다.
9. **보내기.** 메타 틀 다음에 값 틀을 같은 연결로 넘긴다. 메타의 `expires_at`은 장부의 원문 만료다. 메타를 넘긴 순간부터 답을 기다리는 전달이다. 값 틀을 넘기지 못하면 `value_not_sent`이고 실행기가 `value_missing`으로 답한다.

## 영수증(`onReceipt(connection, verified)`)

| 영수증 | 장부 | 다음 |
|---|---|---|
| `inserted` | `setProcessedSeq(그 전달의 세션, 그 입력의 순번)` | ack. 다음 tick이 다음 입력을 보낸다. 같은 입력을 다시 보낸 전달이 있으면 그 답을 기다리지 않는다 |
| `busy` | 쓰지 않음 | ack. 쉰 뒤 같은 입력을 새 `input_id`로 보낸다(아래 "busy 뒤의 쉼") |
| `value_missing`·`value_mismatch` | 쓰지 않음 | ack. 다음 tick이 같은 입력을 새 `input_id`로 보낸다 |
| `expired`·`stopping`·`withdrawn` | 쓰지 않음 | ack. 이 감독은 그 (실행, 입력)을 다시 보내지 않는다 |
| 모르는 `input_id`(다시 뜨기 전에 보냈거나, 영수증을 이미 반영한 전달) | 쓰지 않음 | ack만. 반영하지 않은 입력은 다음 tick이 장부에서 다시 골라 보낸다 |
| 전달과 다른 `run_id`·실행기 | 쓰지 않음 | ack 없음 |

장부에 쓰지 못하면(`ledger_refused`) ack하지 않는다. 실행기가 같은 영수증을 다시 보내고 그때 다시 적는다. ack는 v1 `ack`(`ids` = 그 `receipt_id`)이고 영수증이 온 연결로 보낸다.

전달의 기억은 영수증을 반영할 때 지운다(`inserted`면 같은 입력의 다른 전달도). 답이 오지 않은 전달은 늦은 영수증을 반영하려고 남긴다.

## busy 뒤의 쉼

세션은 턴이 도는 동안 `busy`로 답한다. 그때마다 바로 다시 보내면 한 번에 현관의 원문 읽기, 세션 실행기의 상태 읽기, 영수증 저장이 한 번씩 든다. 그래서 앞 전달을 보낸 때부터 `BUSY_REST_FIRST_MS`를 쉬고, 거절마다 두 배로 늘려 `BUSY_REST_MAX_MS`에서 멈춘다. 쉼이 끝난 다음 tick이 보낸다.

- **상한이 짧은 이유:** 턴이 끝났다는 신호가 감독에 오지 않는다(`report_hook_event`를 내는 세션 실행기 코드가 없다). 그래서 상한에 tick 하나를 더한 만큼이, 턴이 끝난 뒤 기다리던 입력이 다시 나가기까지의 가장 긴 시간이다. 신호가 생기면 거기서 쉼을 끝낸다.
- **쉼은 (실행, 입력, 연결) 하나의 것이다.** 앞 입력이 취소·만료로 빠졌거나, 세션이 바뀌었거나, 다시 붙었거나, 감독이 다시 떴으면 쉬지 않고 바로 보낸다.
- **쉬는 동안에도 문과 장부를 먼저 본다.** 정지, 접수 닫힘, 취소, 만료가 쉼보다 앞이라 쉼이 끝났다고 나가는 입력은 없다. 만료가 가까운 입력은 쉬는 사이에 만료될 수 있다.

## 영수증 지켜보기(`watchReceipt(runId, inputJobId, done)`)

도구 호출 모듈이 영수증보다 먼저 온 답 호출을 붙잡아 두는 데 쓴다(`tool-calls.md` "영수증보다 먼저 온 호출"). 그 실행에 그 입력을 보냈고 영수증을 반영하지 않은 전달이 있으면 그만 기다리는 함수를, 없으면 `null`을 낸다. 영수증을 반영하면(`inserted`는 장부에 적은 뒤, 거절은 바로) `done`을 한 번 부른다. 장부에 쓰지 못한 영수증은 반영이 아니다. 기다림 한도가 지나 새로 보냈거나 연결이 바뀐 뒤에도 앞 전달의 영수증을 기다린다. 장부를 읽거나 쓰지 않는다.

## 원문

- 원문은 값 틀로만 간다. 메타 봉투·결과·기록(`observe`)·예외 메시지에 없다. 시험은 메타 틀 바이트, 결과, 기록, `console` 출력에서 원문·hex·base64·base64url 정확 일치가 0건인지 본다.
- 넘긴 값 틀과 빌린 원문은 서버의 `settled`에서, 넘기지 못한 모든 길에서는 그 자리에서 0으로 채운다.
- 장부에 쓰는 것은 처리 위치(순번) 하나다. 이 판의 지시·영수증은 장부에 적지 않는다(`instructions.action`의 CHECK는 v1 지시 여섯뿐이다).

## 판 고르기(`checkSessionIo`)

봉투 머리의 `contract`로 고른다. v1이면 `{ kind: "v1" }`(기존 v1 경로로), 이 판이면 연결의 주체가 세션 실행기일 때만 `verifySessionEnvelope`로 검증하고 봉투의 `sender`가 연결의 주체와 같아야 한다. 다른 주체의 연결이면 서명·nonce에 닿지 않고 `not_session_executor`, 모르는 판이면 `unknown_contract`다.

## 남는 한계

- **다시 뜬 감독은 같은 입력을 한 번 더 보낼 수 있다.** 전달 기억(`input_id` → 입력)은 메모리에만 있고 `receipt_input`에 입력 ID가 없다. 넣은 뒤 영수증을 반영하기 전에 감독이 다시 뜨면 같은 `input_job_id`의 새 전달이 간다. 세션 실행기가 이미 넣은 `input_job_id`를 다시 넣지 않고 `inserted`로 답해야 중복 주입이 없다.
- **답이 늦게 오면 같은 입력의 전달이 둘일 수 있다.** 기다림 한도가 지난 뒤 보낸 새 전달과 늦은 앞 전달의 영수증이 함께 올 수 있다. 처리 위치는 최댓값이라 장부는 같지만, 주입의 중복은 위와 같이 실행기가 막는다.
- **원문 근거가 없는 입력(현관 밖 접수, 판 16 전 입력)은 맨 앞에서 멈춘다**(`no_source`). 건너뛰는 길은 장부의 새 쓰기가 필요하다.
- **다시 보내지 않는 거절은 이 프로세스에서만 기억한다.** 다시 뜬 감독은 장부가 그 입력을 취소·만료로 거를 때까지 한 번 더 보낼 수 있다.

## 세션 실행기에 넘길 계약

감독은 아래를 기대한다. 세션 실행기(SE5)가 지키지 않으면 같은 입력이 세션에 두 번 들어가거나 모델의 도구 호출이 끝나지 않는다.

- **같은 `input_job_id`는 한 번만 넣는다.** 이미 넣은 `input_job_id`의 새 전달(다른 `input_id`)이 오면 다시 넣지 않고 그 전달에 `inserted`로 답한다. 감독은 다시 뜨거나, 연결이 바뀌거나, `INPUT_RECEIPT_WAIT_MS` 안에 답이 없으면 같은 입력을 새 `input_id`로 다시 보낸다(위 "남는 한계" 첫 둘).
- **영수증은 ack까지 같은 `receipt_id`로 다시 보낸다.** 감독은 장부에 처리 위치를 적은 뒤에만 v1 `ack`(`ids` = 그 `receipt_id`)를 보낸다. 모르는 `input_id`의 영수증에도 ack는 오고 반영은 없다.
- **`tool_call`의 답은 같은 연결의 `tool_result`다**(`dispatch/tool-calls.md`). 감독은 메타 뒤 같은 연결로 온 값 틀과 짝지어 처리하고, 거절도 결과 JSON(`{ outcome: "refused", tool, reason, field }`)으로 답한다. 메타 시한 안에 값 틀이 오지 않은 호출에는 답하지 않는다. 실행기는 `call_id`마다 답 기다림의 한도를 두고, 지나면 연결이 끊긴 때와 같이 모델에게 "unavailable"을 돌려준다. 같은 `call_id`를 다른 연결로 다시 보내지 않는다.
- **이 판의 봉투는 인사 뒤에만 보낸다.** 인사 전에 보낸 이 판의 봉투는 그 연결을 닫는다(`out_of_order`).

## 뒤 조각이 할 일

- **철회.** 입력이 취소·잊힘으로 장부에서 빠지면 답을 기다리는 전달에 `session_input_withdraw`를 보낸다(지금은 보내지 않는다).
- **서버를 새로 만들면 송신기도 새로 만든다**(연결 번호를 다시 쓴다). 지금 조립은 서버를 프로세스에 하나만 만든다.
