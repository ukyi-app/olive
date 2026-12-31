# 자체 리뷰 역할 프로그램

작성 역할이 만든 변경 묶음 하나를 도구 없는 Claude Code에 한 번 보이고, 묶음의 지문에 묶인 영수증을 결과로 낸다. 작업자 실행기의 대리가 역할 프로필대로 띄운다. **PR을 만들거나 고치지 않고 GitHub 자격도 받지 않는다.** 감독의 배정은 만들어져 있지만 꺼져 있고(`src/supervisor/runtime/review-assign.md`), 이 이미지를 쓰는 차트의 자리(homelab `platform/olive`)도 꺼져 있다. 묶음은 감독이 내려보내고 대리가 띄우기 전에 파일로 써 둔다(`src/executor/bundle-inbox.md`).

**통과는 `verdict: pass` 와 영수증이 함께 있을 때뿐이다.** `outcome: completed` 는 리뷰가 끝났다는 뜻이고 통과라는 뜻이 아니다. 게시하는 쪽은 영수증을 `readReceipt` 로 묶음과 견준다.

**리뷰하지 못했거나 고칠 것이 있어도 종료 코드는 0이다.** 0이 아닌 끝은 설정이 틀렸을 때(130), 뜻밖의 오류(132), 끝내라는 신호를 받았을 때(143)뿐이고 결과가 없다. 표준 오류에는 까닭만 있고 값은 없다.

자료와 영수증의 꼴은 [reviewer.md](reviewer.md), 도구를 끄는 것과 답을 받는 조건은 [src/claude/ask.md](../claude/ask.md)에 있다.

**이미지(`images/reviewer/`)에는 Claude Code가 없다.** 파드가 `/opt/claude` 에 읽기 전용으로 붙이지 않으면 리뷰가 돌지 않는다.

## 부탁

표준 입력으로 JSON 하나를 받는다(16,384바이트까지). 늘 있는 칸은 이 일곱이고, 있을 수 있는 칸은 `card_paths` 하나다. 빠지거나, 다른 칸이 있거나, 두 번 적으면 거절한다.

```json
{"format":"olive-review-request/v1","kind":"self_review","repository":"ukyi-app/homelab-smoke","base_commit":"<40자>","base_tree":"<40자>","bundle_digest":"<64자>","request":"<부탁의 요약>"}
```

- **이 문서의 `kind` 는 `self_review` 다.** 공개 PR을 두 커밋으로 보는 `pull_review` 는 칸도 결과도 다르고 [pull.md](pull.md)에 있다. 그 밖의 값은 `kind_unknown` 이다.
- **저장소는 작성 역할이 고칠 수 있는 것만 받는다**(`src/author/request.ts` 의 `TARGETS`). 거기에 더하면 리뷰도 그 저장소를 받는다.
- **`base_commit`, `base_tree`, `bundle_digest` 는 부르는 쪽이 원 요청과 작성 결과에서 아는 값이다.** 묶음에서 읽어 넘기지 않는다.
- **`card_paths` 는 값이 `"on"` 하나이고, 감독이 작성의 부탁에 있던 것을 그대로 옮긴다.** 있으면 확인 카드로 물을 보호 파일이 든 묶음도 리뷰한다([bundle.md](../author/bundle.md) "보호 경로"). 그 파일도 다른 파일과 똑같이 자료에 실린다. 없으면 `bundle` 단계에서 `protected_path` 다.
- **`request` 는 4,000자까지다.** 자료에 싣지 않지만([reviewer.md](reviewer.md)) 비밀로 보이는 글이 있으면 멈춘다. 이메일 주소도 걸린다.
- **부르는 쪽은 검증을 통과한 묶음만 맡긴다.** 자료에 그 검증이 통과했다고 적고, 이 프로그램은 영수증을 받지 않아 확인하지 못한다.

묶음의 바이트는 부탁에 싣지 않고 `/tmp/olive-review.bundle`(`run.ts` 의 `REVIEW_BUNDLE_FILE`)에서 읽는다. 이 프로그램과 같은 uid가 쓴, 링크가 아닌 보통 파일이어야 하고 1MiB까지다. 이 프로그램은 그 파일을 지우지 않는다. 대리가 `/tmp` 를 비울 때 지워진다.

## 차례와 까닭

앞 단계가 실패하면 뒤 단계는 부르지 않는다. 까닭은 `reason:` 항목에 있다.

| 단계(`stage:`) | 하는 일 | 까닭 |
|---|---|---|
| `request` | 부탁, 저장소, 두 역할의 모델, 자격의 꼴을 본다. 여기서 끝나면 폴더를 만들지도 원본을 받지도 않는다 | `request_invalid`, `kind_unknown`, `repository_refused`, `auth_not_subscription`, `credential_unusable`, `same_model`(리뷰하는 모델이 작성한 모델이다) |
| `state` | 메모리 파일 시스템에 실행 폴더를 새로 만든다 | `state_dir_invalid`(부모가 없거나 링크를 지난다), `state_not_memory`(tmpfs가 아니다), `state_dir_exists`, `state_dir_failed` |
| `bundle` | 묶음을 읽고 부탁과 견준다 | `bundle_missing`, `bundle_link`, `bundle_not_file` 등 `bundle_<무엇>`, `bundle_digest_mismatch`, `base_commit_mismatch`, `base_tree_mismatch`, 그리고 [bundle.md](../author/bundle.md)의 까닭 |
| `source` | 기준 소스를 받아 풀고 트리를 견준다 | `tree_mismatch`, 그리고 [source.md](../author/source.md)의 받기와 압축본의 까닭 |
| `secrets` | 나갈 글의 비밀을 본다 | `secret_in_request`, `secret_in_title`, `secret_in_body`, `secret_in_path`, `secret_in_file`(`code:` 는 비밀의 종류) |
| `material` | 리뷰어에게 줄 자료를 만든다 | `material_too_large` 등 [reviewer.md](reviewer.md)의 자료의 까닭 |
| `reviewer` | Claude Code를 한 번 돌린다 | 아래 "리뷰어가 답하지 못한 까닭" |
| `review` | 리뷰어의 답을 검사한다 | `other_bundle`, `pass_with_serious`, `pass_unchecked`(반례를 적지 않은 파일이 있는 통과) 등 [reviewer.md](reviewer.md)의 결과의 까닭 |
| `processes` | 남은 프로세스가 0개가 될 때까지 3초 동안 다시 센다 | `reviewer_running`, `reviewer_unknown`(세지 못했다) |
| `output` | 실행 폴더를 지우고 종료 메시지 파일을 비운 뒤 결과를 낸다 | 없으면 `pass` 다. `changes_requested`, `cannot_review`, `state_not_cleared`(폴더나 종료 메시지 파일에 남은 것이 있다), `cancelled` |

**실행 폴더를 만든 뒤에는 어떻게 끝나든 같은 정리를 한 번 지난다.** 프로세스가 남았거나 세지 못했으면 폴더를 지우지 않는다: 지우는 동안 쓸 수 있다. 정리에 실패하면 끝난 리뷰도 `failed` 로 바뀌고 영수증과 지적을 내지 않는다. 이미 실패한 끝은 제 까닭을 지키고 `cleanup:` 에 정리의 까닭을 덧붙인다.

### 리뷰어가 답하지 못한 까닭

**모두 통과가 아니고, 이 프로그램은 다시 묻지 않는다.** 판정, 영수증, 지적의 수가 없다.

| 까닭 | 뜻과 할 일 |
|---|---|
| `rate_limit` | 구독의 사용 한도다. 다시 부르지 않는다. 풀리는 때를 알면 `code:` 에 싣는다(아래 "결과") |
| `billing` | 구독의 결제다. 사람이 풀어야 한다. 다시 부르지 않고 때를 싣지 않는다 |
| `usage_credits` | 계정의 추가 과금이 켜져 있어, 답이 다 왔어도 버렸다. 관리자가 계정 설정에서 끈다 |
| `output_tokens`, `asked_again`, `unfinished` | 답이 끊겼다. 출력의 상한에는 보이지 않는 생각도 든다 |
| `tool_use` | 없는 도구를 부르려 했다 |
| `credential_in_answer` | 답에 이 실행의 자격이 16자 조각으로라도 있다. 빈칸을 끼우거나, JSON의 이스케이프로 적거나, 칸 둘에 나눠 적은 것도 든다. 지적 여럿에 나눠 적어 결과에 실리는 글(자체 리뷰는 제목, 공개 PR은 제목과 설명)에서만 이어지는 것도 든다: 결과를 지은 뒤 실린 차례대로 다시 본다(`run.ts` 의 `echoesInResult`). 비밀로 보여 가린 글은 실리지 않으므로 이 둘째 검사에서 빠진다. 뒤집거나 다른 글자로 바꿔 적은 것은 잡지 못한다 |
| `timed_out`, `cancelled` | 15분이 지났다. 신호를 받았다 |
| 그 밖 | `src/claude/ask.ts` 의 `StopReason` 이다. 뜻은 [src/reader/role.md](../reader/role.md)의 `reader` 까닭 표와 같다 |

## 결과

표준 출력에 계약 v1의 결과(`pr_review`) 하나를 쓴다. `items` 의 글은 이름표로 시작한다(`result.ts`).

| 판정 | `outcome` | `reason:` |
|---|---|---|
| `pass` | `completed` | 없음 |
| `changes_requested` | `completed` | `changes_requested` |
| `cannot_review` | `failed` | `cannot_review`(영수증은 있다) |
| 없음(리뷰하지 못했다) | `failed` | 위 표 |

- **`verdict:`, `receipt 1/2:`, `findings:`** 셋은 함께 있거나 함께 없다. 그래서 "리뷰하지 못함"이 "지적 없음"으로 보이지 않는다. 영수증의 조각은 작성 역할의 결과와 같은 꼴이라 `receiptIn` 으로 잇는다.
- **`reviewer:`** 리뷰한 도구, 판, 모델이다. 리뷰어를 부른 뒤에는 실패에도 있다. 띄우기 전에 멈춘 까닭(`src/claude/ask.ts` 의 `NotStarted`)이면 부르려던 것이다.
- **`code:`** 비밀의 종류, HTTP 상태, 파일 시스템의 오류 코드이고 뜻은 까닭이 정한다. **`rate_limit` 이면 한도가 풀리는 때(unix 초)다.** 5시간 창과 주간 창처럼 둘 이상 막혔으면 가장 늦은 때이고, 막힌 창 하나라도 때를 모르면 싣지 않는다(`src/claude/limit-reset.ts`). 감독은 이 숫자만 받아 지났거나 32일보다 먼 때를 버리고, 관리자에게 보일 글을 스스로 짓는다(`src/supervisor/runtime/review-assign.md` "결과").
- **`findings:`** 지적의 수다. 예: `2 (P0 0, P1 1, P2 0, P3 1)`.
- **`finding 1/2:`** `P1 file 2 new 10-12 | 제목` 이다. `file` 은 묶음의 `entries` 에서 몇 번째인지이고 1부터 센다. 파일 전체에 대한 지적은 줄이 없다. **제목은 모델이 쓴 글이라 믿지 않는 글로 다룬다.** 비밀로 보이면 `withheld` 다.
- **`findings_left_out:`** 항목의 상한(20개) 때문에 뺀 지적의 수다. 심각한 것부터 싣고 뒤를 뺀다.
- **설명, 고치는 법, 파일 이름, 파일마다 찾아본 반례는 싣지 않는다.** 이름표 없는 비밀이 들면 검사가 알아보지 못한다. 제목에도 그런 값이 남을 수 있다.

## 쓴 토큰의 기록

감독은 자체 리뷰와 공개 PR 리뷰의 결과나 결과 없는 종료를 처음 받으면 다음과 같이 적는다.

```text
olive supervisor: role_usage runId=0b7e6c1e-1f0a-4d53-9a53-7f1f5b8f0a11 role=pr_review used=9051 responses=1 output=840
```

`responses`는 `message_start`를 본 횟수다. `used`는 그때의 입력, 캐시 쓰기, 캐시 읽기에 `message_delta`의 출력(`output`)을 더한 값이다. 출력 상한에 걸리거나 판정이 틀려도 센 수를 남긴다. 끝을 못 봤거나 둘째 응답이 시작돼 멈췄으면 `used`와 `output`은 `unknown`이다.

결과 끝의 `역할 사용량:` 항목은 본체와 게시 쪽에 주기 전에 뺀다. 결과가 없거나 항목이 없으면 세 칸 모두 `unknown`이다. 자리가 모자라면 지적을 그대로 두고 사용량을 뺀다. 보고 ID가 바뀌어 같은 실행이 다시 기록되면 `runId`마다 한 번만 센다.

## 띄우기

| 프로필의 칸 | 값 |
|---|---|
| `role` | `pr_review` |
| `revision` | 이 프로필의 판. 영숫자로 시작하고 영숫자와 `.`, `_`, `-`만 쓴 64자까지의 글 |
| `program` | `/opt/olive/olive-reviewer` |
| `argv` | Claude Code 실행 파일(`/opt/claude/claude`), 새로 만들 실행 폴더(`/tmp/review`). 둘 다 절대 경로 |
| `cwd` | `/tmp` |
| `env` | `OLIVE_REVIEWER_AUTH=subscription`, `OLIVE_MODEL_RELAY_URL=http://<IP>:<포트>`, `HTTPS_PROXY=http://<호스트>:<포트>` |
| `credentialEnv` | `OLIVE_REVIEWER_TOKEN` |
| `stdin` | `brief` |
| `inputFile` | `bundle`. 공개 PR 리뷰도 받으려면 `bundle_or_pull_request`(`src/executor/bundle-inbox.md`). 없으면 묶음이 내려오지 않아 실행기가 리뷰의 시작 지시를 받지 않는다. 파일의 자리는 정해져 있어 argv에 넣지 않는다 |

- **`/tmp` 에 메모리 볼륨을 붙인다**(`emptyDir` 의 `medium: Memory`). Claude Code가 제 설정 폴더(실행 폴더 아래)에 무엇을 적는지는 이 프로그램이 정하지 못하고, 강제로 끝나면 지우지도 못한다. tmpfs가 아니면 `state_not_memory` 로 멈춘다. 실행 폴더는 미리 만들지 않는다.
- **자격은 고정 가짜 값을 준다.** 모델로 가는 길은 중계 하나이고 진짜 값은 중계가 바꿔 넣는다. 어느 계정인지도 중계가 정한다. API 키는 받지 않는다. 중계에 리뷰의 모델을 열어 두지 않으면 `request_forbidden` 이다.
- **나가는 길은 둘이다.** 모델은 `OLIVE_MODEL_RELAY_URL` 의 중계로만, 기준 소스는 `HTTPS_PROXY` 를 거쳐 `codeload.github.com:443` 으로만 간다. 이 프로그램은 다른 길을 막지 않으므로 네트워크 정책이 막는다. DNS는 쓰지 않아도 된다(프록시를 주소로 적을 때). `NO_PROXY` 가 있으면 130으로 끝난다.
- **Claude Code는 glibc용 배포본을 `/opt/claude` 에 붙이고 판은 `src/claude/version.ts` 와 같아야 한다.** 다르면 `mismatch_version` 이다.
- **이미지나 파드에 `/etc/claude-code` 를 두지 않는다.** 관리 설정이 있으면 `mismatch_plugins` 로 멈춘다([src/claude/ask.md](../claude/ask.md)).
- **대리의 seccomp 필터 아래에서 돈다.** 막은 호출을 쓰면 끝나는 필터(`seal("kill")`)를 걸고 이 이미지 안에서 `role-measure.ts` 의 사례를 모두 돌려, 걸지 않았을 때와 같은 결과를 얻었다. 바탕 이미지, Bun, Claude Code의 판을 올리면 다시 잰다.
- **실행의 기한은 20분보다 길게 준다.** 원본 2분, 리뷰 15분이 각각의 상한이다.
- **메모리는 768MiB 이상을 준다.** 아래 "상한"의 실측에서 두 프로세스의 상주 메모리를 더한 최고값이 392MiB였다. `/tmp` 의 파일과 커널이 읽어 둔 실행 파일도 컨테이너의 한도에 든다. 컨테이너 전체의 최고값은 재지 않았다.

## 모델과 상한

**모델을 바꿀 때 고칠 곳은 `model.ts` 의 `REVIEW_MODEL` 하나다.** 역할의 실행, 게시 판정, 시험이 그 값을 읽는다. 작성의 모델(`src/author/model.ts`)과 같으면 시험이 실패하고, 그대로 배포해도 `same_model` 로 끝난다. 바꾼 뒤에는 셋을 한다: 아래 실측, 모델 중계의 허용 모델, 감독과 리뷰 이미지를 같은 커밋으로 올리기. 판이 섞인 동안에는 통과한 리뷰도 게시로 가지 않는다(`src/supervisor/frontdoor/publication-tool.md`).

| 무엇(`claude.ts` 의 `REVIEW_LIMITS`) | 값 | 근거 |
|---|---|---|
| 리뷰 한 번의 시간 | 15분 | 감독의 기한이 이 값을 센다(`pull-limits.ts`) |
| 출력 | 32,000토큰 | 보이지 않는 생각도 든다. 결과 하나는 16,384바이트까지다 |
| 입력 | 36,000토큰 | 가장 큰 자료(65,536바이트)를 두 바이트에 토큰 하나로 어림한 32,768에 시스템 지시와 Claude Code가 붙이는 글의 몫을 더했다. API가 센 수가 넘으면 `input_tokens` 다 |

실제 모델이 한글과 코드를 토큰 몇 개로 세는지는 재지 않았다.

### 판, 인자, 모델을 바꾸면 다시 잰다

실제 Claude Code를 네트워크 없는 자리에서 가짜 모델 서버에 붙인다. 명령은 `test/reviewer/role-measure.ts` 의 머리에 있다.

- **이미지 안에서 잴 때:** `BUN_BE_BUN=1` 이면 역할 프로그램이 Bun으로 돈다. 그것으로 저장소의 이 스크립트를 띄우고 둘째 인자로 `/opt/olive/olive-reviewer` 를 준다. 이미지에 셸이 없으므로 `at-path-control` 이 쓸 `/bin/sh` 를 그때만 붙인다.
- 모델에 닿은 모든 사례에서 `tools` 가 빈 목록, `bearer` 가 `true`, `leaked` 가 빈 목록이어야 한다.
- **`at-path` 의 `attached` 는 `false`, `at-path-control` 은 `true` 여야 한다.** 자료의 `@경로` 를 이스케이프하지 않으므로, 파일이 붙지 않게 막는 것은 첨부를 끄는 환경 하나다. 대조는 그 환경만 뺀 것이고, 붙지 않으면 이 실측이 아무것도 말해 주지 않는다.
- 2.1.358에서 잰 최고값(상주 메모리): 역할 프로그램 280MiB(압축본 둘이 상한에 가까울 때), Claude Code 155MiB(상한에 가까운 자료와 32,000조각의 생각), 같은 때의 합 392MiB.

## 이 역할이 확인하지 못하는 것

- **리뷰하는 모델은 작성한 모델과 다르지만 같은 회사의 것이다.** 같은 실수를 둘이 함께 놓칠 수 있다.
- 부탁과 다른 것을 고쳤는지는 보지 않는다. PR 본문의 첫 줄이 관리자에게 알린다(`src/author/prompt.ts` 의 `REVIEW_NOTICE`).

- 영수증은 서명이 아니다. 누가 냈는지는 실행기와 감독의 연결이 보장한다.
- 리뷰어가 자료 속의 글에 속았는지는 알 수 없다.
- 실제 모델이 이 자료로 결함을 얼마나 찾는지, 검사를 지나는 답을 얼마나 내는지 재지 않았다. 잰 것은 가짜 모델 서버다.
