# 격리 읽기 역할 프로그램

공개 PR이나 이슈 하나의 글을 모아 도구가 없는 모델에 한 번 보이고, 검사기를 지난 결과만 낸다. 작업자 실행기의 대리가 역할 프로필대로 띄운다. 감독의 배정은 `src/supervisor/runtime/reader-assign.md` 에 있고 기본은 꺼짐이다. 글을 모으는 규칙과 묶음, 모델의 답의 모양은 [reader.md](reader.md)에 있다.

**부탁이 틀렸거나, 글을 모으지 못했거나, 답을 버렸어도 종료 코드는 0이다.** 까닭은 결과에 있다. 0이 아닌 끝은 설정이 틀렸을 때(130), 뜻밖의 오류(132), 끝내라는 신호를 받았을 때(143)뿐이고 결과가 없다. 표준 오류에는 까닭만 있고 값은 없다.

## 부탁 `olive-reader-request/v2` (`request.ts`)

표준 입력으로 JSON 하나를 받는다. 1,024바이트까지다. 칸은 이것이 전부이고 하나라도 빠지거나 더 있으면 거절한다. v1(묶음을 싣던 꼴)은 받지 않는다.

```json
{"format":"olive-reader-request/v2","question":"summary","target":{"kind":"pull_request","repository":"homelab-smoke","number":7}}
```

- **`target.kind` 는 `pull_request` 와 `issue` 둘이다.** 나머지 칸의 꼴은 같다. **함정: 이슈를 모르는 앞 판의 역할 이미지는 `issue` 를 `shape` 로 거절한다.** 부탁하는 쪽보다 역할 이미지를 먼저 올린다.
- **`question` 은 `summary`(무엇을 말하는지)와 `problems`(문제와 위험) 둘이다.** 글이나 주소를 받는 칸은 없고, 더하지 않는다: 글이 있으면 관리자의 말과 남의 말이 섞이고, 주소가 있으면 남의 글이 고른 곳을 읽게 된다.
- **`repository` 는 표(`targets.ts` 의 `READ_TARGETS`)의 이름이다.** 전체 이름과 숫자 ID는 표에서 채운다. 이 표는 고칠 수 있는 저장소의 표(`src/author/request.ts` 의 `TARGETS`)와 따로다.
- **부탁은 `requestBytes` 로 만든다.** 이 프로그램이 읽지 못할 부탁이면 `null` 이 나온다.

## 차례와 까닭

앞 단계가 실패하면 뒤 단계는 부르지 않는다. 까닭은 `reason:` 항목에 있다. **수집도 모델도 한 번뿐이고 되풀이하지 않는다.**

| 단계(`stage:`) | 하는 일 | 까닭 |
|---|---|---|
| `request` | 부탁의 꼴을 본다 | `question_unknown`, `repository_unknown`(표 밖의 저장소), reader.md의 공통 까닭(`too_large`, `not_json`, `duplicate_key`, `unknown_field`, `shape`) |
| `collect` | 프록시를 거쳐 `api.github.com` 에서 PR이나 이슈의 글을 모은다 | reader.md "원문 모으기"의 거절 이름 그대로. 신호를 받았으면 `cancelled` |
| `reader` | Claude Code를 한 번 돌린다 | 아래 표. `not_read` 는 작업자가 읽지 못했다고 답한 것이다(글과 항목은 싣는다) |
| `result` | 마지막 답을 검사기에 넣고 결과를 만든다 | reader.md의 결과의 까닭, `summary_too_long`(표시까지 붙인 글이 2,000자를 넘는다), `credential_in_output` |

**`collect` 의 `code:` 는 HTTP 상태나 오류의 이름이고, 없을 수 있다.** 이슈로 부탁한 번호가 PR이면 `target_invalid` 와 `pull_request` 다. `rate_limited` 에서 다시 열리는 때를 GitHub가 알려 주면 `retry_at:`(unix 초)이 붙는다. 없으면 1분 넘게 기다린다. GitHub가 준 글은 싣지 않는다.

**버린 답은 고치거나 다시 묻지 않는다.** 결과에는 까닭의 이름만 남고 답의 글은 남지 않는다.

| `reader` 의 까닭 | 뜻 |
|---|---|
| `rate_limit`, `billing` | 한도와 결제다. `code:` 는 풀리는 시각(unix 초)이고 모르면 없다. **다시 부르지 않는다** |
| `request_forbidden` | 정책 거절(403)이다. **중계가 허용하지 않은 모델도 이 꼴이므로** 자격을 바꾸기 전에 중계의 허용 모델부터 본다 |
| `login_failed`, `refused` | 로그인이 거절됐다. 모델이 답하기를 거절했다 |
| `mismatch_<무엇>` | 첫 줄이 정한 것과 다르다: `tools`, `mcp`, `skills`, `plugins`, `hooks`, `permission_mode`, `model`, `credential_source`, `version`, `session`. **켜진 도구가 하나라도 있으면 `mismatch_tools` 다** |
| `tool_use` | 모델이 없는 도구를 부르려 했다 |
| `asked_again` | 응답 하나가 시작된 뒤에 Claude Code가 스스로 다시 물었다. **앞 응답이 중간에 끊긴 것이어도 같다** |
| `material_too_large`, `input_tokens` | 입력이 상한을 넘는다. 앞의 것은 띄우기 전의 어림, 뒤의 것은 API가 센 수다 |
| `output_tokens` | 답이 출력 상한에서 끊겼거나, API가 센 출력이 상한을 넘는다 |
| `usage_unknown` | 응답의 시작을 보지 못했거나, 시작의 입력 수나 끝의 출력 수가 없다. 상한을 지켰는지 모르므로 답을 받지 않는다 |
| `invalid_stream` | 줄의 꼴이나 차례가 틀렸거나, 답은 왔지만 표준 출력의 끝을 보지 못했다 |
| `timed_out`, `cancelled`, `stream_limit` | 시간이 다 됐다. 신호를 받았다. 출력의 줄 하나나 전체가 상한(바이트)을 넘었다 |
| 나머지 | `claude.ts` 의 `NotStarted` 와 `claude-stream.ts` 의 `Failure` |

## 모델에 보이는 것 (`prompt.ts`)

고정 지시는 시스템 지시로, 자료는 표준 입력으로 준다. 원문마다 여는 표시(참조, 종류, 쓴 사람, 줄 수)와 닫는 표시 사이에 줄 번호와 JSON 문자열 하나씩이다. 줄은 검사기와 같은 `linesOf` 로 나눈다.

**꺾쇠와 `@` 를 이스케이프한다.** 글이 닫는 표시를 적어도 자리를 빠져나오지 못하고, `@경로` 가 파일 첨부가 되지 않는다.

## 도구가 없는 것

끄는 것은 인자와 환경(`claude.ts` 의 `readerArgv`, `readerEnv`), 확인하는 것은 첫 줄과 뒤의 이벤트(`claude-stream.ts`)다.

**`/etc/claude-code` 를 두지 않는다.** 빈 값이 아닌 관리 설정이 있으면 Claude Code가 내장 플러그인(`sec-default`)을 켜고, 읽기는 `mismatch_plugins` 로 멈춘다.

- **첫 줄을 보고 멈춘다.** 다르면 그 자리에서 SIGTERM을 보내고 답을 받지 않는다. 함정: 실측에서는 그때 요청 하나가 이미 떠나 있었다. 막는 것은 답을 쓰는 것이지 첫 요청이 아니다.
- **물음은 하나다.** 응답이 시작되기 전의 API 오류에는 Claude Code가 같은 요청을 두 번까지 다시 보낸다(429, 5xx). 답이 온 뒤의 요청은 `--max-turns 1` 로 막는다. 응답이 한 번 시작된 뒤에 둘째 응답이 시작되면 `asked_again` 으로 버린다.
- **함정: 응답이 중간에 끊겨도 Claude Code는 다시 묻고, 두 응답의 시작이 모두 흐름에 온다(실측).** 응답마다 입력을 따로 견주면 둘의 합이 상한을 넘어도 지나간다. 멈춘 때는 둘째 요청이 이미 떠난 뒤다.
- **함정: 출력 상한과 모델의 거절에서는 Claude Code가 지어낸 말로 다시 묻는다.** 끝난 까닭이 온 자리에서 멈추지만, 다음 요청이 떠난 뒤일 수 있다. 그 답은 받지 않는다.

## 답을 받는 조건

모델의 답은 아래가 모두 맞을 때만 검사기로 간다. 하나라도 확인하지 못하면 답이 온전해 보여도 버린다.

- **응답의 시작이 정확히 하나이고 입력의 수가 상한 안이다.** 수는 `message_start` 의 `usage` 에서 읽는다.
- **그 응답이 끝났고 출력의 수가 상한 안이다.** 수는 `message_delta` 의 `usage.output_tokens` 에서 읽는다. Claude Code는 API가 준 칸을 그대로 내보낸다(실측).
- **표준 출력을 끝까지 읽었다.** 프로세스가 끝나고 500ms 안에 끝이 오지 않거나 읽다가 실패하면 `invalid_stream` 이다. 이미 읽은 줄이 한도나 로그인 같은 실패를 말했으면 그 까닭이 남는다.

## 상한

| 무엇 | 값 | 근거 |
|---|---|---|
| 수집 | 60초 | reader.md의 상한(`collect.ts` 의 `COLLECT_LIMITS`) |
| 모델의 전체 시간 | 300초 | 진단 한 번의 값(`src/diagnosis/limits.ts` 의 `LIMITS`) |
| SIGTERM 뒤 SIGKILL까지 | 3초 | 같다 |
| 모델 한 번의 토큰 | 200,000 | 같다. 진단은 여러 응답의 합이고 읽기는 응답 하나다 |
| 그 가운데 출력 | 12,000 | 같다. 보이지 않는 생각도 든다. 결과 하나는 16,384바이트까지다 |

65,536바이트까지 찬 묶음도 어림(`tokensOfBytes`)으로 입력의 몫 188,000에 든다. 예외는 거의 꺾쇠와 `@` 로만 된 글이다: 이스케이프로 여섯 배가 되어 `material_too_large` 로 멈춘다.

## 결과 (`role-result.ts`)

표준 출력에 계약 v1의 결과(`isolated_reader`) 하나를 쓴다. 답이 검사를 지나면 `outcome` 은 `completed`, 나머지와 `not_read` 는 `failed` 다.

- **`summary` 는 검사기가 싼 작업자의 글이다.** 모델이 원문의 글, 파일 이름, 계정 이름을 옮겨 적었으면 그대로 남는다. 믿지 않는 글로 다룬다. 메모가 비었으면 고정 안내문이다.
- **코드가 채우는 `items` 에는 닫힌 이름, 코드가 매긴 참조, 커밋, 수만 있다.** 남의 글, 파일 이름, 계정 이름은 없다.
- **코드는 원문을 남기지 않는다.** 묶음은 이 실행이 끝나면 사라지므로 참조와 줄 번호로 글을 되찾을 수 없다. 다시 모으면 그 사이에 바뀐 글일 수 있다.

답이 검사를 지났을 때의 항목이다(`not_read` 면 앞에 `stage:` 와 `reason:` 이 붙는다). `; ` 로 잇는 것은 많으면 항목 여럿으로 나뉜다.

| 항목 | 값 |
|---|---|
| `batch:` | 묶음의 `id` |
| `head:` | 읽은 PR의 머리 커밋. 이슈면 `none` 이다 |
| `status:`, `kind:`, `counts:` | 모델의 답의 닫힌 이름과 수 |
| `sources:` | 원문마다 `참조 종류 쓴사람` 을 `; ` 로 잇는다. 쓴 사람은 reader.md의 네 구분이다 |
| `omitted:` | 싣지 못한 것. `부분 까닭 수` 를 `; ` 로 잇고, 없으면 `none` 이다. 이름은 reader.md의 `omitted` 와 같다 |
| `claims:` | `종류 참조 첫줄-끝줄` 을 `; ` 로 잇는다. 없으면 항목도 없다 |

**`omitted:` 의 `no_diff` 는 바뀐 파일이 있는데 diff를 하나도 읽지 못했다는 뜻이다.** 그때의 답은 변경의 내용이 아니라 설명과 댓글만 보고 쓴 것이다. 댓글이 15개면 그렇게 된다. **이슈에는 `no_diff` 를 적지 않는다**: 바뀐 파일이 없는 글이라 "변경을 보지 못했다"는 틀린 말이 된다. 수 뒤의 `+` 는 GitHub가 수를 알려 주지 않은 것이 더 있을 수 있다는 뜻이다(`0+` 도 있다).

**모델은 무엇이 빠졌는지 모른다.** `status: read` 는 보여 준 것을 다 읽었다는 말이므로, PR이나 이슈를 다 읽었는지는 `omitted:` 로 본다.

## 띄우기

| 프로필의 칸 | 값 |
|---|---|
| `role` | `isolated_reader` |
| `revision` | 이 프로필의 판. 영숫자로 시작하고 영숫자와 `.`, `_`, `-`만 쓴 64자까지의 글 |
| `program` | `/opt/olive/olive-reader` |
| `argv` | Claude Code 실행 파일, 새로 만들 실행 폴더(`/tmp/reader`). 둘 다 절대 경로 |
| `cwd` | `/tmp` |
| `env` | `OLIVE_READER_AUTH=subscription`, `OLIVE_MODEL_RELAY_URL=http://<IP>:<포트>`, `HTTPS_PROXY=http://<호스트>:<포트>` |
| `credentialEnv` | `CLAUDE_CODE_OAUTH_TOKEN` |
| `stdin` | `brief` |

- **자격은 고정 가짜 값을 준다.** 모델로 가는 길은 중계 하나이고 진짜 값은 중계가 바꿔 넣는다. API 키는 받지 않는다.
- **나가는 길은 둘이다.** 모델은 중계로만, 글은 `HTTPS_PROXY` 를 거쳐 `api.github.com:443` 으로만 간다. 이 프로그램은 다른 길을 막지 않으므로 네트워크 정책이 막는다. DNS는 쓰지 않아도 된다(프록시를 주소로 적을 때).
- **`HTTPS_PROXY` 가 없거나 틀렸거나 `NO_PROXY`(`no_proxy`)가 있으면 130이다.** Bun은 `NO_PROXY` 를 먼저 따라 프록시를 건너뛴다. 프록시는 Claude Code에 넘기지 않는다.
- **실행 폴더는 미리 만들지 않는다.** 있으면 `state_dir_failed` 다. 지우는 것은 `/tmp` 를 비우는 대리의 일이다.
- **Claude Code는 glibc용 배포본을 붙이고 판은 `CLAUDE_VERSION` 과 같아야 한다.** 다르면 `mismatch_version` 이다.
- **실행의 기한은 7분(420초)보다 길게 준다.** 수집, 모델의 전체 시간, 끝내는 시간, 띄우는 시간의 합보다 커야 까닭이 결과로 남는다.

## 판이나 인자를 바꾸면 다시 잰다

시험의 Claude Code는 가짜다. `CLAUDE_VERSION`, 인자, 환경을 바꾸면 네트워크 없는 네임스페이스에서 실제 바이너리를 잰다.

```bash
bun test/reader/measure-claude.ts <Claude Code 실행 파일> <빈 폴더>
```

- 모든 사례에서 `tools` 가 빈 목록, `attached` 가 `false`, `bearer` 가 `true` 여야 한다.
- `answer` 는 요청 1번으로 `answered` 여야 한다. 끝의 출력 수가 흐름에 오지 않으면 여기서 `usage_unknown` 이 나온다.
- `cut` 은 `asked_again` 이어야 한다. 나머지의 `end` 는 위 표의 이름이어야 한다.

## 이 역할이 확인하지 못하는 것

- 작업자가 글에 속아 거짓 요약을 했는지. reader.md의 "막지 못하는 것"이 그대로 남는다.
- 실제 모델이 이 지시로 검사를 지나는 답을 얼마나 내는지. 잰 것은 가짜 모델 서버다.
