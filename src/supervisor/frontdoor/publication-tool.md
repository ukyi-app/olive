# 게시 도구: 변경의 PR 후보와 공개 PR 리뷰의 후보 내기

끝난 작업 하나를 현관(homelab-bot)에 게시 후보로 내도 되는지 정하고, 되면 한 번만 낸다. 도구는 `request_publication` 하나이고 작업이 무엇이냐로 갈린다.

| 작업 | 후보의 `kind` | 내용 | 내도 되는지와 내용을 정하는 곳 |
|---|---|---|---|
| 작성(`code_author`) | `pull_request` | 변경 묶음 | `publication-judge.ts` |
| 공개 PR 리뷰(`pr_review`, 목적 `PULL_PURPOSE`) | `pull_request_review` | PR 리뷰 내용 v1 | `pull-review-content.ts` |

처리기는 `publication-tool.ts`, 낸 후보의 바이트를 현관에 내주는 곳은 `candidates.ts`다. **둘 다 기본은 꺼짐이다.** 도구는 작성과 자체 리뷰가 모두 켜졌거나 공개 PR 리뷰가 켜진 감독에만 있고, 본체는 인자가 `publish`이거나 `pull-review`일 때만 부른다. 켜는 차례는 맨 아래에 있다. 자체 리뷰의 작업은 어느 쪽도 아니어서 `not_found`다.

아래에서 따로 적지 않은 규칙(한 번만 내기, 모름, 다시 부르기, 기다리는 시간)은 두 후보가 같다.

## 변경을 내는 조건

모두 맞을 때만 낸다. 하나라도 어긋나거나 읽지 못하면 장부에 쓰지 않고 싣지 않는다. 쓰기와 송신이 0번이라는 약속은 이 근거를 보는 데까지다: 내기 시작한 뒤의 거절과 `unknown`은 후보가 이미 적혔거나 나갔을 수 있다.

1. 작업을 맡긴 입력이 지금 처리 중인 입력이고 아직 열려 있다. 같은 세션의 다른 입력을 잊었으면 닫힌 것이고, 잊었는지 읽지 못하면 `unknown`이다.
2. 저장소가 `src/author/request.ts`의 `TARGETS`에 있다. 저장소는 배정 때 저장한 부탁에서 읽는다.
3. 보관한 묶음의 바이트에서 다시 센 지문을 검증 영수증이 가리키고, 그 끝이 `passed`다.
4. 묶음의 기준 커밋과 트리가 배정 때의 것과 같다.
5. 늘 거절하는 보호 경로를 하나도 건드리지 않는다. 확인 카드로 물을 보호 경로는 감독의 `OLIVE_CARD_PATHS`와 그 부탁의 `card_paths`가 모두 켜졌을 때만 지난다.
6. 리뷰 영수증이 같은 묶음을 가리키고, 판정이 `pass`이고, 결과에 적힌 지적의 수가 영수증과 같고, 이 감독이 아는 리뷰어가 냈다.
7. PR 제목, 본문, 새 파일 이름이 비밀 검사(`src/secret-scan/scan.ts`)를, 제목, 본문, 바뀐 파일 이름 전부가 공개 검사(`public-check.ts`)를 지난다.

1은 판정을 마친 뒤, 장부에 적은 뒤, 봉투를 봉하기 직전에 다시 본다. 장부에 적는 동안 만료되면 게시 줄은 남고 현관에는 가지 않는다.

3과 4는 본체에 `changed`라고 답하는 판정(`src/supervisor/scheduler/author-result.ts`)을 그대로 부른다. 6의 지적의 수는 본체에 리뷰의 판정을 주는 쪽(`src/supervisor/scheduler/review-result.ts`)과 같은 함수(`src/reviewer/result.ts`의 `severitiesIn`)로 견준다.

## 변경 후보의 바이트

**보관한 변경 묶음 그대로다.** 모양은 `src/author/bundle.md`(`olive-change-bundle/v1`)에 있다. PR 제목과 본문은 묶음의 머리에 이미 들어 있고 두 영수증이 가리키는 지문도 그것까지 센 값이다. 따로 싸면 봇이 받는 지문과 영수증의 지문이 달라진다. 그래서 자체 리뷰가 부탁과 견주지 않는다고 관리자에게 알리는 한 줄(`src/author/prompt.ts`의 `REVIEW_NOTICE`)도 여기서 덧붙이지 않고, 작성 역할이 묶음을 지을 때 본문의 맨 앞에 넣는다. 리뷰를 통과하지 않은 묶음은 나가지 않으므로 그 줄은 리뷰를 거친 PR에만 보인다.

계약 v2의 `publication_candidate`에 싣는 칸은 이렇다. 계약에 더한 칸은 없다.

| 칸 | 값 |
|---|---|
| `kind` | `pull_request` |
| `candidate_digest` | 묶음 바이트의 SHA-256 |
| `run_id` | 작성 실행의 ID |
| `input_job_id` | 작업을 맡긴 입력 |

상한은 계약의 `CANDIDATE_MAX_BYTES`이고 `readBundle`이 본다.

## PR 리뷰 후보

**판정이 나온 리뷰(`pull_review.state`가 `reviewed`)만 낸다.** `cannot_review`도 판정이라 낸다. 실패했거나 막혔거나 어긋난 결과는 `not_reviewed`다. 작업을 맡긴 입력이 지금 처리 중이고 열려 있어야 하는 것은 변경과 같다.

**모델이 고르거나 쓴 값은 본체에서 오지 않는다.** 인자는 작업의 참조뿐이고, 아래 값은 모두 감독이 장부와 보관소에서 읽는다.

| 칸 | 값이 오는 곳 |
|---|---|
| 봉투의 `run_id` | 그 부탁에 이은 리뷰 실행 |
| 봉투의 `input_job_id` | 리뷰를 맡긴 입력, 곧 관리자가 PR을 적은 그 말. 다른 입력이면 현관이 거절한다 |
| 봉투의 `candidate_digest` | 아래 내용의 SHA-256 |
| `repository`, `repository_id`, `number`, `head_commit` | 접수 때 저장한 부탁(현관이 고정해 준 값) |
| `verdict`, `counts`, `omitted` | 보관한 결과(`src/reviewer/pull-result.ts`의 `readPullResult`) |
| `findings` | 보관한 결과의 지적. 비밀 검사(`releaseResult`)를 지난 글 그대로다 |
| `left_out` | 역할이 싣지 못한 수(`findings_left_out`)와 여기서 뺀 수의 합 |

- **현관이 받지 못할 지적은 빼고 `left_out`에 더한다.** 경로에 제어 문자나 보이지 않는 글자가 있거나 제목에 탭이 있는 지적이다. 현관은 하나만 틀려도 리뷰 전체를 거절한다. `counts`는 그대로라 뺀 것이 P1이어도 수에는 남는다.
- **내용을 따로 보관하지 않는다.** 낼 때와 현관이 물을 때 같은 결과와 부탁에서 다시 짓고, 지문이 낸 것과 같을 때만 준다. **함정:** 짓는 법을 바꾸면 앞서 낸 후보의 지문과 달라져 `unavailable`이 된다.
- **보관한 결과, 저장한 부탁, 세션의 기한 가운데 가장 이른 것이 지나면 더 주지 않는다.** 셋이 있어야 같은 내용을 다시 짓는다. 저장한 부탁은 같은 세션의 입력 가운데 가장 이른 만료를 따르므로, 맡긴 입력보다 먼저 끝날 수 있다.
- **같은 지문을 다시 지을 수 없으면 까닭을 가르지 않고 `unavailable`이다.** 만료, 지워짐, 결과나 부탁의 손상, 지문이 다름이 모두 같다. 만료를 적은 머리까지 손상될 수 있어 가를 근거가 없고, 다시 물어도 같은 답이다. 현관은 `not_posted`로 확정하고 달지 못했다고 바로 알린다. 답하지 않는 것은 읽기 자체가 실패했을 때뿐이다: 입출력 오류나 장부를 읽지 못한 것이다.
- **변경 묶음의 손상은 규칙이 다르다.** 보관소가 손상된 묶음을 지운 뒤에 `unavailable`이고, 지우지 못하면 답하지 않는다. 리뷰의 결과와 부탁은 본체의 답과 정리도 읽는 기록이라 묻기가 지우지 않는다.
- **같은 내용을 낸 게시 줄이 둘이면 하나를 줄 수 없거나 읽지 못해도 다른 하나의 것으로 준다.** 줄 수 있는 것이 끝까지 없고 읽지 못한 것이 있을 때만 답하지 않는다. 두 후보가 같다.
- **공개해도 되는 글인지와 무엇으로 다는지는 현관이 정한다.** 후보에는 승인, 수정 요청, 병합을 적는 칸이 없다.

## 바이트를 내주는 조건

현관은 받은 `candidate_digest`로 묻는다(`candidate_fetch`). 게시 줄의 실행을 찾아 그 후보의 바이트를 32KiB씩 준다. 표는 변경 묶음의 것이고, PR 리뷰는 만료와 보관 기한 두 줄 대신 **위 세 기한 가운데 가장 이른 것이 지나거나(정각부터) 결과나 부탁이 손상되면 `unavailable`** 하나다. 조각을 읽은 뒤와 답을 봉하기 직전에 다시 보는 것은 같다.

| 지금 상태 | 답 |
|---|---|
| 현관에 낸 `publication_candidate`이고, 게시 줄에서 다시 지은 본문(종류, 작업, 실행, 맡긴 입력, 내용, 두 세대)의 지문이 낸 것과 같고, 아직 확정 전 | 조각 |
| 위와 같고 맡긴 입력이 **만료됨** | 조각. 만료는 원문을 두는 시간이 끝난 것이지 관리자가 거둔 것이 아니다. 여기서 보는 것은 송신 전에 장부에 등록한 후보인지까지이고, 실제로 송신됐는지는 가르지 않는다 |
| 묶음을 보관한 지 `ARTIFACT_RETENTION_MS`가 됨(정각부터) | `unavailable`. 주기 정리가 아직 지우지 않았어도 같다. 조각을 읽은 뒤와 답을 봉하기 직전에 다시 본다 |
| 맡긴 입력을 **취소하거나 잊음** | `unavailable`. 관리자가 거둔 일이다 |
| 같은 세션의 **다른 입력을 잊음** | `unavailable`. 잊은 말이 옮겨져 있을 수 있고, 있는지는 바이트를 보고 알 수 없다. 다른 입력의 만료나 취소는 변경 묶음을 막지 않는다 |
| 게시가 확정됨(`posted`, `not_posted`) | `unavailable`. 더 쓸 곳이 없다 |
| 정지 세대나 실행 세대가 바뀜 | `unavailable`. 옛 후보는 다시 내지도 않는다 |
| 지문만 같고 낸 적이 없거나 다른 작업, 실행, 입력의 것, 묶음이 지워짐 | `unavailable` |
| **접수가 닫혀 있음**, 장부나 시각을 읽지 못함, 보관소나 같은 세션의 잊음을 읽지 못했고 같은 내용을 줄 다른 게시 줄이 없음 | 답하지 않는다. 현관은 같은 묻기를 다시 낸다 |

접수가 닫힌 것을 `unavailable`로 답하지 않는 까닭: 재시작하는 동안에도 잠깐 닫힌다. 그때 확정된 "줄 수 없음"을 주면 현관이 `not_posted`로 끝내고, 그 실행은 다시 올릴 수 없다.

## 묶음의 보관

- **확정 전인 게시 줄이 있는 실행의 묶음은 맡긴 입력이 만료돼도 남는다.** 원문 만료와 게시 확정이 모두 충족되면 다음 정리가 지운다(`src/supervisor/runtime/store-sweeps.md`). 취소와 잊기, 아래의 자체 기한은 별도다.
- **취소하거나 잊은 입력의 묶음은 확정 전이라도 지운다.** 내주지 않을 바이트이고, 잊기는 그 글에서 나온 것을 지우라는 뜻이다. 같은 세션의 다른 입력을 잊어도 같다: 그 세션에서 맡겨 아직 올라가지 않은 변경은 잊은 말과 상관없어도 버려진다.
- **현관이 이미 다 받은 바이트는 거두지 못한다.** 현관은 이웃 입력의 잊음을 모르므로, 받은 뒤의 그 시도에서는 PR이 올라갈 수 있다.
- **가장 오래 남는 시간은 보관한 때부터 `ARTIFACT_RETENTION_MS`다**(`src/supervisor/scheduler/artifact-store.ts`). 확정되지 않은 후보도 이 기한에는 지워지고, 그 뒤의 묻기는 `unavailable`이다.

## 도구

인자는 `{ "ref": "<start_worker가 준 참조>" }` 하나다. 다른 칸은 이름이 무엇이든 `unknown_field`다: 승인이나 영수증, PR의 번호나 리뷰의 글을 받으면 모델의 말이 근거가 된다.

| 답 | 뜻 |
|---|---|
| `{outcome:"ok", job_id, delivery:"pending"}` | 현관이 받았고 아직 올리지 않았다. 관리자의 확인을 기다리는 것도 이 답이다. 같은 `ref`로 다시 부르면 그 후보의 지금 상태를 답한다 |
| `{outcome:"ok", job_id, delivery:"posted", pr_number}` | PR이 올라갔다. 리뷰면 그 번호의 PR에 달렸다 |
| `{outcome:"refused", reason, field, detail}` | 내지 않는다. 이름은 아래 표 |
| `{outcome:"unknown"}` | 읽지 못했거나, 현관의 답을 모르거나, 올라갔는데 PR 번호를 아직 모르거나, 이 호출에 남은 시간이 모자란다. 같은 `ref`로 다시 부른다 |

| `reason` | 뜻 (`detail`) |
|---|---|
| `context_invalid`, `stopped`, `stop_unknown`, `session_retired`, `not_own_input` | `request_reply`와 같은 이름, 같은 뜻(`reply-tool.ts`의 `admit`) |
| `unknown_field`, `malformed_argument` | 인자의 꼴. `field`에 칸의 이름 |
| `input_closed` | 입력이 취소됐거나 잊혔거나 만료됐다. 같은 세션의 다른 입력을 잊었다 |
| `not_found` | 이 입력이 맡긴 작업이 아니거나, 이 감독이 낼 수 있는 종류가 아니다. 없는 작업과 다른 입력의 작업을 가르지 않는다 |
| `result_not_ready` | 작성 실행이 확정과 정리를 마치지 않았다. PR 리뷰면 결과가 아직 없거나 결과 없이 끝났다 |
| `not_reviewed` | 판정이 나온 PR 리뷰가 아니다(`failed`, `unverified`, `withheld`. 꼴에 맞게 쓸 수 없으면 `content`) |
| `request_unreadable` | 배정 때 저장한 부탁을 읽을 수 없다 |
| `repository_not_allowed` | 고칠 수 있는 저장소가 아니다 |
| `not_changed` | 변경을 내지 않은 실행이다(`no_changes`, `needs_input`, `failed`, `withheld`, 작성 실행이 아니면 `role`) |
| `bundle_lost` | 보관소에 묶음이 없다 |
| `bundle_rejected`, `too_large` | 묶음을 읽을 수 없다(`readBundle`의 까닭), 상한을 넘는다 |
| `protected_path` | 거절하는 보호 경로를 건드린다(걸린 목록의 글자) |
| `other_base` | 기준이 배정 때와 다르다 |
| `verification_rejected` | 검증 영수증이 없거나 이 묶음의 통과가 아니다(`author-result.ts`의 까닭) |
| `review_missing` | 리뷰가 없다. 실행은 있는데 영수증이 없으면 `receipt`, 다른 역할의 결과면 `role` |
| `review_rejected` | 영수증이 이 묶음의 것이 아니거나 옛 규칙의 것이다(`src/reviewer/review.ts`의 까닭), 통과인데 실행이 끝나지 않았다(`outcome`), 결과에 적힌 지적의 수가 없거나 영수증의 수와 다르다(`counts_mismatch`) |
| `cannot_review`, `changes_requested` | 리뷰의 판정. 지적이 0개여도 `pass`가 아니면 통과가 아니다 |
| `reviewer_not_accepted` | 영수증의 도구, 판, 모델이 아는 리뷰어가 아니다 |
| `secret_in_text`, `not_public` | 공개될 글에 비밀로 보이는 값이나 봇이 막을 꼴이 있다(`title`, `body`, `path`) |
| `front_door_refused` | 현관이 올리지 않기로 확정했다 |
| `generation_changed` | 후보를 낸 뒤 정지나 재시작이 있었고 현관은 그 후보를 모른다 |

**같은 `ref`의 앞 부름이 오류나 `unknown`이었으면 올라가지 않았다는 확정은 `front_door_refused` 하나다.** 다른 거절은 이번 부름만 거절한 것이다. 앞 부름이 낸 후보는 이미 적혔거나 나갔을 수 있어, 본체의 지시(`src/body/config.ts`의 `PUBLISH_INSTRUCTION`)는 이때 올리지 못했다고 하지 않고 확인하지 못했다고 말하게 한다. 인자를 받지 못한 것처럼 처리기에 닿기 전의 거절(`src/supervisor/dispatch/tool-calls.md`)도 같다.

거절에는 묶음에서 온 글(제목, 경로, 지문)을 싣지 않는다.

## 정한 것

- **보호 경로는 기본으로 모두 거절한다.** `OLIVE_CARD_PATHS`를 켠 감독은 확인 카드로 물을 것(`src/author/bundle.md` "보호 경로")만 후보로 낸다. 관리자에게 묻고 승인을 받는 것은 봇이다. 카드에는 봇이 다시 계산한 파일 이름이 뜨고, 그동안 이 도구의 답은 `pending`이다: 카드가 떴는지는 답에 없다. 봇의 카드가 꺼져 있으면 봇이 거절해 `front_door_refused`가 된다.
- **보호 경로의 원천은 `src/author/protected-paths.json`이다.** 작성 역할과 리뷰 역할이 쓰는 그 목록이고 `readBundle`이 늘 본다. 저장소마다 더하는 것만 `REPOSITORY_PROTECTED`에 둔다. 봇은 같은 뜻의 목록을 제 코드에 따로 가지므로 표본 둘로 견준다: 공통 목록은 `test/author/fixtures/bot-verdicts.json`(`test/author/paths.test.ts`가 확인 카드로 물을 이름이 모두 봇의 보호 경로인지도 본다), 저장소마다의 것은 `test/supervisor/frontdoor/fixtures/bot-protected.json`이다. 뒤의 것은 `TARGETS`의 저장소마다 봇의 `isProtectedPath(path, 저장소)`를 돌려 얻은 값이다. 저장소를 더하면 표본이 없어 시험이 실패한다. 봇의 목록이 바뀌면 봇의 코드로 다시 얻는다.
- **받아들이는 리뷰어는 `src/reviewer/model.ts`의 도구, 판, 모델 하나다.** 도구 없이 도는지를 그 판과 모델로만 쟀다. 리뷰어 이미지와 감독 이미지가 다르면 게시가 거절된다: 판이나 모델이 다르면 `reviewer_not_accepted`, 도구의 이름이 다르면 `review_rejected`(`receipt_shape`)다. 판이나 모델을 바꿀 때는 둘을 함께 올린다. 검증 명령의 표와 리뷰의 지시문을 바꿀 때도 같다(`commands_changed`, `rules_changed`).
- **같은 입력이 맡긴 작업만 올린다.** 앞선 대화에서 맡긴 변경이 다른 말의 답으로 올라가지 않게 한다. 묶음도 맡긴 입력이 끝나면 보관소에서 지워진다. 그래서 고치기, 리뷰, 올리기가 한 입력 안에서 끝나야 한다.
- **실행마다 후보는 하나다.** 장부의 게시 줄을 작성이나 리뷰 실행의 ID로 찾아, 있으면 새로 만들지 않고 그것을 묻는다. 현관이 모른다고 할 때만 근거를 처음부터 다시 읽어 견주고 같은 본문을 다시 싣는다. 현관이 거절했거나 세대가 바뀐 후보는 다시 내지 않는다: 새 작업을 맡긴다.
- **장부의 확정이 늦게 온 답보다 앞선다.** 현관의 답을 기다린 뒤에는 게시 줄을 다시 읽는다. 기다리는 동안 게시 알림(`publication_changed`)이나 다른 호출이 확정했으면 그것이 답이고, 다시 읽지 못하면 싣지 않는다. 번호 없이 올라갔다고 확정된 뒤에 늦게 온 `pending`은 `pending`이 아니라 `unknown`으로 답한다.
- **올라갔다는 알림만 온 게시는 번호를 묻는다.** 알림에는 PR 번호가 없다. 같은 작업을 `job_lookup`으로 물어 번호를 채우고, 묻지 못해도 다시 싣지 않는다.
- **호출 하나는 `PUBLICATION_HOLD_MS` 안에 답한다.** 현관의 답은 하나마다 `replyWaitMs`까지 기다릴 수 있어, 남은 시간이 그보다 짧으면 묻기도 싣기도 시작하지 않고 `unknown`으로 답한다. 감독이 부름의 메타를 받은 때부터 센다: 인자를 담은 값과 영수증을 기다린 시간(`waitedMs`)도 뺀다. 장부에 후보를 적은 뒤에도 다시 보고, 모자라면 싣지 않고 `unknown`이다. 적힌 후보는 같은 `ref`로 다시 부르면 그대로 이어진다.
- **제목과 본문은 가리지 않고 거절한다.** 한 글자만 바꿔도 지문이 달라져 두 영수증을 쓸 수 없다.
- **파일의 내용은 여기서 비밀 검사를 하지 않는다.** 기준에 있던 줄을 가르려면 기준의 파일이 필요하다. 작성 역할의 검증(`src/author/verify.ts`)과 리뷰 역할(`src/reviewer/outgoing.ts`)이 그것을 쥐고 보고, 봇이 올리기 전에 한 번 더 본다.

## 켜기

도구를 켜는 환경변수는 따로 없다(보호 파일은 README "보호 파일과 확인 카드"). **PR 리뷰의 후보는 공개 PR 리뷰의 스위치가 함께 켠다**(감독의 `OLIVE_PULL_REVIEW_*`, 본체의 인자 `pull-review`). 켜고 끄는 차례는 `src/supervisor/runtime/pull-assign.md`에 있다. 기록 `publication_tool`에 `pullReviews: true`가 있고, `changes`는 변경도 낼 수 있는 감독인지다.

아래는 변경의 것이다. 감독의 스위치는 작성과 자체 리뷰의 것이고, 본체의 스위치는 본체 init의 다섯째 인자다.

| 자리 | 켜는 것 | 꺼져 있으면 |
|---|---|---|
| 감독(`src/supervisor/runtime/boot.ts`) | `OLIVE_AUTHOR_*`, `OLIVE_REVIEW_*`, 활성 진단·작성·리뷰 실행기(리뷰는 대상 `reviewer`) | 처리기가 없어 `unknown_tool` |
| 본체(`src/body/config.ts`의 `BODY_CHANGES`) | 다섯째 인자 `publish`(`author`의 일을 포함한다) | 도구 목록에 이름이 없고, 불러도 연결기가 모르는 도구로 거절한다. 자체 리뷰의 부탁(`start_worker`의 `pr_review`)도 같다 |

1. 봇이 게시 후보를 받아 초안 PR을 만들 수 있는지 본다. 받지 못하는 봇에는 후보를 내도 거절만 돌아온다.
2. 자체 리뷰를 켠다(`src/supervisor/runtime/review-assign.md` "켜기"). 감독의 고정 계정(`OLIVE_ACCOUNT_NAME`)이 없으면 기동 기록에 `session_policy_missing`(`accounts: 0`)과 `review_tools`의 `linked: false`가 남고 이 도구도 만들지 않는다. 접수의 거절 `account_not_allowed`는 그때 나지 않는다(뜻은 그 문서의 거절 표).
3. 감독의 기록 `publication_tool`에 `linked: true`가 있는지 본다. 켜지지 않은 감독은 이 줄을 남기지 않는다.
4. 세션 실행기의 제어를 이 도구를 아는 판으로 올린 뒤에 본체의 다섯째 인자를 `publish`로 바꾼다. 앞 판의 제어는 이름을 몰라 `unknown_tool`로 거절한다. 본체 이미지의 허용 목록(`config/claude/managed-settings.json`)에는 이름이 이미 있고, 목록에 내는 것은 이 인자가 정한다.

**끄기:** 본체의 인자를 먼저 `author`로 돌리고, 감독은 `review-assign.md` "끄기"를 따른다. 이미 낸 변경의 조각은 도구를 꺼도 내준다: 바이트를 내주는 곳은 이 도구가 아니라 작성의 묶음 보관소를 따른다. PR 리뷰의 조각은 PR 리뷰를 끈 감독이 내주지 않으므로, 끄기 전에 이미 낸 리뷰가 `posted`나 `not_posted`로 확정됐는지 현관에서 본다.

**남은 것:** 올라간 결과를 본체가 스스로 알리지 않는다. `pending`으로 끝난 턴 뒤의 PR 번호나 거절은 관리자가 현관에서 본다. 묶음의 제목, 본문, 새 경로에 든 작업·실행·입력 ID는 여기서 거르지 않는다: 봇이 올리기 전에 거른다.
