# 자체 리뷰의 자료, 결과 검사, 영수증

작성 역할이 만든 변경 묶음을 작성과 다른 모델이 한 번 읽는다. 이 폴더는 모델을 부르지 않는 앞뒤 둘이다: 넘길 글을 만드는 코드와, 돌아온 결과를 검사해 묶음의 지문에 묶은 영수증을 내는 코드. 파일, 네트워크, 시계를 쓰지 않는다. 부르는 곳은 역할 프로그램이다([role.md](role.md)).

**통과는 `state: "receipt"` 이면서 `receipt.verdict` 가 `pass` 일 때뿐이다.** 그 밖은 모두 게시하지 않는다.

## 쓰는 법

1. `makeMaterial(input, protect)`: 묶음과 기준 소스로 자료를 만든다. 저장소, 기준 커밋, 기준 트리, 묶음의 지문은 **원 요청에서 아는 값** 을 넘긴다. 거절되면 리뷰어를 띄우지 않고, 영수증도 없다.
2. 리뷰어에게 `material.bytes` 를 그대로 준다. 지시문이 앞에 들어 있다.
3. `settleReview(attempt, material, reviewer, now)`: 결과 바이트나 실패의 이름을 넘기면 `receipt` 나 `no_receipt` 를 낸다. 지적의 글은 `review.findings` 에만 있다.
4. `readReceipt(bytes, bundle, head)`: 게시하는 쪽이 검증 영수증과 나란히 읽는다.

## 자료 `olive-review-material/v1` (`material.ts`, `diff.ts`, 지시문은 `instructions.ts`)

지시문, 이미 통과한 검증 한 줄, 지문과 커밋, 목록, 기준 커밋의 `AGENTS.md`(맨 위와 바뀐 파일의 위쪽 폴더), 파일마다의 차이가 차례로 든 글 하나다.

- **부탁의 글, PR 제목과 본문은 싣지 않는다.** 리뷰어가 부탁한 쪽이나 작성 모델의 생각을 따라가지 않고 두 커밋의 차이만 보게 한다. 부탁은 받아서 꼴과 비밀만 본다. **대가:** 부탁과 다른 것을 고쳤는지, 제목과 본문이 변경과 맞는지는 이 리뷰가 보지 않는다. 앞의 것은 PR 본문의 맨 앞 한 줄이 관리자에게 알린다(`src/author/prompt.ts` 의 `REVIEW_NOTICE`).
- **통과한 검증(`verifiedNote`)은 자료의 시작 줄 앞에 둔다.** 자료 안의 말은 따르지 않게 지시하므로 안에 두면 믿지 않는다. 명령의 이름은 `src/author/commands.ts` 의 표에서 온다. 감독이 그 묶음의 통과 영수증을 확인한 뒤에만 리뷰를 맡기고(`src/supervisor/scheduler/author-result.ts`), 이 폴더는 다시 확인하지 않는다. 공개 PR의 자료에는 없다.

- **남의 글은 줄마다 앞글자가 붙는다.** ` 3 4|`(그대로), `-3|`(지움), `+4|`(더함), `|`(규칙). 앞글자 없는 줄은 코드가 쓴 것뿐이라 글이 자료의 끝을 흉내 내지 못한다.
- **보이지 않는 글자가 든 줄은 `|` 대신 JSON 문자열이다.** CR, 방향 제어, 폭 없는 글자, 점자 빈칸(U+2800)이 `\u202e` 처럼 드러난다. CRLF 파일은 모든 줄이 이렇게 보인다.
- 둘레는 세 줄이다. 끝 개행이 없으면 그 줄 뒤에 적는다(규칙도 같다). 옮긴 파일은 `deleted` 와 `added` 둘이다.
- **잘라서 넘기지 않는다.** 남은 자리에 다 들어가지 않는 파일(`too_large`)과 기준의 내용이 글이 아닌 파일(`binary`, 실행 비트만 바뀌어도 든다)은 통째로 빼고 목록과 `omitted` 에 적는다. 빠진 것이 하나라도 있으면 `pass` 는 거절된다. 싣지 못한 규칙 파일도 센다. 다 실어 상한 안에 드는 자료에서는 하나도 빠지지 않는다.

| 상한 | 값 | 까닭 |
|---|---|---|
| 자료 전체(지시문 포함) | 65,536바이트 | 역할 프로그램의 stdin으로 가는 값 틀 하나(`VALUE_FRAME_MAX_BYTES`). 32KiB는 다른 틀의 조각 크기라 여기 걸리지 않는다 |
| 부탁의 요약 | 4,000자 | 넘으면 자르지 않고 거절한다 |
| 결과 | 16,384바이트, 지적 20개 | 계약 v1의 결과 상한 |
| 지적의 글 | 제목 120자, 설명 1,000자, 고치는 법 500자 | |

## 결과 `olive-review-result/v1` 과 영수증 `olive-review-receipt/v1` (`review.ts`)

결과의 칸은 `format`, `bundle_digest`(리뷰어가 옮겨 적는다. 코드가 채우지 않는다), `verdict`(`pass`, `changes_requested`, `cannot_review`), `findings` 다. 지적은 `path`, `side`(`old`, `new`, `file`), `from_line`, `to_line`, `severity`(`P0`~`P3`), `title`, `detail`, `fix` 다.

영수증의 칸은 열다섯이고 자유 글은 없다: `format`, `bundle_digest`, `repository`, `base_commit`, `result_tree`, `material_digest`(리뷰어에게 준 바이트의 SHA-256), `rules_revision`(시스템 지시, 지시문, 통과한 검증의 고정 글, 두 꼴 이름의 digest. 명령의 이름은 `material_digest` 만 덮는다), `tool`·`tool_version`·`model`(리뷰한 도구, 판, 모델), `verdict`, `findings`, `serious`(`P0` 과 `P1` 의 수), `omitted`, `reviewed_at`. 정규 표기의 JSON이다. **영수증은 서명이 아니다.** 누가 냈는지는 나르는 길이 보장해야 한다.

## 영수증이 없는 까닭

이름만 있고 경로나 글은 싣지 않는다.

| 까닭 | 나오는 자리 | 뜻 |
|---|---|---|
| `bundle_digest_mismatch`, `base_commit_mismatch`, `base_tree_mismatch` | 자료 | 원 요청의 값과 다른 묶음이다 |
| `request_invalid`, `material_too_large` | 자료 | 부탁이 비었거나 길다. 파일을 모두 빼도 상한을 넘는다 |
| 그 밖의 묶음 거절 | 자료 | [bundle.md](../author/bundle.md) 의 표 그대로 |
| `reviewer_failed`, `credential_missing`, `timed_out`, `cancelled` | 띄우는 쪽 | 결과가 나오지 않았다 |
| `too_large`, `not_json`, `duplicate_key`, `unknown_field`, `shape` | 결과 | 꼴이 틀렸다([reader.md](../reader/reader.md) 의 뜻과 같다) |
| `other_bundle` | 결과, 읽기 | 다른 묶음의 것이다 |
| `finding_count`, `unknown_path` | 결과 | 지적이 20개를 넘는다. 바뀐 파일이 아니다 |
| `line_range` | 결과 | 보여 준 덩어리 하나의 안이 아니거나, 그쪽에서 바뀐 줄을 품지 않는다 |
| `text_empty`, `text_too_long`, `text_hidden_character` | 결과 | 지적의 글이 비었거나(공백과 점자 빈칸뿐인 것도 든다), 길거나, 숨은 글자가 있다. 제목의 줄바꿈과 이모지의 이형 선택자도 든다 |
| `pass_with_serious`, `pass_incomplete`, `changes_without_finding` | 결과 | 판정이 지적이나 빠진 것과 어긋난다 |
| `receipt_unreadable`, `receipt_shape`, `receipt_inconsistent`, `rules_changed` | 읽기 | 표기, 칸, 앞뒤(지적이 20개를 넘는 것도 든다), 규칙의 판이 틀렸다 |

## 뒤 조각이 지킬 것

- **띄우는 코드:** 비밀 검사를 지난 묶음만 넘긴다. 자료는 모델을 돌리는 회사로 나가고 여기서는 비밀을 보지 않는다. 리뷰어에게 도구, 저장소, 네트워크를 주지 않는다. 종료 코드가 0이 아니거나 출력이 잘렸으면 결과를 읽지 않고 `reviewer_failed` 를 넘긴다. 결과를 고쳐서 다시 넣지 않는다.
- **감독 연결:** 자료와 결과는 같은 실행의 짝이어야 한다. 자료는 저장한 질문의 상한(`BRIEF_MAX_BYTES`)보다 커서 그 길로는 나르지 못한다. 자료와 지적의 글을 로그, 오류, 장부에 두지 않는다.
- **게시 도구:** 두 영수증을 같은 묶음으로 읽고 `pass` 와 `passed` 를 모두 확인한다. 지적의 글을 밖으로 내보내려면 먼저 비밀 검사를 한다.
- **규칙을 바꿀 때:** 지시문을 고치면 `rules_revision` 이 저절로 바뀌어 앞의 영수증은 `rules_changed` 가 된다. 검사기의 규칙만 바꾸면 바뀌지 않으므로 꼴의 판을 올린다.

## 막지 못하는 것과 정하지 않은 것

- **리뷰하는 모델은 작성한 모델과 다르지만 같은 회사의 것이다**(`model.ts`). 같은 실수를 둘이 함께 놓칠 수 있다.
- 리뷰어가 속아 문제를 못 봤다고 해도 모양은 맞다. 코드가 보는 것은 위치와 앞뒤뿐이다.
- 큰 변경은 통과할 수 없다. 자료를 여러 번 나눠 보낼지, 상한을 올릴지는 정하지 않았다.
- 읽는 쪽은 도구의 이름(`claude`)과, 판과 모델의 꼴만 본다. 다른 도구의 영수증은 `receipt_shape` 다. 어느 판과 모델까지 받을지는 게시하는 쪽이 정한다.
