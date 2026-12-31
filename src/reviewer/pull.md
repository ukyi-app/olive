# 공개 PR 리뷰

자체 리뷰와 같은 역할 프로그램이 부탁의 종류 `pull_review` 를 받으면 하는 일이다. 공개 저장소의 PR 하나를 **두 커밋의 차이로** 보고, 파일과 줄이 있는 지적을 결과로 낸다. 부르는 곳은 감독의 배정이다(`src/supervisor/runtime/pull-assign.md`, 기본 꺼짐). PR에 글을 쓰지 않고 GitHub 자격도 받지 않는다.

실행 폴더, 정리, 모델과 상한, 종료 코드는 자체 리뷰와 같다([role.md](role.md)). 묶음 파일은 열지 않는다.

## 부탁 (`pull-request.ts`)

```json
{"format":"olive-review-request/v1","kind":"pull_review","repository":"<소유 계정/저장소>","repository_id":77,"number":12,"base_commit":"<40자>","base_tree":"<40자>","head_commit":"<40자>","head_tree":"<40자>"}
```

칸은 이 아홉이고 빠지거나, 더 있거나, 꼴이 틀리면 `request_invalid` 다. 부르는 쪽은 `pullRequestText` 로 짓는다.

- **어느 저장소인지 허락하는 것은 부르는 쪽이다.** 이 역할은 이름의 꼴만 본다. 작성 역할이 고칠 수 있는 저장소의 표는 쓰지 않는다.
- **`base_commit` 은 PR이 갈라져 나온 커밋(merge base)이어야 한다.** 기준 가지의 끝을 주면 그 사이 기준 가지에 쌓인 변경이 거꾸로 된 차이로 보이고, 지적의 줄도 GitHub의 차이와 어긋난다. 이 역할은 확인하지 못한다.
- **커밋과 트리는 GitHub에서 읽은 값을 준다.** 받은 압축본의 트리가 부탁의 트리와 다르면 리뷰하지 않는다.
- **글을 받는 칸은 없다.** PR의 제목, 본문, 댓글은 남이 쓴 글이라 자료에 넣지 않는다. 자료의 부탁 자리에는 그것이 없다고 밝히는 고정 글(`PULL_REQUEST_NOTE`)이 든다. 우리가 돌린 검증이 없으므로 통과한 검증의 줄도 없다.

## 차례와 까닭

앞 단계가 실패하면 뒤 단계는 부르지 않는다. 여기 없는 단계는 [role.md](role.md)의 표와 같다.

| 단계 | 하는 일 | 까닭 |
|---|---|---|
| `request` | 부탁, 두 역할의 모델, 자격의 꼴을 본다 | `request_invalid`, `same_model`, 자격의 까닭 |
| `source` | 기준과 머리의 압축본을 차례로 받아 풀고 트리를 견준다 | `tree_mismatch`, `commit_mismatch`, `link`(심볼릭 링크), `empty_folder`(하위 모듈), 상한을 넘은 저장소는 `too_large`, `tar_too_large`, `too_many_names` 등 [source.md](../author/source.md)의 이름 |
| `material` | 차이를 만든다 | `nothing_changed`, `material_too_large` |
| `secrets` | 바뀐 글 파일의 새 내용과 새 이름에서 비밀을 본다 | `secret_in_file`, `secret_in_path`. 기준에 이미 있던 줄은 걸리지 않는다. 이메일 주소도 걸린다 |

- **링크나 하위 모듈은 바뀌지 않았어도 저장소 전체를 거절한다.** 압축본의 해석기가 그런 저장소를 받지 않는다.
- **바뀐 글 파일을 하나라도 다 싣지 못하면 `material_too_large` 로 끝낸다.** 자료의 상한은 자체 리뷰와 같은 65,536바이트이고, 바뀐 글 파일의 새 내용을 합쳐 1MiB를 넘으면 견주지 않고 같은 이름으로 끝낸다.
- **이진 파일과, 자리가 모자란 규칙 파일(기준 커밋의 `AGENTS.md`)은 빼고 수를 적는다.** 바뀐 파일이 먼저 자리를 갖는다. 빠진 것이 있으면 `pass` 를 받지 않는다(`pass_incomplete`).

## 결과 (`pull-result.ts`)

계약 v1의 결과(`pr_review`)다. 읽는 쪽은 `readPullResult(result, request)` 를 쓴다. 다른 PR이나 다른 커밋의 결과이거나 앞뒤가 어긋나면 null이다: 빠진 것이나 P0, P1이 있는 `pass`, 지적이 없는 `changes_requested`, 선언한 수보다 많이 실린 지적이 그렇다. **판정이 없는 실패도 null이므로 까닭은 `stage:` 와 `reason:` 에서 읽는다.** 낼 수 있는 이름의 전부는 `pull-reasons.ts` 에 있다. `rate_limit` 의 `code:`(한도가 풀리는 때, [role.md](role.md) "결과")는 감독이 읽지 않아 본체에 가지 않는다.

```text
stage: output
reason: changes_requested
reviewer: claude <판> <모델>
change: <부탁의 저장소, 번호, 커밋, 트리를 묶은 SHA-256>
verdict: changes_requested
omitted: binary 0, rules 0
findings: 2 (P0 0, P1 1, P2 1, P3 0)
finding 1: {"cut":false,"detail":"...","from_line":9,"path":"src/x.ts","severity":"P1","title":"...","to_line":10}
finding 2: {"cut":false,"detail":"...","from_line":null,"path":"README.md","severity":"P2","title":"...","to_line":null}
```

- **`verdict:`, `omitted:`, `findings:`** 셋은 함께 있거나 함께 없다. `cannot_review` 는 실패(`failed`)이고 나머지 둘은 `completed` 다. 영수증은 없다.
- **`findings:`** 는 리뷰어가 낸 지적 전체의 수다. 심각한 것부터 계약의 상한(항목 20개, 하나 500자, 전체 16KiB) 안에 싣고, 뺀 수를 `findings_left_out:` 에 적는다. 리뷰어가 20개를 넘게 내도 버리지 않는다.
- **`from_line`, `to_line`** 은 머리 쪽의 줄이고, 둘 다 보여 준 덩어리 하나에 있다. 지운 줄이나 차이 밖을 가리킨 지적은 줄이 null이고 파일만 있다.
- **`cut`** 이 참이면 설명의 뒤를 잘랐다. 고치는 법(`fix`)은 자리가 없어 싣지 않는다.
- **글이 비밀로 보이면 `title` 과 `detail` 이 null이다.** 자르기 전의 글로 보고, 여러 지적을 이어야 비밀이 되면 모두 비운다. 경로가 비밀로 보이거나 항목에 들지 않을 만큼 길면(제목까지 480자를 넘으면) 그 지적은 뺀 수에 든다.
- **제목과 설명은 모델이 남의 코드를 읽고 쓴 글이다.** 밖으로 내는 쪽이 공개 검사를 다시 하고, 본체에는 주지 않는다.

## 부르는 쪽이 갖출 것

- **실행기의 프로필은 `inputFile` 이 `bundle_or_pull_request` 여야 한다.** `bundle` 이면 실행기가 이 리뷰를 띄우지 않고 닫는다(`src/executor/bundle-inbox.md`). 시작 지시에는 묶음 대신 `subject` 를 싣는다(`src/contract/v1.md`).
- **실행의 기한은 20분(`pull-limits.ts` 의 `PULL_LIMITS`)보다 길게 준다.** 압축본 둘이 2분씩, 리뷰가 15분까지 걸리고 시작과 보고의 여유가 더 든다.
- **메모리는 자체 리뷰와 같은 768MiB 이상을 준다.** 압축본 둘이 상한에 가까울 때(각 31MB, 푼 크기 57MB) 역할 프로그램의 최고값은 341MiB였다. Claude Code의 몫은 [role.md](role.md)에 있다.

## 확인하지 못하는 것

- GitHub가 같은 줄에 댓글을 받는지. 차이를 만드는 방법이 GitHub와 달라 덩어리의 자리가 몇 줄 다를 수 있다. 게시하는 쪽은 거절된 줄을 파일의 댓글이나 본문으로 돌려야 한다.
- 실제 저장소가 압축본의 상한과 꼴에 얼마나 드는지.
