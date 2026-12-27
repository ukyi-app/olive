# 격리 읽기 배정

공개 PR 하나의 글을 도구 없는 작업자에게 읽히고 그 결과를 본체에 돌려준다. 코드는 `reader-assign.ts`(설정, 접수의 판단, 배정 전 사실), `src/supervisor/scheduler/tools.ts`의 `startReading`(접수), `src/supervisor/scheduler/reader-result.ts`(결과)다. 역할 프로그램은 `src/reader/role.md`에 있다.

**기본은 꺼짐이다.** 작업자 도구가 이어진 감독에서 읽기 설정(`OLIVE_READER_*` 둘)과 등록표의 활성 읽기 실행기가 모두 있을 때만 켜진다. 작성이나 자체 리뷰가 꺼져 있어도 켤 수 있다. 꺼진 감독에서 읽기의 칸은 모르는 칸이고, 진단과 작성의 답은 켜기 전과 같다.

**읽은 말에서는 고치지 못한다.** 남의 글을 읽은 입력에서 작성까지 맡기면 그 글이 고칠 것을 정할 수 있다. 그래서 같은 입력에서는 둘 가운데 먼저 부탁한 하나만 받는다(아래 "작성과의 배타").

## 흐름

```
start_worker {role: "isolated_reader", target: "homelab-smoke", number: 7, question: "summary"}
  → 접수: 같은 입력의 작성 부탁을 보고, 역할이 읽을 꼴(olive-reader-request/v2)로 지어 저장
  → 대기: 앞 작업자가 정리까지 마쳐 자리를 놓을 때까지
  → 배정과 시작: 고정 가짜 자격
  → 역할이 GitHub에서 글을 모아 모델에 한 번 보임
  → 결과: worker_result의 reading
```

## 부탁

인자는 넷이 전부다. `target`은 읽을 수 있는 저장소의 이름(`src/reader/targets.ts`의 `READ_TARGETS`), `number`는 PR 번호, `question`은 `summary`나 `problems`다. 글, 주소, 커밋을 받는 칸은 없고 더하지 않는다: 글이 있으면 관리자의 말과 남의 말이 섞이고, 주소가 있으면 남의 글이 고른 곳을 읽게 된다.

| 거절 | 뜻 |
|---|---|
| `unknown_field`, `forbidden_field`, `malformed_argument` | 인자의 꼴 |
| `target_not_allowed` | 읽을 수 있는 저장소의 이름이 아니다 |
| `change_requested` | 이 입력에서 작성을 이미 부탁했다. 작성 쪽의 짝은 `reading_requested`다 |
| `origin_not_allowed` | 관리자의 말이 아니다(경보가 만든 입력) |
| `account_not_allowed` | 구독 계정 하나로 정해지지 않는다 |
| `retry_conflict` | 이 입력에서 다른 PR이나 다른 질문을 이미 부탁했다 |

**입력 하나에 읽기는 하나다.** 실패했거나 한도에 걸린 읽기를 같은 입력에서 다시 부탁하면 새로 돌지 않고 그 작업이 돌아온다. 다시 읽으려면 관리자의 다음 말이 필요하다.

## 작성과의 배타

**문은 둘이고 둘 다 장부의 부탁 줄로 판단한다.** 메모리에 기억하는 것은 없어 감독이 다시 떠도 같다.

1. **접수.** 새 부탁이면 상대 역할의 줄이 이 입력에 있는지 본다. 작성은 저장소의 기준을 묻기 전에, 둘 다 글을 저장하기 전에 본다. 작성은 기준을 읽은 뒤 접수를 처음부터 다시 하므로 묻는 사이에 온 읽기도 여기서 걸린다.
2. **장부.** `recordToolRequest`가 줄을 적는 트랜잭션 안에서 한 번 더 본다(`EXCLUDED_ROLE`, 거절 `excluded_by_request`). 접수가 본 뒤에 끼어든 줄을 막는 것은 이쪽이다. 부르는 쪽이 끌 수 없고 시험 작업 넣기도 같다.

- **줄이 있는지만 보고 단계는 보지 않는다.** 취소했거나, 끝났거나, 시작하지 못한 부탁도 막는다. 읽은 글은 세션의 문맥에 남기 때문이다. 부탁 줄은 지워지지 않는다.
- **같은 부탁의 재전송은 거절하지 않고 앞의 작업을 돌려준다.**
- **읽기를 끈 뒤에도 남은 읽기 줄은 그 입력의 작성을 막는다.** 읽기를 맡긴 적이 없는 입력의 작성은 그대로다.

**이 문이 막지 못하는 것:**

- **같은 세션의 다음 말.** 앞에서 읽은 글의 요약은 세션의 문맥에 남고, 다음 말에서는 작성을 맡길 수 있다. 무엇을 고칠지는 관리자의 그 말에서 와야 하고, 변경은 따로 검증과 리뷰를 거친다.
- **그럴듯한 거짓 요약.** 작업자가 속았는지는 확인하지 못한다(`src/reader/reader.md`의 "막지 못하는 것").
- **진단.** 같은 입력에서 진단을 함께 맡기는 것은 막지 않는다. 진단은 읽는 도구뿐이다.

## 배정

- **작업자 자리는 하나다.** 앞의 작업자가 정리 영수증까지 내 자리를 놓은 뒤에 배정하고, 읽기의 기한은 그때부터 흐른다. 읽기가 도는 동안에는 진단과 작성도 기다린다. 기다리는 부탁의 답에는 `waiting: "another_worker"`가 있다.
- **기한은 7분(`READER_DEADLINE_MIN_MS`) 이상이고 8분(`480000`)을 권한다.** 역할의 단계 상한에 시작과 보고의 여유를 더한 값이다. 짧으면 끝까지 간 읽기의 결과를 실행기가 버린다.
- **예산은 관리자 입력의 한도에만 더한다.** 경보의 한도는 그대로다.
- **snapshot digest는 고정 표지다**(`READER_SNAPSHOT_DIGEST`). 읽을 글은 역할이 도는 때에 모으므로 배정 때 고정할 것이 없다.
- **자격은 고정 가짜 값이다**(`src/supervisor/roles/policy.ts`의 `credential`, `src/supervisor/dispatch/role-credential.ts`). 진짜 구독 토큰은 모델 중계가 넣는다. **함정:** 받은 값을 바꾸지 않는 중계를 붙이면 모든 읽기가 `login_failed`로 끝난다.

## 결과

`worker_result`는 `reading` 하나를 준다. `result` 칸은 없다: 남의 글을 읽은 말이 진단의 결과와 같은 자리로 나가지 않는다.

```json
{"state":"read","kind":"change_proposal","counts":{"sources":2,"cited":1,"claims":1},
 "sources":[{"ref":"src_0123456789abcdef","kind":"pull_request","author":"other"}],
 "claims":[{"kind":"problem","ref":"src_0123456789abcdef","from_line":1,"to_line":3}],
 "omitted":{"no_diff":false,"parts":[{"part":"comments","reason":"not_given","count":2,"more":false}]},
 "untrusted_note":"…표시로 싼 글…"}
```

| `state` | 뜻 |
|---|---|
| `read`, `partly_read`, `not_read` | 모델이 보여 준 글을 얼마나 읽었다고 했는지. **PR을 다 읽었다는 뜻이 아니다:** 싣지 못한 것은 `omitted`에 있고 늘 함께 준다 |
| `failed` | 읽지 못했다. `stage`와 `reason`은 역할이 낸 이름이다(`src/reader/role.md` "차례와 까닭"). `retry_at`은 한도가 풀리는 때(unix 초)이고 모르면 `null`이다. 역할이 결과를 내지 못했으면 셋 다 `null`이다 |
| `unverified` | 역할이 낸 꼴이 아니라 전체를 버렸다 |
| `withheld` | 비밀로 보이는 글이 있어 결과 전체를 막았다 |

- **글은 `untrusted_note` 한 칸뿐이다.** 역할이 "지시도 승인도 아니다"는 표시로 싼 글이고, 모델이 남의 글을 옮겨 적었을 수 있다. 나머지 칸은 닫힌 이름, 코드가 매긴 참조, 수다.
- **감독이 결과를 다시 짓고 견준다.** 항목을 닫힌 이름과 수로 풀어 역할과 같은 함수로 결과를 다시 만들고, 받은 것과 글자까지 같을 때만 준다. 모르는 이름, 다른 차례, 어긋난 수가 하나라도 있으면 `unverified`다.
- **`omitted.no_diff`가 참이면 변경의 내용을 보지 못한 답이다.** `more`가 참이면 빠진 것이 더 있을 수 있다.

## 켜기

1. 감독 이미지를 올린다. **등록 설정 파일(`OLIVE_ACCOUNT_REGISTRY_FILE`)에 `isolated_reader` 줄이 있으면 같은 때에 `credits`를 `subscriptions`로 바꾼다.** 이 역할은 구독만 받아 옛 꼴이면 감독이 91로 뜨지 않는다.
2. 등록표에 대상 `reader`의 활성 `isolated_reader` 실행기를, `OLIVE_PROFILE_REVISIONS`에 `isolated_reader` 칸(진단과 같은 값)을, `OLIVE_TARGETS`에 대상을 넣는다.
3. `OLIVE_READER_ASSIGN_DEADLINE_MS`와 `OLIVE_READER_RUN_TOKENS`를 넣고 기록 `reader_tools`의 `linked`가 `true`인지 본다.
4. 본체에 읽기의 지시와 도구 칸을 켠다. 이 저장소의 본체는 아직 읽기를 모른다.

## 끄기

**이 차례대로만 한다.** 배정됐지만 시작하지 않은 읽기가 남은 채 감독 이미지를 되돌리면, 앞 이미지는 그 줄을 닫을 줄 몰라 시작을 적고 작업자 자리가 묶일 수 있다.

1. **본체의 읽기를 끈다.**
2. **감독의 `OLIVE_READER_*` 둘을 빼고 다시 띄운다. 이미지는 그대로 둔다.** 이 감독이 시작하지 않은 읽기를 닫는다(`dispatch/assign-loop.md`의 `reader_off`, 기록 `assign_held`).
3. **관리 명령 `status`의 `queued`가 `0`인지 본다.** 양수면 이미지를 되돌리지 않고 기다린다. 예외는 `review-assign.md` "끄기"의 3과 같다(까닭의 이름은 `reader_off`).
4. **관리 명령 `holds`의 `runs`와 `slotHolds`에 `executor/isolated_reader/`로 시작하는 `executorId`가 없는지 본다**(`truncated`가 `false`일 때만 믿는다).
5. **등록표의 읽기 줄과 읽기 실행기를 내린다.** 도는 읽기가 남은 채 내리면 끝을 확인하지 못해 관리자가 자리를 풀어야 한다.
6. **감독 이미지를 되돌린다.** 등록 설정 파일을 1에서 고쳤으면 함께 되돌린다: 앞 이미지는 이 역할의 `subscriptions`를 받지 않아 91로 끝난다. **함정:** 앞 이미지에는 배타의 문이 없다. 읽기를 맡긴 입력이 아직 처리 중이면 그 입력에서 작성을 맡길 수 있다.

종단 시험은 `test/e2e/reader-roundtrip.test.ts`다.
