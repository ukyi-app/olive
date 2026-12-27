# 자체 리뷰 역할 프로그램

작성 역할이 만든 변경 묶음 하나를 Codex에 한 번 보이고, 묶음의 지문에 묶인 영수증을 결과로 낸다. 작업자 실행기의 대리가 역할 프로필대로 띄운다. **PR을 만들거나 고치지 않고 GitHub 자격도 받지 않는다.** 감독의 배정은 만들어져 있지만 꺼져 있고(`src/supervisor/runtime/review-assign.md`), 이 이미지를 쓰는 차트의 자리(homelab `platform/olive`)도 꺼져 있다. 묶음은 감독이 내려보내고 대리가 띄우기 전에 파일로 써 둔다(`src/executor/bundle-inbox.md`).

**통과는 `verdict: pass` 와 영수증이 함께 있을 때뿐이다.** `outcome: completed` 는 리뷰가 끝났다는 뜻이고 통과라는 뜻이 아니다. 게시하는 쪽은 영수증을 `readReceipt` 로 묶음과 견준다.

**리뷰하지 못했거나 고칠 것이 있어도 종료 코드는 0이다.** 0이 아닌 끝은 설정이 틀렸을 때(130), 뜻밖의 오류(132), 끝내라는 신호를 받았을 때(143)뿐이고 결과가 없다. 표준 오류에는 까닭만 있고 값은 없다.

자료와 영수증의 꼴은 [reviewer.md](reviewer.md), Codex 실행은 [codex.md](codex.md)에 있다.

## 부탁

표준 입력으로 JSON 하나를 받는다(16,384바이트까지). 칸은 이 일곱이고 빠지거나, 더 있거나, 두 번 적으면 거절한다.

```json
{"format":"olive-review-request/v1","kind":"self_review","repository":"ukyi-app/homelab-smoke","base_commit":"<40자>","base_tree":"<40자>","bundle_digest":"<64자>","request":"<부탁의 요약>"}
```

- **이 문서의 `kind` 는 `self_review` 다.** 공개 PR을 두 커밋으로 보는 `pull_review` 는 칸도 결과도 다르고 [pull.md](pull.md)에 있다. 그 밖의 값은 `kind_unknown` 이다.
- **저장소는 작성 역할이 고칠 수 있는 것만 받는다**(`src/author/request.ts` 의 `TARGETS`). 거기에 더하면 리뷰도 그 저장소를 받는다.
- **`base_commit`, `base_tree`, `bundle_digest` 는 부르는 쪽이 원 요청과 작성 결과에서 아는 값이다.** 묶음에서 읽어 넘기지 않는다.
- **`request` 는 4,000자까지다.** 자료에 싣지 않지만([reviewer.md](reviewer.md)) 비밀로 보이는 글이 있으면 멈춘다. 이메일 주소도 걸린다.
- **부르는 쪽은 검증을 통과한 묶음만 맡긴다.** 자료에 그 검증이 통과했다고 적고, 이 프로그램은 영수증을 받지 않아 확인하지 못한다.

묶음의 바이트는 부탁에 싣지 않고 `/tmp/olive-review.bundle`(`run.ts` 의 `REVIEW_BUNDLE_FILE`)에서 읽는다. 이 프로그램과 같은 uid가 쓴, 링크가 아닌 보통 파일이어야 하고 1MiB까지다. 이 프로그램은 그 파일을 지우지 않는다. 대리가 `/tmp` 를 비울 때 지워진다.

## 차례와 까닭

앞 단계가 실패하면 뒤 단계는 부르지 않는다. 까닭은 `reason:` 항목에 있다.

| 단계(`stage:`) | 하는 일 | 까닭 |
|---|---|---|
| `request` | 부탁, 저장소, 자격의 꼴을 본다 | `request_invalid`, `kind_unknown`, `repository_refused`, `auth_not_subscription`, `credential_unusable`, `credential_expired`(15분 안에 끝난다), `plan_unsupported:<요금제>`([codex.md](codex.md)의 "자격") |
| `state` | 메모리 파일 시스템에 실행 폴더를 새로 만든다 | `state_dir_invalid`(부모가 없거나 링크를 지난다), `state_not_memory`(tmpfs가 아니다), `state_dir_exists`, `state_dir_failed` |
| `bundle` | 묶음을 읽고 부탁과 견준다 | `bundle_missing`, `bundle_link`, `bundle_not_file` 등 `bundle_<무엇>`, `bundle_digest_mismatch`, `base_commit_mismatch`, `base_tree_mismatch`, 그리고 [bundle.md](../author/bundle.md)의 까닭 |
| `source` | 기준 소스를 받아 풀고 트리를 견준다 | `tree_mismatch`, 그리고 [source.md](../author/source.md)의 받기와 압축본의 까닭 |
| `secrets` | 나갈 글의 비밀을 본다 | `secret_in_request`, `secret_in_title`, `secret_in_body`, `secret_in_path`, `secret_in_file`(`code:` 는 비밀의 종류) |
| `material` | 리뷰어에게 줄 자료를 만든다 | `material_too_large` 등 [reviewer.md](reviewer.md)의 자료의 까닭 |
| `reviewer` | Codex를 한 번 돌린다 | **한도(`usage_limit`, `rate_limit`, `not_in_plan`)면 다시 부르지 않는다.** 자격은 `login_failed`, `credential_expired`. 그 밖은 `timed_out`, `cancelled`, 그리고 `codex.ts` 의 `NotStarted` 와 `codex-events.ts` 의 `RunFailure` |
| `review` | 리뷰어의 답을 검사한다 | `other_bundle`, `pass_with_serious` 등 [reviewer.md](reviewer.md)의 결과의 까닭 |
| `processes` | 남은 프로세스가 0개가 될 때까지 3초 동안 다시 센다 | `reviewer_running`, `reviewer_unknown`(세지 못했다) |
| `output` | 실행 폴더를 지우고 종료 메시지 파일을 비운 뒤 결과를 낸다 | 없으면 `pass` 다. `changes_requested`, `cannot_review`, `state_not_cleared`(폴더나 종료 메시지 파일에 남은 것이 있다), `cancelled` |

**실행 폴더를 만든 뒤에는 어떻게 끝나든 같은 정리를 한 번 지난다.** 프로세스가 남았거나 세지 못했으면 폴더를 지우지 않는다: 지우는 동안 쓸 수 있다. 정리에 실패하면 끝난 리뷰도 `failed` 로 바뀌고 영수증과 지적을 내지 않는다. 이미 실패한 끝은 제 까닭을 지키고 `cleanup:` 에 정리의 까닭을 덧붙인다.

## 결과

표준 출력에 계약 v1의 결과(`pr_review`) 하나를 쓴다. `items` 의 글은 이름표로 시작한다(`result.ts`).

| 판정 | `outcome` | `reason:` |
|---|---|---|
| `pass` | `completed` | 없음 |
| `changes_requested` | `completed` | `changes_requested` |
| `cannot_review` | `failed` | `cannot_review`(영수증은 있다) |
| 없음(리뷰하지 못했다) | `failed` | 위 표 |

- **`verdict:`, `receipt 1/2:`, `findings:`** 셋은 함께 있거나 함께 없다. 그래서 "리뷰하지 못함"이 "지적 없음"으로 보이지 않는다. 영수증의 조각은 작성 역할의 결과와 같은 꼴이라 `receiptIn` 으로 잇는다.
- **`reviewer:`** 리뷰한 도구, 판, 모델이다. 리뷰어를 부른 뒤에는 실패에도 있다. `not_started` 계열의 까닭이면 부르려던 것이다.
- **`findings:`** 지적의 수다. 예: `2 (P0 0, P1 1, P2 0, P3 1)`.
- **`finding 1/2:`** `P1 file 2 new 10-12 | 제목` 이다. `file` 은 묶음의 `entries` 에서 몇 번째인지이고 1부터 센다. 파일 전체에 대한 지적은 줄이 없다. **제목은 모델이 쓴 글이라 믿지 않는 글로 다룬다.** 비밀로 보이면 `withheld` 다.
- **`findings_left_out:`** 항목의 상한(20개) 때문에 뺀 지적의 수다. 심각한 것부터 싣고 뒤를 뺀다.
- **설명, 고치는 법, 파일 이름은 싣지 않는다.** 이름표 없는 비밀이 들면 검사가 알아보지 못한다. 제목에도 그런 값이 남을 수 있다.

## 띄우기

| 프로필의 칸 | 값 |
|---|---|
| `role` | `pr_review` |
| `revision` | 이 프로필의 판. 영숫자로 시작하고 영숫자와 `.`, `_`, `-`만 쓴 64자까지의 글 |
| `program` | `/opt/olive/olive-reviewer` |
| `argv` | Codex 실행 파일(`/opt/codex/codex`), 새로 만들 실행 폴더(`/tmp/review`). 둘 다 절대 경로 |
| `cwd` | `/tmp` |
| `env` | `OLIVE_REVIEWER_AUTH=subscription`, `OLIVE_MODEL_RELAY_URL=http://<IP>:<포트>`, `HTTPS_PROXY=http://<호스트>:<포트>` |
| `credentialEnv` | `OLIVE_REVIEWER_TOKEN` |
| `stdin` | `brief` |
| `inputFile` | `bundle`. 공개 PR 리뷰도 받으려면 `bundle_or_pull_request`(`src/executor/bundle-inbox.md`). 없으면 묶음이 내려오지 않아 실행기가 리뷰의 시작 지시를 받지 않는다. 파일의 자리는 정해져 있어 argv에 넣지 않는다 |

- **`/tmp` 에 메모리 볼륨을 붙인다**(`emptyDir` 의 `medium: Memory`). Codex가 도는 동안 자격 파일이 실행 폴더에 있고, 강제로 끝나면 이 프로그램이 지우지 못한다. tmpfs가 아니면 `state_not_memory` 로 멈춘다. 실행 폴더는 미리 만들지 않는다.
- **자격은 구독 로그인의 access token 하나이고 15분보다 오래 살아야 한다.** 중계가 자격을 바꿔 넣으면 같은 꼴의 가짜를 준다([codex.md](codex.md)의 "자격").
- **나가는 길은 둘이다.** 모델은 `OLIVE_MODEL_RELAY_URL` 의 중계로만, 기준 소스는 `HTTPS_PROXY` 를 거쳐 `codeload.github.com:443` 으로만 간다. 이 프로그램은 다른 길을 막지 않으므로 네트워크 정책이 막는다. DNS는 쓰지 않아도 된다(프록시를 주소로 적을 때). `NO_PROXY` 가 있으면 130으로 끝난다.
- **이미지에 `/etc/codex` 를 붙이지 않는다.** 있으면 `image_unfit` 이다.
- **대리의 seccomp 필터 아래에서 돈다.** 막은 호출을 쓰면 끝나는 필터(`seal("kill")`)를 걸고 이 이미지에서 `role-measure.ts` 의 사례를 모두 돌려 같은 결과를 얻었다. Bun이나 Codex의 판을 올리면 다시 잰다.
- **실행의 기한은 20분보다 길게 준다.** 원본 2분, 리뷰 15분이 각각의 상한이다.
- **메모리는 768MiB 이상을 준다.** 상한에 가까운 저장소(tar 55MiB)와 짧은 가짜 답에서 프로세스의 최고값이 역할 프로그램 236MiB, Codex 134MiB였고, 컨테이너의 최고값은 393MiB였다(재는 도구의 몫까지). `/tmp` 의 파일도 이 한도에 든다. 긴 답과 긴 생각의 몫은 재지 않았다.

## 이 역할이 확인하지 못하는 것

- 영수증은 서명이 아니다. 누가 냈는지는 실행기와 감독의 연결이 보장한다.
- 리뷰어가 자료 속의 글에 속았는지는 알 수 없다.
- 실제 OpenAI 서버가 이 요청을 받는지 재지 않았다. 잰 것은 가짜 모델 서버다(`test/reviewer/role-measure.ts`).
