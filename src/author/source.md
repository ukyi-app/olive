# 원본 받기와 작업 공간

작성 역할이 고칠 원본을 만든다. 저장소 이름, 기준 커밋, 기준 트리를 받아 그 커밋의 압축본을 새 폴더에 풀고, **트리가 기준 트리와 같을 때만** 폴더를 남긴다.

차례는 셋이고 앞이 `ok`일 때만 뒤를 부른다.

1. `fetchArchive({ repository, commit, proxy }, signal)` (`fetch.ts`): `codeload.github.com`에서 압축본을 받는다.
2. `readArchive(bytes, commit)` (`archive.ts`): 메모리에서 해석하고 검사한다. 디스크에 쓰지 않는다.
3. `writeWorkspace({ folder, files, base_tree }, signal)` (`workspace.ts`): 트리를 다시 계산해 견주고 새 폴더에 쓴다. 돌려주는 `leaves`가 `bundle.ts`의 기준 잎이다. 부르는 즉시 `files`를 복사해 그 사본만 세고 쓰므로, 파일 본문의 합계만큼 메모리를 더 쓴다.

**거절은 모두 값으로 돌아온다.** 폴더가 남는 것은 3이 `ok`일 때와 `cleanup_failed`일 때뿐이다.

## 부르기 전에 갖출 것

- **`repository`, `commit`, `base_tree`는 현관이 알려 준 값이어야 한다.** 압축본에 적힌 커밋은 GitHub가 적은 글일 뿐이다. 원본이 맞다는 근거는 트리 하나다.
- **프로세스의 환경에 `NO_PROXY`(`no_proxy`)를 두지 않는다.** Bun은 이 값을 `proxy` 옵션보다 먼저 따라, 걸리면 프록시를 지나지 않고 곧바로 나간다. 이 코드는 환경을 읽지 않으므로 알아채지 못한다.
- **공개 저장소만 된다.** 자격을 보내지 않으므로 비공개 저장소는 `not_found`다.
- **`folder`의 부모는 이미 있고, 다른 프로세스가 바꾸지 못해야 한다.** 쓰는 사이에 폴더를 심볼릭 링크로 바꿔치우는 것까지는 막지 않는다. 자리의 조건(`/tmp` 밖)은 부르는 쪽이 지킨다.
- **받는 동안 이벤트 루프를 오래 막지 않는다.** Bun은 읽지 않은 본문도 계속 받아 메모리에 쌓는다.

## 받는 압축본

`git archive`가 커밋 하나로 내는 꼴만 받는다. 일반 tar 도구가 아니다.

- 첫 머리는 전역 머리(`g`)이고 `comment=<커밋>` 하나만 있다. 뒤에는 다시 나오지 않는다.
- 다음은 맨 위 폴더 하나이고, 나머지는 모두 그 안이다. 폴더는 안의 것보다 먼저 나온다.
- 파일의 mode는 `0664`와 `0775`뿐이다. 각각 `100644`와 `100755`가 된다.
- 긴 이름은 `path` 하나만 든 머리(`x`)로 온다.

**심볼릭 링크나 하위 모듈이 있는 저장소는 통째로 거절한다.** `bundle.ts`의 규칙과 같다. `.gitattributes`의 `export-ignore`, `export-subst`, `eol=crlf`, GitHub의 LFS 포함 설정은 압축본의 내용을 저장소와 다르게 만든다. 그런 저장소는 `tree_mismatch`나 `empty_folder`로 끝나고, 다시 받아도 같다.

경로 규칙(`paths.ts`)은 바뀔 파일만이 아니라 **모든 파일**에 건다.

## 상한

| 무엇 | 값 | 자리 |
|---|---|---|
| 받기 전체의 시간 | 120초 | `FETCH_LIMITS` |
| 압축본 | 32MiB | `FETCH_LIMITS` |
| 푼 tar 전체 | 64MiB | `ARCHIVE_LIMITS` |
| 파일 하나 | 8MiB | `ARCHIVE_LIMITS` |
| 파일과 폴더의 수 | 5,000 | `ARCHIVE_LIMITS` |
| 푼 크기 / 압축본 크기 | 100. 푼 크기가 1MiB를 넘을 때만 본다 | `ARCHIVE_LIMITS`, `RATIO_FREE_BYTES` |

해석은 동기로 돈다. 깊이 250인 이름으로 수의 상한을 채운 압축본은 이벤트 루프를 2.4초 막았다(개발 기계에서 잰 값). 그동안 취소는 듣지 못한다.

## 거절: 받기

`code`는 HTTP 상태나 오류 코드이고 없으면 `null`이다. 이 코드는 다시 시도하지 않는다.

| 까닭 | 뜻 | 다시 해 볼 만한가 |
|---|---|---|
| `repository_invalid`, `commit_invalid`, `proxy_invalid` | 인자가 틀렸다. 아무것도 보내지 않았다 | 아니다 |
| `proxy_refused` | CONNECT가 실패했다. 프록시가 낸 상태는 모른다: 허용 목록의 거절(403)도 잠깐의 장애(503)도 같은 값이고 `code`도 같다 | **이 값만으로 정할 수 없다.** 프록시의 기록을 본다 |
| `redirected` | 3xx. 따라가지 않는다. 저장소 이름이 바뀌었을 수 있다 | 아니다 |
| `not_found` | 404, 410. 없거나 비공개다 | 아니다 |
| `http_rejected`, `encoded` | 그 밖의 상태, 한 겹 더 눌린 응답 | 아니다 |
| `too_large` | 바이트 상한을 넘었다 | 아니다 |
| `unavailable` | 408, 425, 429, 5xx | 그렇다 |
| `timed_out` | 시간 상한을 넘었다 | 그렇다 |
| `network` | 연결, TLS, 끊긴 본문. 인증서 오류도 여기다. `code`를 본다 | `code`에 따라 |
| `cancelled` | 부른 쪽이 취소했다 | |

## 거절: 압축본

`path`는 경로 규칙을 지난 이름만 싣는다. 규칙에 걸린 이름은 `null`이다.

| 까닭 | 뜻 |
|---|---|
| `archive_unreadable` | gzip이 아니거나 깨졌거나 중간에 끊겼다. 끊긴 본문이면 다시 받아 볼 만하다 |
| `tar_too_large`, `ratio_too_high`, `too_many_names`, `file_too_large` | 상한을 넘었다 |
| `header_invalid`, `tar_truncated`, `trailing_bytes` | 머리의 합이나 칸이 틀렸다, 끝(0 블록 둘)이 없거나 모자란다, 끝 뒤에 0이 아닌 바이트가 있다 |
| `global_header_invalid`, `commit_mismatch` | 전역 머리가 없거나 커밋 말고 다른 것을 적었다, 다른 커밋이다 |
| `pax_unsupported` | 파일 머리에 `path` 말고 다른 것이 있다. 100바이트가 넘는 심볼릭 링크도 이것이다 |
| `link`, `special_file`, `entry_unsupported` | 심볼릭 링크와 하드 링크, 장치와 FIFO, 그 밖의 종류 |
| `mode_unsupported` | `0664`와 `0775`가 아니다 |
| `top_folder_invalid` | 맨 위 폴더가 없거나 하나가 아니다 |
| `duplicate_name`, `parent_missing` | 같은 이름이 둘, 폴더가 먼저 나오지 않았거나 파일 아래에 파일이 있다 |
| `empty_folder` | 하위 모듈이거나, 안의 파일이 모두 `export-ignore`로 빠졌다 |
| `path_not_utf8`, `path_*`, `path_collision` | `bundle.md`의 "경로" |

## 거절: 작업 공간

| 까닭 | 뜻 |
|---|---|
| `tree_mismatch` | 기준 트리와 다르다. 아무것도 만들지 않았다 |
| `folder_invalid`, `parent_unusable`, `folder_exists` | 정리된 절대 경로가 아니다, 부모가 없거나 심볼릭 링크를 지난다, 이미 있다(빈 폴더도). 있던 것은 건드리지 않는다 |
| `write_failed`, `cancelled` | 쓰다가 막혔거나 취소됐다. 만든 것은 지웠다 |
| `cleanup_failed` | **만든 것을 지우지 못했다. 원본의 일부가 남아 있다.** 부른 쪽이 치운다 |
