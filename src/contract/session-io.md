# 계약 `olive-control/v3` 세션 입출력

감독과 세션 실행기가 세션에 입력 한 건을 넣고, 모델의 도구 호출과 그 답을 나르는 동작 다섯이다. 코드는 `src/contract/session-io/`이고 다른 코드는 `index.ts`만 import한다. 판 이름 `olive-control/v3`과 이 꼴(새 실행기 계약 판 + 서명 메타 + 값 틀)은 관리자 결정 D-262다. 이름은 `limits.ts`의 `CONTRACT` 한 곳에 있다.

**판 규칙은 v1과 같다**(README "계약 `olive-control/v1`"의 판 규칙): 칸, 동작, 받는 쪽 거절 경계를 바꾸려면 새 판을 만든다. 감독(`src/supervisor/dispatch/session-input.ts`·`tool-calls.ts`)과 세션 실행기(`src/session/input.ts`·`tools.ts`)가 이 판으로 입력과 도구 호출을 나른다.

## v1과의 관계

- **v1을 바꾸지 않고 동작만 더한다.** 인사(`hello`), 정지 세대 맞춤, `session_start`·`session_stop`, 영수증·보고, `ack`, `status_*`는 v1 그대로다. 같은 연결에 v1 봉투와 이 판의 봉투가 섞여 온다.
- **받는 쪽은 머리의 `contract`로 검증기를 고른다.** v1 `verifyEnvelope`는 이 판의 봉투를, 이 판의 `verifySessionEnvelope`는 v1 봉투를 `contract_mismatch`로 거절한다(`test/contract/session-io.test.ts`).
- **인사로 판을 고르지 않는다.** v1 `hello`에는 판을 고르는 칸이 없고, 칸을 더하면 v1이 바뀐다. 대신 방향 표가 정한다: 이 판의 동작은 감독과 **세션 실행기** 사이에서만 오가고, 작업자 실행기로 가거나 오면 `wrong_direction`이다. 작업자 실행기 연결은 이 판을 모른 채 그대로다.
- **같은 검증 맥락을 쓴다.** `VerifyContext`·`NonceStore`는 v1의 것이다. 같은 연결의 v1 봉투와 nonce 기록(보낸 쪽마다 한 번), 정지 세대, 실행 세대를 함께 쓴다.
- **경계는 v1과 같다.** 봉투 수명 상한 30초, 시계 오차 1초, 봉투 바이트 틀 64KiB, 금지 칸 이름, 정규 직렬화·digest, 주체 이름. 검증 순서와 거절 사유도 v1과 같다(새 거절 사유 없음).

## 동작

| 동작 | 방향 | 본문(서명된 메타) | 값 틀 |
|---|---|---|---|
| `session_input` | 감독 → 세션 실행기 | `run_id`, `input_id`, `input_job_id`, `value_digest`, `value_length`, `expires_at` | 식별자 `input_id`, 값 = B-F05 입력 바이트 |
| `session_input_withdraw` | 감독 → 세션 실행기 | `run_id`, `input_id` | 없음 |
| `receipt_input` | 세션 실행기 → 감독 | `receipt_id`, `run_id`, `input_id`, `outcome`(inserted·refused), `refusal`, `decided_at` | 없음 |
| `tool_call` | 세션 실행기 → 감독 | `call_id`, `run_id`, `input_job_id`(없으면 null), `tool`, `value_digest`, `value_length` | 식별자 `call_id`, 값 = 모델 인자의 JSON 바이트 |
| `tool_result` | 감독 → 세션 실행기 | `call_id`, `run_id`, `value_digest`, `value_length` | 식별자 `call_id`, 값 = 모델에게 줄 결과의 JSON 바이트 |

- **실행에 묶인다.** 다섯 모두 본문 `run_id`, 머리 `run_generation`이 받는 쪽이 아는 그 실행의 세대와 같아야 한다(모르면 `unknown_run`, 다르면 `run_generation_mismatch`. 감독이 연결을 닫지 않는 `unknown_run` 하나는 아래 `receipt_input`의 설명에 있다). 새 실행을 여는 동작은 없다. 정지 세대는 정확 일치이고 올리는 동작은 없다.
- **`input_id`와 `input_job_id`.** `input_id`는 이 전달 하나의 식별자이고 영수증·철회·값 틀이 가리킨다. 같은 전달의 재전송은 같은 본문이다. `input_job_id`는 현관 입력의 `job_id`(장부 inputs의 요청 ID)이고, 실행기는 넣은 입력의 이것을 "처리 중인 입력"으로 `tool_call`에 싣는다. 감독의 답 도구(`reply-tool.ts`의 `ReplyCallContext.inputJobId`)가 이 값을 쓴다.
- **`expires_at`.** 입력의 절대 만료(밀리초). 발급 시각 이하면 `body_malformed`(감독 쪽 결함). 받을 때 지났어도 봉투는 거절하지 않는다: 실행기가 넣기 직전에 보고 `refused(expired)` 영수증으로 답한다(봉투 거절에는 영수증이 없어 감독이 결과를 모른다).
- **철회.** 아직 넣지 않은 입력만 막는다. 이미 넣은 입력은 되돌리지 않는다. 철회에는 따로 영수증이 없고 결과는 그 입력의 `receipt_input`(`withdrawn` 또는 `inserted`)이다. 아직 받지 않은 `input_id`에도 보낼 수 있다(뒤에 온 그 입력은 `withdrawn`).
- **`tool`.** 꼴만 본다(`^[a-z][a-z0-9_]{0,63}$`). 도구 면(`scheduler/tools.ts`, `frontdoor/reply-tool.ts`)이 후보라 이름 목록을 이 판에 굳히지 않는다. 모르는 이름은 감독 처리기가 거절한다.
- **감독은 `request_reply` 의 값에서 까닭 이름 한 칸(`turn_failure`)을 따로 읽는다.** `text` 와 함께 오면 떼어 기록하고 나머지로 글을 낸다(`src/supervisor/runtime/reply-tool-wiring.ts`). 본체의 연결기와 세션 실행기는 실패를 알리는 고정 글에 이 칸을 싣고(`src/session/turn-report.ts` 의 `noticeArgs`), 모델이 쓰면 연결기가 거절한다(`src/body/mcp.ts`). 세션 실행기는 본체가 준 값을 고치지 않고 나른다. 값의 칸은 이 판이 정하지 않으므로 판은 그대로다. **함정:** 이 칸을 모르는 감독은 글까지 게시 전에 `unknown_field` 로 거절한다. 세션 실행기는 그 거절을 받으면 칸 없이 한 번 더 내지만, 거절이 닿기 전에 연결이 끊기면 사람이 받는 글이 없다. 그래서 이 칸을 읽는 감독이 돈 뒤에 본체와 세션 실행기를 올린다(README "본체와 제어의 판을 함께 올리고 함께 되돌린다").
- **세션 ID·세대는 싣지 않는다.** 감독이 연결의 주체와 장부의 지금 세션(`liveSession`)에서 채운다. 모델 인자에서도 오지 않는다.

**`receipt_input`의 `run_id`는 그 입력을 맡은 실행이다.** 보통은 `session_input`의 실행이다. 실행기의 앞 실행이 이미 넣은 입력이 새 실행으로 다시 오면, 본체에 넣지 않고 같은 연결에서 같은 `input_id`로 `inserted` 영수증 둘을 이 차례로 낸다. `receipt_id`는 서로 다르고 칸은 그대로다.

1. **앞 실행의 영수증.** 앞 실행의 `run_id`와 그 세대를 싣는다. 감독은 같은 실행기의 앞 세션일 때만 받아 그 세션의 말로 적는다.
2. **이번 실행의 영수증.** 첫째를 반영한 감독은 모르는 전달로 보고 `ack`만 한다. 첫째를 받지 않는 감독은 이것으로 그 말을 이번 세션의 말로 적고, 원문을 다시 읽지 않고 다음 입력을 보낸다.

실행기는 둘을 한 번에 적고, 다른 영수증처럼 `ack`까지 연결마다 이 차례로 다시 보낸다. 같은 입력의 새 전달에도 늘 둘을 낸다.

**그 실행을 모르는 장부의 감독은 첫째만 버리고 연결을 둔다.** 감독의 장부만 옛 사본으로 복구하면 이렇게 된다. 서명, 연결의 주체와 키, 정지 세대, 본문이 모두 맞는 `inserted` 영수증일 때만이고, 장부에 쓰지 않으며 `ack`도 없다. 둘째가 같은 연결에서 반영되므로 뒷말이 늦지 않는다. 하나라도 어긋나거나 다른 답과 다른 동작이면 연결을 닫는다.

**첫째에는 끝이 있다.** 첫째를 버리지 않고 연결을 닫는 감독이면, 끝없이 보낼 때 둘째와 뒷말이 가지 못한다. 실행기는 그 실행의 사건이 하나도 `ack`되지 않은 채 첫째를 실은 연결이 `EARLIER_RUN_CONNECTIONS_MAX`(`src/session/peer.ts`)개가 되면, 그 실행을 가리킨 첫째를 그만 보내고 둘째만 보낸다.

### `receipt_input`의 거절 이름

감독의 다음 동작이 갈리는 대로 나눴다. `inserted`면 `refusal`은 null, `refused`면 아래 하나다.

`inserted`는 "이 입력은 실행기가 맡았으니 다시 보내지 않는다"는 뜻이다. 본체에 넣었거나 넣었는지 모르는 때 말고도, 이어 쓸 수 없는 오류로 턴이 끝나 새 세션을 기다리는 동안이나 본체가 까닭 모르게 막힌 동안 온 입력을 본체에 넣지 않고 답할 수 없다는 글로 답할 때도 쓴다(`src/session/input.ts`의 `putOff`). 그 글은 이 영수증 뒤에 `tool_call`(`request_reply`)로 나간다.

| `refusal` | 때 | 감독 |
|---|---|---|
| `expired` | 넣기 직전에 본 `expires_at`이 지났다(정각 포함) | 다시 보내지 않는다 |
| `busy` | 본체가 입력을 받을 수 없다(바쁨, 시작 전, 까닭을 모르는 막힘이나 오류를 확인하는 동안) | 새 전달로 다시 보낼 수 있다 |
| `stopping` | 그 실행이 `session_stop`을 받았거나 깨짐을 보고했다 | 다시 보내지 않는다(그 세대는 끝) |
| `withdrawn` | 넣기 전에 철회를 받았다 | 다시 보내지 않는다 |
| `value_missing` | 메타는 받았지만 그 봉투의 시한 안에 같은 연결로 값 틀이 오지 않았다 | 새 전달로 다시 보낸다 |
| `value_mismatch` | 값 틀이 메타와 맞지 않았다(`checkValue`) | 새 전달로 다시 보낸다 |

## 값 틀과 원문

- **원문은 서명 메타에 없다.** 세션에 넣는 입력, 모델의 도구 인자, 도구 결과는 같은 연결의 값 틀(`src/transport/framing.md`의 `0x02`)로만 온다. 메타에는 식별자·digest·길이·만료·실행·닫힌 이름·시각만 있고, 글 칸은 모두 UUID·SHA-256·닫힌 이름이라 자유 글이 들어갈 칸이 없다(시험이 칸마다 원문 표지를 넣어 거절을 본다). 장부는 지시를 봉투의 머리·메타로 적으므로 원문 사본이 생기지 않는다(D-232, 시험이 장부 지시 표의 칸을 본다).
- **`value_digest`.** 값 바이트 그대로의 SHA-256(소문자 16진 64자)이다. 정규화하지 않는다. 입력이면 장부의 원문 digest(B-F05 바이트의 SHA-256)와 같은 값이다.
- **짝짓기.** 메타가 먼저, 값 틀이 뒤에 같은 연결로 온다. 받는 쪽은 검증을 지난 메타를 `valueMetaOf`로 기다리는 값(식별자·digest·길이)으로 두고, 온 값 틀을 `checkValue`로 대조한다. 식별자가 다르면 `value_id_mismatch`(그 메타는 계속 기다린다), 길이가 다르면 `value_length_mismatch`, 틀의 지문 칸이나 값 바이트의 SHA-256이 메타와 다르면 `value_digest_mismatch`다. 거절은 이름만 돌려주고 값을 싣지 않는다.
- **값 상한 `VALUE_MAX_BYTES` = 65,536.** `value_length`의 받는 쪽 상한이고 바이트 틀도 같은 상수로 자른다. 근거: 가장 큰 값은 입력 원문(B-F05 입력 자료, 65,536바이트, v2 `SOURCE_MAX_BYTES`와 같음을 시험이 본다). 답 글(B-F04 `REPLY_MAX_BYTES` 16,384)과 v1 결과(16KiB)는 이 안에 든다. 바꾸면 새 판이다.

## 구현이 지킬 것

- **값 틀은 맞춘 연결에서만 받고 봉투 검증으로 넘기지 않는다.** 메타 없이 온 값 틀, 대조에 진 값, 다른 연결의 값은 0으로 채워 버린다.
- **원문을 로그·장부·저장소·outbox·재전송·진단에 두지 않는다.** 거절을 적을 때는 이름만 쓴다. 영수증은 outbox로 재전송하지만 영수증에는 원문이 없다. 입력 원문은 다시 보낼 일이 있으면 감독이 장부의 근거로 현관에 다시 묻는다(`sources.ts`).
- **실행기는 넣기 직전에 다시 본다:** `expires_at` > 지금, 실행이 running이고 `session_stop`을 받지 않음, 철회 없음, 연결이 메타를 받은 그 연결. 하나라도 틀리면 그 이유로 `refused`.
- **도구 호출은 연결을 넘지 않는다.** `tool_call`의 답(`tool_result`)은 같은 연결에서만 받는다. 연결이 끊기면 실행기는 모델에게 바로 "unavailable"을 돌려주고 같은 `call_id`를 다른 연결로 다시 보내지 않는다(감독의 답 도구가 같은 호출 ID의 같은 결과를 지키므로, 모델이 다시 부르면 새 `call_id`다).
- **`receipt_input`은 v1 `ack`로 받음을 확인한다**(`ack`의 ID 목록은 판과 무관한 UUID다).

## 정하지 않은 것

- `report_session_broken`의 원인에 `policy_violation`(D-250 수신점 발견)을 더하는 일은 이 판에 넣지 않았다. 그 동작은 v1의 것이라 원인을 더하면 v1이 바뀌고, 이 판에 같은 이름의 동작을 다시 두면 받는 쪽이 판마다 뜻이 다른 동작 하나를 갖게 된다. 실행기는 설계대로 `relay_lost`로 보고하고 원인을 로그에 남긴다.
- 값 틀이 메타 뒤 얼마 안에 와야 하는지의 숫자(위 `value_missing`은 메타 봉투의 시한을 쓴다).
