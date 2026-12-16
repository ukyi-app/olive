# 세션 박자 (`session-loop.ts`)

세션 실행기 하나에 세션 실행을 접수하고, 장부가 받은 증거로 `startSession`을 부른 뒤 그 답으로 `session_start`를 낸다. 닿지 않은 세션 시작과 모른다고 옮긴 세션 실행에는 `session_stop`을 적는다. 상태를 갖지 않아 감독이 다시 떠도 장부만 읽어 이어 간다.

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
2. **정지(I7).** 이 실행기의 세션 실행 가운데 아래에 `session_stop`(사유 `session_broken`)을 적고 한 번 내보낸다. 정지를 하나라도 시도한 박자는 시작하지 않는다.
   - `preparing`이고 그 `session_start`가 아직 답을 받지 못했고(미응답 목록에 있음) 발행 + `SESSION_START_UNREACHED_MS`가 지났다. 그 값은 `session_start` 봉투 수명 + 시계 차이라, 지나면 어느 실행기도 그 봉투를 받을 수 없다. 접수 영수증이 있으면 닿은 시작이라 정지하지 않는다.
   - `unknown_running`이고 종료 지시가 적힌 적이 없다(`instructionTimes`의 `lastStopAt`). 정지 뒤 다시 끊긴 실행에는 두 번째 정지를 적지 않는다.
3. **자리.** 세션 자리를 쥔 실행(`preparing`·`running`·`stopping`·`unknown_running`)이 `preparing`·`running`이면 `idle`. 다른 실행기의 것이면 `slot_other_executor`. `stopping`·`unknown_running`이면 그 실행이 교체의 앞 실행이다. 없으면 첫 세션이다.
4. **연결·증거.** 연결 후보에 그 세션 실행기의 인사가 있어야 하고(없으면 `executor_not_linked`), 인사의 정책 revision이 기대값과 같아야 한다(`policy_mismatch`). 증거는 `sessionEvidence`로 읽는다.
   - 첫 세션: 그 실행기의 **가장 늦은** 규칙 확인이 `rule_present`이고 재시작 표식·허가를 실었을 때만 쓴다. 가장 늦은 확인이 `rule_missing`이면 앞의 `rule_present`로 되돌아가지 않는다(D-51).
   - 교체: 앞 실행의 가장 늦은 인수와, **그 인수의 새 표식을 실은** 가장 늦은 규칙 확인을 쓴다. 장부는 교체 때 규칙 확인의 표식을 대조하지 않으므로(PR1의 미확인) 옛 세대의 확인을 넘기지 않게 이 박자가 맞춘다.
   - "가장 늦은"은 그 줄의 시각(규칙 확인의 `checkedAt`, 인수의 `takenOverAt`)으로만 정한다. 가장 늦은 시각을 둘 이상이 나누거나 시각이 읽히지 않으면 고르지 않고 `rule_check_order_unknown`·`takeover_order_unknown`으로 보류한다. 장부 읽기의 줄 순서는 쓰지 않는다: 시각이 같은 줄 사이의 차례는 무작위 ID라, 그것으로 고르면 같은 밀리초의 늦은 `rule_missing`이 `rule_present`에 가려질 수 있다. 출구는 실행기가 더 늦은 시각의 증거를 내는 것이다.
5. **대기 실행.** 이 실행기의 `queued` 세션 실행이 하나면 그것을 쓰고(감독 재시작 뒤 남은 것 포함), 없으면 접수한다(`admitRun` kind `session`). 둘 이상이면 `queued_ambiguous`로 보류한다(장부의 `session_candidate_ambiguous`). 접수는 증거와 연결이 있을 때만 해서 대기 실행이 쌓이지 않는다.
6. **시작.** `startSession`(인계는 없음) → 성공 답의 실행 줄·`issuedAt`과 넘긴 근거로 `sessionStartDraft` → 봉하기 → `sendInstruction`(표식 없음). 내보내지 못하면 장부에 적힌 그대로 두고 재전송 박자가 다시 낸다.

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
- **접수됐지만 시작되지 않는 세션의 정지.** `preparing`이고 접수 영수증은 있는데 `receipt_started`가 오지 않는 실행에는 정지를 적지 않는다. 시한의 근거(자격 값을 받은 뒤 본체가 뜨기까지의 실측, 세션 실행기의 자격 기다림 상한)가 아직 없다. 세션 실행기가 그 사이 깨짐 보고를 내면 그 반영(D-52)이 출구다.
- **세션 실행기 자신의 끊김 판정.** 끊김 박자는 세션 실행기를 판정하지 않는다(`link-loss.md`). 이 박자는 이미 `unknown_running`인 실행(복원 3단계 등)만 정지한다.
- **하루 교체·깨짐 보고 반영(D-52).** 살아 있는 세션에 정지를 내는 판단은 하지 않는다.
- **인계.** `handoffRef`·`handoffDigest`는 늘 `null`이다.
- **세션 실행의 프로필 revision 기대값.** 감독 설정에 세션 실행기의 기대 프로필이 없어 인사의 `profile_revision`을 그대로 실행 줄에 적는다.
