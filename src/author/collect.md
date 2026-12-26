# 결과 수집과 검증용 소스 다시 짓기

작성 모델이 고친 작업 폴더에서 바뀐 파일을 모아 변경 묶음을 만들고, **원본과 그 묶음만으로** 검증할 소스를 새 폴더에 짓는다. 작업 폴더는 검증하지 않는다: 무시된 파일, 링크, 모델이 남긴 설정이 시험에 닿기 때문이다.

1. `collectBundle({ folder, base, ... }, protect, signal)` (`collect.ts`): 작업 폴더를 훑어 묶음을 만든다.
2. `rebuildSource({ folder, files, base_tree, repository, bundle }, protect, signal)` (`source.ts`): 새 폴더에 짓고, 디스크를 다시 읽어 묶음의 결과 트리와 같을 때만 남긴다.
3. `checkSource(folder, leaves, signal)` (`source.ts`): 검증이 끝난 뒤 그 폴더가 그대로인지 잰다. `leaves`는 2가 돌려준 값이다. **`ok`가 아니면 모두 "그대로라고 확인하지 못했다"이다.**

원본과 기준 잎은 [source.md](source.md), 묶음의 모양과 경로 규칙은 [bundle.md](bundle.md)에 있다.

## 부르기 전에 갖출 것

- **작성 모델의 프로세스가 하나도 없어야 한다.** 이 코드는 프로세스를 보지 않는다. Claude Code가 끝나도 후손은 남을 수 있다([claude.md](claude.md) "남는 것").
- **`files`는 모델이 닿지 못한 자리에서 온 원본이어야 한다.** `base_tree`와 `repository`는 원 요청에서 아는 값이다. 묶음에서 읽어 넘기지 않는다.
- **폴더는 심볼릭 링크를 지나지 않는 절대 경로여야 하고 `/proc`이 있어야 한다.** 2의 새 폴더에는 source.md의 조건이 그대로 걸린다.

## 무엇이 변경인가

**`.gitignore`를 보지 않는다.** `node_modules/`나 빌드 결과에 파일이 있으면 그것도 변경이고, 상한이나 규칙에 걸리면 묶음 전체가 거절된다. homelab-bot과 같다. 무시 규칙도 모델이 고칠 수 있는 파일이라, 그것을 따르면 모델이 고른 파일이 말없이 빠진다.

실행 비트는 소유자의 것만 본다(git과 같다). 시각과 그 밖의 권한은 변경이 아니다.

## 빼는 것

뺀 것은 `skipped`에 남는다. `no_changes`에도 있다.

- **`sandbox_traces`:** Claude Code가 모델의 뜻과 상관없이 남기는 빈 파일의 이름이다. 맨 위에 있고, 기준에 없고, 비었고, 실행 비트가 없고, `TRACES`에 있는 이름만 뺀다. **모델이 일부러 만든 빈 `package.json`도 가르지 못하고 빠진다.**
- **`empty_folders`:** 안에 파일이 없는 폴더의 수. git의 트리에 적을 수 없다.

`.git`은 비어 있어도 거절한다. 작업 폴더는 저장소로 만들지 않으므로 모델이 만들었거나 Claude Code가 SIGKILL로 끝난 것이다.

`CLAUDE_VERSION`을 올리면 `TRACES`를 다시 잰다. claude.md의 실측에서 `run:*`의 `added`가 남은 이름이다.

## 읽는 법

- **읽은 바이트가 묶음에 든 바이트다.** 파일마다 한 번만 읽고, 그 버퍼로 견주고 묶음을 만든다.
- 이름은 열어 둔 폴더에서 찾고 링크를 따라가지 않는다. 훑는 사이에 위의 폴더가 바뀌어도 밖으로 나가지 않는다.
- 다 읽은 뒤 모든 이름의 inode, 크기, 시각을 다시 본다. 하나라도 다르면 `changed_while_reading`이다. 커널의 시각 한 칸 안에 크기까지 같게 고친 것은 놓칠 수 있다.
- `checkSource`는 끝난 뒤의 상태만 본다. 바뀌었다가 되돌아온 것은 모른다. 검증하는 동안의 쓰기는 샌드박스의 읽기 전용 마운트가 막는다.

## 상한

| 무엇 | 값 | 넘으면 |
|---|---|---|
| 파일과 폴더의 수 | 10,000 | `too_many_names` |
| 폴더 하나의 목록(`st_size`) | 8MiB | `too_many_names` |
| 파일 하나 | 8MiB | `file_too_large` |
| 파일의 합 | 65MiB | `folder_too_large` |
| 시간 | 60초. 이름 사이에서만 본다 | `timed_out` |
| 바뀐 파일의 수와 내용의 합 | 묶음의 상한 | `too_many_changes`, `bundle_too_large` |

깊이는 경로의 길이(512바이트)가 막는다. 값은 `FOLDER_LIMITS`에 있고 원본과 묶음의 상한에서 나온다.

## 거절

묶음의 거절(bundle.md)과 새 폴더의 거절(source.md)에 아래가 더해진다. 규칙에 걸린 이름은 `path`가 `null`이다. `code`는 파일 시스템의 오류 코드다.

| 까닭 | 뜻 |
|---|---|
| `folder_unusable` | 폴더가 없거나, 폴더가 아니거나, 심볼릭 링크를 지난다 |
| `symlink`, `hard_link`, `special_file` | 심볼릭 링크, 이름이 둘 이상인 파일, FIFO·소켓·장치 |
| `path_not_utf8` | UTF-8이 아닌 이름 |
| `lfs_pointer` | 새 파일이거나 내용이 바뀐 파일이 Git LFS 포인터다. 받는 쪽에서 다른 내용으로 풀릴 수 있다. 실행 비트만 바뀐 포인터는 받는다 |
| `changed_while_reading` | 훑는 사이에 바뀌었다. 남은 프로세스가 있다는 뜻일 수 있다 |
| `unreadable` | 권한이나 입출력 오류로 읽지 못했다 |
| `source_changed` | 소스에 다르거나, 모자라거나, 더 있는 것(빈 폴더도)이 있다 |

**하지 않는 것:** 내용에 비밀이나 작성 자격이 들었는지 보지 않는다. 묶음을 내보내기 전에 부르는 쪽이 검사한다.
