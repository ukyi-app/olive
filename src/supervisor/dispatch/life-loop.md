# 수명 순환의 한 박자 (`life-loop.ts`)

배정기 순환의 한 박자다. 끝나지 않은 작업자 실행마다 수명 판단(`nextIntent`, `src/supervisor/scheduler/lifecycle.ts`)의 의도 하나를 옮긴다. **갱신·취소·확정은 장부에 적은 뒤에만 내보낸다. 조회는 장부에 적지 않고**, 내보낸 조회를 결과의 기다리는 조회로 돌려준다(부르는 쪽의 메모리). 장부·접수·연결·시계·난수·서명·내보내기는 포트로, 정책과 앞 박자들의 기억(조회 시각, 싣지 못한 갱신)은 인자로 받는다. 소켓·타이머·시계·난수를 직접 부르지 않는다(시험이 소스를 읽어 지킨다). 쥐는 것은 같은 장부 포트로 박자가 진행 중이라는 표시 하나이고 박자가 돌아오면 지운다(아래 "겹쳐 부르기").

## 공개 면

```ts
lifeTick(ports: LifeLoopPorts, policy: LifecyclePolicy, input: LifeTickInput): Promise<LifeTickResult>

LifeLoopPorts = {
  ledger: Pick<Ledger, "listRuns" | "listInputs" | "instructionTimes" | "settledResult" | "failedStop" | "unansweredInstructions" | "recordRenewInstruction" | "recordStopInstruction" | "recordFinalizeInstruction">
          & Partial<Pick<Ledger, "closedRunFinalizes">>   // LifeLoopLedger. closedRunFinalizes가 없으면 관리자가 닫은 실행에 아무것도 하지 않는다
  intake: Pick<Restorer, "intakeOpen" | "stopGeneration">
  links: LinkGate       // { mayIssue(executorId, "run_renew"): { ok: true } | { ok: false, reason } }, 동기
  clock: Clock          // ports.ts. 장부 시계와 같은 시계
  random: Random        // 요청 ID, nonce
  signer: Signer
  sink: InstructionSink
  beatValid?: () => boolean   // 박자 유효 문. 빠지면 늘 유효(조립은 반드시 넘긴다)
}

LifeTickInput = { lastQueries: { runId: string, at: number }[], unsentRenews: string[] }

LifeTickResult =
  | { kind: "not_run", reason: "clock_unavailable" | "input_malformed" | "stop_generation_unknown" | "policy_rejected" | "tick_in_progress" }
  | { kind: "not_run", reason: "read_unknown", read: "runs" | "inputs" }
  | { kind: "ran", runs: RunOutcome[], pendingQueries: PendingQuery[], halted: "threw" | null, haltedAt: string | null }
```

`LinkGate`는 계약 v1의 `mayIssue`를 그 실행기의 연결과 부르는 순간의 시각(장부와 같은 시계)으로 부른 답이다. 조립이 만든다. `PendingQuery`는 영수증 처리기(`receipts.ts`)의 꼴(요청 ID, 받는 실행기, 물은 실행 ID)이다.

| 실행마다 (`RunOutcome`) | 뜻 |
|---|---|
| `wait` | 판단이 기다림을 냈다. 아무것도 쓰지 않았다 |
| `not_worker` | 세션 실행. 세션의 수명은 세션 계약 작업이 연다 |
| `read_unknown` + `read` | 그 실행의 판단 읽기(`runs`: 실행 줄의 꼴이 틀리거나 같은 실행의 줄이 둘 이상이거나 쓰기 직전의 줄이 아래 "쓰기 직전"의 검증을 지나지 못함, `instruction_times`: 지시 이력, 그리고 확정이 적힌 실행에 확정을 낼 때 그 확정들의 정지 세대를 가르는 `unansweredInstructions`, `inputs`, `result`: `ready_result` 실행의 결과 보관 읽기나 `failed_stopped` 실행의 확정 사실 읽기)가 모름이다. 쓰지도 내보내지도 않았다 |
| `finalize_withheld` + `reason` | 판단이 확정을 냈지만 적지 않았다(아래 "확정"): `not_ready_result`(`cleanup_pending`), `already_recorded`(그 실행에 지금 정지 세대의 확정이 이미 적힘), `outcome_unknown`(`failed_stopped`인데 장부의 사실로 `outcome`을 정하지 못함), `stored_at_unknown`(`outcome`은 정했지만 `failed_stopped`가 된 장부 시각을 모름), `intake_closed`(접수가 닫힘, 정지 포함). 장부를 부르지 않았다 |
| `superseded` + `planned` | 쓰기 직전에 다시 읽은 실행 줄·입력 취소·지시 이력(확정이면 결과 보관이나 확정 사실도)으로 판단하니 계획한 의도(`renew_lease`·`stop`·`finalize`)가 아니었다. 쓰지 않았다. 다음 박자가 그때의 의도를 옮긴다 |
| `beat_closed` + `planned` | 장부 호출 바로 앞에서 본 박자 유효 문이 닫혔다(아래 "쓰기 직전"). 쓰지 않았다 |
| `renew_withheld` + `reason` | 갱신을 적지 않았다: `start_not_accepted`, `deadline_within_margin`, `intake_closed`, `no_connection`(연결 포트가 문자열 `reason`과 함께 거절), `link_unknown`(연결 포트가 던지거나 답이 정의 밖. 문자열 `reason`이 없는 `ok: false` 포함), `margin_lost`(같은 사실로 기록 시각에 잰 여유가 모자람), `clock_unavailable`. 장부를 부르지 않았다 |
| `renew_sent` + `requestId`, `issuedAt`, `leaseUntil`, `executorId` | 갱신을 적고 연결에 실었다(`sent`는 받았다는 뜻이 아니다) |
| `renew_refused` + `reason` | 장부가 거절했다. 지시를 만들지 않았다 |
| `renew_failed` + `failure` | `random_unavailable`. 장부를 부르지 않았다 |
| `renew_record_unknown` + `requestId`, `stopGeneration`, `issuedAt`, `executorId`, `reason` | 장부를 불렀지만 적혔는지 모른다(`threw`: 쓰기 포트가 던짐, `malformed_answer`: 답이 정의 밖). 지시를 만들지 않았다. 적혔다면 이 요청 ID로 적혔다 |
| `renew_recorded_not_sent` + `requestId`, `stopGeneration`, `issuedAt`, `leaseUntil`, `executorId`, `reason`, `delivery` | 장부에는 갱신이 적혔고 전송 성공을 확인하지 못했다(아래 "내보내지 못했을 때") |
| `stop_sent` + `requestId`, `cancelReason`, `issuedAt`, `executorId` | `task_cancel`을 적고 연결에 실었다 |
| `closed_not_started` | 대기 실행을 지시 없이 `not_started`로 닫았다 |
| `stop_refused` / `stop_failed` | 갱신의 같은 이름과 같은 뜻. `stop_failed`에는 `clock_unavailable`도 있다(장부를 부르지 않음) |
| `stop_record_unknown` + 식별값, `cancelReason`, `reason` | `renew_record_unknown`과 같은 뜻의 종료 |
| `stop_recorded_not_sent` + 식별값, `cancelReason`, `reason`, `delivery` | 장부에는 종료가 적혔고 전송 성공을 확인하지 못했다 |
| `finalize_sent` + `requestId`, `issuedAt`, `executorId` | `result_finalize`를 적고 연결에 실었다 |
| `finalize_refused` / `finalize_failed` / `finalize_record_unknown` / `finalize_recorded_not_sent` | 종료의 같은 이름과 같은 뜻(`cancelReason` 없음) |
| `query_sent` + `requestId`, `executorId`, `at`, `cause` | 같은 실행 ID의 `status_query`를 실었다. `at`은 내보내기 포트가 돌아온 뒤에 읽은 시각(읽지 못하면 봉투 시한, 아래 "조회") |
| `query_held` + `lastQueryAt`, `cause` | 마지막 조회부터 `answerTimeoutMs`가 지나지 않아 묻지 않았다 |
| `query_not_sent` + `at`, `cause`, `reason`, `delivery` | 조회를 싣지 못했다. `delivery: "unknown"`이면 기다리는 조회에는 넣었다 |

`cause`는 `intent`(판단이 조회를 냄), `stop_already_recorded`(아래 "이미 적힌 종료"), `result_wait`(판단은 기다림인 `checking` 실행, 아래 "조회") 가운데 하나다. 끝난 실행(`finalized`·`not_started`)은 목록에 없다. 예외는 관리자가 파드 교체로 닫은 실행 가운데 버림 확정의 대상인 실행이고, 목록 끝에 한 항목씩 온다(아래 "닫힌 실행의 버림 확정"). 결과에는 원문·자격 참조의 값·봉투·서명·nonce가 없다(시험이 결과의 JSON에 자격 digest·서명·nonce가 없음을 본다).

## 한 박자의 순서

1. **박자 전체의 전제.** 같은 장부 포트로 진행 중인 박자가 없음(있으면 `tick_in_progress`, 읽기·쓰기 0), 시계(양의 안전 정수), `lastQueries`·`unsentRenews`의 꼴, 정지 세대(0 이상의 안전 정수), `listRuns`, `listInputs`. 하나라도 모름이면 `not_run`이고 아무것도 쓰지 않는다. 실행 ID(UUID)를 읽을 수 없는 줄이 하나라도 있으면 실행 목록 전체가 모름이다. **접수가 닫혀 있어도 박자는 돈다.** 정지는 새 일을 막는 것이고 멈춤을 막는 것이 아니다. 장부도 종료 지시는 정지 중에도 접수가 닫혀도 적고(쓰기 모드 `continue`), 갱신은 새 업무와 같은 전제(접수 허가, 정지 아님)를 본다. 그래서 접수는 갱신·확정 직전에만 본다(확정은 아래 "확정").
2. **쓰기 전의 읽기와 판단.** 끝나지 않은 작업자 실행마다 이어진 입력의 취소 여부와(대기가 아니면) `instructionTimes`를 읽어 `nextIntent`를 부른다. 판단이 정책 검사에서 던지면 `policy_rejected`이고 어느 실행에도 쓰지 않는다. 판단에 쓰는 칸은 꼴을 보고 칸마다 한 번만 읽어 옮겨 적는다(아래 "판단에 쓰는 칸").
3. **의도 하나를 옮긴다.** 실행 순서(`listRuns`의 대기 순번)대로 한 번에 하나씩. 갱신·종료는 쓰기 직전에 그 실행을 다시 읽고 판단을 다시 한다(아래 "쓰기 직전").

| 의도 | 하는 일 |
|---|---|
| `wait` | 없음 |
| `renew_lease` | 아래 "갱신"의 조건을 모두 지난 뒤 `recordRenewInstruction` → `renewDraft` → `sealDraft` → 송신 규칙 → `sink.send` |
| `stop` | 이미 종료 지시가 적힌 실행이면 조회로 간다. 아니면 쓰기 직전의 확인 → `recordStopInstruction`(사유 함께) → 대기 실행이면 끝, 아니면 `stopDraft` → `sealDraft` → `sink.send` |
| `query` | 간격을 지났으면 `statusQueryDraft` → `sealDraft` → `sink.send`. 장부에 쓰지 않는다 |
| `finalize` | 그 실행에 지금 정지 세대의 확정이 아직 적히지 않았고(옛 세대의 확정만 있으면 새 요청 ID로 적는다, 아래 "정지 세대를 건넌 확정"), `ready_result`이거나 `failed_stopped`에서 본문(`outcome`·`stored_at`)이 정해지면(아래 "실패 확정") 쓰기 직전의 확인(접수 포함) → `recordFinalizeInstruction`(`ready_result`는 `outcome: "succeeded"`와 결과 보관의 digest·시각, `failed_stopped`는 `outcome` `failed`·`cancelled`와 digest `null`, `failed_stopped`가 된 장부 시각) → `finalizeDraft` → `sealDraft` → `sink.send`. 그 밖은 `finalize_withheld` |

판단에 넘기는 값: `lease`는 장부가 끝을 아는 임대만(`expiresAt`이 `"unknown"`이거나 지시가 없거나 그 실행이 `unsentRenews`에 있으면 `null`이라 판단은 조회로 간다), `lastInstructionAt`은 `stopping`이면 `lastStopAt`, 결과 쪽 상태면 `lastFinalizeAt`(그 밖의 상태에서 판단은 이 값을 쓰지 않는다), `resultSettled`는 `ready_result` 실행의 결과 보관이 장부에 반영됐을 때만 `true`(아래 "확정"), `cancelRequested`는 이어진 입력의 `cancelled`(입력이 없는 실행은 `false`).

## 판단에 쓰는 칸

- **실행 줄:** `runId`(UUID), `kind`(`worker`·`session`), `state`(장부의 상태 이름), `runGeneration`(0 이상의 안전 정수), `deadlineAt`(양의 안전 정수), `executorId`(빈 문자열이 아닌 문자열), `inputRequestId`(문자열 또는 `null`), `acceptedReceiptId`·`startedReceiptId`(`null` 또는 UUID). 하나라도 꼴이 틀리거나 칸이 없거나 읽다 던지면, 또는 같은 `runId`의 줄이 둘 이상이면 그 실행은 `read_unknown`(`runs`)이다.
- **지시 이력:** 답의 `runId`가 물은 실행과 같고, `lease`는 `null`이거나 `{ issuedAt: 시각, expiresAt: 시각 | "unknown" }`, `lastStopAt`·`lastFinalizeAt`은 `null`이거나 시각. 아니면 `read_unknown`(`instruction_times`). 잘못된 `lastStopAt`이 취소를 조회로 돌리거나, 칸이 빠진 이력이 갱신을 내는 일을 막는다.
- **확정의 정지 세대(`lastFinalizeAt`이 있는 `ready_result`·`failed_stopped` 실행에 판단이 확정을 낼 때만):** `unansweredInstructions()`의 답이 `known: true`이고 `instructions`가 목록이며, 항목마다 `runId`·`action`이 문자열이고, 그 실행의 `result_finalize` 항목은 `stopGeneration`이 0 이상의 안전 정수이고 `rebuild`가 `null`이거나 확정 본문의 꼴(`action: "result_finalize"`, 장부의 `FINALIZE_OUTCOMES` 안의 `outcome`, `succeeded`일 때만 문자열인 `resultDigest`, 0 이상의 안전 정수 `storedAt`)이어야 한다. 아니면 `read_unknown`(`instruction_times`)이고 쓰지 않는다. 어느 실행·세대의 확정인지 모르는 항목을 건너뛰면 지금 세대의 확정을 놓쳐 같은 세대에 둘째 확정을 적고, 본문 칸을 건너뛰면 앞 확정과 다른 본문을 싣기 때문이다. 확정이 한 번도 적히지 않은 실행과 다른 상태의 실행에는 이 읽기를 부르지 않는다: 장부 전체를 읽는 이 읽기의 고장이 갱신·종료·첫 확정을 막지 않게 한다.
- **결과 보관(`ready_result` 실행만):** 실행 줄의 `resultDigest`는 그 상태에서만 읽고 계약의 digest 꼴(소문자 16진수 64자리)이어야 한다(아니면 `runs`). `settledResult(runId)`의 답이 `{ known: true, value: null }`이면 반영 전, 값이면 `runId`가 물은 실행과 같고 `resultDigest`가 digest 꼴이면서 실행 줄의 `resultDigest`와 같고 `storedRef`가 빈 문자열이 아닌 문자열이고 `storedAt`이 시각일 때만 반영됨이다. 그 밖(모름, 던짐, 꼴이 틀림)은 `read_unknown`(`result`)이다. 다른 상태의 실행에는 이 칸과 읽기를 쓰지 않는다: 그 읽기의 고장이 진행 중 실행의 갱신·종료를 막지 않게 한다.
- **입력:** 같은 `requestId`의 줄이 둘 이상이거나 `cancelled`가 불리언이 아니거나 읽다 던지면 그 입력에 이어진 실행은 `read_unknown`(`inputs`)이다. `requestId`를 읽은 줄은 버리지 않는다: 버리면 같은 ID의 다른 줄(`cancelled: false`)만 남아 취소가 갱신으로 바뀐다. `requestId`를 읽지 못한 줄은 어느 입력의 것인지 모르므로 건너뛴다.

## 쓰기 직전

갱신·종료·확정은 쓰기 직전에 `listRuns`·`listInputs`·`instructionTimes`(확정이면 `settledResult`도, 확정이 이미 적힌 실행이면 `unansweredInstructions`도)로 그 실행을 다시 읽고(꼴 검사 같음), 기록에 쓸 시각으로 판단을 다시 부른다. 박자 처음의 읽기 뒤에 다른 박자나 다른 쓰기(소유자 취소, 다른 경로의 종료 기록)가 끼었을 수 있기 때문이다.

- 다시 읽은 것이 모름이면 `read_unknown`이고 쓰지 않는다.
- **다시 읽은 실행 줄을 검증한다.** 실행 세대가 1 이상이고, 지정 실행기가 실행의 종류와 같은 종류의 주체이고(작업자 실행이면 계약 v1 `parsePrincipal`의 `worker_executor`. 세션 실행기 이름이면 틀린 읽기다), 박자 처음에 읽은 줄과 종류·지정 실행기·실행 세대가 같아야 한다. 아니면 `read_unknown`(`runs`)이고 쓰지 않는다. 잘못 읽은 실행기로 연결을 판정해 그쪽에 보내면 지정 실행기에는 닿지 않고 장부만 연장되기 때문이다. 연결 판정보다 먼저 본다.
- 다시 부른 판단이 계획한 의도가 아니면 쓰지 않는다. 사실(상태·기한·취소·지시 시각·임대)이 같고 시각만 흘러 갱신이 조회로 바뀌었으면 `margin_lost`, 사실이 바뀌었으면 `superseded`다. 종료는 그 사이 종료 지시가 적혔으면(`lastStopAt`) `superseded`다.
- **요청 ID를 먼저 만든다.** 순서는 요청 ID → 다시 읽기 → (갱신이면) 접수 → 연결 → 마지막 시계 읽기 → 판단 → 장부 포트 객체·메서드·인자 얻기 → 박자 유효 문 → 장부 호출이다. 마지막 시계 읽기부터 장부 호출까지 박자 유효 문 밖의 포트를 부르지 않고 `await`도 없으므로 기록 시각은 장부에 들어가는 순간과 같다.
- **박자 유효 문(`beatValid`)은 장부 호출 바로 앞에서 본다.** 칸은 부를 때마다 한 번 읽고 포트 묶음을 수신자로 부른다(`send-gate.ts`의 `holdBeatValid`). 이 박자가 아직 유효한가(조립의 박자 기한·끝 코드·장부 건강·허가 폐기)를 묻는 선택 포트다. `true`가 아니거나 던지면 쓰지 않고 `beat_closed`(`planned`: `renew_lease`·`stop`)다. 접수 문과 다르다: 종료는 접수가 닫혀도 적지만 무효인 박자에서는 적지 않는다. 기한을 넘긴 박자가 적은 종료 지시는 답을 기다리는 지시로 남아 다음 감독의 재전송 대상이 되므로, 마지막 외부 호출(시계 읽기)과 장부 포트 객체 얻기 뒤에 본다(그 접근자가 유효 문 뒤에 돌면 그 안에서 흐른 시간을 보지 못한다). 장부 포트 객체·메서드·인자 얻기 → 유효 문 → 호출은 `send-gate.ts`의 `callAfterGate` 하나가 한다. 포트가 빠지면 늘 유효다(이 부품 단독의 쓰임).
- **싣기도 같은 유효 문 뒤에 한다.** 갱신·취소·조회는 재전송·배정과 같은 공유 송신 함수(`send-gate.ts`의 `sendInstruction`, 시작이 아닌 봉투)로만 싣는다: 진입 때 내보내기 포트의 수신 객체·`send`와 박자 유효 문을 한 번씩 읽어 쥐고 → 박자 유효 문 → (갱신이면 마지막 여유 판정) → 쥔 `send` 호출. 이 모듈은 `ports.sink.send`를 직접 부르지 않는다(`life-loop.test.ts` "정적"). 직접 부르면 `send` 접근자 안에서 흐른 시간을 아무 문도 보지 못해 박자 기한 정각 뒤에 포트에 들어가고, 조립의 내보내기 포트는 진입하자마자 조회를 등록부에 넣었다가 철회한다. 유효 문이 닫혔거나 포트를 얻지 못했으면 부르지 않는다: 이미 적은 갱신·종료는 그 기록의 식별값으로 `*_recorded_not_sent`(`beat_closed`·`sink_unavailable`, `delivery: "not_sent"`)로 남고, 조회는 `query_not_sent`이며 기다리는 조회에 넣지 않는다.
- **다시 읽기가 막는 범위.** 앞 항목을 기다리는 동안 끼어든 쓰기(소유자 취소, 다른 경로의 종료 기록, 같은 시각에 겹친 다른 박자의 쓰기)는 막는다. 다른 포트 객체로 겹친 박자(예: 앞 박자가 적고 싣지 못한 갱신을 둘째 박자가 모른 채 다시 갱신), 다시 읽기와 장부 호출 사이의 동기 포트(접수·연결·시계) 안에서 다시 들어온 박자, 마지막 시계 읽기 안에서 일어난 외부 쓰기는 막지 못한다. 박자를 직렬화하고 다른 종료 쓰기와의 순서를 정하는 것은 부르는 쪽의 조건이다(아래 "뒤 조각이 지킬 것"). 코드로 보장하려면 그 쓰기들이 공유하는 직렬화나 장부의 조건부 쓰기가 필요하다.

## 갱신

- **시작 접수 뒤에만.** 실행 줄의 `acceptedReceiptId`나 `startedReceiptId`에 **장부의 영수증 ID(UUID)가 있을 때만** 접수의 증거다. `null`은 접수 없음이고, 칸이 없거나 `undefined`·빈 문자열·다른 꼴이면 줄 전체가 모름이다(위 "판단에 쓰는 칸"). 이 칸은 그 실행의 지정 실행기가 같은 세대로 낸 영수증만 채운다. `preparing`·`running`에는 종료 지시가 없으므로(종료를 적으면 `stopping`으로 가고 돌아오지 않는다) 접수 영수증은 시작 지시의 것이다. 시작 영수증만 먼저 닿아도 실행기가 시작을 받은 것이다. `unansweredInstructions()`를 쓰지 않은 이유: 이미 읽은 실행 줄로 가를 수 있고, 장부 전체를 읽는 그 읽기가 모름이면 모든 실행의 갱신이 막히며, 보고만 있는 실행까지 받은 것으로 넓힐 근거가 없다(넓히지 않는 쪽은 갱신을 덜 낸다).
- **연결.** 기록 직전에 `links.mayIssue(지정 실행기, "run_renew")`를 부른다. `{ ok: true }`가 아니면 적지 않는다(`ok: false`에 문자열 `reason`이 있으면 `no_connection`, 던지거나 그 밖의 답은 `link_unknown`). 장부의 임대는 그대로다. 끊긴 연결에 적은 갱신은 실행기에 닿지 않고 장부만 연장한다(`src/ledger/ledger.md` "기록 전에 연결이 살아 있는지(`mayIssue`)를 본다").
- **작업 기한.** `기록 시각 + RENEW_MARGIN_MS > deadlineAt`이면 내지 않는다(`deadline_within_margin`). 실행기는 임대보다 기한을 먼저 보므로 그런 갱신은 닿기 전에 기한으로 끝날 수 있다. **이 경우에 한해** 갱신 없이도 앞 임대가 기한까지 덮는다: 판단이 갱신을 냈다면 앞 임대는 `기록 시각 + 여유` 뒤에 끝나고, 그 시각은 기한보다 늦다. 기한에 닿으면 판단이 `deadline` 종료를 낸다. 기한이 먼 실행(예: 앞 임대 끝 `T+30000`, 기한 `T+600000`)에는 이 문장이 해당하지 않고 판단대로 갱신한다.
- **기록 직전에 다시 잰다.** 위 "쓰기 직전"의 순서로 다시 읽은 사실과 기록 시각으로 판단·접수·기한을 다시 본다. 기록·봉투의 발행 시각은 그 마지막 시계 읽기다.
- **송신 규칙.** 봉투는 발행 시각부터 기본 수명 전체로 봉하고(`sealDraft`), 공유 송신 함수가 박자 유효 문 바로 뒤·포트 호출 바로 앞에 부르는 마지막 확인(`plainCheck`)에서 장부 시계를 한 번 읽어 `min(앞 임대의 끝, expires_at) − 지금 >= RENEW_MARGIN_MS`(아니면 `renew_margin_lost`)이고 `deadlineAt − 지금 >= RENEW_MARGIN_MS`(아니면 `deadline_within_margin`)일 때만 싣는다. 시작의 마지막 판정과 같은 차례(유효 문 → 시계 → 송신)라, 유효 문 안의 장부 건강·허가 읽기에 쓴 시간까지 이 읽기가 잰다: 유효 문 앞에서 재면 유효 문이 1ms를 쓸 때 여유 12,999ms로 포트에 들어간다. 그 확인이 쓰는 시계 함수와 봉투 시한은 공유 함수를 부르기 전에 쥔다(시계 함수를 얻지 못하면 `clock_unavailable`이고 포트·유효 문을 보지 않는다). 앞 임대의 끝은 이 갱신을 적기 전에 다시 읽은 `lease.expiresAt`이다. 잰 뒤 포트를 부르기까지 `await`가 없다. 시계 읽기 자체에 걸린 시간은 박자 유효 문이 다시 보지 않는다(`send-gate.md` "남는 틈"). **이 판정은 포트를 부르는 시점까지다.** 포트 안에서 실제로 싣기까지의 시간은 이 박자가 재지 못한다(아래 "뒤 조각이 지킬 것").

## 싣지 못한 갱신 (`unsentRenews`)

장부는 적힌 갱신의 끝을 임대로 믿는다(보냈는지의 표시가 없다). 실행기는 그 갱신을 받지 못했으면 앞 임대의 끝에서 닫는다. 그 끝으로 다음 갱신을 고르면, 실행기의 임대가 이미 끝난 뒤에 새 요청 ID의 갱신이 나가고 장부의 끝만 늘어난다.

- **넣는 것:** 결과의 `renew_recorded_not_sent`(어느 `delivery`든)와 `renew_record_unknown`의 실행 ID. 부르는 쪽이 메모리에 쥐고 다음 박자마다 넘긴다.
- **이 박자가 하는 일:** 그 실행의 임대를 판단에 넘기지 않는다. 판단은 `preparing`·`running`에서 조회를 내고 새 갱신을 적지 않는다. 취소·기한의 종료는 그대로 낸다.
- **빼는 때(부르는 쪽이 정한다):** 장부에서 그 실행이 끝났거나(`finalized`·`not_started`) `preparing`·`running`을 떠난 것(종료 영수증, 끊김 표시)을 확인했을 때. 결과 목록에서 사라진 것만으로는 빼지 않는다: 멈춘 박자(`halted`)의 결과에는 멈춘 실행 뒤의 실행이 없고, 그 실행은 장부에서 여전히 `preparing`·`running`일 수 있다. 조회의 답(`status_report`)은 임대 끝을 담지 않으므로 빼는 근거가 아니다. 같은 요청 ID를 다시 실은 재전송도, 실은 시각이 그 갱신의 앞 임대 끝 기준 송신 규칙 안이었음을 확인하기 전에는 빼지 않는다.
- **대가:** 갱신이 실제로는 실렸어도(`delivery: "unknown"`) 그 실행은 더 갱신되지 않고 실행기가 받은 임대의 끝에서 닫힌다. 잃는 것은 그 일이다. 이미 적은 갱신의 끝(예: 47000)과 실행기가 아는 앞 임대의 끝(30000)의 차이는 남지만, 표시를 유지하는 동안 이 박자가 장부의 끝을 **추가로** 늘리지는 않는다. 감독이 다시 뜨면 이 목록은 비지만 복원 3단계가 진행 중 실행을 `unknown_running`으로 옮겨 갱신이 나가지 않는다.

## 조회

- 같은 실행 ID 하나를 지정 실행기에 묻는다. 새 실행 ID를 만들지 않고 장부에 지시 줄을 만들지 않는다.
- **간격의 입력은 부르는 쪽이 준다.** 장부는 조회를 적지 않으므로 마지막 조회 시각은 장부에 없다. 부르는 쪽은 결과의 `query_sent`와 `delivery: "unknown"`인 `query_not_sent`의 `{ runId, at }`을 메모리에 쥐고 다음 박자의 `lastQueries`로 넘긴다. 같은 실행은 마지막 조회부터 판단의 `answerTimeoutMs`가 지나야 다시 묻는다(`query_held`). 감독이 다시 뜨면 비어 있으므로 첫 박자는 곧바로 묻는다. 연결이 없어 싣지 못한 조회는 넘기지 않아도 된다(실행기에 닿지 않았다).
- **간격은 실제로 실은 시각부터 센다.** 결과의 `at`은 내보내기 포트가 돌아온 뒤에 읽은 시각이다. 포트는 돌아오기 전에 실었으므로 실은 시각보다 이르지 않다. 그 시계를 읽지 못하면(시계가 던지거나, 포트 묶음에서 시계 객체를 얻다 던지거나, 꼴이 틀림) **봉투 시한(`expires_at`)을 쓴다.** 포트는 시한 뒤에 싣지 않으므로(`ports.ts` `InstructionSink`) 실은 시각의 확실한 상한이다. 봉한 시각으로 되돌리면 간격이 실제보다 짧아지므로 쓰지 않는다. 대가로 다음 조회는 실은 시각부터 센 것보다 늦어진다(조회 수명 30000ms: 10000에 봉하고 29000에 실으면 `at`은 40000, 다음 조회는 60000부터).
- **실었거나 실렸을 수 있는 조회는 시계와 무관하게 남긴다.** `sent`·`send_threw`·정의 밖의 답이면 시계를 읽기 전에 `pendingQueries`에 넣고 결과에도 항목을 낸다.
- `stopping`의 조회는 판단이 `lastStopAt`부터 `answerTimeoutMs`를 기다린 뒤에 내고, 그 뒤로는 이 간격이 막는다.
- **기다리는 `checking` 실행도 묻는다(`cause: "result_wait"`, D-147).** 판단(`nextIntent`)은 `checking`에 늘 기다림을 낸다(장부의 전이 표가 `checking`에서 확정·조회로 가는 길을 두지 않는다). 이 박자는 그 실행에 같은 실행 ID의 조회를 같은 간격(`answerTimeoutMs`)으로 낸다. 장부에 쓰지 않고 새 계약 메시지도 없다. 그 답의 `failed_stopped`(종료 영수증 ID 그대로)가 결과 검사 박자의 결과 없음 판정 근거다(`result-check.md` "결과 없음 판정"). 간격을 따로 두지 않은 까닭: 판정에 기한이 없어 더 자주 물을 까닭이 없고, 같은 값이면 실행기 하나에 내는 조회의 빈도가 다른 조회와 같다. 반영 전 결과 보고가 있는 실행은 같은 박자의 앞 박자(결과 검사)가 먼저 판정하므로 보통 묻지 않는다. 답이 없어 쌓이는 이 조회의 등록부 항목은 조립이 박자 기록 뒤에 실행마다 최근 3개로 줄이고 그 실행이 `checking`을 떠나면 끝낸다(`result-check.md` "남는 한계").

## 종료

- 사유: 이어진 입력이 취소됐으면 `requested`, 아니면(판단은 취소나 기한일 때만 종료를 낸다) `deadline`. 계약 v1의 `TASK_CANCEL_REASONS` 이름이다. 사유는 쓰기 직전에 다시 읽은 취소 여부로 정한다. **사유를 늘 장부에 함께 적는다.** 빼고 적은 종료 지시는 장부가 본문을 다시 만들 수 없음으로 남기고 같은 요청 ID로 나중에 채울 수도 없다.
- **연결을 보지 않고 적는다.** 종료는 전해야 할 것이 남았다는 기록이다. 연결이 없으면 내보내기가 `no_connection`을 내고 `stop_recorded_not_sent`로 구별된다.
- **이미 적힌 종료.** 그 실행의 `lastStopAt`이 있으면(종료를 적은 뒤 끊겨 `unknown_running`이 된 실행) 새 요청 ID의 종료를 적지 않는다. 장부는 새 요청 ID면 받아 주므로 이 박자가 막는다. 박자 처음에 이미 있었으면 같은 ID로 묻기만 하고(`cause: "stop_already_recorded"`), 쓰기 직전에 새로 보이면 `superseded`다. 앞 지시를 다시 보내는 것은 재전송 조각의 일이다.
- 대기 실행의 취소는 장부가 지시 없이 `not_started`로 닫는다(`closed_not_started`).
- 종료의 머리 `issued_at`은 장부 기록에 넘긴 시각이다(`envelopes.md` "시각 규칙").

## 확정

**`ready_result` 실행은 결과 보관이 장부에 반영됐을 때만, `failed_stopped` 실행은 장부의 사실로 `outcome`을 정할 수 있을 때만 적고 내보낸다(아래 "실패 확정").** 확정 지시는 결과 digest(실패면 `null`)와 보관 시각을 싣고 실행기에 정리를 청한다. 실행기가 결과 보고를 다시 보내지 않게 되는 것은 확정이 아니라 그 보고의 ack다(`src/executor/worker.ts`의 정리 길은 결과 사건의 받음 표시를 세우지 않고, 받음 표시가 없는 사건은 다시 보내며, 그 표시는 ack만 세운다). 확정은 되돌릴 수 없는 정리를 부르므로 아래를 모두 지나야 적는다.

- **`resultSettled`는 장부의 `settledResult`로 정한다.** 판단(`lifecycle.ts`)이 이 값을 보는 곳은 작업자의 `ready_result` 하나이고, `true`이면서 앞선 확정 지시가 없거나 그 답을 기다리는 시간(`answerTimeoutMs`)이 지났을 때 확정을 낸다. `true`의 뜻은 "그 실행의 결과 보고가 저장 자리(`storedRef`)와 함께 장부에 반영됐고 그 digest가 실행 줄의 `resultDigest`와 같다"이고, 장부는 실행 줄과 보고를 한 읽기에서 대조한다(`src/ledger/ledger.md` "스케줄러가 쓰는 읽기"). 상태만으로는 본문이 보관됐는지 모른다: `markResult`는 보고 없이도 `ready_result`로 판정한다. 그래서 보고 없이 판정된 실행, 반영 전 보고만 있는 실행, digest가 다른 보고만 반영된 실행은 `wait`이고, 읽기가 모름이면 `read_unknown`(`result`)이다(위 "판단에 쓰는 칸").
- **본문(`ready_result`).** `outcome`은 `succeeded`, `result_digest`는 결과 보관의 digest(실행 줄과 같다), `stored_at`은 그 보고의 `deliveries.received_at`, 곧 결과 보고 처리기가 보관소와 장부에 함께 넘긴 시각이다(첫 전달이면 보관소 머리의 `storedAt`과 같고, 장부가 거절·모름으로 답해 같은 보고가 다시 오면 보관소의 값보다 늦다). 세 칸을 늘 장부 기록에 함께 넘겨 재전송 박자가 같은 요청 ID로 본문을 다시 만들 수 있게 한다. 실행기는 `succeeded`의 digest가 자기가 보낸 결과와 같을 때만 정리한다.
- **같은 정지 세대에 확정은 한 번만 적는다.** 그 실행의 `lastFinalizeAt`이 있으면 `unansweredInstructions()`에서 그 실행의 확정 지시들의 정지 세대(지시 줄의 `stop_generation`)를 읽는다. 확정 지시는 그 요청 ID의 정리 영수증이 오기 전까지 이 읽기에 남고 정리 영수증은 실행을 `finalized`로 옮기므로, 이 상태의 실행의 확정은 세대와 무관하게 모두 여기 나온다. 지금 세대(박자 처음에 읽은 정지 세대)의 확정이 있으면(답을 기다린 뒤 판단이 확정을 다시 내도) 새 요청 ID의 확정을 적지 않고 `finalize_withheld`(`already_recorded`)다. 장부는 새 요청 ID면 받아 주므로 이 박자가 막는다. 답 없는 확정을 같은 요청 ID로 다시 보내는 것은 재전송 박자의 일이다(`resend.md`). 쓰기 직전에 지금 세대의 확정이 새로 보이면 `superseded`다. 적었는지 모르는 확정(`finalize_record_unknown`)도 다음 박자는 장부의 이력으로 가른다.
- **정지 세대를 건넌 확정은 지금 세대로 한 번 다시 적는다.** 확정을 적은 뒤 정지 세대가 바뀌면(복원기가 권위 기록의 새 세대를 합치고 접수를 다시 연 뒤) 재전송 박자는 옛 세대의 확정을 봉하지 않고(`resend.md` "정지 세대"), 새 세대를 적용한 실행기는 옛 세대 확정으로 정리 영수증을 내지 않는다. 그래서 그 실행에 옛 세대의 확정만 있으면 판단이 확정을 낼 때 지금 세대로 새 요청 ID의 확정을 한 건 적고 싣는다. 본문은 앞서 적은 확정 지시 줄에 고정된 세 칸(`unansweredInstructions`의 `rebuild`)을 그대로 실어 옛 확정과 같고, 요청 ID·정지 세대·발행 시각만 다르다. 발행 시각은 그 기록 시각(판단과 같은 시계)이다. 지금의 장부 사실로 본문을 다시 만들지 않는다: 재기동하면 공유 시계의 하한이 그 프로세스에서 새로 시작해(`src/supervisor/runtime/shared-clock.ts`) 같은 결과를 다른 보고 ID로, 먼저 받은 보고보다 이른 시각에 받을 수 있고, 그러면 `settledResult`가 고르는 보고와 `stored_at`이 바뀐다. 실패 확정도 같다. 그래도 지금 사실로 본문을 정할 수 있을 때만 적는다(`ready_result`는 결과 보관이 반영됨, `failed_stopped`는 확정 사실로 `outcome`·`stored_at`을 정함, 둘 다 쓰기 직전의 근거 대조를 지남). 앞 지시 줄의 본문 칸이 모두 없으면(판 4 전에 적힌 줄, 칸 없이 적힌 줄) 장부에 그 본문이 없어 지금 사실의 본문을 싣고, 칸의 꼴이 틀리면(`outcome`이 계약 밖, digest가 소문자 16진수 64자리가 아님, `stored_at`이 양의 안전 정수가 아님, 성공과 digest 유무가 어긋남. 장부의 공개 쓰기가 받는 꼴과 같다) `read_unknown`(`instruction_times`)이고 쓰기를 부르지 않는다. 그 읽기에서 다른 실행이나 다른 동작의 항목은 실행 ID와 동작만 읽는다: 그 항목의 다른 칸 읽기가 던져도 이 실행의 확정을 막지 않고, 이 실행의 확정 항목 자체의 칸 읽기가 던지면 `read_unknown`이다. 세대를 적용하기 전의 실행기가 옛 확정으로 정리를 예약했다가 마치지 못했으면, 세대 맞춤 뒤 새 확정으로 정리를 마치고 두 확정 요청에 각자의 정리 영수증을 낸다. 장부는 둘째 영수증도 받은 기록만 남기고 ack하며 실행 상태와 첫 정리 증거는 다시 쓰지 않는다(`receipts.md`, `src/ledger/ledger.md` "증거"). 옛 확정의 지시 줄은 지우지 않는다(재전송 박자가 `stop_generation_mismatch`로 건너뛴다). 그 뒤 같은 세대에서는 위의 `already_recorded`로 새로 적지 않고 재전송 박자가 그 요청을 다시 낸다. 실행기가 그 세대를 적용하기 전이면 받지 않으므로(높은 세대는 비상 종료만 받는다) 정리는 세대 맞춤 뒤에 진행된다. 응답 대기는 판단 그대로 `lastFinalizeAt`(세대를 가리지 않는 마지막 확정 시각)부터 세므로, 새 세대의 확정은 옛 확정부터 `answerTimeoutMs`가 지난 뒤의 첫 박자에 나간다. 그 사이 세대를 적용하기 전의 실행기가 옛 확정에 정리 영수증을 내면 그 실행은 `finalized`가 되어 새로 적지 않는다. 세대가 다시 바뀌면 세대마다 한 건이다. 시험: `life-loop.test.ts` "정지 세대를 건넌 확정"(세대 0 확정 → 세대 1 맞춤 → 30·60·90초 뒤 박자에서 지금 세대의 확정은 요청 하나이고 재전송만, 그 정리 영수증으로 자리 해제, 성공·실패 확정 둘 다, 세대 유지 대조군은 재전송만, 0 → 1 → 2, 쓰기 직전 `superseded`, 세대 읽기 모름, 재기동 뒤 다른 보고 ID·이른 시각의 같은 결과에도 본문 그대로, 실패 확정의 본문 고정과 본문 칸 꼴 틀림, 성공 확정 본문 칸의 digest 꼴 밖·보관 시각 0(실제 장부에 적힌 꼴 밖 digest 포함), 다른 실행 항목의 칸 읽기 실패와 대상 항목의 칸 읽기 실패, 지금 결과를 정하지 못하면 적지 않음), `finalize-cleaned.test.ts`(실제 실행기와 감독 답 처리로 두 정리 영수증의 두 순서 × 성공·실패에서 ack 2건, 미확인 0, 증거 표시 없음).
- **접수가 열렸을 때만 적는다.** 장부는 확정을 정지 중에도 접수가 닫혀도 받지만(쓰기 모드 `continue`), 이 박자는 갱신과 같이 쓰기 직전에 접수(`intakeOpen`)를 보고 닫혔으면 `finalize_withheld`(`intake_closed`)다. 정지 중에는 정지 세대를 적용하기 전의 실행기가 받지 않고, 복원 전·허가 폐기 중에는 새 정리를 열 근거가 없다. 정지 세대를 모르면(복원 전) 박자 전체가 돌지 않는다(`stop_generation_unknown`). 접수 확인과 장부 호출 사이에 정지가 적용되면 장부가 정지 세대 대조(`stop_generation_mismatch`)로 거절한다.
- **쓰기 직전의 확인.** 종료와 같은 차례다: 요청 ID → 다시 읽기(실행 줄·입력·지시 이력·결과 보관 또는 확정 사실) → 접수 → 마지막 시계 읽기 → 판단 → 장부 포트 객체·메서드·인자 → 박자 유효 문 → `recordFinalizeInstruction`. 다시 읽은 실행의 상태가 박자 처음과 다르거나, 결과 보관이 없어졌거나 박자 처음과 digest·저장 자리·시각이 다르거나(`ready_result`), 확정 사실이 없어졌거나 박자 처음과 시각·취소·exit가 다르거나(`failed_stopped`), 확정이 그 사이 적혔거나, 판단이 확정이 아니면 `superseded`다. 장부의 답에는 실행 줄이 없으므로 봉투의 받는 쪽·실행 세대는 다시 읽고 검증한 줄의 값이다. 확정의 머리 `issued_at`은 장부 기록에 넘긴 시각이고, 싣기는 다른 지시와 같은 공유 송신 함수로 한다.
- **`cleanup_pending`의 확정은 내지 않는다**(`finalize_withheld`, `not_ready_result`). 확정 뒤 정리 확인(O13)의 일이다. 그 실행은 자리를 쥔 채 남는다.
- **결과 보고가 받아들여진 것은 종료 증명이나 게시 허가가 아니다(계약 v1).** 확정은 자리를 풀지 않는다: 자리는 실행기의 정리 영수증(`receipt_cleaned`)이 `finalized`로 옮길 때 풀린다. 정리를 확인하지 못한 실행기는 `cleanup_pending`으로 자리를 쥔다.

### 실패 확정(D-114)

`failed_stopped` 실행의 본문은 장부 이력에서 온다. 읽기는 장부의 `failedStop` 하나다(`src/ledger/ledger.md` "스케줄러가 쓰는 읽기"). `failed_stopped` 실행에만 읽는다: 그 읽기의 고장이 다른 상태의 갱신·종료를 막지 않는다.

- **`outcome`(`failedOutcome`).** 그 실행에 사유 `requested`의 취소 지시(`task_cancel`)가 적혔거나 종료 영수증 `exit`가 `cancelled`면 `cancelled`. 둘 중 하나만 맞아도 `cancelled`라 취소 쪽을 먼저 본다. 그 밖의 `exit`(`deadline`·`failed`, 그리고 `completed`로 `checking`이 된 뒤 결과 없음 판정 `markResult(null)`로 `failed_stopped`가 된 실행)는 `failed`다. `markResult(null)`을 부르는 자리는 결과 검사 박자의 결과 없음 판정 하나다(실행기가 그 종료에 대해 `failed_stopped`라고 답했을 때만, `result-check.md` "결과 없음 판정"). 그 답이 오지 않는 `checking`은 이 확정에 닿지 않고 자리를 쥔다. `exit`는 장부가 종료 확인 영수증을 반영할 때 실행 줄에 함께 적은 값이다(판 8, D-124). 그래서 영수증이 곧바로 `failed_stopped`로 옮긴 실행도 확정을 적고, 실행기의 정리 영수증이 `finalized`로 옮기면 자리가 풀린다(실행기가 연결돼 있고 확정 뒤 정리를 확인해야 한다, 아래 "확정 뒤 정리 확인을 잇는다").
- **`cancelled`는 사용자가 취소했다는 뜻이 아니다.** 실행기는 사유 `requested` 밖의 취소 지시(`budget`·`emergency_stop`)에도, 준비·자격·spawn 사이에 정지 세대가 바뀌어 띄우지 않고 끝낸 실행에도 `exit` `cancelled`를 낸다(`src/executor/worker.ts`의 `launchBlocked`·`onCancel`). 그래서 취소 지시가 없거나 `requested`가 아닌 실행도 `exit`만으로 `cancelled` 확정과 정리를 받는다. D-114의 두 조건 가운데 영수증 조건 하나로 충분하므로 그대로 둔다.
- **정하지 못하면 적지 않는다**(`finalize_withheld`). `outcome_unknown`: 사유 없이 적힌 취소 지시(판 4 전의 줄, 사유를 넘기지 않은 기록)는 `requested`였을 수 있어, `exit`가 `cancelled`가 아니면 정하지 못한다. 장부가 `exit`를 모르는 줄(아래, `src/ledger/ledger.md`의 `failedStop`)도 `cancelled`였을 수 있어, 사유 `requested`의 취소 지시가 없으면 정하지 못한다. `stored_at_unknown`: `outcome`은 정했지만 `failed_stopped`가 된 장부 시각을 모른다(아래). 둘 다 그 실행은 자리를 쥔 채 남는다.
- **`exit`·실패 시각 칸이 빈 줄.** 판 8 전에 종료 확인을 받거나 `failed_stopped`가 된 줄, 원 SQL로 그 칸 없이 적은 줄이다(장부 코드는 늘 함께 적는다).
  - **판 8 전에 `completed`로 `checking`이 되고 판 8 뒤에 결과 없음으로 판정된 줄**은 실패 시각 칸이 있어 `exit`를 `completed`로 읽는다. 사유 `requested`의 취소 지시가 있으면 `cancelled`, `completed`로 읽었고 `requestedCancel === false`(취소 지시가 없거나 다른 사유뿐)면 `failed`, 사유 없는 취소 지시만 있으면(`requestedCancel === null`) 정하지 않는다(`outcome_unknown`).
  - **판 8 전에 `failed_stopped`가 된 줄**은 확정을 보류하고 자리를 쥔다(main과 같다). 실패 시각도 `exit`도 모르기 때문이다: 사유 `requested`의 취소 지시가 있으면 `stored_at_unknown`, 그 밖(취소 지시가 없거나 다른 사유뿐이거나 사유 없는 지시만 있음)은 `outcome_unknown`. `updated_at`이 종료 확인 영수증을 받은 시각과 같아도 그 시각으로 보지 않는다: 감독이 다시 뜨면 공유 시계의 하한이 0부터라(`src/supervisor/runtime/shared-clock.ts`) 늦은 결과 없음 판정 뒤의 예산 기록(`recordBudget`)이 영수증 시각을 다시 적을 수 있고, 그 장부는 판정이 영수증과 같은 시각인 장부와 모든 표가 같다. 시각으로 `completed`를 추론하지 않는 까닭도 같다: `cancelled`로 곧바로 끝난 뒤 예산이 적힌 실행을 `failed`로 확정하지 않기 위해서다.
- **`stored_at`은 실행 줄이 `failed_stopped`가 된 장부 시각이다.** 판 8부터는 그 전이와 같은 UPDATE가 `runs.failed_stopped_at`에 적고 그 뒤로 바뀌지 않는다. `updated_at`으로 읽지 않는다: 예산 기록 같은 뒤 쓰기가 상태와 무관하게 그 칸을 바꾼다. 실행기는 `succeeded`가 아닌 확정의 `stored_at`·digest를 대조하지 않는다(`src/executor/worker.ts`의 정리 길). 확정을 적으면 본문 세 칸이 지시 줄에 고정되므로, 뒤 전이(`finalized`·`cleanup_pending`)가 `updated_at`을 바꿔도 재전송의 본문은 같다.
- **같은 정지 세대에 한 번, 접수가 열렸을 때만.** `already_recorded`·정지 세대를 건넌 확정·`intake_closed`·쓰기 직전의 확인은 `ready_result`와 같다. `already_recorded`를 `outcome_unknown`·`stored_at_unknown`보다 먼저 본다.

### 닫힌 실행의 버림 확정(D-159의 C-2)

관리자가 파드 교체로 닫은 실행(`not_started` + `operator_closures`의 `pod_replaced` 줄, D-91·D-96)은 감독 장부에서는 끝났지만 실행기 저장소에는 그 실행의 기록이 남을 수 있다. 다시 뜬 실행기가 진행 중 기록을 다시 세어 `failed_stopped`·`ready_result`로 맺어도 확정이 오지 않으면 `finalized`가 되지 않고, 그런 기록이 `STATUS_MAX_RUNS`(8)개 쌓이면 그 실행기는 새 시작을 받지 않는다(README "관리자 닫기 뒤 실행기 저장소에 남는 기록"). 그래서 이 박자는 그 실행에도 확정을 한 번 적고 내보낸다.

- **읽기.** 실행 목록에 관리자 닫기 근거가 있는 작업자 `not_started` 줄(`closedByOperator`)이 하나라도 있을 때만 장부의 `closedRunFinalizes()`를 읽는다(`src/ledger/ledger.md` "답을 받지 못한 지시"). 이 박자 안에서 그 읽기가 모름을 돌려주면 닫힌 실행만 `read_unknown`(`instruction_times`)으로 만들고 다른 실행의 갱신·종료·확정을 막지 않는다. 다만 실제 장부에서 읽기가 고장 나면(SQLite 오류 등) 장부의 공통 고장 처리가 쓰기 허가를 거두고(`src/ledger/ledger.ts`의 `#read`, `health().writable`이 `false`) 접수도 닫히며, 조립은 그 상태를 보고 감독 전체 박자를 멈춘다(`src/supervisor/runtime/boot.ts`의 `haltReason`). 그래서 실제 운영에서 그 읽기의 고장은 다른 실행의 갱신·종료·확정도 멈춘다. 포트에 그 읽기가 없으면(이 부품 단독의 쓰임) 닫힌 실행에는 아무것도 하지 않는다. 조립은 실제 장부를 넘기므로 늘 있다.
- **대상과 결과의 항목.** 대상은 그 읽기가 정한다: `pod_replaced`로 닫았고, 그 실행의 영수증·보고를 하나라도 받았고, 정리 영수증은 하나도 받지 않았고, 확정 멈춤 근거(장부 판 10의 `finalize_waivers`)가 없는 실행. 대상이 아닌 닫힌 실행(저장소 비움 닫기, 영수증을 받은 적 없음, 정리 영수증을 받음, 확정을 멈춤)은 지금처럼 결과에 항목이 없다. 대상의 지정 실행기·실행 세대가 실행 목록의 줄과 다르면 `read_unknown`(`runs`)이다.
- **본문.** `outcome`은 `failed`(관리자 닫기는 늘 실패, D-94. 장부도 닫힌 실행에는 `failed`만 받는다), `result_digest`는 `null`, `stored_at`은 근거 줄의 닫은 시각(`closedAt`)이다. 실행 줄이 실패로 끝난 장부 시각이라는 뜻이 실패 확정(D-114)의 `stored_at`과 같다. 실행기는 `succeeded`가 아닌 확정의 `stored_at`을 대조하지 않는다.
- **한 번, 세대마다 한 건.** 지금 정지 세대의 확정이 적혔으면 `finalize_withheld`(`already_recorded`)이고 새로 적지 않는다. 답 없는 확정은 재전송 박자가 같은 요청 ID로 다시 낸다(`resend.md` "닫힌 실행의 확정"). 옛 세대의 확정만 있으면 위 "정지 세대를 건넌 확정"과 같이 지금 세대로 새 요청 ID의 확정을 한 건 적고, 본문은 앞 지시 줄의 세 칸 그대로다(칸이 모두 없으면 위 본문). 정리 영수증을 하나라도 받으면 대상에서 빠지므로 다시 적지도 보내지도 않는다.
- **확정 멈춤(D-173 출구, 장부 판 10).** 실행기가 그 확정의 정리 영수증을 낼 기록이 없으면(칸이 없는 옛 기록, 같은 파드의 기록, 실행기 저장소를 비움: `resend.md` "닫힌 실행의 확정"의 "남는 한계") 정지 세대가 바뀔 때마다 이 박자가 옛 실행기 이름 앞으로 새 확정을 한 건씩 더 적는다. 관리자가 그 실행기 저장소를 비우고 새 저장소 ID로 작업자 파드를 새로 띄운 뒤(닫은 시각 이후에 뜬 파드) 관리 명령 `waive-finalize`로 근거를 남기면 그 실행은 대상에서 빠져 새 확정도 재전송도 없다. 실행 줄·자리는 그대로다(`src/ledger/ledger.md` "닫힌 실행의 확정 멈춤"). 다시 읽기가 대상의 사라짐을 보면 위의 `superseded`다. 시험: `test/ledger/finalize-waiver.test.ts`(옛 기록 반복 보고 → 닫힘 → 재전송 → 저장소 비움 → 멈춤 → 세대를 건너도 새 확정 없음, 멈춤 전후 실행 줄·점유·자리 같음).
- **쓰기 직전의 확인.** 확정과 같은 차례다: 요청 ID → 다시 읽기(`closedRunFinalizes()`) → 접수(닫혔으면 `intake_closed`) → 마지막 시계 읽기 → 판단 → 장부 호출. 다시 읽은 대상이 없어졌거나, 지금 세대의 확정이 그 사이 적혔거나, 지정 실행기·실행 세대·닫은 시각·앞 본문이 박자 처음과 다르거나, 지정 실행기가 작업자 실행기의 주체가 아니면 `superseded`다. 결과의 종류는 확정과 같다(`finalize_sent`·`finalize_refused`·`finalize_failed`·`finalize_record_unknown`·`finalize_recorded_not_sent`).
- **실행기 쪽.** 실행기는 `not_started`·`failed_stopped`·`ready_result` 기록의 `succeeded`가 아닌 확정을 결과 대조 없이 받아 정리하고 `receipt_cleaned`로 `finalized`가 된다(`src/executor/worker.ts`의 `MAY_CLEAN`). 감독 장부는 그 영수증을 닫힌 실행의 늦은 영수증으로 받아 ack한다(실행 줄은 `not_started` 그대로). 실행기 저장소의 기록이 `unknown_running`이면 정리 상태가 아니라 받지 않고 재전송이 답 없이 이어진다. 다른 파드가 접수한 기록은 새 파드의 실행기가 기동 때 다시 세어 `failed_stopped`로 맺으므로(D-159의 C-1, README "관리자 닫기 뒤 실행기 저장소에 남는 기록") 그 뒤의 재전송으로 정리된다. 칸이 없는 옛 기록과 같은 파드의 기록은 남는다.
- 시험: `test/supervisor/dispatch/closed-run-finalize.test.ts`(한 번 적기와 `already_recorded`, 재전송 둘과 정리 영수증 뒤 멈춤, 저장소 비움 닫기·영수증 없는 닫기는 대상 밖이고 늦은 영수증 뒤에 대상, 세대를 건넌 한 건과 옛 확정의 `stop_generation_mismatch`, 실제 실행기로 정리·ack·다시 붙은 뒤의 한 번 정리·새 시작).

## 겹쳐 부르기

- **호출 계약: 박자는 겹쳐 부르지 않는다.** 앞 박자가 돌아온 뒤에 다음을 부른다.
- **모듈이 알아채는 범위:** 같은 장부 포트 객체(`ports.ledger`)로 박자가 진행 중이면 다음 호출은 읽기·쓰기 없이 `not_run`/`tick_in_progress`다. 다른 포트 객체로 같은 장부를 겹쳐 부르면 알아채지 못한다. 위 "쓰기 직전"의 다시 읽기는 앞 항목을 기다리는 동안 끼어든 쓰기만 막고, 다른 포트 객체로 겹친 박자·동기 포트 안의 재진입·마지막 시계 읽기 안의 외부 쓰기는 막지 못한다(위 "다시 읽기가 막는 범위").
- **닫지 못하는 것:** 같은 장부 파일을 다른 프로세스가 동시에 다시 읽고 쓰는 경우. 감독은 장부를 한 프로세스만 연다는 전제다.
- 정지 세대는 박자 처음에 한 번 읽는다. 박자 중에 세대가 바뀌면 갱신·종료 쓰기는 장부가 `stop_generation_mismatch`로 거절하지만, 그 박자의 조회는 처음의 세대를 싣는다.

## 박자가 멈출 때

- **읽기의 실패는 그 실행의 결과다.** 실행 줄·이력·입력의 칸을 읽다 던지면 그 실행은 `read_unknown`이다(실행 ID를 읽지 못하면 목록 전체가 모름).
- **포트의 예외는 그 항목의 결과다.** 난수는 `*_failed`의 `random_unavailable`, 쓰기 포트가 던지면 `*_record_unknown`(`threw`), 서명·내보내기는 `*_recorded_not_sent`(`seal_threw`·`send_threw`. 내보내기 포트나 그 `send`를 얻다 던지면 부르지 않았으므로 `sink_unavailable`), 시계는 `clock_unavailable`, 연결 포트는 `link_unknown`. 박자는 다음 실행을 본다.
- **쓰기 뒤의 포트 접근은 예외 처리 안에 있다.** 시계는 포트 묶음에서 시계 객체를 얻는 일까지 `clock_unavailable`로, 서명·난수는 `seal_threw` 등으로 그 항목의 결과가 된다. 내보내기는 언제 던졌는지로 가른다: 포트 객체나 그 `send`를 **얻다** 던지면 부르지 않았으므로 `sink_unavailable`(`delivery: "not_sent"`), 얻은 `send`를 **부른 뒤** 던지면 `send_threw`(`delivery: "unknown"`, 실렸을 수 있다). 종료의 `stop_sent`는 내보내기 전에 확보한 받는 쪽을 쓴다(포트가 넘겨받은 봉투를 고쳐도 다시 읽지 않는다).
- **그래도 장부 쓰기를 부른 뒤 던지면**(답의 칸 getter 등) 남은 실행을 하지 않고 `halted: "threw"`, `haltedAt`은 그 실행이다. 그 실행의 항목은 쓰기 전에 확보한 식별값(실행 ID, 요청 ID, 정지 세대, 기록 시각, 지정 실행기)으로 결과에 남고, 내보내기의 결과가 정해질 때까지 단계에 맞는 항목을 붙든다: 성공(`ok: true`)을 읽기 전이면 `*_record_unknown`(`threw`), 답의 칸을 읽는 중이면 `*_recorded_not_sent`(`ledger_answer_malformed`, 대기 실행의 종료면 `closed_not_started`), 봉투를 준비하는 중이면 `*_recorded_not_sent`(`draft_threw`, `not_sent`), 내보내기를 부른 뒤면 `*_recorded_not_sent`(`send_threw`, `delivery: "unknown"`). 그래서 갱신은 어느 줄에서 던져도 결과의 두 미송신 종류에 들어가고, 부르는 쪽이 `unsentRenews`를 만들 수 있다. 그 전까지의 결과와 `pendingQueries`는 그대로다.

## 내보내지 못했을 때

장부에 적은 뒤의 실패는 `*_recorded_not_sent`이고 새 요청 ID로 다시 만들지 않는다.

| `reason` | `delivery` |
|---|---|
| `ledger_answer_malformed`, `draft_threw`, 초안의 거절 이름, `seal_threw`, `sealDraft`의 거절 이름(`field`·`sealReason` 함께), `clock_unavailable`, `renew_margin_lost`, `deadline_within_margin`, `check_malformed`(갱신의 마지막 여유 판정 답이 `null`도 그 판정의 거절도 아님. 공유 함수가 싣지 않는다) | `not_sent` |
| `beat_closed`, `sink_unavailable` | `not_sent`: 공유 송신 함수가 포트를 부르지 않았다(박자 유효 문이 닫힘, 포트의 수신 객체나 `send`를 얻지 못함) |
| `no_connection`, `too_late_to_send` | `not_sent` |
| `send_threw`, `send_answer_malformed` | `unknown`: 포트가 연결에 실었는지 모른다 |

## D-89의 한계(감독이 믿는 끝은 추정이다)

계약 v1의 갱신에는 영수증이 없어, 장부가 믿는 임대의 끝은 감독의 추정이다(`src/ledger/ledger.md` "갱신 뒤의 임대"·"남는 한계"). 이 박자가 줄이는 것: 시작 접수 영수증이 장부에 닿기 전에는 갱신을 적지 않아 "실행기가 모르는 실행으로 거절하고 장부만 연장되는" 경우를 막고, 지정 실행기의 연결이 지시를 낼 수 없으면 적지 않고, 기록 직전(그 시각으로 다시 읽은 사실)과 포트를 부르기 직전에 여유와 작업 기한을 다시 재어 늦은 갱신을 적거나 싣지 않고, 앞 항목을 기다리는 동안 끼어든 쓰기가 같은 실행에 두 번째 지시를 적지 않게 하고, 쓰기 직전의 줄이 실행 세대 0이거나 실행 종류와 다른 종류의 실행기를 가리키거나 처음 읽은 줄과 식별값이 다르면 적지 않고, 부르는 쪽이 싣지 못했다고 넘긴 갱신의 끝으로 다음 갱신을 고르지 않고, 끝을 모르면 갱신 대신 같은 실행을 묻는다. 줄이지 못하는 것: 실행기가 이미 끝났는데(기한, 앞 임대의 만료, 자연 종료) 그 종료 영수증이 장부에 닿기 전이면 판단은 실행을 `running`으로 보고 갱신을 계속 적고, 장부의 끝은 실제보다 늦어진다. 연결에 실은 뒤 전달 중에 사라진 갱신, 포트를 부른 뒤 실제로 싣기까지 늦어진 갱신, 연결 포트가 살아 있다고 답한 직후에 끊긴 연결도 장부에는 믿는 끝으로 남는다. 다른 포트 객체로 겹친 박자, 동기 포트 안의 재진입, 마지막 시계 읽기 안의 외부 쓰기는 다시 읽기가 막지 못한다(위 "다시 읽기가 막는 범위"). 입력의 `unsentRenews` 칸을 통째로 빠뜨리면 박자는 `input_malformed`로 돌지 않는다. 칸은 있지만 싣지 못한 갱신의 실행 ID가 빠지면 그 갱신의 끝으로 다음 갱신을 고를 수 있다. 자리는 종료 확인까지 쥐므로 일이 겹치지는 않고 그만큼 늦게 풀린다.

## 이 박자가 하지 않는 것

`cleanup_pending`의 확정과 확정 뒤 정리 확인(O13), 결과 검사와 판정(`markResult`), 재전송(답 없는 지시를 같은 요청 ID로 다시 보내기), 영수증·보고의 처리, 배정·시작, 연결 상실의 반영(끊긴 실행기의 실행을 모름으로 옮김), 세션 실행의 수명, 비상 정지의 종료.

## 뒤 조각이 지킬 것

- **박자를 직렬화한다.** 앞 박자가 돌아온 뒤에 다음을 부르고(다른 포트 객체로도, 포트 안에서 다시 들어와서도 부르지 않는다), 같은 장부는 한 프로세스만 연다. 이 박자의 다시 읽기는 앞 항목을 기다리는 동안 끼어든 취소·종료 쓰기만 받아 낸다. 같은 실행에 종료를 적는 다른 경로(비상 정지 등)와의 순서는 그 조각이 정한다(동기 포트나 마지막 시계 읽기 안에서 일어난 쓰기는 이 박자가 보지 못한다).
- **`unsentRenews`를 넘긴다.** `renew_recorded_not_sent`·`renew_record_unknown`의 실행 ID를 쥐고 넘기고, 위 "빼는 때"에만 뺀다(장부의 상태를 확인한다. 결과 목록에서 사라진 것만으로는 빼지 않는다). 상태 보고에는 임대 끝이 없으므로 조회를 보냈다는 사실만으로 신뢰를 되돌리지 않는다. 재시작은 복원 3단계의 `unknown_running` 전이를 따른다.
- **`links`를 실제 연결로 잇는다.** 그 실행기의 `Link`와 부르는 순간의 시각으로 계약 v1의 `mayIssue`를 부르고, 동기로 답한다.
- **내보내기 포트가 갱신의 송신 규칙을 싣는 순간에 다시 본다.** 이 박자는 포트를 부르기 직전(박자 유효 문 뒤)에 재지만 포트 안의 대기(연결 쓰기 등)는 재지 못한다. 실제 적재 시각까지 13000ms 여유를 지키려면 포트가 봉투마다 "이 시각 뒤에는 싣지 않음"(`min(앞 임대의 끝, expires_at, deadlineAt) − RENEW_MARGIN_MS`)을 받아 적재 직전에 대조해야 한다. 그 칸(예: `send(envelope, { notAfter })`)은 `ports.ts`의 꼴을 바꾸는 일이라 이 PR에 없다. 그 전까지는 포트가 대조부터 싣기까지를 지연 없이 끝내고, 그 지연은 조립이 책임진다.
- **기다리는 조회를 싣기 전에 등록한다.** 조회의 답은 박자가 결과를 돌려주기 전에 올 수 있다. 결과의 `pendingQueries`를 받은 뒤에 영수증 처리기에 더하면 그 사이 온 정상 답이 `unknown_query`로 버려진다. 내보내기 포트가 싣기 직전에 그 조회를 처리기에 등록하거나, 결과가 반영될 때까지 그 답을 보관한다.
- **`lastQueries`를 넘긴다.** 결과의 `at`(실은 뒤의 시각, 또는 봉투 시한)을 쓴다. 넘기지 않으면 조회가 필요한 실행을 박자마다 묻는다.
- **실행별 연결·정지 세대를 실행기와 맞춘다.** 정지 중의 종료는 장부의 지금 세대를 싣는다. 실행기가 그 세대를 적용하기 전이면 `requested`·`deadline` 종료를 받지 않는다(높은 세대는 `emergency_stop`만 받는다). 세대 맞춤과 비상 종료는 다른 조각이고 기존 경로를 쓴다. 재전송은 장부의 기존 요청 ID와 본문을 쓴다.
- **`halted`를 본다.** `threw`이면 앞 결과를 반영하고, 멈춘 실행(`haltedAt`)과 결과 목록에 없는 실행을 장부에서 다시 대조한다. `*_record_unknown`은 장부를 다시 읽어(종료는 `unansweredInstructions`의 그 요청 ID, 갱신은 `instructionTimes.renewIssued`의 발행 시각) 적혔는지 가린다.
- **보고 없는 판정은 결과 검사 박자가 한다.** 결과 보고가 있는 `checking`의 판정과, 실행기가 그 종료에 대해 `failed_stopped`라고 답한 `checking`의 결과 없음 판정(`markResult(null)`, 기한 없음)은 결과 검사 박자(`result-check.md`)가 같은 박자에서 이 박자 앞에 한다. 이 박자는 그 답을 받을 조회(`result_wait`)만 낸다. 결과 없음 판정은 `failed_stopped`로 옮겨 위 "실패 확정"으로 간다. `exit`가 `completed`라 사유 `requested`의 취소 지시가 있으면 `cancelled`, 취소 지시가 없거나 다른 사유뿐이면 `failed`, 사유 없는 취소 지시만 있으면 정하지 않는다(`outcome_unknown`. 위 "`exit`·실패 시각 칸이 빈 줄"의 판 8 뒤 판정과 같은 조건). 성공 확정은 `ready_result`에서만 열리고 그 상태는 `markResult`만 만든다. `reportId`는 필수가 아니다: 같은 digest의 결과 보고가 판정 전에 적혀 있으면 판정이 함께 반영하고, 판정 뒤에 오면 장부가 적자마자 반영한다. 결과 보고가 하나도 없이 digest로 판정하면 성공 확정은 열리지 않는다.
- **확정 뒤 정리 확인을 잇는다(O13).** 실행기가 작업 폴더를 지우지 못하면 `cleanup_pending`으로 자리를 쥐고, 이 박자는 그 상태의 확정을 다시 내지 않는다.
- **박자를 되풀이해 부른다.** 갱신을 낼 수 있는 구간은 기본값에서 7000ms라(`ledger.md` "판단을 갱신 구간 안에서 부른다") 그 안에서 여러 번 부른다.
