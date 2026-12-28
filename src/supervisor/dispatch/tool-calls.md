# 세션 실행기의 도구 호출(`tool-calls.ts`)

세션 실행기가 모델의 도구 호출을 감독에 나르는 `tool_call`(서명 메타)과 값 틀(0x02, 모델 인자의 JSON 바이트)을 짝짓고, 도구 이름의 처리기에 넘긴 뒤 그 답을 `tool_result`(서명 메타)와 값 틀로 **같은 연결에** 돌려준다. 계약은 `src/contract/session-io.md`, 조립 조건은 `runtime/boot.md` "세션 입출력 받기·보내기"다. 처리기는 `request_reply`(`runtime/reply-tool-wiring.ts`)와, 진단을 켠 조립에서만 작업자 도구 넷(`runtime/worker-tool-wiring.md`)이다.

```ts
createToolCalls(ports: ToolCallPorts): ToolCalls
ToolCalls = { onCall(connection, verified); onValue(connection, value); unheard(): readonly string[]; unfinished(now): boolean; stop(): Promise<void> }
ToolHandler = (facts: ToolCallFacts, args: unknown, waitedMs: number, connected: () => boolean) => Promise<unknown>   // 결과 JSON. 던지면 unknown. waitedMs는 메타를 받은 때부터 처리기 앞까지 쓴 시간(값 틀과 영수증을 기다린 시간), connected는 그 호출이 온 연결이 지금도 인정되는가
ToolCallFacts = { runId, session: { id, generation }, inputJobId: string | null, callId, receivedAt }   // receivedAt은 감독이 메타를 받은 때. 그때 시계를 읽지 못했으면 봉투의 issued_at
```

## 받기 → 처리 → 답

1. **메타.** 서버의 `session_io` 가운데 `tool_call`을 조립이 `onCall`로 넘긴다. 판·방향·주체·서명·시한·`run_id`·세대·nonce는 연결 판단이 이미 검증했다(`transport/connections.ts`, `checkSessionIo`). 검증에 진 봉투는 여기 오지 않는다(연결 판단이 그 연결을 닫는다). 값을 기다리는 호출은 연결마다 `PENDING_CALLS_MAX`(8)까지이고, 넘으면 값을 기다리지 않고 `too_many_calls`로 답한다. 같은 연결·같은 `call_id`의 메타가 기다리거나 처리하는 중에 다시 오면 받지 않는다(`duplicate`).
2. **값.** 서버가 값 틀을 받은 차례대로(앞 봉투의 판단과 전달이 끝난 뒤) `onValue`로 넘긴다(`transport/server.md` "세션 대상 연결"). 같은 연결·같은 식별자의 기다리는 메타가 없으면 0으로 채워 버린다(답 없음). 메타 봉투의 시한(정각 포함)이 지났으면 `value_missing`, `checkValue`에 지면 `value_mismatch`, UTF-8 JSON이 아니면 `malformed_argument`다. 시한이 지나도록 값이 오지 않은 메타는 다음 `onCall`에서 답 없이 거둔다(실행기는 같은 시한으로 안다).
3. **처리.** 처리기 표에 없는 이름은 `unknown_tool`이다. 장부의 지금 세션(`liveSession`)이 모르면 `unknown`, 없거나 그 실행이 호출의 `run_id`가 아니면 `session_retired`(끝난 실행, 바뀐 세션)이고 처리기를 부르지 않는다. 지나면 세션·세대를 장부에서 채운 문맥으로 처리기를 부른다. 호출이 실은 `input_job_id`의 영수증을 아직 받지 못했으면 그 앞에서 기다린다(아래 "영수증보다 먼저 온 호출").
4. **답.** 결과 JSON을 `tool_result`(`call_id`, `run_id`, `value_digest`, `value_length`, 머리의 `run_generation`은 호출의 것, `stop_generation`은 지금 접수 문의 것)로 봉하고 메타 → 값 두 틀을 그 연결에 쓴다. 쓰기 직전(`lastCheck`)에 정지 세대가 같고 그 주체가 지금도 그 연결로 인정되는지 다시 본다. 다르면 싣지 않는다(`connection_changed` 등, 다른 연결로 옮기지 않는다).

## 영수증보다 먼저 온 호출

세션 실행기는 입력을 본체에 넣은 뒤에 `receipt_input`을 내므로, 모델의 답 호출이 그 영수증보다 먼저 닿을 수 있다(본체에 넣지 않고 실행기가 글로 답하는 입력은 영수증이 먼저다). 그때 바로 처리하면 장부의 처리 위치가 아직 앞 입력이라 `not_own_input`으로 거절되고 답을 잃는다.

- **기다리는 때:** 세션 입력 송신기가 그 실행에 그 입력을 보냈고 영수증을 아직 반영하지 않았을 때만이다(`watchReceipt`, `session-input.md`). 보내지 않은 입력, 다른 실행의 입력, 이미 지나간 입력은 기다리지 않고 바로 처리기가 거절한다.
- **끝나는 때:** 영수증을 반영했을 때(`inserted`·`refused` 모두), 상한 **30초**(`RECEIPT_WAIT_MS`), 끝 차례. 기록은 `receipt_wait`(`received`·`lapsed`·`stopped`)다.
- **판단은 처리기가 한다.** 기다림은 답을 허락하지 않는다. 끝나면 지금 세션을 다시 읽고 처리기가 처음부터 본다(정지, 세션, 처리 위치, 입력의 취소·만료). 영수증이 거절이거나 상한이 지나면 처리 위치가 그대로라 모델은 `{ outcome: "refused", tool, reason: "not_own_input", field: null }`을 받고, 그 답은 나중에도 나가지 않는다.
- **거절이면 다시 보낸 전달을 기다리지 않는다.** 넣지 않은 입력을 가리킨 호출의 답이, 그 입력이 다시 들어간 뒤 그 입력의 답으로 나가 겹치지 않게 한다.
- **연결이 바뀌면 처리기를 부르지 않는다.** 실행기는 끊긴 연결의 호출을 이미 `supervisor_unavailable`로 답했다.

## 거절의 꼴

계약에 거절 답의 꼴이 없어(`tool_result`의 값은 "모델에게 줄 결과의 JSON") 거절도 결과 JSON이다. 처리기의 답과 같은 꼴을 쓴다(`frontdoor/reply-tool.ts`의 `ReplyToolAnswer`).

| 꼴 | 뜻 |
|---|---|
| `{ outcome: "refused", tool, reason, field: null }` | 이 모듈의 거절(`TOOL_CALL_REFUSALS`): `unknown_tool`, `session_retired`, `value_missing`, `value_mismatch`, `malformed_argument`, `too_many_calls` |
| `{ outcome: "unknown", tool }` | 장부를 읽지 못했거나 처리기가 던졌다. 같은 `call_id`로 다시 부르면 처리기가 같은 판단을 한다 |

**함정:** 본체는 `request_reply`에서 `too_many_calls`, `value_missing`, `value_mismatch`, `malformed_argument`를 받으면 답을 새 `call_id`로 한 번 더 보낸다(`src/body/config.ts`의 `RESEND_ERRORS`). 처리기를 부른 뒤에 이 이름으로 답하면 같은 답이 두 번 게시된다.

## 끝나지 않은 호출

`unfinished(now)`는 시한이 남은 메타가 값을 기다리거나 처리 중인 호출(답을 싣기 전까지)이 있으면 참이다. 이벤트 루프를 막는 곁일(계정에 적기, `accounts/account-judge.md` "실패를 적는 곳")이 시작 전에 본다: 막힌 사이에 시한이 지나면 제때 온 값도 `value_missing`이 된다. 읽기만 하고 시한이 지난 메타를 거두지 않는다.

## 본체가 받지 못한 부탁

`unheard()`는 `start_worker`의 답에 실은 부탁의 `ref` 가운데 본체가 그 답을 받았다는 근거가 없는 것이다. 끝맺지 못한 말의 안내가 읽는다(`session-loop.md` "앞 세션이 끝맺지 못한 말의 안내").

- **쓴 것(`written`)은 받은 것이 아니다.** 상대가 이미 놓은 연결에도 쓰기는 성공한다. 그래서 답을 쓴 연결로 다음 호출의 값이 오거나, 어느 연결로든 그 `ref`를 든 호출이 와야 받은 것으로 친다. 본체는 답을 기다린 뒤에 다음 도구를 부른다.
- **쓰지 못한 답(`not_sent`)은 같은 연결의 다음 호출로 풀리지 않는다.** 다시 부른 `start_worker`가 같은 `ref`를 답으로 내면 그 답을 쓴 연결로 다시 센다.
- 메모리에만 있다. 감독이 다시 뜨면 빈다.

## 원문

인자·결과는 값 틀로만 오간다. 기록(`ToolCallNote`)은 갈래 이름·연결 번호·도구 이름과, 결과 JSON의 `outcome`·`reason`이 닫힌 이름(`[a-z_]{1,40}`)일 때만 그 이름이다. 받은 값 바이트는 짝짓기·해석 뒤, 보낸 값 틀은 서버의 `settled` 뒤 0으로 채운다(`tool-calls-loopback.test.ts`가 기록·서버 사건에서 원문 표지의 정확 일치 0건을 본다).

## 끝 차례

`stop()`은 새 호출·값을 받지 않고(받은 값은 0으로 채움) 처리 중인 호출의 처리기와 답 싣기가 끝나기를 기다린다. 영수증을 기다리는 호출은 깨워 처리기 없이 `unknown`으로 끝낸다. 조립이 장부를 닫기 전에 끝 차례의 기한 안에서 부른다.

## 남는 한계

- **감독이 다시 뜨면 보낸 전달을 잊는다.** 입력을 넣은 뒤 영수증을 반영하기 전에 감독이 다시 뜨면, 새 전달을 보내기 전에 온 답 호출은 기다리지 않고 `not_own_input`이다.
- **진단을 켜지 않은 조립에서 `start_worker`·`worker_status`·`worker_result`·`cancel_worker`는 처리기 표에 없어 `unknown_tool`이다.** 본체의 도구 목록에는 그대로 보인다(`runtime/worker-tool-wiring.md` "언제 잇나"). `request_publication`은 작성과 자체 리뷰가 모두 켜졌거나 공개 PR 리뷰가 켜진 조립에만 있다(`frontdoor/publication-tool.md` "켜기"). `search_memory` 는 지난 일 찾기를 켠 조립에만 있다(`memory/search-memory.md`).
- **같은 `call_id`의 답 재생은 처리기의 몫이다.** 이 모듈은 처리 중인 같은 열쇠만 막고, 끝난 뒤 같은 `call_id`가 다시 오면 처리기를 다시 부른다(`request_reply`는 장부의 호출 키로 같은 작업을 묻는다).
