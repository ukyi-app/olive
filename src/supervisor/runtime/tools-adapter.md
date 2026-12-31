# 도구 어댑터 (`tools-adapter.ts`)

감독 도구 처리기(`scheduler/tools.ts`의 `handleToolCall`)가 받는 포트 `ToolPorts`를 실제 장부·결과 보관소·취소 어댑터·정책·설정에 잇는다. **처리기의 장부 포트 일곱을 모두 잇는다: 장부 연산을 옮긴 다섯, 장부의 입력 수명과 보관소의 질문으로 답하는 `inputPinned`, 장부의 부탁과 보관소의 결과로 답하는 `readResult`. 질문 포트 `briefs`도 장부와 보관소에 잇는다.** 처리기는 문맥·정지·인자를 검사한 다음 `liveSession`을 도구마다 먼저 부른다. 장부에 살아 있는 세션이 없거나 문맥의 세션·세대가 장부의 지금 세션과 다르면 네 도구 모두 `session_retired`이고, 장부를 읽지 못하면 `unknown`이다. 둘 다 장부는 `liveSession` 읽기 하나만 부른다. 지금 세션의 호출이면 `worker_status`·`cancel_worker`는 장부로 가고, `start_worker`는 질문을 저장하고 대조한 뒤 장부에 적고(아래 "질문의 저장과 입력 고정"), `worker_result`는 비밀 검사를 지난 결과나 그 거절을 준다(아래 "결과 읽기"). 검사에 걸리면 그 거절(정지 문맥의 `stopped`, 정지를 모르는 문맥의 `stop_unknown`, 틀린 인자의 `malformed_argument` 등)이 먼저 나고, 그때 장부 호출은 0이다.

같은 장부 읽기를 request_reply 처리기 후보(`frontdoor/reply-tool.ts`)의 `ReplySessionPort.liveSession`에도 쓰도록 `liveSessionPort`를 내놓는다. 두 처리기의 `liveSession`은 같은 꼴·같은 뜻이라, 따로 옮기면 모름과 없음의 경계가 갈라진다. 이 공장 밖의 조각이 그 포트를 만들 때도 이 함수를 쓴다.

상태를 갖지 않는다. 시계·난수·타이머·환경을 직접 부르지 않는다: 새 부탁 참조의 후보는 주입한 난수 포트로, 취소의 기록 시각은 취소 어댑터의 시계 포트로 만든다.

## 공개 면

```ts
createToolPorts(deps: ToolAdapterDeps): ToolPorts   // 얼린 객체. 장부 함수 아홉·judge·random.bytes·cancel.observe가 함수가 아니거나 results가 없으면 만들 때 TypeError
liveSessionPort(ledger: Pick<Ledger, "liveSession">): () => Answer<{ id, generation } | null>   // liveSession이 함수가 아니면 만들 때 TypeError
briefReader(ledger: Pick<Ledger, "inputSource">, results: ResultBackend): (query: { ref, owner, digest, now }) => BriefReadAnswer   // 던지지 않는다

interface ToolAdapterDeps {
  ledger: ToolLedger;        // Pick<Ledger, "liveSession" | "findToolRequest" | "readToolRequest" | "recordToolRequest" | "cancelToolRequest" | "unansweredInstructions" | "inputSource" | "toolRequestResult" | "peekForgottenBesideStrict">
  results: ResultBackend;    // 질문을 저장하고 대조하며 작업자 결과를 읽는 보관소. 질문을 읽어 보내는 쪽, 결과 보고를 받는 쪽과 같은 폴더의 백엔드
  policy: ToolPolicyPort;    // 역할·목적 분류의 허용 판단. 처리기가 답을 확인한다
  config: ToolConfig;        // 만들 때 한 번 읽어 고정
  random: Random;            // 부탁 참조 후보와 취소 지시의 요청 ID. 암호학적 난수
  cancel: Omit<CancelPorts, "ledger" | "random">;  // links·clock·signer·sink·observe
}

CLOSED_PORTS = []
LINKED_PORTS = ["liveSession", "inputPinned", "findByRetryKey", "readOwnedWork", "readResult", "recordStart", "requestCancel"]
```

취소 어댑터(`dispatch/cancel.ts`의 `cancelAdapter`)는 이 공장 안에서 만들고, **이 공장이 받은 장부·난수 객체를 그대로 넣는다.** 다른 열기의 장부나 다른 난수를 따로 넘기는 길이 없다.

## 질문의 저장과 입력 고정

모델이 주는 것은 `role`과 `task { purpose, brief }`뿐이고, 작성 부탁에만 저장소의 이름표 `target`이 더 있다(`author-assign.md`). 장부의 두 칸은 감독이 질문 글에서 만든다: `input_digest`는 **질문 글의 UTF-8 바이트의 SHA-256**, `source_ref`는 그 바이트를 둔 결과 보관소의 참조(`results/<UUID>`)다. 모델이 두 칸을 보내면 `unknown_field`다.

`start_worker`의 순서(`scheduler/tools.ts`의 `startWorker`):

1. 정책을 묻고, 질문이 놓일 자리와 digest를 계산한다(`briefs.place`, 저장하지 않는다).
2. 장부에서 같은 재시도 키를 찾는다. 다른 질문(또는 다른 역할)의 줄이면 `retry_conflict`이고 **저장하지 않는다**. 거절에 그 작업의 참조(`ref`)를 싣는다.
3. 줄이 없으면 질문을 저장한다(`briefs.store`). 기한은 입력의 원문 만료다. 입력이 닫혔으면(만료·잊음·취소) 저장하지 않고 `input_closed`다. 다시 읽어 확인한 뒤에만 다음으로 간다.
4. 저장한 질문을 읽어 대조한다(`inputPinned`). 줄이 이미 있어도 본다.
5. 줄이 없을 때만 장부에 적는다(`recordStart`).

| 끊기거나 어긋난 자리 | 처리기의 답 | 남는 것 | 다시 부탁하면 |
|---|---|---|---|
| 저장 실패 | `unknown` | 장부 0줄 | 처음부터 다시 |
| 저장 뒤 장부가 확정으로 거절(`stopped`·`intake_closed`·`excluded_by_request`) | 그 거절 | 없음. 이번에 만든 파일은 곧바로 지운다(이미 있던 파일은 둔다) | 처음부터 다시 |
| 저장하는 사이 같은 키의 다른 부탁이 먼저 적힘 | `retry_conflict` | 앞 부탁의 줄 그대로. 이번에 만든 파일은 곧바로 지운다. 앞 줄이 그 파일을 가리키면(같은 질문, 다른 역할) 둔다 | 같은 거절 |
| 저장 뒤 장부에 적혔는지 모름 | `unknown` | 질문 파일 하나 | 같은 질문이면 그 파일을 그대로 쓴다. 다른 질문은 다른 자리라 막히지 않는다 |
| 입력이 닫힘(만료 정각부터, 잊음, 취소) | `input_closed`. 이미 맡긴 작업이 있으면 그 참조도 | 그대로. 정리가 지운다 | 정리 앞이든 뒤든 같은 거절 |
| 장부에 적은 뒤 답을 잃음 | `unknown` | 줄 하나, 파일 하나 | 같은 참조의 `ok` |
| 줄은 있는데 파일이 없거나 바이트가 다름 | `input_not_fixed` | 그대로 | 같은 거절. 파일을 다시 만들거나 고치지 않는다 |

`inputPinned`는 `briefReader`가 `ok`면 참, `expired`면 `expired`(`input_closed`), `absent`·`corrupt`·`invalid`면 거짓(`input_not_fixed`), `unknown`이면 모름이다. `briefReader`는 장부의 `inputSource`(`scope: "session"`)로 입력이 닫혔는지 먼저 보고, 닫혔으면 파일이 있든 없든 `expired`다. 부탁한 입력이 끝났거나 같은 세션에 넣은 다른 입력이 만료됐거나 잊혔으면 닫힌 것이다. **그래서 한 입력을 잊으면 그 세션에서 맡긴 질문이 모두 닫히고, 세션이 바뀔 때까지 새 부탁도 `input_closed`다.** 그래서 잊은 입력의 질문은 정리 전에도 이 길로 읽히지 않는다. 정리는 `sweepBriefs`다(`scheduler/result-store-file.md` "작업 질문").

## 결과 읽기

`readResult(ref, { owner, now })`는 부탁한 입력에게만 그 작업의 확정한 결과를 준다. 순서는 부탁(소유자) → 입력의 끝 → 단계 → 정리 대기 → 보관소 → 비밀 검사 → 자르기다. 모두 동기라 같은 프로세스의 정리가 사이에 끼지 않고, 끼더라도 한 번 읽은 바이트의 소유자·digest를 대조하므로 깨진 글이나 남의 글은 나가지 않는다.

| 경우 | 처리기의 답 |
|---|---|
| 없는 부탁, 남의 부탁 | `not_found`(같은 답. 결과를 읽지 않는다) |
| 확정 전(대기, 도는 중, 결과 검사 중, 결과 보고가 장부에 반영되기 전) | `result_not_ready` |
| 부탁한 입력이 닫힘(원문 만료 정각부터·잊음·취소), 같은 세션의 다른 입력을 잊음 | `result_expired`. 파일이 남아 있든 지워졌든 같다 |
| 결과 없이 끝남(실패, 시작 안 함, 관리자가 실패로 닫음), 확정한 결과가 보관소에 없거나 바이트·digest·꼴이 다름 | `result_check_failed`. 다시 물어도 같다 |
| 실행기가 정리를 마치지 못함(`cleanup_pending`) | `result_cleanup_pending` |
| 장부나 보관소를 읽지 못함, 비밀 검사가 던짐 | `unknown` |
| 비밀 꼴이 있고 자리를 짚을 수 있음 | `ok`. 그 자리만 `[masked:종류]` |
| 비밀 꼴이 있는데 자리를 짚을 수 없음(한 칸이나 여러 칸에 조각남) | `ok`. 요약은 `WITHHELD_SUMMARY`("비밀로 보이는 글이 있어 내주지 않음"), 항목·참조는 비움 |
| 가린 뒤 계약 v1 결과의 상한을 넘음 | `ok`. 앞부분과 `CUT_MARK`("…[뒤가 잘림]") |

- **기한은 부탁한 입력 하나의 수명이고, 같은 세션의 어느 입력이든 잊으면 닫힌다**(장부의 `inputSource`, `scope: "result"`). 질문과 달리 같은 세션의 다른 입력의 만료는 보지 않는다. 결과를 보관한 때부터 따로 세는 기한은 없다.
- **검사와 자르기는 `scheduler/result-release.ts`에 있다.** 비밀의 꼴은 `src/secret-scan/scan.ts`가 정한다. 칸마다 가린 뒤, 가리기 전의 모든 칸을 이은 글도 검사한다. 이어서 가린 글이 칸마다 가린 글과 다르면 비밀이 칸을 넘은 것이라 안내 글만 낸다. 같은 검사를 보관하기 전에도 하므로(`storeScanned`) 걸린 원문은 보관소에 없다. 내줄 때 다시 보는 것은 검사 규칙이 보관한 뒤에 늘 수 있어서다.
- **상한은 계약 v1 결과의 것(`RESULT_*`)이다.** 받은 결과는 이미 그 안이고, 가린 표시가 원래 값보다 길 때만 넘는다. 전체 바이트를 넘으면 참조, 항목 순으로 뒤에서부터 빼고 요약 끝에 잘림을 적는다. 참조는 자르지 않고 뺀다.
- **감독만 읽는 항목은 뺀다.** 진단의 모델 실패와 사용량은 `src/diagnosis/failure.ts`의 `withoutFailure`가, 작성과 리뷰의 사용량은 `src/claude/role-usage.ts`의 `withoutRoleUsage`가 뺀다. 보관한 바이트와 digest는 그대로다.
- **격리 읽기의 결과는 `reading` 하나로만 나간다**(`scheduler/reader-result.ts`). 묶음 보관소가 있는지 보기 전에 부탁의 줄에서 역할을 읽는다: 역할을 모르고 내주면 남의 글을 읽은 말이 진단의 결과로 나간다. 그래서 진단만 켠 감독도 부탁의 줄을 읽지 못하면 모름이다.
- **공개 PR 리뷰의 결과는 `pull_review` 하나로만 나간다**(`scheduler/pull-review-result.ts`). 역할이 자체 리뷰와 같아 부탁의 줄에서 목적까지 읽는다. PR 리뷰를 끈 감독도 같다: 자체 리뷰의 읽기로 읽으면 영수증이 없어 늘 버려진다.
- **작성 부탁의 결과에는 상태(`change`)가 붙는다.** 역할은 결과 줄이 아니라 부탁의 줄(`readToolRequest`)에서 읽는다. 작성 접수를 끈 감독도 같다. 묶음 보관소가 없거나 읽지 못하면 모름이다(`scheduler/author-result.ts`). `OLIVE_CHANGE_NOTES`를 켠 감독만 `peekForgottenBesideStrict`를 읽어 `author_notes`를 실을지 정한다(`author-assign.md` "고친 내용").
- **소유자는 두 번 본다.** 처리기가 앞에서 `readOwnedWork`로, 이 포트가 장부(`toolRequestResult`)와 보관소 머리의 소유자 표식으로 다시 본다. 포트를 바로 부르면 남의 부탁과 없는 부탁은 둘 다 모름이다.
- **남는 한계:** 비밀 검사는 꼴로 찾는다. 이름도 꼴도 없는 값, 소문자 16진 비밀, 여러 칸에 조각난 base64는 지나갈 수 있다(`scan.ts` 첫머리). 참조의 `digest` 칸은 sha256 꼴만 받고 검사하지 않는다.

## 지금 장부의 연산 (설계 조사와의 대조)

설계 조사(olive main `109d162`) 때 본 장부 연산과 지금의 연산을 포트마다 대조한다.

| 포트 | 조사 때 | 지금 | 근거 |
|---|---|---|---|
| `findByRetryKey` | `findToolRequest`로 이름 옮기기 | 같음 | `ledger.ts`의 `findToolRequest`(소유자·키로 찾음) |
| `readOwnedWork` | `readToolRequest`로 | 같음 | `readToolRequest`(소유자·참조로 찾음) |
| `recordStart` | `recordToolRequest`로 | 같음 | `recordToolRequest`(쓰기 모드 `start`, `created`·`existing`·`conflict`) |
| `requestCancel` | `cancelAdapter`로 | 같음 | `cancel.ts`의 `cancelAdapter`(안에서 `cancelToolRequest`) |
| `liveSession` | 없음(U6) | `liveSession()`으로 이름 옮기기. 장부는 `Read<{ sessionId, generation, runId } \| null>`을 내고 세대는 그 세션 줄의 `start_seq`다(`ledger.md` "지금 세션") | `ledger.ts`의 `liveSession` |
| `inputPinned` | 없음 | 장부의 `inputSource`(입력이 닫혔는지)와 결과 보관소가 답한다. 질문 글을 감독이 저장하고 그 참조와 digest를 장부에 적으므로, 저장한 글을 다시 읽어 소유자·digest·바이트를 대조한다. 입력 줄의 원문 digest(`inputs.source_digest`)는 다른 것이다: 그것은 현관 입력 원문의 digest이고 `input_digest`는 질문 글의 digest다 | `ledger.ts`의 `inputSource`, `scheduler/result-store.ts`의 `readBrief` |
| `readResult` | 없음(R2) | 장부의 `toolRequestResult`(부탁의 단계와 확정한 결과의 자리·digest)와 `inputSource`, 보관소의 `readStored`가 답한다. 기한은 `inputSource`가 정하고, 판정 포트(`ReadGate`)는 늘 연다 | `ledger.ts`의 `toolRequestResult`, `result-store.ts`의 `readStored` |

## 포트와 장부 연산의 대조

| 포트 | 장부 연산 | 뜻의 대조와 옮김 | 자리 |
|---|---|---|---|
| `findByRetryKey({ owner, retryKey })` | `findToolRequest({ owner, dedupeKey })` | 이름만 다르다(`retryKey` ↔ `dedupeKey`, `content` ↔ 펼친 네 칸). 소유자가 UUID 꼴의 다른 값이면 `null`, 소유자가 UUID 꼴이 아니거나 자기 줄인데 키가 다르면 모름 | `tools-adapter.ts:150`, `ownedRead` `:122` |
| `readOwnedWork({ owner, ref })` | `readToolRequest({ owner, ref })` | 같은 옮김. 소유자가 UUID 꼴의 다른 값이면 `null`(처리기의 `not_found`), 소유자가 UUID 꼴이 아니거나 자기 줄인데 참조가 다르면 모름 | `:157`, `:122` |
| `recordStart(input)` | `recordToolRequest({ ref: 후보, owner, dedupeKey, role, purpose, sourceRef, inputDigest, sessionId, callId, now })` | 후보는 `newUuid(random)`. 결과와 돌려준 줄을 넘긴 값과 대조한다(아래 표). 거절은 `stopped` → `stopped`, `intake_closed`·`snapshot_hold` → `intake_closed`(`ledger.md` "작업 부탁"의 옮김), `excluded_by_request`는 이름 그대로(처리기가 역할에 따라 `reading_requested`나 `change_requested`로 답한다), 그 밖은 모름 | `:166`~`:202` |
| `liveSession()` | `liveSession()` | `Read<{ sessionId, generation, runId } \| null>` → `{ id, generation } \| null`(`runId`는 버린다). 값이 `null`일 때만 `null`(처리기의 `session_retired`). Read 꼴이 아님, 읽기 실패(`known: false`), 던짐, 세션 ID가 `PATTERNS.sessionId` 꼴이 아님, 세대가 0 이상 안전 정수가 아님은 모름(`unknown`). 부를 때마다 다시 읽는다 | `liveSessionPort` `:212` |
| `requestCancel(input)` | `cancelAdapter`(→ `cancelToolRequest`. 장부가 지시를 적은 뒤 `unansweredInstructions`로 그 줄을 찾고 연결 문·서명을 확인하면 `task_cancel` 송신을 **최대 한 번 시도**한다. 전달 결과는 관측으로만 온다) | 취소 어댑터의 답 그대로: 적었으면 `{ ok: true, phase }`, `transition_denied`는 `already_ended`, 그 밖은 모름. 지시의 요청 ID는 호출마다 새 UUID(문맥의 `callId`가 아니다). `accepted`는 장부 접수이지 전달 확인이 아니다: 연결 문이 `no_connection`이면 송신 0회, 관측 `recorded_not_sent`다(`dispatch/cancel.ts`의 `cancelAdapter`) | `:352` |
| `inputPinned(query)` | `inputSource`(와 보관소의 `readBrief`) | `ok` → 참, `expired` → `expired`, `absent`·`corrupt`·`invalid` → 거짓, `unknown`·던짐 → 모름 | `:280`, `briefReader` `:241` |
| `readResult(ref, asked)` | `toolRequestResult`·`inputSource`·`readToolRequest`, 고친 내용의 글을 켰으면 `peekForgottenBesideStrict`(와 보관소의 `readStored`) | 위 "결과 읽기"의 표. 단계마다의 갈래는 `RESULT_BY_PHASE` | `:323`, `RESULT_BY_PHASE` `:293` |

질문 포트(`briefs`)는 보관소의 `briefPlace`·`storeBrief`에 잇고, 저장 전에 장부의 `inputSource`로 기한을 얻는다(`:254`). 입력이 닫혔으면 `expired`다. 보관소의 `too_large`·`expired`는 이름 그대로 넘기고, 입력 수명을 모름·접수하지 않은 입력·꼴 밖의 입력·다른 종류와의 충돌·보관 실패는 모름이다. 이번 호출이 파일을 새로 만들었을 때만 그 파일을 지우는 `discard`를 함께 준다.

장부 줄의 칸은 한 번씩만 읽어(`readFields`) 소유자 판정과 옮김(`toWork`)이 같은 값을 쓴다. 옮길 때 재시도 키는 장부의 중복 키 꼴(`src/ledger/input.ts`의 `REF`: 1~200자, 첫 글자 영숫자)을 그대로 검사한다. 참조로 찾은 줄은 처리기가 키를 대조하지 않으므로 빈 키의 줄을 이 검사가 거르지 않으면 자기 줄로 읽히고 취소된다.

`recordStart`가 받는 답의 대조(`:188`~`:199`):

| 장부의 답 | 돌려준 줄 | 어댑터 |
|---|---|---|
| `created` | 소유자·키·내용이 넘긴 값, 참조가 넘긴 후보, 단계 `waiting_assignment` | 그 줄 |
| `existing` | 소유자·키·내용이 넘긴 값 | 그 줄(처리기는 같은 참조로 `ok`) |
| `conflict` | 소유자·키가 넘긴 값, 내용이 다름 | 그 줄(처리기가 내용을 대조해 `retry_conflict`) |
| 위와 어긋남, 모르는 결과, 꼴이 틀린 줄, 남의 줄 | | 모름. 쓰기는 이미 나갔을 수 있어 없음으로 바꾸지 않는다 |

## 모름으로 닫히는 길

`liveSession` 줄은 실제 장부의 세션(또는 그 줄에 적은 대역)으로 본 답이다. 그 밖의 줄의 "처리기"는 그 포트에 닿을 때까지의 포트(`liveSession`, 질문을 저장하고 대조하는 `briefs`·`inputPinned`)를 시험의 대역으로 둔 답이다. 질문 줄은 실제 파일 보관소와 실제 장부로 본 답이다. "적힌 것"은 대기 부탁·실행 줄·답 없는 지시를 공개 읽기(`listWaitingToolRequests`·`listRuns`·`unansweredInstructions`)로 앞뒤 비교한 결과다. 시험 이름은 `test/supervisor/runtime/tools-adapter.test.ts`의 것이다.

| 포트 | 입력 | 어댑터의 반환 | 처리기의 답 | 적힌 것 | 시험 |
|---|---|---|---|---|---|
| `liveSession` | 세션이 없는 장부, 공장 그대로의 네 도구 | `null` | 넷 모두 `session_retired` | 없음, 장부 호출은 `liveSession`만 | "세션이 없는 장부에서" |
| `liveSession` | `preparing`·`running` 세션, 같은 문맥(실제 장부) | 그 세션 ID·세대(첫 세션 1) | `worker_status`는 단계 | 없음 | "preparing·running 세션은" |
| `liveSession` | 문맥의 세대(다음·앞)나 세션 ID가 장부와 다름 | 지금 세션 | 넷 모두 `session_retired` | 없음, 장부 호출은 `liveSession`만 | "문맥의 세대나 세션 ID가" |
| `liveSession` | `stopping`·`unknown_running` 세션, 같은 문맥(실제 장부) | `null` | 넷 모두 `session_retired` | 없음, 장부 호출은 `liveSession`만 | "session_stop을 적은 세션" |
| `liveSession` | 읽기 실패·닫힌 장부(실제 장부) | 모름 | 넷 모두 `unknown` | 장부 호출은 `liveSession`만 | "장부 읽기 실패와 닫힌 장부" |
| `liveSession` | 던짐 / Read 꼴 아님 / 세션 ID·세대 꼴 밖 / 포트 꼴(`id`)로 답함(대역) | 모름 | `unknown` | 장부 호출은 `liveSession`만 | "장부의 답이 던지거나" |
| `inputPinned` | 온전한 질문 / 바이트가 바뀜·없음·남의 것·다른 digest / 보관소를 못 읽음 | 참 / 거짓 / 모름 | 접수 / `input_not_fixed` / `unknown` | 참일 때만 대기 1줄 | "입력 고정은 온전하면 참", "보관소의 바이트를 바꾸면" |
| `briefs.store`·`inputPinned` | 닫힌 입력(만료 정각·취소·잊음) / 장부를 못 읽음 | `expired` / 모름 | `input_closed`(맡긴 작업이 있으면 참조도) / `unknown` | 없음 | "질문의 기한" 묶음, "잊은 질문", "장부를 읽지 못하면" |
| `briefs.store` | 저장 실패 / 16,384바이트 초과 | 모름 / `too_large` | `unknown` / `malformed_argument`(`task.brief`) | 없음 | "저장이 실패하면", "글자 수 상한 안이어도" |
| `briefs.store` | 저장 뒤 장부의 확정 거절 | 저장됨(`discard`) | 그 거절 | 없음, 파일 0개 | "장부가 확정으로 거절하면" |
| `briefs.store` | 저장 뒤 장부 쓰기 실패, 같은 질문을 다시 | 저장됨(그대로 씀) | `unknown` → `ok` | 대기 1줄, 파일 1개 | "저장은 됐는데" |
| `readResult` | 확정한 자기 부탁 / 없는 부탁 / 남의 부탁(실제 장부와 파일 보관소) | 결과 / (안 부름) / (안 부름) | `ok` / `not_found` / `not_found` | 없음 | "부탁한 입력은 확정한 결과를" |
| `readResult` | 보관소·장부·입력 수명을 못 읽음, 장부가 다른 부탁을 줌, 모르는 단계 | 모름 | `unknown` | 없음 | "바이트가 바뀌거나 사라진" |
| `readResult` | 읽는 동안 정리가 지움 / 그 자리에 남의 기록 / 반만 읽힘 | 온전한 사본 또는 검사 실패 | `ok` 또는 `result_check_failed` | 없음 | "읽는 동안 정리가" |
| `findByRetryKey` | 새 키 | `null` | 기록으로 감 → `ok`, `waiting_assignment` | 대기 1줄 | "새 부탁은 대기로 한 줄" |
| `findByRetryKey` | 같은 재시도 키 두 번 | 자기 줄 | 같은 참조의 `ok`, 기록 안 부름 | 1줄 그대로 | 같음 |
| `findByRetryKey` | 같은 키, 내용이 다름 | 자기 줄 | `retry_conflict` | 그대로 | "같은 키에 내용이 다르면" |
| `findByRetryKey` | 다른 소유자의 같은 키(실제 장부) | `null` | 각자 `ok`, 답의 꼴이 같음 | 소유자마다 1줄 | "다른 소유자의 같은 키는" |
| `findByRetryKey` | 남이 같은 문자열의 키를 먼저 적음(실제 장부) | `null` | 새 참조로 `ok`. 두 소유자가 같은 문자열을 조회하면 각자 자기 참조 | 소유자마다 1줄 | "남이 같은 문자열의 키를 먼저 적어도" |
| `findByRetryKey` | 장부가 남의 줄을 줌(대역) | `null` | 자기 줄을 새로 적고 `ok`, 남의 참조는 답에 없음 | 자기 1줄 | "재시도 키 조회가 남의 줄을 주면" |
| `findByRetryKey` | 던짐 / Read 꼴 아님 / 단계가 틀린 자기 줄 / 소유자 칸 없음 / 다른 키의 자기 줄 | 모름 | `unknown`, 기록 안 부름 | 없음 | "재시도 키 조회가 던지거나" |
| `findByRetryKey` | 장부 읽기 실패(닫힌 장부) | 모름 | `unknown`, 기록 안 부름 | 없음 | "장부 읽기가 실패하면" |
| `findByRetryKey`·`readOwnedWork` | 소유자 칸이 UUID 꼴이 아님(빈 문자열·공백·대문자·뒤 공백·다른 꼴, 대역) | 모름 | 네 도구 `unknown`, 기록·취소 안 부름 | 없음 | "소유자 칸이 UUID 꼴이 아닌 줄" |
| `findByRetryKey`·`readOwnedWork` | 읽을 때마다 소유자가 바뀌는 줄(대역) | 처음 읽은 값으로 판정·옮김(칸마다 한 번 읽음) | | 없음 | "장부 줄의 칸은 한 번만 읽고" |
| `recordStart` | 조회와 기록 사이에 같은 키가 생김 | `existing`의 그 줄 / `conflict`의 그 줄 | 같은 참조의 `ok` / `retry_conflict` | 1줄 그대로 | "조회와 기록 사이에" |
| `recordStart` | 장부가 정지 | `stopped` | `stopped` | 없음 | "장부가 정지면 stopped" |
| `recordStart` | 복원 중(접수 허가 없음) | `intake_closed` | `intake_closed` | 없음 | 같음 |
| `recordStart` | 사본 보류(대역) | `intake_closed` | `intake_closed` | (장부 대역) | "기록의 거절은" |
| `recordStart` | 정지 기록 없음(`stop_unknown`, 실제 장부) | 모름 | `unknown` | 없음 | "정지 기록이 없으면" |
| `recordStart` | 접수하지 않은 소유자(`invariant_violation`) | 모름 | `unknown` | 없음 | "접수하지 않은 소유자" |
| `recordStart` | 그 밖의 장부 거절 전부(`REFUSALS`를 하나씩, 대역) | 모름 | `unknown` | (장부 대역) | "기록의 거절은" |
| `recordStart` | 난수 포트가 후보를 못 만듦 | 모름, 장부 안 부름 | `unknown` | 없음 | "난수 포트가 참조 후보를" |
| `recordStart` | 남의 줄 / 다른 키 / 결과와 내용의 어긋남 / 후보가 아닌 새 참조 / 대기가 아닌 새 줄 / 모르는 결과 / 꼴이 틀린 줄 / 던짐(대역) | 모름 | `unknown` | (장부 대역) | "기록의 답이 넘긴 값과 맞지 않으면" |
| `recordStart` | 읽을 때마다 바뀌는 `ok` 칸(대역) | 한 번 읽은 값이 `true`·`false`가 아니면 모름 | `unknown` | (장부 대역) | "기록 답의 ok 칸은 한 번만" |
| `readOwnedWork` | 자기 부탁 / 없는 부탁 / 남의 대기 부탁 / 남의 시작한 부탁 | 자기 줄 / `null` / `null` / `null` | 단계 / `not_found` 셋이 같은 답 | 없음 | "자기 부탁은 단계" |
| `readOwnedWork` | 장부가 남의 줄을 줌(꼴이 틀려도) | `null` | `not_found` | 없음 | "참조 읽기가 남의 줄을 주면" |
| `readOwnedWork` | 던짐 / 읽기 실패 / 꼴이 틀린 자기 줄 / 소유자가 문자열이 아님 / 다른 참조의 자기 줄 | 모름 | `unknown` | 없음 | 같음 |
| `readOwnedWork` | 재시도 키가 장부의 중복 키 꼴이 아닌 자기 줄(빈 키·공백·201자·첫 글자 `:` 등, 대역) | 모름 | 상태·결과·취소 모두 `unknown`, 취소 안 부름 | 없음 | "재시도 키가 장부의 중복 키 꼴" |
| `requestCancel` | 대기 부탁, 두 번 | `not_started` / `already_ended` | `accepted`·`not_started` / `already_ended` | 부탁이 `not_started`, 지시 0, 보냄 0 | "대기 부탁은 not_started로" |
| `requestCancel` | 배정됐고 시작 전, 두 번 | `not_started` / `already_ended` | 같음 | 실행 `not_started`, 지시 0 | "배정됐지만 시작 전인" |
| `requestCancel` | 시작한 실행 | `stopping` | `accepted`·`stopping` | `task_cancel` 1줄(요청 ID ≠ 문맥 `callId`). 송신은 최대 한 번 시도, 전달 결과는 관측(이 시험의 송신 포트는 `sent`) | "시작한 실행은 stopping으로" |
| `requestCancel` | 남의 부탁 | (안 부름: 읽기에서 `null`) | `not_found` | 그대로, 관측 0 | "남의 부탁은 not_found" |
| `requestCancel` | 장부의 `stop_unknown` / `invariant_violation` / 던짐(대역) | 모름 | `unknown`, 보냄 0 | (장부 대역) | "장부의 stop_unknown" |
| `requestCancel` | 같은 호출 ID로 두 번(시작한 실행) | `stopping` 둘 | 둘 다 `accepted` | 서로 다른 요청 ID의 지시 2줄 | "같은 호출 ID로 두 번" |
| (모든 포트) | 예산 소진·보류 | 이 길에 예산 판단이 없다 | 대기로 접수, 단계는 장부의 것(배정되면 `queued`) | 대기 줄 | 해당 없음(아래 "남는 한계") |

훑은 결과: 모름이 없음으로 바뀌는 칸, 남의 줄이 읽히거나 취소되는 칸, 같은 소유자의 같은 키로 두 줄이 적히는 칸, 확정 전 결과가 본체에 넘어가는 칸은 없다. 같은 호출 ID의 두 번째 취소는 모름이 아니라 접수다(아래 C32).

## 지킨 조건

| 번호 | 조건 | 자리 | 시험 | 원문 |
|---|---|---|---|---|
| C28 | 취소 어댑터의 관측은 부르기 전에 등록하고, 관측에 새 쓰기를 잇지 않는다 | 관측 포트는 공장을 만들 때 받고 없으면 던진다(`:380`, `:376`). 이 어댑터는 관측을 그대로 넘길 뿐 받아서 쓰지 않는다. 관측을 받는 쪽이 새 쓰기를 잇지 않는 것은 조립(N5)의 몫 | "대기 부탁은 not_started로"(처리기가 답하기 전에 관측이 와 있음), "조립: 취소 관측 포트" | `dispatch/cancel.md` "관측을 받는다" |
| C31 | 처리기 포트와 장부의 어긋남을 어댑터로 | 이름 옮기기 다섯(`:212`, `:150`, `:157`, `:166`, `:352`), 입력 고정은 장부의 입력 수명과 보관소로(`:280`), 결과는 장부의 부탁과 보관소로(`:323`) | 위 표 전부 | `scheduler/tools.ts`의 `ToolLedgerPort`, `ledger.md` "작업 부탁" |
| C32 | `stop_unknown`·같은 호출 ID 재호출은 `unknown` | `stop_unknown`은 기록(`:184`)과 취소(`cancelAdapter`) 모두 모름. 같은 호출 ID의 재호출은 **장부에서 부딪히는 길이 없다**: 시작은 재시도 키가 같아 같은 줄의 `ok`, 취소는 호출마다 새 요청 ID라 지시가 한 줄 더 적히고 `accepted`. 장부의 남은 `invariant_violation`은 모름 | "정지 기록이 없으면", "장부의 stop_unknown", "같은 호출 ID로 두 번", "같은 재시도 키를 다시" | `dispatch/cancel.md` "세션 재호출" |
| C33 | `credential`은 `selectAccount`가 고른 계정의 것 | **이 어댑터의 면에 닿지 않는다.** 도구 요청은 실행기·자격 없이 대기로 적히고(`recordToolRequest`), 자격은 배정 박자(`assign-loop.ts`의 `credentials`)가 고른다. 이 모듈은 자격을 받지도 만들지도 않는다 | 정적 시험(배정 연산 `assignToolRequest`를 부르지 않음) | `dispatch/pick.md` "뒤 조각이 지킬 것" |
| C34 | `facts`는 대조한 근거로만, 모르면 비움 | **이 어댑터의 면에 닿지 않는다**(`facts`는 배정 고르기의 입력). 같은 원칙을 이 어댑터의 답에 적용했다: 장부가 답하지 못한 것은 채우지 않고 모름(`readResult`, `ownedRead`, `liveSessionPort`) | 위 표의 모름 칸 | `dispatch/pick.md` "뒤 조각이 지킬 것" |
| C35 | `tools.ts` 깊이 16·17과 설정 0의 회귀 시험 | 깊이 검사와 설정 검사는 그대로다(인자의 두 칸과 `start_worker`의 순서만 다르다) | `tools.test.ts` | `tools.ts` 리뷰의 P3 |

## 정한 것

- **세션·입력 고정의 주입 자리를 두지 않았다.** 공장이 `liveSession`·`inputPinned`를 바깥에서 받게 하면 장부나 보관소가 아닌 값이 그 자리를 채울 수 있다. 공장은 장부와 보관소만 받고 두 포트를 이 파일에서 만든다. 장부 포트의 시험은 처리기 포트의 그 칸과 질문 포트만 대역으로 바꾸고 나머지는 실제 장부로 돈다.
- **질문의 자리는 소유자·재시도 키·질문 digest에서 나온다.** 키만으로 정하면 장부에 적히지 못한 질문 하나가 기한까지 그 키의 다른 질문을 막는다. 대신 장부 쓰기의 결과를 모르는 동안 질문을 바꿔 가며 부탁하면 질문마다 파일이 하나씩 남는다(기한 뒤 정리).
- **재시도의 같음은 질문 글까지다.** 세션이 바뀐 뒤 같은 목적을 다른 문장으로 다시 부탁하면 기존 작업을 돌려주지 않고 `retry_conflict`다. 기존 작업을 돌려주면 다른 질문의 답을 이 질문의 답으로 받는다. 대신 거절에 기존 작업의 참조를 실어, 본체가 그 작업을 알고 이어서 묻게 한다. 싣는 것은 자기 소유의 줄뿐이다.
- **`liveSession`의 옮김은 `liveSessionPort` 하나이고 이 파일에 둔다.** 장부의 답을 처리기 꼴로 옮기는 규칙(모름과 없음의 경계, 꼴 검사)이 이 어댑터의 일이고, 조립(`runtime/boot.ts`)이 이미 이 파일을 가져온다. `frontdoor/reply-tool.ts`에 두면 현관 처리기가 장부의 답 꼴을 알게 되고, 두 곳에 두면 갈라진다.
- **`liveSession`의 `null`은 장부가 읽은 값이 `null`일 때뿐이다.** 모름을 `null`로 바꾸면 살아 있는 세션의 호출을 `session_retired`로 거절하고, 값을 지어내면 호출권을 잃은 세션의 호출이 통과한다. 세대는 장부의 `start_seq`를 그대로 넘기고, 부를 때마다 다시 읽는다(앞서 읽은 값을 쓰면 `session_stop` 뒤의 호출이 통과한다).
- **소유자가 UUID 꼴의 다른 값인 줄은 모름이 아니라 없음이다.** 꼴이 아닌 소유자(빈 문자열 등)는 누구의 줄인지 가릴 수 없어 모름이다. 처리기 포트의 전제(`tools.ts`의 `findByRetryKey` 주석)대로다. 그래야 남의 줄이 있든 없든 답이 같다(모름으로 답하면 그 키·참조에 남의 줄이 있다는 것이 드러난다). 장부의 두 조회는 SQL에서 이미 소유자로 거르므로 이 대조는 손상된 장부에서만 갈린다.
- **자기 줄인데 묻는 키·참조가 다르면 모름이다.** `not_found`로 답하면 본체가 자기 작업을 잃은 것으로 안다.
- **기록의 `now`는 처리기 문맥의 `now`다.** 부탁의 기록 시각은 대기 목록의 순서에만 쓰이고(`ledger.md` "대기 부탁의 목록": 뒤집혀도 참조로 가른다), 포트의 뜻이 그 값이다. 취소의 기록 시각은 취소 어댑터가 장부와 같은 시계에서 다시 읽는다.
- **설정은 만들 때 한 번 읽는다.** 처리기는 호출마다 `purposeBriefMaxChars`를 검사하므로 틀린 값이면 모든 호출이 `context_invalid`다.

## 이 모듈에 없는 것

처리기를 부르는 곳(`worker-tool-wiring.md`), 저장한 질문을 실행기로 보내는 일(`dispatch/brief-send.md`), 질문과 결과의 정리를 주기로 부르는 일(`store-sweeps.md`), 같은 호출 ID의 답 재생, 정책 표(역할·목적 분류의 허용 조합)의 값(진단은 `diagnosis-assign.ts`의 `diagnosisToolPolicy`).

## 뒤 조각이 지켜야 할 것

- **request_reply 처리기 후보를 잇는 쪽(`runtime/reply-tool-wiring.ts`):** `ReplySessionPort.liveSession`은 `liveSessionPort(ledger)`로 만들고, 장부는 도구 처리기의 포트와 같은 열기의 객체를 쓴다. 같은 옮김을 따로 쓰지 않는다.
- **U6(세션 계약):** 같은 호출 ID의 답 재생(저장의 담당, 범위, 보존 기간)을 정한다. 그 전까지 시작한 실행의 같은 취소를 다시 보내면 지시가 한 줄씩 더 적힌다(`cancel.md` "세션 재호출").
- **질문을 실행기로 보내는 쪽:** 장부의 부탁 줄이 가진 셋(`owner`·`sourceRef`·`inputDigest`)과 장부 시계의 `now`로 `briefReader`를 부르고 `ok`의 바이트만 보낸다. `readBrief`를 바로 부르면 잊은 입력의 질문이 정리 전까지 읽힌다. 시작을 적기 전에 읽고, 같은 동기 흐름에서 읽은 사본을 보낸다: 도는 작업의 질문도 기한에 지워진다. 시험 작업(`runtime/test-assign.ts`의 부탁)은 보관소에 질문이 없어 `ok`가 나오지 않는다. `unknown`은 나중에 다시 읽고, `expired`·`absent`·`corrupt`·`invalid`는 다시 읽어도 같다.
- **보관소의 정리:** 정리는 `store-sweeps.ts`가 이미 주기로 부른다. 이 포트를 부르는 쪽은 저장과 장부 기록 사이에 await를 두지 않는다: 정리가 그 사이에 끼지 않는 것은 둘 다 동기이기 때문이다.
- **N5(진입점):** 처리기에 넘길 포트는 이 공장 하나로 만든다. 장부는 박자·표식·처리기와 **같은 열기의 객체**, 취소의 `clock`은 **장부에 주입한 시계와 같은 시계**(공유 비후퇴 시계), `random`은 암호학적 난수, `links`는 그 실행기의 `Link`와 부르는 순간의 시각으로 계약 v1의 `mayIssue`를 동기로 부르는 문, `sink`는 싣는 순간 시한·정지 세대·대상 연결을 다시 보는 내보내기 포트(`runtime/sink.ts`)다. 처리기 문맥의 `now`도 같은 시계에서 읽는다. 관측(`observe`)은 받는 쪽을 먼저 붙이고, 관측에 새 쓰기나 새 요청 ID의 발급을 잇지 않는다(`record_unknown`은 `unansweredInstructions()`에서 그 요청 ID를 찾았을 때만 적혔다고 본다). 처리기 호출과 박자는 같은 이벤트 루프에서 겹치지 않게 부른다(취소 어댑터는 시계 읽기부터 지시 줄 대조까지 동기다).
- **관리 통로:** 도구 처리기의 포트를 관리 명령에 다시 쓰지 않는다. 소유자를 가리지 않는 읽기(`listWaitingToolRequests`)를 이 포트에 잇지 않는다(본체가 남의 부탁을 알게 된다).
- **이 파일을 고치는 쪽:** 닫은 포트를 열 때 `CLOSED_PORTS`·`LINKED_PORTS`와 시험의 "닫힌 포트" 묶음을 함께 고친다.

## 남는 한계

- **예산은 이 길에서 보지 않는다.** 요청 예산(`listRuns`의 `reservedBudget`, `queue.ts`의 예산 판단)은 배정·시작 때 판단한다. 예산이 다한 요청(또는 남은 몫보다 큰 요구)의 `start_worker`도 대기로 접수되어 접수 직후 단계는 `waiting_assignment`다. 배정 박자는 시작 후보와 따로 대기 부탁을 배정하므로, 배정되면 시작이 예산으로 보류된 채 `queued`로 보인다(`dispatch/assign-loop.ts`). 거짓은 아니지만 본체는 그 작업이 언제 돌지 모른다.
- **같은 호출 ID의 재호출:** 시작한 실행의 취소를 같은 호출로 다시 보내면 지시가 한 줄 더 적히고 그 기록 시각이 수명 박자의 첫 상태 조회를 늦춘다(`cancel.md` "세션 재호출").
- **장부 조회의 소유자 대조는 SQL에도 있어** 어댑터의 대조가 실제로 갈리는 것은 손상된 장부에서뿐이다. 그 칸(남의 줄, UUID 꼴이 아닌 소유자, 꼴이 틀린 중복 키, 읽을 때마다 바뀌는 칸)은 대역으로만 시험했다.
- **정책 포트의 값은 이 모듈이 정하지 않는다.** 조립이 넣는 정책이 처리기에 그대로 간다.
