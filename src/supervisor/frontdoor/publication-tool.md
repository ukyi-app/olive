# 게시 도구: 작성 작업의 변경을 PR 후보로 내기

작성 작업 하나의 변경 묶음을 현관(homelab-bot)에 PR 후보로 내도 되는지 정하고, 되면 한 번만 낸다. 판정은 `publication-judge.ts`, 도구 `request_publication`의 처리기는 `publication-tool.ts`다. 조립에 이어져 있지 않다: 이을 때 할 일은 맨 아래에 있다.

## 내는 조건

모두 맞을 때만 낸다. 하나라도 어긋나거나 읽지 못하면 장부에 쓰지 않고 싣지 않는다.

1. 작업을 맡긴 입력이 지금 처리 중인 입력이고 아직 열려 있다.
2. 저장소가 `src/author/request.ts`의 `TARGETS`에 있다. 저장소는 배정 때 저장한 부탁에서 읽는다.
3. 보관한 묶음의 바이트에서 다시 센 지문을 검증 영수증이 가리키고, 그 끝이 `passed`다.
4. 묶음의 기준 커밋과 트리가 배정 때의 것과 같다.
5. 보호 경로를 하나도 건드리지 않는다.
6. 리뷰 영수증이 같은 묶음을 가리키고, 판정이 `pass`이고, 이 감독이 아는 리뷰어가 냈다.
7. PR 제목, 본문, 새 파일 이름이 비밀 검사(`src/secret-scan/scan.ts`)를, 제목, 본문, 바뀐 파일 이름 전부가 공개 검사(`public-check.ts`)를 지난다.

3과 4는 본체에 `changed`라고 답하는 판정(`src/supervisor/scheduler/author-result.ts`)을 그대로 부른다.

## 후보의 바이트

**보관한 변경 묶음 그대로다.** 모양은 `src/author/bundle.md`(`olive-change-bundle/v1`)에 있다. PR 제목과 본문은 묶음의 머리에 이미 들어 있고 두 영수증이 가리키는 지문도 그것까지 센 값이다. 따로 싸면 봇이 받는 지문과 영수증의 지문이 달라진다.

계약 v2의 `publication_candidate`에 싣는 칸은 이렇다. 계약에 더한 칸은 없다.

| 칸 | 값 |
|---|---|
| `kind` | `pull_request` |
| `candidate_digest` | 묶음 바이트의 SHA-256 |
| `run_id` | 작성 실행의 ID |
| `input_job_id` | 작업을 맡긴 입력 |

상한은 계약의 `CANDIDATE_MAX_BYTES`이고 `readBundle`이 본다.

## 도구

인자는 `{ "ref": "<start_worker가 준 참조>" }` 하나다. 다른 칸은 이름이 무엇이든 `unknown_field`다: 승인이나 영수증을 받으면 모델의 말이 근거가 된다.

| 답 | 뜻 |
|---|---|
| `{outcome:"ok", job_id, delivery:"pending"}` | 현관이 받았고 아직 올리지 않았다. 같은 `ref`로 다시 부르면 그 후보의 지금 상태를 답한다 |
| `{outcome:"ok", job_id, delivery:"posted", pr_number}` | PR이 올라갔다 |
| `{outcome:"refused", reason, field, detail}` | 내지 않는다. 이름은 아래 표 |
| `{outcome:"unknown"}` | 읽지 못했거나 현관의 답을 모른다. 같은 `ref`로 다시 부른다 |

| `reason` | 뜻 (`detail`) |
|---|---|
| `context_invalid`, `stopped`, `stop_unknown`, `session_retired`, `not_own_input` | `request_reply`와 같은 이름, 같은 뜻(`reply-tool.ts`의 `admit`) |
| `unknown_field`, `malformed_argument` | 인자의 꼴. `field`에 칸의 이름 |
| `input_closed` | 입력이 취소됐거나 잊혔거나 만료됐다 |
| `not_found` | 이 입력이 맡긴 작업이 아니다. 없는 작업과 다른 입력의 작업을 가르지 않는다 |
| `result_not_ready` | 작성 실행이 확정과 정리를 마치지 않았다 |
| `request_unreadable` | 배정 때 저장한 부탁을 읽을 수 없다 |
| `repository_not_allowed` | 고칠 수 있는 저장소가 아니다 |
| `not_changed` | 변경을 내지 않은 실행이다(`no_changes`, `needs_input`, `failed`, `withheld`, 작성 실행이 아니면 `role`) |
| `bundle_lost` | 보관소에 묶음이 없다 |
| `bundle_rejected`, `too_large` | 묶음을 읽을 수 없다(`readBundle`의 까닭), 상한을 넘는다 |
| `protected_path` | 보호 경로를 건드린다(걸린 목록의 글자) |
| `other_base` | 기준이 배정 때와 다르다 |
| `verification_rejected` | 검증 영수증이 없거나 이 묶음의 통과가 아니다(`author-result.ts`의 까닭) |
| `review_missing` | 리뷰가 없다. 실행은 있는데 영수증이 없으면 `receipt`, 다른 역할의 결과면 `role` |
| `review_rejected` | 영수증이 이 묶음의 것이 아니거나 옛 규칙의 것이다(`src/reviewer/review.ts`의 까닭), 통과인데 실행이 끝나지 않았다(`outcome`) |
| `cannot_review`, `changes_requested` | 리뷰의 판정. 지적이 0개여도 `pass`가 아니면 통과가 아니다 |
| `reviewer_not_accepted` | 영수증의 도구, 판, 모델이 아는 리뷰어가 아니다 |
| `secret_in_text`, `not_public` | 공개될 글에 비밀로 보이는 값이나 봇이 막을 꼴이 있다(`title`, `body`, `path`) |
| `front_door_refused` | 현관이 올리지 않기로 확정했다 |
| `generation_changed` | 후보를 낸 뒤 정지나 재시작이 있었고 현관은 그 후보를 모른다 |

거절에는 묶음에서 온 글(제목, 경로, 지문)을 싣지 않는다.

## 정한 것

- **보호 경로를 건드리는 묶음은 모두 거절한다.** 관리자가 승인하는 길이 없다.
- **보호 경로의 원천은 `src/author/protected-paths.json`이다.** 작성 역할과 리뷰 역할이 쓰는 그 목록이고 `readBundle`이 늘 본다. 저장소마다 더하는 것만 `REPOSITORY_PROTECTED`에 둔다. 봇은 같은 뜻의 목록을 제 코드에 따로 가지므로 표본 둘로 견준다: 공통 목록은 `test/author/fixtures/bot-verdicts.json`, 저장소마다의 것은 `test/supervisor/frontdoor/fixtures/bot-protected.json`이다. 뒤의 것은 `TARGETS`의 저장소마다 봇의 `isProtectedPath(path, 저장소)`를 돌려 얻은 값이다. 저장소를 더하면 표본이 없어 시험이 실패한다. 봇의 목록이 바뀌면 봇의 코드로 다시 얻는다.
- **받아들이는 리뷰어는 `src/reviewer/codex-config.ts`의 판과 모델 하나다.** 도구 없이 도는지를 그 판으로만 쟀다. 리뷰어 이미지와 감독 이미지의 판이 다르면 게시가 거절된다: 판을 올릴 때는 둘을 함께 올린다. 검증 명령의 표와 리뷰의 지시문을 바꿀 때도 같다(`commands_changed`, `rules_changed`).
- **같은 입력이 맡긴 작업만 올린다.** 앞선 대화에서 맡긴 변경이 다른 말의 답으로 올라가지 않게 한다. 묶음도 맡긴 입력이 끝나면 보관소에서 지워진다. 그래서 고치기, 리뷰, 올리기가 한 입력 안에서 끝나야 한다.
- **작성 실행마다 후보는 하나다.** 장부의 게시 줄을 작성 실행의 ID로 찾아, 있으면 새로 만들지 않고 그것을 묻는다. 현관이 모른다고 할 때만 근거를 처음부터 다시 읽어 견주고 같은 본문을 다시 싣는다. 현관이 거절했거나 세대가 바뀐 후보는 다시 내지 않는다: 새 작업을 맡긴다.
- **제목과 본문은 가리지 않고 거절한다.** 한 글자만 바꿔도 지문이 달라져 두 영수증을 쓸 수 없다.
- **파일의 내용은 여기서 비밀 검사를 하지 않는다.** 기준에 있던 줄을 가르려면 기준의 파일이 필요하다. 작성 역할의 검증(`src/author/verify.ts`)과 리뷰 역할(`src/reviewer/outgoing.ts`)이 그것을 쥐고 보고, 봇이 올리기 전에 한 번 더 본다.

## 이을 때 할 일

1. **작업을 읽는 포트(`work`).** 부탁은 배정이 저장한 글, 두 결과는 `releaseResult`를 지난 것이다. 작성 결과는 확정과 정리를 마친 뒤에만 준다. 리뷰 결과는 장부가 그 작성 실행에 묶은 `pr_review` 실행의 것만 준다.
2. **후보 조회(`candidates.ts`).** 지금은 보관소의 묶음을 내주지 않아 봇이 바이트를 받지 못한다. 게시 줄의 지문으로 작성 실행을 찾아 `ArtifactStore.read`로 읽는 갈래가 먼저 있어야 한다.
3. **묶음의 보관.** 봇이 바이트를 다 받기 전에 입력이 끝나면 정리가 묶음을 지운다. 확정 전인 게시 줄이 있는 실행의 묶음은 남겨야 한다.
4. **처리기 표와 본체의 도구.** 처리기 표에 이 도구를 더하고, 본체에 도구의 꼴과 거절 이름의 뜻을 적는다. 위 셋이 끝나고 봇이 게시 후보를 처리할 수 있을 때 마지막으로 켠다.
