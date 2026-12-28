# 자격 값 보내기 (`credential-send.ts`)

감독이 접수된 시작(작업 시작 `task_start`, 세션 시작 `session_start`)마다 그 접수 영수증이 온 연결로 자격 값 틀(`src/transport/framing.ts`의 `encodeCredentialFrame`)을 한 번 보낸다. 모델 계정의 토큰 값이 감독 밖으로 나가는 유일한 길이다(D-95: 같은 상호 TLS 연결에 값만 담는 틀, 실행기는 서명된 시작 지시의 지문과 맞을 때만 쓴다). 소켓·시계·계정 파일·장부는 포트로만 닿고, 타이머와 난수를 쓰지 않는다. 연결에 쓰는 것은 감독 연결 서버의 `writeFrame` 하나다(`src/supervisor/transport/server.md` "틀 쓰기 면").

## 보장 넷

이 모듈이 주장하는 것은 아래 넷뿐이다. 시험은 `test/supervisor/dispatch/credential-send.test.ts`(가짜 서버·장부·계정 파일, 그리고 실제 서버의 루프백 하나)와 `test/supervisor/accounts/credential-borrow.test.ts`다.

1. **그 연결에서 검증되고 장부가 받은 시작의 접수 영수증(`receipt_accepted`, `instruction`이 `task_start`·`session_start`)에만, (연결, 실행)마다 많아야 한 번 보낸다.** 장부의 결과가 `ack`·`applied_without_ack`가 아니거나, 영수증이 `receipt_accepted`가 아니거나, 접수한 지시가 시작이 아니거나(사유 이름 `not_task_start`), 결과의 영수증 ID가 받은 봉투의 `receipt_id`와 다르면 기억도 읽기도 하지 않는다(`ignored`). (연결, 실행)의 기억에는 계정 파일을 읽기 **전에** 넣는다: 같은 연결의 두 영수증이 읽기를 기다리는 동안 겹쳐도 하나만 읽고 하나만 넘긴다. 그 연결이 지금 그 주체의 인정된 연결인지는 서버가 쓰기 앞에서 본다(아니면 넘긴 바이트 0).
2. **쓰기 바로 앞(`lastCheck`)에서, 계정 파일 읽기의 `await` 뒤에 바뀌었을 수 있는 것을 모두 다시 본다.** 정지 세대(읽기 앞에서 본 값과 같고 `null`이 아님), 접수(`intakeOpen() === true`), 장부 실행 줄(동기로 다시 읽어 지정 실행기가 이 주체, 접수한 지시와 짝인 실행 종류, `preparing`, 접수 영수증 있음, 종료·정리 영수증과 결과 없음, 지문이 읽은 값의 지문과 같음), 시계와 작업 기한(지금 < `deadlineAt`). 하나라도 아니면 그 이름을 돌려주고 서버는 넘기지 않는다(넘긴 바이트 0). 연결의 인정은 서버가 `lastCheck` 앞뒤로 본다.
3. **값은 계정 파일을 다시 읽어 얻고, 실행 줄의 지문(`credential.digest`)과 같을 때만 보낸다.** 읽기는 `credential-ref.ts`의 `borrowCredentialValue` 하나이고, 참조를 만들 때와 같은 포트·같은 경로 규칙(그 계정 폴더 안의 그 방식의 키)으로 소속을 본다. 상한은 정책의 `maxBytes`이고, 그 값이 `CREDENTIAL_MAX_BYTES`(16,384)보다 크면 읽지 않는다(`limit_above_frame`). **가짜 값을 받는 역할(`roles/policy.ts`의 `credential: "placeholder"`)에는 파일을 읽지 않고 고정 가짜 값을 보낸다.** 참조와 값을 `role-credential.ts`가 함께 만들고, 실행 줄의 지문이 가짜 값의 것이 아니면 `digest_mismatch`로 보내지 않는다. 실행 줄의 역할이 표에 없으면 `policy_invalid`다.
4. **값과 틀 원문은 결과·관측·장부·재전송·예외 메시지에 없고, 넘긴 틀은 `settled` 뒤에 값과 틀을 0으로 채운다.** 넘기지 못한 길에서는 그 자리에서 채운다. 정리는 한 번 가드를 지나 한 번이다. 결과와 관측 타입에는 바이트 칸이 없다(정적 시험). 포트(서버·장부·복원기·시계·계정 파일·관측)가 던지거나 포트가 준 객체의 칸을 읽다 던져도 이름으로 끝내고, 던진 예외의 문구를 결과·관측에 싣지 않는다. 포트가 준 객체의 칸(실행 줄의 `credential`·`deadlineAt`, 파일 답의 `kind`·`bytes`, 서버 답의 `kind`·`reason`·`refusal`)은 보호된 블록 안에서 한 번씩 꺼낸다. 이 조건에서 `onReceipt`는 던지지 않고 거절된 약속을 내지 않는다. `ports`와 `policy` 객체 자체, `forward`·`outcome`을 뺀 인자는 조립이 만든 평범한 값이어야 한다.

## 공개 면

```ts
createCredentialSender(ports: CredentialSendPorts): CredentialSender

CredentialSender = {
  onReceipt(forward: ForwardInput["forward"], outcome: ReceiptOutcome): Promise<CredentialSendResult>
  forgetConnection(connection: number): void
}

CredentialSendPorts = {
  server: Pick<ConnectionServer, "writeFrame">         // 영수증이 온 그 서버 객체
  ledger: Pick<Ledger, "getRun">                        // handleForward가 쓴 그 장부 객체(동기 읽기)
  gate: Pick<Restorer, "stopGeneration" | "intakeOpen"> // 부르는 순간의 복원기
  clock: Clock                                          // 장부와 같은 시계
  files: CredentialFiles                                // 계정 파일 포트
  policy: CredentialRefPolicy                           // 계정 폴더 정책(maxBytes ≤ 16,384)
  sessionAccount?: (ref) => 까닭 | null                 // 세션의 계정을 지금도 쓸 수 있는가(동기 읽기). 계정을 고르는 감독만 넘긴다
  observe?: (note: CredentialSendNote) => void          // 기록. 던져도 무시
}
```

| `CredentialSendResult` | 뜻 | 계정 파일 | 값 버퍼 |
|---|---|---|---|
| `ignored`(`reason`: `CREDENTIAL_SEND_IGNORED`) | 대상이 아니다 | 읽지 않음 | 없음 |
| `already_sent` | 이 (연결, 실행)은 이미 한 번 시도했다 | 읽지 않음 | 없음 |
| `blocked`(`reason`: `CREDENTIAL_SEND_BLOCKS`) | 읽기 앞의 확인에서 막혔다 | 읽지 않음 | 없음 |
| `unreadable`(`reason`: `CREDENTIAL_BORROW_REFUSALS`) | 값을 얻지 못했다(지문 불일치 `digest_mismatch` 포함) | 읽었을 수 있음 | `borrowCredentialValue`가 0으로 채움 |
| `frame_failed`(`reason`: 틀의 거절 이름) | 틀을 만들지 못했다 | 읽음 | 그 자리에서 0 |
| `not_written`(`reason`: 서버가 돌려준 `NotWrittenReason`, `refusal`: `lastCheck`의 이름) | 서버가 넘기지 않았다고 답했다(넘긴 바이트 0) | 읽음 | 그 자리에서 0 |
| `written` | 틀 하나를 통째로 넘겼다. 상대가 받았다는 뜻이 아니다 | 읽음 | `settled`에서 0 |
| `unknown`(`reason`: `server_unknown`) | 서버가 `unknown`을 돌려줬다(서버의 `write`가 던졌다) | 읽음 | 서버가 돌아오기 전에 부른 `settled`에서 이미 0 |
| `unknown`(`reason`: `write_threw`·`write_result_malformed`) | 서버가 계약 밖으로 던졌거나 꼴이 아닌 답을 줬다. 넘겼는지 모른다 | 읽음 | 그 자리에서 0 |

`not_written`의 "넘긴 바이트 0"은 서버가 계약대로 `not_written`을 돌려준 때만의 뜻이다. 계약 밖의 답은 넘겼는지 알 수 없으므로 `unknown`으로 낸다. `refusal`은 `CREDENTIAL_SEND_BLOCKS`의 이름일 때만 옮기고, 그 밖의 글자면 꼴이 아닌 답(`write_result_malformed`)이다.

`CredentialSendNote`는 둘이다: `attempt`(`connection`, `runId`, `outcome`: 결과의 `kind`, `reason`: 사유 이름이나 `null`), `wiped`(`connection`, `runId`, `at`: `settled`의 끝 `flushed`·`failed`·`closed`, 또는 `not_written`·`frame_failed`·`write_threw`·`write_result_malformed`). `ignored`는 기록하지 않는다.

## 차례

`onReceipt` 하나가 이 차례로 돈다. `await`는 3의 하나뿐이다(정적 시험이 파일의 `await`를 센다).

1. **고르기.** 장부의 결과와 forward에서 보낼 대상(연결, 주체 = 봉투 머리의 `sender`, 실행 ID, 접수한 지시와 짝인 실행 종류)을 꺼낸다. 아니면 `ignored`.
2. **기억 → 읽기 앞의 확인.** `(연결, 실행)`이 기억에 있으면 `already_sent`. 없으면 **넣고**(`credential-send.ts`의 `runs.add`), 그다음 아래 "확인"을 기준 없이 한 번 돌려 정지 세대와 실행 줄의 지문을 기준으로 잡는다. 막히면 `blocked`(계정 파일을 열지 않는다).
3. **`await` 값 얻기.** `borrowRoleCredential(files, policy, 실행 줄의 역할, 실행 줄의 credential)`. 역할이 없는 세션과 진짜 값을 받는 역할은 `borrowCredentialValue`로 계정 파일을 읽는다. 거절이면 `unreadable`.
4. **틀 만들기.** `encodeCredentialFrame(실행 ID, 지문, 값)`. 실패(던짐 포함)면 값을 0으로 채우고 `frame_failed`.
5. **`writeFrame(연결, 주체, 틀, { lastCheck, settled })`.** 3과 5 사이에 다른 `await`가 없다. `lastCheck`는 아래 "확인"을 2의 기준과 함께 돌린다.
6. **정리.** `written`이면 `settled`에서, `not_written`이면 반환을 본 자리에서, 서버가 돌려준 `unknown`이면 이미 불린 `settled`에서, 서버가 던졌거나 꼴이 아닌 답이면 그 자리에서 값과 틀을 0으로 채운다.

**확인**(읽기 앞과 `lastCheck`가 같은 함수를 쓴다. 차례도 같다):

1. 복원기의 `stopGeneration()`과 `intakeOpen()`. 던지면 `gate_failed`, 세대가 `null`이면 `stop_generation_unknown`, 기준과 다르면 `stop_generation_changed`, 접수가 `true`가 아니면 `intake_closed`.
2. 장부 `getRun(실행 ID)`(동기). 모름·던짐 `ledger_unavailable`, 없음 `run_unknown`, 지정 실행기가 다름 `not_assigned`, `task_start`인데 작업자 실행이 아님 `not_worker`, `session_start`인데 세션 실행이 아님 `not_session`, `preparing` 아님 `not_preparing`, 접수 영수증 없음 `not_accepted`, 종료·정리 영수증이나 결과가 있음 `run_ended`, 지문이 기준과 다름 `credential_changed`.
3. 시계. 던지거나 안전 정수가 아니면 `clock_failed`, 작업 기한 정각부터 `deadline_passed`. 시계를 장부 뒤에 읽는다: 기한을 `write`에 가까운 시각으로 본다.
4. 세션 실행이고 `sessionAccount`가 있으면 그 계정의 상태. 잠겼으면 `account_locked`, 읽지 못하거나 던지면 `account_unread`(아래 "세션 시작").

## 0으로 채우는 자리

| 자리 | 채우는 것 | 언제 |
|---|---|---|
| `borrowCredentialValue`의 `finally` | 포트가 준 버퍼 | 빈 값, 상한 초과, 지문 불일치(빌려주지 않은 모든 길) |
| `frame_failed` | 값 | 틀을 만들지 못한 그 자리 |
| `settled` | 값과 틀 | 서버가 넘긴 틀의 끝을 알린 때(`flushed`·`failed`·`closed`) |
| `not_written` | 값과 틀 | 서버가 넘기지 않았다고 돌려준 그 자리 |
| `write_threw`·`write_result_malformed` | 값과 틀 | 서버가 계약 밖으로 던졌거나 꼴이 아닌 답을 준 그 자리 |

다섯 자리 가운데 아래 셋은 한 번 가드(`wiped`)를 지난다. 값과 틀은 따로 채운다: 한 배열의 `fill`이 던져도 다른 배열은 채운다. 서버가 돌려준 `unknown`은 서버가 돌아오기 전에 `settled`를 불렀으므로 반환을 보고 다시 정리하지 않는다.

계약 밖의 답(`write_threw`·`write_result_malformed`)에서는 `settled`가 올지 모르므로 그 자리에서 채운다. `not_written`의 사유가 서버의 `NOT_WRITTEN_REASONS` 밖이면 넘긴 바이트 0이라는 답도 믿지 않고 `write_result_malformed`로 본다. 서버가 틀을 받은 뒤 던졌다면 상대가 받는 것은 서버가 바이트를 인수한 시점에 따라 달라진다: 채우기 전에 넘어간 부분은 원래 바이트이고 그 뒤는 0일 수 있다. 머리가 이미 넘어갔다면 상대 디코더는 거절하지 않고 남은 바이트로 틀을 완성할 수 있고, 값의 지문 대조는 그와 별도로 실행기 쪽 받기가 한다(실제 소켓에서 일부만 인수한 경우는 확인하지 않았다). 그래서 **틀을 받아 넘겼을 수 있는 `writeFrame` 구현은 던지지 말고, 완료·파기 때 `settled`를 불러야 한다**. 실제 서버는 소켓 예외를 잡아 `unknown`을 돌려주고, 종료 통지는 먼저 온 한 번이다(소켓이 성공 콜백을 동기로 부른 뒤 던지면 `flushed` 한 번이다).

지우는 것은 두 버퍼(값·틀)뿐이고, 시험이 재는 것도 이 둘의 지우기다. 서버·런타임·TLS 안의 사본, 커널 버퍼, 해시 객체의 내부 상태, 받는 쪽이 값으로 만드는 JS 문자열은 덮어쓸 수 없고 지운다고 주장하지 않는다. 받는 쪽의 폐기는 실행기 쪽 받기(PR #51)의 책임이다.

## 서버의 "뒤 조각이 지켜야 할 것"을 지키는 자리

| 조건(`server.md`) | 이 모듈 |
|---|---|
| `lastCheck`는 동기이고 기다리거나 서버를 다시 부르거나 복원 상태를 바꾸지 않는다 | `lastCheck`는 복원기의 두 읽기, 장부의 동기 읽기(실행 줄, 세션이면 계정 상태), 시계만 부른다. 서버 포트는 `writeFrame` 하나만 받는다 |
| 그 앞에서 본 값을 믿지 않는다 | 정지 세대·접수·실행 줄·시계·세션 계정의 잠금을 `lastCheck`에서 다시 읽는다. 앞에서 본 것은 견줄 기준(세대, 지문)으로만 쓴다 |
| 자격 값은 접수된 그 연결·그 실행과 지금의 실행 상태를 `lastCheck`에서 본다 | 연결은 영수증이 온 `forward.connection`으로만 쓴다. 실행 줄은 `lastCheck`에서 다시 읽는다 |
| `recognized`의 번호는 후보를 고르는 데만 | `recognized`를 부르지 않는다. 실었는지는 `writeFrame`의 결과로 정한다 |
| 틀은 한 호출에 하나를 통째로 | 값 틀 하나를 한 번의 `writeFrame`으로 넘긴다 |
| 넘긴 틀과 값은 `settled` 뒤에만 0으로(`not_written`이면 그 자리에서), `unknown`은 다시 정리하지 않는다 | 위 "0으로 채우는 자리" |
| `settled`는 던지지 않게 | `settled`는 `fill`과 기록뿐이고 `fill`과 기록의 예외는 잡는다 |
| `written`은 접수가 아니다 | `written`을 장부·영수증에 기록하지 않는다. 결과로 돌려줄 뿐이다 |
| 결과를 구분해 옮긴다 | `not_written`의 서버 사유(`NOT_WRITTEN_REASONS` 안의 것만)와 `refused`의 이름을 그대로 싣는다 |

## 정한 것

1. **공개 면은 `onReceipt(forward, outcome)`다.** 보낼 대상인지(장부가 받았는지, `receipt_accepted`·`task_start`인지, 결과와 봉투가 같은 영수증인지)를 이 모듈이 `handleForward`의 결과에서 직접 고른다. 조립은 모든 영수증 결과 뒤에 이 함수를 부르면 되고, 거르는 조건을 따로 지킬 필요가 없다.
2. **`delivery`가 `duplicate`여도 보낸다.** 같은 연결의 `duplicate`는 (연결, 실행) 기억이 막는다. 새 연결의 `duplicate`에 보낸 값은 실행기가 쓰지 않는다: 실행기는 그 실행을 받은 연결의 번호(`active.epoch`)가 지금 연결과 다르면 자격을 요청하기 앞뒤의 확인에서 띄우지 않는다(`src/executor/worker.ts`의 `launchBlocked`, `this.outlet.epoch() !== active.epoch`). 같은 실행의 시작이 다시 와도 새로 접수하지 않고 같은 영수증을 다시 보낼 뿐이다(`onStart`의 `resendFor`). 값은 같은 주체의 상호 TLS 연결로만 가고 실행기 쪽 받기가 쓰지 않은 값을 0으로 채운다. 그래서 `delivery`를 가르지 않는다.
3. **(연결, 실행)마다 한 번 시도한다.** 못 보냈어도(읽기 실패, `lastCheck` 거절, 서버가 넘기지 않음) 기억을 지우지 않는다. 같은 연결에서 같은 실행의 영수증이 다시 와도 다시 읽지 않는다.
4. **기억의 수명.** 메모리에만 둔다. `forgetConnection(연결)`이 그 연결의 기억을 통째로 지운다(연결이 `withdrawn`·닫힘일 때 조립이 부른다). 연결 번호는 서버 객체가 사는 동안 다시 쓰이지 않으므로 지운 번호의 영수증은 다시 오지 않는다. 서버를 새로 시작하면 번호가 1부터이므로 **이 객체를 서버 객체와 함께 새로 만든다**(조립의 책임, 아래). 감독이 다시 뜨면 기억과 연결이 함께 사라진다.
5. **revision은 대조하지 않는다.** 값의 정체는 지문이 정하고 실행기도 지문으로만 대조한다. 계정·방식으로 고른 파일의 소속은 `borrowCredentialValue`가 본다.
6. **관측의 이름.** `attempt`와 `wiped` 둘이고 사유 이름·연결 번호·실행 ID만 싣는다.

## 세션 시작

세션 실행의 값도 같은 차례로 보낸다. 다른 것은 실행 종류의 짝뿐이다(`task_start` ↔ 작업자 실행, `session_start` ↔ 세션 실행. 장부는 `session_start`를 세션 실행에만 적는다). 지문은 `startSession` 성공 답의 `credential`과 같은 실행 줄의 참조(접수 때 그 세션의 계정에서 받은 것)이고, 세션 시작 봉투에도 그 참조만 실린다. 시험은 `test/supervisor/dispatch/credential-send-session.test.ts`(실제 임시 장부에 세션 박자로 시작한 세션, 가짜 세션 실행기 연결).

- **받는 쪽.** 세션 실행기의 값 받기(같은 연결에서만 받고, 시작 봉투의 지문과 맞을 때만 쓰고, 쓰지 않은 값을 0으로 채우기)는 세션 실행기 쪽의 일이다. 위 "정한 것" 2의 `duplicate` 이유(연결이 바뀐 실행은 띄우지 않음)도 세션 실행기 쪽이 같은 규칙을 지킬 때만 성립한다.
- **계정을 고르는 감독은 시작을 지시한 뒤에 잠긴 계정의 값을 보내지 않는다.** 계정은 시작 지시 앞에서 고르므로, 그 뒤에 적힌 구독 인증 실패는 여기서만 보인다. 한도는 막지 않는다: 값을 막아도 세션이 끝나는 것은 같고, 풀린 한도까지 막힌다. 다른 계정의 값을 대신 싣지 않는다: 시작 봉투의 지문과 맞지 않는다.
  - **그 실행의 끝:** 세션 실행기가 자격을 기다리다 30초(`credential_timeout`)에 깨짐 보고를 내고, 세션 박자가 `session_stop`(`broken_report`)을 적는다. 실행기가 보고도 못 내면 `accepted_not_started`가 끝낸다. 본체는 뜨지 않고 모델도 불리지 않는다.
  - **다음 세션:** 다음 세대의 인수 뒤 세션 박자가 다시 고른다. 잠긴 계정은 빠지고 다음 후보로 연다. 값을 받지 못한 실행도 시작을 지시한 실행이라 상한에 센다: 그 실행이 바로 계정을 바꾼 실행이면 그 시작부터 60분은 `account_switch_capped`로 기다린다. 읽지 못해 막힌 것이면 읽히는 때에 같은 계정으로 다시 열 수 있다.
- **세션 정지가 먼저 적히면 보내지 않는다.** 정지가 적힌 세션 실행은 `stopping`이라 읽기 앞이나 `lastCheck`에서 `not_preparing`으로 막힌다.

## 이 모듈에 없는 것

- 이 모듈을 만들고 부르는 조립. 발급 조립(`src/supervisor/runtime/issuance.ts`)이 `createCredentialSender`로 만든다.
- 실행기 쪽 받기. 실행기 소켓(`src/executor/socket.ts`)이 값 틀을 봉투와 갈라 우편함(`src/executor/credential-inbox.ts`)의 `offer`로 넘기고, 작업자(`src/executor/worker.ts`)가 `CredentialSource.take`로 꺼낸다.
- 서버를 닫는 동안 새 발급을 막는 것(조립의 일, `server.md`).

## 뒤 조각이 지켜야 할 것

- **`handleForward`의 결과 뒤에 그 forward와 결과를 그대로 `onReceipt`에 넘긴다.** 같은 `deliver`의 `forward` 출력과 그 결과다. 결과를 바꾸거나 다른 forward와 섞지 않는다. 포트와 `ports`·`policy`가 위 "보장 넷" 4의 조건을 지키면 기다리지 않아도 된다(던지지 않고 거절된 약속을 내지 않는다).
- **시계·복원기 읽기·장부 읽기와 서버의 인정 재확인이 실행 상태를 쓰거나 다른 처리를 부르지 않게 조립한다.** `lastCheck`는 이 읽기들을 차례로 하고, 앞에서 본 것을 뒤에서 다시 보지 않는다. 마지막 `clock.now()` 안에서 접수를 닫거나 실행을 끝내거나 세대를 올리면 이미 통과한 확인으로 값을 넘긴다. 종료·취소는 이 호출 밖에서 따로 직렬화한다(실제 장부의 `getRun`은 동기 SELECT이고 장부는 단일 작성자다).
- **`observe`는 동기 기록기로 잇거나, 비동기 기록기가 자기 거절을 스스로 처리한다.** 이 모듈은 `observe`의 동기 예외만 잡고 돌려준 약속은 보지 않는다. 거절된 약속을 돌려주면 처리되지 않은 거절이 된다.
- **빌려준 값 버퍼를 파일 포트·기록기가 완료(`settled`) 전에 옮기거나(transfer) 다시 쓰지 않는다.** 버퍼의 소유는 완료까지 이 모듈에 있다. 소유를 어기면 값 버퍼가 떼어져 지울 수 없다(틀은 따로 채운다).
- **`withdrawn`(그리고 서버가 연결을 닫은 때)에 `forgetConnection(연결)`을 부른다.** 부르지 않으면 기억이 연결 수만큼 남는다(정확성에는 영향이 없다: 번호를 다시 쓰지 않는다).
- **서버 객체를 새로 만들면 이 객체도 새로 만든다.** 옛 객체의 기억이 새 서버의 같은 번호를 막는다.
- **같은 장부 객체, 같은 시계, 같은 복원기 게시.** `ledger`는 `handleForward`가 쓴 장부 객체, `clock`은 장부와 같은 시계, `gate`는 서버의 `restorer` 포트가 돌려주는 그 복원기를 부르는 순간에 읽는 객체다.
- **계정 폴더 정책의 `maxBytes`는 16,384 이하.** 넘으면 이 모듈은 모든 실행에 `limit_above_frame`으로 보내지 않는다.
- **`observe`의 기록을 값과 섞지 않는다.** 기록은 이름과 번호뿐이지만, 기록하는 쪽이 결과·틀·값 객체를 함께 직렬화하지 않는다.

## 남는 한계

- **감독이 다시 뜨는 순간 막 시작하던 작업은 띄워지지 않는다.** 값을 보내기 전에 감독이 다시 뜨면 실행기는 연결이 바뀐 그 실행을 띄우지 않고(위 "정한 것" 2), 그 작업은 실패로 끝난다.
- **못 보낸 실행은 그 연결에서 다시 보내지 않는다.** 실행기는 값을 받지 못하고 그 실행은 실행기 쪽의 기한·임대로 끝난다.
- **`lastCheck`와 `write` 사이의 선점, 넘긴 뒤 망에서 늦는 것은 막지 못한다**(`server.md` "남는 한계"). 실행기는 받은 값을 쓰기 직전에 자기 쪽 상태를 다시 본다.
- **조용히 멈춘 연결에 넘긴 값 틀은 `settled`가 올 때까지 0으로 채워지지 않는다**(`server.md` "남는 한계"). 반쯤 열린 연결의 감지는 뒤 조각이다.
- **지우기는 두 버퍼(값·틀)만 잰다.** 받는 쪽이 만드는 JS 문자열과 TLS·런타임 내부의 사본은 덮어쓸 수 없다. 받는 쪽의 폐기는 PR #51의 책임이다.
- `settled` 뒤에 런타임이 넘겨받은 바이트를 다시 읽지 않는지는 확인하지 않았다(`server.md`와 같다). 루프백 시험은 `settled` 뒤 0으로 채운 상태에서 상대가 같은 값을 받은 것을 본다.
