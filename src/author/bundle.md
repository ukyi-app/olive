# 변경 묶음 `olive-change-bundle/v1`

저장소 하나에서 바뀐 파일과 PR의 제목·본문을 담은 바이트 하나다. 작성 컨테이너가 짓고, 감독과 현관(homelab-bot)이 읽는다. **읽는 쪽은 이 바이트를 믿지 않는다.** 아래 규칙에 하나라도 어긋나면 묶음 전체를 거절하고, 고쳐서 받지 않는다.

코드는 셋이다: `bundle.ts`(짓기, 읽기, 기준과 대조), `paths.ts`(경로 규칙), `git-object.ts`(git의 SHA). 짓는 쪽도 읽는 쪽의 검사 함수를 쓴다.

## 바이트

| 자리 | 길이 | 값 |
|---|---|---|
| 0 | 4 | 머리의 길이 H. 부호 없는 정수, big-endian. 이 네 바이트는 세지 않는다 |
| 4 | H | 머리. UTF-8 JSON, 정규 표기, BOM 없음 |
| 4 + H | 나머지 전부 | `added`와 `modified`인 파일의 내용. `entries`의 차례로, 사이에 아무것도 없이 잇는다 |

- **전체는 1,048,576바이트까지다**(`CANDIDATE_MAX_BYTES`). 넘으면 옮기지 않는다.
- 전체 길이는 `4 + H + size의 합`과 정확히 같다.
- **묶음의 digest** 는 바이트 전체의 SHA-256(소문자 16진)이다. 계약 v2의 `candidate_digest`와 같은 셈이고, 제목과 본문도 여기 묶인다.

**정규 표기:** 객체의 키는 이름의 차례, 빈칸 없음, 문자열은 `JSON.stringify`의 이스케이프, 숫자는 안전 정수다(`src/contract/v1/canonical.ts`). 읽는 쪽은 해석한 값을 다시 적어 받은 바이트와 견준다. 같은 키가 두 번 든 머리도 여기서 걸린다.

## 머리

칸은 정확히 일곱이다. 남거나 모자라면 거절한다.

| 칸 | 값 |
|---|---|
| `format` | `olive-change-bundle/v1` |
| `base_commit` | 기준 커밋. 소문자 16진 40자. **커밋과 트리의 짝은 묶음으로 확인할 수 없다.** 읽는 쪽이 저장소에서 본다 |
| `base_tree` | 기준 커밋의 트리 |
| `result_tree` | 묶음을 얹은 뒤의 트리 |
| `title` | PR 제목. 1~256자, 제어 글자 없음 |
| `body` | PR 본문. 1~16,000자, 제어 글자는 줄바꿈(LF)과 탭만 |
| `entries` | 바뀐 파일 1~256개. **바뀌지 않은 파일은 적지 않는다** |

글자 수는 UTF-16 단위다(JavaScript의 `length`).

항목은 경로의 UTF-8 바이트 차례로 놓고, 같은 경로는 한 번만 적는다. `change`마다 칸이 정해져 있다.

| `change` | 칸 | 뜻 |
|---|---|---|
| `added` | `change`, `path`, `mode`, `blob`, `size` | 기준에 없던 파일. 새 파일의 값 |
| `modified` | 위와 같음 | 내용이 바뀐 파일. mode도 함께 바뀔 수 있다. 새 파일의 값 |
| `mode_changed` | `change`, `path`, `mode`, `blob` | 실행 비트만 바뀐 파일. 새 mode와 그대로인 blob |
| `deleted` | `change`, `path`, `mode`, `blob` | 지운 파일. 기준에 있던 값 |

- **옮긴 파일** 은 `deleted`와 `added` 둘이다.
- **`mode`** 는 `100644`와 `100755`뿐이다. 심볼릭 링크와 하위 모듈은 받지 않는다.
- **내용** 은 글이어야 한다: 올바른 UTF-8이고 NUL이 없다. 빈 파일은 된다.

## 경로

바뀐 파일의 경로에만 건다. 지우는 파일도 바뀐 파일이라, 규칙에 걸리는 이름은 이 길로 지우지 못한다.

| 까닭 | 막는 것 |
|---|---|
| `path_invalid` | 빈 이름, 절대 경로, `.`과 `..`, 역빗금, 제어 글자, 짝 없는 서로게이트, 512바이트 초과 |
| `path_noncanonical` | NFC가 아닌 글자, 보이지 않는 글자, 배정되지 않은 글자, NFKC로 바꾸면 구분자나 `..`가 되는 글자 |
| `path_git_alias` | `.git`, `.GIT`, `.git.`, `.git::$INDEX_ALLOCATION`, `git~1` |
| `path_windows` | `< > : " \| ? *`, 끝의 점과 빈칸, `CON`·`NUL`·`COM1` 같은 장치 이름, `CLAUDE~1` 같은 짧은 이름 |

**한 트리의 충돌:** 한 이름이 파일이면서 폴더면 `file_directory_conflict`, 접으면 같아지는 다른 이름(`Docs/`와 `docs/`)이 있으면 `path_collision`이다. 접기는 NFKC, 대문자, 소문자, NFKC의 차례다. 파일을 지우고 그 자리에 폴더를 두거나 대소문자만 바꿔 옮기는 것은 된다. 기준에 이미 부딪히는 이름이 있으면 그 이름을 지울 수는 있고 고칠 수는 없다.

**보호 경로(`protected_path`):** 공통 목록은 `paths.ts`에 있고 모든 저장소의 어느 깊이에서든 막는다. 대상 저장소에만 더하는 목록은 부르는 쪽이 준다. 파일이나 폴더의 경로만 받고 glob과 끝의 `/`는 `protected_rule_invalid`다. 더하기, 고치기, 지우기, mode 바꾸기가 모두 걸린다.

## 읽는 차례

1. `readBundle(bytes, protect)`: 기준 트리를 몰라도 볼 수 있는 것을 모두 본다.
2. `applyBundle(bundle, base)`: 기준 트리의 잎 전부로 `base_tree`를 다시 계산하고, 항목마다 기준과 맞는지 보고, `result_tree`를 다시 계산한다. **게시하는 쪽은 반드시 이것까지 한다.** 1만 지난 묶음은 "더했다"고 적은 파일이 이미 있거나 결과 트리가 거짓일 수 있다.

1이 돌려준 내용은 받은 버퍼를 가리킨다. 다 쓸 때까지 그 버퍼를 고치지 않는다.

## 거절

거절에는 까닭과, 있으면 경로가 있다. 경로 규칙에 걸린 이름은 돌려주지 않는다(`path`가 `null`).

| 까닭 | 뜻 |
|---|---|
| `protected_rule_invalid` | 부른 쪽의 보호 목록이 틀렸다. 묶음은 보지 않았다 |
| `bundle_too_large` | 전체가 상한을 넘는다 |
| `bundle_truncated` | 적힌 길이보다 바이트가 모자란다 |
| `trailing_bytes` | 적힌 내용 뒤에 바이트가 남는다 |
| `head_unreadable` | 머리가 UTF-8이나 JSON이 아니다 |
| `head_not_canonical` | 정규 표기가 아니다(중복 키, 빈칸, 키의 차례, 다른 이스케이프) |
| `format_unknown` | 모르는 판이다 |
| `head_shape`, `title_invalid`, `body_invalid` | 머리의 칸이나 값이 틀렸다 |
| `no_changes`, `too_many_changes` | 항목이 없거나 256개를 넘는다 |
| `entry_shape`, `entry_mode`, `entry_order`, `entry_duplicate` | 항목의 칸, mode, 차례, 중복 |
| `path_*`, `file_directory_conflict`, `protected_path` | 위 "경로" |
| `content_mismatch` | 내용의 git blob SHA가 `blob`과 다르다 |
| `content_binary` | 내용이 글이 아니다 |
| `base_tree_mismatch` | 준 잎으로 계산한 트리가 `base_tree`가 아니다. 잎이 빠졌을 때도 이것이다 |
| `base_special_mode` | 기준에 심볼릭 링크나 하위 모듈이 있다. 바뀌지 않았어도 저장소 전체를 받지 않는다 |
| `base_entry_mismatch` | 항목이 기준과 맞지 않는다(없는 파일을 지움, 있는 파일을 더함) |
| `result_tree_mismatch` | 결과 트리가 `result_tree`가 아니다 |

## 하지 않는 것

- **비밀과 공개 검사를 하지 않는다.** 내용, 제목, 본문, 경로에 비밀이 있어도 읽힌다.
- **대상 저장소를 적지 않는다.** 어느 저장소의 묶음인지는 나르는 쪽이 따로 안다.
- **검증·리뷰 영수증과 승인을 담지 않는다.** 그것들은 묶음의 digest를 가리킨다.

## 표본

다른 저장소에서 읽는 쪽을 만들면 `test/author/fixtures/`의 두 파일을 그대로 옮겨 대조한다.

- **`bundles.json`:** `samples`에 묶음의 바이트(base64)와 기대하는 판정, `base`에 기준 트리의 잎, `git`에 git이 낸 blob과 트리가 있다. 제품 코드로 만든 값이 아니다. 모양을 바꾸면 이 문서만 보고 짠 다른 구현과 진짜 git으로 다시 만든다. `buildBundle`의 출력을 붙이면 대조가 되지 않는다.
- **`bot-verdicts.json`:** 같은 입력에 homelab-bot의 `pathProblem`, `isProtectedPath`, `gitBlobSha`, `gitTreeSha`를 돌린 값이다. 봇의 목록이 바뀌면 봇의 코드로 다시 얻는다.
