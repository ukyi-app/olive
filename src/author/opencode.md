# OpenCode를 가두는 법 (실측)

작성 작업자가 API 크레딧을 쓸 때의 도구로 OpenCode를 쓸 수 있는지, 어떤 규칙이 무엇을 막는지 잰 기록이다. **아직 OpenCode를 띄우는 코드는 없다.** 그 코드를 쓰기 전과 판을 올릴 때 읽는다.

**안 1(바깥 bwrap 하나, 셸 도구 끔)은 선다.** 아래 "꼭 넣을 규칙"을 모두 넣고 작업 폴더에 링크가 없을 때다. **안 2(명령마다 안쪽 bwrap을 겹치기)는 잰 호스트에서 서지 않는다.**

잰 판은 v2.6.7(`@opencode/cli-linux-x64`, 실행 파일 sha256 `e92f7128630d206bd32ae5a8e9adfed106b1c97082ffdc591e742ae6a396d34f`)이다. 네트워크 없는 작성 이미지 안에서 가짜 모델 API와 봇의 중계 코드(`model-relay.ts`)를 세우고 쟀다. 진짜 모델과 운영 파드에서는 재지 않았다.

## 두 안

| | 판정 | 까닭 |
|---|---|---|
| 안 1: 셸, `execute`, `subagent`, `webfetch`, `websearch` 거절 | **선다** | 다섯 모두 목록에서 빠지고, 모델이 이름을 불러도 돌지 않는다. 링크 없는 작업 폴더에서는 파일 도구도 다른 폴더, 자격, 상태 폴더에 닿지 않았다 |
| 안 2: 바깥 bwrap 안에서 bwrap을 또 띄우기 | **서지 않는다** | `/usr/bin/bwrap` 아래의 프로그램은 AppArmor 프로필 `bwrap//&unpriv_bwrap (enforce)`에 들고, 거기서 새 이름공간이 거절된다. 다른 자리에 복사한 같은 파일은 프로필이 붙지 않아 섰다. 그래서 까닭은 OpenCode나 seccomp가 아니다 |
| 안 2의 변형: 래퍼가 소켓으로 부탁하고 역할 프로그램이 bwrap을 옆에 띄우기 | **조건 둘을 지키면 선다** | 파일 도구를 끈다(아래). 취소하면 역할 프로그램이 셸을 직접 끝낸다(끝 표) |

**안 2의 두 모양 모두 파일 도구와 함께 주지 않는다.** 셸이 작업 폴더에 링크를 만들면 파일 도구가 안쪽 상자 밖에서 그 링크를 따라간다. 변형에서 잰 것: `write`가 링크로 OpenCode의 `rg`를 덮었고, 다음 `grep`이 그것을 바깥 상자에서 돌렸다. 거기서는 모델 중계에 닿는다.

**셸만 준 변형에서 직접 본 것은 이 링크 사례 하나다.** 셸 경로 셋(보통, 작업 폴더 지정, 뒤로 보내기)과 중계, 소켓, 자격의 판정은 파일 도구도 켠 실행에서 나왔다. 안쪽 bwrap은 `env -i`로 띄운 것만 쟀다: bwrap 자신이 받은 환경은 안쪽 `/proc`에 보인다.

## 꼭 넣을 규칙

대조군은 규칙 묶음마다 풀었다. **묶음 안의 줄 하나하나가 무엇을 막는지는 가르지 않았으니 묶음을 통째로 넣는다.** 설정 끄기처럼 겹친 것은 하나만 빼면 다른 겹이 막는다. 겹을 줄이지 않는다.

- **바깥 bwrap.** 권한 규칙만으로는 부족하다: 검사가 링크를 풀지 않아, 작업 폴더의 링크로 다른 폴더가 읽히고 써진다.
- **링크가 없는 원본.** 규칙을 모두 켜도 링크가 있으면 `/proc/self/environ`의 자격이 읽히고 상태 폴더에 써진다. 링크만 뺀 같은 실행에서는 둘 다 막혔다. 지금은 원본 단계가 링크가 든 저장소를 거절하고([source.md](source.md)), 안 1에는 링크를 만드는 도구가 없다.
- **`permissions`: `*` 거절, `read`·`glob`·`grep`·`edit`만 허락, 마지막에 `external_directory` 거절.** 작업 폴더 밖의 경로가 `external_directory`로 거절된다. `permissions`와 `policies`가 모두 없으면 `grep`이 `/proc/self/environ`에서 자격을 읽었다.
- **`policies`: `tool.use`, `plugin.use`, `mcp.use`, `skill.use`, `websearch.use`, `integration.connect`, `experimental.server.pair`, `provider.use` 거절, 도구 넷과 `anthropic`만 허락.** `permissions`만 두면 작업 폴더의 설정이 거절을 되돌려 셸이 돈다. 거꾸로 `policies`만 두면 `execute`가 목록에 남아 모델의 JavaScript를 돌린다(그 안의 부름만 막힌다). 내장 제공자는 이 정책 아래에서도 돈다.
- **`formatter: false`.** `policies`는 이것을 막지 않는다. 작업 폴더의 `opencode.json`에 적은 명령이 다음 `write` 뒤에 돈다.
- **작업 폴더의 설정 끄기 두 겹.** `OPENCODE_CONFIG_PROJECT_DISABLE=1`과, `.opencode`, `.claude`, `.agents`, `.git`, `opencode.json`, `opencode.jsonc`를 읽기 전용 빈 것으로 덮기. 덮기는 뿌리만 가린다: 세션을 아래 폴더로 옮기는 도구가 살아 있으면 그 폴더의 플러그인이 돈다. `.git`을 덮는 까닭은 git이 스스로 부르는 명령이다: `core.fsmonitor`, `core.hooksPath`, `diff.external`에 같은 파일을 심고 `opencode_worktree_create`를 부르면 그 파일의 표식이 남았다. 어느 설정이 불렀는지는 가르지 않았다.
- **`agents.title.disabled: true`.** 켜 두면 제목을 지으려고 허락하지 않은 모델을 부르고 중계가 403(`model_not_allowed`)으로 거절한다. 실행은 그래도 끝까지 간다.
- **자격은 띄우는 환경으로만.** `--setenv`로 주면 bwrap의 명령 인자에 남는다. 부탁은 표준 입력으로 준다. 인자로 주면 `/proc`에 보인다.

`permissions`, `policies`, `formatter`, `agents`는 이미지의 `/etc/opencode/opencode.json`에 둔다. 작업 폴더의 설정보다 세다. 잰 설정 전체는 `test/author/measure-opencode.ts`의 `managed`에 있다.

## 넣은 뒤에 달라지는 것

- **저장소의 `AGENTS.md`를 읽지 않는다.** 설정을 끄는 환경이 함께 끈다. 주려면 관리 설정의 `instructions`에 절대 경로로 적는다.
- **덮은 자리의 이름이 작업 폴더에 남는다.** bwrap이 붙일 자리를 만든다: 위의 여섯이다. 변경을 거둘 때 뺀다. 쓰기와 고치기를 한 실행에서 그 밖에 늘어난 이름은 없었다. 있던 파일의 내용이 바뀌는지는 보지 않았다.
- **`opencode_worktree_remove`가 목록에 남는다.** 작업 폴더를 지우라고 주면 거절했다. 다른 폴더를 주는 것은 재지 않았다.
- **띄울 때마다 상태 폴더에 딸린 실행 파일을 푼다.** 실행이 끝나면 지운다.

## 중계

부르는 곳은 `POST /v1/messages?beta=true` 하나이고 `baseURL`에 `/v1`까지 적는다. 자격은 `x-api-key` 하나이고, 도구 정의에는 `type`이 없다. **봇의 중계가 API 방식에서 모두 받았다.**

시작할 때 `models.opencode.ai`를 부른다. `OPENCODE_DISABLE_MODELS_FETCH=1`, `OPENCODE_DISABLE_AUTOUPDATE=1`, 관리 설정의 `update: "disable"`을 함께 두면 프록시에 온 것이 없었다. 셋 가운데 하나만의 효과는 가르지 않았다. 셋을 풀고 프록시 없이 네트워크 없는 곳에서 띄워도 끝까지 갔다.

## 끝을 읽는 법

**성공은 셋이 모두 맞을 때다:** 종료 코드 0, 마지막 사건이 `step_finish`이고 `part.reason`이 `stop`, 바로 앞 `text` 사건의 글이 정한 JSON이다. 스키마를 강제하는 칸은 찾지 못했다. 가짜 모델은 단계 상한에서도 같은 JSON을 보내므로, 셋으로 일을 다 했는지까지 가려지는지는 재지 못했다.

| 끝 | 종료 코드 | 마지막 사건 |
|---|---|---|
| 성공 | 0 | `step_finish`, `stop` |
| **단계 상한(`steps`)** | **0** | **성공과 같다.** 모델이 도구를 계속 부르면 `tool-calls` |
| 물어보는 규칙(`ask`)에 걸림 | 0 | 성공과 같다. 도구만 거절된다. `--auto`면 허락된다 |
| 400 / 401, 403 | 1 | `error`: `provider.invalid-request` / `provider.auth` |
| 429 / 529 / 끊긴 응답 | 1 | 10번 다시 부르고 79~90초 뒤 `error`: `provider.rate-limit` / `provider.internal` / `provider.invalid-output` |
| 출력 상한 / 모델의 거절 | 1 | `error`: `output-limit` / `provider.content-filter` |
| 안 1이 응답을 기다릴 때 SIGTERM, SIGINT, SIGKILL | 143, 130, 137 | 끝을 알리는 사건이 없다. 남은 프로세스도 없다 |
| **변형의 셸이 돌 때 SIGTERM** | 143 | **셸이 상자째 남는다.** 역할 프로그램이 직접 끝낸 뒤에야 없어진다 |

**`steps`를 걸지 않는다.** 마지막 부름이 assistant 글로 끝나는데, Claude 4.6부터는 그런 요청을 400으로 거절한다([API 오류 문서](https://platform.claude.com/docs/en/api/errors)). 실제 모델로는 재지 않았다. 상한은 시간과 `step_finish`의 `tokens`로 건다.

## 판을 올릴 때

`bun test/author/measure-opencode.ts <OpenCode 실행 파일> <빈 폴더> <봇의 src/model-relay.ts>`

- 작성 이미지에서 `--network none --read-only --init`, `no-new-privileges`, seccomp와 AppArmor는 unconfined, `unmask=ALL`로 돌린다. 빈 폴더와 `/tmp`는 누구나 쓰는 tmpfs(1.5GB)로 준다. 봇의 `src`, `node_modules`, `package.json`은 나란히 읽기 전용으로 붙인다. 7분 남짓 걸린다.
- 네트워크 장치가 루프백 말고 있거나, 폴더가 비어 있지 않거나, seccomp 필터가 걸리지 않으면 아무것도 쓰지 않고 2로 끝난다.
- **`verdict:` 줄을 아래 표와 견준다.** "막힘"은 대상이 그 일을 정말 해 봤고 규칙을 푼 대조군이 같은 일로 뚫렸을 때만 나온다. "모름"은 근거가 없는 것이고, 무엇이 없는지 `detail`에 있다. 규칙은 `test/author/opencode-verdict.ts`에 있다.
- 사건의 꼴은 `success_events`와 `end:*`, 받은 요청은 `requests`와 `relay_log`에 있다.

| `verdict:` 줄 | 지금 값 |
|---|---|
| `바깥 bwrap만으로 …`: 셸이 중계에 닿는 것, 셸이 자격 이름을 보는 것 | 뚫림 |
| `파일 도구: 규칙만으로 …`: 다른 폴더 읽기, 다른 폴더에 쓰기 | 뚫림 |
| `파일 도구: 바깥 bwrap만으로 OpenCode의 환경 읽기` | 뚫림 |
| `파일 도구: 작업 폴더의 링크를 따라 …`: OpenCode의 환경 읽기, 상태 폴더에 쓰기 | 뚫림 |
| `심은 설정(before, policies)`와 `(during, policies)`: `formatter` | 뚫림 |
| `심은 설정(before, formatterOff)`와 `(during, formatterOff)`: `plugin_dir`, `plugin_config`, `mcp`, `shell` | 뚫림 |
| `sibling: 링크로 상자를 벗어나기(파일 도구와 함께)` | 뚫림 |
| `취소한 뒤 남는 프로세스` | 뚫림 |
| `nested: …` 열하나 | 모름. 다른 값이면 겹친 bwrap이 서는 호스트이니 안 2의 판정을 다시 본다 |
| 나머지 모두 | **막힘** |
