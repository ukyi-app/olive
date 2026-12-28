# OpenCode를 가두는 법 (실측)

작성 작업자가 API 크레딧을 쓸 때의 도구로 OpenCode를 쓸 수 있는지, 어떤 규칙이 무엇을 막는지 잰 기록이다. **아직 OpenCode를 띄우는 코드는 없다.** 그 코드를 쓰기 전과 판을 올릴 때 읽는다.

**안 1(바깥 bwrap 하나, 셸 도구 끔)은 선다.** 아래 "꼭 넣을 규칙"을 모두 넣었을 때다. **안 2(명령마다 안쪽 bwrap을 겹치기)는 잰 호스트에서 서지 않는다.**

잰 판은 v2.6.7(`@opencode/cli-linux-x64`, 실행 파일 sha256 `e92f7128630d206bd32ae5a8e9adfed106b1c97082ffdc591e742ae6a396d34f`)이다. 네트워크 없는 작성 이미지 안에서 가짜 모델 API와 봇의 중계 코드(`model-relay.ts`)를 세우고 쟀다. 진짜 모델과 운영 파드에서는 재지 않았다.

## 두 안

| | 판정 | 까닭 |
|---|---|---|
| 안 1: 셸, `execute`, `subagent`, `webfetch`, `websearch` 거절 | **선다** | 다섯 모두 목록에서 빠지고, 모델이 이름을 불러도 돌지 않는다 |
| 안 2: 바깥 bwrap 안에서 bwrap을 또 띄우기 | **서지 않는다** | Ubuntu 26.04의 AppArmor 프로필 `bwrap-userns-restrict`가 `/usr/bin/bwrap` 아래의 프로그램에서 권한을 막는다. 프로필이 붙지 않는 자리의 같은 파일로는 섰으므로 까닭은 OpenCode나 seccomp가 아니다 |
| 안 2의 변형: 래퍼가 소켓으로 부탁하고 역할 프로그램이 bwrap을 옆에 띄우기 | **파일 도구를 끄면 선다** | 파일 도구를 함께 주면 상자를 벗어난다(아래) |

**안 2의 두 모양 모두 파일 도구와 함께 주지 않는다.** 셸이 작업 폴더에 링크를 만들면 파일 도구가 안쪽 상자 밖에서 그 링크를 따라간다. 변형에서 잰 것: `write`가 링크로 OpenCode의 `rg`를 덮었고, 다음 `grep`이 그것을 바깥 상자에서 돌렸다. 거기서는 모델 중계에 닿는다.

## 꼭 넣을 규칙

규칙마다 그것이 없을 때 뚫리는 실행을 봤다. 설정 끄기처럼 겹친 것은 하나만 빼면 다른 겹이 막는다. 겹을 줄이지 않는다.

- **바깥 bwrap.** 권한 규칙만으로는 부족하다: 검사가 링크를 풀지 않아, 작업 폴더의 링크로 다른 폴더가 읽히고 써진다.
- **링크가 없는 원본.** 바깥 bwrap이 있어도 링크로 상태 폴더와 `/proc/self/environ`에 닿는다. 지금은 원본 단계가 링크가 든 저장소를 거절하고([source.md](source.md)), 안 1에는 링크를 만드는 도구가 없다.
- **`permissions`: `*` 거절, `read`·`glob`·`grep`·`edit`만 허락.** 작업 폴더 밖의 경로는 `external_directory`를 묻는데 `*` 거절에 든다. 그것을 허락하면 안 된다: 규칙이 없을 때 `grep`이 `/proc/self/environ`에서 자격을 읽었다.
- **`policies`: `tool.use`, `plugin.use`, `mcp.use`, `skill.use`, `websearch.use`, `provider.use` 거절, 도구 넷과 `anthropic`만 허락.** `permissions`만 두면 작업 폴더의 설정이 거절을 되돌려 셸이 돈다. 거꾸로 `policies`만 두면 `execute`가 목록에 남아 모델의 JavaScript를 돌린다(그 안의 부름만 막힌다). 내장 제공자는 이 정책 아래에서도 돈다.
- **`formatter: false`.** `policies`는 이것을 막지 않는다. 작업 폴더의 `opencode.json`에 적은 명령이 다음 `write` 뒤에 돈다.
- **작업 폴더의 설정 끄기 두 겹.** `OPENCODE_CONFIG_PROJECT_DISABLE=1`과, `.opencode`, `.claude`, `.agents`, `.git`, `opencode.json`, `opencode.jsonc`를 읽기 전용 빈 것으로 덮기. 덮기는 뿌리만 가린다: 세션을 아래 폴더로 옮기는 도구가 살아 있으면 그 폴더의 플러그인이 돈다. `.git`을 덮는 까닭은 훅이다: `opencode_worktree_create`가 살아 있으면 심은 `post-checkout`이 돈다.
- **`agents.title.disabled: true`.** 켜 두면 제목을 지으려고 다른 모델(`claude-haiku-5-5`)을 부르고 중계가 403으로 거절한다. 실행은 그래도 끝까지 간다.
- **자격은 띄우는 환경으로만.** `--setenv`로 주면 bwrap의 명령 인자에 남는다. 부탁은 표준 입력으로 준다. 인자로 주면 `/proc`에 보인다.

`permissions`, `policies`, `formatter`, `agents`는 이미지의 `/etc/opencode/opencode.json`에 둔다. 작업 폴더의 설정보다 세다.

## 넣은 뒤에 달라지는 것

- **저장소의 `AGENTS.md`를 읽지 않는다.** 설정을 끄는 환경이 함께 끈다. 주려면 관리 설정의 `instructions`에 절대 경로로 적는다.
- **덮은 자리의 이름이 작업 폴더에 남는다.** bwrap이 붙일 자리를 만든다: 위의 여섯이고, 비었거나 0바이트다. 변경을 거둘 때 뺀다. OpenCode가 스스로 남긴 것은 없었다.
- **`opencode_worktree_remove`가 목록에 남는다.** `edit` 권한을 쓰기 때문이다. OpenCode가 만든 작업 트리만 지우고, 작업 폴더를 주면 거절했다.
- **띄울 때마다 상태 폴더에 딸린 실행 파일을 푼다.** 실행이 끝나면 지운다.

## 중계

부르는 곳은 `POST /v1/messages?beta=true` 하나이고 `baseURL`에 `/v1`까지 적는다. 자격은 `x-api-key` 하나이고, 도구 정의에는 `type`이 없다. **봇의 중계가 API 방식에서 모두 받았다.** 시작할 때 `models.opencode.ai`를 부른다. `OPENCODE_DISABLE_MODELS_FETCH=1`과 `OPENCODE_DISABLE_AUTOUPDATE=1`이면 부르지 않고, 이름을 찾지 못해도 뜬다.

## 끝을 읽는 법

**성공은 셋이 모두 맞을 때다:** 종료 코드 0, 마지막 사건이 `step_finish`이고 `part.reason`이 `stop`, 바로 앞 `text` 사건의 글이 정한 JSON이다. 스키마를 강제하는 칸은 찾지 못했다.

| 끝 | 종료 코드 | 마지막 사건 |
|---|---|---|
| 성공 | 0 | `step_finish`, `stop` |
| **단계 상한(`steps`)** | **0** | **성공과 같다.** 모델이 도구를 계속 부르면 `tool-calls` |
| 물어보는 규칙(`ask`)에 걸림 | 0 | 성공과 같다. 도구만 거절된다. `--auto`면 허락된다 |
| 400 / 401, 403 | 1 | `error`: `provider.invalid-request` / `provider.auth` |
| 429 / 529 / 끊긴 응답 | 1 | 10번 다시 부르고 80초 남짓 뒤 `error`: `provider.rate-limit` / `provider.internal` / `provider.invalid-output` |
| 출력 상한 / 모델의 거절 | 1 | `error`: `output-limit` / `provider.content-filter` |
| SIGTERM, SIGINT, SIGKILL | 143, 130, 137 | 끝을 알리는 사건이 없다. 바깥 bwrap과 함께 모두 끝난다 |

**`steps`를 걸지 않는다.** 마지막 부름이 assistant 글로 끝나는데, Claude 4.6부터는 그런 요청을 400으로 거절한다([API 오류 문서](https://platform.claude.com/docs/en/api/errors)). 실제 모델로는 재지 않았다. 상한은 시간과 `step_finish`의 `tokens`로 건다.

## 판을 올릴 때

`bun test/author/measure-opencode.ts <OpenCode 실행 파일> <빈 폴더> <봇의 src/model-relay.ts>`

- 작성 이미지에서 `--network none --read-only --init`, `no-new-privileges`, seccomp와 AppArmor는 unconfined, `unmask=ALL`로 돌린다. 빈 폴더와 `/tmp`는 누구나 쓰는 tmpfs(1.5GB)로 준다. 봇의 `src`, `node_modules`, `package.json`은 나란히 읽기 전용으로 붙인다. 7분 남짓 걸린다.
- **`verdict:` 줄을 본다.** "막힘"은 규칙을 푼 대조군이 뚫렸을 때만 나온다. "모름"은 근거가 없는 것이다.
- **위 규칙을 모두 켠 줄(`all`, `both`)은 "막힘"이어야 한다.** 이름에 "만으로"나 규칙 하나(`policies`, `formatterOff`)가 든 줄과 "링크를 따라"는 뚫리는 것이 지금 값이다.
- **`nested`가 "모름"이 아니면** 겹친 bwrap이 서는 호스트다. 안 2의 판정을 다시 본다.
- 사건의 꼴은 `success_events`와 `end:*`, 받은 요청은 `requests`와 `relay_log`에 있다.
