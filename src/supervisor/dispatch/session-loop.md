# 세션 박자 (`session-loop.ts`)

세션 실행기 하나에 세션 실행을 접수하고, 장부가 받은 증거로 `startSession`을 부른 뒤 그 답으로 `session_start`를 낸다. 닿지 않은 세션 시작, 모른다고 옮긴 세션 실행, 깨짐 보고를 받은 세션 실행(D-52), 그 세션의 말을 잊은 세션 실행, 하루 교체 시각을 지난 세션 실행, 접수됐지만 시한 안에 시작되지 않은 세션 실행에는 `session_stop`을 적는다. 상태를 갖지 않아 감독이 다시 떠도 장부만 읽어 이어 간다. 장부 밖에서 읽는 것은 하나다: 세션 입력 송신기가 기억하는, 보냈는데 답을 모르는 말의 목록이다.

## 켜지는 조건

조립(`runtime/boot.ts`)은 `runtime/assign-policy.ts`의 `sessionPolicyFrom`이 정책을 낼 때만 이 박자를 부른다. 정책은 아래가 모두 맞을 때만 있다.

- 적용한 등록표의 활성 세션 실행기 줄이 정확히 하나다.
- 그 줄의 대상이 대상 표(`OLIVE_TARGETS`)에서 `session` 자리를 가진다.
- 등록표 상태가 그 주체의 키를 믿는다.
- 고정 계정이 하나다(감독 계정, D-126).

하나라도 빠지면 정책은 `null`이고 박자를 부르지 않는다. 장부 쓰기·송신·기록 줄이 모두 0이다(`test/supervisor/runtime/boot.test.ts` "세션 박자 조립"). 지금 배포의 대상 표에는 `session` 자리가 없다.

부르는 자리는 배정 박자 바로 뒤, 같은 배정 박자 함수 안이다. 그래서 순서기의 문(복원 5단계, 발급 닫힘, 시계)이 배정과 같이 걸린다. 결과는 `session_beat` 기록 한 줄이고 배정 박자의 결과는 바꾸지 않는다. 박자 함수가 던지면 `session_beat`의 `kind: "threw"`다.

## 한 박자의 차례

1. **정책·접수.** 정책이 `null`이면 어떤 포트도 읽지 않고 `no_session_target`. 접수가 닫혔거나 정지 세대를 모르면 쓰지 않는다.
2. **정지와 깨짐 보고(I7, D-52).** 이 실행기의 세션 실행 가운데 아래에 `session_stop`을 적고 한 번 내보낸다. 한 실행에 정지는 하나다: 종료 지시가 이미 적힌 실행(`instructionTimes`의 `lastStopAt`)에는 어떤 까닭으로도 다시 적지 않는다. 위에서부터 처음 맞는 까닭 하나를 쓴다(결과의 `cause`). 정지를 하나라도 시도한 박자는 시작하지 않는다.
   - `broken_report`(사유 `session_broken`): `preparing`·`running`·`unknown_running`이고 그 실행의 반영 전 깨짐 보고(`pendingReports`의 `report_session_broken`)가 있다. 접수됐지만 시작되지 않은 `preparing`도 여기서 정지한다.
   - `unknown_running`(사유 `session_broken`): 실행기 쪽 세션을 모른다.
   - `input_forgotten`(사유 `daily_rotation`): `running`이고 그 세션의 말을 하나라도 잊었다(아래 "잊음").
   - `daily_rotation`(사유 `daily_rotation`): `running`이고 아래 "하루 교체"의 때가 됐다.
   - `accepted_not_started`(사유 `session_broken`): `preparing`이고 접수 영수증이 있고 `session_start` 발행 + `SESSION_ACCEPTED_STOP_AFTER_MS`가 지났다(아래 "접수 뒤 시한").
   - `start_unreached`(사유 `session_broken`): `preparing`이고 그 `session_start`가 아직 답을 받지 못했고(미응답 목록에 있음) 발행 + `SESSION_START_UNREACHED_MS`가 지났다. 그 값은 `session_start` 봉투 수명 + 시계 차이라, 지나면 어느 실행기도 그 봉투를 받을 수 없다. 접수 영수증이 있으면 닿은 시작이라 이 까닭으로는 정지하지 않는다.

   깨짐 보고는 그 실행에 정지가 장부에 적힌 뒤에만 `settleReport`로 마친다(내보내지 못했어도 적혔으면 마친다). 정지를 적지 못하면 보고를 남겨 다음 박자가 다시 정지를 시도한다. 이미 정지가 적혔거나 열린 상태가 아닌 실행의 보고는 정지 없이 마치기만 한다(결과 `reports_settled`, 그 박자도 시작하지 않는다). 보고의 표식 digest는 대조하지 않는다: 장부가 지정 실행기·세대가 맞는 보고만 받고, 표식이 다르다고 무시하면 깨진 세션이 남는다. 잘못된 정지의 비용은 전체 재시작 한 번이다.
3. **자리.** 세션 자리를 쥔 실행(`preparing`·`running`·`stopping`·`unknown_running`)이 `preparing`·`running`이면 `idle`. 다른 실행기의 것이면 `slot_other_executor`. `stopping`·`unknown_running`이면 그 실행이 교체의 앞 실행이다. 없으면 첫 세션이다.
4. **계정.** 정책에 고르는 함수(`selectAccount`)가 있으면 여기서 부른다. 연결과 증거보다 먼저라, 실행기가 다시 뜨는 동안에도 계정을 기다리는 까닭이 보인다. 이 박자가 읽은 실행 목록을 넘긴다. 조립은 `OLIVE_ACCOUNT_SWITCHING=on` 일 때만 넣는다(`accounts/account-judge.md` "고른 계정을 쓰는 곳"). 없으면 고정 계정이다.
   - 답이 기다릴 까닭(`accounts/fixed.ts` 의 `AccountHold`)이면 접수도 시작도 하지 않고 그 까닭으로 보류한다. 고정 계정으로 물러나지 않는다. 함께 온 다시 볼 때(`opensAt`)는 쓰지 않는다.
   - 자격 참조를 읽은 뒤(6) 같은 함수를 한 번 더 부른다. 읽기를 기다리는 동안 관리자가 다른 계정을 고르거나 그 계정이 막힐 수 있어서다. 계정이 다르면 `account_changed`, 기다릴 까닭이면 그 까닭으로 보류하고 접수도 시작도 하지 않는다. 다음 박자가 처음부터 고른다. 이 확인과 시작 지시 사이에는 `await`가 없다.
5. **연결·증거.** 연결 후보에 그 세션 실행기의 인사가 있어야 하고(없으면 `executor_not_linked`), 인사의 정책 revision이 기대값과 같아야 한다(`policy_mismatch`). 증거는 `sessionEvidence`로 읽는다.
   - 첫 세션: 그 실행기의 **가장 늦은** 규칙 확인이 `rule_present`이고 재시작 표식·허가를 실었을 때만 쓴다. 가장 늦은 확인이 `rule_missing`이면 앞의 `rule_present`로 되돌아가지 않는다(D-51).
   - 교체: 앞 실행의 가장 늦은 인수와, **그 인수의 새 표식을 실은** 가장 늦은 규칙 확인을 쓴다. 장부는 교체 때 규칙 확인의 표식을 대조하지 않으므로(PR1의 미확인) 옛 세대의 확인을 넘기지 않게 이 박자가 맞춘다.
   - "가장 늦은"은 그 줄의 시각(규칙 확인의 `checkedAt`, 인수의 `takenOverAt`)으로만 정한다. 가장 늦은 시각을 둘 이상이 나누거나 시각이 읽히지 않으면 고르지 않고 `rule_check_order_unknown`·`takeover_order_unknown`으로 보류한다. 장부 읽기의 줄 순서는 쓰지 않는다: 시각이 같은 줄 사이의 차례는 무작위 ID라, 그것으로 고르면 같은 밀리초의 늦은 `rule_missing`이 `rule_present`에 가려질 수 있다. 출구는 실행기가 더 늦은 시각의 증거를 내는 것이다.
6. **대기 실행.** 이 실행기의 `queued` 세션 실행이 하나면 그것을 쓰고(감독 재시작 뒤 남은 것 포함), 없으면 접수한다(`admitRun` kind `session`). 둘 이상이면 `queued_ambiguous`로 보류한다(장부의 `session_candidate_ambiguous`). 접수는 증거와 연결이 있을 때만 해서 대기 실행이 쌓이지 않는다. 접수할 계정의 자격 참조를 모르면 `credential_unknown` 으로 보류한다.
   - 계정을 고르는 감독은 대기 실행의 계정, 방식, 판, 지문을 고른 계정의 지금 참조와 견준다. 하나라도 다르면 `queued_unstartable` 로 지시 없이 닫고 그 박자를 끝내며, 다음 박자가 새로 접수한다. 대기 실행은 접수 때의 참조로 시작하기 때문이다. 지금 참조를 모르면 닫지 않고 `credential_unknown` 으로 보류한다.
7. **시작.** `startSession`(인계는 없음) → 성공 답의 실행 줄·`issuedAt`과 넘긴 근거로 `sessionStartDraft` → 봉하기 → `sendInstruction`(표식 없음). 내보내지 못하면 장부에 적힌 그대로 두고 재전송 박자가 다시 낸다.

## 하루 교체

때는 `session-loop.ts`의 `DAILY_ROTATION` 한 곳에 있다: 매일 04:00 Asia/Seoul, 진행 중인 턴에 최대 5분. 관리자가 아직 정하지 않은 기본값이다(homelab `supervisor.md` §6·§11, O10 할 일 6).

- **경계.** `rotationBoundaryAt(now)`는 `now` 이하에서 가장 늦은 그날 04:00 Asia/Seoul이다. 시간대는 UTC와의 차이(+09:00)로 계산하고 서버의 로컬 시간대(`TZ`)를 읽지 않는다. Asia/Seoul은 서머타임이 없다. 서머타임이 있는 시간대로 바꾸려면 날짜마다 차이를 구하는 계산이 필요하다.
- **판단.** `running` 세션 실행의 시작 시각(장부의 `session_start` 발행 시각, `instructionTimes`의 `lease.issuedAt`. 세션 실행에는 갱신이 없다)이 경계보다 앞이고 `now` ≥ 경계 + 5분이면 정지를 적는다. 경계 뒤에 시작한 세션은 다음 경계까지 교체하지 않으므로 같은 날 두 번 교체하지 않는다. 장부와 `now`만 보므로 감독이 경계 동안 꺼져 있었어도 다시 뜬 감독이 같은 판단을 하고, 정지가 적힌 뒤에는 다시 적지 않는다.
- **턴 기다림.** 감독은 진행 중인 턴의 끝을 판단에 쓰지 않는다. 그 근거가 될 훅 보고(`report_hook_event`의 턴 사건)는 장부가 받아 적을 수 있지만 이 박자는 읽지 않는다. 그래서 턴이 일찍 끝나도 기다리고 늘 경계 + 5분에 정지를 적는다. 기다림 없이 경계에 바로 자르지 않고 상한을 다 쓰는 쪽이다. 훅 보고가 생기면 "턴이 끝났거나 5분이 지났거나 먼저 오는 때"로 좁힐 수 있다.
- **`preparing`.** 교체하지 않는다. 시작이 끝나 `running`이 되면 같은 규칙으로 본다(경계 전에 시작했으면 곧 교체된다).
- **하지 않는 것.** 교체 예정 기록(장부 `planRotation`)과 새 입력의 대기는 하지 않는다. 원문을 잊으면 이 때를 기다리지 않는다(아래 "잊음"). 원문의 만료는 교체의 까닭이 아니다.
- **세션 실행 기한과의 관계.** `runtime/assign-policy.ts`의 `SESSION_RUN_DEADLINE_MS`(24시간)는 접수한 대기 세션 실행이 시작될 수 있는 기한(장부의 `deadline_passed`)이고 `running` 세션의 수명이 아니다. 수명 박자는 세션 실행을 건너뛴다. 교체는 이 기한을 읽지 않고, 기한은 교체의 때를 정하지 않는다.

## 잊음

본체의 대화 기록에는 넣은 말의 사본이 있다. 그래서 세션에 넣은 말을 하나라도 잊으면 세션을 새로 연다. **도는 턴을 기다리지 않는다**(homelab `supervisor.md` §6의 1). 그 턴이 답하던 말의 답은 나가지 않고, 이미 넣은 말은 새 세션에 다시 넣지 않는다. 판단은 `session-source.ts` 하나이고 세션 입력 보내기도 같은 것을 본다: 끝낼 세션에는 더 넣지 않으므로 기다리던 말은 새 세션이 받는다.

- **근거.** 장부의 `sessionSource({ runId, unsettled })`가 내는 `forgotten` 하나다(`src/ledger/ledger.md` "입력 원문의 수명"). `unsettled`는 세션 입력 송신기가 주는, 그 세션에 보냈고 기다림 한도까지 답을 모르는 말이다(`session-input.md` "잊은 말이 있는 세션").
- **읽지 못할 때.** 읽지 못하거나 꼴이 다르면 잊은 말이 없는 것으로 보고 그 박자를 그대로 이어 간다. 하루 교체도 그 박자에 한다. 기다리거나 거르면 하루 교체와 뒷말이 밀려 잊은 말이 없는 대화가 답을 잃는다. 잊은 말이 있었으면 읽히는 박자에 세션을 바꾸고, 그사이 넣은 뒷말의 턴은 끊긴다. 이 읽기의 실패는 장부를 고장으로 표시하지 않는다. 장부 전체가 고장이면 같은 박자의 다른 읽기가 접수를 닫고 감독을 끝낸다.
- **취소와 만료는 까닭이 아니다.** 취소는 원문을 지우라는 뜻이 아니다. 만료로 바꾸면 잊기와 상관없는 말의 턴이 끊기고, 교체하는 사이 뒷말이 만료돼 답을 잃는다. 만료된 말의 사본은 하루 교체까지 본체에 남을 수 있다.
- **사유.** 실행기에는 `daily_rotation`으로 나간다. 굳은 계약 v1의 사유에 따로 없고 실행기가 할 일도 같다. 무엇이었는지는 기록 `session_beat`의 `stops`에 까닭으로 남는다.
- **되풀이하지 않는다.** 새 세션이 세는 말은 앞 세션이 지나간 순번 뒤부터다.
- **보낸 적 없는 말은 세지 않는다.** 대기하던 말을 잊어도, 뒤의 말을 넣으며 지나갈 때 세션이 바뀌지 않는다.
- **답을 모르는 말은 센다.** 들어갔을 수 있다. 마지막으로 보낸 때부터 `INPUT_RECEIPT_WAIT_MS`가 지난 뒤에 바뀐다. 그 전에는 답이 올 수 있어 기다린다. 뒤의 말을 넣기 전에 바꾸므로 뒤의 말의 턴은 끊기지 않고, 뒤의 말이 없어도 바뀐다.

## 접수 뒤 시한

세션 실행기는 `session_start`를 접수한 뒤 자격 값을 최대 30초, 본체 기동을 최대 120초 기다리고 그 안에 `receipt_started`나 `report_session_broken`을 적어 보낸다(`src/session/config.ts`의 `SESSION_START_TIMING`). 실행기가 그 사이 죽으면 아무 보고도 오지 않아, 이 시한이 그 실행이 세션 자리를 내려놓는 유일한 출구다.

- **값.** `SESSION_ACCEPTED_START_MS` = 30초 + 120초 + 보고의 전달 상한 10초(`DELIVERY_MAX_MS`) + 감독의 여유 20초 = 180초. 실행기의 두 상한은 `SESSION_EXECUTOR_START_WAIT`에 사본으로 두고(감독이 세션 실행기 모듈을 import하지 않으려고), 원본과 갈라지면 `test/supervisor/dispatch/session-loop.test.ts`의 대조가 실패한다. 180초라는 값도 같은 시험이 고정한다. 본체 기동 120초는 실측 전의 기본값이라 바뀌면 이 시한도 다시 본다.
- **근거 칸.** 접수 영수증을 받은 시각(`deliveries.received_at`)은 장부의 공개 읽기에 없다. 그래서 `session_start`의 발행 시각(`instructions.issued_at`, `instructionTimes`의 `lease.issuedAt`. 세션 실행에는 갱신이 없다)에서 잰다. 실행기는 봉투 시한(발행 + 수명) + 시계 차이 안에서만 접수할 수 있고 재전송도 같은 발행 시각을 실으므로, 접수는 늦어도 발행 + `SESSION_START_UNREACHED_MS`(31초)다. 정지 때는 발행 + `SESSION_ACCEPTED_STOP_AFTER_MS`(31초 + 180초)이고, 실행기가 접수한 때에서 180초 이상 뒤다. 일찍 접수한 실행은 그만큼(최대 31초) 늦게 정지한다.
- **함정.** 접수 영수증이 끊김 때문에 늦게 닿으면, 감독이 그 영수증을 받은 때부터는 180초보다 짧을 수 있다. 그때 실행기는 연결이 바뀌는 즉시 깨짐 보고를 내므로 정지의 사유는 같다.
- **늦은 시작 영수증.** 정지를 적은 뒤 온 `receipt_started`는 장부가 받아 적기만 하고(`started_receipt_id`) `stopping`을 `running`으로 되돌리지 않는다. `liveSession`은 그대로 `null`이고, 그 실행은 `session_stop` → 다음 세대의 인수로 끝난다. 정지 전에 온 시작 영수증은 `running`으로 옮겨 이 시한에 닿지 않는다.
- **재시작.** 판단 입력이 장부의 발행 시각·접수 영수증 유무·종료 지시 유무와 `now`뿐이라 감독이 다시 떠도 같은 때에 정지하고, 정지가 적힌 뒤에는 다시 적지 않는다.

## 장부 거절마다 다음 동작

| 다음 동작 | 거절 이름 | 박자가 하는 일 |
|---|---|---|
| `close_queued` | `run_generation_stale`, `deadline_passed` | 그 대기 실행에 정지를 적어 지시 없이 `not_started`로 닫는다. 다음 박자가 새로 접수한다 |
| `wait_evidence` | `rule_check_unproven`, `marker_mismatch`, `permit_used`, `takeover_unknown`, `takeover_used`, `takeover_other_executor`, `takeover_not_latest` | 아무것도 쓰지 않는다. 새 규칙 확인·인수를 기다린다 |
| `wait_stop` | `takeover_required`, `previous_session_live`, `session_stop_missing`, `slot_busy` | 아무것도 쓰지 않는다. 정지는 2의 규칙이 다음 박자에 적는다 |
| `retry` | `session_id_used` | 다음 박자에 새 세션 ID로 다시 한다 |
| `hold` | 그 밖(`stopped`, `intake_closed`, `session_candidate_ambiguous` 등) | 아무것도 쓰지 않는다 |

## 이 박자가 하지 않는 것

- **세션 시작의 자격 값 송신(D-95).** 이 박자가 아니라 답 줄 뒤의 자격 값 송신기(`credential-send.md`)가 한다: 장부가 받은 `session_start`의 접수 영수증마다 그 영수증이 온 연결로 값 틀 하나를 보낸다. 근거는 `startSession` 성공 답의 `credential`(접수 때 적은 참조)이고 봉투에는 참조만 있다.
- **`session_stop`의 재전송.** 이 박자는 정지를 적고 처음 한 번만 낸다. 닿지 않은 정지는 재전송 박자가 같은 요청으로 다시 낸다(`resend.md` "세션 정지").
- **세션 실행기 자신의 끊김 판정.** 끊김 박자는 세션 실행기를 판정하지 않는다(`link-loss.md`). 이 박자는 이미 `unknown_running`인 실행(복원 3단계 등)만 정지한다.
- **도는 세션의 계정 바꾸기.** 계정은 새 세션을 열 때만 고른다. 도는 세션의 계정이 막히거나 관리자가 다른 계정을 골라도 이 박자는 그 까닭으로 정지하지 않는다. 바뀌는 때는 위 2의 까닭으로 세션이 바뀔 때이고, 늦어도 다음 하루 교체다. 새 세션이 앞 차례의 계정으로 돌아가는 때는 `accounts/account-judge.md` "앞 계정으로 돌아가는 때"가 정한다.
- **세션이 없는 동안의 답.** 모든 계정이 막혀 세션을 열지 못하면 관리자의 말은 대기열에서 조용히 기다린다. 이 박자는 글을 내지 않는다.
- **인계.** `handoffRef`·`handoffDigest`는 늘 `null`이다. 교체와 깨짐 뒤의 새 세션도 인계 묶음 없이 연다.
- **기동 실패 한도.** 깨짐 보고가 되풀이돼도 정지를 셈하지 않는다. 모델 오류로 되풀이되는 새로 열기의 간격은 세션 실행기가 스스로 지킨다(`src/session/failed-turns.ts`). 반복 재시작의 상한과 멈춘 모양은 정하지 않았다(homelab `spec.md` §5.3).
- **세션 실행의 프로필 revision 기대값.** 감독 설정에 세션 실행기의 기대 프로필이 없어 인사의 `profile_revision`을 그대로 실행 줄에 적는다.
