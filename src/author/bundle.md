# 변경 묶음 `olive-change-bundle/v1`

저장소 하나에서 바뀐 파일과 PR의 제목·본문을 담은 바이트 하나다. 작성 컨테이너가 짓고, 감독과 현관(homelab-bot)이 읽는다. **읽는 쪽은 이 바이트를 믿지 않는다.** 아래 규칙에 하나라도 어긋나면 묶음 전체를 거절하고, 고쳐서 받지 않는다.

코드는 셋이다: `bundle.ts`(짓기, 읽기, 기준과 대조), `paths.ts`(경로 규칙, 공통 보호 목록은 `protected-paths.json`), `git-object.ts`(git의 SHA). 짓는 쪽도 읽는 쪽의 검사 함수를 쓴다.

## 바이트

| 자리 | 길이 | 값 |
|---|---|---|
| 0 | 4 | 머리의 길이 H. 부호 없는 정수, big-endian. 이 네 바이트는 세지 않는다 |
| 4 | H | 머리. UTF-8 JSON, 정규 표기, BOM 없음 |
| 4 + H | 나머지 전부 | `added`와 `modified`인 파일의 내용. `entries`의 차례로, 사이에 아무것도 없이 잇는다 |

- **전체는 1,048,576바이트까지다**(`CANDIDATE_MAX_BYTES`). 넘으면 옮기지 않는다.
- 전체 길이는 `4 + H + size의 합`과 정확히 같다.
- **묶음의 digest** 는 바이트 전체의 SHA-256(소문자 16진)이다. 계약 v2의 `candidate_digest`와 같은 셈이고, 제목과 본문도 여기 묶인다.

**정규 표기**(`src/contract/v1/canonical.ts`):

- 객체의 키는 UTF-16 코드 단위의 오름차순이고(유효한 키는 모두 ASCII다) 빈칸이 없다.
- 문자열은 `JSON.stringify`의 이스케이프를 쓴다. ASCII 밖의 글자는 그대로 UTF-8로 적는다. 짝 없는 서로게이트는 받지 않고, 제목과 본문을 정규화하지 않는다.
- 숫자는 ±(2⁵³−1) 안의 정수를 십진으로 적는다. 0은 `0`뿐이고 `-0`, `1.0`, `1e3`은 거절한다.
- 뿌리를 0으로 세어 깊이가 16을 넘으면 거절한다.

읽는 쪽은 해석한 값을 다시 적어 받은 바이트와 견준다. 같은 키가 두 번 든 머리도 여기서 걸린다. 소수나 짝 없는 서로게이트를 적어 주는 직렬화 함수(봇의 `canonicalJson`)로는 이 대조가 되지 않는다.

## 머리

칸은 정확히 여덟이다. 남거나 모자라면 거절한다. SHA는 모두 소문자 16진 40자의 문자열이다.

| 칸 | 값 |
|---|---|
| `format` | `olive-change-bundle/v1` |
| `repository` | 대상 저장소. GitHub의 숫자 ID(봇의 `repoId`)이고 1~9,007,199,254,740,991의 JSON 정수다. 이름은 적지 않는다 |
| `base_commit` | 기준 커밋. **커밋과 트리의 짝은 묶음으로 확인할 수 없다.** 읽는 쪽이 저장소에서 본다 |
| `base_tree` | 기준 커밋의 트리 |
| `result_tree` | 묶음을 얹은 뒤의 트리 |
| `title` | PR 제목. 1~256자, 제어 글자(유니코드 `Cc`) 없음 |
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
- **`mode`** 는 문자열 `"100644"`와 `"100755"`뿐이다. 심볼릭 링크와 하위 모듈은 받지 않는다.
- **`size`** 는 내용의 바이트 수다. 0 이상의 안전 정수다.
- **내용** 은 글이어야 한다: 올바른 UTF-8이고 NUL이 없다. 빈 파일은 된다. BOM과 줄바꿈도 바이트 그대로 싣고, 같은 내용의 파일이 둘이면 두 번 싣는다.

**기준에만 있는 바이트는 검사하지 않는다. 게시하는 쪽이 본다.** `deleted`와 `mode_changed`는 내용을 싣지 않아, 바이너리 파일을 지우거나 실행 비트를 바꾼 묶음도 `readBundle`과 `applyBundle`을 지난다. 바이너리 변경을 막으려면 믿는 기준에서 그 blob을 읽어 본다. 짓는 쪽은 받은 내용이 있는 `mode_changed`만 거절한다.

## git의 SHA

- **객체:** `종류 SP 본문의 바이트 수 NUL 본문`의 SHA-1이다. 종류는 `blob`이나 `tree`다.
- **트리의 본문:** 직계 자식마다 `mode SP 이름 NUL`과 SHA의 원시 20바이트를 잇는다. 폴더의 mode는 `40000`이다.
- **자식의 차례:** 이름의 UTF-8 바이트 차례다. 폴더는 견줄 때만 이름 뒤에 `/`를 붙인다(`a.b`, `a/`, `a0`).
- **잎이 없는 폴더는 적지 않는다.** 뿌리만 빈 트리가 될 수 있다. 빈 폴더가 명시된 기준 트리는 다시 계산하면 SHA가 달라 받지 못한다.
- 기준의 경로는 2,048칸까지다(git의 `core.maxTreeDepth` 기본값). 넘으면 `base_tree_mismatch`다.

## 경로

바뀐 파일의 경로에만 건다. 지우는 파일도 바뀐 파일이라, 규칙에 걸리는 이름은 이 길로 지우지 못한다. 위에서부터 보고 먼저 걸린 까닭을 낸다. 이름은 `/`로 나눈 한 칸이다.

| 까닭 | 막는 것 |
|---|---|
| `path_invalid` | 짝 없는 서로게이트, 512바이트를 넘는 경로, 255바이트를 넘는 이름, 역빗금, `Cc`, 빈 이름(절대 경로 포함), `.`과 `..` |
| `path_noncanonical` | NFC가 아닌 경로. `C`(배정되지 않은 글자 포함)·`Zl`·`Zp`·`Default_Ignorable_Code_Point`인 글자. NFKC로 바꾸면 역빗금이 생기거나, 칸의 수가 달라지거나, `.`·`..`인 이름이 생기는 경로 |
| `path_git_alias` | 접은 이름이 `.git`이거나, `.git` 뒤에 점과 빈칸만 있거나, 거기에 `:`로 시작하는 글이 붙은 것. `git~숫자` |
| `path_windows` | `< > : " \| ? *`. 접은 이름이 점이나 빈칸으로 끝나는 것. 첫 점 앞부분에서 끝의 빈칸을 뗀 글이 `con prn aux nul conin$ conout$ com0~com9 lpt0~lpt9`인 것. 짧은 이름: 점 없는 0~6자, `~`, 숫자 1개 이상, 있으면 점과 점 없는 0~3자 |

**접기:** NFKC, 소문자, 대문자, 소문자, NFKC의 차례다. 앞의 둘은 봇의 접기와 같다. 대소문자는 언어와 상관없는 유니코드의 전체 변환이다(ß의 대문자는 SS). 유니코드는 고정한 Bun의 판(17.0)을 따른다. 판이 낮은 쪽은 새 글자를 배정되지 않은 글자로 보고 더 거절한다.

**한 트리의 충돌:** 접은 경로에서 한 자리가 파일이면서 폴더면 `file_directory_conflict`, 접으면 같아지는 다른 이름(`Docs/`와 `docs/`)이 있으면 `path_collision`이다. 둘 다면 `path_collision`이다. 바뀌지 않은 파일의 이름이 접어서 여러 칸이 되면(`a／b`), 그렇게 생긴 폴더 칸은 파일인지 폴더인지만 보고 철자는 견주지 않는다. 뿌리에서 가까운 자리의 까닭을 낸다. 파일을 지우고 그 자리에 폴더를 두거나 대소문자만 바꿔 옮기는 것은 된다. 기준에 이미 부딪히는 이름이 있으면 그 이름을 지울 수는 있고 고칠 수는 없다. `added`가 아닌 항목끼리는 접지 않은 경로로 파일이면서 폴더인지만 본다.

**보호 경로(`protected_path`):** 공통 목록은 `protected-paths.json`에 있고 모든 저장소에서 본다. 대상 저장소에만 더하는 목록은 부르는 쪽이 준다. 더하기, 고치기, 지우기, mode 바꾸기가 모두 걸린다. 목록은 둘로 나뉜다.

| 목록 | 걸리는 것(접은 경로로 본다) | `cardPaths`가 거짓이거나 없음 | `cardPaths`가 참 |
|---|---|---|---|
| 늘 거절 | 어느 이름이든 `folders`에 있거나, 마지막 이름이 `files`에 있거나 `file_patterns`(정규식)에 맞는다 | 거절 | 거절 |
| 카드로 물음 | 마지막 이름이 `card_files`에 있거나, 부르는 쪽이 준 저장소의 목록과 같거나 그 아래다 | 거절 | 받는다. 봇이 확인 카드로 관리자에게 묻는다 |

- **두 목록에 모두 걸리면 늘 거절이다**(`.claude/CLAUDE.md`).
- **봇의 접기(NFKC, 소문자)로도 카드로 물을 이름일 때만 받는다.** 위의 접기는 봇보다 많은 이름을 같다고 본다. 봇이 보호 경로로 알아보지 못하는 이름을 받으면 카드 없이 PR이 된다.
- **카드로 물을 이름을 더할 때는 봇의 판정을 표본에 먼저 더한다.** 표본이 없거나 봇이 보호하지 않는 이름이면 `test/author/paths.test.ts`가 실패한다.
- **저장소의 목록은** 위의 경로 규칙을 지나고 `[ ] { } !`가 없는 경로만 받고, glob과 끝의 `/`는 `protected_rule_invalid`다.
- **`cardPaths`를 정하는 것은 감독의 환경 `OLIVE_CARD_PATHS` 하나다**(README "보호 파일과 확인 카드"). 넘기지 않은 자리는 거절한다.

## 읽는 차례

1. `readBundle(bytes, protect, repository, cardPaths)`: 기준 트리를 몰라도 볼 수 있는 것을 모두 본다. `repository`는 부르는 쪽이 원 요청이나 정책에서 정한 ID다. **머리에서 읽은 값을 넘기지 않는다.**
2. `applyBundle(bundle, base)`: 기준 트리의 잎 전부로 `base_tree`를 다시 계산하고, 항목마다 기준과 맞는지 보고, `result_tree`를 다시 계산한다. **게시하는 쪽은 반드시 이것까지 한다.** 1만 지난 묶음은 "더했다"고 적은 파일이 이미 있거나 결과 트리가 거짓일 수 있다.

여러 규칙에 걸리면 먼저 본 것의 까닭을 낸다:

1. 보호 목록, 전체 상한, 머리의 길이, 머리의 해석, 정규 표기.
2. `format`, 칸의 이름, `repository`의 값, SHA와 `entries`의 꼴, `title`, `body`, 항목의 수.
3. 항목마다 차례로: `path`·`mode`·`blob`의 꼴, 경로 규칙, `mode`의 값, `change`와 나머지 칸. 모든 항목이 끝난 뒤 차례와 중복.
4. 기대한 `repository`인지.
5. 내용의 길이, 그다음 파일마다 `blob`과 글인지.
6. 보호 경로, 기준 쪽의 충돌, 결과 쪽의 충돌.
7. `applyBundle`: 기준의 특별한 mode, `base_tree`, 항목과 기준, 충돌, `result_tree`.

`readBundle`이 돌려준 내용은 받은 버퍼를 가리킨다. 다 쓸 때까지 그 버퍼를 고치지 않는다.

## 거절

거절에는 까닭(`reason`)과, 알 수 있으면 아래 셋이 있다. 모르면 `null`이다.

- **`path`:** 걸린 경로. 이름 자체가 경로 규칙에 걸리면 돌려주지 않는다. **비밀 검사를 하지 않은 이름이라 밖으로 내지 않는다.** 밖으로 낼 때는 아래 둘을 쓴다. 거절이 아니라 통과한 변경의 이름은 예외가 하나 있다: 감독이 비밀 검사를 마친 것만 확인하지 않은 글이라고 표시해 본체에 준다(`src/supervisor/scheduler/author-notes.ts`).
- **`file`:** 걸린 항목이 `entries`에서 몇 번째인지. 1부터 센다.
- **`rule`:** `protected_path`일 때 걸린 보호 목록의 글자. 공통 목록이나 부른 쪽의 목록에 적힌 그대로다. 여럿에 걸리면 하나만 준다.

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
| `repository_mismatch` | 부른 쪽이 기대한 저장소의 묶음이 아니다 |
| `no_changes`, `too_many_changes` | 항목이 없거나 256개를 넘는다 |
| `entry_shape`, `entry_mode`, `entry_order`, `entry_duplicate` | 항목의 칸, mode, 차례, 중복 |
| `path_*`, `file_directory_conflict`, `path_collision`, `protected_path` | 위 "경로" |
| `content_mismatch` | 내용의 git blob SHA가 `blob`과 다르다 |
| `content_binary` | 내용이 글이 아니다 |
| `base_tree_mismatch` | 준 잎으로 계산한 트리가 `base_tree`가 아니다. 잎이 빠졌을 때도 이것이다 |
| `base_special_mode` | 기준에 심볼릭 링크나 하위 모듈이 있다. 바뀌지 않았어도 저장소 전체를 받지 않는다 |
| `base_entry_mismatch` | 항목이 기준과 맞지 않는다(없는 파일을 지움, 있는 파일을 더함) |
| `result_tree_mismatch` | 결과 트리가 `result_tree`가 아니다 |

## 하지 않는 것

- **비밀과 공개 검사를 하지 않는다.** 내용, 제목, 본문, 경로에 비밀이 있어도 읽힌다.
- **검증·리뷰 영수증과 승인을 담지 않는다.** 그것들은 묶음의 digest를 가리킨다.

## 표본

다른 저장소에서 읽는 쪽을 만들면 `test/author/fixtures/`의 두 파일을 그대로 옮겨 대조한다.

- **`bundles.json`:** `samples`에 묶음의 바이트(base64)와 기대하는 판정, `repository`에 거절 표본을 읽을 때 기대하는 저장소 ID, `base`에 기준 트리의 잎, `git`에 git이 낸 blob과 트리가 있다. 제품 코드로 만든 값이 아니다. 모양을 바꾸면 `test/author/make-bundles.py`(파이썬과 진짜 git)를 고쳐 다시 만든다. `buildBundle`의 출력을 붙이면 대조가 되지 않는다.
- **`bot-verdicts.json`:** 같은 입력에 homelab-bot의 `pathProblem`, `isProtectedPath`, `gitBlobSha`, `gitTreeSha`를 돌린 값이다. `same`은 봇이 `rule` 아래를 금지했을 때(`pathAllowed`) `path` 아래도 막는, 곧 봇이 같은 이름으로 보는 짝이다. 봇의 목록이 바뀌면 봇의 코드로 다시 얻는다.
