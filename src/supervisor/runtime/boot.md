# 감독 조립(boot.ts)

감독 프로세스 하나를 띄우고 끝내는 조립이다. 진입점(`src/main/supervisor.ts`)이 환경을 값으로 바꾸고 실제 파일 읽기·장부 열기·서버 시작·시계·타이머·CSPRNG를 포트로 넘긴다. 이 모듈은 환경을 읽지 않고 시계·타이머·난수를 직접 부르지 않는다. 기동 순서·종료 코드·환경 표·기다림 표는 README "감독 진입점"이 기준이고 이 문서는 조건과 코드 자리, 효과와 그 직전 확인을 적는다.

```ts
bootSupervisor(settings: SupervisorSettings, deps: SupervisorDeps, signal: AbortSignal): Promise<BootResult>
BootResult = { ok: true; running: RunningSupervisor } | { ok: false; step; code: 0 | 91..96; reason }   // 96은 서버를 연 뒤 기동 중 신호의 끝 차례가 실패했을 때뿐
RunningSupervisor = { stop(): Promise<number>; done: Promise<number>; tools(policy, config, observe) }   // done은 0 또는 96
waitUntil(work, limit, { monoNow, setTimer }, signal?): Promise<Waited<T>>   // done | failed | lapsed | unarmed | aborted
SUPERVISOR_EXIT = { config: 91, material: 92, registry: 93, ledger: 94, server: 95, fatal: 96, uncaught: 97 }
```

함께 쓰는 세 파일: `peers.ts`(복원 2단계의 `PeersPort`), `signer.ts`(감독 서명 키 하나로 `Signer`와 `ReplyTools`), `early-hellos.ts`(2단계 전 인사·영수증 모으기, 복원 2·5단계의 `EarlierHellosPort`, 정한 것 9).

## 정한 것

1. **프로세스 하나 = 장부 열기 하나 = 공유 시계 하나 = 복원기 하나 = 서버 하나 = 순서기 하나.** 프로세스 안에서 다시 열지 않는다. 장부를 쓸 수 없게 되거나, 낸 접수 허가가 버려지거나, 박자·복원 단계가 기한을 넘기거나 거부되면 끝 차례를 밟고 96으로 끝내 Kubernetes 재시작에 맡긴다.
2. **연결 전에 거를 값은 서버 시작 전에 거른다.** 재료(92), 등록표(93), 장부·결과 폴더·복원기(94), 순서기 정책(95)이 모두 `deps.startServer` 앞이다. 순서기를 서버보다 먼저 만드는 까닭이 이것이다(박자 여섯과 서버 tick은 부를 때 아래 객체에 위임한다).
3. **답 줄이 서기 전에는 받지 않는다.** 서버의 `deliver`는 7단계의 같은 동기 구간에서 답 줄로 바뀌고, 그 전에 불리면 던져 그 연결을 닫는다. 복원 1단계 전이라 맞춤에 답하지 않으므로 실제로는 오지 않는다(루프백 시험이 맞춤 답 0, `deliver` 0을 본다).
4. **받아들인 복원 단계만 센다.** `stage`는 조립이 단계 결과를 기한 안에 받아들인 때 오른다. 순서기의 `restoreDone`은 5단계를 받아들였고 박자 유효 문(8)이 열렸을 때만 참이다. 답 줄의 `observationsSettled`는 2 이상일 때 참이고, 그 문이 가르는 것은 쌓아 둔 **인사·상태 관측**뿐이다: 검증된 기존 실행의 영수증·보고는 2단계 전에도 바로 장부로 가고 수락한 영수증의 ACK도 나간다(종료 영수증을 제때 적어 실행기가 끝을 확인받게). 복원기 게시 함수는 늘 같은 복원기를 내므로 게시 교체가 `deliver`·`pump` 안에서 일어날 수 없다.
5. **모름이면 같은 복원기로 같은 단계를 다시 부른다.** `RestoreStepError`(현관 없음 등)는 다음 주기에 같은 단계를 부른다. 재시작하지 않는다: 현관이 없는 동안 되풀이 재기동이 생기지 않게. 다른 실패(순서 오류, 기한 넘김, 타이머 없음)는 96이다.
6. **5단계가 처음부터 닫힌 판정이면 닫힌 채 돈다.** `intakeMayOpen: false`(정지, 이웃 미확인 등)면 끝내지 않는다. 박자는 돌아야 기존 실행에 **정지 지시와 상태 조회가** 닿는다(새 접수·시작·갱신·자격 값은 복원기의 접수 문이 막는다). 다시 여는 것은 재시작(새 복원기)이다. 끝내는 것은 **받아들인 허가가 그 뒤에 버려졌을 때**(`granted && !restorer.intakeOpen()`)와 **받아들이지 않은 허가가 장부에 있을 때**(`!granted && restorer.intakeOpen()`, 기한을 넘겨 끝난 5단계)다. 재시작 뒤 같은 사유(정지)가 남아 있으면 그 5단계는 닫힌 판정이라 닫힌 채 돈다(되풀이 재기동이 생기지 않는다).
7. **기다림마다 부르기 전에 정한 기한.** 일을 함수로 받아 부르기 전에 절대 기한을 정하고(`deadline` → `runBy`), 결과를 받아들이는 순간의 단조 시각으로 판정한다(`waitUntil`의 `accept`). 일의 동기 비용도 기한 안에 든다. 정각 이후면 타이머보다 먼저 처리된 결과여도 만료다. 시각을 읽지 못하면 기한이 지난 것으로 본다. 복원 단계의 현관 답은 복원기에 넘기기 전에 그 단계의 기한 하나를 본다(`inStep`): 정각 이후의 답은 복원기에 모름(거부)으로 가서 장부에 반영되지 않고, 4단계의 여러 게시도 각자 새 기한을 얻지 않는다. 표는 README "기한이 있는 기다림".
8. **효과의 문 둘.** 박자 유효 문(`effectsOpen`): 끝 코드 → 장부 건강·허가 읽기(`judge`) → 진행 중인 박자의 절대 기한(`beatLimit`) 비교의 차례로 보고, 하나라도 걸리면 닫힘이다. 시각을 맨 끝에 보아 장부 건강·허가 읽기에 쓴 시간까지 기한 비교에 든다. 끝낼 사유(`haltReason`: 장부를 쓸 수 없음, 받아들인 허가 폐기, 받아들이지 않은 허가, 허가를 읽지 못함)는 **처음 본 것을 붙잡는다**: 박자 안의 문이 한 번 본 사유(허가 읽기 한 번의 예외 포함)는 다음 읽기가 정상이어도 풀리지 않고, 문은 닫힌 채이며 주기가 그 사유로 96을 낸다. 붙잡지 않는 닫힘은 하나다: 5단계를 불렀고 그 결과를 아직 받지 않았을 때(`restoring`) 장부에 이미 있는 허가. 5단계는 첫 호출 안에서 동기로 허가를 내고 결과는 그 뒤에 받으므로 그 사이의 읽기(같은 동기 구간의 서버 tick 등)가 이 상태를 본다. 결과를 기한 안에 받지 못하면 복원 단계의 기한이 96으로 끝낸다. 박자 유효 문은 읽기만 한다(답 줄·증거·연결·장부를 바꾸지 않는다): D-90 박자가 마지막 증거 확인(`confirm`) 뒤에 이 문을 부르므로 그 조건이다(`boot-effects.test.ts` "읽기만 한다"). 접수 문(`intake`): 박자 유효 문과 **같은 판정 하나**(`effects`)에서 `judge`가 읽은 허가를 쓰고 허가를 다시 읽지 않는다. 다시 읽으면 그 둘째 읽기의 예외는 래치 밖이라 배정 박자가 닫힌 접수로만 읽고 감독이 계속 돈다(`boot-effects.test.ts` "접수 문은 허가를 한 번만 읽는다"). 치명 기록(`fatal`)은 처음 코드를 정할 때 이미 붙잡은 사유가 있으면 그것을 `reason`으로, 나중에 온 이름(박자 기한 넘김 등)을 `later`로 적는다: 사유를 붙잡은 박자가 뒤이어 기한을 넘겨도 먼저 생긴 원인이 기록에 남는다. `fatal`은 한 번만 적고, 적었는지는 끝 코드(96)가 아니라 따로 둔 깃발로 가른다: 명시적 정지(`stop()`)는 코드를 정하지 않으므로, 끝 차례에서 서버 닫기가 실패해 96이 먼저 정해져도 붙잡은 사유를 `fatal.reason`에 적고 닫기 실패는 `shutdown_incomplete`(`failed`)로 따로 남긴다. 기존 실행의 정리(종료·상태 조회·끊김·D-90·재전송의 송신)는 박자 유효 문만, 새 일(접수·시작·갱신·자격 값)은 접수 문을 본다. 박자 다섯은 장부 쓰기 직전에 박자 유효 문을 다시 본다(`beatValid` 포트, 아래 표). 주기는 같은 `haltReason`을 박자 전과 `pump` 바로 앞에서 보고, 끝 차례는 장부를 닫기 전에 본다: 멈춤 요청이 먼저 왔어도 이미 생긴 고장·폐기·박자 실패는 96이다. 허가를 읽다 던지면 `intake_unreadable`이다: 처음부터 닫힌 판정은 기존 실행의 정리를 허락하지만, 허가가 있는지 모르는 것은 끝낸다.
9. **필수 실행기가 하나 이상이면 2단계를 부르기 전에 모두 모이기를 기다리고, 그동안 받은 인사를 모은다(D-142·D-178).** 감독이 다시 뜨면 붙어 있던 실행기는 끊겼다가 재접속 간격(1초부터 두 배씩, 최대 30초, 흔들림 0.2, `src/main/executor.ts`)에 맞춰 다시 붙는다. 2단계를 부른 순간의 연결 표만 세면 곧 붙을 실행기를 빠진 이웃으로 닫고 그 프로세스 동안 접수가 닫힌 채 남는다. 그래서 필수 실행기(`requiredPeers` 가운데 실행기 주체, 곧 등록표의 활성 실행기)가 하나 이상이고 다음이 2단계일 때, `kickRestore`는 필수 실행기마다 연결이 정확히 하나(이번 복원기로 맞춘 뒤 인사한 열린 연결, 2단계의 `occupancy_unconfirmed`와 같은 셈)가 아니면 2단계를 부르지 않고 다음 주기에 다시 본다(`holdForPeers`). 0이면 기다릴 것이 없다.
   - **기다리는 동안 받은 인사를 모은다(D-178, `early-hellos.ts`):** 기다리는 동안 먼저 붙은 실행기의 연결이 바뀌면(끊김, 다른 상태로 재접속) 2단계가 읽는 연결 표에는 앞 인사가 없고, 답 줄도 끊긴 연결의 인사로는 장부 밖 실행을 적지 않는다. 모으지 않으면 앞 인사의 장부 밖·정리 중 실행이 점유 차단에서 빠진다. 그래서 서버의 `deliver`는 2단계를 받아들이기 전(`stage < 2`)의 `occupancy(full)`을 답 줄에 넘기기 전에 메모리에 모은다: 실행기마다 (실행 ID, 세대)별로 받은 상태를 **모두** 남긴다(나중 인사가 앞 상태를 지우지 않는다). `partial`(상태 보고)과 `not_known`은 모으지 않는다. 2단계는 장부의 실행 목록을 읽은 뒤(마지막 기다림 뒤의 동기 구간) 모은 것을 한 번 읽고, **장부에 없는 실행**을 `outside_ledger` 관측으로 더한다. 받은 상태 가운데 하나라도 활동 상태면 `holds_slot` 1이고, 같은 열쇠를 지금 인사가 덜 활동적으로 답해도 관측 하나로 합쳐 낮추지 않는다(장부의 `holdSlots`도 같은 열쇠를 OR로 합친다). 장부 쓰기는 `holdSlots` 한 번 그대로다.
   - **장부의 대기 실행을 안다고 한 앞 인사는 그 실행 ID만 막는다(D-179·D-180):** 모은 인사가 장부의 `queued` 실행을 `not_known` 밖의 상태로 답했으면 지정 실행기가 아니거나 세대가 달라도, 끝난 상태든 활동 상태든 `state`·`holds_slot` 0 관측 하나로 그 실행 ID의 시작만 막는다(작업자 슬롯은 막지 않는다). 지금 연결의 답이 같은 실행을 답할 때의 막기와 같다. 답 줄은 접수가 열린 뒤에야 그 인사를 넘기므로(`passHelloAnswer`의 `held`) 그 양성 관측을 기다리면 5단계가 그 실행을 시작 후보로 낸다. 시작 후보(5단계의 `queued`·`blockedQueued`)와 시작 직전 판정(`startRun`)은 같은 `slot_holds` 확인(`run_blocked`, `ledger.ts`의 `#startBar`)을 본다. 그 밖의 장부 안 실행의 옛 인사는 쓰지 않는다.
   - **2단계를 받아들이는 동기 구간이 모으기를 닫는다(D-179):** `kickRestore`가 2단계 결과를 받아들이는 동기 구간(`stage`가 2가 되는 곳)부터 `deliver`는 모으지 않는다. 2단계가 모은 것을 읽은 뒤 그 단계를 받아들이기까지(복원기의 결과 게시와 조립의 수락 사이의 약속 처리) 받은 인사는 5단계가 대기열을 읽기 전에 다시 읽어 같은 규칙으로 적는다(2단계가 같은 열쇠를 같은 이상으로 적었으면 다시 적지 않는다). 그때 넘침이나 적을 수 없는 장부 밖 실행이 있으면 5단계가 `occupancy_unresolved`로 닫는다. 그래서 받아들이기 전에 받은 인사는 모두 그 기동의 판정에 든다. 다시 읽기는 메모리 한 번과(모은 것이 있을 때만) 장부의 실행 목록 읽기 하나이고 현관을 부르지 않는다. 읽거나 적지 못하면 5단계가 모름으로 실패하고 다음 주기에 같은 것을 다시 본다.
   - **인사 뒤 같은 연결의 종료·정리 영수증이 그 인사를 낡게 한다(D-179):** 답 줄은 영수증을 2단계 전에도 곧바로 장부에 넘기므로, 연결을 유지한 실행기가 인사 뒤에 보낸 종료·정리 영수증이 2단계보다 먼저 장부를 옮길 수 있다. 연결 표는 그 연결의 인사를 그대로 내므로, 2단계가 그 옛 `running`·`cleanup_pending`을 옮겨진 장부 상태와 견주면 정리를 마친 실행에 `ended_in_ledger`·`state` 차단을 적는다. 그래서 답 줄은 장부가 받은 영수증의 결과를 조립에 넘기고(`applied` 포트), 조립은 2단계를 받아들이기 전에 장부가 처음 받은(`new`) `receipt_stopped`·`receipt_cleaned`의 ID를 연결마다 붙든다(연결마다 64개, `EARLY_RECEIPTS_MAX`. 넘치면 더 붙들지 않아 더 막는 쪽으로 틀린다). 연결 표는 인사 전의 영수증을 받지 않으므로 붙든 영수증은 늘 그 연결의 인사보다 늦다. 2단계의 점유 포트는 지금 인정된 그 주체의 연결(서버의 `recognized`)에서 붙든 ID를 그 full 답에 `receiptsAfter`로 붙이고, 2단계는 그 가운데 하나가 그 줄의 종료·정리 증거(`stopReceiptId`·`cleanedReceiptId`)인 항목을 상태 충돌·종료 대상·다시 묻기의 근거에서 뺀다. 그 답은 전체 점유 개수(`occupancy_unconfirmed`)에 그대로 세고, 그 항목은 양성 관측에 그대로 든다. 재전송(`duplicate`)은 붙들지 않는다: 그 영수증은 그 연결의 인사보다 먼저 장부를 옮겼다. 영수증 뒤 새 연결로 `running`을 인사하면 붙은 영수증이 없어 그대로 판정해 막는다. 연결을 모르면(없음·둘 이상) 붙이지 않는다.
   - **모은 것을 쓰지 않는 곳:** 이웃 확인, 전체 점유 개수(`occupancy_unconfirmed`), 양성 관측(`run_sightings`), 종료 대상, 다시 묻기. 이 판정의 근거는 지금 연결의 답뿐이다. 장부 안 실행의 옛 인사는 위의 대기 실행 막기 밖에는 쓰지 않는다: 장부가 그 뒤의 종료 영수증을 받았을 수 있어, 옛 `running`이 정리를 마친 실행의 슬롯을 막는다.
   - **상한 64:** 실행기마다 모은 열쇠는 64개(`EARLY_HELLO_KEYS_MAX`)까지다. 인사 하나는 실행을 최대 8개 싣고 정직한 실행기는 슬롯을 쥔 기록이 있으면 새 시작을 거절하므로, 기다리는 창 안의 서로 다른 열쇠는 몇 개다. 넘치면 더 모으지 않고 그 실행기를 넘침으로 표시해 2단계가 `occupancy_unresolved`로 접수를 닫는다(버린 답으로 열지 않는다). 이미 모은 열쇠의 새 상태는 계속 더한다. 실행기 수는 등록표가 묶는다.
   - **상한 25초(`PEER_WAIT_MS`):** 2단계를 처음 미룬 주기의 단조 시각에서 25초가 지나면 모였든 아니든 2단계를 부른다. 2단계는 그때 자기 기한(`restoreStepWaitMs`)을 새로 받고, 예전처럼 이웃·점유를 한 번 읽고 한 번 판정한다(현관 이웃 행의 답 뒤 연결 표를 읽을 때 빠진 실행기는 `peer_unconfirmed`·`occupancy_unconfirmed`로 닫힌 채 돈다, 정한 것 6). 시각이나 표를 읽지 못하면 기다림을 끝내고 2단계로 넘긴다(그 뒤는 예전과 같아 2단계 기한을 정하지 못하면 `restore_unarmed`다). 기다림은 프로세스에 한 번이다: 2단계가 모름으로 실패해 다시 부를 때는 기다리지 않는다(모으기는 2단계를 받아들일 때까지 이어진다).
   - **읽는 것은 메모리뿐:** 주기마다 `table().greetedCounts(restorer)`(주체별 인사한 연결 수)를 동기로 한 번 읽는다. 모으기도 서버 출력을 메모리에 적기만 한다. 둘 다 현관을 부르지 않고, 장부를 읽거나 쓰지 않고(정지 세대도 읽지 않는다), 복원기의 관측도 적지 않는다. 주기마다 장부를 읽으면 그 읽기의 일시 실패가 2단계 전에 장부 고장(96)이 된다(`boot-peer-wait.test.ts` (아)). 정지 세대와 점유의 확인은 2단계가 한다.
   - **기록:** 기다리기 시작할 때 `restore_wait`(`step`, 빠진 실행기 수 `missing`) 한 줄, 끝날 때 `restore_wait_end`(`outcome`: `gathered`·`lapsed`·`unknown`, `missing`, `waitedMs`) 한 줄. 필수 실행기가 0이거나 처음부터 모두 모였으면 기다리지 않고 기록도 없다. 모으기는 따로 기록하지 않는다(넘침은 5단계의 `closedBecause`에 `occupancy_unresolved`로 나온다).
   - **멈춤:** 끝 차례가 시작되면(`stopping`) 2단계를 부르지 않는다. 기다림을 끝내는 같은 동기 구간(표·시각 읽기, 기록 포트)과 2단계의 기한을 정하는 시계 읽기 안에서도 끝 차례가 시작될 수 있어, 기다림이 끝난 뒤와 기한을 정한 뒤(2단계를 부르기 직전) 두 번 다시 본다. 기다리는 동안 걸린 약속·타이머가 없어 끝 차례가 기다릴 것도 없다.
   - **늦어지는 것:** 기다리는 동안은 2단계 전이다. 답 줄은 쌓은 인사·상태 관측을 계속 보류하고(검증된 영수증·보고는 지금처럼 바로 장부로 간다, 정한 것 4), D-90 박자는 열리지 않고, 3~5단계와 박자 여섯(끊김·결과 검사·수명·재전송·D-90·배정, 기존 실행의 정지 지시·상태 조회 포함)이 최대 25초와 주기 하나만큼 늦는다. 기동 기록에서는 `restore_step` 1과 2 사이에 위 두 줄이 낀다.

## 효과와 그 직전 확인

자리는 `boot.ts`의 기호 이름이고(줄 번호는 코드가 바뀌면 어긋나 적지 않는다), 박자 안은 각 부품(`src/supervisor/dispatch/`)이다. 문은 (1) 접수 문 `intake` = (2)와 같은 판정(`effects`)에서 읽은 허가, (2) 박자 유효 문 `effectsOpen`이다. 박자 여섯의 `beatValid` 포트에는 (2) 그 함수 하나를 넘긴다(`beats`·`assignPorts`). 그 포트가 빠지면 부품은 늘 유효로 읽으므로 `boot-effects.test.ts`가 여섯 박자의 같은 함수를 단언한다. 처음부터 닫힌 5단계(`granted`도 장부 허가도 없음)는 (2)가 열림이라 기존 실행의 정지·상태 조회가 나간다.

규칙은 하나다: **장부 쓰기·송신 표식·송신마다 얻을 것(포트의 수신 객체·메서드·인자, 공유 송신 함수에 넘기는 입력 객체의 칸)을 모두 얻고, 박자 유효 문을 마지막에 보고, 그 바로 뒤에 호출 하나.** 예외는 시작·갱신의 송신 하나다: 유효 문과 송신 사이에 시한·여유를 재는 장부 시계 호출 하나가 남는다(아래 "남는 한계"). 유효 문 뒤에 접근자 같은 외부 코드가 돌면 그 안에서 흐른 시간으로 박자 기한이 지나도 쓰거나 싣는다. "사이"는 마지막 확인(시계·연결·증거 등)과 효과 사이의 외부 호출, "유효 문 뒤"는 박자 유효 문을 본 뒤 호출 전에 도는 외부 코드(접근자 포함)다. 박자 안의 장부 쓰기·표식은 이 차례를 `send-gate.ts`의 `callAfterGate` 한 함수로 한다(얻기·인자 원소를 함수 안 배열로 옮기기 → 유효 문 → `Reflect.apply`). 유효 문은 장부 쓰기마다 `holdBeatValid`로 포트의 칸을 한 번 읽어 그 포트 묶음을 수신자로 부른다(같은 칸을 두 번 읽지 않는다). 정적 시험(`test/supervisor/dispatch/start-send.test.ts`)이 그 본문과 부르는 줄 여덟(장부 쓰기 일곱·송신 표식 하나)을 글자 그대로 본다. 아래 표에서 "유효 문 뒤"가 "없음"이 아닌 자리는 박자 밖이거나 내보내기 포트 안, 또는 시작·갱신의 마지막 판정이 부르는 장부 시계 호출 하나다.

| 효과 | 자리(확인 → 효과) | 직전에 읽는 문 | 사이 | 유효 문 뒤·호출 전에 도는 외부 코드(접근자 포함) | 기한이 정해지는 때 |
|---|---|---|---|---|---|
| 박자 여섯 부르기 | 순서기의 `gate()`가 박자마다 `restoreDone` | `stage >= 5 && (2)` | 없음(순서기가 인자를 확인 전에 만든다) | 없음(만들 때 쥔 박자 함수를 `Reflect.apply`로 부른다) | 박자를 부르기 전(주기 `loop`의 `beatLimit`). 시각을 읽지 못하면 박자를 부르지 않고 96 |
| 끊김: `markLostFor` | `link-loss.ts`의 인자(`lostInput`) → `callAfterGate`(장부 포트 객체·`markLostFor` 얻기 → (2) → `Reflect.apply`), 실행기마다 | (2) | 없음 | 없음 | 박자 기한 |
| 결과 검사: 판정 기록 | `result-check.ts`의 (1) → 장부 읽기 둘(`listRuns`·`pendingReports`) → 판정 자리(`resultVerdict`) → 인자(`markInput`) → `callAfterGate`(장부 포트 객체·`markResult` → 문 `gateOpen`: (1) → (2) → 호출), 실행마다 | 얻기 뒤 (1) → (2)(정지 중·허가 폐기·5단계 전에는 판정하지 않는다) | 없음 | 없음 | 박자 기한 |
| 수명: 갱신 기록 | `life-loop.ts`의 (1) → 연결 문 → 시계 → 인자(`renewInput`) → `callAfterGate`(장부 포트 객체·`recordRenewInstruction` → (2) → 호출) | (1) 뒤 (2) | 없음 | 없음 | 박자 기한 |
| 수명: 종료 기록 | `life-loop.ts`의 시계 → 인자(`stopInput`) → `callAfterGate`(장부 포트 객체·`recordStopInstruction` → (2) → 호출) | (2)만(닫힌 접수에서도 종료는 적는다) | 없음 | 없음 | 박자 기한 |
| 수명: 확정 기록 | `life-loop.ts`의 결과 보관 다시 읽기(`settledResult`) → (1) → 시계 → 인자(`finalizeInput`) → `callAfterGate`(장부 포트 객체·`recordFinalizeInstruction` → (2) → 호출) | (1) 뒤 (2) | 없음 | 없음 | 박자 기한 |
| 수명: 갱신·종료·확정·조회 송신 | 갱신은 `life-loop.ts`의 시계 함수 쥐기 → `deliver`(마지막 여유 판정 `plainCheck`를 넘김), 종료·확정·조회는 `deliver` → `sendInstruction`(`send-gate.ts`: 칸 쥐기(`readEnvelope`의 봉투 데이터 사본, `holder.sink`·`send`, `holdBeatValid`, `plain`의 두 칸) → `if (!gate())` (2) → 갱신이면 `verdictOf`의 여유 판정(장부 시계 호출) → 마지막 줄의 `Reflect.apply(send, target, …)`) → 내보내기 포트의 `lastCheck` | (2), 그 뒤 포트 맨 앞의 발급 깃발 = 순서기 깃발 `&&` (2) | 갱신: (2) 뒤 장부 시계 호출 하나(남는 한계). 종료·확정·조회: 없음 | 갱신은 그 장부 시계 호출. 모두 포트 안에서 깃발 뒤 서버의 인정 재확인·`finalCheck`(아래 "실행기로의 송신") | 박자 기한 |
| 재전송: 시작의 송신 표식 | `resend.ts`의 (1) → 연결 문·시계·봉하기 → 시계 함수 쥐기 → 공유 함수 → `send-gate.ts`의 `sendInstruction`: 칸 쥐기(`readEnvelope`의 봉투 데이터 사본, `holder.sink`·`send`, `holdBeatValid`, `holdStart`의 `start` 칸) → `const marking = callAfterGate(`(쥔 표식 포트·`markStartDispatch` → (2) → 호출) | (1) 뒤 (2) | 입력의 칸 쥐기(포트 호출·await 없음). 표식 뒤 마지막 판정(`if (!gate())` (2) → `verdictOf`의 시한 확인)이 막으면 표식만 남고 싣지 않는다 | 없음 | 박자 기한 |
| 재전송: 송신(시작·취소·확정) | `send-gate.ts`의 `if (!gate())` (2) → (시작이면 `verdictOf`가 부르는 `lastCheck`: 시작 시한의 장부 시계 호출 1회) → 마지막 줄의 `Reflect.apply(send, target, …)` | (2). 시작은 (2) 뒤 마지막 확인 | 시작: (2) 뒤 장부 시계 호출 하나(남는 한계). 취소·확정: 없음(`lastCheck`·`plain` 없음) | 시작은 그 장부 시계 호출. 수신 객체·`send`·`start`의 칸은 칸 쥐기에서 미리 쥐었다. 포트 안은 아래 "실행기로의 송신" | 박자 기한 |
| 배정: 시작의 송신 | `send-gate.ts`의 `if (!gate())` (2) → 마지막 줄의 `Reflect.apply(send, target, …)` | (2) | 없음: 배정의 `start`에는 `lastCheck`가 없어 표식 뒤 두 번째 (2)와 송신 사이의 장부 시계 호출이 0이다(`assign-loop.ts`의 `sendInstruction` 호출) | 없음. 포트 안은 아래 "실행기로의 송신" | 박자 기한 |
| 배정: 잇기 | `assign-loop.ts`의 (1) → 맡기지 않을 실행기·고르기 → 난수 → 인자(`assignInput`) → `callAfterGate`(장부 포트 객체·`assignToolRequest` → (2) → 호출) | (1) 뒤 (2) | 없음 | 없음 | 박자 기한 |
| 배정: 시작 기록 | `assign-loop.ts`의 (1) → 맡기지 않을 실행기 → 난수 → 인자(`startInput`) → `callAfterGate`(장부 포트 객체·`startRun` → (2) → 호출) | (1) 뒤 (2) | 없음 | 없음 | 박자 기한 |
| 배정: 시작의 송신 표식 | `assign-loop.ts`의 봉하기 → 공유 함수 → `send-gate.ts`의 칸 쥐기 → `const marking = callAfterGate(` | (2) | 재전송과 같음. 막히면 적힌 시작은 표식 없이 남아 재전송이 다룬다 | 없음 | 박자 기한 |
| D-90 닫기 | `unreceived.ts`의 `readGate`(2단계 `&&` (2)) → `confirm` → (2) → `closeUnreceivedRun` | (2) 두 번 | 박자 유효 문 하나(읽기만 한다는 조건, 정한 것 8) | 없음(박자 처음에 쥔 함수·수신자를 `Reflect.apply`로) | 박자 기한 |
| D-90 새 인사: 연결 하나 닫기 | `unreceived.ts`의 `readGate`(2단계 `&&` (2)) → 임대 읽기(장부 `listRuns`·`instructionTimes`) → `confirm` → `rehello.valid`(순서기 발급 깃발 `&&` (2)) → 기억 적기 → `closeConnection` | 발급 깃발 `&&` (2) | 닫기 문 하나(읽기만 한다는 조건, `boot-effects.test.ts` "D-90 박자의 새 인사 포트") | 없음(박자 처음에 쥔 함수·수신자를 `Reflect.apply`로) | 박자 기한 |
| 실행기로의 송신(지시·조회·재전송)·ACK | 내보내기 포트의 `lastCheck`가 맨 앞에서 발급 깃발 | 발급 깃발(`make.issuance`의 `cycle.issuanceOpen`) = 순서기 깃발 `&&` (2) | 서버의 인정 재확인, `finalCheck`(시계로 봉투·작업 시한). 그 뒤 박자 기한은 다시 보지 않는다 | 사이 칸과 같다(뒤 조각, 남는 한계) | 박자 안이면 박자 기한 |
| 자격 값 읽기·송신 | 자격 송신기의 두 문(읽기 앞, `lastCheck`) | 같은 발급 깃발 `&&` 복원기 접수 | 계정 파일 읽기(비동기, 두 번째 문이 다시 본다) | 해당 없음(박자 밖) | 박자 밖(영수증마다) |
| 5단계 허가를 소비자에 보이기 | `kickRestore`의 수락(`granted`) | 단계 결과를 기한 안에 받아들임. 받기 전은 닫힘(붙잡지 않음), 기한 넘김은 `intake_unaccepted` | 없음 | 해당 없음 | 단계를 부르기 전(`kickRestore`의 `stepLimit`) |
| 현관 결과의 장부 반영(1단계 정지 병합, 2단계 이웃, 4단계 게시) | 복원기 안. 조립은 현관 포트를 `inStep`으로 감싼다 | 답을 받은 순간 `pastLimit(stepLimit)`, 정각 이후면 거부(모름) | 없음(거부한 답은 복원기가 장부에 쓰지 않거나 `unknown`으로 적는다) | 해당 없음 | 단계를 부르기 전(`kickRestore`의 `stepLimit`) |
| 답 처리(`pump`) | 주기 `loop`의 `haltReason` → `answerLines.pump()` | `haltReason`. 박자 시간 기록(`beat_time`, 시계·기록 포트)은 그 앞 | 없음 | 해당 없음 | 박자 결과를 받은 뒤 |
| 시험 현관 대역의 소유자 입력(D-109) | 주기 `loop`의 `pump` 뒤 `admitTestInput`: 변수 판정(받음 표시·`stopping`·`stage >= 5`·`granted`) → 대역의 `testInput`(장부 시계 `shared.now()`) → 데이터 사본 → `ledger.enqueueInput` 얻기 → 문 → 호출 | 접수 문(`intake.intakeOpen`, (2)에 복원기 접수) 뒤 `stopping`(끝 차례를 맨 끝에 읽는다) | 없음 | 없음(입력은 사본, 쓰기 함수는 문 전에 얻는다) | 박자 밖(`beatLimit`이 비어 있다). 대역이 없으면(운영) 아무것도 읽지 않는다 |

## 조건과 코드 자리

조건 번호는 설계 조사의 목록(S1~S49)이다. 원문은 각 부품 문서의 "뒤 조각(N5·진입점·조립)이 지켜야 할 것"이다. 자리는 `boot.ts`의 기호 이름이다.

| 번호 | 조건 | 코드 자리 | 시험(`test/supervisor/runtime/`) |
|---|---|---|---|
| S1 | 원천 시계를 공유 시계로 한 번 감싸 모든 소비자에 | `make.sharedClock`, 장부 `clock: ledgerClock`, 복원기(`make.restorer`의 `ledgerClock`), 순서기 `ledgerClock: shared`, 서버 `clock`, 발급·내보내기 포트·답 줄 `clock: shared`, 박자에는 순서기가 넘긴 시계, 도구 포트(`tools`의 `clock: shared`) | `boot.test.ts` "같은 객체", "공유 시계를 거친다(S1)", "도구 처리기 포트의 자리(S41)" |
| S2 | 장부 한 열기를 박자·순서기·답 줄·결과·발급·송신 표식에 | `const ledger`(한 자리), 박자 여섯과 배정 포트(`beats`·`assignPorts`), 순서기, 발급(`make.issuance`), 답 줄 `ledger`·`results.ledger`(`make.lines`) | "같은 객체", 정적 "한 자리" |
| S3 | 복원기 게시 함수 하나 | `published`를 서버·내보내기 포트·답 줄·발급에, 박자에는 같은 복원기(접수 문은 `intake`가 효과의 문을 더해 감싼다) | "같은 객체" |
| S4 | 서버 하나 | `server = live`, 발급·내보내기 포트의 `server`, 답 줄 `table` | "같은 객체" |
| S5 | 조회 등록부 하나 | `make.queries()`를 내보내기 포트와 답 줄에 | "같은 객체" |
| S6 | 맡기지 않을 실행기 | 내보내기 포트는 답 줄에 위임(`make.sink`의 `withheld`), 배정·D-90 박자는 `lines.withheld` | "같은 객체" |
| S7 | 순서기 하나, 박자는 순서기로만 | `cycle = make.cycle` 한 자리 | 정적 "한 자리" |
| S8 | 내보내기 포트에 `issuanceOpen`을 반드시 | `make.sink`의 `issuanceOpen: issuance.issuanceOpen`. 발급의 깃발은 순서기 깃발에 박자 유효 문을 더한 것(`make.issuance`의 `cycle.issuanceOpen`) | "같은 객체"(빼면 실패, 아래 "일부러 틀리게") |
| S9 | 답 줄의 `credentials`는 발급의 것 | `make.lines`의 `credentials: issuance.credentials` | "같은 객체" |
| S10 | 끝낼 때 `issuance.shutdown()`만, 박자 안에서 기다리지 않음 | `finish`의 한 자리. 치명 판단은 박자가 돌아온 뒤 주기에서만 한다(박자 안의 포트는 끝 차례를 부르지 않는다). 발급을 만든 뒤의 7단계 실패도 `issuance.shutdown()` | "기동과 종료의 차례", "박자 약속의 거부", `boot-effects.test.ts` "조립 실패 뒤 정리", 정적 "한 자리" |
| S11 | `shutdown()`을 부른 시점 기록 | `shutdown_called`(공유 시계의 시각) | 끝 차례 차례 단언 |
| S12 | 발급 `observe`는 동기, 값과 섞지 않음, `maxBytes` ≤ 16,384 | 발급 기록은 이름·결과만(`make.issuance`의 `observe`), `maxBytes`는 진입점의 `CREDENTIAL_MAX_BYTES` | `entry.test.ts` |
| S13 | 주기로 `beat()` | 주기(`loop`) 1초 | "기동과 종료의 차례" |
| S14 | 호출 주기와 실제 간격을 따로 관측, 포트 대기 상한 | `beat_time`에 시작·끝 단조 시각, 박자 기한 `beatWaitMs` | 박자 기한 시험. 포트마다의 상한은 실측 뒤(남는 한계) |
| S15 | 서버 `deliver`에 `lines.deliver`, 박자마다 `pump()` | 서버의 `deliver`(답 줄이 선 뒤 `ready.deliver`), 주기의 `answerLines.pump()` | "pump 수 = 박자 수", 루프백의 인사 반영 |
| S16 | `candidate`마다 `noteCandidate` | 답 줄이 한다(`answers.ts`의 `candidate`). 조립은 답 줄의 `cycle`에 그 순서기를 넘긴다 | "같은 객체" |
| S17 | `takeRequery()`를 다시 묻게 | 꺼내 수를 기록만(`answerLines.takeRequery()`). 답 줄은 실행 ID만 내고 사유를 내지 않는다. 다시 묻기는 수명 박자의 간격 | 남는 한계 |
| S19 | D-90 박자에 같은 답 줄의 `evidence`·`withheld`, 증거 장부는 프로세스에 하나 | `beats.unreceived`(박자 함수 본문에서 `need(lines)`로 위임), `make.lines`의 `evidenceBook: createAnswerEvidenceBook()` | `boot-evidence.test.ts`(시한 뒤 빈 full이면 닫기 1회, 오염·대기·번호 변경·연결 바뀜은 0회), `boot-effects.test.ts` "D-90 박자의 증거·맡기지 않을 실행기는 같은 답 줄의", "읽기만 한다" |
| S20 | `reopen`, `not_initialized`를 첫 설치로 넘기지 않음. 첫 설치는 감독 밖의 일회성 진입점 `src/main/ledger-init.ts`가 한다(D-110) | `deps.openLedger`의 `mode: "reopen"` | "장부 not_initialized", 정적 `"create"` 0, `test/ledger-init.test.ts` "정적: src/에서 \"create\" 글자를 쓰는 곳은"(`src/ledger/` 밖에서 그 진입점 하나) |
| S21 | 필수 이웃에 현관·관측 중계·실행기 | `requiredPeers`(`settings.otherPeers`와 등록표의 활성 실행기) | "필수 이웃(S21)" |
| S22 | 1단계 전 서버가 보는 세대 `null` | 복원기를 감싸지 않고 넘김(`published`) | 루프백 1단계 전 맞춤 답 0 |
| S23 | `restoreDone`은 5단계 뒤만 | 순서기의 `restoreDone: () => stage >= 5 && effectsOpen()` | "관측 신호는 2단계를, 복원 끝은 5단계를" |
| S24 | `observationsSettled`는 2단계 뒤만 | `observationsSettled = () => stage >= 2` | 같음 |
| S25 | 게시 교체는 `deliver`·`pump` 밖 | 게시 교체가 없다(정한 것 4) | 정적 "다시 넣는 자리 없음" |
| S26 | `PeersPort` 행은 인증 연결과 검증한 인사가 맞은 것만 | `peers.ts`, 복원기 포트의 `peers: createPeers(…)` | 루프백(정책 일치 실행기 행으로 5단계가 열림) |
| S27 | `OccupancyPort`는 지금 서버 표 | 복원기 포트의 `occupancy` | 루프백 |
| S28 | 현관이 없으면 모름(던짐), 지어낸 `null` 없음 | 진입점의 `absent`(시험 값의 시험 현관 대역은 D-109의 예외: README "시험 현관 대역"), 복원기 포트의 `stopAuthority`·`publications`·`peers`(`inStep`이 감싼다) | "현관이 답하지 않으면 1단계를 같은 복원기로" |
| S29 | 새 업무는 `intakeOpen()`일 때만, 허가가 버려지면 새 복원기 | 박자의 접수 문 `intake`. 버려지면 96(`judge`, 주기 `loop`의 `haltReason`) | "낸 접수 허가가 버려지면", `boot-effects-loopback.test.ts` F4 |
| S33·S34 | 재개방 때 위임·새 객체 | **해당 없음.** 재개방을 두지 않는다(아래) | 정적 "한 자리와 재개방 없음" |
| S35 | `maxPendingWriteBytes` 주입 | 서버의 `maxPendingWriteBytes: settings.maxPendingWriteBytes`, 진입점 `MAX_MESSAGE_BYTES × 4` | `entry.test.ts`(산출값), `boot.test.ts` "같은 객체"(서버로 넘긴 값) |
| S36 | `nonces`는 장부, 요청 ID·nonce는 CSPRNG, `seal`은 키를 내주지 않음 | `nonces: ledger.nonceStore()`, `signer.ts` | "같은 객체"(같은 nonce 두 번째 거짓) |
| S37 | `deliver`는 던지지 않음 | 답 줄이 서기 전만 던진다(정한 것 3), 그 뒤는 답 줄 그대로 | "답 줄이 서기 전의 deliver" |
| S38 | 재료는 바이트로 한 번, 비면 거부 | 2단계(재료 읽기) | "연결 전에 거를 값" 표 |
| S43 | 보고의 `threw`·`rereads`·`clock`, 답 줄 `fault`, D-90·결과 검사 보고를 기록 | `summarize`: D-90은 결과 종류별 건수(`unreceivedOutcomes`, 건너뜀·거절·장부 고장은 사유까지)와 멈춘 이유(`unreceivedHalted`), 결과 검사도 같은 꼴(`resultCheck`·`resultCheckOutcomes`·`resultCheckHalted`), 다시 읽기는 `박자:사유` 건수(`rereadCauses`). `answer_fault`. 결과 검사가 판정하지 않은 digest 충돌은 `result_check_alert` 한 줄(`alertConflicts`, 실행마다 프로세스에서 한 번). 장부가 답에 실은 닫힌 실행의 경보(D-127·D-128)는 `ledger_alert` 한 줄씩(`ledgerAlerts`·`alertLedger`, 답 줄의 `observe`): `reason`(`closed_run_started`·`closed_run_running`·`unreadable`), `runId`(`unreadable`인 답의 경보는 `null`), 영수증은 `delivery`(`new`·`duplicate`), 실행기의 답은 `coverage`(상태 보고·밀린 사본 `partial`, 인사 `full`). 같은 경보는 프로세스에서 한 줄이다(`alertLedger`, `result_check_alert`의 `conflicted`와 같은 꼴): 열쇠는 영수증이면 실행 ID + 영수증 ID(열쇠에만 쓰고 줄에 싣지 않는다), 답이면 실행 ID + 경보 이름(상태 보고·밀린 사본·인사가 같은 열쇠). `unreadable`은 거르지 않는다(답의 경보는 실행 ID가 `null`이라 열쇠로 묶으면 뒤 경보를 삼킨다). 답 줄이 ack·줄의 상태를 정한 뒤에 기록하고 기록의 예외를 삼켜, 이 줄이 ack·장부를 바꾸지 않는다 | `boot-effects.test.ts` "D-90 박자의 기록", `boot-result-check.test.ts`, `boot-ledger-alert.test.ts`(같은 영수증의 재전송은 한 줄·다른 영수증 ID는 따로 한 줄, 실제 답 줄의 조회 답, 같은 실행의 같은 답 경보는 한 줄·`unreadable`은 매번, 기록이 던져도 ack 시도·장부 그대로). 경보 기준은 켜기 전 |
| S44 | 기록에 비밀 없음 | 결과 객체를 싣지 않고 갈래 이름·수만. 예외는 `result_check_alert`와 `ledger_alert`의 실행 ID다: 비밀이 아니고 장부에서 그 실행을 찾는 열쇠라 싣는다(digest·저장 자리·영수증 ID·실행기 이름은 싣지 않는다) | 정적 확인 없음(코드 읽기) |
| S45 | 결과 없음 판정의 답 자리는 프로세스에 하나이고 답 줄과 결과 검사 박자가 같은 것을 받는다(D-147). 결과 기다림 경보는 `checking`에 한도만큼 머문 실행마다 프로세스에서 한 줄(D-151) | `createStoppedAnswerBook()`을 `make.lines`의 `stopped`와 `beats.resultCheck`의 `stopped`에. `watchResultWait`(그 박자가 결과 검사를 불렀으면(`judgedAt`) 박자 기록 뒤, 장부의 관측 읽기로 본 `checking` 목록(`checkingRunIds` → `peekCheckingRuns`, 실패해도 장부 건강·허가 그대로)과 목록 뒤의 프로세스 단조 시각(`monoNow`, 공유 시계는 읽지 않음)을 `createResultWaitAlarm`에 넘김): `result_check_alert` `{ reason: "result_wait_overdue", runId, waitedMs }`. 같은 자리에서 그 박자의 `result_wait` 조회(`query_sent`)를 `createResultWaitQueries`에 넘기고 고른 요청 ID를 답 줄의 `releaseQueries`로 끝낸다(실행마다 최근 3개, `checking`을 떠나면 0). 한도는 설정 `resultWaitAlertMs`(양의 정수, 틀리면 `config`로 기동하지 않음), 없으면 잠정 90초(`RESULT_WAIT_ALERT_MS`) | `boot-result-check.test.ts` "같은 답 자리를", "경보 한도만큼 머문", "복원 5단계가 접수를 닫은 채", "경보의 감시 목록 읽기가 한 번 실패해도", "박자 도중(배정을 기다리는 동안)", "경보는 공유 시계를 읽지 않는다", "checking 실행의 머문 시간은 단조 시계로 잰다", "결과 기다림 조회는", "경보 한도가 양의 정수가 아니면" |
| S47 | 답 줄의 `results` 필수, 실제 폴더 | `deps.createResultBackend`(실패면 `result_dir:…`), `make.lines`의 `results: { backend, ledger }`. 백엔드는 마지막 경로 요소만 `lstat`한다. 상위 경로는 배포 전제(README 환경 표) | "결과 보관 폴더가 틀림" |
| S48 | 환경을 읽는 파일은 진입점뿐 | `src/main/supervisor.ts` | `test/entrypoints.test.ts` 환경 목록 |
| S49 | 감독의 듣기는 `tls-server.ts` 하나 | 서버 하나 | `test/entrypoints.test.ts` "감독에서 닿는 코드", "허용 파일 안의 두 번째 종류 듣기" |
| S41 | 도구 포트는 같은 장부·공유 시계·CSPRNG로 | `RunningSupervisor.tools` | "도구 처리기 포트의 자리(S41)" |

## 재개방을 두지 않는 까닭

장부를 다시 열면 박자·순서기의 재조회 넷이 부를 때마다 지금 장부에 위임하거나 순서기를 새로 만들어야 하고(S33), 서버를 새로 시작하면 등록부·내보내기 포트·답 줄·발급·자격 송신기·순서기를 함께 새로 만들어야 한다(S34, 연결 번호가 1부터). 그 조건 열 개 남짓을 지키는 대신 프로세스를 끝내고 재시작에 맡긴다.

- **얻는 것:** 옛 장부·옛 복원기·옛 서버의 값으로 판단할 길이 구조적으로 없다. 장부 잠금은 프로세스가 죽으면 운영체제가 푼다. 정적 시험이 장부 열기·복원기·순서기·서버의 자리를 하나씩, 다시 넣는 자리를 0으로 잠근다.
- **대가:** 잠깐의 장부 실패마다 재기동이다(복원 1~5단계와 모든 실행기의 재맞춤). 메모리 기억(`watch` 등)은 어차피 재기동에 비게 설계됐다. 배포가 `Recreate`라 교체 중 두 파드가 겹치지 않는다.
- **되풀이 재기동을 막는 것:** 현관이 없는 동안은 재시작하지 않고 같은 복원기로 1단계를 다시 부른다. 5단계가 닫힌 판정이면 닫힌 채 돈다. 재시작은 "새 복원기가 필요하고 지금 복원기로는 될 수 없을 때"만이다.

## 모름·실패 표

| 갈래 | 입력 | 결과 | 시험 |
|---|---|---|---|
| 대조·복원 전 값 | 복원 1단계 전에 붙은 연결의 맞춤 요청 | 맞춤 답 0, `deliver` 0, 세대 `null` | `boot-loopback.test.ts` 1 |
| | 답 줄이 서기 전의 `deliver` | 던져 그 연결을 닫음 | "답 줄이 서기 전의 deliver" |
| | 2단계 전 | `observationsSettled` 거짓, `restoreDone` 거짓 | "관측 신호는 2단계를" |
| | 현관 무응답 | 1단계 되풀이, 재시작 없음, 박자는 서버 tick만 | "현관이 답하지 않으면" |
| | 1단계 뒤 필수 실행기 하나가 늦게 붙음 | 붙기 전에는 2단계·현관 이웃 행 0. 붙은 다음 주기에 2단계를 한 번 부름, 열림. `restore_wait`(`missing` 1) → `restore_wait_end`(`gathered`) | `boot-peer-wait.test.ts` (가) |
| | 필수 실행기 하나가 25초 안에도, 그 뒤 2단계의 현관 답 전에도 붙지 않음(단계 기한 30초 / 10초) | 25초 뒤 2단계를 부르고 새 기한으로 한 번 판정, `peer_unconfirmed,occupancy_unconfirmed`로 닫힌 채 돎, 96 아님. 늦게 붙어도 다시 기다리지 않음 | (나) |
| | 필수 실행기 하나가 이미 붙음 / 둘이 이미 모두 붙음 / 활성 실행기 0 | 1단계 다음 주기에 2단계, 열림, 기다림 기록 0(첫 확인에서 모였거나 기다릴 실행기가 없다) | (다) 둘, (마) |
| | 기다리는 중 멈춤 / 기다림이 끝나는 동기 구간에서 멈춤 | 2단계 호출·점유 차단·양성 관측 쓰기 0, 0 | (라) |
| | 필수 실행기 둘, 하나만 붙음 / 둘 다 없음 | 둘 다 모이기를 25초 기다린 뒤 2단계를 한 번 부름, `peer_unconfirmed,occupancy_unconfirmed`로 닫힘. `restore_wait`(`missing` 1·2) → `restore_wait_end`(`lapsed`) | (바) |
| | 필수 실행기 둘 가운데 하나만 붙은 채 기다리는 중 나머지가 붙음 | 붙은 다음 주기에 2단계를 한 번 부름, 열림. `restore_wait_end`(`gathered`) | (바) |
| | 실행기 둘, A가 장부 밖 실행(`cleanup_pending`·`preparing`)을 인사 → 200ms 뒤 끊김 → A가 빈 full·`not_started`로, B가 빈 full로 인사 | 둘 다 모인 뒤 열림, `slotFree("worker")` 거짓, `slot_holds` 1행(`outside_ledger`, `holds_slot` 1): A의 앞 인사를 모은 관측 | (사), `boot-earlier-hellos.test.ts`(실제 연결 표·서명한 인사) |
| | 실행기 하나, 1초 주기, 장부 밖 `cleanup_pending` 인사 +1,200ms → 끊김 +1,600ms → 같은 주체가 빈 full·`not_started`로 다시 인사 +2,800ms, 현관 이웃 행의 답 +1,000·+1,450·+2,900ms | 여섯 모두 열림, `slotFree("worker")` 거짓, `slot_holds` 1행(`outside_ledger`, `holds_slot` 1), 현관 이웃 행은 2단계에서 한 번 | `boot-earlier-hellos.test.ts` |
| | 모은 인사의 열쇠가 한 실행기에서 64개를 넘음 | 더 모으지 않고 넘침 표시, 2단계가 `occupancy_unresolved`로 닫음 | `early-hellos.test.ts` 상한, `test/ledger/restore-earlier.test.ts` (5) |
| | 모은 인사에 장부 안 실행의 옛 `running`, 장부에는 그 뒤의 종료 영수증 | 차단 0행, 점유 불일치·다시 묻기 0, 양성 관측 0 | `test/ledger/restore-earlier.test.ts` (4) |
| | 연결을 유지한 A가 `running` 인사 뒤 같은 연결로 종료 영수증(과 정리 영수증, 판정 전·뒤)을 보내고 B가 +120ms에 합류, 2단계는 그 뒤 주기. 또는 `cleanup_pending` 인사 뒤 같은 연결의 정리 영수증 | 열림, 차단 0행, 작업자 슬롯 빔(연결 표의 A 인사는 그대로) | `boot-earlier-hellos.test.ts` D-179 묶음, `test/ledger/restore-earlier.test.ts` (7) |
| | 장부가 종료 영수증을 받은 뒤 새 연결에서 `running` 인사 | `state`·`holds_slot` 1 한 행, 작업자 슬롯 막힘 | 같은 묶음, (7) 대조 |
| | 장부의 대기 실행을 지정 실행기(또는 지정 실행기가 아닌 B)의 첫 인사가 `finalized`라 답한 뒤 끊겨 빈 full로 다시 인사 | 열림, 그 실행 `startBar` `run_blocked`, `state`·`holds_slot` 0 한 행, 작업자 슬롯 빔. 양성 관측 없이도 시작 후보와 `startRun`이 막는다 | 같은 묶음, (6)·(9), D-180 묶음 |
| | 2단계가 모은 것을 읽은 뒤 그 단계를 받아들이기 전에 B가 장부 밖 `finalized` 실행을 인사(현관 답 뒤 약속 차례 0~10) | 받아들이기 전이면 `outside_ledger`·`holds_slot` 0 한 행(5단계가 적음), 받아들인 뒤면 0행. 2단계 뒤 넘침은 5단계가 `occupancy_unresolved`로 닫음 | 같은 묶음, (8) |
| | 기다리는 동안 장부 읽기가 던짐(실제 연결 표·운영과 같은 1초 주기) | 기다림의 조회가 부른 장부 읽기 0, 현관 호출 0, 96 아님 | (아) |
| | 2단계의 기한을 정하는 시계 읽기 안에서 멈춤(실행기 하나·둘, 기다림이 모여 끝난 뒤) | 2단계 호출·점유 차단·양성 관측 쓰기 0, 0 | (자) |
| | 5단계 닫힌 판정 | 끝내지 않고 닫힌 채 박자. 기한이 지난 작업에는 `task_cancel`, 기한 안의 작업에는 `status_query`가 나간다(입력마다 그 봉투 하나) | "5단계가 닫힌 판정이면", `boot-effects.test.ts` "처음부터 닫힌 5단계에서도 기존 실행의 정지는"·"상태 조회는" |
| 연결 전에 거를 값 | 환경 하나 빈 값·꼴 틀림 | 91, 파일 읽기 0 | `entry.test.ts`, `test/entrypoints.test.ts` |
| | TLS 키 0바이트, 신뢰 묶음 없음, 서명 키가 Ed25519 아님 | 92, 서버 시작 0 | "연결 전에 거를 값" 표 |
| | 등록표 읽기 실패, `environment` 불일치 | 93, 서버 시작 0 | 같음 |
| | 장부 `not_initialized`, `locked` | 94, 서버 시작 0, `create`로 넘어가지 않음 | "장부 not_initialized", "장부 locked" |
| | 결과 폴더가 틀림 | 94, 장부 닫음 | 표 |
| | 순서기 정책 범위 밖(`resendEveryMs` 19,001) | 95, **서버 시작 0**(서버 전에 거름) | 표 |
| | 서버 `listen_failed`·`no_material` | 95·92, 장부 닫음 | "서버 시작 실패" |
| | 서버를 연 뒤 조립 생성자가 던짐 | 발급을 만들었으면 발급 문으로(깃발 → 서버), 아니면 서버를 닫고 장부를 닫고 95 | "조립 생성자가 던지면", `boot-effects.test.ts` "조립 실패 뒤 정리" |
| 치명 → 종료 | 박자 약속의 거부 | 끝 차례 → 96 | "박자 약속의 거부" |
| | 장부 `health().writable === false` | 박자·`pump` 전에 끝 차례 → 96, 다시 열지 않음 | "장부가 쓸 수 없게 되면" |
| | 낸 허가가 버려짐 | 다음 박자 전에 끝 차례 → 96, 상태 조회 0 | "낸 접수 허가가 버려지면", `boot-effects-loopback.test.ts` F4 |
| | 박자가 기한을 넘김(서버 tick이 한도 + 1ms) | 남은 박자·갱신 기록·송신 0, 96 | `boot-effects-loopback.test.ts` F1 |
| | 수명 박자 안의 실행 목록 읽기가 박자 한도 + 1ms(기한이 끝난 기존 작업) | 종료 기록 0, 96, 같은 장부의 새 기동이 다시 넘기는 취소 0 | `boot-effects.test.ts` R1 |
| | 박자 부품의 마지막 외부 호출 안에서 박자 기한이 지남(수명의 시계, 재전송·배정의 서명, 배정의 난수, D-90의 `confirm`, 끊김의 앞 실행기 쓰기) | 그 쓰기 0, 결과 `beat_closed`. 대조군(기한 안)은 그대로 쓴다 | 각 부품 시험 "박자 유효 문" |
| | 박자 유효 문 안의 장부 건강 읽기나 허가 읽기가 박자 한도 + 1ms(기한이 끝난 기존 작업) / 한도 − 1ms | 종료 기록 포트 호출 0, 96 `beat_lapsed` / 호출 1, 0 | `boot-effects.test.ts` "유효 문 안의 읽기가" |
| | 공유 함수가 내보내기 포트의 수신 객체·`send`·표식 메서드(`markStartDispatch`)를 얻는 접근자, 수명 박자가 장부 포트 객체·쓰기 메서드를 얻는 접근자 안에서 박자 기한이 지남 | 표식·송신·쓰기 0, `beat_closed`. 대조군(기한 안)은 그대로 | 재전송·배정·수명 시험 "접근자 안에서" |
| | 허가 읽기(`restorer.intakeOpen`)가 던짐 | 96 `intake_unreadable`(처음부터 닫힌 판정과 구별) | `boot-effects.test.ts` R5 |
| | 배정 박자의 접수 문 안 허가 읽기 한 번이 던짐 / 그 예외를 붙잡은 박자가 뒤이어 기한 + 1ms를 씀 | 접수 문의 허가 읽기 1회, 답 처리 0·업무 쓰기 0·96 `intake_unreadable` / 기록은 `reason: intake_unreadable`, `later: beat_lapsed` | `boot-effects.test.ts` "허가 읽기 한 번의 예외와 치명 사유" |
| | 수명 박자가 내보내기 포트의 `send`를 얻는 접근자 안에서 박자 기한이 지남(갱신·취소·조회) | 포트 진입 0, 적은 갱신·종료는 `*_recorded_not_sent`(`beat_closed`), 조회는 기다리는 조회 0 | `life-loop.test.ts` "싣기" |
| | 재전송 시작의 마지막 판정에서 유효 문 안의 읽기가 1ms를 써 발행 + 19,001ms | `start_expired`, 포트 호출 0(19,000ms 대조는 싣는다) | `resend.test.ts` "시작의 마지막 판정" |
| | 진행 중인 D-90 박자 안에서 부른 유효 문 | 열림, 단조 시계 1회, 증거 포트·답 줄·서버 호출 0, 쓰기 0 | `boot-effects.test.ts` "D-90 박자 안의 박자 유효 문" |
| | 박자 안의 허가 읽기 한 번만 던지고 다음 읽기는 정상 | 처음 본 사유를 붙잡아 96 `intake_unreadable`, 업무 쓰기 0 | `boot-effects.test.ts` "한 번만 던져도" |
| | 박자 시간 기록 안에서 허가 폐기, 쥔 답 있음 | `pump` 0, 96 `intake_discarded` | `boot-effects.test.ts` R4 |
| | 멈춤 요청과 같은 차례의 박자 거부 / 장부 고장 뒤 다음 확인 전 멈춤 | 96(0으로 덮지 않음) | `boot-effects.test.ts` F5 |
| | 끝 차례의 서버 닫기 실패 | 96 | "서버 닫기가 실패하면" |
| | 처리하지 않은 예외·거부 | 97(진입점) | 미시험(아래 남는 한계) |
| 시간 경계 | 파일 읽기·서버 시작·복원 단계·박자·끝 차례의 기한 정각(결과가 먼저 / 타이머가 먼저) | 둘 다 만료: 92·95·96·96·96 | "기다림마다 기한" |
| | 파일 읽기·서버 시작·5단계·끝 차례·7단계 정리의 동기 비용이 상한 + 1ms | 92·93·95·96(5단계 허가를 받아들이지 않음)·96·`serverClosed:false` | `boot-effects.test.ts` F2 |
| | 끝 차례의 마지막 장부 닫기, 또는 첫 치명 기록이 상한 + 1ms / 장부 닫기가 상한 1ms 전 | 96 `shutdown_incomplete=lapsed` / 0 | `boot-effects.test.ts` R3 |
| | 박자를 부르기 전 시각이 유한하지 않음 | 박자 0, 96 `beat_unarmed` | `boot-effects.test.ts` R7 |
| | 복원 단계 기한 정각에 받은 현관 답(1단계 정지, 4단계 두 번째 게시) | 장부에 반영하지 않음, 96, 새 기동의 4단계가 다시 물음 | `boot-effects.test.ts` F3 |
| | 기한 1ms 전의 결과 | 받음 | `waitUntil` 시험, "대조군: 기한 1ms 전" |
| | 원천 시계 후퇴 | 장부·서버·복원기·도구 포트 시각이 하한에 멈춤, 순서기는 `regressed`를 앎 | "공유 시계를 거친다(S1)" |
| | 기동 중 멈춤(서버 전 / 서버 시작 대기 중) | 0, 서버 시작 0 / 늦게 선 서버를 닫고 0 | "기동 중 멈춤" |

## 뒤 조각이 지켜야 할 것

- **차트 짝(N5c, homelab):** README 환경 표의 "차트 짝" 다섯(`OLIVE_REGISTRY_FILE`, `OLIVE_ENVIRONMENT`, `OLIVE_TARGETS`, `OLIVE_POLICY_REVISION`, `OLIVE_RESULT_DIR`)을 더하고, `OLIVE_TLS_DIR`·`OLIVE_TRUST_DIR`을 감독에는 늘 준다. 서명 키 Secret의 키 이름을 `supervisor-signing.key`로 맞춘다(지금 차트의 이름은 확인하지 않았다). 결과 폴더를 장부 PVC 아래에 둘지 정하고, 그 상위 경로에 링크를 두지 않는다(기동은 마지막 요소만 본다).
- **현관(O08):** `FrontDoorPorts` 셋을 채운다. 권위 정지 기록은 모르면 던지고 "기록 없음"을 지어내지 않는다. 이웃 행은 현관(`front-door`, v2)과 관측 중계(이름을 진입점의 `observation-relay`와 맞춘다)를 그 연결이 실제로 쓰는 판과 인사에서 확인한 정책으로 낸다. 한 단계의 모든 답이 30초(`restoreStepWaitMs`) 안에 와야 한다(4단계는 게시 전부가 이 기한 하나를 나눠 쓴다). 넘기면 그 답은 모름이고 96이다.
- **연결 하나 닫기:** `closeConnection`은 D-90 박자의 새 인사 갈래만 부른다. 조립은 그 박자 포트의 `rehello`에 같은 서버의 `closeConnection`, 닫기 문(`cycle.issuanceOpen() && effectsOpen()`), 프로세스에 하나인 기억, 서버에 넘긴 재접속 제한 창을 넘긴다(`dispatch/unreceived.md` "새 인사를 부르는 갈래"). 다른 자리에서 부르려면 같은 기억과 닫기 문을 거친다.
- **관리 통로(M1a):** 상태는 조립의 기록(`restore_step`, `beat`의 D-90 건수·사유, `fatal`)과 같은 값을 읽는다. 도구 처리기 포트(`tools`)를 관리 명령에 다시 쓰지 않는다. 감독의 두 번째 듣기라 `test/entrypoints.test.ts`의 "감독에서 닿는 코드" 단언에 한 칸과 까닭을 더한다.
- **자리 풀기(D-149 ④):** 조립이 설정과 무관하게 `release` 포트(장부 쓰기 셋 `closeRunByOperator`·`abandonResult`·`releaseSlotHold`, 고장을 표시하지 않는 읽기 `peekHolds`, 문, 기록 `admin_release`)를 늘 만든다. 문(`gate`)은 시험 작업의 문과 같은 조립 변수(끝 차례·끝낼 사유)·박자 기한·요청 기한을 보되 접수 허가(`granted`)는 보지 않고, 5단계 전이면 `restore_not_done`이다(README "감독 관리 통로"의 "자리 풀기"). 래치를 부르지 않고 장부를 읽지 않는다.
- **시험 작업 넣기(M1t):** 운영 값에서는 켜지 않는다(차트 CI가 막을 일). 접수 판단(`intake`)은 공개 면(`RunningSupervisor`)에 더하지 않았다: 조립이 `settings.testJobs`일 때만 만드는 `testJob` 포트의 문(`gate`)이 조립 변수(끝 차례·끝낼 사유·5단계·받아들인 허가 `granted`)와 박자 기한·요청 기한만 보고, 접수 허가·정지는 장부가 쓰기 트랜잭션 안에서 다시 본다(쓰기 모드 `start`, README "감독 관리 통로"). 문은 래치(`look()`·`haltReason()`)를 부르지 않고 장부를 읽지 않는다. 복원기를 직접 읽지 않는다: 기한을 넘긴 5단계의 허가는 장부에 남아 있을 수 있다.
- **도구 처리기를 부르는 길(O10):** `RunningSupervisor.tools`로만 포트를 만들고 처리기 문맥의 `now`도 거기서 읽는다. 처리기 호출을 박자와 겹치지 않게 부른다.
- **역할 프로필(O11·O12):** 배정 정책에서 연결한 것은 등록행(적용한 등록표에서), 기대 프로필 revision(`OLIVE_PROFILE_REVISIONS`), 고정 계정(`OLIVE_ACCOUNT_NAME`)과 자격 판(`OLIVE_ACCOUNT_REVISION`), 자격 참조 포트(`credentialPort`)다(`assign-policy.md`). 값이 없으면 각각 닫힌 값이다. 실행 계획·요청 한도·배정 전 사실은 운영 값에서 닫힌 값이다: 요청 한도 0이라 배정 박자가 `policy_rejected`로 끝나고, 사실 포트는 모두 모름이다. 시험 값(설정 `testAssign`)에서만 시험 숫자와 시험 사실 공급자(`test-assign.ts`: 앞 실행의 종료 미확인은 장부에서, 나머지 다섯은 고정 T1 부탁일 때만 `false`, D-130)를 쓴다(README "시험 배정 값").

## 남는 한계

- **현관이 없으면 접수가 열리지 않는다.** 감독은 듣고 서버 tick만 돌리며 맞춤 요청에 답하지 않는다.
- **정지를 푼 뒤 다시 여는 것은 재시작이다.** 5단계가 닫힌 판정이면 같은 프로세스에서 새 복원 시도를 하지 않는다.
- **필수 실행기가 2단계 앞 기다림(25초) 안에 모두 붙지 않으면 기다림을 끝내고 2단계를 부른다(`restore_wait_end` `lapsed`).** 25초는 2단계 **호출**을 미루는 상한이고, 접수가 닫히는지는 2단계가 현관 이웃 행의 답을 받은 **뒤** 연결 표에서 이웃·점유를 읽는 때(`peers.ts`, `restore.ts`의 `step2`) 필수 실행기가 모두 있는지로 갈린다. 기다림이 끝난 뒤라도 현관 답 전에 인사하면 그 기동에서 세어 접수가 열릴 수 있다. 그 읽기 때 빠져 있으면 `peer_unconfirmed`·`occupancy_unconfirmed`로 닫힌 채 돌고, 그 읽기 뒤에 붙은 실행기는 다음 재시작에서 센다. 재접속 간격이 이미 길어진 실행기(최대 30초에 흔들림 0.2, 최대 36초)는 이 창을 놓칠 수 있다. 25초와 재접속 최대 간격을 어떻게 맞출지(실행기 간격을 줄이거나 기다림을 늘림)는 정하지 않았다(D-178, 시험 클러스터 실측 뒤). 현관·관측 중계의 이웃 행은 기다리지 않는다(2단계가 부를 때 한 번 묻는다).
- **장부 밖 실행이 있는 장부에서는 실제로 끝난 실행도 작업자 슬롯을 막는다(D-178).** 2단계 전에 받은 인사의 장부 밖 실행은 나중 인사가 덜 활동적인 상태(`preparing` 뒤 `not_started`, 정리 영수증 뒤 `finalized`로 빠짐)를 말해도 슬롯 차단을 낮추지 않는다. 장부는 끝났다는 보고만으로 차단을 낮추지 않는다는 원칙이고, 어느 쪽이 정직한 전이인지 감독이 가를 근거가 없다. 그래서 장부를 사본에서 되살리거나 실행기 저장소를 둔 채 장부만 새로 만든 뒤에는 그 종류의 작업자 슬롯이 잘못 막힐 수 있다. 푸는 길은 그 실행기 파드를 새로 띄운 뒤 점유 관측 풀기(`releaseSlotHold`, 관리 통로·`homelab olive release`)이고, 그 실행 ID는 계속 시작하지 못한다(`src/ledger/ledger.md` "점유 관측 풀기").
- **모으기가 보지 못하는 인사.** 감독에 닿기 전에 끊긴 인사, 인사를 받은 뒤 2단계 전에 감독이 죽은 경우(모은 것은 메모리뿐이라 다음 프로세스는 모른다), 인사 하나에 싣지 못한 실행(계약의 상한 8개), 2단계를 받아들인 뒤 받았다가 답 줄이 처리하기 전에 끊긴 연결의 인사(답 줄은 끊긴 연결의 인사로 장부 밖 실행을 적지 않는다, `recordAnswerSightings`)다. 2단계를 받아들인 뒤 5단계 전에 감독이 멈추면, 2단계가 읽은 뒤 받아들이기 전에 받은 인사도 장부에 남지 않는다(그것은 5단계가 적는다). 장부 안 실행의 옛 인사는 대기 실행 막기 밖에는 일부러 쓰지 않는다(정한 것 9).
- **기다림 없이 바로 2단계를 부르는 쪽보다 덜 막거나 더 닫는 순서가 둘 남는다(D-179).** 메모리에만 모으고 주기마다 지금 연결 수를 세는 선택의 대가다. 기다림이 없으면 1단계 다음 주기에 2단계를 부르므로 같은 사건 순서에서도 첫 2단계의 때가 다르다.
  - **기다리는 중 재기동하면 모은 것을 잃는다.** A가 장부 밖 실행을 인사한 지 150ms 뒤 B를 기다리는 중에 감독이 정상 정지하고 같은 장부로 다시 기동해 두 실행기가 빈 full로 인사하면, 기다림 없이 바로 부른 쪽은 앞 기동의 2단계가 이미 쓴 차단 1행으로 작업자 슬롯을 막고, 여기서는 앞 기동이 2단계 전에 멈춰 0행이라 슬롯이 열린다.
  - **두 확인 사이에만 붙은 실행기는 세지 못한다.** B가 +1,200ms부터 +1,300ms까지만 A와 함께 연결돼 있으면, 기다림 없이 바로 부른 쪽은 현관 이웃 행의 답 때 둘을 확인해 접수를 열고, 여기서는 1초 주기의 다음 확인에서 B가 빠져 25초를 기다린 뒤 `peer_unconfirmed`·`occupancy_unconfirmed`로 닫는다. 둘 다 정상 종료 0이다.
- **박자 하나의 기한(5초)이 포트마다의 상한을 대신한다.** 포트마다 상한은 시험 클러스터 실측 뒤 정한다(S14).
- **5단계 결과를 받기 전의 허가는 사유로 붙잡지 않는다.** 5단계는 첫 호출 안에서 동기로 허가를 내고 결과는 그 뒤에 받으므로, 그 사이에 문을 읽으면(같은 동기 구간의 서버 tick 등) 받아들이지 않은 허가가 보인다. 이를 사유로 붙잡으면 정상 기동이 96으로 끝나므로 닫힘으로만 읽고, 결과를 기한 안에 받지 못하면 복원 단계의 기한이 96으로 끝낸다.
- **재전송 시작과 갱신의 마지막 판정에는 시계 읽기 하나가 유효 문 뒤에 남는다.** 시작의 마지막 판정은 유효 문 → 시작 시한(장부 시계) → 송신, 갱신은 유효 문 → 13,000ms 여유(앞 임대 끝·봉투 시한·작업 기한, 장부 시계) → 송신 차례이고, 장부 시계 읽기 자체에 쓴 시간은 박자 기한 판정에 들어가지 않는다(장부 시계는 조립의 직접 함수라 접근자·포트 지연이 없다는 전제). 박자 기한(단조 시계)과 시작 시한(장부 시계)은 한 번의 읽기로 같이 볼 수 없어, 비용이 큰 유효 문(장부 건강·허가 읽기)을 앞에 둔다(`dispatch/send-gate.md` "남는 틈").
- **박자 유효 문은 장부 호출 직전까지만 본다.** 장부 호출(동기 커밋) 안에서 흐른 시간은 그 쓰기를 막지 못한다. 그 쓰기는 기한 안에 시작한 것이고, 결과를 받아들이는 순간의 박자 기한 비교가 96으로 끝낸다. 실행기로의 송신은 발급 깃발 뒤 서버의 인정 재확인·`finalCheck`를 지나고, 그 사이 박자 기한은 다시 보지 않는다.
- **장부의 접수 허가 자체는 기한을 넘긴 5단계에도 남는다.** 복원기가 5단계 안에서 동기로 내기 때문이다. 조립의 소비자(박자·발급 깃발·자격 값)는 `intake_unaccepted`로 보지 않고 곧 96으로 끝난다. 복원기·장부를 직접 읽는 새 소비자는 이 문을 거쳐야 한다.
- **동기 비용은 끊지 못한다.** 기한은 동기 일이 돌아온 뒤 받아들이는 순간에 판정한다. 그 일이 이미 장부에 쓴 것(현관 답을 기한 안에 받은 뒤의 반영 비용 포함)은 되돌리지 않는다.
- **다시 물을 실행(`takeRequery`)은 수만 기록한다.** 실제 조회는 수명 박자의 간격(`answerTimeoutMs`)을 따른다.
- **수명·배정 정책은 기동 때 검사하지 않는다.** 배정은 부를 때 `policy_rejected`로 돌지 않는다.
- **같은 장부 경보는 프로세스에서 한 줄뿐이다(`ledger_alert`).** 실행기는 ack를 받을 때까지 같은 시작 영수증을 다시 보내고(정지 세대를 모르면 ack가 없어 계속 온다), 인사·조회의 답은 연결·조회마다 다시 온다. 그 반복은 줄을 다시 남기지 않는다(S43의 열쇠). 기억은 메모리뿐이라 감독이 다시 뜨면 다시 한 줄을 남기고(그때 처음 받은 재전송은 `delivery: "duplicate"`), 프로세스가 사는 동안 본 경보 수만큼 자란다. `unreadable`은 거르지 않아 같은 이상한 답이 다시 오면 매번 한 줄이다.
- **97(처리하지 않은 예외)은 시험하지 않았다.** 진입점의 처리기 한 줄이다. 연결 서버의 TLS 수락이 시계 예외를 잡지 않는 경로가 여기에 든다(`transport/server.md`).
- **재기동을 걸친 시계 비후퇴는 없다.** 공유 시계의 하한은 메모리에만 있다.
