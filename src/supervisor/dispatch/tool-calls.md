# 세션 실행기의 도구 호출(`tool-calls.ts`)

세션 실행기가 모델의 도구 호출을 감독에 나르는 `tool_call`(서명 메타)과 값 틀(0x02, 모델 인자의 JSON 바이트)을 짝짓고, 도구 이름의 처리기에 넘긴 뒤 그 답을 `tool_result`(서명 메타)와 값 틀로 **같은 연결에** 돌려준다. 계약은 `src/contract/session-io.md`, 조립 조건은 `runtime/boot.md` "세션 입출력 받기·보내기"다. 지금 처리기는 `request_reply` 하나다(`runtime/reply-tool-wiring.ts`).

```ts
createToolCalls(ports: ToolCallPorts): ToolCalls
ToolCalls = { onCall(connection, verified); onValue(connection, value); stop(): Promise<void> }
ToolHandler = (facts: ToolCallFacts, args: unknown) => Promise<unknown>   // 결과 JSON. 던지면 unknown
ToolCallFacts = { runId, session: { id, generation }, inputJobId: string | null, callId }
```

## 받기 → 처리 → 답

1. **메타.** 서버의 `session_io` 가운데 `tool_call`을 조립이 `onCall`로 넘긴다. 판·방향·주체·서명·시한·`run_id`·세대·nonce는 연결 판단이 이미 검증했다(`transport/connections.ts`, `checkSessionIo`). 검증에 진 봉투는 여기 오지 않는다(연결 판단이 그 연결을 닫는다). 값을 기다리는 호출은 연결마다 `PENDING_CALLS_MAX`(8)까지이고, 넘으면 값을 기다리지 않고 `too_many_calls`로 답한다. 같은 연결·같은 `call_id`의 메타가 기다리거나 처리하는 중에 다시 오면 받지 않는다(`duplicate`).
2. **값.** 서버가 값 틀을 받은 차례대로(앞 봉투의 판단과 전달이 끝난 뒤) `onValue`로 넘긴다(`transport/server.md` "세션 대상 연결"). 같은 연결·같은 식별자의 기다리는 메타가 없으면 0으로 채워 버린다(답 없음). 메타 봉투의 시한(정각 포함)이 지났으면 `value_missing`, `checkValue`에 지면 `value_mismatch`, UTF-8 JSON이 아니면 `malformed_argument`다. 시한이 지나도록 값이 오지 않은 메타는 다음 `onCall`에서 답 없이 거둔다(실행기는 같은 시한으로 안다).
3. **처리.** 처리기 표에 없는 이름은 `unknown_tool`이다. 장부의 지금 세션(`liveSession`)이 모르면 `unknown`, 없거나 그 실행이 호출의 `run_id`가 아니면 `session_retired`(끝난 실행, 바뀐 세션)이고 처리기를 부르지 않는다. 지나면 세션·세대를 장부에서 채운 문맥으로 처리기를 부른다.
4. **답.** 결과 JSON을 `tool_result`(`call_id`, `run_id`, `value_digest`, `value_length`, 머리의 `run_generation`은 호출의 것, `stop_generation`은 지금 접수 문의 것)로 봉하고 메타 → 값 두 틀을 그 연결에 쓴다. 쓰기 직전(`lastCheck`)에 정지 세대가 같고 그 주체가 지금도 그 연결로 인정되는지 다시 본다. 다르면 싣지 않는다(`connection_changed` 등, 다른 연결로 옮기지 않는다).

## 거절의 꼴

계약에 거절 답의 꼴이 없어(`tool_result`의 값은 "모델에게 줄 결과의 JSON") 거절도 결과 JSON이다. 처리기의 답과 같은 꼴을 쓴다(`frontdoor/reply-tool.ts`의 `ReplyToolAnswer`).

| 꼴 | 뜻 |
|---|---|
| `{ outcome: "refused", tool, reason, field: null }` | 이 모듈의 거절(`TOOL_CALL_REFUSALS`): `unknown_tool`, `session_retired`, `value_missing`, `value_mismatch`, `malformed_argument`, `too_many_calls` |
| `{ outcome: "unknown", tool }` | 장부를 읽지 못했거나 처리기가 던졌다. 같은 `call_id`로 다시 부르면 처리기가 같은 판단을 한다 |

## 원문

인자·결과는 값 틀로만 오간다. 기록(`ToolCallNote`)은 갈래 이름·연결 번호·도구 이름과, 결과 JSON의 `outcome`·`reason`이 닫힌 이름(`[a-z_]{1,40}`)일 때만 그 이름이다. 받은 값 바이트는 짝짓기·해석 뒤, 보낸 값 틀은 서버의 `settled` 뒤 0으로 채운다(`tool-calls-loopback.test.ts`가 기록·서버 사건에서 원문 표지의 정확 일치 0건을 본다).

## 끝 차례

`stop()`은 새 호출·값을 받지 않고(받은 값은 0으로 채움) 처리 중인 호출의 처리기와 답 싣기가 끝나기를 기다린다. 조립이 장부를 닫기 전에 끝 차례의 기한 안에서 부른다.

## 남는 한계

- **`start_worker`·`worker_status`·`worker_result`·`cancel_worker`는 처리기 표에 없어 `unknown_tool`이다.** 처리기(`scheduler/tools.ts`)와 포트(`runtime/tools-adapter.ts`)는 있지만 역할 정책·설정 값이 정해지지 않았다(`tools-adapter.md` "남는 한계").
- **같은 `call_id`의 답 재생은 처리기의 몫이다.** 이 모듈은 처리 중인 같은 열쇠만 막고, 끝난 뒤 같은 `call_id`가 다시 오면 처리기를 다시 부른다(`request_reply`는 장부의 호출 키로 같은 작업을 묻는다).
