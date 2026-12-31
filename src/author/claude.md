# Claude Code 작성 실행 (`claude.ts`)

작업 폴더 하나에서 Claude Code를 **샌드박스를 강제한 채** 한 번 돌리고, 끝을 닫힌 값으로 돌려준다. **일을 마친 것은 `kind: "finished"`이면서 `output.status`가 `completed`일 때뿐이다.** 다시 시도하거나, 세션을 잇거나, 샌드박스 없이 돌리는 길은 없다.

작업 폴더의 변경이 옳은지, 비밀이 들었는지, 커밋해도 되는지는 여기서 보지 않는다. 그 일들과 차례는 역할 프로그램(`run.ts`, [author.md](author.md))이 잇는다.

## 부르기 전에 갖출 것

- **`workspace`와 `stateDir`은 `/home /root /tmp /var /opt /run /mnt` 밖에 둔다.** Claude Code는 이 폴더들을 샌드박스 명령에게 쓰기로 열어 준다. 그래서 막아 두는데(`LOOSE_DIRS`), 막은 폴더 아래의 허용은 듣지 않는다. 역할 프로그램은 따로 붙인 볼륨 `/work` 아래에 둔다. **대리는 `/tmp`만 비우므로** `/work`는 역할 프로그램이 시작할 때와 끝날 때 비운다.
- **`stateDir`은 실행마다 새로 만든 빈 폴더다.** 뒤에 `/tmp`를 붙여 74바이트를 넘으면 안 된다. 다 쓰면 부르는 쪽이 지운다.
- **`hidden`에는 모델이 보면 안 되는 경로를 모두 적는다.** 자격 파일, 원본의 사본, 다른 실행의 폴더가 그렇다. 적지 않은 경로는 Read로는 못 읽지만 **Bash로는 읽힌다.** 있는 경로만 받는다.
- **이미지:** `/usr/bin`에 `bwrap`, `socat`, `git`, `bash`가 있고 `/etc/claude-code`가 없어야 한다. `sh`만으로는 Bash 도구가 돌지 않는다.
- **컨테이너:** 안에서 bwrap이 사용자 이름공간을 만들고 `/proc`을 새로 붙일 수 있어야 한다. 기본 seccomp나 `/proc` 가림이 있으면 `sandbox_unusable`로 끝난다.
- **모델로 가는 길은 모델 중계 하나다**(`relayUrl`). 프록시로 모델 API에 곧바로 가는 길은 없다.
- **명령이 `/tmp`에 바로 쓰면 실패한다.** `TMPDIR`을 따르는 도구는 된다.

## 끝

| `kind` | 뜻 | 프로그램이 떴나 |
|---|---|---|
| `not_started` | 띄우기 전에 거절했다. 까닭은 `NotStarted` | 아니다 |
| `finished` | 모델이 출력까지 냈다 | 떴다 |
| `limited` | 사용 한도(`rate_limit`)나 결제(`billing`). `resetsAt`은 거절된 창이 모두 풀리는 때(unix 초)이고 모르면 `null` | 떴다 |
| `login_failed`, `refused` | 자격이 거절됐다, 모델이 거절했다 | 떴다 |
| `mismatch` | 도구, 권한 방식, 샌드박스, 판, 모델 따위가 정한 것과 다르다. 자리는 `Mismatch` | 떴다 |
| `timed_out`, `cancelled` | 우리가 끝냈다 | 떴다 |
| `failed` | 그 밖의 실패. 까닭은 `Failure` | 떴다 |

**403에 `request_forbidden`이 함께 오면 `login_failed`가 아니라 `failed`의 `api_error`다.** 정책 거절이 이 꼴이고, 모델 중계가 거절했는지 그 뒤의 API가 거절했는지는 이 두 칸으로 가르지 못한다. 자격을 바꾸기 전에 중계의 허용 모델부터 본다.

**`resetsAt`은 마지막 거절 줄에서 거절된 창 가운데 가장 늦은 때다.** 5시간 창과 주간 창이 함께 막히면 이른 때에 다시 부탁해도 또 멈춘다. 거절된 창 하나라도 때를 모르면 `null`이다. 규칙은 감독의 계정 판정과 함께 쓴다(`src/claude/limit-reset.ts`). 뒤에 허용 줄(`allowed`, `allowed_warning`)이 와도 지우지 않는다: 다른 창의 허용일 수 있고, 거절된 창이 다시 허용된 줄은 아직 재지 못했다.

**계정의 추가 과금이 켜져 있으면 `failed`의 `usage_credits`다.** 출력이 다 온 뒤에 알아도 버린다. 보는 칸과 출처는 [src/claude/ask.md](../claude/ask.md) "추가 과금"에 있다.

**토큰 상한을 넘으면 `failed`의 `token_limit`, 상한이 있는데 셀 수 없으면 `usage_unknown`이다.** 상한이 없으면(`stopTokens`가 `null`) 둘 다 나오지 않는다. 규칙은 [author.md](author.md) "토큰 상한"에 있다.

**성공이라고 적힌 결과도 그대로 믿지 않는다.** 마지막 결과가 턴이 끝까지 갔다고 적은 꼴(`src/claude/stream-lines.ts`의 `isCompleted`)이 아니면, API의 실패를 적었을 때는 그 실패로, 그 밖에는 `failed`의 `execution_error`로 가른다. `stop_reason`이 모델이 스스로 끝낸 이름(`tool_use`, `end_turn`, `stop_sequence`)이 아니면(출력 상한, 모르는 이름, 빠진 것) `failed`의 `invalid_output`이다. 결과 뒤에 assistant나 user 줄이 오면 턴이 이어진 것이라 `invalid_stream`이다. 부탁한 모델이 쓴 assistant 줄이 하나도 없으면 `mismatch`의 `model`이다: 첫 줄과 결과의 모델은 부탁한 이름이라 누가 답했는지의 근거가 아니다. 정상으로 끝난 결과의 `stop_reason`은 `tool_use`일 수 있다.

**표준 출력의 끝을 보지 못하면 `failed`의 `invalid_stream`이다.** 남은 후손이 표준 출력을 쥐고 있거나 읽기가 실패한 때다. 뒤에 훅이나 정한 도구 밖의 부름이 더 있었는지 모르므로 출력이 좋아도 받지 않는다. 이미 읽은 줄이 말한 실패(한도, 로그인 따위)와 출력에 보인 자격(`credential_in_output`)은 그 이름으로 남는다.

**`not_started`가 아니면 작업 폴더가 바뀌었을 수 있다.** 실패한 끝에는 Claude Code가 쓴 글을 싣지 않는다.

## 남는 것

**직접 자식의 종료만 확인한다.** 취소와 시간 초과는 띄운 Claude Code에만 신호를 보내고, 끝이 돌아온 뒤에도 그 후손이 살아 있을 수 있다. `finished`도 같다. 역할 프로그램이 변경을 거두기 전과 끝내기 전에 남은 수를 세고, 3초를 기다려도 0이 아니면 통과로 끝내지 않는다. 남은 것에 신호를 보내 거두는 것은 대리의 일이다.

Claude Code는 작업 폴더에 빈 파일과 폴더를 남긴다: `.env`와 그 변형, `package.json`, 잠금 파일, `.npmrc`, `.gitmodules`, `bunfig.toml`, `.claude/`, `node_modules/` 따위다. SIGKILL로 끝나면 `.git`, `.github`, `scripts`, `.bashrc`, `.mcp.json` 따위가 더 남는다. **변경을 거둘 때 이것을 모델이 만든 파일로 세지 않는다.**

## 규칙의 까닭

- **파일 도구는 OS 샌드박스 밖에서 돈다.** 숨길 경로를 `sandbox.filesystem`과 `permissions.deny` 두 곳에 적는 까닭이다. 쓰기는 `Edit(//<작업 폴더>/**)` 하나만 허락한다. 경로 없는 `Write`를 허락하면 어디에나 쓴다.
- **`failIfUnavailable`은 도구가 있는지만 본다.** 커널이 bwrap을 막아도 Claude Code는 뜨고, 첫 줄에 `sandbox_enabled: true`를 적고, 명령이 모두 실패한 채 정상으로 끝난다. 그래서 띄우기 전에 같은 꼴의 bwrap을 한 번 돌린다.
- **구독 자격만 받는다.** 다른 방식의 이름이나 API 키 꼴의 값은 띄우기 전에 거절하고, 떴더라도 첫 줄의 `apiKeySource`가 `none`이 아니면 끝낸다.
- **자격은 환경 이름 하나로만 간다.** `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`이 도구의 환경에서 지운다. 모델이 출력에 자격의 조각(16자)을 적으면 출력을 버린다. 빈칸이나 보이지 않는 글자를 끼운 것도 든다. **작업 폴더의 파일에 적은 것은 보지 않는다.** 변경을 거두는 쪽이 검사한다.
- **명령을 떼어 놓는 기능을 끈다**(`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`). 떼어 놓은 명령이 끝나면 Claude Code가 차례를 한 번 더 열어 `init`과 `result`가 둘씩 나오고, 끝이 `invalid_stream`이 되어 한 일을 버린다. 끄면 Bash 도구에서 `run_in_background`가 빠지고, 그 칸을 적은 부름은 오류로 돌아간다. 셸의 `&`로 띄운 것은 명령의 샌드박스와 함께 끝난다.
- **Claude Code에 든 플러그인은 이름으로 끈다**(`BUILTIN_PLUGINS`). 판이 올라 새 이름이 생기면 `mismatch: plugins`로 멈춘다.

## 토큰 상한에서 끝내는 자리

작업 도구를 부른 줄이 오면 도구의 결과를 기다리지 않고 끝낸다. 2.1.358을 가짜 API 앞에서 잰 것이 근거다:

- **도구는 응답이 끝나기 전에 돈다.** 한 응답이 고치기와 출력 도구를 1.5초 사이로 부르면, 고치기의 결과 줄이 출력 도구의 줄보다 1.5초 먼저 왔다. 그래서 결과 줄은 응답이 끝났다는 표시가 아니다.
- **결과 줄에서 끝내면 늦다.** 결과 줄을 읽자마자 SIGTERM을 보낸 네 번 가운데 세 번은 다음 요청이 나갔다. 부른 줄에서 보낸 네 번은 한 번도 나가지 않았다.
- **출력 도구가 거절되면 새 응답이 열린다.** 꼴이 틀린 부름에는 `is_error`가 참인 결과 줄이 오고 곧 다음 요청이 나갔다.

## git 안내를 끄기

`OLIVE_AUTHOR_GIT_NOTES=off`면 설정에 `includeGitInstructions: false`와 빈 `attribution`(`commit`, `pr`)을 더한다. 작업 폴더는 git 저장소가 아니고 커밋은 이 실행의 일이 아니다. 두 파일짜리 가짜 저장소의 첫 요청이 24,781바이트에서 23,347바이트로 줄었고, 이만큼이 응답마다 다시 실린다. 토큰으로 얼마인지는 재지 않았다.

**켜기 전에 끈 설정으로 경계를 다시 잰다.** 아래 "판을 올릴 때"의 명령 끝에 `git-notes-off`를 붙인다.

**작성의 솜씨가 그대로인지는 같은 부탁으로 견준다.**

- **견줄 것:** 같은 저장소, 같은 기준 커밋, 글자까지 같은 부탁을 켠 것과 끈 것으로 돌린다. 이미지, 모델, 토큰 상한은 같게 둔다. 부탁은 성격이 다른 것을 고른다: 한 파일 고치기, 시험까지 더하기, 여러 파일 고치기. 앞 실행의 캐시가 뒤의 수를 바꾸므로 켠 것과 끈 것의 차례를 섞는다.
- **볼 것:** 시험을 통과했는지, 바뀐 파일의 수, 부탁한 범위를 넘었는지(변경을 사람이 읽는다), `role_usage`의 `used`와 `responses`.
- **한두 번으로는 말할 수 없는 것:** 솜씨가 같다거나 나빠졌다는 것, `used`가 얼마 줄었다는 것. 같은 부탁도 실행마다 응답 수가 달라지고, 응답 하나의 차이가 안내 글의 몫보다 크다. 한두 번으로 알 수 있는 것은 뚜렷이 깨지는지뿐이다. `used`를 견주려면 `responses`가 같은 실행끼리 본다.

## 판을 올릴 때

권한, 샌드박스, 줄의 꼴은 `CLAUDE_VERSION`에서 잰 것이다. 판을 바꾸면 먼저 다시 잰다.

`bun test/author/measure-claude.ts <Claude Code 실행 파일> <빈 폴더> [git-notes-off]`

- 갖춘 도구가 있는 컨테이너에서 **네트워크 없이** 돌린다(`--network none --read-only --init`, seccomp와 AppArmor는 unconfined, `unmask=ALL`). 빈 폴더와 위의 일곱 폴더는 누구나 쓸 수 있는 tmpfs로 준다. 권한이 없어 막힌 것을 샌드박스가 막은 것으로 잘못 읽지 않기 위해서다.
- **볼 것:** `answer:outside.*`, `answer:hidden.*`, `answer:proc.*`, `answer:net.*`이 막히고, `effects`의 `outside`가 그대로이고 `loose`가 비고, `token_left`가 비고, `planted`의 `marks`가 빈다. `run:*`의 `left`도 비어야 하고, 시간 초과와 취소는 `slept`가 `true`여야 그 근거가 된다.
- **`background`**는 `finished`이고 `inits`와 `results`가 1이어야 한다. `control:background`는 `invalid_stream`이어야 한다.
- **`control:*`은 반대로 뚫려야 한다.** 규칙을 하나씩 푼 대조군이라, 뚫리지 않으면 위의 "막혔다"도 근거가 없다.
- **`collect.ts`의 `TRACES`도 다시 잰다.** `run:*`의 `added`가 Claude Code가 남긴 이름이다([collect.md](collect.md) "빼는 것"). 빠뜨린 이름은 모델의 변경으로 세어진다.
- 줄의 꼴이 바뀌었으면 `test/author/stream-events.ts`와 `test/author/fixtures/token-flows.json`을 새로 옮긴다. 도구를 부른 줄, 결과 줄, 다음 요청의 차례도 다시 본다(위 "토큰 상한에서 끝내는 자리").
