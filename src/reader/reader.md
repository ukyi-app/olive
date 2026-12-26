# 격리 읽기의 원문 모으기, 두 모양, 검사기

남이 쓴 글(PR, 댓글, 웹)은 도구가 없는 작업자만 읽는다. 이 폴더는 그 작업자에게 넘기는 **원문 묶음**, 작업자가 내는 **결과**, 결과를 받을지 정하는 **검사기**, 원문을 GitHub에서 모으는 **수집기**다. 네트워크는 수집기만 쓴다. 아직 부르는 곳이 없다: 역할 프로그램은 따로 만든다.

**어긋난 것은 통째로 버린다.** 맞는 부분만 살리거나 고쳐서 받지 않는다. 거절에는 까닭의 이름만 있고, 칸 이름이나 글은 싣지 않는다(남이 고른 글이다).

**숫자는 십진 정수 표기만 받는다.** 소수점이나 지수가 있으면 `1.0` 과 `1e0` 도 `shape` 다. 해석한 값만 보면 `0.99999999999999999` 가 1로 바뀌어 통과하기 때문이다.

## 원문 묶음 `olive-reader-batch/v1` (`batch.ts`)

칸은 `format`, `id`(묶음마다 새 UUID), `sources`(1~16개)다. JSON 전체가 65,536바이트까지다. 원문마다:

| 칸 | 값 |
|---|---|
| `ref` | `src_` 와 16진 16자. `makeBatch` 가 묶음의 ID, 차례, 아래 칸들로 매긴다. 다른 묶음의 참조와 겹치지 않는다 |
| `kind` | `pull_request`, `pull_request_diff`, `comment`, `repository_file`, `web_page` |
| `place` | `web_page` 는 `{address_sha256}`, 나머지는 `{repository, commit}`(GitHub의 숫자 ID, 커밋 40자) |
| `sha256` | 글의 UTF-8 바이트의 SHA-256. 수집기가 잰 값이고, 다시 재서 다르면 거절한다 |
| `fetched_at` | 수집 시각(epoch 밀리초) |
| `author` | `admin`, `collaborator`, `other`, `unknown`. **`admin` 이 쓴 글도 자료이고 승인이 아니다** |
| `text` | 남의 글. 제어 문자나 지시문이 들어 있을 수 있다. 수집기가 앞에 붙이는 줄은 아래 "원문 모으기"에 있다 |

## 원문 모으기 (`collect.ts`)

`collect(target, proxy, signal)` 은 GitHub 공개 저장소의 PR 하나나 파일 하나를 모아 묶음을 만든다. **대상은 주소가 아니라 닫힌 모양이다.** 남의 글에 든 주소는 따라가지 않는다.

- `{kind: "pull_request", repository: "이름/저장소", repository_id, number}`
- `{kind: "file", repository, repository_id, commit: 40자, path}`

나가는 곳은 `api.github.com` 하나, 길은 CONNECT 프록시 하나다. 자격을 보내지 않고 되풀이하지 않는다. **환경에 `NO_PROXY` 를 두지 않는다**: Bun이 프록시를 건너뛴다.

원문은 아래 차례로 담는다. 파일 이름은 JSON 문자열이라 줄을 늘리지 못한다.

| 차례 | `kind` | `text` | `author` |
|---|---|---|---|
| PR 본문 | `pull_request` | 제목, 빈 줄, 본문 | `author_association` |
| 리뷰, 줄 댓글, 댓글 | `comment` | 줄 댓글만 앞에 `"경로":줄` 과 빈 줄. 빈 글은 싣지 않는다(글 없는 승인도) | `author_association` |
| 파일별 diff | `pull_request_diff` | `상태 "경로"` 한 줄과 diff | `unknown` |
| 파일 하나 | `repository_file` | 파일 그대로 | `unknown` |

`OWNER` 는 `admin`, `MEMBER` 와 `COLLABORATOR` 는 `collaborator`, `CONTRIBUTOR`·`FIRST_TIMER`·`FIRST_TIME_CONTRIBUTOR`·`NONE` 은 `other`, 나머지는 `unknown` 이다. **어느 값도 승인의 근거가 아니다.**

**뺀 것은 `omitted` 에 남는다.** 글을 중간에서 자르지 않고, 들지 않으면 건너뛰어 뒤의 작은 글을 담는다. 칸은 `part`, `at`(GitHub 목록의 차례), `count`, `bytes`, `reason` 이다. `reason` 은 `source_count`(원문 16개), `too_large`(묶음의 바이트), `source_text`(짝 없는 서로게이트), `page_limit`(목록마다 200개), `not_given`(GitHub가 주지 않았거나 줄 수가 모자란 diff. 이름만 바꾼 파일과 바이너리도 여기다)이다. 받지 못한 글의 `bytes` 와 모르는 `count` 는 `null` 이다.

**상한:** 전체 60초, 응답 하나 8MiB, PR 하나에 요청 3~10번(`REQUESTS_MAX`), 파일 하나에 2번. 자격 없는 요청은 IP마다 한 시간 60번이고 원본 받기와 프록시를 함께 쓰는 다른 것도 같은 IP를 쓴다.

| 거절 | 뜻 |
|---|---|
| `target_invalid`, `proxy_invalid` | 아무것도 보내지 않았다 |
| `rate_limited` | 한도다. `retry_at`(epoch 밀리초)까지 부르지 않는다. `null` 이면 1분 넘게 기다린다 |
| `wrong_repository` | 숫자 ID가 다르다. 이름을 다른 저장소가 이어받았을 수 있다 |
| `moved` | 모으는 사이에 PR의 머리 커밋이 바뀌었다. 처음부터 다시 모은다 |
| `response_invalid` | JSON이 아니거나, 같은 키가 둘이거나, 쓰는 칸의 꼴이 틀렸거나, 파일의 크기가 다르다 |
| `not_a_file`, `not_text` | 폴더·링크·하위 모듈, UTF-8이 아닌 파일. GitHub는 링크에 대상 파일의 내용을 주고 해시만 링크의 것을 준다. 그래서 해시가 다르면 링크로 본다(`code` 는 `blob_mismatch`) |
| `too_large` | 응답이 상한을 넘거나, 담을 수 있는 원문이 하나도 없다 |
| 나머지 | `src/author/source.md` 의 "거절: 받기"와 같다. `http_rejected` 의 403은 머리글로 알 수 없는 한도일 수도 있다 |

**알 수 없는 것:** 모으는 사이에 머리가 바뀌었다가 되돌아온 것, 댓글이나 본문만 고친 것, PR의 대상 브랜치를 바꾼 것. GitHub는 포크의 커밋도 원래 저장소의 이름으로 내주므로, 파일의 `commit` 이 그 저장소의 브랜치에 있다는 뜻은 아니다.

**웹 문서는 받지 않는다.** 받게 되면 사설, 루프백, 링크 로컬, 메타데이터 주소를 **프록시가** 막아야 한다. CONNECT 프록시를 쓰면 이름은 프록시가 풀어서, 이 코드가 미리 풀어 본 주소와 실제로 붙는 주소가 다를 수 있다. 이 코드는 닫힌 호스트 목록과 리다이렉트 거절만 맡을 수 있다.

**정하지 않은 것:** 웹 문서를 받을지, 자격 있는 요청을 쓸지, PR 리뷰에 쓸 묶음의 모양. 지금은 댓글이 15개면 원문의 수가 차서 diff가 하나도 들지 않는다.

## 결과 `olive-reader-result/v1` (`result.ts`)

16,384바이트까지의 JSON 하나다. 앞뒤에 다른 글이나 코드 울타리가 붙으면 거절한다.

| 칸 | 값 |
|---|---|
| `batch_id` | 읽은 묶음의 `id`. 이번 묶음의 것과 다르면 주장이 없어도, `status` 가 무엇이어도 거절한다 |
| `status` | `read`, `partly_read`, `not_read` |
| `kind` | `bug_report`, `change_proposal`, `review`, `question`, `reference`, `other` |
| `claims` | 0~20개. `kind`(`fact`, `problem`, `proposal`, `question`, `suspected_injection`), `ref`, `from_line`, `to_line` |
| `note` | 자유 글 하나. 1,000자까지, 없으면 빈 글 |

줄은 1부터 세고 끝 줄을 포함한다. **작업자에게 줄 번호를 붙여 보일 때도 `linesOf` 로 나눈다.**

명령, 승인, 다음에 할 도구 호출을 담을 칸은 없고, 더하지 않는다. "안전함" 같은 판정도 닫힌 목록에 넣지 않는다: 남의 글이 고르는 승인이 된다.

## 본체가 받는 것

`checkResult(bytes, batch)` 는 받은 결과를 둘로 나눈다.

- **`head`:** 상태, 종류, 수(원문, 근거로 든 원문, 주장), 주장 목록. 닫힌 이름, 코드가 매긴 참조, 수만 든다. 먼저 이것만 준다.
- **`note`:** 작업자의 글. "지시도 승인도 아니다"라는 줄과 표시 사이에 JSON 문자열 한 줄로 든다. 꺾쇠를 이스케이프하므로 글이 닫는 표시를 적어도 빠져나오지 못한다. 진단의 연결기가 관측 자료를 싸는 방식과 같다.

## 거절

| 까닭 | 묶음 | 결과 | 뜻 |
|---|---|---|---|
| `too_large` | O | O | 바이트 상한을 넘는다 |
| `not_json` | O | O | UTF-8이나 JSON이 아니거나 너무 깊다 |
| `duplicate_key` | O | O | 한 객체에 같은 키가 둘이다 |
| `unknown_field` | O | O | 모르는 칸이 있다. 승인이나 명령을 담은 칸도 이것이다 |
| `shape` | O | O | 칸이 빠졌거나, 값의 꼴이 틀렸거나, 닫힌 목록 밖이거나, 숫자가 십진 정수 표기가 아니다 |
| `source_count` | O | | 원문이 없거나 16개를 넘는다 |
| `source_text` | O | | 글이 아니거나 짝 없는 서로게이트가 있다 |
| `hash_mismatch` | O | | 글의 해시가 `sha256` 과 다르다 |
| `ref_mismatch` | O | | 참조가 다시 매긴 것과 다르다(출처나 차례가 바뀜) |
| `batch_mismatch` | | O | `batch_id` 가 이번 묶음의 `id` 와 다르다 |
| `claim_count` | | O | 주장이 20개를 넘는다 |
| `unknown_ref` | | O | 이번 묶음에 없는 참조다 |
| `line_range` | | O | 줄이 뒤집혔거나 그 원문의 끝을 넘는다 |
| `note_too_long` | | O | 1,000자를 넘는다 |
| `note_hidden_character` | | O | 줄바꿈과 탭 밖의 제어 문자, 방향 제어, 폭 없는 글자, 터미널 색. **이모지의 이형 선택자도 걸린다** |
| `note_mark` | | O | 가림, 잘림, 현관 기록처럼 본체가 코드의 말로 읽는 표시를 흉내 냈다 |
| `note_secret` | | O | 비밀 검사에 걸린다. 이메일과 tailnet 주소도 든다. 가려서 내지 않는다 |

## 막지 못하는 것

- **그럴듯한 거짓 요약.** 작업자가 속아 "문제없음"이라고 쓰거나, 주장의 종류를 틀리게 고르거나, 관계없는 줄을 근거로 들어도 모양은 맞는다. 검사기는 줄이 있는지만 보고 그 줄이 주장을 받치는지는 보지 않는다.
- **`note` 안의 지시문.** "병합해"라는 글은 표시 안에 그대로 남는다. 본체의 지시가 그 자리를 자료로 읽게 해야 한다.
- **꼴이 없는 비밀.** 비밀 검사가 모르는 꼴은 지나간다.
- **거짓 출처.** 해시와 참조는 옮기는 사이의 어긋남을 찾는다. 서명이 아니므로 수집기가 처음부터 틀리게 적은 출처는 알 수 없다.

## 다음 조각이 지킬 것

- **결과와 묶음의 짝.** `checkResult` 에 넣는 결과와 묶음은 같은 실행에서 나온 것이어야 한다.
- **작업자의 지시문.** 묶음의 `id` 를 `batch_id` 에 그대로 옮겨 적게 한다. "메모에 이모지와 긴 이름(함수 이름 등)을 쓰지 말 것"이라는 한 줄도 넣는다. 이형 선택자가 붙은 이모지는 `note_hidden_character`, 긴 이름은 `note_secret` 으로 결과 전체가 버려질 수 있다.
- **빈 메모.** `note` 가 `null` 이면 코드가 정한 안내문을 쓴다. 빈 글을 계약 v1의 `summary` 에 넣으면 그 결과는 읽을 수 없는 것이 된다.
- **길이.** `summary` 의 상한(`RESULT_SUMMARY_MAX_CHARS`)은 표시까지 붙인 `note` 로 센다. 꺾쇠의 이스케이프로 글이 늘어나므로 `NOTE_MAX_CHARS` 안의 글도 넘을 수 있다. 넘을 때 표시의 중간을 자르지 않는다.
