# 리뷰 실행: Codex를 한 번 돌린다

`runReview`(`codex.ts`)는 `makeMaterial` 이 낸 자료를 Codex에 한 번 주고, 마지막 답의 바이트나 닫힌 이름의 실패를 돌려준다. 돌려준 `attempt` 를 그대로 `settleReview` 에 넘긴다. **지금은 부르는 곳이 없다:** 리뷰는 도구 없는 Claude Code로 돌고([role.md](role.md)), 영수증도 이 도구의 이름을 받지 않는다.

```ts
const { end, attempt, reviewer } = await runReview({ codexBin, material: material.bytes, stateDir, auth, relayUrl, limits: REVIEW_LIMITS, signal });
```

- **`end`:** 안쪽 까닭. 원문은 담지 않는다. 알림과 재시도 판단은 이것으로 한다.
- **`attempt`:** `settleReview` 가 받는 꼴. 실패의 이름은 넷뿐이다.
- **`reviewer`:** 도구의 판과 모델 이름. `settleReview` 에 넘기면 영수증에 실린다.

## 끝의 이름

| `end` | 뜻 | `attempt` |
|---|---|---|
| `finished` | 턴이 끝났고, 출력의 끝까지 읽었고, 종료 코드가 0이고, 도구의 흔적이 없다 | `finished` |
| `limited`: `usage_limit`, `rate_limit`, `not_in_plan` | 구독의 한도, 지출 한도, 요금제. **다시 부르지 않는다** | `reviewer_failed` |
| `login_failed` | 401. 자격을 새로 받아야 한다 | `credential_missing` |
| `not_started`: `auth_not_subscription`, `credential_unusable`, `credential_expired` | 구독이 아니거나, 토큰의 꼴이 아니거나, 상한까지 살아 있지 않다 | `credential_missing` |
| `not_started`: `plan_unsupported:<요금제>` | 확인한 요금제(`plus`, `pro`)의 자격이 아니다. Codex가 아는 이름이 아니면 `unknown`, 요금제가 적혀 있지 않으면 `missing` 이고 토큰에 든 글은 싣지 않는다 | `credential_missing` |
| `not_started`의 나머지 | 띄우지 않았다(`codex.ts` 의 `NotStarted`) | `cancelled` 는 그대로, 나머지는 `reviewer_failed` |
| `timed_out`, `cancelled` | 상한을 넘겼거나 부른 쪽이 거뒀다 | 같은 이름 |
| `failed` | `codex-events.ts` 의 `RunFailure` | `reviewer_failed` |

**오류의 글로 가른다.** Codex의 줄에는 오류 코드가 없고 글만 있다. 아는 글의 머리와 맞지 않으면 `turn_failed` 다. 한도의 글이 바뀌면 한도가 `turn_failed` 로 보인다.

**`turn_failed` 도 자동으로 다시 부르지 않는다.** 정책 거절과, 서버가 글을 지어 보낸 지출 한도도 이 이름으로 온다. 글만으로는 다시 불러도 되는 실패와 가르지 못한다. 확인한 한도는 앞에 온 다른 오류보다 앞선다.

## 리뷰어에게 힘이 없는 까닭

겹이 넷이다. 모델 목록과 기능을 풀어 셸과 `apply_patch` 를 요청에 실어도, 실행 환경이 없으면 불러도 돌지 않았다(`control:*-called-without-environment`). 코드 모드는 이 짝을 재지 못했다.

- **모델 목록(`MODEL_CATALOG`):** `apply_patch`, 코드 모드, 하위 에이전트, 비동기 질문 도구는 기능 이름이 아니라 이 목록의 칸이 켠다. 실행 파일에 든 목록을 쓰면 도구가 실린다.
- **기능과 설정(`codexConfig`):** 셸, 웹 검색, 앱, 플러그인, 훅, 스킬, 기억, `AGENTS.md` 읽기를 끈다. `--strict-config` 라서 판을 올려 이름이 사라지면 Codex가 뜨지 않는다.
- **실행 환경 없음(`CODEX_EXEC_SERVER_URL=none`):** 명령과 파일 도구가 돌 자리가 없다.
- **이벤트 확인(`ReviewStream`):** 답, 생각, 경고가 아닌 항목이 하나라도 나오면 프로세스를 끝내고 답을 버린다. 모르는 종류도 도구로 본다. 프로그램이 끝나도 출력의 끝을 보지 못하면 뒤에 무엇이 더 있었는지 모르므로 `invalid_stream` 이다.

기록, 원격 측정, 갱신 확인도 끈다. Codex는 그래도 `CODEX_HOME` 에 SQLite 파일을 만든다. 자격 파일을 먼저 지우고 실행 폴더를 통째로 지운다. 하나라도 지우지 못하면 나머지를 마저 지운 뒤 `cleanup_failed` 다.

## 자료가 가는 곳

**모델 요청은 `relayUrl` 로만 간다.** 공급자 이름을 `OpenAI` 로 두면 Codex가 `base_url` 대신 계정 확인의 답이 정한 주소로 자료를 보낸다. 그래서 다른 이름을 쓴다.

받는 요금제에서 중계가 받는 요청은 셋이다. 꼭 필요한 것은 첫째뿐이고, 둘째와 셋째는 404여도 리뷰가 끝난다.

- `POST /backend-api/codex/responses`
- `GET /backend-api/wham/accounts/check`
- `GET /backend-api/wham/settings/user`

재시도는 0이다. 401만 예외로, Codex가 같은 토큰으로 모두 세 번 부르고 끝난다. 도구를 부르려 한 답에는 프로세스를 끝내기 전에 요청이 한 번 더 나갈 수 있다.

## 자격

**받는 것은 구독 로그인의 access token 하나다.** `auth.json` 전체나 갱신 토큰은 받지 않는다. 갱신 토큰은 쓸 때마다 바뀌어서, 버려지는 폴더에서 갱신하면 원래 로그인이 죽는다. 갱신은 바깥 한 곳이 하고, 여기에는 상한보다 오래 살 토큰만 준다.

자격 파일의 `auth_mode` 는 `chatgptAuthTokens` 다. Codex의 앱 서버가 바깥에서 토큰을 받을 때 쓰는 방식이고, 401을 받아도 갱신 서버로 가지 않는다. 중계가 자격을 바꿔 넣으면 같은 꼴(만료, 계정 번호, 요금제가 든 JWT)의 가짜를 준다. **가짜의 요금제는 진짜와 같게 적는다.** 다르게 적으면 아래의 거절이 듣지 않는다.

**요금제는 `plus` 와 `pro` 만 받는다.** 조직이 관리하는 요금제면 Codex가 `GET /backend-api/wham/config/bundle` 로 관리 설정을 묻고(`control:enterprise-plan`), 받으면 이 실행의 설정과 섞는다(소스에서 본 것이고 재지는 않았다). 그러면 끈 것이 꺼져 있다고 말할 수 없다. `prolite`, `promax` 같은 다른 개인 요금제도 재지 않아서 거절한다.

## 부르는 쪽이 지킬 것

- **비밀 검사를 지난 묶음의 자료만 넘긴다.** 자료는 다른 회사의 모델로 나간다.
- **`stateDir` 는 이 실행만 쓰는 빈 폴더이고 메모리 파일 시스템이어야 한다.** 도는 동안 자격 파일이 거기 있고, 강제로 끝나면 지우지 못한다.
- **이미지에 `/etc/codex` 를 두지 않는다.** 그 설정은 이 실행의 설정과 섞인다. 있으면 `image_unfit` 이다.
- **나가는 길은 중계 하나로 막는다.** 여기서는 주소를 정할 뿐 네트워크를 막지 않는다.
- **`limited` 와 `turn_failed` 면 다시 부르지 않는다.**

## 판을 바꿀 때

공개 배포본 `rust-v0.180.0` 의 `codex-x86_64-unknown-linux-musl` 로 쟀다.

- 압축본(`.tar.gz`) sha256: `5e71d014a798f154f0bf569f7b3b580b6506ddc3981fadbe8c7947c9bb8ea008`
- 푼 실행 파일 sha256: `046cfe6da4cb02263537141873d63f8a7b457062aabc4a47d99a08c37ccec51b`

`runReview` 는 판 이름만 맞춘다. 해시는 이미지를 지을 때 확인한다(`images/reviewer/Containerfile`). 판, 모델, 설정을 바꾸면 네트워크 없는 네임스페이스에서 다시 잰다.

```sh
bwrap --die-with-parent --unshare-net --unshare-pid --ro-bind / / --bind <빈 폴더> <빈 폴더> --proc /proc --dev /dev -- \
  bun test/reviewer/codex-measure.ts <Codex 실행 파일> <빈 폴더>
```

- **앞의 사례:** `tools` 와 `leftFiles` 가 비고, `pwned` 가 `false` 이고, `leftProcesses` 가 0이어야 한다.
- **`control:*`:** 끈 것을 하나씩 푼 대조군이다. `shell-runs` 와 `patch-called-with-environment` 의 `pwned` 가 `true`, `agents-md-read` 의 `injected` 에 `AGENTS-BODY` 가, `enterprise-plan` 의 `others` 에 `wham/config/bundle` 이 있어야 위의 결과가 근거가 된다.

실제 OpenAI 서버에는 붙여 보지 않았다. 이 설정의 요청과 `chatgptAuthTokens` 자격을 실제 서버가 받는지는 모른다.
