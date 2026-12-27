# 공개 PR 리뷰 배정

공개 PR 하나의 두 커밋을 현관에 물어 고정하고, 그 차이의 리뷰를 리뷰 작업자에게 맡기고, 판정과 수만 본체에 돌려준다. 코드는 `pull-assign.ts`(설정, 접수의 판단, 배정 전 사실, 두 리뷰의 가름), `src/supervisor/frontdoor/pull-request.ts`(현관에 묻기), `src/supervisor/scheduler/tools.ts`의 `startPullReview`(접수), `src/supervisor/scheduler/pull-review-result.ts`(결과)다. 역할 프로그램은 `src/reviewer/pull.md`에 있다.

**기본은 꺼짐이다.** 작업자 도구가 이어진 감독에서 설정(`OLIVE_PULL_REVIEW_*` 둘)과 등록표의 활성 리뷰 실행기(역할 표의 대상 `reviewer`)가 모두 있을 때만 켜진다. 작성과 자체 리뷰가 꺼져 있어도 켤 수 있고, 자체 리뷰를 켠 채 이것만 끌 수 있다. 꺼진 감독에서 두 칸은 모르는 칸이고 현관에 묻지 않는다.

**아직 켜지 않는다. 역할 표가 리뷰의 자격 방식을 비워 두었다**(`src/supervisor/roles/policy.ts`). 켜도 접수가 `account_not_allowed`로 끝난다.

## 흐름

```
start_worker {role: "pr_review", repository: "<소유 계정/저장소>", number: 12}
  → 접수: 출처와 계정을 보고, 현관에 PR의 두 커밋과 트리를 물음(pull_lookup)
  → 접수를 처음부터 다시: 정지, 세션, 처리 중인 입력이 그대로일 때만 역할의 꼴로 저장하고 한 줄로 적음
  → 대기: 앞 작업자가 정리까지 마쳐 자리를 놓을 때까지
  → 배정 → 시작: 묶음 대신 subject를 실은 지시. 실행기는 파일 없이 역할을 띄움
  → 결과: worker_result의 pull_review
```

## 부탁

인자는 셋이 전부다. 자체 리뷰의 부탁(`ref`)과 역할이 같고 칸으로 갈린다: `repository`나 `number`가 하나라도 있으면 PR 리뷰이고, 거기에 `ref`가 섞이면 `unknown_field`다. 커밋, 글, 주소를 받는 칸은 없고 더하지 않는다: 모델이 커밋을 고르면 관리자가 말한 PR이 아닌 것을 리뷰하게 된다.

| 거절 | 뜻 |
|---|---|
| `unknown_field`, `forbidden_field`, `malformed_argument` | 인자의 꼴 |
| `origin_not_allowed` | 관리자의 말이 아니다(경보가 만든 입력) |
| `account_not_allowed` | 지금 계정으로는 리뷰를 돌릴 수 없다 |
| `retry_conflict` | 이 입력에서 다른 PR을 이미 부탁했다 |
| 현관의 여덟 이름(`PULL_UNAVAILABLE_REASONS`) | 현관이 PR을 고정하지 못했다. 뜻은 `src/contract/v2/pulls.ts`에 있다. **다시 물어도 되는 것은 `pull_changed`와 `read_failed`뿐이다**(`PULL_RETRYABLE`) |

- **어느 저장소를 리뷰해도 되는지는 현관이 정한다.** 감독은 목록을 두지 않는다. 역할도 이름의 꼴만 본다.
- **현관의 답을 받지 못하면 `unknown`이다.** 거절로 바꾸지 않는다. 이 묻기를 모르는 앞 판의 현관도 같다.
- **묻는 동안 기다리는 것은 그 호출 하나다.** 다른 접수, 배정 박자, 정지는 그대로 돈다. 그사이 입력이 취소되거나 세션이 바뀌거나 정지하거나 호출의 연결이 끊기면 답이 와도 적지 않는다(`worker-tool-wiring.md`).
- **감독은 되풀이해 묻지 않는다.** 한 번 물을 때마다 현관이 GitHub를 자격 없이 여러 번 읽어 한도를 쓴다.
- **입력 하나에 PR 리뷰는 하나다.** 같은 부탁을 다시 하면 그사이 커밋이 늘었어도 다시 묻지 않고 그 작업이 돌아온다. 다시 리뷰하려면 관리자의 다음 말이 필요하다.

## 배정

- **두 리뷰를 가르는 것은 부탁의 줄에 적힌 목적 하나다**(`PULL_PURPOSE`). 실행의 줄에는 역할만 있어, 시작하거나 닫기 전에 그 실행의 부탁을 장부에서 읽는다(`runPurpose`). 읽지 못하면 대기로 두고 다음 박자가 다시 본다.
- **시작 지시에는 묶음 대신 `subject: "pull_request"`를 싣는다**(`src/contract/v1.md`). 다시 보내기도 같은 목적을 장부에서 읽어(`pullRunOf`) 같은 본문을 만들고, 읽지 못하면 보내지 않는다. 묶음을 보내는 자리(`dispatch/bundle-send.ts`)는 이 실행을 건너뛴다.
- **받을 준비가 안 된 실행기에 보내면 리뷰 없이 닫힌다.** 감독은 실행기의 판이나 `inputFile` 값을 알 수 없어 미리 막지 않는다. 새 판의 실행기는 바로 닫고, 앞 판은 답하지 않아 1분 남짓 작업자 자리가 묶인다(`src/executor/bundle-inbox.md` "섞인 판"). 그래서 실행기를 먼저 올린다.
- **snapshot digest는 리뷰할 변경의 이름이다**(역할의 `changeDigest`: 저장소, 번호, 두 커밋과 트리의 SHA-256).
- **작업자 자리는 하나다.** 도는 동안 다른 작업자가 기다리고, 이것도 앞의 작업자를 기다린다.
- **기한은 역할이 내놓은 상한(`src/reviewer/pull-limits.ts`의 `PULL_LIMITS`, 20분)보다 길어야 하고 22분(`1320000`)을 권한다.** 짧으면 끝까지 간 리뷰의 결과를 실행기가 버린다.
- **예산은 예약량이고 관리자 입력의 한도에만 더한다.** 역할은 토큰의 상한을 내놓지 않아, 감독은 양의 정수인지만 본다.

## 결과

`worker_result`는 `pull_review` 하나를 준다. `result` 칸은 없다.

```json
{"state":"reviewed","verdict":"changes_requested","severities":{"P0":0,"P1":1,"P2":0,"P3":1},"omitted":{"binary":2,"rules":0}}
```

| `state` | 뜻 |
|---|---|
| `reviewed` | 판정, 심각도마다의 수, 보지 못한 파일의 수 |
| `failed` | 판정하지 못했다. `stage`와 `reason`은 역할이 낼 수 있는 이름(`src/reviewer/pull-reasons.ts`)이고, 역할이 결과를 내지 못했으면 둘 다 `null`이다 |
| `unverified` | 이 부탁의 결과가 아니거나 역할이 낼 수 없는 꼴이라 전체를 버렸다 |
| `withheld` | 비밀로 보이는 글이 있어 결과 전체를 막았다 |

- **지적의 제목과 설명, 파일 이름, 요약은 본체에 주지 않는다.** 남의 코드를 읽은 모델이 쓴 글이다. 걸러서 싣는 길도 만들지 않는다.
- **역할이 낼 수 없는 값은 버린다:** 다른 커밋의 결과, P0나 P1이 있는 통과, 빠진 것이 있는 통과, 지적 없는 수정 요구, 어긋난 수, 모르는 단계나 까닭.
- **PR에는 아무것도 달리지 않는다.** 게시는 이 배정의 일이 아니다.

**게시 후보를 짓는 쪽이 읽을 자리.** 지적의 글이 든 결과 원본은 다른 역할의 결과와 같은 보관소에 남는다. 다음 차례로 읽는다:

1. `ledger.readToolRequest({ owner, ref })`로 목적이 `PULL_PURPOSE`인지 보고, `briefReader`(`tools-adapter.ts`)와 `readPullRequest`로 저장한 부탁을 읽는다.
2. `ledger.toolRequestResult`가 준 `storedRef`와 `resultDigest`로 보관소를 읽고(`readStored`), 비밀 검사(`releaseResult`)를 지난 것만 쓴다.
3. `pullReviewOutcome`이 `reviewed`일 때만 `readPullResult(result, request)`로 `findings`를 읽는다. `readPullResult`만 부르면 역할이 낼 수 없는 판정이 지나간다.

**함정:** 결과는 부탁한 입력이 살아 있는 동안만 읽힌다. 결과의 항목은 계약의 상한에 맞춰 잘렸을 수 있다(`findings_left_out`).

## 켜기

**자격 방식이 정해진 뒤의 차례다. 실행기가 감독의 설정보다 먼저다:** 4를 마치기 전에 5로 가면 부탁마다 리뷰 없이 닫힌다.

1. **새 부탁을 멈추고, 진행 중인 말의 최종 답이 모두 나온 뒤에 감독이나 세션 파드를 다시 띄운다.** 마지막 교체까지 멈춘 채로 둔다. 보는 법은 README "감독을 다시 띄우기 전에"에 있다.
2. 현관에서 PR 고정 조회와 리뷰할 저장소의 정책을 켠다. 켜지 않으면 부탁이 `not_configured`나 `repository_not_allowed`로 끝난다.
3. 감독 이미지와, **새 본체 이미지를 인자 없이** 올린다.
4. **리뷰 실행기의 이미지를 새 판으로 올린 뒤, 역할 프로필의 `inputFile`을 `"bundle_or_pull_request"`로 바꾸고 다시 띄운다.** 순서를 바꾸면 앞 판의 실행기가 82로 뜨지 않는다. 자체 리뷰는 이 값에서도 그대로 돈다. 등록표에 대상 `reviewer`의 활성 `pr_review` 실행기를, `OLIVE_PROFILE_REVISIONS`에 `pr_review` 칸(진단과 같은 값)을, `OLIVE_TARGETS`에 대상을 넣는다. 자체 리뷰와 같은 실행기 하나를 쓴다.
5. `OLIVE_PULL_REVIEW_ASSIGN_DEADLINE_MS`와 `OLIVE_PULL_REVIEW_RUN_TOKENS`를 넣고 기록 `pull_review_tools`의 `linked`가 `true`인지 본다.
6. 본체 init의 맨 끝 인자로 `pull-review`를 준다(`src/body/config.ts`). 기한을 25분 이상으로 정했으면 본체가 더 묻는 횟수(`PULL_ASK_MORE`)도 함께 올린다.

## 끄기

**이 차례대로만 한다.** 자체 리뷰를 켠 채 이것만 끌 때는 1 ~ 3까지다.

1. **켜기의 1과 같이 멈추고 기다린다.** PR 리뷰를 맡긴 말에서 진단도 맡겼으면 그 진단까지 끝나야 한다: 끄면 그 입력의 한도에서 PR 리뷰의 몫이 빠진다.
2. **본체 init의 인자 `pull-review`를 뺀다.** 본체 이미지는 3이 끝날 때까지 되돌리지 않는다: 앞 판의 본체는 초안 PR까지 켜져 있으면 PR 리뷰의 부탁을 막지 않는다.
3. **감독의 `OLIVE_PULL_REVIEW_*` 둘을 빼고 다시 띄운다. 이미지는 그대로 둔다.** 이 감독이 시작하지 않은 PR 리뷰를 닫는다(`pull_off`, 기록 `assign_held`). 자체 리뷰의 대기 실행은 건드리지 않는다.
4. **관리 명령 `runs`에 `role`이 `pr_review`이고 `state`가 `queued`인 줄이 0건인지 본다**(목록이 나오고 `truncated`가 `false`일 때만 믿는다). 있으면 이미지를 되돌리지 않고 기다린다. **함정:** 이 목록은 두 리뷰를 가르지 않는다. 자체 리뷰가 켜져 있으면 그 대기 줄도 보이므로, 자체 리뷰의 줄까지 0이 될 때 되돌린다.
5. **관리 명령 `holds`의 `runs`와 `slotHolds`에 `executor/pr_review/`로 시작하는 `executorId`가 없는지 본다**(`truncated`가 `false`일 때만 믿는다).
6. 자체 리뷰도 쓰지 않으면 등록표의 리뷰 줄과 실행기를 내린다. 실행기를 앞 판으로 되돌릴 때는 **프로필의 `inputFile`을 `"bundle"`로 먼저 되돌린다**: 앞 판은 새 값을 몰라 82로 뜨지 않는다.
7. **감독 이미지를 되돌린다.** 배정 전 부탁은 앞 이미지에 남을 수 있지만 자리를 쥐지 않는다. **함정:** 만료 전에 다시 켜면 그 부탁이 배정될 수 있다.

종단 시험은 `test/e2e/pull-review-roundtrip.test.ts`다. 접수부터 실제 실행기와 역할의 차례를 지나 본체의 답까지 보고, GitHub와 모델만 가짜다.
