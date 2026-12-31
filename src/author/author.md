# 작성 역할 프로그램

부탁 하나를 받아 저장소 하나를 고치고, 정해진 시험을 통과한 변경만 묶음 하나로 낸다. 작업자 실행기의 대리가 역할 프로필대로 띄운다. **PR은 만들지 않고 GitHub 자격도 받지 않는다.** 일은 감독이 배정하고(`src/supervisor/runtime/author-assign.md`), 이미지를 쓰는 차트는 homelab의 `platform/olive`에 있고 기본으로 꺼져 있다.

**부탁이 틀렸거나 변경이 실패해도 종료 코드는 0이다.** 까닭은 결과에 있다. 0이 아닌 끝은 설정이 틀렸을 때(130), 뜻밖의 오류(132), 끝내라는 신호를 받았을 때(143)뿐이고 결과가 없다. 표준 오류에는 까닭만 있고 값은 없다.

## 부탁

표준 입력으로 JSON 하나를 받는다(16,384바이트까지). 늘 있는 칸은 이 다섯이고, 있을 수 있는 칸은 `card_paths` 하나다. 하나라도 빠지거나 다른 칸이 있으면 거절한다.

```json
{"format":"olive-author-request/v1","repository":"ukyi-app/homelab-smoke","base_commit":"<40자>","base_tree":"<40자>","request":"<관리자의 부탁>"}
```

- **저장소는 `request.ts`의 `TARGETS`에 있는 것만 받는다.** 본체의 도구 칸과 감독의 접수도 같은 목록을 쓴다. 숫자 ID와 검증 명령은 거기서 정하고 부탁에서 받지 않는다. 나머지 이름은 원본을 받기 전에 거절한다.
- **`card_paths`는 값이 `"on"` 하나다.** 있으면 봇이 확인 카드로 물을 보호 파일(`bundle.md` "보호 경로")을 고친 변경도 묶음으로 낸다. 모델의 지시도 그때만 그 파일을 고칠 수 있다고 한다(`prompt.ts`의 `CARD_INSTRUCTION`). 감독이 `OLIVE_CARD_PATHS`를 켰을 때만 싣고, 없으면 거절한다. 이 칸을 모르는 판의 프로그램은 부탁을 `request_invalid`로 거절한다.
- **`base_tree`는 부르는 쪽이 GitHub에서 읽어 준다.** 압축본에서 센 트리와 다르면 멈춘다.

## 차례와 까닭

앞 단계가 실패하면 뒤 단계는 부르지 않는다. 까닭은 `reason:` 항목에 있다.

| 단계(`stage:`) | 하는 일 | 까닭 |
|---|---|---|
| `request` | 부탁, 저장소, 자격의 종류를 본다 | `request_invalid`, `repository_refused`, `auth_not_subscription` |
| `source` | 작업 볼륨을 비우고, 압축본을 받아 풀고, 트리를 견준다 | `work_root_invalid`(볼륨의 경로가 없거나 링크를 지난다. 비우지 않았다), `work_not_cleared`, 그리고 `source.md`의 까닭(`tree_mismatch` 등) |
| `author` | Claude Code를 한 번 돌린다 | `needs_input`, `cannot_complete`, `rate_limit`(풀리는 때를 알면 `code:`와 `why:`에 싣는다. 아래 "결과"), `billing`(결제는 사람이 풀어야 한다. 때를 싣지 않는다), **`usage_credits`**(계정의 추가 과금이 켜져 있어 멈췄다. 계정 설정에서 끈 뒤 다시 부탁한다), `login_failed`, `refused`, `timed_out`, `cancelled`, `mismatch_<무엇>`, **`token_limit`**(정해 둔 토큰 상한을 넘었다), **`usage_unknown`**(상한이 있는데 쓴 토큰을 셀 수 없다. 둘 다 아래 "토큰 상한"), 그리고 `claude.ts`의 `NotStarted`와 `claude-stream.ts`의 `Failure` |
| `processes` | 남은 프로세스가 0개가 될 때까지 3초 동안 다시 센다. 이미 시작한 계수는 3초가 지나도 끝까지 기다린다. 수집 앞과 끝의 정리에서 본다 | `author_running`, `author_unknown`(세지 못했다) |
| `collect` | 바뀐 것만 묶음으로 만든다 | **`no_changes`**(실패가 아니다), 그리고 `collect.md`의 까닭 |
| `verify` | 원본과 묶음으로 새 폴더를 짓고 시험을 돌린다 | `command_failed`(`code:`는 종료 코드), `command_timed_out` 등 영수증의 `outcome`, 그리고 `verify.md`의 까닭(`secret_in_file` 등) |
| `output` | 작업 볼륨을 비우고 묶음 파일을 쓴다. 쓰는 동안 취소되면 쓴 파일을 지운다 | 없으면 통과다. `work_not_cleared`, `bundle_not_written`, `cancelled` |

**원본을 받기 시작한 뒤에는 어떻게 끝나든 같은 정리를 한 번 지난다.** 남은 프로세스가 0개인 것을 보고 작업 볼륨을 비운다. 프로세스가 남았거나 세지 못했으면 비우지 않는다: 지우는 동안 쓸 수 있다.

- 정리에 실패하면 통과, `no_changes`, 되묻기가 모두 `failed`로 바뀌고 묶음 파일을 쓰지 않는다. 되묻는 글도 싣지 않는다.
- 이미 실패한 끝은 제 까닭을 지키고 `cleanup:`에 정리의 까닭을 덧붙인다.
- 뜻밖의 오류(132)도 정리를 한 번 해 본 뒤 끝난다. 정리가 됐는지는 알리지 않는다.

## 결과

표준 출력에 계약 v1의 결과(`code_author`) 하나를 쓴다. `outcome`은 통과와 `no_changes`가 `completed`, 되묻기가 `needs_input`, 나머지가 `failed`다. `items`의 글은 이름표로 시작한다(`result.ts`).

- **`receipt 1/2:`** 영수증의 정규 JSON을 나눈 조각이다. `receiptIn`으로 잇고 `readReceipt`로 묶음과 견준다. 실패한 시험의 영수증도 온다.
- **`log: withheld`** 시험의 로그에 비밀로 보이는 글이 있어 뺐다. 로그의 글은 어느 경우에도 결과에 싣지 않는다.
- **`sandbox_traces:`, `empty_folders:`** 변경으로 세지 않고 뺀 것이다.
- **`code:`** 종료 코드, 파일 시스템의 오류 코드, 걸린 비밀의 종류 따위다. 뜻은 까닭이 정한다.
- **`file:`** 걸린 파일이 묶음의 `entries`에서 몇 번째인지다. 1부터 센다.
- **`rule:`** `protected_path`일 때 걸린 보호 목록의 글자다(예: `.github`).
- **`path:`** 기준에 있던 파일의 이름이다. 비밀로 보이면 `withheld`다. **모델이 지은 이름은 싣지 않는다:** 이름표 없는 비밀이 이름에 들면 검사가 알아보지 못한다. 폴더를 읽다 거절한 이름(링크 따위)도 그래서 없고, 그때는 `file:`도 없다.
- **`why:`** 관리자에게 그대로 전할 한 줄이다. 코드가 정한 글이고 `token_limit`과 `usage_unknown`(`run.ts`의 `WHY`), `billing`(`BILLING_WHY`), 풀리는 때를 아는 `rate_limit`(`opensAgain`)에만 붙는다. 감독은 본체의 답에 `details.why`로 싣는다. 상한의 숫자는 적지 않는다.
- **사용 한도가 풀리는 때는 둘로 싣는다:** `why:`에는 한국 시간의 글(`2027-01-15 17:00(한국 시간)쯤`, 분 아래는 올림), `code:`에는 같은 때의 unix 초다. 5시간 창과 주간 창처럼 둘 이상 막혔으면 가장 늦게 풀리는 때다. 막힌 창 하나라도 Claude Code가 때를 알려 주지 않았거나, 멈춘 때에 이미 지났거나, 32일보다 멀면 **둘 다 싣지 않는다.** 결과를 늦게 읽으면 그 사이에 지난 때일 수 있다. 수만 실으면 본체가 날짜로 셈해 말한다.
- **`cleanup:`** 실패한 뒤의 정리까지 실패했다. 값은 `author_running`, `author_unknown`, `work_not_cleared`다.
- **`model:`** 모델이 쓴 글이다(되묻는 말과 선택지, 못 한 까닭). 믿지 않는 글로 다룬다.
- **PR의 제목과 본문은 모델의 요약에서 지어 묶음에 넣는다**(`prompt.ts`의 `publication`). 본문의 맨 앞은 코드가 쓰는 `REVIEW_NOTICE`다: 현관이 긴 본문의 뒤를 자르므로 뒤에 두지 않는다.
- **묶음은 `/tmp/olive-author.bundle`(`src/executor/bundle-file.ts`의 `BUNDLE_FILE`)에 있다.** 통과한 때만 생긴다. 프로그램이 0으로 끝난 뒤, 대리가 `/tmp`를 비우기 전에 읽는다(`src/agent/agent.md`). 결과에는 참조를 적지 않는다: 참조는 실행기가 바이트에서 만든다.

## 쓴 토큰의 기록

감독은 작성 결과나 결과 없는 종료를 처음 받으면 다음과 같이 적는다.

```text
olive supervisor: role_usage runId=0b7e6c1e-1f0a-4d53-9a53-7f1f5b8f0a11 role=code_author used=184230 responses=9 output=4120
```

`used`는 입력, 캐시 쓰기, 캐시 읽기, 출력(`output`)을 같은 무게로 더한 값이다. 작성은 새 세션에서 한 번만 실행한다. [Claude Code의 집계 범위](https://code.claude.com/docs/en/agent-sdk/cost-tracking#get-the-total-cost-of-a-query)에 따라 주 에이전트만 세는 `usage` 대신 마지막 `result.modelUsage`의 모든 모델을 합친다. `responses`는 작성 모델의 `assistant` 줄에서 서로 다른 응답 ID를 센다. 한 응답이 여러 도구를 불러도 한 번이다.

검증이나 정리가 실패해도 센 수는 결과 끝의 `역할 사용량:` 항목에 싣는다. 감독은 본체와 게시 쪽에 주기 전에 뺀다. 세지 못한 칸은 `unknown`이다. 항목이 없으면 모든 수가 `unknown`이다: 결과의 크기나 항목 수가 찼거나, 앞 항목의 글에 이어져 비밀로 읽히면 싣지 않는다. 토큰 상한이 꺼졌으면 마지막 결과 줄이 없을 때도 모든 수가 `unknown`이다. 켰을 때는 아래 둘째 줄처럼 센 입력이 남는다. 보고 ID가 바뀌어 같은 실행이 다시 기록되면 `runId`마다 한 번만 센다.

**토큰 상한을 켠 작성에만 끝에 `counted`가 붙는다**(결과의 `역할 입력 셈:` 항목). 도는 동안 흐름에서 센 입력이다.

```text
olive supervisor: role_usage runId=0b7e6c1e-1f0a-4d53-9a53-7f1f5b8f0a11 role=code_author used=184230 responses=9 output=4120 counted=180110
olive supervisor: role_usage runId=0b7e6c1e-1f0a-4d53-9a53-7f1f5b8f0a11 role=code_author used=31200 responses=3 output=unknown counted=31200
```

- **모든 요청이 흐름에 보였다면, 끝까지 간 실행의 `counted`는 `used`에서 `output`을 뺀 값과 같아야 한다.** `used`는 모든 모델의 합이고 `counted`는 흐름에 줄이 온 작성 모델의 응답만 센다. 다르면 도는 동안의 셈이 어긋났거나 흐름에 오지 않은 요청(아래 "세지 못하는 것")이 있었던 것이고, 상한이 듣는 자리도 그만큼 어긋난다.
- **우리가 끝낸 실행에는 마지막 결과가 없다.** 그때 `used`는 센 입력뿐이고 `output`은 `unknown`이다(둘째 줄). 실제로 쓴 것은 출력과, 멈출 때 돌던 응답만큼 더 많다.
- **`counted`가 있으면 상한이 걸린 실행이다. 없다고 해서 걸리지 않은 것은 아니다.** 상한이 꺼졌거나 상한을 모르는 이미지여도 없고, 상한이 걸렸어도 다음이면 빠진다: 응답을 하나도 보지 못하고 끝났다, 마지막 결과 없이 끝났는데 응답 ID가 빠진 줄이 있었다, 흐름의 줄을 읽지 못해 멈췄다, 위의 까닭으로 항목을 싣지 못했다.

## 토큰 상한

환경 `OLIVE_AUTHOR_STOP_TOKENS`에 수를 적으면 도는 작성 실행을 그 수에서 멈춘다. **없거나 빈 글이면 토큰 때문에 멈추지 않는다.** 그때 끝내는 것은 30분의 기한과 구독 한도뿐이다. 감독의 `OLIVE_AUTHOR_RUN_TOKENS`는 장부에 적는 예산이고 도는 실행을 멈추지 않는다. 둘은 서로 보지 않는다.

**세는 것은 입력이다.** 응답마다 입력, 캐시 쓰기, 캐시 읽기를 같은 무게로 한 번씩 더한다. 한 응답이 도구를 여럿 부르면 같은 ID의 줄이 여러 번 오지만 한 번만 센다.

**세지 못하는 것:**

- **출력.** 흐름의 `output_tokens`는 응답이 시작될 때 자리만 채운 값이다. 그래서 응답 하나가 길게 쓰는 것은 막지 못한다.
- **도우미 모델과 대화 압축의 요청.** 흐름에 줄이 오지 않는다. 압축이 일어나면 압축 요청의 입력만큼 `counted`가 실제보다 적고, 압축 뒤의 응답은 줄어든 입력으로 센다. 상한은 그만큼 늦게 듣는다.

**멈추는 때:** 지금 응답까지 더한 수가 상한을 **넘었고**(같으면 아니다) 그 응답이 작업 도구를 부른 때다. 다음 응답도 넘을 것이므로 새 응답을 열기 전에 끝낸다.

- **출력 도구를 부른 응답은 넘어도 끝까지 둔다.** 값은 이미 치렀고 일은 끝났다. 그래서 끝까지 간 실행의 `counted`가 상한보다 클 수 있다.
- **함정: 한 응답에서 작업 도구를 먼저, 출력 도구를 나중에 부르면 출력을 보기 전에 멈춘다.** Claude Code는 응답이 다 오기 전에 도구를 돌리고, 이 흐름에는 응답이 끝났다는 줄이 없다. 도구의 결과를 기다렸다 멈추면 다음 요청이 이미 나간다(`claude.md` "토큰 상한에서 끝내는 자리").
- 출력 도구의 부름이 꼴이 틀려 거절되면 새 응답이 열리므로 그때도 멈춘다. 이때는 다음 요청이 이미 나갔을 수 있다.
- 도구를 부르지 않은 응답에서는 멈추지 않는다.
- **입력을 셀 수 없는 응답**(칸이 없거나 0 이상의 정수가 아니거나 응답 ID가 없다)이 오면 같은 자리에서 `usage_unknown`으로 멈춘다. 세지 못한 채 두면 켜 둔 상한이 듣지 않는다. 상한이 없으면 멈추지 않는다.

**멈추면 변경을 만들지 않는다.** 묶음이 없고, 저장소는 그대로이고, 작업 볼륨을 비운다. 비우지 못하면 고치던 것이 볼륨에 남을 수 있고 결과에 `cleanup:`이 함께 온다. 그래서 `why:`는 고치던 것이 지워졌다고 말하지 않는다. 이미 쓴 토큰은 돌아오지 않는다. 입력 하나에 작성은 하나라, 관리자가 새로 부탁해야 한다.

**켜는 차례:**

1. **이 환경을 아는 작성 이미지와 감독을 먼저 올린다.** 앞 이미지는 이 환경을 읽지 않고 조용히 지나간다: **값을 넣어도 멈추지 않고 오류도 없다.** 앞 감독은 `why`와 `counted`를 읽지 않고 버린다. 답에는 `token_limit`이라는 이름만 나온다.
2. 프로필의 `env`에 값을 넣는다. 멈추지 않고 셈만 대조하려면 쓰일 수 없을 만큼 큰 수를 넣는다.
3. 다음 작성의 `role_usage`에 `counted`가 있는지, `used`에서 `output`을 뺀 값과 같은지 본다. 없거나 다를 때의 뜻은 위 "쓴 토큰의 기록"에 있다.

## 띄우기

| 프로필의 칸 | 값 |
|---|---|
| `role` | `code_author` |
| `revision` | 이 프로필의 판. 영숫자로 시작하고 영숫자와 `.`, `_`, `-`만 쓴 64자까지의 글 |
| `program` | `/opt/olive/olive-author` |
| `argv` | Claude Code 실행 파일, 작업 볼륨의 뿌리(`/work`), 대리의 링크 폴더. 셋 다 절대 경로 |
| `cwd` | `/tmp` |
| `env` | `OLIVE_AUTHOR_AUTH=subscription`, `OLIVE_MODEL_RELAY_URL=http://<IP>:<포트>`, `HTTPS_PROXY=http://<호스트>:<포트>`. 없어도 되는 둘은 아래 표 |
| `credentialEnv` | `CLAUDE_CODE_OAUTH_TOKEN` |
| `stdin` | `brief` |
| `artifact` | `bytes` |

없어도 되는 환경은 둘이고 서로 기대지 않는다(`switches.ts`). 감독과 실행기의 환경이 아니라 이 프로필의 `env`에 적는다. 표 밖의 값이면 130으로 끝난다.

| 환경 | 없음, 빈 글 | 받는 값 |
|---|---|---|
| `OLIVE_AUTHOR_STOP_TOKENS` | 멈추지 않는다 | 1 이상 9007199254740991 이하의 십진 정수(앞자리 0, 부호, 공백, 지수 없음). 위 "토큰 상한" |
| `OLIVE_AUTHOR_GIT_NOTES` | `on`과 같다 | `on`은 그대로, `off`는 Claude Code의 git 안내와 커밋 표시 안내를 뺀다(`claude.md` "git 안내를 끄기") |

- **링크 폴더를 빼거나 틀리게 적지 않는다.** 모델의 셸이 그 소켓에 붙으면 제어가 연결을 믿지 않게 되고(`second_connection`), 파드를 다시 띄울 때까지 이 실행기가 멈춘다. 그래서 셋째 인자가 실행기의 `OLIVE_AGENT_SOCKET`이 든 폴더와 글자까지 같지 않으면 실행기가 뜨지 않는다(82, `profile_link_dir_mismatch`).
- **`HTTPS_PROXY`는 원본을 받는 데만 쓴다.** `codeload.github.com:443` 하나만 열면 된다. 모델로는 중계로만 간다. `NO_PROXY`가 있으면 130으로 끝난다.
- **`/work`에 이 실행만 쓰는 쓰기 볼륨을 붙인다.** `/tmp` 아래로는 안 된다(`claude.md`). 볼륨까지의 경로에 링크가 있으면 비우기 전에 거절한다. 대리는 `/tmp`만 비우므로 이 프로그램이 시작할 때와 끝날 때 비운다. 중간에 죽으면 다음 실행의 시작까지 남는다.
- **커널과 런타임이 bwrap을 허락해야 한다**(`sandbox.md`). 기본 seccomp와 AppArmor에서는 `sandbox_unusable`이나 `sandbox_unavailable`로 끝난다. 샌드박스 없이 잇는 길은 없다.
- **실행의 기한은 40분보다 길게 준다.** 원본 2분, 작성 30분, 수집 1분, 시험 2분이 각각의 상한이다.
- **메모리는 1GiB 이상을 준다.** 상한까지 찬 저장소(tar 64MiB)와 짧은 가짜 대화에서 컨테이너의 최고값이 468~646MiB였다(볼륨이 tmpfs일 때). 긴 대화와 시험 명령의 몫은 재지 않았다.

## 모델을 바꿀 때

**이 저장소에서 고칠 곳은 `model.ts`의 `AUTHOR_MODEL` 하나다.** 작성 실행과 시험이 그 값을 읽는다. 리뷰의 모델(`src/reviewer/model.ts`)과 같으면 시험이 실패하고, 그대로 배포해도 리뷰가 `same_model`로 끝난다.

- **homelab의 `author.relay.model`(`platform/olive/values.yaml`)을 작성 이미지와 같은 PR에서 바꾼다.** 둘이 다르면 모델 중계가 모든 작성을 403으로 거절한다.
- **감독과 작성 이미지를 같은 커밋으로 올린다.** 명령 표가 갈라지면 통과한 변경도 `unverified`다(`src/supervisor/runtime/author-assign.md`). 리뷰 이미지도 함께 올린다: `same_model`은 리뷰 이미지에 든 `AUTHOR_MODEL`과 견준다.
- **선언 줄의 꼴을 바꾸지 않는다.** homelab의 CI가 이미지에 적힌 커밋의 `model.ts`를 글로 읽는다(`test/reviewer/claude.test.ts`).
