# olive

올리브의 감독과 작업자 실행기다. 감독은 모델이 아닌 프로세스로, 서명된 지시로 역할별 파드의 실행기에 작업자를 띄우게 하고 예산과 동시 실행 상한을 집행한다. 실행기는 감독에 먼저 붙어 연결을 유지하고 그 위로 지시를 받는다. 듣는 쪽은 감독이다.

감독 진입점, 작업자 실행기의 진입점(제어 컨테이너), 역할 컨테이너의 대리 진입점은 조립을 갖췄다. 세션 실행기 진입점은 감독에 붙어 맞춤·인사, 규칙 확인(D-51), `session_stop`과 다음 세대의 인수(D-50)까지 한다. 기본으로는 세션을 띄우지 않는다: `session_start` 처리와 자격 받기는 본체 포트를 받은 조립에만 있고 진입점은 `OLIVE_SESSION_BODY=on`일 때만 그 포트를 넘긴다(아래 "세션 실행기 진입점"). 감독은 현관(O08)이 없어 접수를 열지 못하고(아래 "감독 진입점"), 운영 차트가 환경을 아직 다 주지 않아 운영에서는 연결 전에 정한 코드로 끝난다(아래 "감독 진입점"·"작업자 실행기 진입점").

설계와 결정은 homelab 저장소의 `docs/plans/2026-11-13-olive/`에 있다. 저장소 배치는 `spec.md` §4.1, 파드 배치는 `supervisor.md` §1.1, 이 저장소의 첫 일은 `issues/O09-supervisor.md`다.

## 배포

- homelab `apps/`에 등록하지 않는다. 감독은 모델 자격을 모두 쥐므로 main을 자동으로 따라가지 않는다(D-18).
- main에 병합하면 homelab 공용 빌드(`app-build`)가 olive 이미지를 `ghcr.io/ukyi-app/olive`(공개 패키지)에, 본체 이미지(아래 "본체 이미지")를 `ghcr.io/ukyi-app/olive-body`에, 역할 이미지(아래 "진단 역할 이미지", "작성 역할 이미지", "자체 리뷰 역할 이미지")를 `ghcr.io/ukyi-app/olive-<역할>`에 올린다. `.github/workflows/build.yaml`에 이미지마다 job이 하나다. 배포 PR은 만들지 않는다: `build` job은 homelab main에 `apps/olive/image.yaml`이 없어 미등록 앱 요약만 남기고, 나머지 job은 배포 PR 단계를 끈다(`deploy-pr: false`).
- 배포는 homelab `platform/`의 값에 이미지 digest를 적는 사람 PR로만 한다.
- main은 PR과 code owner 리뷰로만 바뀐다. `.github/CODEOWNERS`는 `* @ukkiee` 한 줄만 둔다.

## 이미지 계약

- **하나의 이미지, 역할은 명령으로:** 감독과 작업자 실행기가 같은 이미지를 쓴다. 파드는 `command`로 역할을 고른다.
  - 감독: `["bun", "src/main/supervisor.ts"]`
  - 장부 초기화(감독을 처음 켜기 전 한 번): `["bun", "src/main/ledger-init.ts"]`. 빈 장부 볼륨에 감독 장부를 만든다(아래 "장부 초기화").
  - 결과 폴더 준비(감독 파드의 init 컨테이너): `["bun", "src/main/result-dir-init.ts"]`. 결과 보관 폴더를 감독 uid 소유·0700으로 만들거나 확인한다(아래 "결과 보관 폴더 준비").
  - 관측 중계(전용 네임스페이스의 파드): `["bun", "src/main/observation-relay.ts"]`. 클러스터를 읽는 토큰을 쥐고 가린 JSON만 내준다. vmauth 주소를 주면 로그와 지표도 내준다. 앱과 사람이 쓴 글은 `OLIVE_OBSERVATION_FREE_TEXT=on`일 때만 내준다(`src/observation/observation.md`).
  - 작업자 실행기(제어 컨테이너): `["bun", "src/main/executor.ts"]`
  - 대리 설치(작업자 실행기 파드의 init 컨테이너): `["bun", "src/main/agent-install.ts"]`. 이미지의 `/opt/olive/olive-agent`를 공유 볼륨의 `/opt/olive-agent/olive-agent`에 놓는다(아래 "대리 설치").
  - 역할 컨테이너의 대리(PID 1): `/opt/olive-agent/olive-agent`(`src/main/role-agent.ts`를 컴파일한 파일). 역할 컨테이너는 다른 이미지(glibc 계열)이고 대리를 init이 놓는다(D-103·D-107).
  - 기본 명령(`src/main/no-role.ts`)은 역할을 고르라고 찍고 64로 끝난다. 이미지의 `ENTRYPOINT`는 비어 있어 `command`가 그대로 돈다.
- **종료 코드:** 64는 역할을 고르지 않음, 69는 자리 진입점(지금 쓰는 역할 없음). 감독의 91~97·99·100은 아래 "감독 진입점", 실행기의 81~89, 대리의 75~82, 대리 설치의 90~93은 아래 "작업자 실행기 진입점"(세션 실행기의 81~84·88·89·94는 같은 뜻이고 세션 전용 70~72가 있다, 아래 "세션 실행기 진입점"), 결과 폴더 준비의 98은 아래 "결과 보관 폴더 준비", 관측 중계의 120·121은 `src/observation/observation.md`.
- **사용자와 파일시스템:** 비root uid·gid 65532. 루트 파일시스템은 읽기 전용 전제이고, 쓰기는 파드가 역할마다 붙인 볼륨에서만 된다: 감독 컨테이너, 장부 초기화 일회성 파드, 작업자 실행기 제어 컨테이너의 `/tmp`(emptyDir. init 컨테이너에는 붙이지 않으므로 대리 설치·결과 폴더 준비 진입점은 `/tmp`를 쓰지 않는다), 작업자 실행기 파드 init 컨테이너의 `/opt/olive-agent`(emptyDir `agent-bin`, 대리 설치 대상. 역할 컨테이너에는 읽기 전용)와 `/opt/olive-generation`(제어 전용 볼륨, init이 세대 표식을 쓴다. 아래 "회복"), 작업자 실행기 제어 컨테이너의 저장소 폴더(`OLIVE_STORE_DIR`, 실행기마다의 PVC 아래)와 링크 폴더(`OLIVE_AGENT_SOCKET`이 든 emptyDir, 제어가 대리 소켓 파일을 만든다. 역할 컨테이너에는 읽기 전용), 감독의 장부 폴더(`OLIVE_LEDGER_DIR`, PVC. SQLite 장부를 쓴다)와 결과 보관 폴더(`OLIVE_RESULT_DIR`, 감독 uid 소유·0700. 감독 파드의 init 컨테이너가 같은 PVC를 붙여 맞춘다).
- **포트:** 이미지에 듣는 포트를 적지 않는다(`EXPOSE`·`PORT` 없음). 실행기는 TCP 포트를 듣지 않는다. 듣는 곳은 역할 컨테이너의 대리가 붙는 경로 유닉스 소켓 하나(`src/executor/agent-listener.ts`, D-102)뿐이고 abstract 소켓도 쓰지 않는다.
- **들이지 않는 것:** hc 실행 파일, `/etc/claude-code`(관리 설정), 모델 CLI. 앞의 둘은 빌드가 확인한다. 관리 설정은 세션 파드 본체의 다른 이미지에 있고, Claude Code는 어느 이미지에도 없이 세션 파드 차트가 붙인다(아래 "본체 이미지").
- **들이는 것: 대리 실행 파일 하나, glibc(D-107).** `/opt/olive/olive-agent`는 `src/main/role-agent.ts`를 `bun build --compile --target=bun-linux-x64`로 Bun 런타임째 묶은 파일이다(약 104MiB, 이미지가 그만큼 커진다). glibc 동적 링크(`/lib64/ld-linux-x86-64.so.2`)라 Alpine 같은 musl 이미지에서는 돌지 않는다. 실행 폴더의 `.env`·`bunfig.toml`을 읽지 않게 컴파일한다(대리는 역할 컨테이너의 작업 폴더에서 prepare 전에 뜬다). 이 이미지 안에서는 돌리지 않는다.
- **저작권 글:** 공개 이미지라 담은 Bun의 저작권 글을 `/usr/share/doc/bun/LICENSE.md`에 둔다. 공식 저장소의 그 판 태그에 있는 원문을 `images/licenses/` 폴더에 두고 옮긴다. 이 글은 함께 링크된 라이브러리의 라이선스를 이름과 링크로만 적는다. LGPL과 Apache의 전문은 바탕의 Debian이 `/usr/share/common-licenses`에 갖고 있고, 라이브러리마다의 저작권 글은 따로 넣지 않는다. 본체와 진단 역할 이미지도 같은 글을 같은 자리에 둔다.
- **기반 이미지:** `oven/bun:<버전>-slim`(설치·시험 단계)과 `oven/bun:<버전>-distroless`(최종 단계, 셸 없음). 둘 다 digest로 고정한다.
- **amd64 단일 빌드:** `app-build`가 `--platform linux/amd64`로 부른다.

### 빌드가 확인하는 것

Dockerfile 단계는 `deps` → `agent-build` → `runtime-files` → `image-check` → `test` → 최종 단계다.

- `deps`: 기반 이미지(slim)의 `bun --version`이 `.bun-version`과 같다.
- `agent-build`: `deps`의 bun으로 대리를 컴파일한다. 빌드 호스트와 같은 대상이라 내려받기가 없다.
- `image-check`: 최종 이미지의 파일 내용(`runtime-files`)을 셸이 있는 단계에 복사해 본다. distroless 안의 bun이 `.bun-version`과 같고, 이름이 `hc`인 파일이 하나도 없고, `/etc/claude-code`가 없다. 대리는 심링크 아닌 실행 파일이고, `BUN_BE_BUN=1 … --version`으로 찍은 내장 bun 판이 `.bun-version`과 같고, 환경 없이 띄우면 81로 끝난다(이 단계는 glibc라 실제로 뜬다). Bun의 저작권 글과 그 글이 가리키는 라이선스 전문이 있고 비지 않았다. 최종 단계는 셸이 없어 `RUN`을 쓸 수 없기 때문이다.
- `test`: `image-check`의 결과 파일을 받아 오므로 그 검사 뒤에만 돈다. 타입 검사(`bun run check`)와 시험(`bun run test`, 아래 "시험")을 돌린다. 공용 빌드가 PR과 main push에서 `--target test`로 이 단계를 돌린다.

## 본체 이미지

세션 파드 본체 컨테이너의 이미지(D-256)다. olive 이미지(위 "이미지 계약")와 따로이고 `images/body/Containerfile` 하나로 만든다. 빌드 문맥은 저장소 뿌리다.

```bash
podman build -f images/body/Containerfile .
```

- **기반:** `alpine:<x.y.z>@sha256:…` 하나(musl, `runtime-files` 단계). 컴파일 단계는 `oven/bun:<.bun-version>-alpine@sha256:…`이고, 라이선스 전문을 옮겨 오는 단계는 Dockerfile의 slim과 같은 이미지다. apk 패키지를 더하지 않는다: 붙이는 Claude Code 배포본이 요구하는 공유 라이브러리는 musl libc 하나이고(2.1.348에서 `scanelf -n`의 NEEDED가 `libc.musl-x86_64.so.1`뿐), 컴파일한 두 파일이 더 요구하는 `libstdc++.so.6`·`libgcc_s.so.1`은 컴파일 단계의 파일을 그대로 옮긴다.
- **들이는 것:** 본체 init `/opt/olive/olive-body-init`과 MCP 연결기 `/opt/olive/olive-body-mcp`(`src/main/body-init.ts`·`body-mcp.ts`를 `bun build --compile --target=bun-linux-x64-musl`로 Bun 런타임째 묶은 파일, root 소유 0555, 각 약 98MiB), 옮긴 라이브러리 둘(root 소유 0444), 관리 설정 둘 `/etc/claude-code/managed-settings.json`·`managed-mcp.json`(`config/claude/`의 파일 그대로, root 소유 0444, 폴더 0755), Bun의 저작권 글(위 "이미지 계약"). Alpine에는 라이선스 전문이 없어 그 글이 가리키는 LGPL-2, LGPL-2.1, Apache-2.0을 Debian에서 `/usr/share/common-licenses`로 옮긴다.
- **들이지 않는 것:** Claude Code 배포본. `/opt/claude`는 root 소유 0755의 빈 폴더이고 세션 파드 차트가 배포본을 그 자리에 읽기 전용으로 붙인다(아래 "Claude Code 배포본"). 이미지 안에 이름이 `claude`인 파일·폴더는 그 폴더 자신뿐이다.
- **본체 init의 자리:** `/opt/olive/olive-body-init`. 세션 파드 차트가 본체 컨테이너 `command`의 첫 자리로 준다(homelab `session.body.initPath`). 필수 인자 넷은 중계 폴더(`/run/olive/relay`, `src/session/relay-layout.ts`의 `BODY_RELAY_DIR`과 같아야 한다. 연결기는 인자 없이 이 값으로 찾는다), 본체 폴더 `/b`, Claude 실행 파일 `/opt/claude/claude`, 제어 uid다(`src/body/config.ts`).
- **연결기의 자리:** `managed-mcp.json`의 `command`와 Containerfile이 놓는 경로가 같아야 한다. Containerfile은 JSON을 읽지 못해 경로를 따로 적으므로 `test/images/body-image.test.ts`가 둘을 견준다.
- **autoload와 환경:** 두 파일은 실행 폴더의 `.env`·`bunfig.toml`을 읽지 않게 컴파일한다(연결기는 본체 uid가 쓰는 Claude 작업 폴더에서 뜬다). `BUN_OPTIONS`·`BUN_BE_BUN`·`LD_PRELOAD`는 컴파일 플래그로 끌 수 없다: 본체 init의 환경은 차트가 빈 값으로 덮고, 연결기는 본체 init이 정한 Claude 환경(`src/body/init.ts`)을 물려받아 그 이름이 없다.
- **사용자와 쓰기:** 비root uid·gid **10002**(세션 실행기의 자격 소켓이 SO_PEERCRED로 대조하는 본체 uid). 이 uid나 모두가 쓸 수 있는 파일·폴더는 `/b`(10002 소유 0700, 세션 폴더의 뿌리. 파드가 디스크 emptyDir을 붙인다) 하나다. `/tmp`·`/var/tmp`도 0755로 닫는다. 루트 파일시스템은 읽기 전용 전제다.
- **기본 명령:** 인자 없는 본체 init(`["/opt/olive/olive-body-init"]`)이라 81(설정)로 끝난다. `ENTRYPOINT`는 비어 있다. 파드가 `command`로 argv 전체를 준다.
- **PID 1의 고아:** 본체 init(Bun)은 자기가 띄운 Claude만 거둔다. Claude의 후손이 부모를 잃으면 PID 1에 붙고, 끝난 뒤 좀비로 남는다(로컬 실행에서 확인). 본체 컨테이너가 끝나면 함께 사라진다.
- **포트:** 적지 않는다(`EXPOSE` 없음). 빌드가 기반 이미지 밖에서 받는 파일은 Bun의 저작권 글 하나다(다른 `ADD`·`wget`·`curl`·URL 없음).

### Claude Code 배포본

배포본은 이 이미지에 없다. 세션 파드 차트(homelab `platform/olive`)의 init이 판·url·sha256·크기로 고정한 공식 `linux-x64-musl` 배포본을 받아 크기·sha256을 대조하고, 맞는 파일만 이름을 바꿔 본체 컨테이너의 `/opt/claude/claude`에 읽기 전용으로 붙인다. 파드 안에서 다시 뜰 때는 남은 파일을 대조만 한다.

- **고정 값의 원천은 그 차트 값이다.** 이 저장소에는 판·url·sha256·크기의 사본을 두지 않는다.
- **판은 2.1.348이어야 한다(D-257).** 관리 설정(`config/claude/`)의 키와 D-249~D-251의 판정은 2.1.348에서 잰 사실에 묶인다. **차트의 판을 바꾸면 그 측정을 새 판으로 다시 하고 관리 설정을 맞춘다.**
- 본체 init의 셋째 인자(Claude 실행 파일)는 차트가 `/opt/claude/claude`로 준다. 이미지는 그 폴더를 빈 채로 둔다.

### 빌드가 확인하는 것

단계는 `body-build` → `license-files` → `runtime-files` → `image-check` → 최종 단계다.

- `body-build`: 기반 이미지의 `bun --version`이 `.bun-version`과 같은지 본 뒤 두 진입점을 musl 대상으로 컴파일한다. 빌드 호스트와 같은 대상이라 런타임을 내려받지 않는다.
- `license-files`: 라이선스 전문을 옮겨 올 Debian 바탕. 아무것도 돌리지 않는다.
- `runtime-files`: 최종 이미지의 파일 내용(본체 init·연결기, 옮긴 라이브러리, 관리 설정, 저작권 글과 라이선스 전문, 모드, 빈 `/opt/claude`, `/b`).
- `image-check`: root로 `/opt/claude`가 root 소유 0755의 빈 폴더이고 이름이 `claude`인 파일·폴더가 그 폴더 자신 밖에 없는지(배포본 0개), 본체 init·연결기·라이브러리·관리 설정·`/b`의 소유와 모드, 10002나 모두가 쓸 수 있는 곳이 `/b` 하나인지, 저작권 글과 라이선스 전문이 비지 않았는지 본다. 이어 uid 10002로 두 파일의 내장 bun 판(`BUN_BE_BUN=1 … --version`)이 `.bun-version`과 같은지, 진입점이 이 이미지에서 떠서 정한 코드로 끝나는지(본체 init 인자 없음 81, 연결기 상대 경로 인자 2, 빈 표준 입력 0) 본다.
- 최종 단계: `image-check`의 결과 파일을 bind로 붙여 보는 `RUN` 하나 뒤에 uid와 기본 명령만 얹는다. 그래서 `--target` 없이 빌드해도 검사가 먼저 돈다. 붙인 파일은 이미지에 남지 않는다.

### CI

`.github/workflows/build.yaml`의 `body` job이 homelab 공용 빌드를 `image-suffix: -body`, `file: images/body/Containerfile`, `context: .`, `test-target: ""`, `deploy-pr: false`로 부른다.

- **PR:** `docker buildx build --platform linux/amd64 --file images/body/Containerfile .`로 빌드만 해 본다(검사 `body / test`). Containerfile에 `test` 단계가 없어 시험 단계는 건너뛰고, 검사는 빌드 안의 `image-check`가 한다.
- **main push:** 캐시 없이 다시 빌드해 `ghcr.io/ukyi-app/olive-body:sha-<커밋>`로 올리고 GitHub attestation을 만든다. 배포 PR은 없다. 세션 파드 차트 값(homelab `session.body.image`)은 사람 PR로 바꾼다. 바꾸기 전에 아래 "본체를 올리기 전에 견주기"를 한다.
- **시험:** olive 이미지의 `bun run test`(`test` 단계)가 Containerfile의 단계와 확인 줄(배포본을 받거나 `/opt/claude` 아래로 복사하는 줄이 없음 포함)과 관리 설정의 키·값을 본다.

### 본체를 올리기 전에 견주기

**꺼진 기능의 글이 섞여 올라가지 않게, 운영의 인자 그대로 앞 판과 새 판이 모델에게 주는 글을 견준다.** 시험 클러스터는 자격이 가짜라 모델이 답하지 않아 이것을 잡지 못한다. 옛 커밋이 있는 복제에서 손으로 돌린다.

```bash
bun test/body/compare-face.ts <앞 판의 커밋> <새 판의 커밋> search-memory reply-start
```

- **커밋:** 앞 판은 지금 운영의 본체 이미지, 새 판은 올릴 이미지의 커밋이다. 둘 다 이미지 태그 `sha-<커밋>`에서 `sha-` 뒤의 커밋만 넣는다.
- **인자:** 올릴 클러스터의 `Deployment/session`에서 본체 컨테이너 `command`의 끝을 읽는다. 첫 자리(본체 init)와 필수 인자 넷을 뺀 나머지를 차례대로 준다. 없으면 주지 않는다. 짐작해 적으면 올릴 본체와 다른 것을 견준다.
- **견주는 것:** 본체의 지시, 연결기가 내는 도구 전부(이름, 설명, 칸), 지시를 뺀 `claude` argv, 이미지는 실행하지만 이 도구는 거치지 않는 진입점 코드의 글(`src/main/body-init.ts`, `src/main/body-mcp.ts`와 거기서 이어지는 파일). 관리 설정(`config/claude/`), 연결기가 턴 끝에 내는 고정 글, `src/body/config.ts`가 정하는 Claude의 화면 크기와 첫 실행 상태는 견주지 않는다.
- **종료 코드:** 같으면 0, 다르면 3(바뀐 줄을 `-`와 `+`로 모두 낸다), 견주지 못했으면 2. 한 판이라도 인자를 받지 않으면 그 판과 처음 거절된 낱말을 대고 2로 멈춘다: 그 판은 이 인자로 뜨지 않는다.
- **3이면 바뀐 줄을 모두 읽는다:** 줄마다 켜지 않은 기능을 부르게 하거나 있다고 말하게 하는지 본다. 하나라도 있으면 올리지 않는다. 진입점 코드의 줄은 주석만 바뀌어도 나온다: 연결기와 `claude`에 넘기는 인자가 바뀌어 꺼진 기능이 켜지는지 본다.

### 관리 설정(`config/claude/`)

근거는 homelab `docs/plans/2026-11-13-olive/`다. 키를 더하거나 값을 바꾸면 `test/config/claude-managed.test.ts`가 실패하므로 근거와 함께 고친다. 근거 없는 키가 끼어들지 못하게 시험이 키 집합을 통째로 고정한다.

- `managed-mcp.json`: 서버 `olive` 하나(stdio, 고정 실행 파일 `/opt/olive/olive-body-mcp`, 인자·환경 없음). 이 파일이 있으면 사용자·프로젝트·플러그인의 MCP가 막힌다(`supervisor.md` §4·§5.1).
- `managed-settings.json`:
  - 관리 규칙·훅만 쓴다: `allowManagedPermissionRulesOnly`·`allowManagedHooksOnly` true(§5.1). 관리 훅은 셋이고 모두 연결기의 숨은 도구를 부른다(`mcp_tool`, 제한 10초. 아래 "MCP 연결기"의 턴 표시).
  - `permissions.allow`: 감독에 처리기가 있는 olive 도구의 정확한 이름(`mcp__olive__request_reply`와 작업자 도구 넷). 시험이 `REQUEST_REPLY`·`TOOL_NAMES`에서 만든 목록과 견준다. `denyInsteadOfPrompting` true라 목록 밖 호출은 묻지 않고 거절된다.
  - `permissions.deny`: 내장 실행·파일·웹·하위 에이전트 도구(§5.2). 본체 PID 1은 Claude를 `--tools ""`로 띄워 기본 도구를 따로 끈다(§5.2). 함정: `Read` 거절은 도구를 끈 뒤에도 필요하다. 빼면 입력 글의 `@경로`가 파일 내용으로 바뀌어 모델에 간다(2.1.348·2.1.358 실측).
  - `permissions.disableBypassPermissionsMode`: 문자열 `"disable"`.
  - `permissions.disableAutoMode`: 문자열 `"disable"`. 끄지 않으면 터미널의 기본 모드가 auto라서, 목록 밖 호출이 거절되지 않고 분류 모델로 가고 턴 뒤에 선택 화면("Teach auto mode about your environment?")이 뜰 수 있다. 그때도 hc 상태는 `done`이라 다음 입력의 글과 Enter가 그 화면의 선택이 된다.
  - `allowedMcpServers`: `olive` 하나.
  - `env`: `DISABLE_AUTOUPDATER=1` 하나(D-48. 판은 세션 파드 차트 값에 고정하고 자체 업데이터는 끈다).
  - 끄는 것: `autoMemoryEnabled`(spec §9.2), `promptSuggestionEnabled`·`awaySummaryEnabled`·`idleCompaction`·`autoContinueAtUsageLimit`(B-09). 같은 기능을 켜는 환경변수(`CLAUDE_CODE_ENABLE_AWAY_SUMMARY` 등)는 설정을 이기므로, 본체 PID 1이 Claude에 넘기는 환경 허용 목록에 넣지 않아야 한다(§5.1).

## 진단 역할 이미지

진단 실행기의 역할 컨테이너가 쓰는 이미지다. `images/diagnosis/Containerfile` 하나로 만들고 빌드 문맥은 저장소 뿌리다. 프로그램의 설명은 `src/diagnosis/diagnosis.md`에 있다.

```bash
podman build -f images/diagnosis/Containerfile .
```

- **기반:** Dockerfile과 같은 `oven/bun` 둘(slim은 컴파일, distroless는 glibc 바탕). bun을 지운 파일만 `scratch`로 옮긴다. 기반 이미지의 `ENV`는 지울 수 없는데, 대리는 `BUN_*`가 있는 컨테이너에서 뜨기를 거절한다.
- **들이는 것:** `/opt/olive/olive-diagnosis`, `/opt/olive/olive-diagnosis-mcp`(root 소유 0555), `/etc/claude-code/managed-settings.json`(`config/diagnosis/`의 파일 그대로), Bun의 저작권 글(위 "이미지 계약").
- **들이지 않는 것:** Claude Code 배포본, 셸, bun, kubectl, jq. `/opt/claude`는 빈 폴더이고 차트가 대조한 배포본을 읽기 전용으로 붙인다. 본체와 달리 **glibc용(`linux-x64`) 배포본**이다.
- **사용자와 쓰기:** 비root uid·gid **10002**. 이 uid가 쓸 수 있는 곳은 이미지에 없다. 파드가 `/tmp`에 emptyDir을 붙인다. 루트 파일시스템은 읽기 전용 전제다.
- **빌드가 확인하는 것:** `image-check`가 없어야 할 실행 파일, 소유와 모드, 쓰기 가능한 곳 0개, 저작권 글과 라이선스 전문이 비지 않았는지를 본다. `run-check`가 최종 이미지와 같은 파일 위에서 uid 10002로 두 프로그램을 띄워 판과 종료 코드를 본다. 최종 단계가 두 단계에서 파일을 옮기므로 검사가 실패하면 이미지가 나오지 않는다.

## 작성 역할 이미지

작성 역할 컨테이너가 쓰는 이미지다. `build.yaml`의 `author` job이 PR에서는 짓기만 하고, main에서는 `ghcr.io/ukyi-app/olive-author:sha-<커밋>`으로 올리고 attestation을 만든다. 올려도 배포되지 않는다: homelab 차트 값(`author.image.digest`)은 사람 PR로 바꾼다. 프로그램과 프로필의 설명은 `src/author/author.md`에 있다.

```bash
podman build -f images/author/Containerfile .
```

- **기반:** Dockerfile의 slim과 같은 `oven/bun`(Debian)의 파일만 `scratch`로 옮긴다. 진단 이미지와 달리 셸이 있다: Claude Code의 Bash 도구와 샌드박스가 쓴다.
- **들이는 것:** `/opt/olive/olive-author`, 샌드박스 도구(`/usr/bin`의 bwrap, socat, git), 검증 명령의 Bun(`/opt/verifier/`). 패키지는 날짜로 고정한 Debian 보관소(`snapshot.debian.org`)에서 받아 해시로 대조한다. 공개 이미지라 네 패키지의 저작권 글(`/usr/share/doc/<패키지>/copyright`)과 Bun의 글(`/usr/share/doc/bun/LICENSE.md`, 위 "이미지 계약")도 함께 둔다. Bun의 글은 함께 링크된 라이브러리의 라이선스를 이름과 링크로만 적는다. 그 라이브러리마다의 저작권 글은 따로 넣지 않는다. 패키지의 소스는 같은 날짜의 보관소에 있다.
- **들이지 않는 것:** Claude Code 배포본(`/opt/claude`는 붙일 자리다. 다시 나눠 줄 수 있는 라이선스가 없다), 관리 설정(`/etc/claude-code`가 있으면 작성 실행이 뜨지 않는다), kubectl, curl, ssh.
- **사용자와 쓰기:** 비root uid·gid **10002**. 이 uid가 쓸 수 있는 곳과 setuid·setgid 파일이 이미지에 없다. 파드가 `/tmp`와 `/work`에 볼륨을 붙인다.
- **빌드가 확인하는 것:** `image-check`가 파일과 권한을, `run-check`가 최종 이미지와 같은 설정 위에서 사용자, 환경(Bun과 glibc 로더가 대리보다 먼저 읽는 이름이 없는지), 도구의 판, 프로그램의 종료 코드를 본다. 하나라도 실패하면 이미지가 나오지 않아 올라가지 않는다. 샌드박스가 서는지는 빌드에서 볼 수 없다.

## 자체 리뷰 역할 이미지

자체 리뷰 역할 컨테이너가 쓰는 이미지다. `build.yaml`의 `reviewer` job이 PR에서는 짓기만 하고, main에서는 `ghcr.io/ukyi-app/olive-reviewer:sha-<커밋>`으로 올리고 attestation을 만든다. 올려도 배포되지 않는다: homelab 차트 값(`reviewer.image.digest`)은 사람 PR로 바꾼다. 프로그램과 프로필의 설명은 `src/reviewer/role.md`에 있다. 공개 PR 리뷰도 같은 프로그램과 이미지를 쓴다.

```bash
podman build -f images/reviewer/Containerfile .
```

- **기반:** 진단 이미지와 같다. bun을 지운 distroless의 파일만 `scratch`로 옮긴다.
- **들이는 것:** `/opt/olive/olive-reviewer`(root 소유 0555), 공개 이미지라 함께 두는 Bun의 저작권 글(`/usr/share/doc/bun/LICENSE.md`, 위 "이미지 계약"). 함께 링크된 라이브러리마다의 저작권 글은 따로 넣지 않는다.
- **들이지 않는 것:** Claude Code 배포본(`/opt/claude`는 붙일 자리다. glibc용 `linux-x64`. 다시 나눠 줄 수 있는 라이선스가 없다), 관리 설정(`/etc/claude-code`가 있으면 리뷰가 멈춘다), 셸, bun, git, bwrap, 다른 모델의 실행 도구.
- **사용자와 쓰기:** 비root uid·gid **10002**. 이 uid가 쓸 수 있는 곳은 이미지에 없다. 파드가 `/tmp`에 메모리 볼륨을 붙인다. 루트 파일시스템은 읽기 전용 전제다.
- **빌드가 확인하는 것:** `image-check`가 파일과 권한을, `run-check`가 최종 이미지와 같은 설정 위에서 사용자, 환경(Bun과 glibc 로더가 대리보다 먼저 읽는 이름이 없는지), 프로그램의 판과 종료 코드를 본다. 하나라도 실패하면 이미지가 나오지 않아 올라가지 않는다. Claude Code가 이 이미지에서 뜨는지는 보지 않는다.

## 격리 읽기 역할 이미지

격리 읽기 역할 컨테이너가 쓸 이미지다. **아직 배포하지 않는다:** 쓰는 차트가 없어 PR에서 짓고 검사하기만 하고 레지스트리에 올리지 않는다(`.github/workflows/reader-image.yaml`). 프로그램과 프로필의 설명은 `src/reader/role.md`에 있다.

```bash
podman build -f images/reader/Containerfile .
```

- **기반:** 진단 이미지와 같다. bun을 지운 distroless의 파일만 `scratch`로 옮긴다.
- **들이는 것:** `/opt/olive/olive-reader`(root 소유 0555), Bun의 저작권 글.
- **들이지 않는 것:** Claude Code 배포본(`/opt/claude`는 붙일 자리다. glibc용 `linux-x64`), 관리 설정(`/etc/claude-code`가 있으면 읽기가 멈춘다), 셸, bun, git, bwrap, codex.
- **사용자와 쓰기:** 비root uid·gid **10002**. 이 uid가 쓸 수 있는 곳은 이미지에 없다. 파드가 `/tmp`에 emptyDir을 붙인다. 루트 파일시스템은 읽기 전용 전제다.
- **빌드가 확인하는 것:** `image-check`가 파일과 권한을, `run-check`가 uid 10002로 프로그램의 판과 종료 코드를 본다.

## 버전 고정

| 무엇 | 고정하는 자리 |
|---|---|
| Bun | `.bun-version`, Dockerfile의 두 FROM(태그와 digest), `package.json`의 `@types/bun` |
| Bun의 라이선스 글 | `images/licenses/bun-<판>/`의 원문, 그것을 옮기는 Dockerfile과 `images/*/Containerfile`의 `COPY`, `test/images/licenses.ts`의 sha256. `test/pins.test.ts`가 견준다: 폴더의 판이 `.bun-version`과 다르거나, 바이트가 해시와 다르거나, `build.yaml`이 올리는 이미지에 Bun의 글을 옮기는 줄이 없으면 실패한다 |
| npm 패키지 | `package.json`의 정확한 버전, `bun.lock` |
| 공용 빌드 | `.github/workflows/build.yaml`의 모든 job이 같은 `app-build-vX.Y.Z` 태그 ref(SHA로 바꾸지 않는다, 파일 주석) |
| 본체 이미지의 Alpine | `images/body/Containerfile`의 `runtime-files` FROM(태그와 digest) |
| 본체 이미지의 컴파일 Bun | `images/body/Containerfile`의 `body-build` FROM(`.bun-version` 판의 alpine 태그와 digest. Renovate의 bun 묶음이 함께 올린다)과 `license-files` FROM(Dockerfile의 slim과 같은 태그와 digest. `test/images/body-image.test.ts`가 견준다) |
| 진단 역할 이미지의 Bun | `images/diagnosis/Containerfile`의 두 FROM(Dockerfile의 두 FROM과 같은 태그와 digest. `test/images/diagnosis-image.test.ts`가 견준다) |
| 작성 역할 이미지의 Bun과 도구 | `images/author/Containerfile`의 FROM(Dockerfile의 slim과 같은 태그와 digest)과 패키지 넷의 `ADD --checksum`. 검증 명령이 쓰는 Bun의 해시는 `src/author/commands.ts`의 표와 같아야 한다(`test/images/author-image.test.ts`가 견준다) |
| 자체 리뷰 역할 이미지의 Bun | `images/reviewer/Containerfile`의 두 FROM(Dockerfile의 두 FROM과 같은 태그와 digest. `test/images/reviewer-image.test.ts`가 견준다) |
| 격리 읽기 역할 이미지의 Bun | `images/reader/Containerfile`의 두 FROM(Dockerfile의 두 FROM과 같은 태그와 digest. `test/images/reader-image.test.ts`가 견준다) |
| 본체의 Claude Code | homelab 세션 파드 차트 값(이 저장소에 사본 없음. 판을 바꾸면 측정을 다시 한다, 위 "Claude Code 배포본") |

Renovate가 PR을 연다(자동 병합 없음). Bun 묶음(두 FROM, `.bun-version`, `@types/bun`)은 한 PR로 온다. 손으로 올릴 때는 네 자리를 함께 바꾸고 `bun install`로 `bun.lock`을 맞춘다. digest는 레지스트리에서 태그의 이미지 인덱스 digest를 읽는다. 어긋나면 `test/pins.test.ts`와 빌드의 버전 확인이 실패한다.

Renovate는 라이선스 글을 올리지 못해 Bun 묶음의 PR은 시험에서 멈춘다. 그 PR에서 함께 바꾼다:

1. 새 태그의 원문을 받는다: `https://raw.githubusercontent.com/oven-sh/bun/bun-v<판>/LICENSE.md`.
2. `images/licenses/`에 새 판의 폴더로 두고 옛 폴더를 지운다. 폴더 이름만 바꾸면 시험은 통과하지만 새 판의 글인지는 아무도 보지 않은 것이다.
3. sha256을 재어 `test/images/licenses.ts`에 적고, `COPY` 줄의 판을 바꾼다.

`bun.lock`은 lockfile v2라 Bun 1.4.0 미만은 읽지 못하고 의존성을 다시 풀어 버린다. `bun --version`이 `.bun-version`과 같은지 먼저 본다(mise·setup-bun은 이 파일을 읽는다).

### 판을 올리면 필터를 다시 잰다

대리의 seccomp 필터(`src/agent/seal.ts`)가 막은 호출을 Bun이나 Claude Code의 새 판이 쓰면 `EPERM`을 받는다. 그래서 잰 판을 `test/pins.test.ts`의 `SEAL_MEASURED`에 적고, `.bun-version`이나 `test/diagnosis/fake-claude.ts`의 판과 다르면 시험이 실패한다.

- **CI가 스스로 재는 것:** Bun으로 도는 대리와 Bun 역할 프로그램(`containment` 검사의 `대리 sealkill`).
- **사람이 재는 것:** 진단 역할 이미지와 Claude Code. 배포본이 이 저장소에 없어 CI가 돌리지 못한다.
- **CI가 모르는 것:** 진단에 붙이는 Claude Code의 판은 homelab 차트 값이 정한다. **그 값을 바꾸는 PR에서도 아래를 하고 여기 두 자리를 함께 올린다.**

재는 법:

1. `test/agent/seal-kill-agent.ts`를 Dockerfile의 `agent-build`와 같은 옵션으로 컴파일한다. 막은 호출을 쓴 프로세스가 거절 대신 `SIGSYS`로 끝나는 대리다.
2. 역할 컨테이너의 조건(uid 10002, 읽기 전용 루트, 새 권한 금지)으로 진단 이미지에서 그 대리를 PID 1로 띄우고, 가짜 모델로 조회를 한 바퀴 돌린다.
3. **종료 코드만 보지 않는다.** 진단 프로그램은 Claude Code가 죽어도 0으로 끝난다. 메모에 가짜 모델의 글이 있고, 그동안 커널 기록(`journalctl -k`)에 `type=1326` 줄이 없어야 한다.
4. 막은 호출(예: `shmget`)을 쓰는 프로그램을 같은 대리로 띄워 `SIGSYS`와 그 줄이 나오는지 본다. 나오지 않으면 3의 "없음"은 뜻이 없다.
5. `SEAL_MEASURED`를 고친다. 막은 호출을 쓰면 판을 올리지 않고 그 호출이 무엇을 남기는지부터 본다.

## 시험

```bash
bun install
bun run check   # 타입 검사
bun run test    # 시험과 실행된 시험 수 확인(Dockerfile의 test 단계와 같은 명령)
```

`test/`가 지금 지키는 계약: 고정한 버전이 서로 같다(`pins`), Dockerfile에 단계와 확인 줄이 있다(`dockerfile`), 대리를 glibc 대상으로 컴파일해 image-check가 본다(`dockerfile`), 대리 설치가 복사·sha256 대조·모드 0555·덮어쓰기를 하고 실패마다 정한 코드로 끝난다(`agent-install`), 진입점이 정해진 코드로 끝나고 실행기 쪽 코드의 듣는 API는 `agent-listener.ts`의 경로 유닉스 소켓 하나뿐이며 대리 쪽은 듣지 않고 환경을 읽는 곳은 `src/main/`의 열세 진입점(`author`·`body-init`·`diagnosis`·`executor`·`ledger-copy`·`ledger-init`·`observation-relay`·`reader`·`result-dir-init`·`reviewer`·`role-agent`·`session-executor`·`supervisor`)뿐이다(`entrypoints`), 결과 폴더 준비가 결과 보관 폴더를 0700으로 만들거나 고치고 그 밖은 고치지 않고 정한 코드로 끝난다(`result-dir-init`), `CODEOWNERS`·`build.yaml`·Renovate 정책(`repo`), 비밀 검사의 꼴과 경계(`secret-scan/`), 관측 중계의 허용 경로·우회 거절·가림·상한·실패 코드·기록(가짜 API 서버와 실제 진입점 프로세스 포함, `observation/`), 진단 역할 프로그램의 메모·상한·도구 목록·자격이 새지 않음(가짜 모델과 실제 연결기 프로세스, 실제 관측 중계, 가짜 API 서버, `diagnosis/`), 진단 역할 이미지의 단계와 관리 설정(`images/diagnosis-image`), 격리 읽기의 부탁·글 모으기·모으지 못하면 모델을 띄우지 않는 것·자료 싸기·첫 줄과 끝의 판정·검사를 지난 답만 결과가 되는 것(가짜 GitHub와 가짜 실행 파일, `reader/`)과 그 이미지(`images/reader-image`), 검증 샌드박스의 인자·시작 표식·멈추기·판정, Claude Code 작성 실행의 인자·환경·띄우기 전의 거절·끝의 판정(가짜 실행 파일), 결과 수집의 거절과 읽는 사이의 바뀜, 다시 지은 소스의 트리, 검증의 차례와 영수증과 내보내기 전 비밀 검사(가짜 bwrap과 가짜 `/proc`), 띄우는 곳이 두 파일이라는 것(`author/`), 계약 `olive-control/v1`과 그 fixture(`contract/`), 작업자 실행기의 지시 처리·지속 상태·연결 수명·정리(`executor/`), 세션 실행기의 설정·맞춤·인사·다시 붙기·세대 판단(규칙 확인·인수)·`session_stop`·재전송·`session_start`와 자격 받기·세션 입력 넣기·도구 호출·깨짐 감시와 수신점 검사·앞 세대 폴더 지우기·종료 코드 표(실제 MCP 연결기 프로세스와 실제 도구 소켓 포함, 가짜 본체 포트와, 가짜 hc·가짜 본체 프로세스에 붙인 실제 본체 포트, `session/`), 본체 이미지의 단계·확인 줄·본체 init·연결기의 musl 컴파일과 자리(연결기는 관리 설정의 `command`와 대조)·배포본 없음과 빈 붙일 자리(`images/body-image`), 본체 관리 설정의 키와 값(`config/claude-managed`), 실제 감독 조립과 세션 실행기 조립·본체 init·MCP 연결기 프로세스를 가짜 hc·가짜 모델·가짜 현관과 함께 돌린 세션 한 바퀴(`e2e/`).

**`bun test`가 아니라 `bun run test`다.** `bun test`는 시험이 0개인 파일(빈 파일, 블록 주석으로 감싼 파일)을 결과에서 빼고 0으로 끝난다. `bun run test`는 `test/run.ts`를 돌린다. `test/run.ts`는 이름순으로 정렬한 시험 파일을 번갈아 두 갈래로 나누고(`test/lanes.ts`), 갈래마다 `bun test` 프로세스를 하나씩 나란히 띄운다. 두 갈래의 출력은 섞여 나오므로 실패한 시험은 `(fail)` 줄의 이름으로 찾는다. 갈래마다 `TMPDIR`이 다르지만 포트, `/tmp`의 고정 경로, 프로세스 목록은 함께 쓴다: 시험이 고정 이름을 쓰면 나란히 돌 때 부딪힌다. 시험 하나의 상한은 Bun의 기본값 5초가 아니라 20초이고, 시험이 스스로 정한 상한은 그대로다. `test/run.ts`가 두 갈래가 모두 끝나기를 기다린 뒤 `bun test --reporter=junit`의 결과 파일을 갈래마다 읽어, 한 갈래라도 `bun test`가 실패했거나 다음이면 실패한다.

- 시험 파일 이름이 허용 꼴이 아니다. 허용 꼴은 점으로 시작하지 않는 소문자 `*.test.ts` 하나다. Bun은 숨김 파일(`.x.test.ts`)과 대소문자가 다른 이름(`x.TEST.ts`), `.spec`·`_test`·`_spec`도 시험으로 읽는다. 이런 이름의 파일이 있으면 내용과 무관하게 실패한다(빈 파일이면 Bun이 결과에 아무것도 남기지 않아 실행 수로는 잡을 수 없다). 훑는 범위 안의 심링크도 실패다.
- 결과 파일이 없는 갈래가 있다(Bun은 실행된 시험이 0개면 결과 파일을 쓰지 않는다).
- 실행된 시험이 0개다.
- 허용 꼴의 시험 파일 가운데 실행된 시험이 0개인 파일이 있다.
- skip·todo로 남은 시험이나 통과로 읽을 수 없는 시험(`<skipped>`·`<failure>`·`<error>` 밖의 모르는 자식)이 있다. 결과는 containment 검사와 같은 규칙(`test/junit.ts`)으로 XML 문서로 읽고, 형식이 다르면(모르는 요소, 맨 위 합계와 testcase 수의 어긋남) 세지 않고 실패한다.

훑는 범위는 Bun과 같다. 이름이 점으로 시작하는 폴더와 `node_modules`에는 들어가지 않는다(Bun도 그 안의 시험을 읽지 않는다).

`.only`와 `.if(false)`는 시험을 결과에서 아예 빼므로 위 확인으로 잡히지 않는다. 그래서 `test/repo.test.ts`가 `test/`의 소스에서 이 표시들을 막는다. 일부 시험만 돌리려면 `bun test <이름>`을 쓴다(`bun run test`는 인자를 받지 않는다).

## 계약 `olive-control/v1`

감독, 실행기, 현관이 함께 쓰는 계약(서명 봉투, 지시 여섯, 영수증, 보고, 전송 규칙, 거절 사유)이다. 코드는 `src/contract/v1/`이고 다른 코드는 `index.ts`만 import한다. 요약 표는 `src/contract/v1.md`.

- 입출력이 없는 순수 모듈이다. 시계, 키, 세대, nonce 저장소, 무작위 값은 인자로 받는다. `test/contract/static.test.ts`가 import와 API를 막는다.
- **판 규칙:** main에 병합된 판 안에서 칸, 동작, 받는 쪽 거절 경계(수명 상한, 시계 오차, 맞춤 대기 기한, 임대 상한, 크기·개수 상한, 허용 값, 거절 사유)를 바꾸지 않는다. 바꾸면 새 판을 만든다. 예외는 둘이고 모두 `pr_review`의 `task_start`에 굳은 뒤 더한 칸이다: 자체 리뷰의 `bundle`과 공개 PR 리뷰의 `subject`. 그 역할의 시작을 보내는 감독도 받는 실행기도 배포되기 전이고 다른 역할의 바이트와 표본은 그대로다(`src/contract/v1.md` "지시"). 두 칸 모두 모르는 판의 실행기는 그 시작을 버리므로 **리뷰 실행기를 감독의 설정보다 먼저 올린다**(아래 "공개 PR 리뷰를 켜기 전에"로 시작하는 줄). `v2`는 현관 계약(아래)의 이름이고, 실행기 계약의 다음 판의 이름은 그때 정한다. 병합 전의 판은 아직 아무도 고정하지 않았으므로 그 PR 안에서 고친다. `limits.ts`에서 "기본값(관리자 미확정)"으로 적은 것은 내는 쪽 기본값(예: 맞춤 봉투의 발급 수명 `STOP_SYNC_TTL_MS`)과 운영 숫자(전달 상한, 갱신·끊김 시간 등)뿐이다. 이것들은 받는 쪽 경계 안에서만 같은 판에서 바꾼다(예: `STOP_SYNC_TTL_MS`는 `STOP_SYNC_TTL_MAX_MS` 15초 이하). 경계와의 관계는 시험이 지킨다.

### fixture

`contracts/fixtures/v1/accept/`와 `reject/`에 사례 하나가 JSON 파일 하나다. 다른 구현(현관 등)은 우리 코드 없이 이 파일만 읽어 자기 검증기를 시험한다.

- 사례의 칸: `keys`(믿는 공개 키, 주체 이름 → Ed25519 32바이트의 base64url), `context`(`now`, `expected_recipient`, `stop_generation`(`null`은 세대 없음), `stop_sync_challenge`(기다리는 정지 세대 맞춤의 `challenge`와 그 요청을 실은 시각 `sent_at`, 없으면 `null`), `run_generations`, `spent_nonces`), `message`(봉투), `expect`(`{ok: true, adopted_stop_generation}` 또는 `{ok: false, reason}`. `adopted_stop_generation`은 받아들이며 올린 정지 세대, 아니면 `null`), `signing_input`(서명한 바이트의 글).
- 거절 사례는 `base`(통과 사례)에서 `changed`에 적은 곳만 다르다. 시험이 이것을 대조한다.
- **개인 키는 저장소에 없다.** `bun run fixtures`가 부를 때마다 주체별 키를 새로 만들어 서명하고 공개 키만 파일에 쓴다. 그래서 사례 하나만 고쳐 다시 서명할 수 없고 늘 전부 다시 만든다(모든 파일의 서명과 키가 바뀐다). 사례를 지웠으면 그 파일도 지운다(시험이 남은 파일을 잡는다).

## 계약 `olive-control/v2` (현관)

현관과 감독 사이의 계약이다(D-65·D-66·D-68). 실행기 연결은 `olive-control/v1`을 그대로 쓰고, 감독은 연결의 상대마다 판을 대조한다. 코드는 `src/contract/v2/`이고 다른 코드는 `index.ts`만 import한다. 요약은 `src/contract/v2.md`(맨 위에 동작 서른여섯의 전체 표).

- **굳은 판이다.** 판 규칙(위 v1 절)이 v2에도 같아서, 칸, 동작, 받는 쪽 거절 경계(`v2.md` "상한"의 받는 쪽 값 포함)를 바꾸려면 새 판을 만든다. 입력 자료(B-F05)의 꼴만 자료 안의 `v`로 따로 올린다(`v2.md` "판을 올리고 되돌리는 순서"). 굳은 뒤 같은 판에 더한 것은 저장소 기준 조회 쌍, PR 고정 조회 쌍, PR 리뷰 내용의 꼴, 지식 글 조회 쌍, 배운 문장 조회 쌍이고, 있던 동작과 봉투는 그대로다(`v2.md` "저장소 기준 조회", "PR 고정 조회", "PR 리뷰 내용 v1", "지식 글 조회", "배운 문장 조회"). 근거: 후보로 표시한 판은 현관(O08)이 표본으로 자기 검증기를 독립 검증한 뒤 후보 표시를 떼는 PR에서 굳고(관리자 결정 2026-11-20, D-87), 떼는 때는 시험 클러스터에서 입력·답 글·후보 내용 조회를 붙여 본 뒤 운영 연결 직전이다(D-229). D-229가 알고 정한 대가: 시범에서 쓰지 않는 묶음(카드·게시·이벤트, 관측)은 표본 검증만으로 굳었다. 표본은 현관의 독립 검증기가 바이트 그대로 재생하는 상호 운용의 기준이다. 실행기 계약 v1의 판 규칙은 그대로다.
- **v1과 다른 점.** 정지·실행 세대는 머리가 아니라 효과 동작의 본문에 실려 서명에 묶이고, 받는 쪽이 자기 권위 값과 대조해 옛 세대를 거절한다. 연결은 인사(`handshake`)로 시작해 판과 정책 revision을 대조한다. 정책이 어긋난 연결에서는 뜻이 고정된 사실의 조회와 정지의 준비·확정만 받는다. 효과 요청은 (보낸 쪽, `job_id`)로 가리키는 작업이고, 그 결과는 `job_lookup`·`job_status`로 묻는다. 서명 바이트는 v1 공개 면의 `canonicalJson`·`digestOf`로 만들어 정규화가 한 벌이다.
- **표본.** `contracts/fixtures/v2/frontdoor/accept/`와 `reject/`(통과 95, 거절 208). `bun run fixtures:v2`로 다시 만든다. v1 생성기(`bun run fixtures`)와 따로이고 v1 폴더에는 쓰지 않는다. 개인 키를 남기지 않는 것과 늘 전부 다시 만드는 것은 v1 표본과 같다.
- **내용 벡터.** `contracts/fixtures/v2/content/`에 비서명 바이트 벡터 둘(B-F05 입력 자료 `b-f05-input-v1.json`, B-F04 답 글 내용 `b-f04-reply-v1.json`, 규칙은 `v2.md`). 봉투 표본이 아니라 위 수에 들지 않고 `fixtures:v2`가 만들지 않는다. 다른 구현은 바이트 그대로 복사해 대조한다. 입력 자료 v1·v2를 함께 견주는 표본은 `contracts/fixtures/input-material/`에, PR 리뷰 내용의 표본은 `contracts/fixtures/pull-review/`에 있다.

## 계약 `olive-control/v3` 세션 입출력

감독과 세션 실행기 사이에서 세션에 입력 한 건을 넣고 모델의 도구 호출·답을 나르는 동작 다섯(`session_input`, `session_input_withdraw`, `receipt_input`, `tool_call`, `tool_result`)이다. 코드는 `src/contract/session-io/`이고 다른 코드는 `index.ts`만 import한다. 요약은 `src/contract/session-io.md`.

- **정해진 판이다(D-262).** 새 판 + 서명 메타 + 값 틀과 판 이름 `olive-control/v3`은 관리자 결정 D-262다. 이름은 `limits.ts`의 `CONTRACT` 한 곳에 있다. 판 규칙은 v1과 같다: 칸, 동작, 받는 쪽 거절 경계를 바꾸려면 새 판을 만든다. 감독(`src/supervisor/dispatch/session-input.ts`·`tool-calls.ts`)과 세션 실행기(`src/session/input.ts`·`tools.ts`)가 이 판으로 입력과 도구 호출을 나른다.
- **v1 위에 동작만 더한다.** 인사·맞춤·세션 지시·영수증·`ack`는 v1 그대로이고 같은 연결에 두 판의 봉투가 섞인다. 받는 쪽은 머리의 `contract`로 검증기를 고른다(서로 상대 판의 봉투를 `contract_mismatch`로 거절). 인사로 판을 고르지 않는다: v1 `hello`에 칸을 더하면 v1이 바뀐다. 이 판의 동작은 방향 표에서 감독과 세션 실행기 사이로만 정해져 있어 작업자 실행기 연결은 그대로다.
- **원문은 봉투에 없다.** 입력 원문·도구 인자·도구 결과는 같은 연결의 값 틀(`src/transport/framing.md`의 `0x02`)로 오고, 서명된 메타는 식별자·digest·길이·만료만 싣는다(D-232, D-95와 같은 꼴). 값 상한은 65,536바이트(B-F05 입력 자료의 상한)다.

## 폴더

```text
src/main/
├── supervisor.ts   # 감독 진입점: 환경 → 조립(src/supervisor/runtime/boot.ts), 기동 뒤 관리 통로 소켓을 듣는다
├── ledger-init.ts  # 장부 초기화 진입점(D-110): 빈 장부 볼륨에 감독 장부를 create로 한 번 만든다(감독과 같은 환경 이름 하나만 읽는다)
├── ledger-path.ts  # 감독과 장부 초기화가 함께 쓰는 장부 자리(환경 이름, 파일 이름)
├── ledger-copy.ts  # 장부 사본 작업 진입점(D-266): 감독에 사본 작업 신원으로 붙어 장부 사본 하나를 받고 대조해 R2에 올리고 14일 지난 것을 지운다(src/ledger-copy/, 듣지 않는다)
├── result-dir-init.ts # 결과 보관 폴더 준비 진입점(D-177): 감독 파드 init 컨테이너에서 결과 폴더를 이 uid 소유·0700으로 맞춘다(감독과 같은 환경 이름 하나만 읽는다)
├── observation-relay.ts # 관측 중계 진입점: 환경 → src/observation/relay.ts(HTTP를 듣는다)
├── admin.ts        # 감독 관리 진입점: 감독 컨테이너에서 kubectl exec로 status(관리 소켓에 붙는다, 환경을 읽지 않고 듣지 않는다)
├── executor.ts     # 작업자 실행기(제어 컨테이너) 진입점: 환경 → 조립(src/executor/runtime.ts)
├── session-executor.ts # 세션 실행기(세션 파드 제어 컨테이너) 진입점: 환경 → 조립(src/session/runtime.ts)
├── body-init.ts    # 본체 init(세션 파드 본체 컨테이너 PID 1) 진입점: 고정 인자 넷 + 출구 프록시 환경 하나 → src/body/init.ts
├── body-mcp.ts     # 본체의 MCP 연결기(stdio) 진입점: 표준 입출력 → src/body/mcp.ts(환경을 읽지 않는다)
├── diagnosis.ts    # 진단 역할 프로그램 진입점: 표준 입력의 질문 → src/diagnosis/run.ts → 표준 출력의 결과
├── author.ts       # 작성 역할 프로그램 진입점: 표준 입력의 부탁 → src/author/run.ts → 표준 출력의 결과와 변경 묶음 파일 하나
├── reader.ts       # 격리 읽기 역할 프로그램 진입점: 표준 입력의 부탁(질문과 읽을 PR이나 이슈) → src/reader/run.ts → 표준 출력의 결과
├── reviewer.ts     # 자체 리뷰 역할 프로그램 진입점: 표준 입력의 부탁과 변경 묶음 파일(공개 PR이면 부탁만) → src/reviewer/run.ts → 표준 출력의 결과
├── diagnosis-mcp.ts # 진단의 조회 도구 연결기(stdio) 진입점: 고정 인자 둘(환경을 읽지 않는다)
├── role-agent.ts   # 역할 컨테이너의 대리 진입점: 환경 → prepare → 제어 소켓에 붙음
├── agent-install.ts # init 컨테이너의 대리 설치(이미지의 대리 → 공유 볼륨)와 새 세대 표식(환경을 읽지 않는다)
├── no-role.ts      # 이미지 기본 명령: 역할을 고르지 않으면 실패
└── placeholder.ts  # 자리 진입점이 함께 쓰는 종료 코드와 메시지
src/contract/v1/    # 계약 olive-control/v1(순수 모듈), 요약은 src/contract/v1.md
src/contract/v2/    # 계약 olive-control/v2(현관과 감독), 요약은 src/contract/v2.md
src/executor/       # 작업자 실행기의 핵심(환경을 읽지 않는다. 실제 파일·시계·소켓은 진입점이 넘긴다)
├── runtime.ts      # 기동 조립: 재료 → 저장소 → worker → (회복 대조) → 대리 hello → recover → 감독 소켓 하나, 붙은 뒤 잠금이면 회복 요청과 94
├── store.ts        # 지속 상태: 저장소 ID, 정지 세대, nonce, 실행 상태와 사건의 전이(commit), 연산별 저장 장애, 장부 대조와 표식, 회복 요청
├── worker.ts       # 지시 처리, 효과 직전 확인, 영수증·결과 보고, 재시작 뒤 대조
├── link.ts         # 연결 하나의 수명: 정지 세대 맞춤 → hello → 재전송(맞은편은 LinkPeer: 작업자·세션 실행기)
├── tls-reload.ts   # TLS 파일 셋 읽기와 다시 붙을 때마다 다시 읽는 클라이언트(작업자·세션 실행기가 함께 쓴다)
├── reconnect-gate.ts # 앞 연결의 지시 처리가 끝난 뒤에만 다시 붙는 문(작업자·세션 실행기가 함께 쓴다)
├── deadline.ts     # 단조 시계의 절대 기한으로 판정하는 기다림(두 실행기의 조립, tls-reload.ts, reconnect-gate.ts가 함께 쓴다)
├── bundle-inbox.ts # 받은 변경 묶음을 작업자에게 한 번 넘기는 우편함(프로필에 inputFile이 있을 때만, 설명은 bundle-inbox.md)
├── brief-inbox.ts  # 받은 질문을 작업자에게 한 번 넘기는 우편함(프로필의 stdin이 "brief"일 때만, 설명은 brief-inbox.md)
├── profile.ts      # 역할 프로필, 허용 목록 환경, 자격 digest 대조
├── launcher.ts     # 역할 프로그램 띄우기(띄우는 곳은 여기 하나)
├── containment.ts  # 실제 전체 신호 능력을 만드는 제품 입구(PidSpace.record 한 자리)
└── containment-core.ts # PID 공간의 스캔·종료·세기 알고리즘(신호 능력을 스스로 만들지 않는다)
src/session/        # 세션 실행기(환경을 읽지 않는다): 설정(config.ts), 저장소(store.ts), 세대 판단(generation.ts), LinkPeer 구현(peer.ts), 기동 조립(runtime.ts), session_start(start.ts), 세션 입력(input.ts), 넣은 말에 남은 일의 기억(word.ts), 오류로 끝난 턴의 기억과 새로 여는 간격(failed-turns.ts·turn-report.ts), 도구 호출(tools.ts·tool-socket.ts·tool-wire.ts), 본체 포트(body-port.ts·child.ts·credential-socket.ts), 중계 터미널 프로그램(relay-serve.ts·relay-socket.ts), 중계 폴더의 꼴(relay-layout.ts)
src/body/           # 본체 init과 MCP 연결기(환경을 읽지 않는다. 출구 프록시는 진입점이 읽어 넘긴다): 자격·중계·도구 소켓에 붙기(socket.ts), Claude를 PTY에서 띄우기(program.ts), 차례(init.ts), 감독과 현관이 넣는 글의 표시(marks.ts, 격리 읽기의 결과 검사도 쓴다), 종료 코드(exit.ts), stdio MCP 서버(mcp.ts), 연결기 지켜보기(connector.ts), 모델 인증 확인 읽기(auth-watch.ts), PID 1의 고아 거두기(reap.ts), 앞 실행 폴더 지우기(sweep.ts)
src/supervisor/admin/ # 감독 관리 통로: 경로 유닉스 소켓 하나(/tmp/olive-admin.sock, 0600)의 읽기 전용 상태 조회와 시험 작업 넣기(시험 값에서만), 설명은 아래 "감독 관리 통로"
src/ledger/         # 감독 장부(SQLite)와 재시작 복원, 요약은 src/ledger/ledger.md
src/ledger-copy/    # 장부 사본 작업: 감독과의 바이트 꼴(wire.ts, 양쪽의 원천), 받기·대조(fetch.ts), R2 객체 이름·보관 판정(objects.ts), R2 포트(store.ts), 올리기·되읽기·지우기(upload.ts), 한 바퀴와 종료 코드(job.ts)
src/observation/    # 관측 중계(환경을 읽지 않는다): 허용 리소스 표(resources.ts), 요청 대조(request.ts), 로그·지표의 요청 대조(signals-request.ts)와 시간 범위 확인(logsql.ts·metricsql.ts), 줄인 모드의 줄 수 세기(log-words.ts)와 이미지 태그(image-tag.ts), 로그·지표의 답(signals-answer.ts), 나가는 요청(upstream.ts), 가림(redact.ts)과 메시지에 되풀이된 값 찾기(echoes.ts), 줄인 모드에서 아는 칸만 남기기(facts.ts), 서버와 답(relay.ts), 설명은 src/observation/observation.md
src/author/         # 작성 역할의 코드(환경을 읽지 않는다). 원본 받기(fetch.ts), 압축본 해석(archive.ts), 작업 공간(workspace.ts, 셋의 설명은 source.md)과 고정 명령을 네트워크 없는 bwrap 안에서 돌리는 검증 샌드박스(sandbox.ts, 설명은 sandbox.md)와 작업 폴더 하나에서 Claude Code를 샌드박스를 강제한 채 한 번 돌리는 작성 실행(claude.ts·claude-settings.ts·claude-stream.ts, 설명은 claude.md), 저장소 하나에서 바뀐 파일만 담는 변경 묶음의 짓기와 읽기(bundle.ts·paths.ts·git-object.ts, 바이트의 모양은 bundle.md), 고친 작업 폴더에서 그 묶음을 만드는 결과 수집(collect.ts)과 원본과 묶음만으로 검증할 소스를 새 폴더에 다시 짓기(source.ts, 둘의 설명은 collect.md), 그 소스를 정해진 명령(commands.ts)으로 검증해 영수증을 내고 나갈 바이트의 비밀을 검사하기(verify.ts, 설명은 verify.md)다. 이 부품들을 한 번의 실행으로 잇는 것은 run.ts, 모델에게 주는 고정 지시는 prompt.ts, 결과의 꼴은 result.ts다(설명은 author.md)
src/diagnosis/      # 진단 역할 프로그램과 조회 도구의 연결기(환경을 읽지 않는다). 설명은 src/diagnosis/diagnosis.md
src/reader/         # 격리 읽기 작업자에게 넘기는 원문 묶음과 그 결과의 모양, 결과 검사기(순수 모듈), 원문을 GitHub 공개 저장소에서 모으는 수집기(collect.ts). 설명은 src/reader/reader.md. PR이나 이슈 하나의 글을 모아 도구 없는 Claude Code에 한 번 보이는 역할 프로그램은 run.ts, 부탁은 request.ts, 읽을 수 있는 저장소는 targets.ts, 모델에게 주는 글은 prompt.ts, 모델에 묻는 값은 claude.ts(띄우기는 src/claude/), 모델 한 번의 상한은 limits.ts, 역할의 결과는 role-result.ts다(설명은 role.md)
src/claude/         # 도구 없는 Claude Code에 글 하나를 한 번 보이는 실행 틀(환경을 읽지 않는다). 띄우기와 끝내기는 ask.ts, 첫 줄과 이벤트의 판정은 ask-stream.ts다. 격리 읽기와 두 리뷰가 쓴다. 판은 version.ts, 답에 든 자격의 조각은 credential-echo.ts(작성도 쓴다). 추가 과금의 판정(usage-credits.ts)은 진단과 작성도 쓴다. Claude에 주는 PATH와 환경 이름, 출구 프록시 값의 검사(env.ts)는 본체도 쓴다. 설명은 src/claude/ask.md
src/github/         # 자격 없이 GitHub의 공개 자료를 CONNECT 프록시로만 받는 한 자리(get.ts). 작성 역할의 원본 받기와 격리 읽기의 수집기가 함께 쓴다
src/reviewer/       # 자체 리뷰에 넘길 자료(material.ts·diff.ts), 지시문(instructions.ts), 결과 검사와 영수증(review.ts). 순수 모듈이다. 설명은 src/reviewer/reviewer.md. 이것들과 리뷰 실행을 한 번의 실행으로 잇는 것은 run.ts, 나갈 글의 비밀 검사는 outgoing.ts, 역할의 결과는 result.ts다(설명은 role.md). 공개 PR을 두 커밋으로 보는 부탁은 pull-*.ts다(설명은 pull.md)
src/reviewer/claude.ts # 그 자료를 도구 없는 Claude Code에 한 번 보이는 리뷰 실행(띄우기는 src/claude/). 리뷰의 모델은 model.ts 하나에 있다
src/secret-scan/    # 비밀 검사(scan.ts, 비밀을 뜻하는 이름은 names.ts, 쿠키와 인증 머리글은 headers.ts, 가림 표시는 mark.ts, 중계의 칸에서 끝이 분명하지 않은 값은 open-end.ts): 글에서 자격·이메일·tailnet 이름·Tailscale 주소를 가리거나 막는다. 밖으로 나가는 글을 다루는 곳이 함께 쓴다
contracts/fixtures/v1/  # 계약 사례(accept/, reject/)
images/body/        # 세션 파드 본체 이미지의 Containerfile(Claude Code 배포본은 세션 파드 차트가 붙인다)
images/diagnosis/   # 진단 역할 이미지의 Containerfile(Claude Code 배포본은 차트가 붙인다)
images/author/      # 작성 역할 이미지의 Containerfile(Claude Code 배포본은 파드가 붙인다)
images/reviewer/    # 자체 리뷰 역할 이미지의 Containerfile(Claude Code 배포본은 파드가 붙인다)
images/reader/      # 격리 읽기 역할 이미지의 Containerfile(Claude Code 배포본은 파드가 붙인다. 레지스트리에 올리지 않는다)
config/diagnosis/   # 진단 역할 이미지의 /etc/claude-code에 들어가는 관리 설정
config/claude/      # 본체 이미지의 /etc/claude-code에 들어가는 관리 설정 둘
contracts/fixtures/v2/frontdoor/  # v2 표본(accept/, reject/)
contracts/fixtures/v2/content/    # v2 내용 바이트 벡터(B-F05·B-F04, 비서명)
contracts/fixtures/public-check/  # 봇의 공개 검사와 판정을 견주는 표본(봇 저장소가 사본을 둔다)
contracts/fixtures/thread-context/ # 현관이 붙이는 기록의 표본(봇 저장소가 사본을 둔다)
contracts/fixtures/input-material/ # 입력 자료 v1·v2의 받음·거절 표본(봇 저장소가 사본을 둔다)
contracts/fixtures/pull-review/   # PR 리뷰 내용의 받음·거절 표본(봇 저장소가 사본을 둔다)
test/               # 시험(*.test.ts)과 시험 명령(run.ts). test/contract/는 계약 시험과 fixture 생성, test/executor/는 실행기 시험과 가짜 역할 프로그램, test/e2e/는 세션 한 바퀴 종단 시험
```

### 실행기 시험의 실제 프로세스

`test/executor/containment.test.ts`의 실제 프로세스 사례는 `bwrap --unshare-pid --unshare-user`로 만든 PID namespace 안에서만 돈다. 그 안의 `kill(-1)`은 밖에 닿지 않는다. `bwrap`이나 비특권 user namespace가 없으면(이미지의 `test` 단계가 그렇다) 그 사례를 등록하지 않고 이유를 한 줄 찍는다. 개발 기계에서 반드시 돌리려면 `OLIVE_REQUIRE_BWRAP=1 bun run test`로 없을 때 실패하게 한다. 호스트의 PID 공간에서 정리 코드에 진짜 신호를 주는 시험을 쓰지 않는다. `필터 거절` 사례만 bwrap 밖에서 자식 하나를 띄운다(신호는 보내지 않는다): bwrap은 새 권한 금지를 늘 켜서 커널이 대리의 필터를 거절하는 길을 볼 수 없다. 새 권한 금지가 이미 켜졌거나 `CAP_SYS_ADMIN`이 있으면 등록하지 않고 이유를 찍는다.

GitHub 검사 `containment`(`.github/workflows/containment.yaml`)는 호스트 러너의 일반 계정으로 이 사례와 아래 검증 샌드박스의 사례만 돌리고, `test/containment-junit.ts`가 JUnit 결과를 XML 문서로 해석해, 통과한 "실제 프로세스" 사례의 이름 집합이 시험 파일마다의 기대 이름 목록(`EXPECTED`)과 정확히 같고 skip·todo·실패가 0개일 때만 성공시킨다. 사례를 더하거나 빼거나 이름을 바꾸면 그 목록을 같은 변경에서 고친다. 이 검사는 러너의 일회용 가상 머신에 Ubuntu `apparmor-profiles` 패키지가 주는 bwrap 전용 AppArmor 예외 프로필(`/usr/share/apparmor/extra-profiles/bwrap-userns-restrict`) 하나만 올리고, 머신 전체의 user namespace 제한(`kernel.apparmor_restrict_unprivileged_userns`)은 그대로 둔다. `build / test`는 이미지 빌드 안에서 돌아 bwrap이 없으므로 bwrap을 쓰는 사례를 돌리지 않는다.

- harness(`containment-harness.ts`)는 실제 신호를 쓰기 전에 bwrap이 만든 공간 안인지 스스로 확인한다(시험이 넣는 `--setenv` 표식, 자기 번호 1·2, 호스트가 아닌 `uid_map`). 아니면 신호 없이 끝난다.
- `python3`(`/usr/bin/python3`)가 없으면 `nondumpable`·`zombieleader`·`tighthop`·`대리 seal`·`대리 sealkill` 사례만 등록하지 않고 이유를 찍는다. `nsenter`(`/usr/bin/nsenter`)가 없으면 `foreign` 사례만 등록하지 않는다.
- `foreign` 사례는 시험이 bwrap 공간 밖에서 프로세스 하나를 합류시켜, 전체 신호가 나가지 않고 후손이 살아남는 것을 본다. `latespawn`·`nondumpable`은 해당 조건이 실제로 성립했는지 그 프로세스가 증인 파일에 직접 적는다(`latespawn`은 TERM 처리 중 새로 뜬 후손 자신이 적는다).
- `회복` 사례는 제어 진입점(`src/main/executor.ts`)을 bwrap 안에서 띄우고, 세대 표식의 고정 경로 `/opt/olive-generation`에 사례의 폴더를 붙인다(`--tmpfs /opt` 위). 이 진입점은 신호를 보내지 않는다(정리는 원격이다). 시험은 띄운 bwrap 자식 하나만 핸들로 끝내고 `--die-with-parent`가 안을 거둔다.
- `test/author/sandbox.test.ts`의 `검증 샌드박스` 사례는 제품 코드가 `bwrap --unshare-all`로 띄운 명령을 본다. 등록하지 않거나 실패하는 규칙은 위와 같다. 시험은 신호를 보내지 않고, 남은 프로세스는 그 시험만 쓰는 인자를 `/proc`에서 찾아 센다.
- 일반 실행기 시험(`worker`·`ordering`·`recovery`·`hardening`·`evidence`)이 띄운 역할 프로그램은 그 자식의 핸들(`SpawnedChild`)로만 끝낸다. 끝난 자식의 숫자 PID에 신호를 보내지 않는다(번호가 재사용되면 무관한 프로세스가 맞는다).

### PID 공간 정리가 증명하는 것과 기대는 것

`kill(-1)`은 호출자의 PID 공간 전체에 간다. 그 공간이 전용인지는 코어가 다 증명할 수 없어 둘을 나눈다.

**코어가 스스로 확인한다(`containment-core.ts`):**

- 기록할 때 자기와 PID 1 밖의 프로세스가 없고, 기준 스캔이 경합하지 않았다.
- 스캔과 신호마다 PID namespace와 `/proc`이 기록한 그대로다. 다르면 신호를 보내지 않고 남은 수를 `null`로 답한다.
- 전체 신호는 바로 앞 스캔의 확인이 완전할 때만 보낸다. 공간 동일성·목록·상태·부모·합류 여부를 확인하지 못했으면 보내지 않고 슬롯을 미확인으로 둔다. 부모가 공간 밖으로 보인 프로세스가 남아 있는데 스레드만 읽는 사이 사라져 생존을 가를 수 없는 경우도 같다. 프로세스 자체가 사라졌거나 부모가 공간 안인 프로세스의 스레드가 사라진 단순 경합은 막지 않는다(fork 연쇄를 끝낼 수단이 이 신호다).
- 그 스캔에 부모가 공간 밖인 살아 있는 프로세스(PPid 0, 공간의 init과 자기 제외. 리더가 Z여도 산 스레드가 있으면 살아 있다)가 보이거나 다른 계수가 이미 그것을 봤으면 신호를 보내지 않는다. 그 뒤로는 다시 보내지 않고 0도 말하지 않는다.

**호출자의 보증에 기댄다(`dedicated: true`):**

- 이 공간을 전용으로 만들고 독점하는 쪽이 따로 있다. `dedicated: true`는 그 보증이고 코어는 증명하지 못한다.
- 합류한 프로세스의 부모가 먼저 끝나면 공간의 init 밑으로 옮겨져 PPid 0이 사라진다. 스캔과 신호 사이에 들어온 프로세스도 볼 수 없다.

**조립(U3b)이 지킬 조건:** 전용 PID 공간 안에서만 `PidSpace.record({ dedicated: true })`를 부르고, 그 공간에 다른 작업을 합류시키지 않는다(`exec` 류의 진입 포함). 제품 코드는 `containment-core.ts`를 직접 import하지 않는다(`static.test.ts`가 막는다). 전용 공간을 누가 만들고 독점하는지는 U3b와 배포 쪽이 정한다. 실행기만 다시 뜨고 같은 공간에 앞 작업의 후손이 남으면 기준 스캔이 `baseline_not_clean`으로 거부해 `recover`에 정리 능력을 넘길 수 없으므로, U3b는 파드·컨테이너 재시작 때의 공간 수명을 정하고, 거부되면 슬롯을 보류한 채 그 공간의 종료를 밖에서 확인한다.

### 알려진 결함

아래는 이 코드가 **아직 보장하지 않는 것**이고, 조립하는 쪽이 지킬 조건이다. 조립(`src/executor/runtime.ts`)은 저장소의 낮은 쓰기 입구를 부르지 않고(상태와 사건은 `WorkerExecutor`로만 만든다), `recover`가 거절되면 연결 전에 87로 끝나며, 연결 뒤 지시 처리가 던지면 그 `WorkerExecutor`를 버리고 89로 끝나 컨테이너 재시작에 맡긴다(아래 "작업자 실행기 진입점").

- **저장소의 낮은 쓰기 입구:** `beginRun`과 `addOutbox`는 상태의 전제와 사건 ID의 중복을 대조하지 않고 쓰고 `commit`은 새 사건의 실행·세대와 배치 안의 ID 중복을 보지 않으므로, 이 입구에 임의의 기록이나 사건을 넘기면 전제 없는 상태가 적히거나 기존 사건 파일이 덮인다. 닫는 조건(조립): 실행 상태와 사건은 `WorkerExecutor`로만 만들고, 임의의 `RunRecord`, 원시 outbox 사건, 다른 실행의 사건을 섞은 배치를 저장소에 넘기지 않는다.
- **첫 접수 영수증의 서명 실패:** 시작 기록을 적은 뒤 첫 `receipt_accepted`의 서명이 예외를 던지면 사건 없는 `preparing` 기록이 슬롯을 쥔 채 남아, 서명이 회복돼도 재시작 전까지 새 시작을 받지 못하고 같은 ID의 재전송에도 답하지 못한다. 닫는 조건(조립): 첫 사건을 예약하기 전에 로컬 서명이 실패하면 그 `WorkerExecutor`를 계속 쓰지 않고 버린 뒤, 서명이 회복되면 기동 순서대로 다시 연다.
- **끝난 실행의 재정리 중 종료 영수증 서명 실패:** 이미 끝난(도는 실행이 아닌) `unknown_running`을 취소로 다시 정리하다 남은 수 0을 보고 `checking`을 예약한 뒤 그 `receipt_stopped`의 서명이 실패하면, 그 실행은 `checking`에 남아 재시작 전까지 슬롯을 쥐고 서명이 회복돼도 후속 취소가 그것을 다시 정리하지 않는다. 닫는 조건(조립): 지시 처리(`Connection.receive`)나 `recover`가 로컬 서명 예외로 거절되면 그 `WorkerExecutor`를 버리고, 서명이 회복되면 기동 순서대로 다시 연다(기동 복원이 `checking`을 다시 센다).

### 작업자 실행기가 감독 쪽에 기대는 것

v1을 바꾸지 않고 실행기가 정한 동작이다. 감독 작업은 이것을 전제로 한다.

- **첫 임대:** `task_start`에는 임대 칸이 없어 첫 임대는 `issued_at + RUN_LEASE_MAX_MS`(30초)다. 늦게 받아도 도착 때부터 새로 주지 않는다. 그보다 작은 `run_renew`는 임대를 줄이지 않는다(늘리기만 한다). 이미 끝난 임대는 갱신으로 되살리지 않는다.
- **시작을 받지 않을 때는 답하지 않는다:** 슬롯을 쥔 실행이 있거나, revision이 다르거나, 접수가 닫혔거나, 확정되지 않은 실행이 `STATUS_MAX_RUNS`(8)개에 이르면 영수증 없이 버린다. 감독은 같은 ID를 `status_query`로 다시 묻고, `not_known`을 종료나 새 실행 허가로 해석하지 않는다. 확정(`result_finalize`)이 실행기의 장부를 비운다. 사건이 하나도 없고 마지막 영수증도 없는 `preparing` 기록은 재시작 뒤 접수로 치지 않는다(`not_known`으로 답하고 복구하지 않는다). 그 파일은 볼륨에 남지만 점유 수에 들어가지 않는다.
- **관리자 닫기 뒤 실행기 저장소에 남는 기록(D-159):** 실행기는 자기 저장소로만 새 시작을 판단하므로 감독이 관리자 닫기(D-91)로 그 실행을 `not_started`로 닫아도 실행기 쪽 기록은 남는다. 기록이 어느 상태로 남았는지에 따라 둘로 갈린다.
  - **진행 중 기록**(`preparing`·`running`·`stopping`·`checking`): 다시 뜬 실행기의 `recover`가 다시 세어 종료 영수증을 내고 `failed_stopped`·`ready_result`로 맺는다. 감독 장부는 닫힌 실행의 늦은 종료 영수증을 ack만 하고, 수명 박자가 그 실행에 outcome `failed`의 확정을 한 번 적어 보낸다(`src/supervisor/dispatch/life-loop.md` "닫힌 실행의 버림 확정", 재전송은 `resend.md` "닫힌 실행의 확정"). 실행기는 `succeeded`가 아닌 확정을 결과 대조 없이 받아 정리하고 `receipt_cleaned`로 `finalized`가 되며, 감독 장부는 그 영수증을 ack로 마친다(실행 줄은 `not_started` 그대로). 다른 실행이 실행기의 시작 자리를 쥔 동안(시작 지시로 자리를 잡은 때부터 그 실행의 종료 확인까지) 온 확정에는 정리를 예약하지 않고 답하지 않는다: 예약하면 그 실행의 시작 직전 검사가 다른 실행의 정리를 보고 띄우지 않고 닫는다. 실행기는 그 확정을 기억해 두고, 그 실행이 자리를 놓을 때 다음 시작이 자리를 잡기 전에 한 번 다시 처리한다. 감독은 재전송 간격 사이에 짧은 작업을 이어 배정할 수 있어, 재전송에만 맡기면 정리할 수 있는 실행이 계속 밀린다. 다시 처리할 때 그 시점의 연결·정지 세대·접수를 다시 보고, 맞지 않으면 정리 의도도 적지 않고 지금 연결·세대의 확정(감독의 재전송)을 기다린다. 이미 정리했으면 같은 요청의 재전송에는 같은 정리 영수증으로 답한다. 반대로 정리 중에 온 시작은 위 "시작을 받지 않을 때"와 같이 영수증 없이 버리고, 같은 지시의 재전송을 정리가 끝난 뒤 받는다. 확정이 오지 않으면 이런 기록이 `STATUS_MAX_RUNS`(8)개 쌓일 때 새 시작을 받지 않는다. 대상은 `pod_replaced`로 닫았고 감독이 그 실행의 영수증·보고를 하나라도 받은 실행뿐이다(받은 적이 없으면 실행기가 그 실행을 모를 수 있다).
  - **`unknown_running` 기록:** 실행 기록은 접수한 파드의 UID(`pod_uid`, `OLIVE_POD_UID`)를 적는다(D-171). 기동 때 끝을 맺지 못한 기록(`unknown_running` 포함)의 `pod_uid`가 지금 파드와 다르면 그 기록은 다른 파드에서 물려받은 것이라 원격을 잠그지 않고(아래 "기동 순서" 6), `recover`가 지금 대리로 끝내고 다시 세어 0일 때만 종료 영수증을 내고 `failed_stopped`(저장된 결과 보고가 있으면 `ready_result`, D-150)로 맺는다(D-159의 C-1). 진행 중 기록도 다른 파드가 접수했으면 종료 사유를 같게 정한다: 이미 적힌 종료 영수증이 있으면 다시 세지 않고 같은 ID·같은 본문으로 맺고, 저장된 결과 보고가 있으면 `completed`, 보고 없는 `completed`는 `failed`다(옛 파드의 출력은 그 파드와 함께 사라졌다. 회복 요청(D-104)과 같은 까닭). 옛 파드가 정한 `cancelled`·`deadline`은 그대로 낸다(감독은 `cancelled`를 확정 outcome `cancelled`로 읽는다, D-114). 그 뒤는 위 진행 중 기록과 같다. 계수가 0이 아니거나 모르면 맺지 않고 `unknown_running`으로 자리를 쥔다. `pod_uid`가 없는 기록(칸을 쓰기 전의 판이 접수)과 같은 파드의 기록은 `recover`가 다시 세지 않고(검증된 취소나 회복 요청(D-104)만 다시 센다) 원격도 처음부터 잠가, 그 기록이 자리를 쥐어 새 시작도 버림 확정도 받지 않는다. 실행기 쪽 출구는 그 실행기 저장소를 비우고 새 저장소 ID로 시작하는 것이다(아래 "실행기 저장소는 되살리지 않는다"의 절차). 감독 쪽 출구는 따로다: 그 실행은 이미 `pod_replaced`로 닫혀 저장소 비움 닫기(D-158)를 다시 받지 않고(`run_ended`), 정리 영수증이 오지 않으므로 C-2 확정은 장부의 대상에 남는다. 연결이 있으면 같은 요청을 간격마다 다시 보내고, 저장소를 비운 뒤에는 옛 이름의 연결이 없어 송신만 보류된다. 판 9 이하의 장부에서 그 대상을 지우는 길은 감독 장부 초기화뿐이다(`src/supervisor/dispatch/resend.md` "닫힌 실행의 확정"의 남는 한계). 판 10에서는 장부를 초기화하지 않고 그 실행의 확정만 멈춘다: 옛 실행의 지정 실행기 ID(그 실행을 닫을 때 `holds`에서 본 `executorId`), 그 실행기 저장소를 비웠음, 닫은 시각 이후에 뜬 새 작업자 파드를 확인한 뒤 관리 명령 `waive-finalize`를 부른다(아래 "감독 관리 통로"의 자리 풀기 명령 표). **전제:** UID가 바뀐 것은 옛 컨테이너가 끝났다는 증거가 아니다. 겹치지 않는 교체(Recreate, replicas 0·1, 옛 파드의 끝을 확인한 뒤 1)가 전제다(D-155).
  - 시험: `test/executor/release-exit.test.ts`(다른 파드 UID·계수 0이면 다시 세어 맺고 새 시작·버림 확정을 받음, 같은 UID나 칸 없는 기록이면 `unknown_running`으로 남아 새 시작·버림 확정을 거절, 다른 UID라도 계수를 모르면 자리를 쥠, 종료 사유(보고 없는 `completed`는 `failed`, `cancelled`·`deadline`·이미 적힌 종료 영수증은 그대로), 다른 실행이 시작 자리를 쥔 동안 온 버림 확정은 미루고 그 실행이 자리를 놓을 때 한 번 정리, 그때 연결·세대가 바뀌었으면 정리하지 않고 지금 연결·세대의 확정으로 정리, 정리 중에 온 시작은 버리고 재전송을 받음(자리를 놓을 때 시작한 정리 포함), 8개에서 거절하고 확정 하나로 다시 받음), `test/supervisor/dispatch/closed-run-finalize.test.ts`(짧은 새 실행이 재전송 시각마다 이어져도 닫힌 실행을 한 번 정리하고 새 실행마다 결과를 냄).
- **결과 모양 검사:** 역할 프로그램의 결과는 `report_result` 본문 검사로 모양·크기를 본다. 그 실행의 자격 값 원문 전체가 결과의 한 글(값이나 이름)에 그대로 들어 있으면 원문 없이 `outcome: "failed"`의 고정 결과를 보낸다. 일부만 쓴 값, base64 같은 변환, 여러 값으로 나눈 조각은 이 대조의 보장 밖이다.
- **임대 만료는 `exit: "failed"`다:** 감독은 `failed`만으로 취소·정리·소멸을 추정하지 않는다. 소멸은 `receipt_stopped`(남은 0)로만 안다. 제때 끝난 프로그램은 stdout을 읽는 사이 임대 시각이 지나도 끝난 시각으로 판정한다.
- **영수증은 요청마다:** 같은 `request_id`·같은 본문의 재전송에는 쓰는 중이어도 같은 영수증(재시작 뒤에도 같은 ID)을, 다른 `request_id`의 후속 취소·확정에는 그 요청의 영수증을 낸다. 새 요청의 영수증은 지금 세대·지금 연결이고 접수가 열려 있을 때만 낸다(멈추는 효과는 그와 무관하게 난다). 같은 `request_id`에 본문이 다르면 답하지 않고 마지막 영수증도 다시 보내지 않는다. 아는 실행의 `task_start`는 처음 접수한 지시와 본문이 같을 때만 답한다. 끝나지 않은 정리 의도의 요청은 바뀌지 않는다: 다른 요청이 지우기를 이어도 정리 영수증은 처음 요청의 예약 ID로 남고, 그 요청은 정리가 확정된 뒤 자기 영수증을 따로 받는다. 이미 끝난 효과(종료, 지우기)는 반복하지 않는다.
- **성공 확정은 결과 digest를 대조한다:** `result_finalize(outcome=succeeded)`의 `result_digest`가 실행기가 보낸 `report_result`의 결과와 다르면 정리 전·중·후 어느 때든 지우지도 답하지도 않는다. 새 요청의 영수증은 지금 세대·지금 연결에서만 낸다.
- **결과 본문은 받음 확인 뒤에 지운다:** 실행기는 `report_result`의 `ack`를 받으면 저장소의 그 보고에서 결과 본문을 지우고 결과 digest만 남긴다(`erased.result_digest`). 그래서 감독은 결과를 보관하고 장부에 커밋한 뒤에만 `ack`를 낸다(`src/supervisor/dispatch/receipts.ts`). `ack`가 끝내 오지 않아도 보고를 만든 때부터 168시간(`REPORT_BODY_MAX_MS`)이 되면 지운다. 떠 있는 동안에는 주기마다, 다시 뜰 때는 대리와 감독을 기다리기 전에 본다. 지우지 못했거나 지우다 꺼졌으면 다음 주기나 다음 기동이 잇고, 쓰다 만 임시 파일도 함께 지운다. 지우지 못한 것은 접수를 닫지 않는다. 영수증, 순번, 받음 확인, 실행 기록은 지우지 않는다.
  - **지운 뒤 다시 온 지시:** 같은 시작 지시에는 같은 영수증만 다시 내고 결과 보고는 내지 않는다(빈 결과를 만들지 않는다. 어느 결과였는지는 실행기의 기록 줄에 digest로 남는다). 성공 확정은 남긴 digest와 대조해 같을 때만 받는다. v1에는 "본문은 지워짐"을 실을 칸이 없어, `ack` 없이 상한이 지나 지운 결과는 감독에 `checking`으로 남고 관리자가 `abandon-result`로 푼다(아래 "감독 관리 통로").
  - **시계:** 떠 있는 동안은 벽시계와 단조 시계 가운데 먼저 상한에 닿는 쪽으로 지운다. 다시 뜬 뒤의 나이는 그 실행의 종료 영수증(`stopped_at`)과 벽시계로 재고, 그 시각이 지금보다 뒤면(꺼져 있는 사이 벽시계가 뒤로 갔다) 나이를 0으로 보고 본문을 남긴다. 그 시각을 읽지 못하면 곧바로 지운다. 꺼져 있는 사이 벽시계가 뒤로 가면, 다시 뜬 때가 만든 때보다 이르든 늦든 뒤로 간 만큼 상한을 넘겨 남을 수 있다.
  - **닿지 않는 곳:** 실행기가 떠 있지 않거나, 재료를 읽지 못해 저장소를 열기 전에 기동이 끝나거나(82), 저장소를 열지 못하면(83, 84) 지우지 못한다. 82는 재료를 고쳐 다시 뜨면 그 기동이 상한이 지난 본문을 지운다. 83, 84의 저장소는 손으로 비운다.
  - **감독 장부를 되살릴 때:** 감독 장부를 옛 사본에서 되살리면 그 사본 뒤에 받은 결과는 실행기에서도 되찾을 수 없다(`ack` 뒤에 본문을 지웠다).
- **결과 묶음의 원본도 받음 확인 뒤에 지운다:** 프로필에 `"artifact": "bytes"`를 켠 작성 역할(`code_author`)의 실행기는 역할이 낸 묶음을 결과 보고보다 먼저 저장소의 `artifacts/`에 적고, 보고를 보낼 때마다 묶음을 처음부터 모두 싣는다. 원본을 읽지 못하면 결과도 보내지 않고 60초마다 다시 본다. 결과에는 실행기가 계산한 지문과 길이만 싣는다. 원본은 그 보고의 결과 본문이 지워질 때(`ack` 또는 168시간) 함께 지운다. 묶음을 맡지 못하면(0바이트, `ARTIFACT_MAX_BYTES` 초과, 저장 실패) 바이트가 없다는 고정 실패 결과를 낸다. 다른 역할은 이 칸을 켤 수 없고(82), 그 실행기의 동작과 저장소는 그대로다. 역할은 묶음을 고정 경로의 파일(`src/executor/bundle-file.ts`의 `BUNDLE_FILE`)로 남기고, 대리가 작업 공간을 비우기 전에 읽어 제어로 올린다(`src/agent/agent.md` "결과 묶음"). 파일이 있는데 받지 못하면 성공이라는 결과는 바이트가 없는 고정 실패로 바뀌고 까닭은 기록 줄에 남는다. 받는 쪽의 규칙은 `src/supervisor/scheduler/artifact-store.md`다.
- **상태는 사건 뒤에 말한다:** `status_report`·`hello`의 상태와 `last_receipt_id`는 파일에 적힌 것이다. `ready_result`는 종료 영수증과 결과가, `finalized`는 종료·정리 영수증이, `failed_stopped`·`not_started`·`cleanup_pending`은 종료 영수증이 본문까지 검증돼 있을 때만 그 상태로 답한다. 기동 대조가 저장된 사건의 본문 검사에 닿기 전에 실패하면(시계·이름 등 로컬 실패) `WorkerExecutor`를 만들지 않으므로 `recover`도 연결도 시작하지 않고, 그 로컬 오류를 이유로 손상 표식을 만들지 않는다(앞서 입증된 손상의 표식은 남는다). 실패가 사라진 뒤 다시 열면 대조가 처음부터 돈다. 지우는 중인 실행은 `cleanup_pending`으로 보이고 슬롯을 쥔다. `store.commit`을 지나는 전이는 쓰기 전에 그 상태의 전제와 정리 예약 영수증 ID의 소유를 대조하고, 어긋나면 쓰지 않고 그 실행을 보류한다(저장소의 다른 쓰기 입구와 새 사건의 소유는 위 "알려진 결함"). 재시작 대조는 마지막 영수증을 검증된 사건으로 다시 맞추며, 남은 수가 양수이거나 모름이어도 그렇다. 시작 영수증 없이 종료 영수증만 남은 실행은 띄우지 않았다는 증거가 없으므로 `failed_stopped`로 맺는다.
- **실행기 저장소는 되살리지 않는다(D-170):** 위의 상태 답, 특히 `failed_stopped`(그 종료의 결과 보고가 없고 뒤에도 만들지 않는다, `src/contract/v1.md` "실행 상태 항목")는 끊기지 않은 한 실행기 저장소(`OLIVE_STORE_DIR`, 실행기마다의 PVC 아래)에 대한 말이다. 그래서 실행기 저장소를 사본·스냅샷에서 되살리지 않는다. 잃었거나 망가졌으면 비우고 새 저장소 ID로 시작하고(등록표를 그 ID로 갱신), 그 실행기가 쥔 감독 장부의 실행은 관리자 자리 풀기(저장소 비움 닫기, D-148·D-158)로 푼다. 그것이 생기기 전에는 감독 장부 전체를 새로 시작하는 길뿐이다: 감독을 멈추고, 옛 감독 장부를 장부 위치 밖으로 옮겨 보관하고(본체와 `-wal`·`-shm`·`-journal` 곁 파일을 함께. 곁 파일이 하나라도 남으면 초기화가 파일을 바꾸지 않고 거절한다, `src/ledger/ledger.md` "create가 받는 것은 둘뿐이다"), 빈 장부 위치에서 장부 초기화(아래 "장부 초기화(D-110)")로 새 장부를 만든 뒤 감독을 다시 시작한다. 장부 초기화는 빈 위치에만 장부를 만든다: 옛 장부가 그대로 있으면 90으로 아무것도 바꾸지 않고 그 실행은 계속 자리를 쥔다. 새 장부는 옛 장부의 실행·이력을 이어받지 않는다(그 실행기의 실행만이 아니라 모든 실행이 새 장부에 없다). 까닭: 같은 저장소 ID로 옛 사본이 되살아나면 감독은 알아챌 수 없다. 종료 영수증은 적혔고 결과 보고는 아직 없던 시점의 사본이면 실행기는 그 실행을 같은 종료 영수증 ID로 `failed_stopped`라고 답하고, 감독은 그 답으로 결과 없음을 판정해(`src/supervisor/dispatch/result-check.md` "결과 없음 판정") 이미 받았지만 장부에 반영하지 못한 결과를 버리고 실패로 확정할 수 있다(장부는 막지 못한다). 이 경우는 지원 밖이고 코드가 막지 않는다. 실행기 저장소에는 백업이 없다: 감독 장부의 R2 사본(D-56)과 다른 것이다. **실행 기록에 `pod_uid`를 적는 판(D-171)부터 실행기 이미지를 그 전의 판으로 되돌리려면 실행기 저장소를 비운다**(옛 판은 그 기록을 `store_corrupt`로 거절한다. 아래 "뒤 조각이 지켜야 할 것"의 저장소 꼴). 비운 뒤의 절차는 위 잃은 저장소와 같다.
- **저장 장애는 로컬에서 가른다:** nonce·영수증·실행 기록을 적지 못하면 그 봉투는 `replayed`로 거절되거나 영수증을 보내지 않고, 실행기는 실패한 그 연산이 실제로 회복될 때까지 새 접수를 닫는다. 실행 기록 쓰기의 장애는 그 경로에 같은 내용을 다시 써 본 뒤에 풀린다. 장애가 남은 동안에는 이미 적은 영수증·보고도 보내지 않고 회복한 뒤 저장된 같은 본문을 보낸다(상태 조회의 응답은 파일에 적힌 상태만 말하므로 계속 답한다). 프로세스 정리와 재맞춤은 저장을 기다리지 않는다. 첫 종료든 재정리든 프로세스 정리가 끝나 남은 수가 양수나 모름으로 메모리에 반영되면, 그 결과의 기록이 멈춰도 그 뒤에 처리되는 검증된 취소는 종료를 다시 시도한다(정리의 백엔드가 아직 끝나지 않았으면 거기에 합류하고, 다른 실행이 도는 동안에는 옛 실행의 이름으로 정리하지 않는다). wire에 새 거절 사유는 없다(감독에는 응답 없음으로 보인다).
- **nonce 기록 장애는 연결을 끊고 실행을 닫는다:** 거절한 봉투가 비상 종료였을 수 있어 그 연결을 닫고, 진행 중인 준비·자격 요청을 거두고, 실행 중인 작업을 `exit: "failed"`로 끝낸다. 이미 끝난 것을 본 프로그램의 종료와 결과는 그대로 두고 남은 후손만 끝낸다. 거절한 봉투의 세대·요청 ID는 적용하지 않고 답하지도 않는다. 감독은 새 연결의 맞춤 뒤 같은 실행을 `status_query`로 묻는다.
- **세대가 어긋나면 연결을 닫는다:** 맞춘 연결에서 서명이 맞는 정지 세대 불일치가 오거나 정지 세대를 저장하지 못하면 실행기가 연결을 닫는다. 세대를 디스크에 쓰는 동안에는 그 세대로 서명한 재전송을 내보내지 않는다. 감독은 새 연결의 맞춤으로 다시 받는다.
- **설명할 수 없는 장부는 쓰지 않는다:** 저장소 ID를 잃었거나(`storage_id_lost`), 기동 때 센 점유·보류 실행이 `STATUS_MAX_RUNS`를 넘거나(`over_capacity`), 실행 기록을 잃은 사건이 있거나 실행 기록 폴더를 잃은(`run_missing`, `dir_missing`) 장부는 세대만 맞추고 `hello` 없이 연결을 닫는다. v1의 `hello`는 8건까지만 싣고 기록을 잃은 실행은 목록에 올릴 수 없으므로 감독은 그 장부의 실행을 끝내 알 수 없고, 운영자가 대조해야 한다. 사건도 마지막 영수증도 없는 `preparing` 기록은 이 점유 수에 넣지 않는다. 기동 뒤에는 점유·보류가 8건에 이른 동안 점유하지 않던 실행의 `result_finalize`에 정리를 예약하지 않고 답하지도 않는다(이미 점유 중인 실행의 정리 재시도는 받는다. 감독은 자리가 난 뒤 같은 확정을 다시 보낸다). 그래도 인사할 때마다 지금의 점유·보류 실행을 다시 세어, 실행 중에 선 보류나 저장소의 낮은 쓰기 입구로 8건을 넘는 동안은 일부만 담은 `hello`를 보내지 않고 연결을 닫으며(표식은 남기지 않는다) 8건 이하로 줄면 다음 연결에서 인사한다. 이미 적힌 `over_capacity` 표식은 저절로 지우지 않는다. 일부 사건만 설명할 수 없으면(`outbox_body`, 세대가 어긋난 `run_missing`, `receipt_missing`, `receipt_mismatch` 등) 접수를 닫고, 그 사건이 속한 실행이나 상태의 전제 사건·포인터가 어긋난 실행은 상태·사건·정리 승인을 함께 보류한다. 그 실행은 `unknown_running`으로 답하고, 마지막 영수증을 말하지 않고, 사건을 보내지 않고, 폴더를 지우지 않는다. 프로세스를 끝내고 세는 일은 계속하지만 그 결과로 새 영수증이나 완료 상태를 맺지 않는다. `outbox_body`는 저장된 본문이 계약에 맞지 않을 때만 세운다. 저장한 사건을 다시 서명할 때 키·시계·서명기가 실패하면 장부의 손상이 아니라서 그 송신만 미룬다. 첫 접수 영수증의 서명 실패는 여기에 들지 않는다(위 "알려진 결함"). 판정은 볼륨의 `ledger-hold` 표식으로 다음 기동에도 남고, 운영자가 장부를 대조한 뒤 이 파일을 지워야 풀린다. 장부를 바꾸기 전에 표식의 지속을 확인한다: 기동 때 표식을 적지 못하면 저장소를 열지 않고, 실행 중이면 세대·상태 쓰기를 멈춘다. 판정이 서면 이미 시작한 파일 작업 하나만 끝나고, 그 뒤의 쓰기와 재확인 파일의 삭제는 표식이 적힌 것을 확인한 뒤에 시작한다.

## 작업자 실행기 진입점

작업자 실행기 파드는 컨테이너 둘이다(D-100). 제어 컨테이너는 `bun src/main/executor.ts`(키·TLS·저장소를 가짐), 역할 컨테이너는 대리 `src/main/role-agent.ts`가 PID 1이다(D-102). 환경을 읽는 곳은 이 두 파일뿐이고(`test/entrypoints.test.ts`), 조립(`src/executor/runtime.ts`)은 값과 주입받은 파일·시계·타이머·소켓으로만 돈다.

### 기동 순서와 종료 코드

제어(`runtime.ts`의 `startExecutor`). 1~8은 감독 연결 전에 실패한다. 89는 감독 소켓을 시작한 뒤(첫 TLS 연결 전 포함) 일어날 수 있다. **94**(파드 전체 재시작을 부름)는 4 뒤의 회복 대조(연결 전)와 10의 붙은 뒤 잠금(대리 `hello` 뒤 감독 소켓을 시작한 순간부터, 첫 TLS 연결 성공 전 포함)에서 난다(아래 "회복"). 2의 재료 읽기, 3의 저장소 열기, 7의 `recover`는 각각 25초(`settleWaitMs`) 안에 끝나지 않으면 그 단계의 코드(사유 `timed_out`)로 끝난다. 정각 이후에 받은 결과는 상한 타이머보다 먼저 처리돼도 성공이든 실패든 같다(아래 "기한이 있는 기다림").

1. 환경 읽기(`executor.ts`의 `settingsFromEnv`). 없거나 빈 값이거나 틀리면 **81**, 그 이름 하나를 찍는다. 연결 전에 거를 수 있는 꼴은 여기서 본다: 역할은 v1 역할 이름, 인스턴스는 실행기 이름(`executor/<역할>/<인스턴스>/<저장소 ID>`)의 칸(계약의 `parsePrincipal`), 정책 revision은 v1 revision 꼴, 주소는 `IPv4:포트`, 감독 DNS 이름은 RFC 1123 호스트 이름(대문자도 받고 그대로 넘긴다. TLS 정책이 인증서 SAN과 글자 그대로 견준다), 감독 URI는 `parseIdentityUri`의 감독 신원, 파드 UID는 소문자 UUID(`store.ts`의 `POD_UID`). 저장소를 만들기 전이다.
2. 재료 읽기: 역할 프로필 JSON(칸이 `RoleProfile`과 정확히 같고, 없어도 되는 칸은 `stdin`, `artifact`, `inputFile` 셋이며 `stdin`은 있으면 `"brief"`(질문을 역할 프로그램의 stdin으로 넣음), `artifact`는 있으면 `"bytes"`(결과 묶음의 바이트를 받음)이고 작성 역할(`code_author`)만 쓸 수 있음, `inputFile`은 있으면 `"bundle"`(감독이 내려보낸 변경 묶음을 역할의 파일로 써 둠)이나 `"bundle_or_pull_request"`(거기에 더해 묶음 없는 공개 PR 리뷰도 띄움)이고 `stdin`을 켠 리뷰 역할(`pr_review`)만 쓸 수 있음, `role`이 `OLIVE_ROLE`과 같음, `revision`은 v1 revision 꼴, 대리 링크의 `start`에 실림: argv 256개·고정 env 128개 이하이고, worker가 넘기는 출력 상한(64KiB)과 가장 긴 시간 값으로 인코딩한 `start`가 틀 크기 상한(65,536바이트) 안, `cwd`와 고정 env의 `HOME`(있으면)이 작업 공간 `/tmp` 자신이거나 그 아래의 정규형 경로, 작성 역할(`code_author`)이면 `argv`의 셋째가 `OLIVE_AGENT_SOCKET`이 든 폴더와 글자까지 같음), 효과 서명 개인 키(Ed25519 PEM), 감독 공개 키(Ed25519, 공개 형식 PEM `PUBLIC KEY`만. 개인 키·인증서 PEM은 거절), TLS 인증서·키·신뢰 묶음. **82**.
3. 저장소 열기. **83**. 열면 곧바로 저장소 ID 줄을 남긴다(아래 "저장소 ID 기록 줄").
4. `WorkerExecutor`(기동 대조). **84**. 그 뒤 저장소에 회복 요청이 있을 때만 회복 대조(아래 "회복"): 세대 표식이 요청 때와 같거나 읽지 못하면 닫지 않고 **94**, 요청의 실행을 닫았는데 그 결과(사건과 실행 기록)를 파일에 적지 못했거나, 앞선 기동에서 종료 영수증만 적힌 실행의 실행 기록을 그 사건으로 맞추지 못했거나, 닫기가 거절되거나 요청을 지우지 못하면 **87**(87만으로 요청이 남았는지는 정해지지 않는다. 아래 "실패 코드와 파일"). 요청이 없으면 이 단계가 없다(차례·판단이 그 전과 같다). 아래 6의 잠금 판단은 회복 대조 뒤의 장부로 한다.
5. 대리 소켓 듣기: 지난 기동의 소켓 파일은 지우고(소켓이 아닌 파일이면 거절), bind 동안 umask `0177`, 듣기 뒤 `0606`. **85**.
6. 대리의 `hello`를 기다린다(상한 30초). hello는 받은 때(단조 시계)와 그 연결 세대로 판정한다: 상한 뒤에 받은 hello는 확인이 밀려도 늦은 것이고, 상한 전에 받은 hello는 확인이 밀려도 제때다. 없거나 늦거나 그 전에 두 번째 연결로 잠기면 **86**. 4의 기동 대조를 지난 장부에 끝을 맺지 못한 실행(`preparing`·`running`·`stopping`·`checking`·`unknown_running`)이 있거나 장부가 보류됐으면 원격을 처음부터 잠그고(`inheritedUnverified`) 기다리지 않는다. 잠긴 원격은 어떤 `hello`도 받지 않아, 기다리면 감독에게 그 실행을 알릴 길이 없다. 사건도 마지막 영수증도 없는 최초 `preparing`은 기동 대조가 접수가 아니라고 거르므로 잠금에 들지 않는다. 다른 파드가 접수한 기록(실행 기록의 `pod_uid`가 있고 지금 파드와 다름, 장부가 설명하는 것)도 잠금에 들지 않는다: 7의 `recover`가 지금 대리의 계수로 그 기록을 맺는다(D-159의 C-1). 그 계수가 0이 아니어서 남은 기록은 87의 판단에도 들지 않고 `unknown_running`으로 남는다. 4의 회복 대조는 이 예외 없이 요청의 실행을 닫는다. 7의 `recover`가 남은 수를 세지 않고 맺는 실행(보류되지 않았고 같은 세대의 유효한 `receipt_stopped`가 있는 실행. 종료 영수증만 저장되고 실행 기록 쓰기가 실패한 자리)도 같은 사건(`store.validEvents`)으로 판단해 잠금에 들지 않는다. `receipt_cleaned`만 있고 `receipt_stopped`가 없으면 잠근다: `recover`가 고를 `finalized`는 두 영수증을 모두 전제해 저장소가 거절하고, 그 실행은 보류된 채 남은 수를 센다. `recover` 뒤에 그 판단과 달리 끝을 맺지 못한 실행이 남거나 장부가 보류되면 감독에 붙지 않고 **87**.
7. `recover`. 거절되면(로컬 서명 실패 등) **87**. 그 사이 대리 연결이 바뀌었으면(인사한 세대가 끊기고 새 세대가 붙음) 6의 상한에 남은 시간 안에서 지금 세대의 `hello`를 다시 기다린다. 기다림에서 돌아올 때마다 지금 세대를 다시 보고, 상한 안에 인사한 세대가 그대로 남지 않으면(없거나 계속 바뀜) **86**. 여기부터 감독 소켓 `start`까지 기다림이 없다.
8. `ExecutorLink` 하나, TLS 클라이언트, 감독 소켓 하나 `start`. 클라이언트(재료)나 소켓(정책)을 만들지 못하면 **88**. 다시 붙을 때마다(첫 붙기는 2의 재료) TLS 인증서·키·신뢰 묶음을 다시 읽어(25초 `settleWaitMs`) 바뀌었고 한 벌로 맞으면 새 클라이언트로 붙고, 맞지 않거나 읽지 못하면 옛 클라이언트로 붙으며 `경보:` 줄을 남긴다(D-210·D-211, `src/executor/tls-reload.ts`). 맞춘 연결은 감독 인증서와 자기 leaf 가운데 이른 만료까지 24h 아래이고 임대 중 실행이 없으면, 1h 아래면 실행이 있어도 미리 닫고 다시 붙는다(D-209, `src/executor/socket.md` 보장 6).
9. `link.tick`·`worker.tick`을 1초마다 부른다.
10. 붙은 뒤(대리 `hello` 뒤 감독 소켓을 `start`한 순간부터. 첫 TLS 연결이 아직 서지 않았어도 같다) 대리 원격이 잠기면(실행 중 끊김, 두 번째 연결, 계약 밖의 말) 회복 요청을 적고 **94**, 적지 못하면 **89**다(아래 "회복". 89만으로 요청이 없다고 단정하지 않는다). 붙은 뒤 지시 처리(`Connection.receive`)가 던지거나(첫 접수·재정리 종료 영수증의 로컬 서명 실패 등) tick이 던지거나 다음 tick·다시 붙기 타이머를 걸지 못하면, 그 `WorkerExecutor`를 더 쓰지 않고 **89**로 끝나 컨테이너 재시작에 맡긴다. 지시 처리의 거절은 연결이 먼저 닫혔어도(상대가 끊음 등) 끝내기로 이어지고, 그 순간부터 새 연결을 열지 않는다. 앞 연결에서 시작한 지시 처리가 아직 끝나지 않았으면 다시 붙기 타이머가 돌아도 그 결과가 정해질 때까지 TCP를 열지 않는다(거절이면 다시 붙지 않고 89, 정상이면 그때 붙는다). 그 기다림은 25초(`settleWaitMs`)에 묶는다: 처리 안의 저장소 쓰기(맞춤 답의 정지 세대 쓰기, 검증의 nonce, 영수증·실행 기록)에는 상한이 없어, 그 안에 끝나지 않으면 다시 붙지 않고 89로 끝난다. 정각 이후에 끝난 처리는 상한 타이머보다 먼저 처리돼도 새 TCP를 열기 전에 89다. 25초는 처리 안에서 상한이 걸린 종료·계수 기다림(각 응답 상한 10초)과 저장소 쓰기의 여유다. 끝내기는 타이머에 기대지 않고, 멈춤 상한을 걸 타이머가 고장 났으면 `stop()`을 기다리지 않고 TLS 클라이언트와 대리 소켓을 닫는다. 프로세스 안에서 다시 열지 않는다(같은 저장소를 두 객체가 쥐지 않는다).
11. SIGTERM·SIGINT면 **0**. 처리기는 기동 전에 건다(이 프로세스가 컨테이너의 PID 1이면 커널은 처리기 없는 신호를 버린다). 기동을 마친 뒤면 소켓 `stop()`을 기다린 뒤(상한 10초) TLS 클라이언트와 대리 소켓을 닫는다. 기동 중(2~7, hello 대기 포함)이면 그 기다림이 끝나는 대로 기동을 멈추고 감독에 붙지 않으며, 연 대리 소켓을 닫는다. 멈춤 요청이 단계 실패보다 앞선다: 요청을 받은 뒤 그 기다림이 실패로 끝나도(깨진 프로필, 저장소 열기·`recover` 거절 등) 82~87이 아니라 0이다. 연 저장소는 닫는 입구가 없어 프로세스 종료에 맡긴다.

대리(`role-agent.ts`): 환경이 없거나 절대 경로가 아니면 **81**. `RoleAgent.prepare`(non-dumpable·필터 78, PID 1 79, 정리 코어 기록 80)가 소켓보다 먼저다. 제어가 아직 듣지 않으면 0.5초마다 다시 붙고 60초 안에 못 붙으면 **82**. 60초는 `prepare` 전부터 단조 시계로 재고(`prepare`가 그 안에 돌아오지 않아도 **82**) 다시 붙기 직전·붙기가 끝난 때·붙는 중의 기다림에 모두 건다. `prepare`의 실패 코드(78~80)와 상한의 82는 `role-agent.ts`의 한 자리(`finishPrepare`)에서 고른다: 정각 이후에 정해진 실패는 80이 아니라 **82**이고, 82로 끝낸 뒤 늦게 온 실패는 종료를 더하지 않는다. 상한 뒤에 늦게 돌아온 연결은 hello 없이 닫는다. 붙으면 `hello`. 붙은 뒤 소켓이 닫히면 `linkClosed()`로 실행을 멈추고 75로 끝난다(76·77은 `src/agent/agent.md`).

### 저장소 ID 기록 줄

두 실행기 진입점(작업자 `src/main/executor.ts`, 세션 `src/main/session-executor.ts`)은 저장소를 연 직후, 감독에 붙기 전에 기동 기록(표준 오류)에 저장소 ID를 한 줄 남긴다. 운영자는 이 줄을 `kubectl logs`로 읽어 등록표 줄의 `storage` 칸에 넣는다(`kubectl exec`가 필요 없다). 꼴은 감독 기록과 같은 `<사건> <칸>=<값>`이고 칸 이름은 등록표 줄의 칸 이름(`src/supervisor/transport/registry.ts`의 `ROW_FIELDS`)과 같다. 두 조립이 `src/executor/runtime.ts`의 `storageIdLine` 하나를 쓴다.

```
olive executor: store_opened storage=<저장소 ID>
olive session-executor: store_opened storage=<저장소 ID>
```

- **값:** 저장소 폴더의 `storage-id` 내용 그대로다. 실행기 이름 `executor/<자리>/<인스턴스>/<저장소 ID>`의 마지막 칸이다. 저장소 폴더가 비면 새 값이 된다(D-170).
- **기동마다 한 번:** 등록표에 없어 감독이 맞춤 요청을 `unknown_sender`로 거절하고 연결을 닫아도 줄은 그 전에 나오고, 다시 붙기를 되풀이해도 더 나오지 않는다. 저장소를 연 뒤의 단계(세대 판단의 70·94 등)에서 멈춰도 남는다. 저장소를 열지 못하면 줄이 없고 기동 단계 `store`의 실패(83)가 남는다.
- **비밀이 아니다:** 실행기가 감독에 보내는 모든 봉투의 `sender`(실행기 이름)에 실리는 값이다. 감독이 실행기를 믿는 근거는 TLS 신원과 등록표의 공개 키로 확인하는 서명이고, 저장소 ID만으로는 서명할 수 없다. 키·자격 재료는 이 줄에 없다(`test/executor/entry.test.ts`·`test/session/entry.test.ts`).
- **읽는 예:** 작업자 실행기 파드의 제어 컨테이너가 `executor`일 때다(세션 파드는 그 차트의 제어 컨테이너 이름으로 바꾼다). 컨테이너가 다시 뜨기 전에는 로그 앞쪽에 있다. 오래 돈 컨테이너는 kubelet의 로그 회전으로 이 줄이 밀려날 수 있다.

```
kubectl -n "$ns" logs deploy/executor -c executor | grep -m1 'store_opened storage='
```

### 기한이 있는 기다림

판정은 시각이 한다. 결과(성공·거절)를 받아들이는 자리마다 같은 단조 시계(`monoNow`, 제품은 `performance.now`)로 절대 기한과 견주고, 정각(`monoNow() >= 기한`) 이후면 콜백 차례와 상관없이 만료다. 상한 타이머는 깨우는 수단이라 정각 전에 불리면 시각을 다시 보고 남은 시간으로 다시 건다. 함정: 정각에 결과와 타이머가 같은 차례에 서면 이벤트 루프가 고른 쪽이 이긴다. 결과 쪽에서 시각을 보지 않으면 기한이 지난 결과로 다음 단계에 들어간다.

| 기다림 | 기한(재기 시작) | 받아들이는 자리 | 시각 비교 자리 | 만료 뒤 |
|---|---|---|---|---|
| 재료 읽기·저장소 열기·`recover`(2·3·7) | 25초, 단계를 부르기 전 | `bounded` → `untilDeadline`의 결과 반응 | `untilDeadline`의 `accept`와 타이머 콜백 | 82·83·87(`timed_out`), 연결 0. 멈춤 요청이 먼저면 0 |
| 대리 `hello`(6, 7 뒤 다시 기다림) | 30초, 듣기 직후(다시 기다려도 같은 기한) | `GreetedRemote`가 받은 때의 시각을 적고 `waitForHello`가 확인 | `waitForHello`: 받은 시각 `< 기한`, 확인 때 `monoNow() >= 기한` | 86, 연결 0 |
| 다시 붙기의 TLS 재료 읽기(8. 세션 실행기도 같다) | 25초, 세 파일 읽기를 부른 직후(부르는 동기 구간의 시간은 들지 않는다) | `reloadingClient` → `untilDeadline`의 결과 반응 | `untilDeadline`의 `accept`와 타이머 콜백 | 옛 재료로 붙고 `경보:` 줄(`timed_out`) |
| 다시 붙기 전 앞 지시(10. 세션 실행기도 같다) | 25초, 문(`reconnect-gate.ts`)의 `connect`에 든 때 | `createReconnectGate` → `untilDeadline`의 결과 반응 | `untilDeadline`의 `accept`와 타이머 콜백 | 89, 새 TCP 0 |
| 멈춤의 소켓 `stop()`(10·11. 세션 실행기도 같다) | 10초, 끝내기를 시작한 때(세션은 소켓을 멈추기 시작한 뒤 본체 정리가 끝난 때) | `untilDeadline`의 결과 반응 | 같음 | 기다리지 않고 클라이언트·대리 소켓 닫기(코드는 그대로) |
| 세대 표식 읽기(4의 회복 대조, 10의 회복 요청) | 25초, 읽기를 부르기 전 | `readGeneration` → `bounded` | `untilDeadline`의 `accept`와 타이머 콜백 | 회복 대조면 모름으로 94·연결 0, 회복 요청이면 요청 없이 89 |
| 회복 대조의 닫기·실행 기록 맞춤·요청 지우기(4) | 각 25초, 부르기 전 | `bounded`의 결과 반응 | 같음 | 87(`timed_out`), 연결 0. 닫기·맞춤에서면 요청은 남는다. 지우기에서면 unlink가 이미 끝났으면 요청이 없다 |
| 회복 요청 쓰기(10) | 25초, 쓰기를 부르기 전 | `bounded`의 결과 반응 | 같음 | 89. rename이 이미 끝났으면 요청이 남는다 |
| 대리 `prepare` | 60초(붙기와 공유), `prepare` 전 | `untilLimit`의 결과 반응, `prepare` 안의 실패 종료(감싼 `runtime.exit`) | `untilLimit`의 `accept`와 타이머 콜백, `finishPrepare` | 82(정각 전 실패는 78~80) |
| 대리 붙기 | 같은 60초 | `untilLimit`의 결과 반응(포트·거절) | `untilLimit`의 `accept`와 타이머 콜백, 붙기 직전, 다시 붙기 간격 전 | 82, 늦게 돌아온 포트는 hello 없이 닫음 |
| init의 세대 표식 쓰기(대리 설치 6) | **없음.** 임시 파일 쓰기·파일 fsync·rename·폴더 fsync가 동기 호출이라 돌아오거나 던질 때까지 init 프로세스를 막는다 | `writeGeneration`의 반환 | 없음(시각을 보지 않는다. `settleWaitMs`는 이 프로세스에 없다) | 저장장치가 멈추면 init이 끝나지 않고, 그동안 제어·역할 컨테이너는 뜨지 않는다(init 완료 전 기동 대기) |

감독 TLS 붙기 자체(`tls-client`의 connect)와 연결이 열린 동안의 지시 처리는 이 표 밖이다. 이 조립은 그 둘에 기한을 두지 않는다.

같은 응답 상한(10초, `limits.STOP_GRACE_MS` 5초 + 5초) 하나를 worker의 `exitWaitMs`와 원격의 `replyWaitMs`에 넘기고(대리의 기본 집행 여유 25초와 함께 `src/executor/reply-wait.ts` 한 곳에서 정한다. 대리는 이 설정을 받지 않는다), 원격의 `runtime.now`에는 worker의 상한 타이머(전역 `setTimeout`)와 시간 기준이 같은 `performance.now`를 넘긴다. worker·link·저장소·TLS의 시계는 벽시계다. 대리의 `runtime.now`도 벽시계다(`start`의 기한·임대 끝과 바로 견준다).

운영 숫자는 `executor.ts`의 임시값이다: hello 상한 30초, tick 1초, 멈춤 상한 10초, 기동 단계·다시 붙기 전 앞 지시의 상한 25초, 다시 붙기 1초에서 15초까지 2배씩(흔들림 20%는 기준값에서 덜어 간격은 최대 15초, 그 값에서 12~15초로 감독의 2단계 앞 기다림 25초 안), 받아 둘 양 1MiB. 실측 뒤 바꾼다.

### 회복(D-104)

실행 중 대리 링크가 끊긴 실행은 제어가 말로 닫을 수 없다(새 대리의 `hello`와 옛 공간의 연결을 가를 수 없다, D-102). 그 실행을 파드 전체 재시작과 init의 새 세대 표식으로 닫는다.

1. **회복 요청과 종료(붙은 뒤):** 원격이 처음 잠기는 순간(`RemoteAgent`의 `onDistrust`) 그 자리에서 새 연결을 막고(치명 경로와 같은 `fatalReason`), 마이크로태스크에서 감독 소켓을 멈춘 뒤(상한 10초) 세대 표식을 읽고 저장소에 `restart-request.json`(`{"marker": "<표식>", "runs": ["<실행 ID>", …]}`)을 적는다(임시 파일 → fsync → rename → 폴더 fsync, 저장소의 쓰기 줄 밖). 적으면 **94**. 표식을 읽지 못했거나(꼴 틀림 포함) 쓰기가 rename 전에 실패하면 요청 없이 **89**다. rename 뒤 폴더 fsync가 실패하면 요청이 이미 있는 채 **89**다(아래 "실패 코드와 파일"). 실행 목록은 메모리·파일 어느 쪽에서든 `preparing`·`running`·`stopping`·`checking`·`unknown_running`인 실행이다. 요청 파일의 꼴이 틀리면(표식 꼴, 실행 ID 꼴·중복, 칸) 다음 저장소 열기가 다른 저장소 파일처럼 `store_corrupt`로 **83**이다. 대리 `hello` 전의 잠금은 그 전처럼 hello 기다림의 **86**이고 요청을 적지 않는다. `hello` 뒤 감독 소켓을 시작했으면 첫 TLS 연결이 서기 전이어도(실행 0건이어도) 빈 목록의 요청을 적고 **94**다: 잠긴 원격은 이 프로세스에서 다시 쓸 수 없고, 실행이 없을 때의 전체 재시작은 해가 없다. 처음부터 잠근 원격(물려받은 실행)은 회복을 시작하지 않는다.
2. **기동 회복 대조:** 요청이 있으면 기동 대조(4) 뒤, 원격을 만들고 대리 소켓을 열기 전에 본다.
   - 장부 전체가 보류(`ledgerHeld`)면 닫지 않고 요청을 둔 채 그 전처럼 잠가 붙는다(재시작으로 풀리지 않는다).
   - 요청의 실행 가운데 아직 끝을 맺지 못한 것(같은 세대의 유효한 `receipt_stopped`가 없음)이 없으면 표식을 읽지 않는다. 실행 기록이 파일에서 아직 끝을 맺지 못한 실행(앞선 기동에서 종료 영수증만 적히고 실행 기록 쓰기가 실패한 자리)은 그 사건으로 실행 기록의 상태와 종료 값(`exit`)부터 맞춘다(`WorkerExecutor.settleRestarted`, 다시 세지 않음). 종료 값까지 맞추는 까닭: 재시작 회복은 `completed`를 `failed`로 바꿔 영수증을 내므로, 그 기동이 실행 기록을 못 적었으면 파일의 기록은 아직 `completed`다. 사건과 실행 기록이 모두 파일에 닿았을 때만 요청을 지우고 그 전처럼 기동한다. 못 맞추면 **87**이고 요청은 남고 대리 소켓·감독 연결 0이다.
   - 있으면 세대 표식을 읽는다. 요청 때와 **다르면** 그 실행만 `WorkerExecutor.reclaimRestarted`로 첫 종료·재정리와 같은 자리(`confirmStopped`)에서 다시 끝내고 센다. 이때 정리 자리는 재시작의 증거(`RESTART_EVIDENCE`, 남은 0)이고 대리에게 묻지 않는다. 결과는 `receipt_stopped`(`remaining_processes` 0)와 `failed_stopped`다. `exit`은 기록대로, 없으면 `failed`다. 기록이 `completed`여도 저장된 결과 보고가 없으면 `failed`로 맺는다: 원래 출력은 재시작으로 사라져 결과 보고를 낼 수 없고, `completed` 영수증을 받은 감독 장부는 오지 않을 결과를 `checking`에서 기다리며 자리를 쥔다(확정 기록이 거절된다). 이미 저장된 종료 영수증은 같은 ID로 다시 쓴다. 장부가 설명하지 못하는 실행은 세기만 하고 남는다. 닫은 결과(사건과 실행 기록)가 파일에 닿았을 때만 요청을 지운다(아니면 **87**, 다음 기동이 같은 요청으로 다시 맺는다). 요청의 실행 일부가 남으면 요청을 두고 잠근 채 붙는다.
   - **같으면**(제어만 다시 떴다) 닫지 않고 **94**. **읽지 못하거나 꼴이 틀리면** 모름이라 닫지 않고 **94**다. 87이 아닌 까닭: 표식을 다시 쓰는 길은 init을 다시 돌리는 것뿐이고 94만 그것을 부른다(차트가 맞으면 다음 기동에 새 표식이 있다). 어느 쪽이든 대리 소켓·TLS·감독 연결 0이고 요청은 남는다.
   - 요청 밖의 실행은 닫지 않는다. 그 실행이 끝을 맺지 못했으면 6의 잠금이 그대로 선다.
3. **세대 표식:** init이 `/opt/olive-generation/marker`에 32바이트 난수의 소문자 16진수 64자(줄바꿈 없음)를 돌 때마다 새로 쓴다(아래 "대리 설치"). 제어는 같은 상수 경로를 읽는다(환경이 아니다). 꼴은 `store.ts`의 `GENERATION_MARKER`다.

**실패 코드와 파일.** 요청 쓰기, 요청 지우기, init의 표식 쓰기는 모두 rename·unlink 뒤에 폴더 fsync가 따로 실패할 수 있다. 그래서 종료 코드만으로 파일 상태를 정하지 않는다.

- **89(요청 쓰기):** rename 전 실패면 요청이 없고, 뒤 실패(폴더 fsync)면 요청이 이미 있다. 뒤 경우에도 이어진 기동은 그 요청을 읽는다. 요청에 아직 닫을 실행이 있으면 표식이 같을 때 94이고 새 표식일 때만 닫는다. 닫을 실행이 없으면(빈 요청 포함) 표식을 읽지 않고 요청을 지운 뒤 그 전처럼 기동한다.
- **87(요청 지우기):** unlink 전 실패면 요청이 남고, 뒤 실패면 요청이 없다. 어느 쪽이든 닫은 결과(사건과 실행 기록)는 이미 파일에 있다.
- **96(init 표식 쓰기):** rename 전 실패면 있던 표식이 그대로이고, 뒤 실패면 새 표식이 이미 있다. 실패한 init은 제어를 띄우지 않는다.

장애 때 요청이 있는지는 다시 연 저장소(다음 기동의 저장소 열기)로 판단한다. 새 표식은 그 뒤의 정상 기동(init이 0으로 끝나 제어가 뜬 기동)에서 읽은 값만 증거로 쓴다.

**0의 근거.** 이 0은 대리의 계수가 아니다. 표식이 요청 때와 다르면 init이 요청 뒤에 다시 돌았다. kubelet은 `RestartAllContainers` 규칙이 맞으면 파드의 모든 컨테이너를 끝낸 뒤(emptyDir을 포함한 볼륨은 남긴 채) init을 차례로 다시 돌리고 나머지를 띄운다. 새 파드라면 옛 파드의 컨테이너가 끝난 뒤에 떠야 한다(아래 "뒤 조각"의 겹치지 않는 교체). 역할 컨테이너 PID 1(대리)의 끝은 그 PID 공간 전체의 끝이다(`shareProcessNamespace` 없음). 그래서 요청 때의 실행이 남긴 프로세스는 없다. 세션 파드의 D-50("모두 끝낸 뒤 init" 관문)과 같은 논리다. 감독이 스스로 닫지 않는다는 D-91은 건드리지 않는다: 이것은 실행기가 자기 저장소로 내는 종료 영수증이다. 다만 작업자 쪽 0의 근거가 대리의 계수에서 kubelet의 순서로 바뀌는 경우가 생긴다. 이 길이 안 되면(규칙이 빠짐, 저장소를 잃음, 장부 보류) D-91의 관리자 닫기가 최후 수단이다. 규칙이 빠진 배포에서는 94로 끝나도 제어만 다시 떠 표식이 바뀌지 않으므로 닫지 않고 94를 되풀이한다(거짓 0은 없고, CrashLoopBackOff로 보인다).

**남는 한계.** 소켓을 멈춰도 이미 시작한 지시 처리는 계속될 수 있어, 목록을 뜬 뒤 접수된 실행은 요청에 없고 다음 기동에서 잠금으로 남는다(D-91). 역할 컨테이너의 메모리 초과(대리도 함께 죽음)는 링크 끊김으로 이 길을 타지만, 그 종료가 역할 컨테이너 쪽 규칙에 어떻게 걸리는지는 확인하지 않았다. 자리가 풀리기까지의 실제 시간(전체 재시작 + 감독 재연결·인사·영수증)은 재지 않았다.

### 대리 설치

init 컨테이너(`bun src/main/agent-install.ts`, 올리브 이미지)가 역할 컨테이너보다 먼저 돈다. 환경을 읽지 않고 고정 경로 셋을 쓴다: 복사의 원본 `/opt/olive/olive-agent`(이미지 안)과 대상 `/opt/olive-agent/olive-agent`(공유 볼륨), 세대 표식 `/opt/olive-generation/marker`(제어 전용 볼륨, 아래 6). 이 이미지는 distroless라 셸·`cp`가 없어 복사를 bun으로 한다.

1. 원본이 심링크 아닌 일반 파일이고, 끝까지 읽어 sha256을 구한다. 아니거나 읽지 못하면 **90**(그 digest에 대리가 없거나 틀렸다).
2. 대상 폴더가 있는 폴더다. 아니면 **91**(볼륨이 그 경로에 붙지 않았다).
3. 같은 폴더의 임시 이름(`.olive-agent.tmp`)에 앞선 실행이 남긴 것을 먼저 지우고 복사한다. 실패하면 **92**.
4. 임시 파일의 sha256·길이가 원본과 다르면 **93**.
5. 모드 `0555`로 바꾸고 대상 이름으로 rename한다(이미 있으면 덮어쓴다. 같은 폴더라 원자적이다). 실패하면 **92**.
6. 세대 표식(위 "회복"): `/opt/olive-generation`이 폴더가 아니거나 없으면 **95**(제어 전용 볼륨이 init에 붙지 않았다). 같은 폴더의 고정 임시 이름(`.marker.tmp`, 남은 것은 먼저 지움)을 배타 생성해 새 난수 값을 쓰고 fsync, `marker`로 rename, 폴더 fsync. rename 전에 실패하면 **96**이고 있던 표식은 그대로다. rename 뒤 폴더 fsync가 실패해도 **96**이지만 새 표식이 이미 있다(위 "실패 코드와 파일"). 모드는 `fchmod`로 `0444`를 정한다(init의 umask에 기대지 않는다).

0이 아닌 코드로 끝나면 파드가 역할 컨테이너를 띄우지 않는다. 대상 이름에는 4의 대조를 마친 파일만 rename으로 들어간다. 3~5에서 실패하면 임시 파일을 지우려 하지만, 1·2에서 멈추거나(정리 전) 대상 폴더에 지울 권한이 없으면 앞선 실행의 임시 파일이 남는다. 원인을 고친 다음 init이 3에서 그것을 지우고 새로 놓는다. 성공하면 대상 경로·sha256·바이트 수를 한 줄, 세대 표식을 새로 썼다는 줄을 하나 찍고 0.

복사는 `copyFileSync(…, COPYFILE_EXCL)`에 맡긴다(몇 번에 나눠 옮길지는 Bun과 커널이 정한다). 1MiB는 원본·사본의 sha256을 계산할 때 한 번에 읽는 양이라, 해시 때문에 파일 크기만큼 메모리를 쓰지 않는다.

### 환경

제어 컨테이너. 빈 값은 없는 것과 같다. 경로 칸은 절대 경로여야 한다. 꼴이 틀린 값도 81이다(위 1).

| 이름 | 뜻 | 출처 | 없을 때 |
|---|---|---|---|
| `OLIVE_ROLE` | v1 역할 이름(계약의 역할 다섯 중 하나). 대상 ID가 아니다: 읽기 대상 `reader` → `isolated_reader`, `diagnosis` → `diagnosis` | 차트(지금 차트는 대상 ID를 넘긴다. H-split이 역할 이름으로 바꾼다) | 81 |
| `OLIVE_SUPERVISOR_ADDR` | 감독 주소 `IPv4:포트` | 차트 | 81 |
| `OLIVE_SUPERVISOR_SERVER_NAME` | 감독 인증서의 DNS SAN | 차트 | 81 |
| `OLIVE_SUPERVISOR_URI` | 감독 인증서의 URI SAN | 차트 | 81 |
| `OLIVE_STORE_DIR` | 저장소 폴더(실행기마다의 PVC 아래, D-75) | 차트 | 81 |
| `OLIVE_TLS_DIR` | 그 안의 `tls.crt`·`tls.key` | 차트(PKI가 켜진 때만) | 81, 파일이 없으면 82 |
| `OLIVE_TRUST_DIR` | 그 안의 `ca-bundle.pem`·`supervisor-signing.pub`(감독 공개 키) | 차트(신뢰 ConfigMap. 공개 키 파일은 차트 값이 있을 때만) | 81, 파일이 없으면 82 |
| `OLIVE_SIGNING_KEY_FILE` | 효과 서명 개인 키 파일(D-73, 제어 컨테이너에만) | 미정(Infisical → Secret 마운트, 차트 PR-B) | 81, 파일이 없으면 82 |
| `OLIVE_PROFILE_FILE` | 역할 프로필 JSON 파일 | 미정(O11·O12) | 81, 파일이 없으면 82 |
| `OLIVE_INSTANCE` | 실행기 이름의 인스턴스 칸 | 미정 | 81 |
| `OLIVE_POLICY_REVISION` | 정책 revision | 미정 | 81 |
| `OLIVE_AGENT_SOCKET` | 대리가 붙는 경로 유닉스 소켓(링크 폴더 안) | 미정(차트 분할 H-split) | 81 |
| `OLIVE_POD_UID` | 이 파드의 UID(소문자 UUID). 정리 의도와 접수한 실행 기록에 적어 파드 교체를 가른다(아래 "작업 공간 정리", D-155, 위 "관리자 닫기 뒤 실행기 저장소에 남는 기록", D-171) | 차트(제어 컨테이너 env의 `valueFrom.fieldRef.fieldPath: metadata.uid`) | 81 |

역할 컨테이너는 `OLIVE_AGENT_SOCKET` 하나를 읽는다(제어와 같은 경로, 미정, 없으면 81).

세대 표식의 경로(`/opt/olive-generation/marker`)는 환경이 아니라 init(`agent-install.ts`의 `GENERATION_TARGET`)과 제어가 함께 쓰는 상수다. 두 컨테이너가 다른 경로를 보면 표식이 늘 "모름"이 되어 회복이 닫지 못한다.

### 뒤 조각이 지켜야 할 것

- **차트 분할(H-split):** 컨테이너 둘, `shareProcessNamespace` 없음, 역할 uid ≠ 제어 uid. 링크 폴더(emptyDir)는 제어에 쓰기, 역할에 읽기 전용이고 두 컨테이너의 `OLIVE_AGENT_SOCKET`이 그 안의 같은 경로다. 소켓 파일은 `0606`이다: D-103으로 역할 컨테이너가 제어의 그룹에 들지 않아 기타 권한으로 붙는다. 공유 보조 그룹을 쓰기로 바꾸면 `executor.ts`의 값을 `0660`으로 좁힌다. 환경 이름은 위 표에 맞춘다. 키·TLS·저장소 볼륨은 제어에만, 역할 컨테이너에 exec·프로브를 두지 않는다.
- **대리 설치(H-split, D-103·D-107):** init 컨테이너는 이 이미지(제어와 같은 digest)로 `["bun", "src/main/agent-install.ts"]`를 돌린다. emptyDir `agent-bin`을 init에는 쓰기로, 역할 컨테이너에는 읽기 전용으로 둘 다 `/opt/olive-agent`에 붙이고, 역할 컨테이너의 `command`는 `["/opt/olive-agent/olive-agent"]`다. 제어 컨테이너에는 붙이지 않는다. emptyDir은 디스크 매체로 둔다(`medium: Memory`면 약 104MiB가 메모리 상한에 든다). 역할 이미지는 glibc 계열(데비안·우분투·distroless)이어야 한다. 켤 때 넣는 올리브 digest에 설치 진입점 `src/main/agent-install.ts`와 원본 `/opt/olive/olive-agent`가 둘 다 있어야 init이 성공한다. 진입점이 없는 digest(D-103 전)면 init이 bun의 `Module not found`로 1에 끝나고, 90은 진입점이 떴는데 원본이 없을 때다. 같은 init이 세대 표식도 쓴다(D-104): 세대 표식을 쓰는 digest로 올릴 때는 init에 `/opt/olive-generation` 볼륨을 함께 붙인다. 없으면 대리를 놓은 뒤 **95**로 끝나 파드가 뜨지 않는다.
- **역할 컨테이너 환경(H-split, 대리보다 먼저 읽히는 것):** 컴파일한 대리 안의 Bun과 glibc 로더는 아래 변수를 대리 코드보다 먼저 읽고, `bun build --compile`에 이를 끄는 플래그가 없다. 차트 CI는 렌더된 역할 컨테이너 `env`(`BUN_OPTIONS`·`BUN_BE_BUN`·`LD_PRELOAD`가 빈 값)만 검사한다. 역할 이미지의 `ENV`에 `BUN_`·`LD_`로 시작하는 이름과 `NODE_CHANNEL_FD`가 없어야 한다는 조건은 역할 이미지를 정하는 PR이 지킨다.
  - 차트가 역할 컨테이너 `env`에 `BUN_OPTIONS: ""`, `BUN_BE_BUN: ""`, `LD_PRELOAD: ""`를 명시한다. 빈 값이면 대리가 그대로 뜬다(1.4.5 실측: `src/main/role-agent.ts`를 Dockerfile과 같은 플래그로 컴파일해 셋을 빈 값으로 주면, 소켓 변수가 없을 때 대리 자신의 설정 검사에서 81로 끝나고, 소켓을 주고 PID 1(bwrap PID namespace)로 띄우면 그 소켓에 붙어 `hello`를 보낸다). 값이 있으면 `BUN_OPTIONS=--version`은 판만 찍고 0으로 끝나 `hello`가 오지 않고(제어는 86), `BUN_OPTIONS=--preload=…`는 그 파일을 대리보다 먼저 돌리고, `BUN_BE_BUN=1`은 대리 대신 bun으로 돈다.
  - 역할 이미지 `ENV`의 그 조건에서 위 셋을 빈 값으로 덮는 것은 뺀다. `BUN_JSC_*`는 이름이 정해지지 않은 무리이고 빈 값을 주면 bun이 1로 끝나 빈 값으로 덮을 수 없다.
- **역할 값(H-split):** 차트는 `OLIVE_ROLE`에 대상 ID가 아니라 v1 역할 이름을 넘긴다(대상 `reader` → `isolated_reader`, `diagnosis` → `diagnosis`). 지금 차트처럼 대상 ID를 그대로 넘기면 읽기 실행기는 81로 끝난다. 실행기는 대상 ID를 역할로 옮기지 않는다: 한 대상에 여러 역할이 붙을 수 있다(D-64).
- **서명 키(PR-B, H-split 뒤):** `OLIVE_SIGNING_KEY_FILE`이 가리키는 Ed25519 PEM을 제어 컨테이너에만 붙인 Secret 파일로 준다(TLS 키와 같은 꼴). 환경에는 경로만 둔다(아래 "공개 저장소").
- **감독 공개 키·인스턴스 이름·정책 revision·역할 프로필:** 공개 키는 신뢰 ConfigMap의 `supervisor-signing.pub`를 읽는다(차트 값이 비면 파일이 없어 82, 공개 형식 PEM이 아니면 82). 차트도 공개 형식만 넣어야 한다: 실행기는 이미 잘못 배포된 개인 키의 노출을 되돌리지 못한다. 인스턴스 이름과 정책 revision의 출처, 역할 프로필의 자리(O11·O12)는 정하지 않았다. 값은 위 1·2의 꼴(v1 revision, 실행기 이름 칸, 링크가 싣는 argv·env 크기)에 맞춘다.
- **파드 UID(O13-b, D-155):** 차트가 제어 컨테이너 env에 `OLIVE_POD_UID`를 `valueFrom.fieldRef.fieldPath: metadata.uid`로 넘긴다. 이 env를 읽는 올리브 digest는 env 없이 뜨면 **81**이라, env가 그 digest와 같은 차트 PR이나 그보다 먼저 들어가야 한다. 역할 컨테이너에는 넘기지 않는다.
- **실행기 저장소 꼴은 한 방향이다(O13-b):** 정리 의도에 `pod_uid`를 적는 판부터 실행 기록의 의도는 칸이 넷일 수 있다. 그 전의 판은 칸이 셋이 아닌 의도를 `store_corrupt`(**83**)로 거절하므로, 이 판에서 `pod_uid`가 있는 새 의도(칸 넷)가 하나라도 저장소에 남아 있으면 그 전의 판은 그 저장소를 열지 못한다. 되돌리려면 저장소(PVC 폴더)를 비운다(저장소 ID가 바뀌어 옛 지시는 `wrong_recipient`다). 이 판은 칸 셋인 옛 의도를 그대로 읽고, 이어 쓸 때도 칸을 더하지 않는다. 칸 셋인 옛 의도만 이어 쓴 저장소는 그 전의 판에서도 열린다.
- **실행 기록의 `pod_uid`도 한 방향이다(D-171):** 이 판은 접수한 실행 기록에 `pod_uid`를 적어 기록의 칸이 11개(정리 의도가 있으면 12개)가 된다. 그 전의 판은 칸이 10·11개가 아닌 기록(정리 의도 없이 11개 포함)을 `store_corrupt`(**83**)로 거절하므로, 이 판에서 한 번이라도 실행을 접수한 저장소는 그 전의 판이 열지 못한다(정리 의도의 칸 넷과 달리 접수만으로 생긴다). 되돌리려면 저장소(PVC 폴더)를 비운다. 이 판은 칸이 없는 옛 기록을 그대로 읽고, 뒤 전이에서도 칸을 더하지 않는다.
- **본문을 지운 결과 보고도 한 방향이다:** 이 판은 본문을 지운 보고에 `erased` 칸을 적어 기록의 칸이 9개가 된다. 그 전의 판은 칸이 8개가 아닌 사건을 `store_corrupt`(**83**)로 거절하므로, 이 판에서 결과 본문을 한 번이라도 지운 저장소는 그 전의 판이 열지 못한다(그 전의 판은 저장소를 바꾸지 않으므로 이 판으로 다시 올리면 그대로 열린다). 되돌리려면 저장소(PVC 폴더)를 비운다. 이 판은 그 전의 판이 적은 보고를 그대로 읽고, 받음 확인만 적히고 본문이 남은 것은 기동 때 지운다.
- **결과 묶음을 쓰는 판은 감독과 작성 실행기를 함께 올리고 함께 되돌린다.** 올릴 때는 감독을 먼저, 되돌릴 때는 실행기를 먼저 바꾼다. 감독의 등록표 대상에 `code_author`가 있어야 받는다. 순서가 어긋나도 결과가 조용히 사라지지 않는다.
  - **앞 판의 감독 + 이 판의 실행기:** 감독이 첫 결과 조각에서 `frame_too_large`로 연결을 닫는다. 그 묶음의 결과는 `ack`를 얻지 못하고, 실행기는 원본을 쥔 채 다시 붙기를 되풀이한다. 원본을 읽지 못한 동안에는 결과만 따로 보내지 않으므로 앞 판의 감독이 바이트 없이 확인하는 일은 없다. 그동안 그 실행기의 다른 보고도 막힐 수 있다. 감독을 올리면 이어서 받는다.
  - **이 판의 감독 + 앞 판의 실행기:** 앞 판은 프로필의 `artifact` 칸을 몰라 82로 뜨지 않는다. 칸 없이 떠서 결과에 묶음 참조를 적으면 감독이 `artifact_missing`(참조의 꼴이 다르면 `artifact_ref_invalid`)으로 거절하고, 그 실행은 `checking`에 남는다.
  - **되돌릴 때:** 묶음이 있는 결과의 `ack`를 모두 받은 뒤 실행기를 되돌린다. 앞 판의 실행기는 저장소의 `artifacts/`를 읽지 않아, 남은 결과를 바이트 없이 다시 보낸다. 감독의 `artifacts/`는 앞 판의 감독이 지우지 않으므로 더 쓰지 않으면 손으로 지운다.
- **결과 묶음을 켜기 전에 제어 이미지와 대리를 설치하는 init 이미지를 같은 digest로 올린다.** 되돌릴 때는 프로필의 `artifact`를 먼저 끈다. 대리만 앞 판이면 그 실행은 프로그램을 띄우지 못하고 잠긴다. 제어만 앞 판이면 묶음이 조용히 빠진 성공이 나갈 수 있다(`src/agent/agent.md` "섞인 판").
- **자체 리뷰의 묶음 내려받기를 켜기 전에 감독, 실행기의 제어 이미지, 대리를 설치하는 init 이미지를 같은 판으로 올린다.** 이미지를 바꾸는 순서는 위 결과 묶음의 것을 따른다. 셋이 모두 바뀐 뒤에만 감독이 `pr_review`에 일을 맡긴다. 되돌릴 때는 맡기는 것을 먼저 끄고, 끝나지 않은 리뷰 실행이 없을 때 실행기를 되돌린다. 프로필에는 `"stdin": "brief"`와 `"inputFile": "bundle"`이 함께 있어야 한다. 어느 하나가 앞 판이면 리뷰어는 묶음 없이 뜨지 않는다(`src/executor/bundle-inbox.md` "섞인 판"). 대리만 앞 판이면 그 실행이 잠겨 파드를 다시 띄워야 한다.
- **공개 PR 리뷰를 켜기 전에 리뷰 실행기의 제어 이미지를 올리고, 그다음 프로필의 `inputFile`을 `"bundle_or_pull_request"`로 바꾼다.** 되돌릴 때는 값을 `"bundle"`로 먼저 되돌린다: 앞 판의 제어는 새 값을 몰라 82로 뜨지 않는다. 대리는 바꾸지 않아도 된다(`src/supervisor/runtime/pull-assign.md` "켜기").
- **회복의 차트(D-104, H-split 뒤의 homelab PR):** 이 저장소는 계약(코드 94, 표식 경로·꼴, 요청 파일)만 정한다. 차트가 없으면 94로 끝나도 제어만 다시 떠 94를 되풀이하고 그 실행은 닫히지 않는다(관리자 닫기, D-91).
  - 제어 컨테이너: 컨테이너 수준 `restartPolicy: Always`를 적고 `restartPolicyRules`에 `action: RestartAllContainers`, `exitCodes: {operator: In, values: [94]}` 하나를 둔다(규칙을 쓰면 컨테이너 수준 `restartPolicy`가 있어야 한다). 다른 코드(81~89 등)에는 걸지 않는다. 감독·init·역할 컨테이너에는 이 규칙을 두지 않는다: 94는 작업자 제어 컨테이너 안에서만 다른 코드와 겹치지 않는다(감독 진입점도 94를 쓸 수 있다).
  - 제어 전용 emptyDir(예: `olive-generation`): init에는 쓰기로, 제어에는 읽기 전용으로 둘 다 `/opt/olive-generation`에 붙인다. 역할 컨테이너에는 붙이지 않는다(역할 쪽이 표식을 바꾸면 거짓 0이 된다).
  - CI 검사: 렌더된 파드에 그 규칙(94 → `RestartAllContainers`)과 컨테이너 수준 `restartPolicy`가 있고, 역할 컨테이너가 그 볼륨을 붙이지 않는다. 기능 게이트가 꺼진 API 서버는 이 필드를 말없이 떨어뜨리므로 렌더 검사만으로는 적용을 증명하지 못한다(배포 뒤 확인은 D-51처럼 따로).
  - 교체가 겹치지 않는다: 새 파드는 옛 파드의 컨테이너가 모두 끝난 뒤에 뜬다. 새 파드의 init도 새 표식을 쓰므로, 겹치면 옛 역할 컨테이너가 도는 동안 요청의 실행을 닫는다. 저장소의 단일 작성자 조건과 같은 조건이다.
    - replicas 1과 `Recreate`의 순서 보장은 Deployment **업그레이드**(템플릿이 바뀐 롤아웃)에만 적용된다. 업그레이드 밖의 교체(파드 수동 삭제, 노드 장애·축출)에서는 ReplicaSet이 옛 파드가 `Terminating`인 동안 새 파드를 만들 수 있다. 제어는 옛 파드가 끝났는지 따로 확인하지 않고 새 표식 값만 본다.
    - 업그레이드 밖에서 파드를 바꿀 때는 replicas를 0으로 줄이고, 옛 파드의 컨테이너가 실제로 끝난 것(kubelet이 정상 종료를 마쳐 파드가 API에서 사라짐)을 확인한 뒤 1로 되돌린다. 강제 삭제(`--force --grace-period=0`)로 사라진 것은 이 확인이 아니다.
    - 노드 상태가 불명확해(NotReady·연락 끊김) 옛 파드의 끝을 확인할 수 없으면 그 교체의 새 표식을 같은 증거로 인정하지 않는다. 옛 파드의 끝을 확인하기 전에는 새 파드를 띄우지 않고, 확인할 수 없으면 D-91의 관리자 닫기로 간다.
  - 운영: k3s·containerd를 올릴 때마다 하는 D-50의 "모두 끝낸 뒤 init" 순서 점검의 대상이 작업자 실행기 파드까지 넓어진다. 이 길은 1.36 베타 기능(`ContainerRestartRules`·`RestartAllContainersOnContainerExits`)에 기댄다.
- **작업 공간 정리(O13-a, D-146·D-153·D-154):** 역할 컨테이너의 `/tmp` 전체(차트의 `role-tmp`)가 한 실행의 작업 공간이다. 대리는 띄우기 전에 `/tmp`와 종료 메시지 파일(`/dev/termination-log`)이 비었는지 보고, 비지 않았거나 읽지 못하면 띄우지 않는다(`not_spawned(space_not_clean)`). 확정(`result_finalize`)을 받으면 제어는 링크의 `clean`으로 묻고, 대리는 열린 실행이 없고 남은 프로세스가 0인지 다시 센 뒤 `/tmp` 아래를 모두 지우고 종료 메시지 파일을 비운 뒤 남은 수를 답한다(`cleaned`, `src/agent/agent.md`). 제어는 믿는 연결·대기 단계에서 `replyWaitMs` 안에 받은 `left`가 0일 때만 지움을 확인하고, 우편함의 그 실행 값을 0으로 채운 뒤 지금 감독 연결·정지 세대의 권한을 다시 보고서야 `receipt_cleaned`를 낸다(답을 기다리는 사이 감독 연결이 바뀌었으면 적지 않고 재전송을 기다린다). 링크 끊김·기한 넘김·남은 항목·모름이면 영수증 없이 `cleanup_pending`으로 슬롯을 쥐고, 감독의 확정 재전송(같은 요청 ID)이 다시 부른다. 이 영수증의 "지웠다"는 셋이다: 그 실행의 역할 프로세스 0개(정리 때 대리가 다시 셈), `/tmp`에 남은 항목 0개(모델 CLI가 디스크에 쓴 자격 파일 포함), 제어 우편함의 그 실행 값 0. 제어·대리 힙의 문자열 사본, 지운 파일의 디스크 블록, 모델 계정 쪽 토큰 폐기는 들지 않는다(D-153).
  - **대리와 제어는 함께 바뀐다.** 둘은 같은 이미지 digest이고 init이 파드마다 그 이미지에서 대리를 놓는다. 링크 판은 1 그대로라, 옛 대리가 `clean`을 받으면 모르는 말로 보고 77로 끝난다.
  - **역할 프로필의 `cwd`와 고정 env의 `HOME`(있으면)은 `/tmp` 자신이거나 그 아래다.** 아니면 실행기가 82(`profile_outside_workspace`)로 뜨지 않는다. 자격 환경 이름(`credentialEnv`)이 `HOME`이어도 같은 82다(역할의 `HOME`이 자격 문자열이 된다). 하위 폴더인 `cwd`는 대리가 빈 것을 확인한 뒤 0700으로 만든다. 운영 프로필(O11·O12)의 설정 폴더도 `/tmp` 아래에 둔다.
  - **파드 교체(O13-b, D-146·D-155):** 정리 의도(실행 기록의 `cleanup`)를 처음 적을 때 지금 파드의 UID(`OLIVE_POD_UID`)를 `pod_uid`로 함께 적는다. 이어 쓰는 의도는 바꾸지 않는다(요청 ID·예약 영수증 ID와 같다). 확정 재전송이 부른 정리 자리에서 의도의 `pod_uid`가 있고 지금 UID와 다르면 그 실행의 작업 공간(`role-tmp`)은 파드와 함께 사라졌다고 보고 대리에 묻지 않는다. 그 판단의 근거(실행 ID, 의도의 UID, 지금 UID)를 실행기 로그에 한 줄 남긴다. 그 뒤는 O13-a와 같은 자리다: 우편함을 비우고, 지금 감독 연결·정지 세대의 권한을 다시 본 뒤에만 예약 ID로 `receipt_cleaned`를 낸다. 기동 때 바로 내지 않는다. 그래서 물려받은 실행으로 원격을 처음부터 잠근 기동에서도 다른 파드에서 적힌 `cleanup_pending`은 풀린다.
    - **같은 UID는 교체가 아니다.** 제어만 다시 뜬 기동과 파드 전체 재시작(D-104의 `RestartAllContainers`)은 같은 파드라 UID가 같고 `role-tmp`가 남는다. 그때는 대리에게 묻는다(잠긴 원격이면 묻지 못해 남는다).
    - **`pod_uid`가 없는 의도**(이 칸을 쓰기 전의 판이 적은 것)는 어느 파드에서 적혔는지 몰라 이 길을 쓰지 않고 대리에게 묻는다.
    - **전제:** UID가 바뀐 것은 새 파드 객체가 생겼다는 사실이지 옛 컨테이너가 끝났다는 증거가 아니다. 두 파드가 겹치지 않는 교체(위 "회복"의 `Recreate`·replicas 0·1, 옛 파드의 끝을 확인한 뒤 1)에 기댄다.
  - **확인하지 않은 것(VM):** 실제 역할 이미지에서 대리가 뜰 때 `/tmp`에 아무것도 쓰지 않는지(쓰면 첫 실행부터 `space_not_clean`).

## 세션 실행기 진입점

세션 파드의 제어 컨테이너는 `bun src/main/session-executor.ts`다. 감독에 먼저 붙어(D-55) 정지 세대를 맞추고 `executor/session/<인스턴스>/<저장소 ID>` 이름으로 인사한다. 기동 때 세대 표식으로 규칙 확인(D-51)과 인수(D-50)를 판단하고(아래 "세대 판단"), 받은 지시 가운데 `session_stop`과 `ack`만 처리한다. 다른 지시(`run_renew`·`status_query`, 본체 포트가 없을 때의 `session_start`)는 기록 한 줄(`지시를 받았고 처리하지 않는다(<동작>, 요청 <request_id>)`)만 남긴다. 본체 포트가 없으면 세션(hc·Claude)을 띄우지 않고 자격 값 틀은 받는 즉시 0으로 채워 버린다. 조립은 본체 포트(`SessionDeps.bodyPort`)를 받으면 `session_start`를 처리하고(아래 "`session_start`와 자격"), 진입점은 `OLIVE_SESSION_BODY=on`일 때만 제어 쪽 구현(아래 "본체 포트(제어 쪽)")을 넘긴다. 기본은 꺼짐이다. 이 진입점은 homelab 세션 파드 차트(`platform/olive`의 `session` 값)가 띄우고, `OLIVE_SESSION_BODY`는 그 차트의 `session.bodyPort` 값이다. 환경을 읽는 곳은 이 파일 하나이고(`test/entrypoints.test.ts`), 조립(`src/session/runtime.ts`)과 `src/session/`은 환경을 읽지 않는다. `src/session/`이 프로세스를 띄우는 곳은 `child.ts` 하나, 듣는 곳은 중계 폴더의 경로 유닉스 소켓 셋이다: `credential-socket.ts`(자격, J7), hc 중계 터미널 안의 `relay-socket.ts`(중계, D-259), `tool-socket.ts`(도구 호출, 설계 2.5). 셋 다 상대의 uid를 본체 uid와 대조한다(자격·중계는 첫 상대, 도구는 연결마다, `test/executor/static.test.ts`).

맞춤·인사·재전송의 차례는 작업자 실행기와 같은 `ExecutorLink`(`src/executor/link.ts`)가 정하고, 세션 쪽은 그 맞은편 `LinkPeer`를 `src/session/peer.ts`에서 구현한다. 다시 붙기 정책(1초에서 두 배씩, 최대 15초, D-197)·수신 상한·tick·멈춤 상한·다시 붙기의 기다림 상한(`settleWaitMs`: 앞 연결의 지시 처리, TLS 재료 다시 읽기)은 작업자 진입점(`src/main/executor.ts`의 `RECONNECT`·`RECEIVE`·`TIMING`)에서, 같은 뜻의 종료 코드는 `src/executor/runtime.ts`의 `EXECUTOR_EXIT`에서 가져온다(`src/session/runtime.ts`의 `SESSION_EXIT`). 저장소(`src/session/store.ts`)는 `OLIVE_STORE_DIR`에 작업자와 같은 `ExecutorStore`(저장소 ID·정지 세대·nonce·보류 표식)를 열고, 세션 쪽 사실(규칙 확인, 정지를 받은 실행, 인수한 세대, 영수증·보고 outbox)은 같은 폴더의 `session.json` 한 파일에 같은 내구성 규칙(임시 파일 → fsync → rename → 폴더 fsync)으로 통째로 쓴다. 본문은 적기 전과 읽을 때 계약 파서를 지나고, 읽을 때 틀리면 83이다.

### 기동 순서와 종료 코드

1. 환경 읽기(`src/session/config.ts`의 `sessionSettingsFromEnv`). 없거나 빈 값이거나 틀리면 **81**, 그 이름 하나를 찍는다. 인스턴스는 `executor/session/<인스턴스>/<저장소 ID>`의 칸(계약의 `parsePrincipal`), 두 revision은 v1 revision 꼴, 주소·감독 DNS 이름·감독 URI는 작업자 진입점과 같은 규칙이다.
2. 재료 읽기: 효과 서명 개인 키(Ed25519 PEM), 감독 공개 키(Ed25519, 공개 형식 PEM만), TLS 인증서·키·신뢰 묶음. **82**. 두 서명 재료는 이때 한 번만 읽는다(바뀌면 다시 떠야 쓴다). TLS 셋은 다시 붙을 때마다 다시 읽는다(5).
3. 저장소 열기. **83**. 2·3에는 작업자와 달리 기다림 상한이 없다. 열면 곧바로 작업자와 같은 저장소 ID 줄을 남긴다(위 "저장소 ID 기록 줄").
4. 세대 표식(`/opt/olive-generation/marker`, 작업자와 같은 init이 쓰는 64자)을 읽는다. 읽지 못하거나 꼴이 틀리면 **70**. 그다음 세대 판단(아래). 전체 재시작이 필요하면 감독에 붙지 않고 **94**, 판단의 기록을 적지 못하면 **83**, 이미 감독이 확인한 rule_missing이면 붙지 않고 **71**. 본체 포트가 있고 지금 세대에 접수한 실행이 없으면 앞 세대의 실행 폴더를 지운다(아래 "앞 세대 폴더 지우기"). 지우지 못하면 감독에 붙지 않고 **72**.
5. `SessionPeer`(이름은 저장소 ID로 만든다. 꼴이 틀리면 **84**). 본체 포트가 있으면 앞 프로세스나 앞 세대가 정지 없이 남긴 실행의 깨짐 보고를 적는다(아래 "다시 뜬 뒤 남은 실행", rule_missing이면 적지 않는다. 적지 못하면 **83**). `ExecutorLink` 하나, TLS 클라이언트, 감독 소켓 하나 `start`. 클라이언트(재료)나 소켓(정책)을 만들지 못하면 **88**. 다시 붙을 때마다 작업자와 같은 코드(`src/executor/tls-reload.ts`)로 TLS 파일 셋을 다시 읽는다(25초 `settleWaitMs`). 앞서 쓰던 셋과 같으면 경보 없이 그 클라이언트로 붙고, 바뀌었고 한 벌로 맞으면 새 재료로 붙는다. 읽지 못하거나 25초를 넘기거나 새 셋이 재료 검사에 걸리면 옛 재료로 붙고 `경보:` 줄을 남긴다(D-210·D-211). 맞춘 연결은 감독 인증서와 자기 leaf 가운데 이른 만료까지 24h 아래이고 진행 중인 일이 없으면, 1h 아래면 있어도 미리 닫고 다시 붙는다(D-209). 진행 중인 일은 지시 처리, 접수부터 본체가 뜨기까지, 영수증 전의 입력, 답을 기다리는 도구 호출이고, 시작된 세션 실행이 있다는 것만으로는 세지 않는다(`src/executor/socket.md` 보장 6).
6. `link.tick`을 1초마다 부른다. 붙은 뒤 지시 처리가 던지거나(받은 `session_stop`을 저장소에 적지 못함 포함) tick이 던지거나 다음 tick·다시 붙기 타이머를 걸지 못하면 **89**. 앞 연결에서 시작한 지시 처리가 끝나기 전에는 작업자와 같은 문(`src/executor/reconnect-gate.ts`)이 다시 붙기를 미룬다(연결을 닫는 때는 늦추지 않는다). 그 처리가 거절되거나 25초(`settleWaitMs`) 안에 끝나지 않으면 새 연결을 열지 않고 **89**다. 받은 `session_stop`을 적으면 **94**, rule_missing 보고의 ack를 받으면 **71**이다.
7. SIGTERM·SIGINT면 **0**. 기동을 마친 뒤면 소켓을 먼저 멈추고(이때부터 다시 붙지 않는다) 본체 포트가 띄운 core를 끝낸 뒤(SIGTERM, 5초 뒤 SIGKILL), 소켓 `stop()`의 끝을 기다리고(상한 10초) TLS 클라이언트를 닫는다. 94·71·89로 끝날 때도 같다.

종료 코드(`src/session/runtime.ts`의 `SESSION_EXIT`, 이 표와 같아야 한다: `test/session/exit.test.ts`). 세션 전용 코드는 70~74(D-258)에서 고르고 다른 진입점과 겹치지 않으며, 세션 전용 기동 실패는 kubelet 재시작 지연에 맡긴다(J6). 차트의 `RestartAllContainers` 규칙은 94에만 건다.

| 코드 | 이름 | 뜻 |
|---|---|---|
| 81 | `config` | 환경이 없거나 틀렸다(작업자와 같은 뜻) |
| 82 | `material` | 재료(키·TLS 파일)를 읽지 못했거나 꼴이 틀렸다 |
| 83 | `store` | 저장소를 열거나 판단·보고 기록을 적지 못했다 |
| 84 | `startup_audit` | 실행기 이름을 만들지 못했다 |
| 88 | `supervisor_setup` | TLS 클라이언트나 감독 소켓을 만들지 못했다 |
| 89 | `fatal` | 붙은 뒤 지시 처리·tick·타이머가 실패했거나, 앞 연결의 지시 처리가 25초 안에 끝나지 않아 다시 붙지 못했다 |
| 94 | `restart_all` | 파드 전체 재시작을 부른다(규칙 확인, 받은 `session_stop`) |
| 70 | `generation` | 세대 표식을 읽지 못했거나 꼴이 틀렸다 |
| 71 | `rule_missing` | 규칙 확인이 rule_missing이고 감독이 그 보고를 확인했다 |
| 72 | `session_dir` | 앞 세대의 세션 폴더를 지우지 못했다 |

### 환경

빈 값은 없는 것과 같다. 경로 칸은 절대 경로여야 한다. 꼴이 틀린 값도 81이다. 파일 이름(`tls.crt`·`tls.key`·`ca-bundle.pem`·`supervisor-signing.pub`)은 작업자 실행기와 같다.

| 이름 | 뜻 | 없을 때 |
|---|---|---|
| `OLIVE_INSTANCE`·`OLIVE_POLICY_REVISION`·`OLIVE_SUPERVISOR_ADDR`·`OLIVE_SUPERVISOR_SERVER_NAME`·`OLIVE_SUPERVISOR_URI`·`OLIVE_STORE_DIR`·`OLIVE_TLS_DIR`·`OLIVE_TRUST_DIR`·`OLIVE_SIGNING_KEY_FILE` | 작업자 실행기 진입점의 같은 이름과 같은 뜻 | 81(파일이 없으면 82) |
| `OLIVE_PROFILE_REVISION` | 인사의 `profile_revision`(세션 실행기에는 역할 프로필 파일이 없다) | 81 |
| `OLIVE_POD_UID` | 이 파드의 UID(소문자 UUID). 저장소의 규칙 확인이 다른 파드의 것이면 새 파드로 본다(D-51) | 81 |
| `OLIVE_SESSION_BODY` | 본체 포트 스위치. `on`이면 본체 포트를 넘긴다. `on`·`off` 밖의 값은 81 | 꺼짐 |
| `OLIVE_HC_BIN`·`OLIVE_RELAY_DIR`·`OLIVE_SESSION_DIR` | 스위치가 `on`일 때만 읽는다. hc 실행 파일, 본체에 읽기 전용으로 붙는 중계 폴더, 제어 전용 실행 폴더(모두 절대 경로) | 스위치가 `on`이면 81 |

### 세대 판단(D-50·D-51)

`src/session/generation.ts`의 `settleGeneration`이 기동마다 한 번, 감독에 붙기 전에 정한다. 표식이 바뀌었으면 파드 전체가 다시 떴고(init이 돌았다), 같으면 제어 컨테이너만 다시 떴다. 표식 digest는 표식 글자의 SHA-256이다.

1. **정지 뒤 재시작 없음:** 지금 세대에 받은 `session_stop`이 있으면 **94**(`stop_unrestarted`).
2. **새 파드:** 규칙 확인이 없거나 다른 파드 UID의 것이면 첫 표식 digest를 적고 **94**(`rule_probe`). 차트의 `RestartAllContainers`(94) 규칙이 있으면 init이 새 표식을 쓴다.
3. **규칙 확인 결과:** 다음 기동에서 표식이 바뀌었으면 `report_rule_check`의 `rule_present`(첫 표식, 지금 표식, 시작 허가), 같으면 `rule_missing`(두 칸 `null`)을 outbox에 넣는다. 재시작 확인으로 내는 것은 파드마다 한 번이다(교체 세대의 확인은 4). `rule_missing`이면 붙어서 보내고 감독의 ack 뒤 **71**로 끝난다(J6: kubelet 재시작 지연에 맡긴다).
4. **인수:** 이 세대에 낸 인수가 없고 `session_stop`을 받고 아직 인수하지 않은 실행이 있으면 그 하나의 `receipt_session_takeover`(앞 실행 ID, 새 표식 digest, 시작 허가, 머리의 실행 세대는 앞 실행의 것)를 outbox에 넣는다. 이 저장소가 몰랐던 실행도 같다(I7). 한 세대에 인수는 하나다. 남은 실행은 다음 세대가 인수한다. 이 세대의 표식을 실은 규칙 확인이 아직 없으면 `rule_present`(첫 표식 = 정지를 받은 세대, 지금 표식, 시작 허가) 하나를 같은 commit에 더한다. 감독의 세션 박자는 교체 때 인수의 새 표식을 실은 규칙 확인만 쓰므로, 이것이 없으면 같은 파드 안의 둘째 교체부터 `rule_check_missing`으로 멈춘다. 새 파드의 첫 교체 세대는 3이 이미 그 확인을 냈으므로 더하지 않는다. 한 세대에 규칙 확인은 많아야 하나다.

규칙 확인과 인수의 시각은 지금 시각이되 이 저장소가 앞서 낸 규칙 확인보다 적어도 1ms 늦게 잡는다(`checkTime`). 감독은 가장 늦은 시각을 둘이 나누면 고르지 않으므로(`rule_check_order_unknown`), 같은 밀리초의 기동이나 뒤로 간 시계에서도 순서가 갈리지 않게 한다.

시작 허가는 표식에서 이끌어 낸 UUID(`startPermitOf`)라 세대마다 다르고 같은 세대에서는 같다. 같은 세대의 `rule_present`와 인수는 같은 허가를 싣는다. 장부가 한 번만 쓴다(`start_permit_uses`).

### `session_stop`과 재전송

- **처음 받은 정지:** 실행 기록(실행 ID, 머리의 실행 세대, 요청 ID, 본문 digest, 사유, 받은 세대)과 `receipt_accepted`(`instruction: "session_stop"`)를 한 번에 적고, 영수증을 보낸 뒤 **94**. 이 저장소가 모르는 실행의 정지도 받는다(검증의 실행 세대는 그 봉투의 머리 값, I7). 다른 지시의 모르는 실행은 그대로 `unknown_run`이다.
- **같은 요청 ID·같은 본문 digest의 정지:** 앞서 낸 접수 영수증(같은 `receipt_id`·같은 본문)을 새 봉투로 다시 내고 재시작을 더 부르지 않는다. 같은 요청 ID에 다른 본문이면 영수증 없이 기록 한 줄이다. 한 실행에 재시작을 부르는 것은 그 실행의 첫 정지뿐이다(`test/session/runtime.test.ts`).
- **재전송:** 인사의 `unacked_ids`는 확인되지 않은 사건 ID(순번 차례, 상한 `ACK_MAX_IDS`)이고, 인사 바로 뒤 그 사건을 같은 본문으로 다시 보낸다. ack는 다시 보내기를 멈추는 표시일 뿐 기록을 지우지 않는다.
- **인사의 `runs`:** 지금 세대에 접수하고 정지를 받지 않은 세션 실행 하나까지다(`receipt_started`를 냈으면 `running`, 그 전이면 `preparing`, `last_receipt_id`는 마지막 영수증). 본체 포트가 없는 진입점에서는 늘 비어 있다. 정지를 받은 실행은 쥔 실행이 아니다(출구는 다음 세대의 인수다).
- **접수한 실행의 정지:** 그 실행의 첫 정지도 처음 받은 정지와 같다(적고, 영수증, 기다리던 자격·본체를 끊고, **94**). 접수만 한 실행은 인수 대상이 아니다. 정지를 받은 뒤에만 다음 세대가 인수한다(장부가 `session_stop` 없는 앞 실행의 인수로 시작하지 않는다).

### `session_start`와 자격(본체 포트가 있을 때)

`src/session/start.ts`의 `SessionStarter`가 처리한다. 본체 포트(`BodyPort.launch`)는 자격 값을 본체에 넘기고 Claude가 첫 입력을 받을 수 있게 되면 `started`로 풀린다. 제어 쪽 구현은 아래 "본체 포트(제어 쪽)"이고, 시험은 가짜 포트와 그 구현을 함께 쓴다(`test/session/start.test.ts`).

1. **대조(영수증 없이 기록 한 줄, `session_start를 접수하지 않는다(<이유>, 요청 <id>)`):** 같은 요청 ID에 다른 본문(`request_conflict`), 이미 접수한 실행의 다른 요청(`run_known`), 정지가 적힌 실행(`stop_recorded`), 지금 세대에 받은 정지(`stopping`), 이 세대에 이미 접수한 실행(`busy`, 한 세대에 하나), `generation_marker_digest`가 지금 표식 digest가 아님(`marker_mismatch`), `rule_check_id`가 이 저장소가 낸 `rule_present`이고 재시작 표식이 지금 표식인 보고가 아님(`rule_check_unknown`), `takeover_receipt_id`가 이 저장소가 지금 세대에 낸 인수가 아님(`takeover_unknown`), 두 revision이 환경과 다름(`revision_mismatch`), 받은 연결이 지금 연결이 아님(`connection_changed`), 기록을 적지 못함(`unsaved`). 시한이 지난 봉투는 계약 검증(`expired`)에서 먼저 거절된다.
2. **접수:** 실행 기록(요청 ID, 본문 digest, 접수한 세대, 자격 지문)과 `receipt_accepted`(`instruction: "session_start"`)를 한 번에 적고 그 연결로 보낸다. 같은 요청 ID·같은 본문이 다시 오면 같은 접수 영수증을 다시 내고 다시 띄우지 않는다.
3. **자격:** 접수를 적은 그 연결에서, 그 실행의 값 틀만 우편함(`src/executor/credential-inbox.ts`)에 넣는다. 접수 전에 온 값, 다른 실행·다른 연결·다른 지문 글의 값은 0으로 채워 버린다. 받은 바이트의 SHA-256이 시작 봉투의 `credential.digest`와 다르면 쓰지 않는다. 값은 메모리에만 있고 저장소·로그에 쓰지 않으며, 띄우든 띄우지 않든 끝나면 0으로 채운다. 기다림 상한은 **30초**(영수증과 값 틀의 전달 상한 10초씩 + 감독 처리 여유 10초, `SESSION_START_TIMING.credentialWaitMs`).
4. **본체:** 띄우기 직전에 끊김·정지를 다시 본다. 상한은 **120초**(`bodyStartWaitMs`)이고 core 띄우기부터 자격 넘기기, 첫 idle까지 전체를 덮는다(본체 포트에는 따로 상한이 없다). `started`면 `receipt_started`를 적고 보낸다.
5. **띄우지 못함:** 자격 기다림 상한(`credential_timeout`), 연결이 바뀜(`credential_closed`), 바이트 지문 틀림(`credential_mismatch`), 본체 실패(`body_failed`, 포트가 돌려준 이름은 로그 `본체를 띄우지 못했다(<이름>)`)·상한(`body_timeout`)이면 `report_session_broken`(`cause: "main_exited"`, 지금 표식 digest)을 적고 보낸다. 스스로 끝나지 않는다: 감독의 `session_stop`이 전체 재시작으로 정리한다(D-52). 정지·멈춤이 끊은 것은 보고하지 않는다.

### 본체 포트(제어 쪽)

`src/session/body-port.ts`의 `createBodyProcessPort`가 `BodyPort`를 구현한다. hc 명령은 다섯(`serve`, 중계 터미널 `run`, `get`, 입력 넣기의 `connect`, core 끝내기의 `server stop`)뿐이고 모두 `src/session/child.ts`로 띄운다. 기다림은 0.5초 간격(`SESSION_BODY.pollMs`)으로 다시 보고, 전체 상한은 부르는 쪽의 120초다.

1. **폴더:** 실행마다 새 이름(16바이트 난수)으로 `OLIVE_SESSION_DIR/<이름>/{home,tmp,rt}`(0700)과 `OLIVE_RELAY_DIR/<이름>/`(0755)을 만든다. 실행 중에는 지우지 않는다. 앞 세대의 폴더는 새 세대의 첫 기동이 지운다(아래 "앞 세대 폴더 지우기").
2. **core:** `OLIVE_HC_BIN serve`를 그 home에서 띄운다. 환경은 `PATH=/usr/local/bin:/usr/bin:/bin`·`HOME`·`TMPDIR`·`XDG_RUNTIME_DIR=<이름>/rt`·`HC_SESSION=olive`뿐이고 자격이 없다. 표준 입출력은 버린다. core 소켓 `rt/herdr-core/olive.sock`이 생길 때까지 기다린다(측정 차트 o10m과 같은 자리. hc 명령은 core가 없으면 core를 새로 띄울 수 있어 그 전에는 다른 hc 명령을 부르지 않는다).
3. **중계 터미널:** `hc run --bg --name body -- <bun> src/session/relay-serve.ts <중계 폴더>/<이름>/relay.sock <본체 uid>`. 0이 아닌 코드면 `relay_failed`. 그 프로그램이 `relay.sock`(0606)을 듣고(`src/session/relay-socket.ts`, D-259) 첫 연결의 uid가 본체 uid일 때만 그 연결과 터미널의 바이트를 잇는다. 다르거나 읽지 못하면 아무 바이트도 잇지 않고 끝난다. 상대를 받으면 듣기를 멈추고 소켓 파일을 지운다. 표준 입력이 닫히거나(터미널이 닫힘) SIGTERM·SIGHUP이면 끝난다. 터미널은 core가 아니라 holder(`herdr-core hold`)가 쥐므로 core만 끝나면 이 프로그램은 남는다(아래 7). 화면 상태를 내지 않으므로 hc가 이 터미널에서 본 상태는 본체가 낸 바이트에서만 온다. `relay.sock`이 생길 때까지 기다린 뒤에 자격을 연다(본체 init은 자격을 받은 뒤 30초 안에 중계를 찾는다).
4. **자격:** `OLIVE_RELAY_DIR/<이름>/credential.sock`(0606)을 듣는다(`src/session/credential-socket.ts`). 첫 연결의 uid(SO_PEERCRED, bun:ffi로 libc `getsockopt`)가 본체 uid **10002**면, 상대가 준비 바이트(아무 바이트)를 보낸 뒤에 값을 다 쓰고 닫는다(본체 쪽 Bun이 연결 완료를 처리하기 전에 쓰고 닫으면 값이 버려진다). 다르면 `peer_mismatch`, 읽지 못하면 `peer_unverified`로 값을 쓰지 않고 끝난다. 둘째 연결부터는 곧바로 닫는다. 끝나면 듣기를 멈추고 소켓 파일을 지운다. 준비 바이트가 오지 않는 연결은 부르는 쪽의 120초(`bodyStartWaitMs`)로 끝난다.
5. **첫 idle:** `hc get body --json`을 0.5초마다 부르고(답 상한 64KiB) 보고가 있고(`reported: true`) 최상위 상태와 하위 기록(있으면)이 모두 입력을 받을 수 있는 낱말(`idle`·`done`)일 때 `started`다(`firstIdle`). 판정은 넣기 직전 판정(`bodyReadiness`)과 같은 표(`body-port.ts`의 `STATE_VERDICT`)를 쓴다. 막힘(`blocked`: 로그인·승인·질문)·`working`·`error`·모르는 낱말·보고 없음·읽지 못한 답은 받을 수 없어 120초 상한까지 기다린 뒤 `report_session_broken(main_exited)`이다.
6. **실패:** core를 끝내고 이름 하나로 돌려준다: `prepare_failed`·`spawn_failed`·`relay_failed`·`socket_failed`·`child_exited`(core가 started 전에 끝남)·`peer_mismatch`·`peer_unverified`·`peer_closed`·`aborted`·`busy`(`src/session/start.ts`의 `BodyFailure`).
7. **끝내기(J3):** core는 core 소켓이 생긴 뒤면 먼저 `hc server stop`을 띄우고 **1초**(`SERVER_STOP_WAIT_MS`) 안에 core가 끝나기를 기다린다. 그래도 살아 있거나 소켓 전이면 SIGTERM, **5초** 안에 끝나지 않으면 SIGKILL, 그 뒤 끝을 기다린다(멈춘 core는 최악 약 6초. 세션 파드의 종료 유예는 차트의 `terminationGracePeriodSeconds`). hc 명령도 SIGTERM, 5초 뒤 SIGKILL이다. 신호는 띄운 핸들로만 보낸다. 이유(hc 0.1.23 실측, 이 호스트의 전용 HC 상태 폴더): core에 SIGTERM만 보내면 core는 끝나도 holder와 중계 프로그램이 남아 본체의 중계 연결을 쥔다. `hc kill body`는 중계 프로그램을 끝내지만 holder가 남는다. `hc server stop`이면 core·holder·중계 프로그램이 함께 끝난다(4ms 안에 답). core가 이미 끝났으면 hc 명령을 부르지 않는다: 그때 부른 `hc kill`은 core를 새로 띄웠다. 그래서 신호로 끝낸 때(로그 `hc server stop으로 core가 끝나지 않아 신호로 끝냈다`)와 core가 스스로 끝난 때는 중계 터미널이 남을 수 있고, 감독의 `session_stop` 뒤 파드 전체 재시작(94)이 거둔다.
8. **자격 값의 자리:** 메모리와 자격 소켓뿐이다. 디스크·로그·argv·환경·중계·hc 화면에 쓰지 않는다. 로그에는 결과 이름과 상대 pid·uid만 남긴다(`test/session/body-port.test.ts`·`test/session/relay.test.ts`·`test/session/start.test.ts`가 정확 일치 0을 본다).

### 세션 입력(본체 포트에 insert가 있을 때)

`src/session/input.ts`의 `SessionInputs`가 계약 `olive-control/v3`의 `session_input`·`session_input_withdraw`와 값 틀(0x02)을 받아 본체에 넣고 `receipt_input`을 낸다(설계 2.4, `src/contract/session-io.md`). 조립(`runtime.ts`)은 본체 포트에 `insert`가 있을 때만 이것을 만든다. 없으면 이 판의 봉투는 link의 v1 검증이 `contract_mismatch`로 버리고 값 틀은 소켓이 `frame_unknown_kind`로 연결을 닫는다.

1. **받기:** 조립이 머리의 `contract`로 갈라 이 판의 봉투를 link 대신 `receive`에 넘긴다. link와 같은 문이다: 맞춘 지금 연결에서만 v1과 같은 검증 맥락(nonce·정지 세대·실행 세대)으로 검증하고, 정지 세대가 다르면 연결을 닫는다. 값 틀은 소켓(`src/executor/socket.ts`의 `values`)이 봉투와 같은 줄에 받은 차례대로 세워 앞 봉투의 처리 뒤에, 맞춘 지금 연결일 때만 넘긴다.
2. **짝짓기:** 메타는 값 틀을 메타 봉투의 시한까지 기다린다. 넘으면 `refused(value_missing)`, `checkValue`에 지거나 UTF-8 글이 아니면 `refused(value_mismatch)`. 기다리는 메타가 없거나 연결이 다른 값 틀은 0으로 채워 버린다.
3. **넣기 직전 다시 보기:** `expires_at`이 지났으면 `expired`, 철회를 받았으면 `withdrawn`, 그 실행이나 지금 세대에 정지가 있거나 깨짐을 보고했으면 `stopping`, 첫 idle 전이거나 메타를 받은 연결이 지금 연결이 아니면 `busy`.
4. **넣기:** 차례는 넣기 직전 다시 보기 → 본체 상태 읽기(`insert.read`) → 다시 보기 → 저장소 `inputs`에 `input_job_id`·실행·만료·세대를 적음 → 다시 보기 → 보내기(`insert.send`)다. 상태 읽기의 상한은 **5초**(`INSERT_READ_WAIT_MS`), 보내기의 상한은 보내기 직전부터 **30초**(`INSERT_WAIT_MS`)라 읽기와 기록 저장에 쓴 시간이 보내기 상한을 깎지 않는다. 두 상한의 합(35초)은 감독의 영수증 기다림(`INPUT_RECEIPT_WAIT_MS`, 41초)보다 짧아 전달·저장이 빠르면 감독이 다시 보내기 전에 영수증이 닿는다. 늦어 다시 보낸 전달이 앞 전달의 읽기·보내기와 겹쳐도 넣기는 한 줄로 돈다. 앞 전달의 넣기 전 기록이 남아 있을 때만 뒤 전달은 보내지 않고 `inserted`다. 앞 전달이 읽기에서 거절됐거나(기록 전) 넣지 않은 것이 확실해 기록을 지웠으면 뒤 전달이 처음부터 다시 판단한다. 단계의 상한 타이머를 걸다 던지면 그 단계(읽기·보내기)를 부르지 않고 보내지 않은 거절(`refused(busy)`, 기록이 있으면 지움)이고, 단계가 끝난 뒤 타이머를 풀다 던져도 받은 결과를 그대로 쓴다. 상태 읽기를 기록보다 앞에 두어, 기록부터 `hc connect`를 띄우기까지에는 그 기록의 저장 한 번 말고 기다림이 없다. 그래서 읽는 사이 core 종료·`session_stop`으로 실행기가 끝나도 넣지 않은 입력의 기록이 남지 않고(다음 세대가 그 입력을 넣는다), 읽는 사이 부른 도구 호출은 아직 보내지 않은 입력이 아니라 직전에 넣은 입력의 `input_job_id`를 싣는다. 제어 쪽 구현은 started인 core에서 `hc get body --json`으로 본체 상태를 읽는다(`bodyReadiness`, 첫 idle과 같은 표). 받을 수 있으면 읽은 core와 보내기 조건을 담은 ticket을 돌려주고, `send`는 그 core가 지금도 started인 그 core이고 살아 있는지 동기로 본 뒤 곧바로 `hc connect`를 띄운다(아니면 보내지 않고 `refused(busy)`). `idle`이면 `hc connect`(argv 고정)를 띄워 표준 입력에 JSON-RPC 한 줄 `terminal.send`(`terminal: "body"`, `if: "idle"`)를 쓰고, `done`이면 같은 줄을 `if` 없이 쓴다. Claude Code는 턴을 마치면 `idle`이 아니라 `done`을 내고 다음 입력까지 그대로 두는데(Claude Code 2.1.339·hc 0.1.23 실측: 턴 0.7초 뒤 `done`, 30초 뒤에도 `done`, 그때 `if: "idle"` 넣기는 `status_mismatch`), hc 0.1.23의 `if`는 `idle`·`working`만 받기 때문이다. `working`이면 `not_idle`(hc의 `status_mismatch`도 `not_idle`이라, 이 이름에는 `idle`을 읽은 뒤 `done` 등으로 바뀐 경우도 든다), `blocked`이면 `blocked`, `error`이면 `error`, 보고 없음·모르는 낱말이면 `status_unknown`, 읽지 못하면 `status_unreadable`로 hc connect를 띄우지 않고 거절하며, 로그에 표에 있는 상태 낱말만 남긴다(`status.msg`는 모델이 쓴 글이라 남기지 않는다). 읽기와 넣기 사이(기록 저장 한 번)에 상태가 바뀌는 경합: `idle`을 읽었으면 `if: "idle"`로 hc가 칠 때 다시 보고, 막힘은 hc가 `force` 없는 send를 거절한다. `done`을 읽은 뒤 본체가 스스로 `working`이 되면 막지 못하고, 그때는 hc 답의 `result.status`를 로그(`넣을 때 본체 상태가 …였다`)에 남긴다. 넣기는 `SessionInputs`가 한 번에 하나만 부르므로 다른 넣기가 그 사이에 끼지 않는다. 상태 읽기 뒤의 다시 보기(만료·철회·정지·깨짐 보고·메타를 받은 연결)는 상태 판정보다 먼저다. 읽는 사이 `session_stop`을 접수하면 정지가 읽기를 끊고 `stopping`이다. core 종료는 진행 중인 읽기를 끊지 않아, 읽기가 끝날 때 깨짐 보고가 저장돼 있으면 `stopping`, 아직 저장 전이면 상태 판정(대개 `busy`)을 따른다. 실행기는 진행 중 입력의 영수증 저장을 기다리지 않고 끝나므로, 정지로 실행기가 먼저 끝나면 그 입력의 영수증이 없을 수 있다. 보장하는 것은 읽는 동안 넣기 전 기록을 적지 않는다는 점이다(감독의 새 전달이나 다음 세대가 그 입력을 넣는다). 이때와 상태 읽기의 거절은 아무것도 적지 않은 채 영수증만 낸다. 기록 뒤의 다시 보기에 걸리면 적은 기록을 영수증과 한 commit으로 지우고 그 이유(`expired`·`withdrawn`·`stopping`·`busy`)로 낸다. hc 0.1.23의 `hc send`는 글을 argv로만 받아 원문이 `/proc`의 cmdline에 남으므로 쓰지 않는다. 답이 `result`면 `inserted`. 상태 읽기의 거절은 `refused(busy)`이고, hc가 넣지 않았다고 답한 종류(`status_mismatch`·`blocked`·`not_found`·`finished`·`unavailable` 등)는 적은 기록을 영수증과 한 commit으로 지우고 `refused(busy)`다. 답 없음·읽지 못한 답·`cancelled`·모르는 종류, 그리고 `hc connect`를 띄운 뒤에 온 상한은 넣었는지 모르는 끝이라 **넣은 것으로 본다**(두 번 넣지 않는 쪽, 로그 `넣었는지 모른다`). 읽기나 보내기의 상한이 `hc connect`를 띄우기 전에 오면 아직 보내지 않았으므로 (기록이 있으면 지우고) `refused(busy)`다. 거절·넣음이 정해진 뒤 남기는 진단 로그(포트와 실행기)는 던져도 그 판정을 바꾸지 않는다: hc가 넣지 않았다고 답했으면 로그 실패와 상관없이 기록을 지우고 `refused(busy)`다.
   - **넣는 줄의 꼴:** 본체의 입력란은 대화형 Claude Code라 줄 처음의 `!`는 셸, `/`는 명령, `exit`는 끝내기로 읽고 `@경로`는 파일 내용으로 바꾼다. 양방향 제어 글자(`Bidi_Control`)가 있으면 그 글자와 앞뒤 문맥에 따라 Enter가 글을 보내지 않을 수 있고, 그때는 다음 입력과 한 덩어리로 붙는다(2.1.348 실측). 그래서 `sendRequest`(`src/session/body-port.ts`) 한 자리에서 늘 JSON 한 줄로 넣고, `@`·양방향 제어 글자·DEL·C1·U+2028·U+2029는 `\u0040` 같은 JSON 이스케이프로 바꾼다. 넣는 줄은 풀면 원문과 같고, 그 글자가 없는 입력 자료는 바이트 그대로다. 이것은 감독이 입력 자료의 꼴을 먼저 검사하기(`isInputContent`, `src/contract/v2/sources.ts`) 때문이다: 세션 실행기는 같은 검사를 하지 않아, 중복 키나 큰 정수가 든 다른 JSON 객체를 받으면 값이 달라진다. JSON 객체가 아닌 글은 JSON 문자열로 싼다. 이스케이프하지 않는 글자는 입력란을 지나며 바뀔 수 있다(2.1.348 실측): 숨은 글자(U+200B, U+00AD, U+2060, U+FEFF, U+3164, 홀로 있는 U+200C·U+200D 등)는 지워지고, NFD 한글과 결합 글자는 NFC로 합쳐진다. 이모지를 잇는 U+200D, 잉글랜드 깃발의 태그 글자, 페르시아어의 U+200C는 남는다. 이때도 글은 모델에 가고 다음 입력과 붙지 않는다. 둘째 겹은 본체 쪽 설정이다: `@`는 관리 설정의 `Read` 거절, `/`는 `--disable-slash-commands`. 줄 처음의 `!`를 끄는 설정은 찾지 못했고, 본체 이미지에는 Claude Code가 받는 셸(bash·zsh)이 없다.
   - **턴이 오류로 끝난 뒤:** Claude Code는 API 오류로 턴을 마치면 `done` 대신 `blocked`나 `error`를 내고 다음 입력까지 그대로 둔다(2.1.358·hc 0.1.23 실측). 상태만으로는 도는 턴이 없는지, 확인창 대기인지, 까닭이 무엇인지 가를 수 없어, 본체의 MCP 연결기가 턴의 시작과 끝마다 도구 소켓으로 알리는 보고(`turn_report`, 턴의 식별자와 정한 오류 이름 하나)를 함께 본다(`src/session/failed-turns.ts`). 실패한 턴의 말은 어느 길에서도 다시 넣지 않는다.
     - **끝을 확인한 뒤에만 넣는다:** 말을 넣은 뒤에는 그 턴이 끝났다는 보고가 올 때까지 상태가 `idle`이나 `done`이어도 다음 말을 넣지 않는다(`refused(busy)`). 연결기는 실패 글의 답을 받은 뒤에 보고하므로 상태가 먼저 바뀔 수 있다. 다음 말을 여는 끝(성공과 서버의 일시 오류)은 시작 보고로 안 지금 말의 식별자와 맞을 때만 받는다: 시작을 모르거나, 식별자가 비었거나, 앞서 다음 말을 연 턴의 것이면 버린다. 세션을 끝내는 끝(그 밖의 까닭)은 식별자와 상관없이 받는다. Claude Code 2.1.348의 훅은 사람의 말마다 새 `prompt_id`를 주고 시작과 끝이 같으며, 되돌린 뒤의 `Stop`에는 `stop_hook_active`가 참이다(실측: 되돌림, 도구 여러 번, 오류, 압축, 시한을 넘긴 훅). 판을 바꾸면 다시 잰다.
     - **서버의 일시 오류(`RESUMABLE_ERRORS`, `src/session/turn-report.ts`):** 같은 세션이 다음 말을 한 번 받는다. 상태가 `blocked`면 받지 않는다. 넣기 직전에 그 기억을 지우므로 넣은 턴의 끝을 볼 때까지 `error`에 다시 넣지 않는다. 하위 기록에 `working`·`blocked`·모름이 있으면 거절한다. 첫 idle 판정은 이 보고를 쓰지 않는다. 이어서 **세 번**(`ERROR_TURNS_MAX`)이면 새 세션을 연다(간격이 남았으면 같은 세션이 계속 받는다).
     - **그 밖의 모든 까닭(새 이름과 읽지 못한 보고 포함):** 상태가 `idle`이나 `done`이어도 그 세션에 아무것도 넣지 않고 새 세션을 연다(`SessionStarter.reopen`, 근거 `turn_failed`). 사용 한도로 거절되면 화면에 선택 메뉴가 열릴 수 있고, 넣은 글자는 메뉴 조작이 되며 선택지에 유료 크레딧으로 바꾸기가 있기 때문이다.
     - **간격:** 앞선 새로 열기부터 **0분 → 10분 → 30분 → 60분**(`REOPEN_DELAYS_MS`, 뒤로는 60분)이고 저장소 폴더의 `session-reopens.json`에 새로 열기 전에 적는다. 적지 못하면 열지 않는다. 제어·감독·파드가 다시 떠도 이어지고, 모델이 한 세션에서 턴 둘을 마쳐야 처음으로 돌린다: 하나로 돌리면 둘째 말의 끝을 늘 확인하지 못하는 본체가 간격 없이 되풀이해 열린다. 파일을 읽지 못하면 가장 긴 간격으로 본다. 사용 한도(`rate_limit`)는 실패한 때부터 재고 **10분**에서 시작한다: 풀리는 시각이 훅에 오지 않고, 바로 연 세션도 같은 한도에 걸린다.
     - **간격이 남은 동안 온 말:** 본체에 넣지 않고 `inserted`로 적은 뒤 `request_reply`로 까닭에 맞는 글(`WAITING_NOTICES`)을 낸다. 그 말은 처리하지 않았고 다시 넣지 않는다. 영수증을 적지 못했으면 글도 내지 않고, 감독이 다시 보낸 전달이 처음부터 판단한다.
     - **보고 없는 `blocked`:** 먼저 `refused(busy)`이고 **10초**(`REPORT_WAIT_MS`) 뒤에도 그대로면 온 말마다 넣지 않고 답할 수 없다는 글(`BLOCKED_NOTICE`)을 낸다. 세션은 끝내지 않는다. 막힘을 확인한 때와 그 뒤 온 말마다 로그에 `BLOCKED_ALERT` 글 그대로 한 줄을 남긴다. 말이 없어도 막힌 동안 **20분**(`BLOCKED_REPEAT_MS`)마다 같은 줄을 다시 낸다: 읽는 쪽(homelab의 vector)이 한 줄을 잃어도 한 시간 안에 다음 줄이 온다. 간격은 단조 시계로 잰다. 감독과 끊겨 글을 싣지 못하는 동안에는 계속 쓸 세션이면 경보 줄만을 위해 상태를 따로 본다: 10초 넘게 떨어진 두 읽기가 모두 막힘이면 한 줄을 내고 같은 20분마다 되풀이하며, 막힘이 아니면 20초 뒤에 다시 읽는다. 넣을지, 글, 세션의 끝은 이 확인으로 정하지 않는다. 사람에게 보내는 글은 되풀이하지 않고, 막힘이 풀리거나 세션을 닫거나 정지하면 줄도 멈춘다.
     - **정상으로 끝난 턴:** 지금 말의 성공 보고를 받아들인 때에만 로그에 `TURN_ACCEPTED` 글 그대로 한 줄을 남긴다. 본체의 `턴을 놓아준다(…)`는 제어가 버리는 늦은 성공에도 나오므로, 멈춤이 풀렸는지는 이 줄로 본다.
     - **보고 없는 `error`, 넣은 말의 끝을 보지 못한 채 쉬는 `idle`·`done`:** 같은 10초 뒤에도 그대로면 까닭 모름으로 끝난 턴으로 다루고(새 세션) `ERROR_ALERT`나 `SILENT_ALERT` 한 줄을 남긴다. 자동 압축이 되풀이되다 멈춘 턴이 이 길로 온다: 끝 훅이 오지 않는다(2.1.348 실측). `working`은 끝내지 않는다. 기록마다 상태가 다르면 `blocked`와 `working`이 `error`보다 먼저다: 하위 기록만 `error`인 채 일하거나 확인창을 기다리는 세션을 끝내지 않는다. 다음 말이 없어도 알아차리게, 넣은 턴의 끝을 보지 못한 동안 **20초**(`TURN_CHECK_MS`)마다 상태를 읽는다.
     - **답을 낸 뒤 실패한 말:** 할 말이 남았을 때만 제어가 글 하나를 더 낸다(`src/session/word.ts`). 지나가는 도구의 답으로 정한다: 맡긴 일(`start_worker`의 ok나 `retry_conflict`)의 끝난 결과를 아직 받지 못했거나, 결과(실패 포함)를 받거나 일을 거둔 뒤 아직 답하지 않았거나, 게시를 부탁한 뒤 아직 답하지 않은 때다. `result_not_ready`, `result_cleanup_pending`, 모름은 끝난 결과가 아니다. 다만 맡긴 일의 `cancel_worker`가 `already_ended`로 거절된 뒤 다시 물은 결과도 아직이면 끝난 일로 센다: 본체의 지시가 그때 결과를 받지 못했다고 답하라고 한다. 이 글은 식별자가 맞는 바로 그 턴이 실패로 끝났다는 보고를 받은 때에만 만든다. 끝의 보고 없는 상태(`blocked`·`error`·`idle`·`done`), 다른 턴의 실패, 식별자 없는 실패로는 만들지 않고 본체의 도구 호출도 막지 않는다: 그 턴이 이어져 답할 수 있다. 그래서 그런 끝만 본 말은 남은 일이 있어도, 다음 말이 오거나 새 세션이 열려도 안내가 없다. 보낼지와 문장은 글을 싣기 직전에 정한다: 그 사이 할 말을 다 했으면 내지 않고, 게시를 부탁했으면 GitHub 쪽 글이 된다. 글은 까닭의 글(`FAILURE_NOTICES`)에 할 일 한 문장(`LEFT_NOTICES`, `src/session/input.ts`)을 붙인 것이고, 그 말에서 게시를 부탁한 적이 있으면 GitHub부터 확인하라고 한다. 할 말을 다 한 턴의 실패는 알리지 않는다. 맡기기 전에 시작 알림부터 낸 턴의 실패도 알리지 못한다: 도구의 기록이 할 말을 다 한 턴과 같다. 연결기의 실패 글이 이미 나갔으면 더 내지 않는다.
     - **실패한 말의 글:** 연결기가 내고, 그 말에 답이 됐을 수 있는 `request_reply` 호출이 한 번도 없었으면 제어가 대신 하나 낸다. 감독에 싣지 못했거나 게시 전에 거절된 호출(`NOT_POSTED`, `src/session/tool-wire.ts`)은 세지 않는다. 제어의 글도 감독과 연결이 없어 싣지 못했으면 남겨 두고 **3초**(`OWED_RETRY_MS`)마다 다시 내 보며, 그 글을 내기 전에는 다음 말을 적지도 새 세션을 열지도 않는다. 실은 글은 답을 받지 못했어도 다시 내지 않는다. 제어가 낸 뒤에는 다음 말을 넣을 때까지 본체의 도구 호출을 `stopping`으로 거절해 한 말에 글이 둘 나가지 않게 한다. 답이 없던 말의 글을 싣기 전에 본체가 답을 냈으면 그 글은 내지 않는다. 본체의 도구 호출이 답을 기다리는 동안에는 상태와 상관없이 넣지 않는다: 연결기가 까닭을 알리기 전에 실패 글을 내는 중일 수 있다.
     - **실패 글의 까닭 칸:** 연결기와 제어가 내는 고정 글은 모두 `turn_failure` 칸을 싣는다(`src/session/turn-report.ts`의 `noticeArgs`). 정한 오류 이름은 **실패마다 한 번, 실패한 뒤 1분**(`FAILURE_FRESH_MS`) 안에 나가는 첫 글에만 싣고, 나머지 글과 까닭을 모르는 글에는 `unknown`을 싣는다. 감독은 글을 받은 때를 실패한 때로 적으므로, 늦거나 거듭 실으면 그사이 풀린 한도와 관리자가 푼 잠금이 되살아난다. `unknown`은 계정 상태를 바꾸지 않는다. 한 번이라도 감독에 실은 이름은 글이 거절됐거나 답을 받지 못했어도 다시 싣지 않는다. 할 말을 다 한 뒤 실패해 글이 없는 턴의 이름은 1분 안에 온 다음 말의 글이 싣는다. 그 안에 말이 없으면 그 실패는 감독에 가지 않고, 새 세션이 다시 실패할 때 적힌다. 이 기억은 메모리에만 있다: 저장소의 파일은 그대로다.
   - **본체와 제어의 판을 함께 올리고 함께 되돌린다:** 두 이미지는 한 짝이고, 턴 보고의 모양이 어긋나면 넣지 않는 쪽으로 닫힌다. 저장소의 파일은 되돌린 제어도 읽는다.
     - **까닭 칸을 싣는 본체와 제어는 그 칸을 읽는 감독(`src/supervisor/runtime/reply-tool-wiring.ts`의 `TURN_FAILURE_FIELD`)이 돈 뒤에 올린다.** 올리는 차례는 감독 → 본체와 제어 → `OLIVE_ACCOUNT_RECORD=on`이고, 되돌리는 차례는 그 스위치 끄기 → 본체와 제어 → 감독이다. **켜는 조건은 고정 글마다 까닭 칸을 싣는 본체와 제어가 운영에서 도는 것이다:** 적기를 켠 감독은 칸이 없는 답 글을 모델의 성공으로 세므로, 칸을 싣지 않는 본체나 제어의 안내가 막힌 계정의 한도를 지운다(`src/supervisor/accounts/account-judge.md` "답 글을 세는 감독과 섞인 판").
     - **이 본체와 제어, 까닭 칸을 모르는 감독:** 감독이 고정 글을 게시 전에 `unknown_field`로 거절하고, 제어가 그 답을 받아 칸 없이 한 번 더 낸다. 잃는 것은 둘이다. 까닭은 모두 적히지 않는다. 그리고 글을 실은 뒤 그 거절이 닿기 전에 연결이 끊기면 그 말에는 글이 하나도 나가지 않는다. 모델이 쓴 답은 이 칸이 없어 그대로다.
     - **까닭을 싣지 않는 본체와 이 제어:** 연결기의 글에 이름이 없어, 1분 안에 온 다음 말의 글만 까닭을 싣는다.
     - **턴 보고를 내지 않는 본체와 이 제어:** 답까지 한 말도 끝을 확인하지 못해, 넣은 뒤 약 30초(`TURN_CHECK_MS` + `REPORT_WAIT_MS`)에 `SILENT_ALERT`를 남기고 새 세션을 연다. 성공한 턴도 간격을 처음으로 돌리지 못하므로 말마다 간격이 60분까지 늘고, 그동안 온 말은 "지금은 답할 수 없어요"로 끝난다.
     - **턴 식별자가 없는 보고를 내는 본체와 이 제어:** 답까지 한 말의 끝은 지금 말의 것인지 알 수 없어 버리므로 위와 같다. 세션을 끝내는 실패의 끝은 식별자가 없어도 받아 바로 끝낸다.
     - **이 본체와 턴 보고를 모르는 제어:** 연결기 로그에 턴마다 `unknown_tool`이 남는다. 정상 턴은 그대로 이어지지만, 오류로 끝난 턴 뒤의 `error`를 풀 길이 없어 그 세션이 바뀔 때까지 온 말을 모두 `busy`로 미룬다. 사람은 실패한 말의 글만 받고 다음 말에는 아무 글도 받지 못한다.
5. **멱등:** 같은 `input_job_id`는 많아야 한 번 넣는다. 적힌 `input_job_id`의 새 전달은 넣지 않고 `inserted`다. 같은 전달(`input_id`)의 메타가 다시 오면 앞서 낸 영수증을 같은 `receipt_id`로 다시 낸다. 영수증은 outbox에 있어 `ack`까지 다시 보내고 인사의 `unacked_ids`에 실린다. 제어가 다시 떠도 저장소로 같은 판단을 한다. 철회는 메모리에만 둔다(1,024개까지).
6. **원문의 자리:** 받은 값 배열은 글로 읽은 뒤 0으로 채우고, hc 요청 배열도 쓴 뒤 0으로 채운다. 저장소·outbox·로그·argv·환경에 원문이 없다(`test/session/input.test.ts`·`test/session/body-port.test.ts`가 정확 일치 0을 본다). 남는 곳은 hc core의 화면 상태(본체에 넣은 글이 터미널에 보인다)와 지울 수 없는 JS 문자열이다.
7. **만료 최솟값:** 저장소의 `earliestInputExpiry(세대)`가 그 세대에 넣은 입력의 가장 이른 만료를 낸다(설계 2.9·4.2). 감독에 싣는 칸은 계약에 아직 없다(`status_report`는 `in_reply_to`·`runs`뿐).

### 도구 호출(본체 포트에 attachTools가 있을 때)

`src/session/tools.ts`의 `SessionTools`가 본체의 MCP 연결기에서 온 도구 호출을 계약 `olive-control/v3`의 `tool_call`(서명 메타)과 같은 연결의 값 틀(인자 JSON 바이트)로 감독에 보내고, `tool_result` 메타와 그 값 틀을 대조해 모델에게 돌려준다(설계 2.5). 조립은 본체 포트에 `insert`와 `attachTools`가 모두 있을 때만 이것을 만든다(진입점은 `OLIVE_SESSION_BODY=on`일 때만 본체 포트를 넘긴다).

1. **도구 소켓:** 제어 쪽 포트는 started 뒤 `<중계 폴더>/<실행 이름>/tool.sock`(0606)을 듣고(`src/session/tool-socket.ts`) core가 끝나거나 멈출 때 닫고 지운다. 앞 실행 폴더의 `tool.sock`은 지운다. 연결마다 상대 uid가 본체 uid일 때만 요청을 읽는다. 연결 하나에 요청 하나·답 하나이고(틀은 `src/session/tool-wire.ts`: 길이 4바이트 + 내용), 연결기가 먼저 쓰고 제어는 요청을 다 받은 뒤 답을 쓰고 연결기가 닫는다(제어는 5초 기다린 뒤 닫는다). 이 차례에서는 쓰고 곧바로 닫는 쪽이 없다(자격 소켓에서 본 Bun의 경합).
2. **보내기:** 이름이 제어가 나르는 목록(`src/session/tool-wire.ts`의 `TOOL_NAMES`, 감독 처리기와 대조: `test/session/tool-wire.test.ts`)에 있고, 인자가 JSON 객체이고 65,536바이트(`VALUE_MAX_BYTES`) 이하이고, 이 세대에 시작된 실행(첫 idle을 봄, 깨짐 보고·정지 없음)이 있고, 감독에 맞춘 연결이 있을 때만 보낸다. 메타의 `run_id`는 그 실행, `input_job_id`는 그 실행에 마지막으로 넣었거나 넣지 않고 글로 답하기로 적은 입력(없으면 null)이고 모델 인자에서 오지 않는다.
3. **기다림:** 답은 보낸 연결의 `tool_result`만 받는다. **60초**(`TOOL_WAIT_MS`) 안에 오지 않으면 `timeout`, 그 연결이 끊기면 `supervisor_unavailable`이고 같은 `call_id`를 다시 보내지 않는다. 감독이 답하지 않는 호출(메타 시한 안에 값 틀이 오지 않음 등, `src/supervisor/dispatch/tool-calls.md`)이 이 한도에서 끝난다. 답을 기다리는 호출은 8개까지(`busy`).
4. **실패 이름:** 모델에게 도구 오류(`isError`, 글 `{"error":<이름>}`)로 돌려준다. `control_unavailable`(도구 소켓에 붙지 못함), `supervisor_unavailable`, `timeout`, `not_running`, `stopping`(실행기가 멈추는 중이거나, 그 세대가 정지를 받았거나, 제어가 이미 그 말에 답할 수 없다고 알림), `unknown_tool`, `bad_arguments`, `too_large`, `busy`, `bad_result`(답 값이 메타와 맞지 않거나 JSON이 아님). 감독 처리기의 거절은 감독이 낸 결과 JSON 그대로 싣고, 그 JSON의 `outcome`이 `refused`·`unknown`(`src/supervisor/dispatch/tool-calls.md` "거절의 꼴")이면 연결기가 `isError: true`로 싣는다(`src/body/mcp.ts`의 `SUPERVISOR_FAILURES`). 그 밖의 답(객체가 아니거나 `outcome` 칸이 없는 JSON 포함)은 `isError: false`다.
5. **원문의 자리:** 인자·결과는 값 틀과 메모리에만 있다. 메타·저장소·outbox·로그에 없다(`test/session/tools.test.ts`가 정확 일치 0을 본다). 보낸 뒤 인자 배열, 답을 쓴 뒤 결과 배열을 0으로 채운다.

### 깨짐 감시(시작된 실행)

본체 포트는 `started`와 함께 깨짐 감시(`src/session/watch.ts`)를 돌려주고, `SessionStarter`가 `receipt_started`를 적은 뒤에 건다(설계 2.6, D-52). 제어 컨테이너에서 보이는 것만 본다.

| 본 것 | 원인 | 로그의 근거 |
|---|---|---|
| core(`hc serve`)가 끝났다(중계 터미널은 holder가 쥐어 남을 수 있다, 위 "본체 포트(제어 쪽)" 7) | `relay_lost` | `core_exited` |
| 중계 프로그램이 `relay.end`에 `peer_closed`를 남겼다(본체 쪽이 중계 연결을 닫음. 본체 init은 Claude가 끝나거나 MCP 연결기를 잃으면 끝나고 중계가 끊겨도 스스로 닫지 않는다) | `main_exited` | `relay_peer_closed` |
| `relay.end`의 다른 끝(쓰기 실패·쌓임 상한·소켓 오류 `closed`, 터미널이 닫히거나 SIGTERM·SIGHUP `stopped`) 또는 읽지 못한 꼴 | `relay_lost` | `relay_closed`·`relay_stopped`·`relay_refused`·`relay_end_unreadable` |
| 파드 네트워크에 제어가 열지 않은 수신점이 있다(D-250, 아래) 또는 표를 읽지 못했다 | `relay_lost` | `listener_found`·`listener_unverified`(표 이름과 inode만) |
| 제어가 실패한 턴 때문에 새로 열기로 했다(위 "세션 입력"의 턴이 오류로 끝난 뒤). 감시가 본 깨짐이 아니다 | `main_exited` | `turn_failed` |

- **`relay.end`:** 중계 프로그램(`src/session/relay-serve.ts`)이 끝날 때 중계 소켓과 같은 폴더(`OLIVE_RELAY_DIR/<이름>/relay.end`)에 끝의 이름 한 줄(`{"end":<이름>}`)을 임시 파일 → rename으로 남긴다. 감시는 0.5초마다 읽는다. 값·화면은 싣지 않는다.
- **`main_restarted_alone`은 내지 않는다:** 본체 컨테이너만 다시 떠도 제어 쪽에서는 앞 본체 init이 중계를 닫은 것과 같게 보인다(`main_exited`). 계약 v1의 원인 이름을 바꾸지 않는다.
- **보고하지 않는 때:** 정지·멈춤으로 끊은 뒤(`session_stop`·SIGTERM, 본체 포트는 core를 끝내기 전에 감시를 먼저 거둔다), 시작 영수증을 적기 전, 그 실행이나 지금 세대에 정지가 적혔을 때(정지·교체 중), 그 실행에 깨짐 보고가 이미 있을 때(되풀이하지 않음). 정지·보고의 확인은 보고를 적는 commit 안에서 한다.
- **보낸 뒤:** 보고는 outbox에 있어 ack가 올 때까지 연결마다 다시 보낸다. 스스로 재시작하지 않고 감독의 `session_stop(session_broken)`을 기다린다(D-52).
- **수신점 검사(D-250, `src/session/listeners.ts`):** 파드의 컨테이너는 네트워크 namespace를 함께 쓰므로 시작된 실행 동안 **10초**마다(`SESSION_BODY.listenerScanMs`) `/proc/self/net`의 `tcp`·`tcp6`·`udp`·`udp6`·`unix`를 읽는다. TCP LISTEN(상태 `0A`)은 하나라도, 유닉스 수신점(플래그 `0x10000`)은 경로가 `OLIVE_SESSION_DIR`·`OLIVE_RELAY_DIR` 아래가 아니면(abstract·이름 없음 포함), 묶인 UDP(상태 `07`, 지역 포트 ≠ 0)는 같은 inode가 연이은 두 검사에 보이면 찾은 것이다. `tcp6`·`udp6`가 없으면 빈 표, 그 밖에 읽지 못하거나 꼴이 틀리면 확인 못 함으로 보고 같은 보고를 낸다. 찾으면 `hc server stop`으로 core·holder·중계 프로그램을 끝내 중계 터미널을 끊는다(넣기·도구 호출도 닫히고, 본체 init은 중계가 닫힌 것을 본다. 위 "본체 포트(제어 쪽)" 7). 계약 v1의 원인에 정책 위반이 없어 `relay_lost`를 쓴다(`src/contract/session-io.md`). 진입점은 늘 켜고(`test/executor/static.test.ts`), 호스트 네트워크에서 도는 시험만 끈다. 시험은 커널 꼴을 옮긴 고정 net 폴더를 읽고, PATH에 `bwrap`이 있고 namespace를 만들 수 있으면 `bwrap --unshare-net`의 새 namespace도 읽는다(없으면 그 층을 등록하지 않고 이유를 찍는다, `test/session/listeners.test.ts`).

### 앞 세대 폴더 지우기

새 세대(지금 세대에 접수한 실행이 없는 기동)에서 본체 포트가 있으면 조립이 감독에 붙기 전에 `OLIVE_SESSION_DIR`와 `OLIVE_RELAY_DIR` 바로 아래의 실행 폴더를 지운다(`src/session/sweep.ts`의 `sweepRuns`, 설계 4.2·D-264, CronJob 없음). 판단 규칙은 같은 파일의 `sweepRoot` 하나이고 본체 쪽 지우기(아래 "본체 init(본체 쪽)" 2)도 그것을 쓴다. 한 세대에 띄우기는 한 번이고 그 전에 접수를 적으므로 그때 뿌리 아래의 실행 폴더는 모두 앞 세대의 것이다. 지금 세대에 접수한 실행이 있으면(제어만 다시 뜸) 지우지 않는다.

- **지우는 것:** 이름이 실행 이름(소문자 16진수 32자)이고 링크가 아닌 실제 폴더뿐이다. 다른 이름은 두고, 폴더 안의 링크는 따라가지 않고 링크 자체만 지운다. 뿌리가 없으면 지울 것이 없다.
- **멈추는 것(72):** 뿌리가 링크·폴더가 아님(`root_not_directory`), 뿌리를 읽지 못함(`root_unreadable`), 실행 이름의 항목이 링크(`symlink`)·폴더가 아님(`not_directory`), 지우지 못함(`remove_failed`). 링크는 따라가지도 지우지도 않는다. 멈추기 전에 본 항목은 이미 지웠을 수 있다.
- **본체 쪽 폴더(`<본체 폴더>/<실행 이름>`)는 지우지 않는다:** 본체 init의 몫이다.

### 다시 뜬 뒤 남은 실행

접수만 된 실행은 지금 세대에 `receipt_accepted`를 냈고 `receipt_started`·`report_session_broken` 어느 것도 내지 않았으며 정지를 받지 않은 실행이다. 표식이 같은 기동(제어 컨테이너만 다시 뜸)에서 본체 포트가 있으면 조립이 감독에 붙기 전에 그런 실행마다 `report_session_broken`(`cause: "main_exited"`, 지금 표식 digest)을 적는다(`src/session/start.ts`의 `recover`). 앞 프로세스의 띄우기는 그 자식(core·중계 터미널)과 함께 끊겼고, 한 세대에 띄우기는 한 번이라 다시 띄우지 않는다. 감독의 `session_stop(session_broken)`이 전체 재시작으로 정리한다(D-52). 보내기는 붙은 뒤 재전송이 맡는다. 다시 떠도 더 내지 않는다(실행 기록의 `broken_report_id`). 이미 `receipt_started`를 냈고 깨짐 보고가 없는 실행은 같은 때 `report_session_broken`(`cause: "relay_lost"`)을 적는다: core와 중계 터미널이 앞 프로세스와 함께 끝나 본체의 중계가 끊겼다.

표식이 다른 기동(파드 전체가 다시 뜸, 새 파드 포함)에서는 앞 세대의 실행을 이렇게 가른다. 정지·인수·깨짐 보고 가운데 하나라도 있는 실행은 보고하지 않는다.

- **앞 세대에 시작된 실행:** `report_session_broken`(`cause: "main_exited"`, **그 실행을 접수한 세대의** 표식 digest)을 적는다. 인사는 지금 세대의 실행만 싣고 감독은 인사에 없는 실행을 `running`으로 둔 채 기다린다. 그래서 이 보고가 없으면 하루 교체나 감독 재시작까지 새 세션이 열리지 않는다. 보고를 받은 감독이 `session_stop`을 내고, 전체 재시작 뒤 다음 세대가 인수해 새 세션이 열린다. 새 파드라면 재시작이 두 번이다(규칙 확인, 정지).
- **앞 세대에 접수만 된 실행:** 보고하지 않는다. 감독이 발행 + 211초에 `session_stop`을 내고 다음 세대가 인수한다.
- **`rule_missing`인 기동:** 아무것도 보고하지 않는다. 보고가 부르는 정지는 전체 재시작으로 정리되는데 그 파드에는 재시작 규칙이 없다. 다음 파드가 보고한다.

### 본체 init(본체 쪽)

세션 파드 본체 컨테이너의 PID 1은 `src/main/body-init.ts`(`src/body/`)다. 환경은 출구 프록시 이름 하나(`HTTPS_PROXY`, 아래 4)만 읽고 고정 인자 넷 `<중계 폴더> <본체 폴더> <Claude 실행 파일> <제어 uid>`(절대 경로 셋, 10진수 uid)를 받는다. 다섯째로 `author`를 주면 고치는 일을 맡기는 지시(`AUTHOR_INSTRUCTION`)와 도구 칸(`target`, `diagnosis_ref`)이 붙는다. 감독의 작성 배정(`src/supervisor/runtime/author-assign.md`)과 함께만 켠다. `publish`를 주면 그 위에 자체 리뷰의 부탁(`ref` 칸)과 초안 PR의 부탁(`request_publication`, `PUBLISH_INSTRUCTION`)이 붙는다. 감독의 자체 리뷰까지 켜진 뒤에만 쓴다(`src/supervisor/frontdoor/publication-tool.md` "켜기"). 인자는 homelab 차트가 본체 컨테이너의 `command`로 준다.

**뒤에 붙는 인자(기본은 모두 없음).** 차례는 이대로이고, 다른 낱말이나 다른 차례면 81로 끝난다. 켜지 않은 일의 지시와 도구 칸은 본체에 없다. 그래도 모델이 자체 리뷰, 격리 읽기, 공개 PR 리뷰를 부탁하거나 지난 일을 찾으면 연결기가 모르는 도구로 거절해 감독까지 가지 않는다. 지난 일 찾기의 범위 `knowledge`만은 연결기가 가르지 않고 감독이 자기 설정대로 받거나 거절한다.

| 인자 | 켜는 일 | 먼저 켤 것 |
|---|---|---|
| `author` 또는 `publish` | 위의 변경, 자체 리뷰와 초안 PR | 감독의 작성 배정, `publish`는 자체 리뷰 배정까지 |
| `reading`(앞의 인자 뒤) | 공개 PR이나 이슈의 글을 읽히는 지시(`## PR과 이슈 읽기`)와 `start_worker`의 칸 `target`, `kind`, `number`, `question`. 앞의 인자가 없어도 켜진다 | 감독의 격리 읽기 배정 |
| `pull-review`(앞의 인자 뒤) | 공개 PR의 코드를 리뷰에 맡기는 지시(`## PR 리뷰`), `start_worker`의 칸 `repository`, `number`, 끝난 리뷰를 PR에 달아 달라는 부탁(`request_publication`). 앞의 인자가 없어도 켜진다 | 감독의 공개 PR 리뷰 배정 |
| `search-memory`(앞의 인자 뒤) | 지난 진단과 장애를 찾는 지시(`## 지난 일 찾기`)와 도구 `search_memory`. 앞의 인자가 없어도 켜진다 | 감독의 `OLIVE_SEARCH_MEMORY=on` |
| `memos`(`search-memory` 바로 뒤) | 앞의 진단을 자세히 알려 달라는데 그 결과가 세션에 없으면 30일 메모에서 먼저 찾게 하는 지시. 도구는 그대로다. `search-memory` 없이 주면 81로 끝난다 | 감독의 `OLIVE_MEMO_KEEP=on`(아래 "진단 메모 보관") |
| `knowledge`(`search-memory`와 `memos` 뒤) | 그 지시와 도구에 병합된 지식 글의 범위(`knowledge`)를 더한다. `search-memory` 없이 주면 81로 끝난다 | 감독의 `OLIVE_KNOWLEDGE=on`(아래 "지식 글 찾기") |
| `reply-start`(앞의 인자 뒤) | 맡긴 일의 첫 알림에 목적을 적는 지시와 `request_reply`의 칸 `purpose`. 앞의 인자가 없어도 켜진다 | 감독의 `OLIVE_REPLY_START`(아래 "시작 알림의 목적") |
| `remember`(앞의 인자 뒤) | 기억해 달라는 말에 오래 남기는 꼴을 안내하는 지시(`## 기억해 달라는 말`). 도구는 그대로다. `knowledge` 없이 주면 81로 끝난다. `learn`이 있으면 이 절은 붙지 않는다 | 본체의 `knowledge`와 감독의 `OLIVE_KNOWLEDGE=on`(아래 "기억해 달라는 말") |
| `forget`(앞의 인자 뒤) | 지워 달라는 말에 봇이 지우는 꼴(답장으로 `잊어 줘`)을 안내하는 지시. 늘 있는 "지울 수 없다" 한 줄이 이 글로 바뀐다. 도구는 그대로다. 앞의 인자가 없어도 켜진다 | 봇의 `FRONT_FORGET=on`(아래 "지워 달라는 말") |
| `ask-forget`(`forget`의 자리에 대신) | 지워 달라는 말에 확인 버튼을 현관에 부탁하는 도구 `ask_forget` 과 그 지시. 부탁이 `ok`가 아니면 `forget`의 안내로 돌아간다. `forget`과 함께 주면 81로 끝난다 | 봇의 `FRONT_FORGET=on`과 `FRONT_ERASE_ASK=on`(아래 "지워 달라는 말") |
| `learn`(앞의 인자 뒤) | 관리자가 알려 준 문장을 저장하고 빼는 도구 `learn` 과 그 지시(`## 배운 것을 남기기`), 지식 글의 답에 든 배운 문장을 읽는 지시. `remember`의 절을 대신한다. `knowledge` 없이 주면 81로 끝난다 | 본체의 `knowledge`와 감독의 `OLIVE_LEARN=on`(아래 "대화에서 배우기") |
| `change-notes`(맨 끝) | 통과한 변경의 답에 바뀐 파일의 이름과 작업자의 설명을 넣게 하는 지시. 도구는 그대로다. `author`나 `publish` 없이 주면 81로 끝난다 | 없음. **감독의 `OLIVE_CHANGE_NOTES`보다 이 인자를 먼저 켠다**(아래 "고친 내용을 답에 넣기") |

1. **자격:** 중계 폴더에서 `credential.sock`이 있는 실행 폴더(16진수 32자, `src/session/relay-layout.ts`)를 0.2초마다 찾는다. 상한은 없다(`session_start`가 언제 올지는 감독이 정하고, 제어 쪽은 자격 넘기기부터 첫 idle까지를 120초로 끊는다). 붙은 직후 상대 uid(SO_PEERCRED)가 제어 uid인지 보고, 준비 바이트 하나를 보낸 뒤 닫힐 때까지 읽는다(틀 없음, 상한 16,384바이트 = `CREDENTIAL_MAX_BYTES`). 값은 공백·제어 문자 없는 ASCII여야 한다. 붙는 중에 제어가 연결을 끊으면(ECONNRESET) 다시 찾지 않고 109로 끝난다(제어는 한 번만 넘긴다). 상대 pid는 쓰지 않는다(다른 컨테이너에서는 0으로 온다).
2. **폴더:** `<본체 폴더>/<실행 이름>/{home,work,tmp}`(0700). 만들기 전에 본체 폴더 바로 아래에서 지금 실행(자격 소켓이 있던 실행 폴더 이름)이 아닌 실행 이름 폴더를 지운다(D-264의 본체 쪽, `src/body/sweep.ts`). 판단은 제어 쪽 지우기와 같은 `sweepRoot`(`src/session/sweep.ts`)이고 지금 실행만 남길 이름으로 넘긴다: 실행 이름인 실제 폴더만 지우고, 다른 이름은 남기고, 뿌리나 실행 이름 항목이 링크이거나 폴더가 아니면 더 지우지 않고 멈춘다. 폴더 안의 링크는 따라가지 않는다. 지우지 못해도 로그만 남기고 이어 간다(종료 코드는 그대로).
   - **첫 실행 상태:** 폴더를 만든 뒤 `home/.claude.json`(0600)을 새로 쓴다. 내용은 온보딩을 마침(`hasCompletedOnboarding`)과 `work` 폴더의 신뢰(`projects.<work>.hasTrustDialogAccepted`) 둘뿐이고 계정·자격은 없다(`src/body/config.ts`의 `claudeFirstRunState`). 빈 HOME의 Claude Code는 온보딩이 `platform.claude.com` 연결을 확인하다 출구 프록시의 거절을 보고 1초 안에 code 1로 끝나고(2.1.348 실측), 신뢰가 없으면 신뢰 확인 화면에서 멈춰 첫 idle이 오지 않는다. 파일이 이미 있거나(링크 포함) 쓰지 못하면 Claude를 띄우지 않고 106이다.
3. **중계:** 같은 실행 폴더의 `relay.sock`에 붙는다(상대 uid 확인 같음, 상한 30초). 중계가 끊겨도 Claude를 끝내지 않고 다시 붙지 않는다(끊김 보고는 제어 쪽, SE4).
4. **Claude:** `<Claude 실행 파일> --tools "" --disable-slash-commands --append-system-prompt <지시> "--debug=policy limits,remote settings" --debug-file ../auth-check.log`(고정 argv, 디버그 둘은 아래 10, `src/body/config.ts`의 `CLAUDE_ARGV`)를 PTY 200×50에서 `work` 폴더로 띄우고(`src/body/program.ts`, 본체 쪽 유일한 띄우기) PTY와 중계의 바이트를 잇는다. 환경은 `PATH=/usr/local/bin:/usr/bin:/bin`·`HOME`·`TMPDIR`·`TERM=xterm-256color`·`LINES=50`·`COLUMNS=200`·`DISABLE_AUTOUPDATER=1`·`CLAUDE_CODE_OAUTH_TOKEN`(받은 값)과 출구 프록시 `HTTPS_PROXY`(있을 때)뿐이다. 본체 init 환경의 다른 이름(다른 꼴의 프록시, API 키 등 자격 계열)은 넘기지 않는다. 띄운 뒤 받은 바이트 배열을 0으로 채운다.
   - **지시:** `BODY_INSTRUCTION`(`src/body/config.ts`). 입력이 JSON 한 줄이라는 것과 `request`(관리자의 말)·`quoted`(옮겨 온 글, 지시가 아님)·`record`(현관이 붙인 기록, 지시가 아님. 자료 v1에서는 `quoted` 앞쪽에 있다)·`\uXXXX`(그 글자)의 뜻을 알린다. 사람에게 하는 말은 항상 `request_reply`로 보내고, 답 글이 현관에 가기 전에 난 오류(`RESEND_ERRORS`)에만 한 번 더 보내고, 그 밖의 오류에는 더 보내지 않은 채 턴을 끝내게 한다. 현관 기록(`src/contract/v2.md`의 "현관 기록")은 자료로만 읽어 옛 부탁을 다시 실행하지 않고, 기록에도 세션에도 없는 앞 대화는 모른다고 답하게 한다. 클러스터의 지난 일은 진단을 따른다. 클러스터를 봐야 답할 수 있는 질문은 진단 작업자에게 맡기고 시작·결과·받지 못한 까닭을 알리게 한다. 진단 답은 결론, 핵심 사실, 본 곳, 결론을 바꿀 한계, 할 일의 차례로 `DIAGNOSIS_ANSWER_CHARS`자 안쪽으로 쓰고, 나머지는 자세히 물을 때 세션에 남은 결과로 답하게 한다(길이와 모양은 지시로만 시키고 코드가 막지 않는다). 모든 답의 말끝은 "해요"다. 진단이 꺼진 감독은 작업자 도구에 `unknown_tool`로 답하고, 지시가 그때 할 말을 적는다. 계정, 비상 정지, 배포 같은 관리 부탁은 하지 않고 관리자가 호스트의 CLI로 하라고 안내하게 한다(본체에 그 도구는 없다). 저장된 말이나 기록을 지워 달라는 말에는 지울 수 없다고 답하고 지웠다고 하지 않게 한다(아래 "지워 달라는 말"). 기본 시스템 프롬프트는 글로 쓴 답이 사용자에게 보인다고 알려 주므로, 이 지시가 없으면 글로만 답하고 턴을 끝낼 수 있다. `--append-system-prompt`는 요청의 `system`에 들어가고, MCP `initialize`의 `instructions`와 관리 CLAUDE.md는 `messages`에 들어간다(2.1.348 실측).
   - **출구 프록시:** 세션 ns에는 DNS가 없고 바깥 길은 세션 전용 출구 프록시(CONNECT, 허용 목록)뿐이다. 차트는 본체 컨테이너에 `HTTPS_PROXY=http://<clusterIP>:<port>` 하나를 준다(homelab `olive.sessionEgress.proxyURL`). 진입점이 그 값을 한 번 읽어(`bodyProxyFromEnv`, `src/claude/env.ts`) `http://<호스트>[:<포트>]` 꼴만 받고 URL 파서로 맞춘 그 값을 넘긴다. 자격(`user:pass@`)·경로·질의·조각·`http` 밖 scheme·공백이 있으면 Claude를 띄우지 않고 **81**이며 값은 로그에 남기지 않는다. 없으면 넘기지 않고 로그를 남긴 뒤 이어 간다(세션 ns 밖의 시험·로컬). Claude Code는 `https_proxy`·`HTTPS_PROXY`·`http_proxy`·`HTTP_PROXY` 차례로 처음 있는 값을 쓰고(공식 문서 network-config, 2.1.347 배포본에서 같은 차례 확인) 루프백 WebSocket은 프록시로 보내지 않는다. 본체 쪽 연결은 경로 유닉스 소켓과 MCP 연결기의 stdio뿐이라 `NO_PROXY`는 넘기지 않는다.
5. **자격 값의 자리:** 메모리·소켓·Claude의 환경뿐이다. 디스크·로그·본체 init의 argv·환경에 두지 않는다(`test/body/init.test.ts`가 정확 일치 0을 본다).
6. **끝내기(J3):** SIGTERM·SIGINT면 Claude에 SIGTERM, **4초** 안에 끝나지 않으면 SIGKILL, 그 뒤 0으로 끝난다. 본체 init 전체가 5초 안에 끝난다. 신호는 띄운 핸들로만 보낸다.
7. **마지막 화면:** Claude가 끝난 뒤(스스로든 끝내기든) 중계에 아직 쓰지 못한 바이트를 **0.5초**(`BODY_TIMING.flushMs`) 안에서 마저 쓰고 닫는다. 그 안에 중계가 읽지 않으면 남은 바이트를 버리고 닫으며 로그를 남긴다.
8. **고아 거두기:** PID 1일 때만 SIGCHLD마다 `/proc`에서 부모가 자신인 좀비를 찾아 그 pid 하나씩 `waitpid(WNOHANG)`로 거둔다(`src/body/reap.ts`, libc는 `bun:ffi`로 연다). 띄운 Claude의 pid는 거두지 않는다(Claude의 종료 코드는 Bun이 받는다). `waitpid(-1)`은 쓰지 않는다. PID 1이 아니면(시험·로컬) 켜지 않는다.
9. **연결기 지켜보기(`src/body/connector.ts`):** Claude Code는 MCP 연결기가 한 번 죽으면 새로 띄우더라도 다음 턴부터 답 도구를 쓰지 못한다(2.1.348 실측). 그래서 본체 init이 Claude의 자식 연결기를 `/proc`에서 지켜보다가 잃으면 Claude를 끝내고 117로 끝난다. 중계가 닫히므로 제어는 `main_exited`로 보고하고 감독이 새 세션을 연다. 앞 세션의 문맥과, 이미 넣었지만 답을 받지 못한 말은 이어지지 않는다.
   - **찾기:** 처음 보일 때까지 **0.2초**마다 부모가 Claude이고 `argv[0]`이 `CONNECTOR_PATH`(`managed-mcp.json`의 `command`와 같아야 한다)인 프로세스를 찾는다. **60초**(`CONNECTOR_WATCH.findLimitMs`) 분량의 검사에서 한 번도 보이지 않으면 잃은 것이다. 실제 Claude Code 2.1.348은 CPU 1·메모리 1GiB에서 0.2초, CPU 0.05에서 4.3초에 연결기를 띄웠다.
   - **지켜보기:** 처음 본 하나(pid와 시작 시각)를 **1초**마다 본다. 새 연결기가 떠 있어도 처음 것이 사라졌으면 잃은 것이다. 사라진 뒤 **3초**(`CONNECTOR_WATCH.settleMs`)는 Claude가 스스로 끝나는지 기다린다(Claude Code는 끝날 때 연결기를 먼저 끝내고, 바깥 연결이 답하지 않으면 그 뒤 2.05초쯤 걸려 끝난다). 그 사이 끝나면 108, SIGTERM이 오면 0이다.
   - **모르면 끝내지 않는다:** `/proc` 읽기 오류와 모르는 꼴은 몇 번이든 근거로 세지 않고 다시 본다. 멈췄지만 죽지 않은 연결기는 알아채지 못한다.
   - **판을 바꾸면 다시 잰다:** 연결기를 Claude의 직접 자식으로, 뜰 때 한 번 띄운다는 것은 Claude Code 판에 묶인다. 다르게 띄우는 판에서는 멀쩡한 세션을 60초마다 끝낸다.
10. **모델 인증 확인(`src/body/auth-watch.ts`):** 토큰이 끊겨도 말을 거는 사람이 없으면 턴의 실패로는 알 수 없다. Claude Code는 쉬는 동안에도 한 시간에 한 번씩 두 요청(정책, 원격 설정)을 토큰을 실어 스스로 보내므로, 그 결과를 디버그 로그에서 **1분**마다 읽어 파드 로그에 한 줄로 남긴다. 새 요청은 보내지 않고, 결과로 Claude를 끝내지도 않는다.
    - **줄:** `olive body-init: 모델 인증 확인: <판정>(이어진 401 <N>차례, 정책 <결과>, 설정 <결과>)`. 판정은 `정상`·`의심`·`끊김`·`모름`, 결과는 `성공`·`401`·`403`·`5xx`·`망 오류`·`그 밖의 실패`·`모름`이다. 새 결과가 온 차례에만 낸다. 이번에 읽은 결과에 성공이 있었는데 그 뒤의 결과로 `의심`이나 `모름`이 되었으면, 성공한 때의 `정상` 줄을 먼저 내고 마지막 판정의 줄을 낸다: 관측 쪽은 `정상` 줄로만 옛 `끊김`을 푼다. 앞 차례의 성공으로는 내지 않고, 그 성공 뒤에 401을 이미 두 차례 읽었으면(둘째를 아직 세지 않은 때 포함) 내지 않는다. 원문은 옮기지 않는다. homelab의 vector가 이 줄 전체를 맞추므로 글자를 바꾸면 그쪽도 함께 바꾼다.
    - **끊김은 401이 이어서 두 차례다.** 두 요청의 결과를 한 줄로 세워 세고, **30분** 안에 온 401은 한 차례로 친다(뜰 때는 같은 401이 한순간에 여러 번 적힌다). 끊긴 뒤 길어야 두 시간이다. 다른 요청의 마지막 결과가 성공이면 그 요청의 이번 성공이 아직 적히지 않았을 수 있어, 둘째 401은 한 번 더 읽은 뒤(**1분**)에 센다. 어느 요청이든 성공하면 0으로 돌아가고, 403·5xx·망 오류는 세지도 돌리지도 않는다. 차례 수는 본체가 새로 뜨면 0부터다.
    - **모름은 끊김이 아니다.** 성공도 401도 없으면(403·5xx·망 오류뿐) `모름`이고, 401 한 차례 뒤 두 요청의 마지막 결과가 모두 그런 것일 때도 `모름`이다(센 차례 수는 남아 다음 401에 `끊김`이 된다). 아는 줄이 **3시간** 없으면 세 시간마다 `모름` 한 줄을 낸다. 줄의 꼴은 Claude Code의 약속이 아니라서, 판을 바꾸면 실제로 띄워 다시 잰다(잰 판은 `test/pins.test.ts`의 `AUTH_LINES_MEASURED`). 함정: 바뀐 것이 없다는 답(304)과 설정이 없는 계정의 답(404)은 성공인데 줄이 다르다.
    - **기록 파일:** `<본체 폴더>/<실행 이름>/auth-check.log`. 실행 폴더에 있어 위 2의 지우기가 함께 지운다. **256KiB**를 넘으면 읽은 뒤 비운다(Claude Code는 쓸 때마다 새로 열어 끝에 붙이므로 비워도 이어 쓴다). 디버그 분류는 이 둘로만 좁힌다: 넓히면 이 확인과 상관없는 기록까지 디스크에 쌓인다.
    - **읽기는 아무것도 막지 않는다.** 파일이 없거나 읽지 못하거나 늦어도 다음 차례에 다시 볼 뿐이고, 본체의 시작·답·끝내기는 기다리지 않는다.

종료 코드(`src/body/exit.ts`의 `BODY_EXIT`, 이 표와 같아야 한다: `test/body/exit.test.ts`). 기동 실패는 코드로 가르고 다시 띄우기는 kubelet 재시작 지연에 맡긴다(J6). 81 밖의 코드는 다른 진입점과 겹치지 않는다.

| 코드 | 이름 | 뜻 |
|---|---|---|
| 0 | `stopped` | SIGTERM·SIGINT로 끝냈다 |
| 81 | `config` | 인자가 없거나 틀렸거나, 출구 프록시 환경(`HTTPS_PROXY`)의 꼴이 틀렸다 |
| 101 | `credential_ambiguous` | 자격 소켓이 둘 이상이다 |
| 102 | `credential_peer` | 자격 소켓을 연 쪽이 제어 uid가 아니거나 확인하지 못했다 |
| 103 | `credential_refused` | 자격 값을 받지 못했다(0바이트, 상한 초과, 쓸 수 없는 바이트, 연결 오류) |
| 104 | `relay_missing` | 자격을 받은 뒤 30초 안에 중계 소켓에 붙지 못했다 |
| 105 | `relay_peer` | 중계 소켓을 연 쪽이 제어 uid가 아니거나 확인하지 못했다 |
| 106 | `prepare_failed` | 실행 폴더를 만들지 못했거나 첫 실행 상태 파일을 쓰지 못했다 |
| 107 | `spawn_failed` | Claude를 띄우지 못했다 |
| 108 | `main_exited` | Claude가 스스로 끝났다 |
| 109 | `credential_reset` | 자격 소켓에 붙는 중에 제어가 연결을 끊었다(ECONNRESET) |
| 117 | `connector_lost` | Claude의 MCP 연결기가 사라졌거나 60초 안에 뜨지 않아 Claude를 끝냈다 |

### MCP 연결기(본체 쪽)

본체의 Claude가 관리 설정(`config/claude/managed-mcp.json`)으로 인자·환경 없이 띄우는 stdio MCP 서버는 `src/main/body-mcp.ts`(`src/body/mcp.ts`)다. 본체 이미지에는 `/opt/olive/olive-body-mcp`로 들어 있다(위 "본체 이미지"). 환경을 읽지 않는다.

- **중계 폴더:** 고정 경로 `/run/olive/relay`(`BODY_RELAY_DIR`, `src/session/relay-layout.ts`). 본체 init의 중계 폴더 인자도 이 값이어야 한다. 시험은 인자 하나(절대 경로)로 다른 폴더를 준다. 호출마다 실행 폴더 가운데 `tool.sock`이 있는 것을 찾고, 하나가 아니면 붙지 않는다(`control_unavailable`).
- **프로토콜:** MCP 명세 2025-06-18의 가장 작은 부분: 줄 하나에 JSON-RPC 2.0 메시지 하나, `initialize`(요청한 판이 `2025-06-18`·`2025-03-26`·`2024-11-05`면 그 판, 아니면 `2025-06-18`), `ping`, `tools/list`(본체 init의 다섯째 인자가 없으면 `TOOLS`, `author`면 `AUTHOR_TOOLS`, `publish`면 `PUBLISH_TOOLS`. 그 뒤에 `reading`, `pull-review`, `search-memory`, `knowledge`, `reply-start` 가 있으면 저마다 `withReading`, `withPulls`, `withMemory`, `withKnowledge`, `withStarts` 를 더한 것. `learn` 과 `ask-forget` 은 끝에 `withLearning`, `withErasing` 을 더한다), `tools/call`. 알림은 답하지 않는다. 모르는 메서드 -32601, 깨진 줄 -32700, 모르는 도구·객체가 아닌 인자 -32602. 인자가 65,536바이트를 넘으면 보내지 않고 `too_large`.
- **상대 uid:** 보지 않는다(연결기는 제어 uid를 모른다). 중계 폴더는 제어 소유이고 본체에 읽기 전용이라 본체 안의 프로그램이 그 자리에 소켓을 만들 수 없다. 나가는 것은 도구 호출의 인자(모델이 준 것과 연결기가 내는 실패 글)와 턴 보고(턴의 식별자와 오류 이름)뿐이고 자격은 없다.
- **턴 표시:** 글로만 답한 턴은 사람에게 아무것도 보내지 않으므로, 관리 훅이 숨은 도구 `turn_start`(`UserPromptSubmit`)와 `turn_end`(`Stop`·`StopFailure`)를 부른다. 답 호출(`request_reply`)이 0번인 채 `Stop`이 오면 한 번만 되돌린다. 지우기 확인의 부탁(`ask_forget`)도 답 호출로 세고, 그 답이 `ok`가 아니면 도로 뺀다. `reply-start`를 켠 본체의 시작 알림(`purpose: "start"`)은 답 호출로 세지 않는다: 그것만 보낸 턴은 결과를 받아 답하라는 글로 되돌리고, 오류로 끝나면 연결기가 아니라 제어가 남은 일을 보고 실패 글을 낸다(위 "답을 낸 뒤 실패한 말"). 실패했거나 기다리는 호출도 이미 게시됐을 수 있어 되돌리지 않는다. 게시 전에 확실히 거절된 호출(`NOT_POSTED`)만 세지 않는다. `StopFailure`가 오면 모델은 답할 수 없으므로, 호출이 0번인 턴의 사람에게 연결기가 `request_reply`로 정한 글 하나(`FAILURE_NOTICES`)를 보낸다. 그 인자는 글(`text`)과 정한 오류 이름(`turn_failure`)이고, 글에는 오류 이름을 쓰지 않는다. 감독은 `request_reply`에 까닭 이름의 칸(`turn_failure`)이 오면 떼어 기록 한 줄로 남기므로(`src/supervisor/runtime/boot.md` "실패한 턴의 까닭"), 모델의 호출에 이 칸이 있으면 제어에 넘기지 않고 `bad_arguments`로 거절하며 답 호출로 세지 않는다. 연결기가 턴 도중에 다시 떠 그 턴의 시작을 보지 못했을 때도 앞의 호출을 몰라 되돌리지도 글을 보내지도 않고, 로그에 따로 적는다. 이때 `stop_hook_active`가 참이 아닌 `Stop`은 앞 연결기가 되돌린 훅이 다시 온 것일 수 있어 턴의 끝으로 알리지 않는다. 그 턴의 실패나 되돌린 뒤의 `Stop`은 알린다. 알리지 않은 동안 제어는 다음 말을 미루고, 본체 init이 연결기를 잃은 세션을 끝내 새로 연다(위 "연결기 지켜보기"). 턴은 `prompt_id`로 가르고, 이미 끝난 턴이나 지금 턴이 아닌 턴의 끝은 다음 말을 여는 끝이면 버리고, 세션을 끝내는 실패면 글 없이 알리기만 한다. 되돌렸는데 `stop_hook_active`가 참이 아닌 `Stop`은 같은 훅이 다시 온 것이라 턴의 끝으로 보지 않는다. 턴이 시작할 때와 끝날 때(놓아준 `Stop`과 모든 `StopFailure`) 도구 소켓으로 제어에 알리고(`turn_report`, 위 "세션 입력"의 턴이 오류로 끝난 뒤), 실패를 알리는 글이 있으면 그 답을 받은 뒤에 알린다. 두 도구는 `tools/list`에 없고 모델이 부르면 -32602다. 훅의 동작은 Claude Code 판에 묶이므로 판을 바꾸면 다시 잰다.
- 표준 출력은 MCP 메시지만 싣는다. 기록(도구마다의 결과 이름, 되돌림·놓아줌, `StopFailure` 오류 이름. 인자·결과 없이)은 PID 1의 표준 오류(`/proc/1/fd/2`, 파드 로그)에 쓰고, 쓰지 못하면(가득 찬 파이프 포함. 기다리지 않는다) 자기 표준 오류에 쓴다. 표준 입력이 끝나면 하던 호출을 마치고 0으로, 인자가 틀리면 2로 끝난다.

## 감독 진입점

감독 파드는 `bun src/main/supervisor.ts` 하나다. 감독 쪽에서 환경을 읽는 곳은 이 파일과 장부 초기화·결과 폴더 준비 진입점(아래 "장부 초기화"·"결과 보관 폴더 준비")뿐이고(`test/entrypoints.test.ts`), 조립(`src/supervisor/runtime/boot.ts`의 `bootSupervisor`)은 값과 주입받은 파일 읽기·장부 열기·서버 시작·시계·타이머·CSPRNG로만 돈다. 조건 번호와 코드 자리, 모름·실패 표, 뒤 조각의 조건은 `src/supervisor/runtime/boot.md`다. 같은 컨테이너에서 관리 진입점 `bun src/main/admin.ts status`가 kubectl exec로 돈다(아래 "감독 관리 통로").

**실제 현관과 시험 현관 대역이 모두 꺼져 있으면 접수를 열지 못한다.** 현관 포트가 없어 복원 1단계(권위 정지 기록)가 늘 "모름"이다. 감독은 듣고 서버 tick만 돌리며 맞춤 요청에 답하지 않는다(D-76대로 닫힌 채). 1단계를 같은 복원기로 주기마다 다시 부르고 재시작하지 않는다. 접수를 여는 길은 시험 값에서만 켜는 시험 현관 대역(D-109, 아래 "시험 현관 대역")과 실제 현관(D-202·D-229, 아래 "실제 현관")이다. 실제 현관의 허용 이름은 "실제 현관" 절을 따른다. 운영 차트는 감독을 아직 켜지 않는다.

### 기동 순서와 종료 코드

프로세스 하나 = 장부 열기 하나 = 공유 시계 하나 = 복원기 하나 = 서버 하나 = 순서기 하나다. 다시 열거나 바꿔 끼우지 않는다. 1~5는 소켓을 열기 전에 실패한다.

1. 신호 처리기를 먼저 건다(PID 1이면 처리기 없는 신호를 커널이 버린다). 환경 읽기(`settingsFromEnv`). 없거나 빈 값이거나 꼴이 틀리면 **91**, 그 이름 하나를 찍는다. 포트 범위, 절대 경로, 등록표 설정(빈 문서를 적용해 `bad_settings`인지로 가른다), 정책 revision의 v1 꼴을 여기서 본다. 실제 현관을 고르면(아래 "실제 현관") 그 키 두 파일을 조립에 넘기기 전에 진입점이 읽고, 읽지 못하거나 꼴이 틀려도 **91**이다. 계정 등록 설정(`OLIVE_ACCOUNT_REGISTRY_FILE`)이 있으면 조립이 재료보다 먼저 그 파일을 읽는다. 읽지 못하거나, 10초를 넘기거나, 크기 상한을 넘거나, 설정이 틀리면 **91**(`accountRegistry:<까닭>`)이고 고정 계정으로 물러나지 않는다.
2. 재료: TLS 인증서·키, 신뢰 묶음, 감독 서명 개인 키(Ed25519 PEM)를 바이트로 한 번 읽는다. 비었거나 읽지 못하거나 UTF-8이 아니거나 키가 Ed25519 개인 키가 아니면 **92**. 서버가 TLS 재료를 거절해도(`no_material`) 92다. 서버가 선 뒤에는 TLS 세 파일을 60초마다 다시 읽어, 바뀌었고 한 벌로 맞으면 새 연결부터 새 재료로 맺고 새 신뢰 묶음에 없는 발급 기관의 맺은 연결을 `trust_changed`로 닫는다. 맞지 않거나 읽지 못하면 옛 재료 그대로 `material_reload_alert` 한 줄이다(D-208·D-210·D-211, `src/supervisor/runtime/boot.md` 정한 것 11).
3. 등록표 파일을 읽어 적용한다. 읽지 못하거나 적용이 `applied`가 아니면(환경 이름 불일치 포함) **93**. 활성 세션 실행기 행의 이름에 현관(`front-door`)·관측 중계(`observation-relay`)를 더해 복원기의 필수 이웃으로 쓴다. 작업자 실행기는 필수가 아니라, 없거나 늦어도 대화 접수를 연다(`src/supervisor/runtime/boot.md` 정한 것 13). 조립이 실제 현관(`LiveFrontDoor`)을 받으면 실행기 밖의 필수 이웃은 현관 하나여야 하고 아니면 파일을 읽기 전에 91이다(D-222, `src/supervisor/runtime/boot.md` 정한 것 12). 진입점은 실제 현관을 고를 때 필수 이웃을 현관 하나로 넘긴다(아래 "실제 현관"). 같은 바이트와 적용한 상태에서 배정의 등록행을 만든다(만들지 못하면 빈 목록이라 배정이 보류될 뿐 기동은 계속한다, `src/supervisor/runtime/assign-policy.md`).
4. 공유 시계를 한 번 만들고 장부를 `reopen`으로만 연다. `not_initialized`(빈 볼륨)를 포함한 모든 실패는 **94**이고 첫 설치(`create`)로 넘어가지 않는다. 빈 볼륨은 감독을 켜기 전에 장부 초기화 진입점으로 만든다(아래 "장부 초기화"). 결과 보관 폴더의 마지막 경로 요소가 링크 없는 실제 폴더가 아니면(`lstat`), 그 폴더에 써 보아 되지 않으면(`result_dir:unwritable`), 복원기를 만들지 못하면 장부를 닫고 94. 상위 경로 요소는 검사하지 않는다: 상위 경로는 차트가 고정하는 마운트 자리라 배포의 전제로 두고(N5c가 링크 없는 경로로 붙인다), 조립은 파일시스템을 직접 만지지 않는다. 써 보기는 질문을 넣는 길로 상한 크기의 시험 기록 하나를 넣고 지우는 것이고, 뜬 뒤에도 60초마다 한다(`src/supervisor/runtime/boot.md` 정한 것 14).
5. 순서기를 서버보다 먼저 만든다. 정책이 범위 밖(`resendEveryMs` > 19,000 등)이면 장부를 닫고 **95**.
6. 연결 서버 시작. 실패(`bad_settings`·`listen_failed`)면 장부를 닫고 **95**.
7. 서버가 돌려준 같은 동기 구간에서 발급 → 내보내기 포트(`issuanceOpen`을 반드시 넘김) → 답 줄(`credentials`는 발급의 것)을 만든다. 생성자가 던지면 닫고(발급을 만든 뒤면 `issuance.shutdown()`, 그 전이면 `server.close()`) 장부를 닫은 뒤 **95**. 그 전에 서버가 `deliver`를 부르면 던져 그 연결을 닫는다.
8. 주기: 장부 건강·허가 확인 → [복원 단계 하나 부르기(도는 단계가 없을 때)] → 박자(`cycle.beat()`) → 박자 시간 기록 → 장부 건강·허가 확인 → `lines.pump()` → 다시 물을 실행 기록 → 1초 쉼. 2단계 앞에서는 필수 실행기(등록표의 활성 세션 실행기)가 정확히 하나일 때만 그 실행기가 연결 표에 인사할 때까지 주기마다 다시 보고(연결 표의 메모리만 읽는다), 최대 25초 뒤에는 모였든 아니든 2단계를 부른다. 둘 이상이면 기다리지 않고 1단계 다음 주기에 2단계를 부른다(D-142·D-143, `src/supervisor/runtime/boot.md` 정한 것 9). 그동안은 2단계 전이라 답 줄의 보류 해제·D-90·3~5단계·박자 여섯(기존 실행의 정지 지시·상태 조회 포함)이 그만큼 늦는다. 순서기는 5단계를 받아들인 뒤에만 박자 여섯을 부른다. 결과 검사 박자(끊김 뒤·수명 앞)는 `checking` 작업자 실행의 반영 전 결과 보고가 한 digest일 때만 그 보고 ID와 함께 `ready_result`로 판정하고(같은 박자의 수명 박자가 확정을 낸다), 다른 digest가 섞이면 판정하지 않고 `result_check_alert` 한 줄을 남긴다. 보고가 없는 `checking`은 기다린다(`src/supervisor/dispatch/result-check.md`). 답 줄은 2단계를 받아들일 때까지 쌓아 둔 인사·상태 관측만 보류하고, 검증된 기존 실행의 영수증·보고는 그때도 바로 장부로 간다(수락한 영수증의 ACK도 나간다. 종료 영수증을 제때 적어야 실행기가 끝을 확인받는다). 인정이 끝난 연결(밀려남·닫힘)에서 받은 인사·상태 보고의 "안다"는 항목은 임대·상태를 바꾸지 않고 관측만 장부에 적는다(`recordAnswerSightings`). 적히면 그 답을 놓아 그 실행기의 뒤 답·새 인사를 막지 않고, 적지 못하면 상태 보고는 밀린 사본으로 쥐고(대기) 인사는 그 실행기를 그 프로세스가 사는 동안 D-90 자동 닫기에서 뺀다(오염). D-90 박자는 2단계 뒤에 연다. 5단계가 처음부터 닫힌 판정이면 닫힌 채 박자를 계속 돈다: 기존 실행에 **정지 지시와 상태 조회가 나간다**. 새 접수·시작·갱신·자격 값은 복원기의 접수 문이 막는다. 닫힌 까닭이 필수 실행기 빠짐뿐이면, 빠졌던 필수 실행기가 모두 붙은 다음 주기에 끝 차례를 밟고 **99**로 끝나 재시작에 맡긴다(D-197, `src/supervisor/runtime/boot.md` 정한 것 10).

**효과의 문 둘.** 박자 유효 문(`boot.ts`의 `effectsOpen`): 끝 코드가 정해졌거나, 진행 중인 박자의 절대 기한이 지났거나, 장부를 쓸 수 없거나, 받아들인 접수 허가가 사라졌거나, 조립이 받아들이지 않은 허가(기한을 넘겨 끝난 5단계가 장부에 낸 것)가 있거나, 허가를 읽지 못하면 닫힘이다. 장부 건강·허가를 먼저 읽고 박자 기한은 맨 끝에 본다(읽기에 쓴 시간도 기한에 든다). 끝낼 사유는 처음 본 것을 붙잡아, 박자 안에서 한 번 본 사유도 다음 읽기가 정상이어도 96으로 끝낸다. 접수 문(`intake`)은 박자 유효 문에 복원기의 접수를 더한다. 기존 실행의 정리(종료·상태 조회·끊김·D-90·재전송의 송신)는 박자 유효 문만, 새 일(접수·시작·갱신·자격 값)과 결과 판정은 접수 문을 본다. 박자 여섯(끊김·결과 검사·수명·재전송·D-90·배정)과 송신 공유 함수는 장부 쓰기·송신 표식·송신마다 포트 객체와 인자를 먼저 얻고 박자 유효 문을 본 뒤 바로 부른다(부품의 `beatValid` 포트에 조립이 그 함수를 넘긴다). 순서기의 `restoreDone`, D-90의 관측 문, 발급 깃발(내보내기 포트·자격 값의 맨 앞 확인)도 같은 판단을 쓴다. 자리별 표는 `src/supervisor/runtime/boot.md` "효과와 그 직전 확인".

| 코드 | 뜻 |
|---|---|
| 0 | SIGTERM·SIGINT 뒤 끝 차례를 마쳤다. 기동 중의 신호는 기동을 멈추고(연 서버는 닫고) 0. 서버를 연 뒤 기동 중 신호의 끝 차례가 실패하면 96. 이미 생긴 치명 실패(박자 거부·기한 넘김, 장부 고장, 허가 폐기)는 신호가 같이 와도 96이다 |
| 91 | 환경이 없거나 틀렸다(조립의 설정 값 포함) |
| 92 | 재료(TLS·신뢰 묶음·서명 키) |
| 93 | 등록표 |
| 94 | 장부 열기·결과 보관 폴더(틀림, 쓸 수 없음)·복원기 |
| 95 | 순서기 정책·서버 시작·조립 생성자 |
| 96 | 띄운 뒤 끝 차례를 밟아 끝냈다: 박자 거부·기한 넘김·박자 전 시각을 읽지 못함, 복원 단계의 모름 밖 실패·기한 넘김, 장부를 쓸 수 없음, 결과 보관 폴더에 두 번 잇달아 쓰지 못함(`result_dir_unwritable`), 낸 접수 허가가 버려짐, 허가를 읽지 못함, 끝 차례(마지막 장부 닫기까지)의 서버 닫기 실패·기한 넘김. 재시작이 새 장부 열기·새 복원기를 만든다 |
| 97 | 끝 차례를 밟지 못하고 끝났다(처리하지 않은 예외·거부) |
| 99 | 고장이 아니다. 5단계가 필수 실행기 빠짐만으로 닫힌 뒤 빠졌던 필수 실행기가 모두 다시 붙어 끝 차례를 밟았다(D-197, `boot.md` 정한 것 10). 재시작한 프로세스의 2단계가 그 실행기를 센다. 판정·장부 쓰기는 그 시각에 관리자가 다시 띄운 것과 같다. 끝 차례가 실패하면 96이다. 세션 실행기도 2단계 이웃 행에 들어 이 끝이 걸린다. 연결 표는 세션 실행기의 맞춤·인사를 받지만 세션 대상은 아직 대상 표에 없다(`boot.md` 남는 한계). 98은 같은 파드의 결과 폴더 준비가 써서 건너뛴다 |
| 100 | 고장이 아니다. 실제 현관의 풀기 확정(`released`)을 이 프로세스가 적용했고 그 바로 답(`job_status`)의 쓰기가 끝난 뒤 끝 차례를 밟았다(D-217·D-221, `src/supervisor/runtime/boot.md` 정한 것 12). 풀어도 접수는 새 복원 시도가 마쳐야 열리므로 재시작이 다시 여는 길이다. 치명 기록(`fatal`)은 없고 `shutdown_called`의 `reason: frontdoor_restart`·`cause`로 남는다. 끝 차례가 실패하면 96이다. 현관의 정지 준비·정지 확정은 끝내지 않는다: 버린 허가를 치명 사유로 읽지 않고 닫힌 채 박자를 계속 돈다(처리기 밖의 허가 폐기는 그대로 96). 재시작 경보(1시간 3번)에 정지 한 바퀴가 닿지 않게 하는 까닭이다 |

끝 차례: `issuance.shutdown()`(발급 깃발 → 진행 중인 박자 대기 → `server.close()`) → 이미 생긴 장부 고장·허가 폐기를 코드에 반영 → `ledger.close()`. `server.close()`를 따로 부르지 않는다(발급을 만들기 전에 던진 7의 실패와, 기한 뒤에 늦게 선 서버만 예외). `shutdown()`을 부른 시점을 `shutdown_called` 기록으로 남긴다. 끝 차례의 기한은 진입 즉시(치명 기록보다 먼저) 정하고, 장부 닫기를 마친 뒤의 시각으로 다시 판정한다.

### 장부 초기화(D-110)

감독은 장부를 `reopen`으로만 열어 빈 볼륨이면 94로 끝난다(위 4). 빈 장부를 처음 만드는 일은 같은 이미지의 일회성 진입점 `bun src/main/ledger-init.ts`(인자 없음)가 한다. 장부를 `create`로 여는 곳은 `src/`에서 이 파일 하나다(`test/ledger-init.test.ts`의 정적 규칙, `boot.md` S20).

**켜기 절차(장부 볼륨이 빈 처음 한 번).**

1. 감독을 띄우지 않은 채 같은 이미지·같은 장부 볼륨·같은 `OLIVE_LEDGER_DIR`로 `bun src/main/ledger-init.ts`를 한 번 돌린다. 0이면 장부가 생겼다.
2. 감독을 시작한다. 감독은 그 장부를 `reopen`으로 연다.

장부를 이미 만든 뒤에 다시 돌려도 90으로 끝나고 아무것도 바꾸지 않는다. homelab 차트의 실행 꼴(Job 등)과 90을 어떻게 볼지는 차트 PR이 정한다.

- **환경:** 감독과 같은 이름 `OLIVE_LEDGER_DIR` 하나만 읽고, 파일 이름은 감독과 같은 코드 상수 `supervisor.db`다(`src/main/ledger-path.ts`). 듣지 않고 어디에도 붙지 않는다.
- **판정은 장부 모듈이 한다:** `openLedger`의 `create`가 받는 것은 없는 경로와 끊긴 같은 설치뿐이다(`src/ledger/ledger.md` "create가 받는 것은 둘뿐이다"). 만들다 끊긴 파일은 내용이 이 코드의 첫 설치 중간 모습과 정확히 같을 때만 이어 받는다. 그 밖의 것(빈 파일, 다른 파일, 남은 WAL)은 파일을 바꾸지 않고 94다.
- **감독이 도는 동안:** 감독이 연 장부는 첫 설치를 마친 장부라, 잠금에 닿기 전의 판정(본체만 읽고 잠금을 잡지 않는 읽기)에서 `already_initialized`로 90이다(체크포인트 도중의 본체를 읽으면 다른 사유의 94일 수 있다). 어느 쪽도 파일을 바꾸지 않는다. 잠금(`locking_mode=EXCLUSIVE`, `busy_timeout 0`)은 그 판정을 통과한 빈 자리에서만 두 번째 방어선이다. 거꾸로 초기화가 도는 동안 감독이 뜨면 감독의 `reopen`이 실패해 94로 끝나고 재시작된다.
- **남는 파일:** 파일을 예약한 뒤 실패(마이그레이션 실패, 디스크 가득 등)하면 만들다 만 파일이 남을 수 있다. 다음 실행이 끊긴 설치로 이어 받거나, 예약 직후의 0바이트 파일이면 94로 거절한다(사람이 그 빈 파일을 지운 뒤 다시 돌린다. `ledger.md`).

| 코드 | 뜻 |
|---|---|
| 0 | 장부를 만들고 닫았다 |
| 64 | 인자가 있다(사용법) |
| 90 | 첫 설치를 마친 장부가 이미 있다. 아무것도 바꾸지 않았다 |
| 91 | `OLIVE_LEDGER_DIR`이 없거나 빈 값이거나 절대 경로가 아니다(장부를 열기 전) |
| 94 | 그 밖의 거절·실패(`open:<사유>`: 다른 파일, 폴더 없음, 잠김 등, `open:threw`, `open:unreadable`, `deps:threw`, `close:threw`). `close:threw`는 장부가 이미 생긴 뒤라 다시 돌리면 90이다 |

메시지는 stderr 한 줄이고 stdout은 비어 있다. 사유만 찍고 장부 모듈의 상세 글은 싣지 않는다(SQLite 오류 글에 경로가 섞일 수 있다).

### 결과 보관 폴더 준비(D-177)

결과 보관 폴더(`OLIVE_RESULT_DIR`)는 **감독 uid 소유·모드 0700인, 링크가 아닌 폴더**로 둔다. 감독(결과 보관소)은 폴더를 만들거나 소유·모드를 보지 않고, 마지막 경로 요소가 링크 없는 실제 폴더인지와 써지는지만 본다(위 4). 폴더를 맞추는 일은 같은 이미지의 진입점 `bun src/main/result-dir-init.ts`(인자 없음)가 감독 파드의 init 컨테이너에서 감독과 같은 uid로 한다.

- **왜 init인가:** 감독 파드는 장부 PVC의 하위 폴더 `results`를 subPath로 붙인다. kubelet은 그 폴더가 없으면 root 소유·볼륨 뿌리의 모드로 만들고(hostPath 계열 PV에서는 `fsGroup`이 듣지 않는다), 이미 있으면 만들지 않는다. 그래서 init이 감독 컨테이너보다 먼저 같은 PVC의 뿌리를 붙여 폴더를 만들어 두면 감독이 그 폴더를 그대로 쓴다. 파드가 뜰 때마다 다시 보므로 폴더가 사라져도 다음 기동에서 다시 0700으로 만든다.
- **감독이 `result_dir_unwritable`(96)이나 `result_dir:unwritable`(94)로 끝나면 파드를 새로 만들어야 권한이 다시 맞춰진다.** 컨테이너만 다시 뜰 때는 init 컨테이너가 돌지 않아, 권한이 틀어진 폴더에서는 94가 되풀이된다. 디스크가 찼거나 읽기 전용이 된 것이면 파드를 새로 만들어도 풀리지 않는다.
- **환경:** 감독과 같은 이름 `OLIVE_RESULT_DIR` 하나만 읽는다. 값은 **이 컨테이너에서 보이는 같은 폴더의 경로**다. init은 PVC 뿌리를 붙이므로 값이 감독과 다를 수 있다(예: 감독 `/var/lib/olive-results`, init `/var/lib/olive/results`). 꼴은 결과 보관소가 받는 것과 같다: 절대 경로, 정규화된 꼴(`..`·`.`·겹친 `/` 없음), 끝의 `/` 없음. 듣지 않고 어디에도 붙지 않는다.
- **판정(uid는 이 프로세스의 uid):**
  - 없으면: 상위 폴더가 있어야 한다(상위를 만들지 않는다). 0700으로 만들고 다시 `lstat`으로 본다. umask가 좁거나 상위에 setgid가 있어 0700이 아니면 0700으로 고친 뒤 다시 본다.
  - 있으면: `lstat`(링크를 따라가지 않음)으로 보아 폴더이고 링크가 아니고 이 uid 소유이고 모드(setuid·setgid·sticky를 포함한 권한 비트 전체)가 0700이면 통과.
  - 이 uid 소유이고 모드만 다르면 0700으로 고친 뒤 다시 본다.
  - 그 밖(링크, 폴더가 아님, 다른 uid 소유는 모드가 0700이어도, 상위 폴더 없음, 확인 실패)은 더 고치지 않고 98로 끝난다. 만들기 경쟁(`EEXIST`)은 "있으면"의 판정으로 간다.
  - **98은 디스크가 그대로라는 뜻이 아니다.** 처음 본 자리를 조건 밖이라 거절한 98은 아무것도 바꾸지 않았다. 폴더를 만들거나 모드를 고친 뒤에 난 98(만든 뒤의 `chmod:<오류>`, 다시 본 `lstat:<오류>`, `verify:…`)은 그 변경을 되돌리지 않아 폴더가 만들어졌거나 모드가 0700으로 바뀐 채 남을 수 있다. `lstat:<오류>`는 두 자리 모두에서 나오므로 98만으로는 어느 쪽인지 알 수 없다. 다시 돌리기 전에 폴더를 본다.
  - 결과 폴더 이름 하나만 건드린다. 장부 파일과 다른 이름은 보지도 바꾸지도 않는다.
- **이미 root 소유인 폴더:** 감독 uid로는 고칠 수 없어 98(`uid_mismatch:0:<모드>`)로 멈추고 파드는 init에서 멈춘다. 관리자가 따로 바로잡는다. 이 진입점은 폴더를 옮기거나 지우지 않는다.
- **막지 않는 것:** 모드를 고치는 `chmod`는 링크를 따라간다. 바로 앞의 `lstat`과 그 호출 사이의 바꿔치기는 막지 못한다. 뒤의 `lstat`은 그때 보이는 자리만 본다. 조건 밖 상태(링크, 다른 uid, 모드 다름)가 남아 있으면 98(`verify:…`)이고, 맞는 폴더가 보이면 0이다. 그 사이 어느 대상이 바뀌었는지는 알 수 없고, 이미 다른 대상에 적용된 모드 변경은 되돌리지 않는다. 상위 폴더에 쓰는 것이 감독과 같은 uid뿐이라는 배포 전제에 기댄다. 상위 경로의 링크는 감독처럼 보지 않는다.
- **차트(homelab, 뒤 PR):** 감독 파드에 이 진입점의 init 컨테이너 하나를 둔다(같은 이미지·같은 uid, Secret 없음, 장부 PVC 뿌리를 쓰기로 붙임). 이 진입점이 든 이미지 digest가 먼저 있어야 한다.

| 코드 | 뜻 |
|---|---|
| 0 | 결과 폴더가 이 uid 소유·0700이다. 만들었다·이미 맞다·모드를 고쳤다 중 무엇인지 찍는다 |
| 64 | 인자가 있다(사용법) |
| 91 | `OLIVE_RESULT_DIR`이 없거나 빈 값이거나 꼴이 틀렸다(파일을 보기 전) |
| 98 | 결과 폴더에서 멈췄다. 사유: `symlink`, `not_directory:<종류>`, `uid_mismatch:<uid>:<모드>`, `parent_missing`, `parent_not_directory`, `lstat:<오류>`·`mkdir:<오류>`·`chmod:<오류>`(오류 이름, 예 `EACCES`·`EROFS`), `lstat:malformed`, `verify:<사유>`(만들거나 고친 뒤 다시 본 것이 조건과 다르다, 예 `verify:mode:0500`), `uid:unknown`, `deps:threw`, `threw`. 처음 본 자리를 거절한 98은 아무것도 바꾸지 않았다. 만들거나 고친 뒤의 98(만든 뒤의 `chmod:<오류>`, 다시 본 `lstat:<오류>`, `verify:…`)은 폴더가 만들어졌거나 모드가 바뀐 채 남을 수 있어, 98만으로는 디스크가 바뀌었는지 알 수 없다. 다시 돌리기 전에 폴더를 본다 |

메시지는 stderr 한 줄이고 stdout은 비어 있다. 경로는 싣지 않는다. 98은 다른 진입점이 쓰지 않는 값이다.

### 기한이 있는 기다림

판정은 시각이 한다. 일을 함수로 받아 **부르기 전에** 절대 기한을 정하고(`boot.ts`의 `deadline` → `runBy`), 결과(성공·실패)를 받아들이는 자리마다 단조 시계(`monoNow`, 제품은 `performance.now`)로 그 기한과 견준다. 정각(`monoNow() >= 기한`) 이후면 콜백 차례와 상관없이 만료다(`waitUntil`). 일의 동기 비용도 기한 안에 든다. 상한 타이머는 깨우는 수단이라 정각 전에 불리면 남은 시간으로 다시 건다. 시각을 읽지 못하면 기한이 지난 것으로 보고, 기한을 정하지 못하면 일을 부르지 않는다(닫기만은 부르고 `unarmed`로 끝낸다).

| 기다림 | 기한(정하는 때) | 받아들이는 자리 | 시각 비교 자리 | 만료 뒤 |
|---|---|---|---|---|
| 재료·등록표 파일 읽기(2·3) | 10초(`startupWaitMs`), 읽기를 부르기 전 | `bounded` → `runBy` → `waitUntil`의 결과 반응 | `waitUntil`의 `accept`와 타이머 콜백(`pastLimit`) | 92(`<이름>:lapsed`)·93(`lapsed`), 소켓 0 |
| 계정 등록 설정 읽기(1의 끝, 설정이 있을 때만) | 10초(`startupWaitMs`), 읽기를 부르기 전 | 같음 | 같음 | 91(`accountRegistry:lapsed`), 소켓 0 |
| 서버 시작(6) | 10초, `startServer`를 부르기 전 | `runBy`의 결과 반응 | 같음 | 95(`start:lapsed`), 늦게 선 서버는 닫고 장부를 닫음 |
| 7의 실패 뒤 닫기 | 10초(`stopWaitMs`), 닫기를 부르기 전 | 같음 | 같음 | 95 그대로(닫기 결과는 기록) |
| 복원 단계 하나(8) | 30초(`restoreStepWaitMs`), 단계를 부르기 전. 그 단계의 현관 답(1단계 정지 기록, 2단계 이웃 행, 4단계 게시 전부)도 이 기한 하나 | `kickRestore`의 `runBy` 결과 반응. 현관 답은 복원기에 넘기기 전(`inStep`) | 같음, 현관 답은 `inStep`의 `pastLimit` | 96(`restore_lapsed`). 정각 이후의 현관 답은 복원기에 모름(거부)으로 가서 장부에 반영되지 않는다 |
| 복원 2단계 앞의 필수 실행기 기다림(8) | 25초(`boot.ts`의 `PEER_WAIT_MS`), 2단계를 처음 미룬 주기의 시각부터. 필수 실행기가 정확히 하나이고 그때 빠졌을 때만 기다린다(0이거나 둘 이상이거나 처음부터 붙어 있으면 기다리지 않는다) | 주기마다 `kickRestore`가 연결 표의 주체별 인사 연결 수를 동기로 다시 본다(현관 호출·장부 읽기·쓰기 없음) | 그 주기의 `monoNow`(읽지 못하면 끝난 것으로 본다) | 모였든 아니든 2단계를 부른다. 2단계는 그때 자기 기한(30초)을 새로 받고 예전처럼 한 번 읽고 한 번 판정한다. 25초 뒤라도 현관 이웃 행의 답 전에 인사한 실행기는 그 기동에서 센다. 현관 답 뒤 연결 표를 읽을 때 빠진 실행기는 `peer_unconfirmed`·`occupancy_unconfirmed`로 닫힌 채 돌다가, 빠졌던 필수 실행기가 모두 붙으면 다음 주기에 99로 끝난다(현관·관측 중계도 빠졌거나 정지 등이 섞였으면 닫힌 채) |
| 박자 하나(8) | 5초(`beatWaitMs`), `beat()`를 부르기 전. 시각을 읽지 못하면 박자를 부르지 않는다 | 주기의 `waitUntil` 결과 반응. 박자 안의 장부 쓰기는 각 부품이 쓰기 직전에 박자 유효 문(`beatValid`) | 같음, 박자 안은 `effectsOpen`의 `pastLimit` | 96(`beat_lapsed`, 시각을 못 읽으면 `beat_unarmed`). 기한 뒤의 남은 박자·장부 쓰기·송신은 닫힘 |
| 끝 차례 | 10초, 진입 즉시(치명 기록·깨우기·시계 읽기·닫기 시작보다 먼저) | `finish`의 `runBy` 결과 반응, 그리고 마지막 장부 닫기 뒤 | 같음, 장부 닫기 뒤 `pastLimit` | 96(`shutdown_incomplete`), 장부는 닫는다 |
| 주기 쉼 | 1초(`beatEveryMs`) | 결과 없음(깨우기) | 없음 | `stop()`·치명 실패가 깨운다 |

기동의 기다림(파일 읽기, 서버 시작)은 멈춤 신호로도 끝난다(0). 운영 숫자는 `supervisor.ts`의 임시값이다: 주기 1초, 박자 5초, 복원 단계 30초, 기동 10초, 끝 차례 10초(Kubernetes 기본 종료 유예 30초 안). 시험 클러스터의 실측 뒤 바꾼다. 2단계 앞의 필수 실행기 기다림 상한 25초는 `boot.ts`의 상수(`PEER_WAIT_MS`)다.

### 환경

빈 값은 없는 것과 같다. 경로 칸은 절대 경로여야 한다. 꼴이 틀린 값도 91이다. 차례는 진입점이 보는 차례다(`test/supervisor/runtime/entry.test.ts`가 대조한다). 마지막 서른일곱 줄(`OLIVE_ACCOUNT_NAME`·`OLIVE_ACCOUNT_REVISION`·`OLIVE_PROFILE_REVISIONS`·`OLIVE_TEST_JOBS`·`OLIVE_TEST_FRONTDOOR`·`OLIVE_LIVE_FRONTDOOR`·`OLIVE_FRONTDOOR_NAMESPACE`·`OLIVE_FRONTDOOR_KEY_FILE`·`OLIVE_V2_SIGNING_KEY_FILE`·`OLIVE_TEST_REPLY`·`OLIVE_LEDGER_COPY_NAMESPACE`·`OLIVE_ACCOUNT_REGISTRY_FILE`·`OLIVE_ACCOUNT_RECORD`·`OLIVE_ACCOUNT_SWITCHING`·`OLIVE_ACCOUNT_REVISIONS`·`OLIVE_MEMO_KEEP`·`OLIVE_SEARCH_MEMORY`·`OLIVE_KNOWLEDGE`·`OLIVE_LEARN`·`OLIVE_REPLY_START`·`OLIVE_CARD_PATHS`·`OLIVE_CHANGE_NOTES`, `OLIVE_DIAGNOSIS_*` 일곱, `OLIVE_AUTHOR_*` 둘, `OLIVE_REVIEW_*` 둘, `OLIVE_READER_*` 둘, `OLIVE_PULL_REVIEW_*` 둘)만 없어도 된다. `OLIVE_DIAGNOSIS_*`는 모두 있거나 모두 비어야 하고(아래 "진단 배정"), `OLIVE_AUTHOR_*`, `OLIVE_REVIEW_*`, `OLIVE_READER_*`, `OLIVE_PULL_REVIEW_*`도 저마다 그렇다(아래 "작성 배정", "자체 리뷰 배정", "격리 읽기 배정", "공개 PR 리뷰 배정"). 그중 `OLIVE_FRONTDOOR_NAMESPACE`·`OLIVE_FRONTDOOR_KEY_FILE`·`OLIVE_V2_SIGNING_KEY_FILE`은 실제 현관을 고를 때만 읽고 그때는 필수다.

| 이름 | 뜻 | 출처 | 없을 때 |
|---|---|---|---|
| `OLIVE_SUPERVISOR_PORT` | 듣는 TCP 포트(1~65535). 주소는 코드 상수 `0.0.0.0` | 차트(값 8443) | 91 |
| `OLIVE_LEDGER_DIR` | 장부 폴더(PVC). 파일 이름은 코드 상수 `supervisor.db`. 장부 초기화 진입점도 같은 이름을 읽는다 | 차트 | 91, 장부가 없거나 열리지 않으면 94 |
| `OLIVE_SIGNING_KEY_DIR` | 그 안의 `supervisor-signing.key`(Ed25519 개인 키 PEM) | 차트(폴더). 파일 이름은 차트 짝(N5c)에서 Secret 키 이름과 맞춘다 | 91, 파일이 없으면 92 |
| `OLIVE_ACCOUNTS_DIR` | 계정 폴더(`<별칭>/<키 이름>`). 자격 옆의 토큰 발급 기록 `<별칭>/TOKEN_ISSUE`도 읽는다(없어도 뜬다. `src/supervisor/accounts/account-judge.md` "하루 글이 읽는 안내 줄") | 차트 | 91 |
| `OLIVE_TLS_DIR` | 그 안의 `tls.crt`·`tls.key` | 차트(PKI가 켜진 때만. 진입점에는 필수) | 91, 파일이 없으면 92 |
| `OLIVE_TRUST_DIR` | 그 안의 `ca-bundle.pem` | 차트(같은 조건부) | 91, 파일이 없으면 92 |
| `OLIVE_REGISTRY_FILE` | 등록표 문서 파일(D-63) | 차트 짝(N5c) | 91, 읽지 못하거나 거절되면 93 |
| `OLIVE_ENVIRONMENT` | 등록표의 `environment`와 같아야 하는 클러스터 이름 | 차트 짝(N5c) | 91 |
| `OLIVE_TARGETS` | 대상 표 JSON 배열 `[{ "target", "namespace", "roles" }]`(등록표와 배정이 같은 배열을 쓴다) | 차트 짝(N5c) | 91 |
| `OLIVE_POLICY_REVISION` | 실행기의 인사에서 기대하는 정책 revision(v1 revision 꼴). 복원 2단계의 정책 대조 | 차트 짝(N5c) | 91 |
| `OLIVE_RESULT_DIR` | 결과 보관 폴더(미리 만든 실제 폴더, 그 폴더를 쓰는 감독은 하나). 감독 uid 소유·0700은 감독 파드의 init 컨테이너가 맞춘다(위 "결과 보관 폴더 준비", 감독은 소유·모드를 보지 않는다). 기동은 마지막 경로 요소를 보고 한 번 써 본다. 상위 경로에 링크가 없는 것은 배포 전제(N5c) | 차트 짝(N5c) | 91, 마지막 요소가 링크이거나 실제 폴더가 아니거나 쓸 수 없으면 94 |
| `OLIVE_ACCOUNT_NAME` | 고정 계정의 별칭(D-126). 계정 폴더 아래 `<별칭>` 폴더의 이름이고, 배정이 고르는 계정 하나(`subscription` 방식)가 된다. 꼴은 계정 폴더 이름 규칙 `^[a-z0-9][a-z0-9-]{0,31}$`(`src/supervisor/accounts/fixed.ts`의 `ACCOUNT_NAME`) | 차트(homelab 차트 `supervisor.account.name`이 렌더. 계정 Secret을 붙이는 같은 값이고, 차트 스키마는 끝의 `-`까지 막아 더 좁다) | 계정 없음: 배정이 `no_account`로 보류하고 자격 파일을 읽지 않는다. 꼴이 틀리면 91 |
| `OLIVE_ACCOUNT_REVISION` | 고정 계정 자격의 판(D-111, v1 revision 꼴). 배정이 고른 계정의 자격 참조(`credential`의 `revision`)에 싣는다. 계정 Secret을 바꾸는 사람 PR이 이 값을 함께 올린다 | 차트(homelab이 렌더할 이름. 값 자리는 `supervisor.account.revision`, D-111) | 모름: 자격 참조를 만들지 않아(파일을 열지 않는다) 새 실행 0. 별칭(`OLIVE_ACCOUNT_NAME`)과 판이 함께 있어야 자격 참조가 생긴다. 꼴이 틀리면 91 |
| `OLIVE_PROFILE_REVISIONS` | 역할별 기대 프로필 revision의 JSON 객체 `{ "<v1 역할>": "<revision>" }`. 실행기 인사의 `profile_revision`과 견준다. 칸이 없는 역할은 배정하지 않고, 칸의 값이 모두 같을 때만 쓴다(아래 "이 진입점에 없는 것"의 배정 정책) | 차트(homelab 역할 프로필 조각이 렌더할 이름) | 기대값 없음: 모든 연결이 보류. JSON 객체가 아니거나 모르는 역할·꼴이 틀린 revision·거듭된 역할 칸이면 91 |
| `OLIVE_TEST_JOBS` | 시험 작업 넣기(D-98·D-101). `on`이면 관리 통로의 `test-job`을 받고 시험 배정 값(아래 "시험 배정 값")도 쓴다. 없거나 빈 값·`off`면 꺼짐이고 그 명령은 늘 `disabled`로 거절된다(장부 쓰기 포트를 만들지 않는다) | 차트(시험 값에서만. 운영 값에서 켜면 CI가 거절한다: 아래 "감독 관리 통로") | 꺼짐. `on`·`off` 밖의 값은 91 |
| `OLIVE_TEST_FRONTDOOR` | 시험 현관 대역(D-109). `on`이면 현관 포트 대신 대역을 쓴다(아래 "시험 현관 대역"). 없거나 빈 값·`off`면 대역 없음이고 현관 포트는 늘 모름이다. **`on`은 `OLIVE_TEST_JOBS=on`이고 `OLIVE_ENVIRONMENT`가 시험 클러스터 이름 `vm`과 글자까지 같을 때만 받는다(D-125)** | 차트(시험 값에서만. 운영 값에서 켠 것을 거절하는 CI는 뒤 homelab PR의 일) | 대역 없음. `on`·`off` 밖의 값, 그리고 `on`인데 `OLIVE_TEST_JOBS`가 `on`이 아니거나 `OLIVE_ENVIRONMENT`가 `vm`이 아니면(대소문자·앞뒤 공백 다름 포함) 91 |
| `OLIVE_LIVE_FRONTDOOR` | 실제 현관(O08, D-202·D-229). `on`이면 현관 수신을 연결 서버에 잇고 연결마다 현관 링크를 만든다(아래 "실제 현관"). 없거나 빈 값·`off`면 실제 현관 없음이다. **`on`은 `OLIVE_ENVIRONMENT`가 닫힌 목록 `vm`(시험 클러스터)·`prod`(운영)의 하나와 글자까지 같을 때만 받고, 시험 현관 대역과 함께 켜지 않는다.** | 차트 짝(homelab `frontDoor.live`) | 실제 현관 없음. `on`·`off` 밖의 값, `on`인데 `OLIVE_ENVIRONMENT`가 `vm`·`prod`가 아니거나 `OLIVE_TEST_FRONTDOOR=on`이면 91 |
| `OLIVE_FRONTDOOR_NAMESPACE` | 받을 현관의 네임스페이스. 현관 인증서 URI(`spiffe://olive.internal/ns/<ns>/front-door`)의 ns와 글자까지 대조한다 | 차트 짝(O08 F4) | 실제 현관일 때만 읽는다. 그때 없거나 네임스페이스 꼴이 아니면 91 |
| `OLIVE_FRONTDOOR_KEY_FILE` | 현관의 효과 서명 공개 키 파일(Ed25519 공개 키 PEM, D-200) | 차트 짝(공개 키는 차트 값, O08 F4) | 실제 현관일 때만 읽는다. 그때 없거나 상대 경로면 91, 파일을 읽지 못하거나 비었거나 Ed25519 공개 키 PEM이 아니면(개인 키 PEM 포함) 91 |
| `OLIVE_V2_SIGNING_KEY_FILE` | 감독의 v2 효과 서명 개인 키 파일(Ed25519 개인 키 PEM, D-200). v1 서명 키(`OLIVE_SIGNING_KEY_DIR`)와 따로인 새 키다 | 차트 짝(Infisical → Secret 마운트, O08 F4) | 실제 현관일 때만 읽는다. 그때 없거나 상대 경로면 91, 파일을 읽지 못하거나 비었거나 Ed25519 개인 키가 아니면 91 |
| `OLIVE_TEST_REPLY` | 시험 고정 답(D-233). `on`이면 실제 현관에서 새로 queued로 확정한 `admin` 입력마다 고정 문구의 답 글 하나를 낸다(아래 "시험 고정 답"). 없거나 빈 값·`off`면 꺼짐이고 표식 배정·처리 루프를 만들지 않는다. **`on`은 `OLIVE_ENVIRONMENT`가 `vm`과 글자까지 같고 `OLIVE_LIVE_FRONTDOOR=on`이며 시험 현관 대역이 꺼졌을 때만 받는다.** `OLIVE_TEST_JOBS`를 요구하지도 켜지도 않는다 | 차트(VM 값에서만. 운영 값에서 켠 것을 거절하는 CI는 homelab의 일) | 꺼짐. `on`·`off` 밖의 값, 그리고 조건 밖의 `on`은 91 |
| `OLIVE_LEDGER_COPY_NAMESPACE` | 장부 사본 작업(D-266)의 네임스페이스. 사본 작업 인증서 URI(`spiffe://olive.internal/ns/<ns>/ledger-copy`)의 ns와 글자까지 대조하고, 있을 때만 같은 TLS 포트에서 사본을 내준다(아래 "장부 사본 작업") | 차트 짝(homelab, 사본 작업을 켜는 PR. 아직 없다) | 사본 내주기 없음: 사본 작업 인증서는 `identity_mismatch`로 끊긴다. 네임스페이스 꼴이 아니면 91 |
| `OLIVE_ACCOUNT_REGISTRY_FILE` | 계정 등록 설정 파일의 절대 경로. 계정 이름, 켬과 끔, 방식, 역할의 차례만 담는다(꼴은 `src/supervisor/accounts/account-judge.md` "등록 설정"). **관리 통로의 계정 명령과 `OLIVE_ACCOUNT_SWITCHING=on`인 배정과 본체의 새 세션만 본다:** 그 밖에는 `OLIVE_ACCOUNT_NAME`의 고정 계정으로 돌고, 이 파일만으로 계정이 스스로 바뀌지 않는다. 기동 때 한 번 읽으므로 고친 뒤에는 감독을 다시 띄운다 | 차트(계정을 둘 이상 등록할 때) | 파일을 읽지 않는다. `OLIVE_ACCOUNT_NAME`이 있으면 그 고정 계정 하나가 등록이고, 그것도 없으면 등록은 0개다. 상대 경로, 읽기 실패, 10초 넘김, 크기 상한(`registry.ts`의 `ACCOUNT_REGISTRY_LIMITS`) 넘김, 틀린 설정은 91. `OLIVE_ACCOUNT_NAME`이 있는데 그 계정이 설정에서 빠지거나 꺼져 있어도 91 |
| `OLIVE_ACCOUNT_RECORD` | `on`이면 진단과 본체의 모델이 실패한 까닭을 그 실행의 계정 상태로 장부에 적고, 모델이 다시 답하면 한도를 지운다(아래 "계정"). `off`는 없는 것과 같다. **고정 글마다 까닭 칸을 싣는 본체와 제어가 운영에서 돈 뒤에 켠다:** 그 앞의 본체나 제어면 실패 안내가 성공으로 세어진다(위 "본체와 제어의 판을 함께 올리고 함께 되돌린다"). 감독이 다시 뜨며 시계가 물러나 지금보다 뒤로 읽히는 성공은 적지 않는다. **이것만으로 배정과 본체는 그대로다:** 적힌 상태가 실제로 쓰는 계정을 바꾸는 것은 `OLIVE_ACCOUNT_SWITCHING=on`일 때다 | 차트(계정 상태를 적기 시작할 때) | 적지 않는다. `on`·`off`가 아닌 값은 91 |
| `OLIVE_ACCOUNT_SWITCHING` | `on`이면 진단과 격리 읽기의 다음 배정이 등록 설정의 차례와 장부의 계정 상태로 고른 계정으로 나간다. 고를 계정이 없거나 상태를 읽지 못하면 배정하지 않고 기다린다(`src/supervisor/accounts/account-judge.md` "고른 계정을 쓰는 곳"). 본체도 새 세션을 열 때 같은 상태로 고른다: 저절로 바뀌는 것은 60분에 한 번이고(관리자가 고른 계정은 예외), 도는 세션은 그대로다. **본체가 자기 실패로 자기 계정을 막으면 감독이 그 세션을 바로 끝낸다(등록하지 못한 답 글이나 끝나지 않은 도구 호출이 있으면 최대 10분 기다린다):** 갈 계정이 있으면 그 계정으로 새 세션이 열리고, 없으면 아래의 안내가 나간다(`src/supervisor/dispatch/session-loop.md` "계정 막힘"). 어느 쪽이든 그 대화의 문맥은 새 세션으로 넘어가지 않는다. 앞 차례의 계정으로는 풀리는 시각이 지났거나 새 업무일이 시작했을 때 돌아간다(`src/supervisor/accounts/account-judge.md` "앞 계정으로 돌아가는 때"). 작성, 리뷰는 그대로다. 모든 계정이 막혀 본체의 세션을 열지 못하는 동안에는, 실제 현관이면 감독이 관리자의 말마다 "지금은 답할 수 없어요."로 시작하는 안내를 하나 내고 그 말을 닫는다(`src/supervisor/dispatch/session-loop.md` "쓸 계정이 없는 동안의 안내"). **안내한 말은 계정이 풀려도 처리하지 않는다.** **본체 후보 모두의 추가 과금(usage credits)이 꺼졌음을 확인하기 전에는 켜지 않는다:** 감독은 추가 과금이 켜진 구독을 가려내지 못해, 넘어간 계정이 한도 뒤에도 돈을 내며 돌 수 있다. **되돌리기:** 이 값을 `off`로 바꾸는 것은 안전하다: 새 안내만 멈추고, 이미 등록했지만 현관의 답을 보지 못한 안내는 끈 감독도 이어 묻는다. 켠 뒤에 이 안내를 모르는 앞 이미지로 되돌리면 안내한 말이 뒤늦게 처리될 수 있다. 켠 감독은 1분마다 구독 계정의 상태 줄을 로그에 낸다(아래 "계정"). `off`는 없는 것과 같다. **`on`은 `OLIVE_ACCOUNT_RECORD=on`일 때만 받는다** | 차트(계정 둘 이상의 자격을 붙인 뒤) | 고정 계정으로 배정하고 세션을 연다. `on`·`off`가 아닌 값, 적기를 켜지 않은 `on`은 91. 켰는데 켜진 후보가 없거나, 진단이나 본체의 후보에 판이나 자격 키가 없어도 91(`accountSwitching:<역할>:<까닭>`) |
| `OLIVE_ACCOUNT_REVISIONS` | 계정마다의 자격 판. JSON 객체 `{ "<별칭>": "<revision>" }`. 계정 바꾸기를 켰을 때 고른 계정의 자격 참조에 싣는다. 고정 계정의 판은 `OLIVE_ACCOUNT_REVISION`이라 적지 않아도 되고, 적으면 같아야 한다. 계정 Secret을 바꾸는 사람 PR이 그 별칭의 값을 함께 올린다 | 차트(계정 둘 이상의 자격을 붙일 때) | 고정 계정의 판만 안다. 객체가 아니거나, 별칭이나 revision의 꼴이 틀리거나, 거듭된 별칭이거나, 고정 계정의 판과 다르면 꺼져 있어도 91 |
| `OLIVE_MEMO_KEEP` | `on`이면 완료된 진단의 메모를 부탁받은 때부터 30일 남긴다. `purge`면 담지 않고 남은 메모를 모두 지운다. `off`는 없는 것과 같다(아래 "진단 메모 보관") | 차트(메모를 남기기 시작할 때) | 담지 않는다. 이미 담긴 메모의 만료와 잊기는 그대로 돈다. `on`·`off`·`purge`가 아닌 값은 91 |
| `OLIVE_SEARCH_MEMORY` | `on`이면 본체가 지난 진단과 장애를 찾는 도구 `search_memory`를 잇는다. `off`는 없는 것과 같다(아래 "지난 일 찾기") | 차트(지난 일을 찾게 할 때. 본체 init의 인자보다 먼저) | 찾지 않는다(`unknown_tool`). `on`·`off`가 아닌 값은 91 |
| `OLIVE_KNOWLEDGE` | `on`이면 `search_memory`가 관리자가 병합한 지식 글도 찾는다(범위 `knowledge`). 글은 현관에 물어 감독의 메모리에만 둔다. `off`는 없는 것과 같다(아래 "지식 글 찾기"). **`on`은 `OLIVE_SEARCH_MEMORY=on`일 때만 받는다** | 차트(현관이 지식 글을 내줄 수 있게 된 뒤) | 그 범위를 모르는 값으로 거절하고(`malformed_argument`, `field`는 `scope`) 현관에 묻지 않는다. `on`·`off`가 아닌 값, 찾기가 꺼졌는데 `on`이면 91 |
| `OLIVE_LEARN` | 대화에서 배운 문장을 쓰는 스위치. 켜면 도구 `learn`을 받고, 지식 글을 찾은 답에 배운 문장을 싣고, 현관이 물으면 기다리는 문장의 묶음을 준다(아래 "대화에서 배우기"). `off`는 없는 것과 같다. **`on`은 `OLIVE_KNOWLEDGE=on`일 때만 받는다** | 차트(배우는 도구, 지식 글 찾기, 현관의 묶음 답이 모두 든 이미지를 올린 뒤) | 배우지 않는다. 이미 저장된 문장의 취소, 잊기, 기한은 그대로 지킨다. `on`·`off`가 아닌 값, 지식 글 찾기가 꺼졌는데 `on`이면 91 |
| `OLIVE_REPLY_START` | `on`이면 본체가 시작 알림이라고 적은 글을 현관에 `purpose: "start"`로 낸다. `off`는 없는 것과 같다(아래 "시작 알림의 목적"). **현관이 `start`를 받는 판일 때만 켠다** | 차트(시작 알림과 답을 가르기 시작할 때) | 모든 글을 `answer`로 낸다. 본체가 적은 목적은 보지 않는다. `on`·`off`가 아닌 값은 91 |
| `OLIVE_CARD_PATHS` | `on`이면 현관이 확인 카드로 물을 보호 파일(`src/author/protected-paths.json`의 `card_files`와 저장소마다의 `REPOSITORY_PROTECTED`)을 고친 변경도 현관까지 낸다. `off`는 없는 것과 같다(아래 "보호 파일과 확인 카드"). **두 실행기의 이미지를 먼저 올린다** | 차트(현관의 확인 카드를 켠 뒤) | 보호 파일을 건드린 변경을 모두 거절한다. `on`·`off`가 아닌 값은 91 |
| `OLIVE_CHANGE_NOTES` | `on`이면 통과한 변경의 답에 바뀐 파일의 이름과 작성 모델의 제목, 설명을 확인하지 않은 글이라고 표시해 싣는다. `off`는 없는 것과 같다(아래 "고친 내용을 답에 넣기"). **본체 init의 `change-notes`를 먼저 켠다** | 차트(본체의 인자를 켠 뒤) | 답은 상태와 파일 수, 변경의 digest뿐이다. `on`·`off`가 아닌 값은 91 |
| `OLIVE_DIAGNOSIS_PROGRAM_LIMIT_MS` | 진단 프로그램이 스스로 멈추고 그때까지 본 것을 메모로 내는 상한(ms). 예 `300000`(5분). **감독이 강제하지 않는다:** 계약 v1에 실행기로 보낼 칸이 없어 프로그램이 자기 값으로 지킨다. 프로그램의 값과 같게 적는다 | 차트(진단을 켜는 값) | 진단 꺼짐. 아래 일곱 가운데 일부만 있거나, 1~9자리 양의 정수가 아니면 91 |
| `OLIVE_DIAGNOSIS_ASSIGN_DEADLINE_MS` | 배정 시각부터 실행의 기한까지(ms). 예 `420000`(7분). 이 시각을 넘기면 감독이 멈추고 실행기가 결과를 버린다. 프로그램 상한 + 60,000 이상이어야 한다 | 차트(진단을 켜는 값) | 위와 같음. 여유가 1분보다 짧으면 91 |
| `OLIVE_DIAGNOSIS_RUN_TOKENS` | 실행 하나의 예산(토큰). 예 `200000`. 감독은 장부에 적고, 도는 동안의 사용량은 프로그램이 지킨다 | 차트(진단을 켜는 값) | 위와 같음 |
| `OLIVE_DIAGNOSIS_OUTPUT_TOKENS` | 출력 토큰 상한. 예 `12000`. 감독이 강제하지 않는다(프로그램 상한과 같은 까닭) | 차트(진단을 켜는 값) | 위와 같음. 실행 예산보다 크면 91 |
| `OLIVE_DIAGNOSIS_QUERY_LIMIT` | 관측 조회 횟수 상한. 예 `60`. 감독이 강제하지 않는다(같은 까닭) | 차트(진단을 켜는 값) | 위와 같음 |
| `OLIVE_DIAGNOSIS_REQUEST_TOKENS` | 관리자 입력 하나에서 시작하는 실행들의 예산 합 한도(토큰). 예 `200000` | 차트(진단을 켜는 값) | 위와 같음. 실행 예산보다 작으면 91 |
| `OLIVE_DIAGNOSIS_BRIEF_PROFILE` | 질문을 stdin으로 받는(`stdin: "brief"`) 진단 프로필의 revision. `OLIVE_PROFILE_REVISIONS`의 모든 칸이 이 값이어야 한다. **함정:** 감독은 프로필의 내용을 보지 못한다. `stdin: "brief"`가 없는 프로필의 revision을 여기 적으면 진단이 질문 없이 돈다 | 차트(진단을 켜는 값) | 위와 같음. 기대 revision과 다르면 91 |
| `OLIVE_AUTHOR_ASSIGN_DEADLINE_MS` | 작성 배정 시각부터 실행의 기한까지(ms). 예 `2700000`(45분). 40분(`2400000`)보다 커야 한다: 작성 프로그램의 단계 상한을 더한 값(`src/supervisor/runtime/author-assign.ts`의 `AUTHOR_DEADLINE_MIN_MS`)이다. 이 시간 동안 진단도 기다린다 | 차트(작성을 켜는 값) | 작성 꺼짐. 둘 가운데 하나만 있거나, 1~9자리 양의 정수가 아니거나, 40분 이하면 91 |
| `OLIVE_AUTHOR_RUN_TOKENS` | 작성 실행 하나의 예산(토큰). 감독은 장부에 적고 관리자 입력의 예산 합 한도에 더한다. 도는 동안의 사용량은 감독이 강제하지 않는다 | 차트(작성을 켜는 값) | 위와 같음(기한의 40분 조건은 빼고) |
| `OLIVE_REVIEW_ASSIGN_DEADLINE_MS` | 자체 리뷰의 배정 시각부터 실행의 기한까지(ms). 예 `1500000`(25분). 20분(`1200000`)보다 커야 한다: 역할 프로그램의 단계 상한을 더한 값(`src/supervisor/runtime/review-assign.ts`의 `REVIEW_DEADLINE_MIN_MS`)이다. 이 시간 동안 진단도 기다린다 | 차트(자체 리뷰를 켜는 값) | 자체 리뷰 꺼짐. 둘 가운데 하나만 있거나, 1~9자리 양의 정수가 아니거나, 20분 이하이거나, 작성이 꺼져 있으면 91 |
| `OLIVE_REVIEW_RUN_TOKENS` | 자체 리뷰 실행 하나의 예산(토큰). `100000` 이상이어야 한다: 가장 큰 리뷰 한 번의 어림 68,000에 여유를 둔 값(`src/supervisor/runtime/review-assign.ts`의 `REVIEW_RUN_TOKENS_MIN`)이다. 감독은 장부에 적고 관리자 입력의 예산 합 한도에 더한다. 도는 동안의 사용량은 감독이 강제하지 않는다 | 차트(자체 리뷰를 켜는 값) | 위와 같음(기한의 20분 조건은 빼고). `100000`보다 작아도 91 |
| `OLIVE_READER_ASSIGN_DEADLINE_MS` | 격리 읽기의 배정 시각부터 실행의 기한까지(ms). 권하는 값은 `480000`(8분)이다. 7분(`420000`) 이상이어야 한다: 역할 프로그램의 단계 상한에 여유를 더한 값(`src/supervisor/runtime/reader-assign.ts`의 `READER_DEADLINE_MIN_MS`)이다. 이 시간 동안 진단과 작성도 기다린다 | 차트(격리 읽기를 켜는 값) | 격리 읽기 꺼짐. 둘 가운데 하나만 있거나, 1~9자리 양의 정수가 아니거나, 7분보다 짧거나, 진단이 꺼져 있으면 91 |
| `OLIVE_READER_RUN_TOKENS` | 격리 읽기 실행 하나의 예산(토큰). 예 `200000`. 이 값은 예약량이다: 감독은 장부에 적고 관리자 입력의 예산 합 한도에 이 값의 두 배를 더한다(입력 하나가 PR과 이슈를 하나씩 읽힐 수 있다). 사용량은 역할 프로그램이 이 값과 상관없이 제 고정 상한(`src/reader/limits.ts`의 `READER_LIMITS.tokens`)으로 판정한다 | 차트(격리 읽기를 켜는 값) | 위와 같음(기한의 7분 조건은 빼고). 역할의 고정 상한보다 작아도 91 |
| `OLIVE_PULL_REVIEW_ASSIGN_DEADLINE_MS` | 공개 PR 리뷰의 배정 시각부터 실행의 기한까지(ms). 권하는 값은 `1320000`(22분)이다. 20분(`1200000`)보다 커야 한다: 역할이 내놓은 상한(`src/reviewer/pull-limits.ts`의 `PULL_LIMITS`)이다. 이 시간 동안 다른 작업자도 기다린다 | 차트(공개 PR 리뷰를 켜는 값) | 공개 PR 리뷰 꺼짐. 둘 가운데 하나만 있거나, 1~9자리 양의 정수가 아니거나, 20분 이하이거나, 진단이 꺼져 있으면 91 |
| `OLIVE_PULL_REVIEW_RUN_TOKENS` | 공개 PR 리뷰 실행 하나의 예산(토큰). `100000` 이상이어야 한다: 가장 큰 리뷰 한 번의 어림 68,000에 여유를 둔 값(`src/supervisor/runtime/review-assign.ts`의 `REVIEW_RUN_TOKENS_MIN`)이다. 감독은 장부에 적고 관리자 입력의 예산 합 한도에 더한다. 도는 동안의 사용량은 감독이 강제하지 않는다 | 차트(공개 PR 리뷰를 켜는 값) | 위와 같음(기한의 20분 조건은 빼고). `100000`보다 작아도 91 |

서명 키는 경로만 환경에서 읽고 PEM 값은 감독에만 붙인 Secret 파일에서 읽는다(아래 "공개 저장소"). 실제 현관의 키 둘도 같다: 환경은 파일 경로만 주고, 키 내용은 기록·오류 글에 싣지 않는다.

### 시험 현관 대역

현관(O08)이 없는 시험 클러스터에서 감독이 복원 5단계를 마치고 접수를 열게 하는 현관 포트다(D-109). 코드는 `src/supervisor/frontdoor/test-double.ts`, 고르는 곳은 진입점(`frontDoorFor`), 장부에 입력을 넣는 곳은 조립(`boot.ts`의 `admitTestInput`)이다.

- **켜기:** 감독 환경 `OLIVE_TEST_FRONTDOOR=on`이고 `OLIVE_TEST_JOBS=on`이며 `OLIVE_ENVIRONMENT`가 시험 클러스터 이름 **`vm`**(`test-double.ts`의 `TEST_FRONT_DOOR_ENVIRONMENT`, homelab VM 값의 클러스터 이름과 같다)과 글자까지 같을 때만이다(D-125). 감독이 아는 "시험 값"의 표시는 이 둘이다. 하나라도 아니면 운영 값으로 보고 아무 파일도 읽기 전에 **91**이다(`VM`·` vm`처럼 대소문자나 앞뒤 공백이 다른 이름도 고쳐 읽지 않고 91). 운영 값에서 켠 것을 차트 쪽에서 거절하는 CI는 뒤 homelab PR의 일이고 아직 없다(아래 "감독 관리 통로"). 둘 다 시험 값 전용이고, 대역은 시험 작업 넣기(`test-job`)가 쓸 소유자 입력을 만드는 짝이다. 고른 현관은 기동 기록 첫 줄 `front_door mode=absent|test_double`에 남는다.
- **대역이 만드는 것(D-76의 시험 값 한정 예외):** 권위 정지 기록 `{ generation: 0, stopped: false }`, 이웃 행 둘(`front-door` 계약 `olive-control/v2`, `observation-relay` 계약 `olive-control/v1`, 둘 다 정책 맞음), 시험 소유자 입력 하나(요청 ID `00000000-0000-4000-8000-000000000109`, 출처 `test-front-door`, 원문 참조 `test-front-door/<같은 ID>`, 만료는 처음 넣은 시각 + 168시간). 게시 결과는 만들지 않는다(늘 모름).
- **장부의 정지가 이긴다:** 정지 기록은 세대 0이라, 장부에 같은 세대의 정지나 더 높은 세대가 있으면 장부의 기록이 남는다(`Ledger.mergeStop`). 대역은 정지를 풀거나 세대를 올리지 못하고, 정지를 내는 길도 없다.
- **입력을 넣는 차례:** 5단계의 허가를 받아들인 뒤, 주기의 박자 밖(답 처리 뒤)에서 입력을 만들고(장부 시계) 데이터 사본 → `enqueueInput` 얻기 → 문(접수 문, 그 뒤 끝 차례가 아님을 맨 끝에) → 호출 하나다. 장부가 받으면(`created`·`existing`) 그 프로세스에서는 다시 넣지 않고, 거절이면 다음 주기에 다시 본다. 같은 요청 ID라 감독이 다시 떠도 줄은 하나다. 기록 `front_door_test_input outcome=…`에 남는다.
- **배정이 보는 출처:** 대역일 때 진입점의 `originOf`는 출처 `test-front-door` 하나만 `admin`으로 본다(그 밖은 모름, D-109가 D-101의 남은 질문을 정함). 배정 정책의 등록행·기대 revision·고정 계정·자격 판은 채우고(고정 계정은 `OLIVE_ACCOUNT_NAME`이 없거나 빈 값일 때만 빈 목록이다, D-126), 실행 계획·요청 한도·배정 전 사실은 시험 배정 값(아래)이 채운다. 배정 전 사실 다섯은 고정 T1 부탁(아래)일 때만 채워지고, 그 밖의 부탁은 앞 실행 사실이 `true`면 `refused`/`prior_run_end_unconfirmed`, `false`면 다섯 이름, 실행·점유 읽기 실패면 여섯 이름의 `evidence_missing`으로 보류된다.
- **시험 작업 넣기와 함께:** `test-job`의 `owner`에 위 요청 ID를 넣는다. 원문 만료가 지나면 `owner_inactive`(1)이고, 같은 요청 ID라 다시 넣어도 만료가 바뀌지 않는다. 새 장부로 다시 시작한다.
- **함정:** 대역이 만든 정지 아님 기록과 입력은 그 장부에 남는다. **같은 시험 장부를 나중에 실제 현관과 쓰지 않는다.** 실제 현관으로 옮길 때는 새 장부로 시작한다.

### 실제 현관

현관(O08)을 감독에 실제로 붙이는 선택이다. 코드는 진입점(`src/main/supervisor.ts`의 `settingsFromEnv`·`liveFrontDoorFrom`), 키 포트(`src/supervisor/frontdoor/keys.ts`), 조립(`boot.ts`의 `LiveFrontDoor`, `src/supervisor/runtime/boot.md` 정한 것 12)이다.

- **켜기:** `OLIVE_LIVE_FRONTDOOR=on`이고 `OLIVE_ENVIRONMENT`가 실제 현관을 받는 클러스터 이름의 닫힌 목록 **`vm`(시험 클러스터)·`prod`(운영)**(`src/main/supervisor.ts`의 `LIVE_FRONT_DOOR_ENVIRONMENTS`)의 하나와 글자까지 같을 때만이다(D-202·D-229). 목록 밖 이름이거나 시험 현관 대역(`OLIVE_TEST_FRONTDOOR=on`)과 함께면 아무 파일도 읽기 전에 **91**이다. 잘못 켠 값을 조용히 받지 않으려고 목록을 닫아 둔다. `prod`는 homelab 운영 값의 `cluster.olive.registryEnvironment`와 글자까지 같아야 한다(실제 현관을 켜면 목록 밖 이름은 91이다). **함정:** `vm`도 목록에 있어 운영 값이 `vm`으로 잘못 가면 이 이름 검사는 통과한다. 이 오설정은 homelab 차트 CI가 시험 클러스터 밖 감독의 `OLIVE_ENVIRONMENT=vm`을 거절해 막는다. `OLIVE_TEST_JOBS`는 보지 않는다(실제 현관은 지어낸 값이 아니다). 고른 현관은 기동 기록 첫 줄 `front_door mode=live`에 남는다.
- **시험 길은 `vm` 하나뿐이다:** 시험 현관 대역(`OLIVE_TEST_FRONTDOOR`)과 시험 고정 답(`OLIVE_TEST_REPLY`)은 위 목록이 아니라 시험 클러스터 이름 `vm`(`TEST_FRONT_DOOR_ENVIRONMENT`) 하나만 받는다. 그래서 `prod`에서 실제 현관을 켜도 두 값의 `on`은 91이다(운영에 시험 길을 열지 않는다).
- **키(D-200):** 진입점이 `OLIVE_FRONTDOOR_KEY_FILE`(현관 공개 키)·`OLIVE_V2_SIGNING_KEY_FILE`(감독 v2 개인 키) 두 파일을 이 차례로 한 번 읽어 `KeyObject`로 바꾸고, 링크에 넘길 두 포트(`frontDoorKey`·`seal`)를 만든다. 읽지 못함·빈 파일·UTF-8 아님·꼴 틀림(공개 자리의 개인 키 PEM, Ed25519 아님)은 `환경 <이름>의 키를 쓸 수 없다(<사유>)` 한 줄과 **91**이다. 빈 키로 뜨지 않는다. 감독 v2 키는 v1 서명 키와 따로인 새 키이고(구현 값 I-3), 같은 키인지는 감독이 보지 않는다(키를 만들고 넣는 쪽의 일).
- **조립에 넘기는 것:** 필수 이웃은 현관 하나(`front-door`, D-222. 관측 중계가 감독에 붙는 길이 생기면 그 조각에서 다시 넣는다), 배정의 출처는 계약의 출처 이름 둘(`admin`·`alert`, `frontDoorOriginOf`), 현관 네임스페이스(`OLIVE_FRONTDOOR_NAMESPACE`, 연결 서버의 현관 신원 대조).
- **현관 답 기다림:** 링크가 현관에 묻는 답(정지 기록·작업 조회)은 복원 단계 기한(30초)보다 5초 짧은 25초까지 기다린다. 붙었지만 답하지 않는 현관이면 1단계(정지 기록)는 모름이고 다음 주기에 같은 단계를 다시 부른다(재시작 없음). 4단계(작업 조회)는 답 없는 게시를 `unknown`으로 적고 넘어가며, 게시 여럿이 기한 하나를 나눠 쓰므로 둘 이상이 멎으면 단계 기한을 넘겨 96이다(`boot.md` "현관(O08)").
- **운영 연결은 olive 밖의 허용도 필요하다:** 감독 env와 현관 재료는 homelab 차트의 `frontDoor.live`가 렌더한다. 운영 연결에는 homelab 차트 CI와 봇 링크의 운영 이름 허용도 필요하다(둘 다 실제 현관을 시험 클러스터 이름에서만 받는다).
- **출력 생산자는 셋이다:** 출력 송신기(`src/supervisor/frontdoor/outputs.ts`)와 감독이 스스로 만든 답 글을 저장·등록하는 내부 연산(`src/supervisor/frontdoor/reply-candidates.ts`, D-233, 장부 판 17)을 부르는 곳은 시험 클러스터의 고정 답 도구(아래 "시험 고정 답"), request_reply 처리기 후보(`src/supervisor/frontdoor/reply-tool.ts`), 고정 안내(`src/supervisor/frontdoor/blocked-notice.ts`. 쓸 계정이 없다는 안내는 `OLIVE_ACCOUNT_SWITCHING=on`일 때만, 앞 세션이 끝맺지 못한 말의 안내는 늘) 셋이다. 처리기 후보와 그 다시 내기 루프(`src/supervisor/frontdoor/output-retry.ts`)는 세션 정책과 실제 현관이 함께 있을 때만 조립에 이어진다(세션 실행기의 `tool_call` 처리, `src/supervisor/runtime/boot.md` "세션 입출력 받기·보내기", `test/supervisor/frontdoor/outputs.test.ts`의 정적 시험). 게시 도구의 처리기(`src/supervisor/frontdoor/publication-tool.md`)도 송신기를 만들고, 작성과 자체 리뷰가 모두 켜졌거나 공개 PR 리뷰가 켜진 감독에만 이어진다. 기본은 꺼짐이라 게시 후보는 나가지 않는다. 지우기 확인을 부탁하는 도구의 처리기(`src/supervisor/frontdoor/erase-tool.ts`)도 송신기를 만들고, 세션 정책과 실제 현관이 함께 있으면 늘 이어진다. 부르는 것은 인자 `ask-forget`을 켠 본체뿐이다(아래 "지워 달라는 말"). 현관의 후보 내용 조회는 자체 등록, 작업자 결과 보고, 낸 게시 후보(변경 묶음, 공개 PR 리뷰의 내용) 세 갈래로 판정한다(`src/contract/v2.md` "후보 내용 조회", `boot.md`).
- **답 글은 봇의 공개 검사가 막을 꼴을 가려 나간다:** 봇은 Discord에 올리기 전에 글을 검사하고, 하나라도 걸리면 답 전체를 버린다. 그래서 request_reply 처리기가 답을 보관하기 전에 `src/supervisor/frontdoor/public-check.ts`를 지난다. 진단 설정과 무관하게 늘 한다. 가린 뒤 봇과 같은 판정의 사본으로 다시 보고, 그래도 걸리면 안내 글을 낸다. 관측 중계와 진단 메모는 이것을 지나지 않는다(진단은 파드 주소를 봐야 한다).
  - **가려서 내는 것:** 이메일, 사설 IP, `/home/`·`/Users/`·`/root/` 경로, 17~20자리 숫자, tailnet 이름과 주소를 `[masked:종류]`로 바꾼다. 이런 값이 든 답에서는 접속 정보(`사용자:비밀번호@주소`)의 `@` 앞도 통째로 가린다.
  - **답 전체가 안내 글이 되는 것:** GitHub 토큰, `sk-` 키, 개인 키의 머리줄, `"refresh_token":` 칸 가운데 하나라도 있는 답이다. 봇의 꼴은 비밀의 머리나 이름만 짚으므로 그 자리만 가리면 나머지가 나간다. 조각으로 쪼갠 tailnet 이름과 주소, 비밀번호에 `/`나 `@`가 든 것처럼 어디까지인지 알 수 없는 접속 정보도 같다. `https://…/pkg@1.2.3`처럼 경로에 `@`가 든 주소도 이것과 구별되지 않는다.
  - **비밀 검사를 이은 조립:** 비밀 검사가 앞에서 토큰과 개인 키를 `[masked:credential]`로 가리므로 그런 답은 나머지가 나간다. `"refresh_token":"[masked:assignment]"`는 이름이 남아 안내 글이 된다.
  - **구별하지 못하는 것:** 봇의 꼴이 글자만 보므로 네 자리 버전 `10.1.2.3`은 `[masked:private_ip]`, 나노초 시각은 `[masked:long_number]`로 나간다.
  - **사본이 모르는 것:** 봇 정책의 내부 표식(`internalMarkers`)과, 봇이 1,800자로 나눈 쪽의 끝에서 21자리 이상의 숫자 따위가 잘려 생기는 꼴이다. 여기 걸린 답은 봇이 막고, 관리자에게 알리는 것도 봇의 일이다.
  - **두 저장소의 대조:** 표본 `contracts/fixtures/public-check/samples.json`의 `bot` 칸은 봇의 코드가 낸 판정이다. 이 저장소의 시험은 사본의 판정을, 봇 저장소의 시험은 제 판정을 이 칸과 견준다. 규칙을 고치면 그 차이를 드러내는 표본을 함께 더하고, 바뀐 파일을 두 저장소에 바이트 그대로 둔다. `text`가 배열이면 이어서 읽는다(공용 빌드의 공개 금지 검사가 가짜 값을 진짜로 보지 않게 나눠 적었다).
- **함정:** 시험 현관 대역을 쓰던 장부를 실제 현관과 쓰지 않는다(위 "시험 현관 대역"의 함정).

### 시험 고정 답

시험 클러스터에서 실제 현관이 감독의 답 글을 끝까지(후보 조회 → 봇의 조립·발송) 확인하게 하는 시험 도구다(D-233). 코드는 진입점(`settingsFromEnv`의 `OLIVE_TEST_REPLY`), 도구(`src/supervisor/frontdoor/test-reply.ts`), 조립(`boot.ts`의 `testReplyOn`), 장부 판 18(`0018-frontdoor-test-reply-marks`)이다.

- **켜기:** `OLIVE_TEST_REPLY=on`이고 `OLIVE_ENVIRONMENT`가 시험 클러스터 이름 **`vm`**과 글자까지 같고 실제 현관(`OLIVE_LIVE_FRONTDOOR=on`)이며 시험 현관 대역이 꺼졌을 때만이다. 하나라도 아니면 아무 파일도 읽기 전에 **91**이다. `OLIVE_TEST_JOBS`를 요구하지도 켜지도 않고 관리 소켓 명령도 그대로다(`test-reply` 명령은 없다). 켜졌는지는 기동 기록 `test_reply mode=on|off`에 남는다. 실제 현관을 받는 운영 이름(`prod`)에서도 이 값의 `on`은 91이다(위 "실제 현관"의 "시험 길은 `vm` 하나뿐이다").
- **하는 일:** 허용 기간에 실제 현관에서 새로 `queued`로 확정된 `admin` 입력 한 건마다 고정 문구 하나(`{"v":1,"text":"시험 답입니다."}`, 37바이트)의 답 글을 그 입력에 낸다. 자유 문구·목적지·작업자·모델을 받지 않는다. 입력을 적용하는 트랜잭션에 대기 표식(판 18: 그때의 두 세대, 호출 키, 한 번 배정한 출력 `job_id`)을 함께 적고, 수신 처리는 바로 `job_status`로 답한다. 링크 밖의 처리 루프(박자 주기, 한 바퀴 4건까지)가 표식으로 답 글 내부 연산을 부른다. 허용 전에 받은 입력(과거 대기열)·`alert` 입력·재전달·`refused`에는 표식이 없다. 고정 안내와는 한 말에 하나만 나간다: 먼저 등록된 쪽이 있으면 다른 쪽은 그 말을 고르지 않는다.
- **내는 조건:** 지금 링크가 인증·`agreed`이고 조립의 접수 문이 열려 있을 때(복원 완료·정지 없음·끝내는 중 아님)만이다. 실행 직전에 입력(같은 현관·기한·취소·잊음)과 두 세대가 표식 그대로인지 다시 본다. 세대가 바뀌었거나(정지·풀기 뒤) 입력이 닫혔으면 내지 않는다. 다시 낼 때는 표식의 `job_id`로 묻고(`job_lookup`) 현관이 모를 때만 같은 본문을 다시 싣는다. 현관이 확정하지 않았거나(`pending`) 답이 없으면 그 표식의 다음 조회와 기록 줄을 1, 2, 4, … 박자 간격(상한 64박자, 운영 박자로 약 1분)으로 미루고, 결과 갈래가 바뀌면 1박자부터 다시 센다. 재시작 뒤 첫 조회는 바로 한다. 재시작 뒤에도 허용과 링크가 모두 유효할 때만 같은 표식을 이어 간다.
- **함정:** 장부 판 18은 한 방향이다. 판 18 장부를 예전 이미지로 열지 않는다(`too_new`). 시험 허용을 끌 때는 판 18을 아는 이미지에서 값만 끈다.

**제거 순서(운영 절차).**

1. VM 전용 이미지 digest와 `OLIVE_TEST_REPLY=on`을 사람 PR로 VM 값에만 적용한다(운영 값에서 켠 것을 거절하는 차트 CI는 homelab의 일).
2. 합성 입력 → 고정 답 → 봇의 후보 조회·발송 영수증, 정지·재시작에서의 동작을 기록한다.
3. VM 값에서 `OLIVE_TEST_REPLY`를 지우거나 `off`로 바꾸는 사람 PR을 적용한다. **끈 감독은 남은 미완료 표식을 읽지 않을 뿐 봉인하지 않는다**(장부 줄은 지우지 않고, 끈 구간을 가르는 칸도 없다). 입력 원문 만료(최대 168시간) 전에 같은 세대로 다시 켜면 새 감독이 그 열린 표식을 이어 늦은 답 글을 낸다(정지·풀기로 세대가 바뀐 표식은 내지 않는다). 그래서 이 단계 뒤에는 되돌리기 PR을 포함해 다시 켜지 않거나, 다시 켤 때 그 늦은 답을 받아들인다. 재접속·재개방 뒤 새 시험 출력(`reply_candidate`·`job_lookup`)이 0인지 확인한다.
4. 그 뒤의 olive PR에서 이 도구(`test-reply.ts`), 환경 이름, 조립의 두 호출, 차트 값과 그 허용 경로를 지운다. 판 18의 표와 이관은 남긴다(판은 되돌리지 않는다). 공용 저장·등록·조회·이관·기존 작업 대조와 만료 정리는 O10이 이어 쓴다.
5. 이관된 장부에는 예전 이미지를 되돌려 열지 않는다. 판 18을 이해하는 이미지에서 스위치를 끈 상태로 계속 쓴다. 후보 해제·운영 연결 PR과 시험 권한 제거는 따로 확인한다.

### 시험 배정 값

시험 클러스터의 시험 작업 하나가 배정까지 갈 수 있게, 배정 정책의 빈 칸 셋(실행 계획·요청 한도·배정 전 사실)을 시험 값에서만 채운다(O-D). 코드는 `src/supervisor/runtime/test-assign.ts`, 실행 계획·요청 한도를 넣는 곳은 진입점(`settingsFromEnv`), 사실 공급자를 고르는 곳은 조립(`boot.ts`, 설정 `testAssign`)이다.

- **켜기:** `OLIVE_TEST_JOBS=on`일 때만이다(시험 현관 대역의 켜짐과 따로 본다). **운영 값(없음·빈 값·`off`)에서는 바뀐 것이 없다:** 실행 계획 없음, 요청 한도 `{ admin: 0, alert: 0 }`(배정 박자가 `policy_rejected`), 배정 전 사실은 모두 모름. 기동 기록 `test_assign mode=off|on plans=<수> requestBudget=admin:<수>,alert:<수>`에 남는다(`test/entrypoints.test.ts`).
- **T1 역할은 진단(`diagnosis`)이다.** D-118의 고정 프로그램(모델 없음)을 돌린다. 고정 계정의 방식이 구독 하나라(`OLIVE_ACCOUNT_NAME`, D-126) 구독을 받는 역할이어야 하고(`roles/policy.ts`의 방식 목록), 진단은 작성 역할(`code_author`)이 아니다. 실행 계획은 이 역할 하나뿐이다. 다른 역할의 부탁은 고정 T1 부탁이 아니라서 그보다 앞의 배정 전 사실에서 멈춘다: 앞 실행 사실이 `true`면 `refused`/`prior_run_end_unconfirmed`, `false`면 다섯 이름, 실행·점유 읽기 실패면 여섯 이름의 `evidence_missing`으로 보류된다.
- **시험 숫자(T1 실측 뒤 조정):** 한 자리(`TEST_ASSIGN_NUMBERS`)에서만 정한다.

| 값 | 시험 숫자 | 까닭과 함정 |
|---|---|---|
| 실행 예산 | 1,000 토큰 | 고정 프로그램은 모델을 부르지 않아 쓰지 않는다. 장부가 1 미만을 시작하지 않는다 |
| 요청 한도(D-105) | `admin` 1,000, `alert` 1,000 토큰 | 시험 작업은 모두 대역의 같은 소유자 입력에 묶여, 한 장부에서 시작하는 실행이 하나다(D-119: 다음 바퀴는 새 장부). `alert`는 `planNext`가 두 출처 모두 양수를 요구해서 두고 쓰이지 않는다 |
| 기한 | 배정 시각 + 600,000ms(10분) | 입력 만료가 더 이르면 고르기가 만료로 자른다 |
| snapshot digest | `olive-test-assign/no-snapshot`의 SHA-256 | "snapshot 없음" 표지다. 장부·실행기는 대조하지 않는다. **함정:** snapshot을 실제로 읽는 역할 프로그램을 이 값으로 돌리면 실행 줄이 없는 출처를 적는다 |

- **배정 전 사실:** `prior_run_end_unconfirmed`(앞 실행의 종료 미확인)는 장부 `listRuns`·`slotHolds`로 판정한다. 작업자 실행이 `preparing`·`running`·`stopping`·`unknown_running`(종료 영수증 전)이거나 재시작 복원이 남긴 작업자 자리의 점유 관측이 있으면 `true`(거절), 둘 다 없음을 끝까지 읽었으면 `false`다. 읽기가 모름·던짐이거나 줄의 종류·상태·점유 칸이 장부의 값이 아니면 비운다(모름). 세션 실행은 보지 않는다. 부탁마다 새로 읽는다. 나머지 다섯(`role_purpose_not_allowed`·`source_not_pinned`·`self_repo_write`·`external_code`·`self_fix_basis_closed`)은 판정할 원천이 감독에 없다: 역할·목적 정책 표가 없고(도구 처리기의 `judge`는 본체 경로), 원본 고정을 확인하는 장부 연산이 없고(`inputPinned`는 늘 모름), 부탁에 대상 저장소·외부 코드 칸이 없다.
- **고정 T1 부탁만 다섯을 지난다(D-130):** 부탁이 아래 고정 T1 부탁(`TEST_T1_REQUEST`)과 칸마다 같을 때만 다섯을 `false`(해당 없음)로 채운다. 대기 목록의 항목(소유자·역할·digest)과 장부 `readToolRequest`로 다시 읽은 부탁 줄(참조·소유자·재시도 키·역할·목적·원본 참조·digest)을 둘 다 대조하고, 하나라도 다르거나 읽기가 모름·던짐·꼴 틀림이면 다섯을 비운다(고르기가 `evidence_missing`으로 보류). **재시도 키도 고정이다:** 장부는 (소유자, 키)가 다른 줄을 내용이 같아도 별도 부탁으로 적으므로, 키를 보지 않으면 키만 바꾼 부탁이 여럿 다섯을 지난다. **앞 실행을 모르면 다섯도 비운다:** `listRuns`·`slotHolds` 읽기가 모름·던짐·꼴 틀림이면 고정 부탁이어도 여섯 모두 비우고 부탁 줄을 읽지 않는다. **알고 정한 것:** D-118(모델 없는 고정 프로그램)을 근거로 시험 값에서 이 안전 검사 다섯을 실제로 하지 않고 건너뛴다. 운영 값의 사실은 그대로 모두 모름이다.

| 칸 | 고정 T1 부탁의 값 |
|---|---|
| `owner` | `00000000-0000-4000-8000-000000000109`(시험 현관 대역의 소유자 입력) |
| `dedupeKey` | `t1-fixed-program`(관리 명령의 `key` 자리) |
| `role` | `diagnosis` |
| `purpose` | `t1_fixed_program` |
| `sourceRef` | `test-front-door/00000000-0000-4000-8000-000000000109`(대역 입력의 원문 참조) |
| `inputDigest` | `921cb0367f6529305ab67ccde99dcf9e5629777718b3d9f309d32c052502b5aa`(고정 표지 `olive-test-assign/t1-input`의 SHA-256) |

- **고정 T1 부탁을 넣는 명령:** `homelab olive test-job 00000000-0000-4000-8000-000000000109 t1-fixed-program diagnosis t1_fixed_program test-front-door/00000000-0000-4000-8000-000000000109 921cb0367f6529305ab67ccde99dcf9e5629777718b3d9f309d32c052502b5aa --apply`. CLI는 값 여섯을 꼴만 걸러 그대로 넘기고 감독의 `test-job`(아래 "감독 관리 통로")이 그대로 장부에 적으므로 이 값이면 고정 부탁이 된다. 재시도 키(둘째 값)도 이 값 그대로다. **다시 부르기:** 넣은 부탁이 아직 대기 중일 때 같은 명령을 다시 부르면, 관리 명령이 활성 대기 한도(1)를 같은 줄 조회보다 먼저 보므로 `limit`(1)이고 새 줄은 없다. 대기가 한도 아래일 때 다시 불러 장부가 같은 (소유자, 키)·같은 내용의 줄을 찾으면 `existing`(0)이다(아래 "같은 키로 다시 부르기"). 다음 바퀴는 새 장부로 한다(D-119). **값 하나라도(재시도 키 포함) 다르면** 다섯 사실이 비고, 고르기는 `true`인 사실을 누락보다 먼저 보므로 결과가 앞 실행 사실로 갈린다: 앞 작업자 실행의 종료 미확인이 `true`면 `refused`/`prior_run_end_unconfirmed`, `false`면 `evidence_missing`(다섯 이름) 보류, 실행·점유를 읽지 못하면(모름·던짐·꼴 틀림) `evidence_missing`(여섯 이름) 보류다. 어느 쪽이든 배정하지 않는다. **함정:** 고정 값을 바꾸면 이 명령도 함께 바꾼다.
- **그다음:** 고정 T1 부탁은 배정 전 사실을 지나 실행기·계정·자격 고르기로 간다. 그 판정은 위 "배정이 보는 출처"의 배정 정책 값(등록행·기대 revision·고정 계정·자격 판)이 한다.

### 감독을 다시 띄우기 전에

**감독이나 세션 파드를 다시 띄우면 본체가 답을 쓰고 있던 말은 답 없이 끝난다.** 역할을 켜거나 끌 때도, 이미지만 바꿀 때도 같다. 말은 본체에 들어간 때 처리한 것으로 적힌다. 새 세션이 열리면 감독이 그 말에 "대화가 새로 시작돼 이 말의 답을 끝내지 못했어요."로 시작하는 안내를 하나 낸다(`src/supervisor/dispatch/session-loop.md` "앞 세션이 끝맺지 못한 말의 안내"). **시작 구분이 꺼져 있으면(아래 "시작 알림의 목적") 시작만 알리고 끊긴 말에는 이 안내가 없다.** 다시 뜬 감독은 앞 세션을 정지한 뒤 새 세션에 그다음 말부터 준다(`src/ledger/restore.ts`, `test/e2e/session-roundtrip.test.ts`의 갈래 4). 아직 보내지 않은 말은 새 세션이 받는다. **보내는 중이던 말은 본체에 닿지 않았어도 넣은 것으로 칠 수 있어, 그 답도 나오지 않을 수 있다.**

- **멈추기:** 첫 교체 전부터 마지막 교체까지 새 부탁을 보내지 않는다. 대신 막아 주는 관리 명령은 없다(`src/supervisor/admin/protocol.ts`의 `ADMIN_COMMANDS`). 경보가 보낸 입력은 이것으로 멈추지 않는다. 교체 직전에 아래를 다시 보고, **교체 앞뒤로 들어온 경보와 말은 현관의 최종 답과 하나씩 견줘 답이 없는 것은 다시 부탁한다.** 확인한 직후에 들어온 것까지 막는 방법은 없다.
- **최종 답이 나왔는지는 현관에서 본다.** 보낸 말마다 답이 있어야 한다. **함정:** 작업자에게 맡긴 말은 "시작했다"는 알림이 먼저 나온다. 그것은 최종 답이 아니다.
- **진행 중인 답이 있는지 보여 주는 관리 명령은 없다.** `status`, `holds`, `runs`에서 세션은 쉴 때도 답을 쓸 때도 같은 `running`이다. 작업자가 끝나고 본체가 답을 쓰는 동안에는 대기와 작업자 줄이 이미 비어 있다.
- **기록으로는 두 줄을 견준다.** 감독의 `session_receipt` 가운데 `kind`가 `applied`인 줄은 말 하나를 처리한 것으로 적은 때다. 세션 실행기의 `정상으로 끝난 턴의 보고를 받아들였다`(`src/session/input.ts`의 `TURN_ACCEPTED`)는 그 말의 턴이 정상으로 끝난 때다. 마지막 `applied` 뒤에 이 줄이 있고, 그 뒤에 새 `session_input`(`kind`가 `sent`)이 없으면 그때까지 보낸 말은 끝난 것이다. 새 `sent`가 있으면 그 말의 최종 답까지 기다린다. 턴이 오류로 끝났거나 본체에 넣지 않고 안내 글로 답한 말에는 이 줄이 없다. 답이 현관에 닿았는지는 이 줄로 알 수 없다.

### 진단 배정

관리자의 질문을 진단 작업자에게 맡기는 길을 켠다. 설명은 `src/supervisor/runtime/diagnosis-assign.md`(숫자와 배정 전 사실)와 `src/supervisor/runtime/worker-tool-wiring.md`(도구와 답 쥐기)다.

- **켜기:** 환경 `OLIVE_DIAGNOSIS_*` 일곱을 모두 넣고, 등록표에 활성 진단 실행기를 둔다. 대상은 `diagnosis`(`src/supervisor/roles/policy.ts`)이고 `instance`는 다른 활성 실행기와 겹치면 안 된다. 일곱이 모두 비면 대화만 되고 작업자 도구 넷은 `unknown_tool`이다.
- **켜거나 끄기 전에:** **새 부탁을 멈추고, 진행 중인 말의 최종 답이 모두 나온 뒤에 감독이나 세션 파드를 다시 띄운다.** 마지막 교체까지 멈춘 채로 둔다. 기다리지 못한 말은 답 없이 끝나므로 교체 뒤에 다시 부탁한다. 보는 법은 위 "감독을 다시 띄우기 전에"에 있다.
- **올리는 차례:** 감독과 작업자의 이미지 → `stdin: "brief"`가 든 진단 프로필(새 revision, `OLIVE_PROFILE_REVISIONS`도 같은 값) → 본체 이미지와 `OLIVE_DIAGNOSIS_*`. 끌 때는 거꾸로다.
- **시험 작업과 함께 켜지 않는다:** `OLIVE_TEST_JOBS=on`이면 91이다. 같은 역할의 실행 계획이 둘이 된다.
- **켜면 대화의 답 글도 비밀 검사를 지난다.** 비밀로 보이는 값은 `[masked:…]`로 나가고, 가릴 자리를 짚지 못하면 안내 글이 대신 나간다. 코드 이야기의 `token = …` 꼴도 가려진다. 봇이 막을 꼴의 검사는 켜지 않아도 한다(위 "출력 생산자" 아래).
- **기록:** `diagnosis_assign`(숫자), `worker_tools`(이었는가, 활성 진단 실행기 수), `worker_cancel`(취소의 전달). 질문과 메모의 글은 어느 기록에도 없다.
- **종단 시험:** `test/e2e/diagnosis-roundtrip.test.ts`.

### 진단 메모 보관

`OLIVE_MEMO_KEEP=on` 이면 완료된 진단의 메모가 `OLIVE_RESULT_DIR` 아래 `memos/` 에 30일 남는다. 무엇을 싣고 빼는지, 언제 사라지는지는 `src/supervisor/memos/memos.md` 에 있다. 본체가 메모를 찾게 하려면 아래 "지난 일 찾기" 를 켜고, 앞의 진단을 자세히 묻는 말에도 메모를 찾게 하려면 본체 init의 인자 `memos` 까지 켠다.

- **켜는 순서:** ① 감독에 `OLIVE_MEMO_KEEP=on`. 지난 일 찾기까지 켠 감독이면 기록 `search_memory_tool` 의 `memos` 가 `true` 인지 본다. ② 본체를 이 인자를 아는 판으로 올린다. ③ 본체 init의 인자 `search-memory` 바로 뒤에 `memos` 를 더하고 세션 판도 새로 올린다. ①만 하면 앞의 진단을 자세히 물을 때 메모가 있어도 남아 있지 않다고 답할 수 있다. ③을 먼저 하면 물을 때마다 메모를 찾다 거절당하고, 지금은 메모를 보관하지 않아 찾아볼 수 없다고 답한다.

- **켜기 전에:** 결과 볼륨에 최대 16MiB(메모 1,000개)가 더 든다. 볼륨이 꽉 차면 감독이 뜨지 못하므로 여유를 먼저 본다. 원문은 7일이면 지워지지만, 진단이 옮겨 적은 부탁의 말은 그대로든 바꿔 말한 것이든 메모에 30일 남을 수 있다. 처음 켜면 지난 7일 안에 끝난 진단도 담긴다.
- **끄는 순서:** ① 본체 init의 인자 `memos` 를 빼고 세션 판을 새로 올린다. ② 감독을 `purge` 로 띄운다. ③ 기록에 `memo_keep` 의 `outcome=purged` 가 나올 때까지 기다린다. 남은 줄과 파일이 0이라는 뜻이다. 1분에 50개씩 지워 1,000개면 20분쯤이고, 오래 꺼져 있다 떴거나 시계가 뛰었으면 한 시간이 더 걸린다. ④ `off` 로 바꾼다. 바로 `off` 로 바꾸면 남은 메모는 저마다의 30일까지 남는다.
- **결과 볼륨이 꽉 차 감독이 94(`result_dir:unwritable`)로 뜨지 못하면** `purge` 로 띄운다. 쓰기 시험이 실패할 때 메모부터 50개씩 지우고 다시 시험한다. 지우지 못한 메모가 있어도 나머지를 한 번씩 해 보므로, 뜨는 시간이 남은 메모의 수만큼 는다. 그래도 94면 볼륨을 채운 것이 메모가 아니거나, 메모를 지우지 못하거나, 장부에도 쓰지 못하는 것이다: 볼륨을 늘리거나 다른 파일을 치운다.
- **메모를 다시 켜면** 지운 메모 가운데 원문의 기한이 남은 진단은 다시 담긴다.
- **본체 이미지를 되돌리기 전에** 인자 `memos` 부터 뺀다. 이 인자를 모르는 앞 판의 본체 init은 81로 끝나 뜨지 않는다.
- **장부 판 20까지만 아는 감독 이미지로는 되돌리지 못한다:** 메모의 색인이 든 감독이 한 번 뜨면 켜지 않았어도 장부가 판 21 이상이 되고, 판 20까지만 아는 감독은 `too_new` 로 뜨지 못한다(`src/ledger/ledger.md` "마이그레이션"). 지금 감독이 올리는 판과 되돌릴 수 있는 이미지는 아래 "대화에서 배우기"에 있다.

### 지난 일 찾기

관리자가 지난 진단이나 장애를 물으면 본체가 `search_memory` 로 찾아 답한다. 읽기만 한다. 범위와 상한, 모름과 없음의 구별은 `src/supervisor/memory/search-memory.md` 에 있다.

- **원인을 물으려면 메모 보관도 켠다.** 메모 없이 켜면 장애 색인만 찾는다: 기간 안에 진단한 횟수와 진단마다의 때, PR 번호, 결과이고 원인을 적은 글은 없다. 결과는 고친 PR이 병합된 진단에만 있어, 나머지는 기록이 닫혔는지까지만 답하고, 실제로 조사했는지는 말하지 않는다. 메모 범위에는 "보관하지 않음"(`memos_not_kept`)으로 답한다.
- **켜는 순서:** ① 감독에 `OLIVE_SEARCH_MEMORY=on`. 기록 `search_memory_tool` 의 `linked` 가 `true` 인지 본다. `memos` 는 메모 범위까지 찾는지다. ② 세션 실행기와 본체의 이미지도 이 판인지 본 뒤 본체 init의 인자 `search-memory`(차례는 위 "본체 init"의 표). 거꾸로 하면 감독을 켤 때까지 `unknown_tool` 이고 대화는 이어진다.
- **날짜로 찾기(`from`, `to`)와 횟수(`counts`)는** 켜는 값이 따로 없다. 이 칸을 아는 감독을 먼저 올리고 본체를 뒤에 올린다. 되돌릴 때는 본체가 먼저다. 거꾸로 섞인 동안 날짜로 물으면 그 기간은 찾지 못했다고 답한다.
- **끄는 순서:** ① 본체 init의 인자를 뺀다. 뒤에 `memos`, `knowledge`, `remember` 가 있으면 함께 뺀다: 남기면 81로 끝난다. ② 감독의 `OLIVE_SEARCH_MEMORY` 를 뺀다. `OLIVE_KNOWLEDGE=on` 이 있으면 그것도 먼저 또는 함께 뺀다: 남기면 감독이 91로 끝난다(아래 "지식 글 찾기"). 찾기를 꺼도 메모는 남는다: 메모까지 지우려면 위 "진단 메모 보관" 의 끄는 순서를 이어서 한다.
- **이미지를 되돌리기 전에** 인자부터 뺀다. 앞 판의 본체 init은 이 인자를 몰라 81로 끝난다.
- **켜기 전에:** 지난 30일의 메모가 대화에 다시 나올 수 있다. 메모는 검증하지 않은 글이고, 답에는 그렇게 밝히게 되어 있다. 경보로 시작한 턴에서는 찾지 않는다.
- **종단 시험:** `test/e2e/diagnosis-roundtrip.test.ts` 의 "지난 일 찾기".

### 지식 글 찾기

**관리자가 지식 저장소의 `main`에 병합한 글(런북, 배운 것)을 본체가 근거로 찾아 읽는다.** 지난 일 찾기의 범위 `knowledge`이고 스위치는 둘, 기본은 모두 꺼짐이다: 감독의 `OLIVE_KNOWLEDGE`와 본체 init의 인자 `knowledge`. 인자가 없는 본체의 지시와 도구 목록에는 지식 글 이야기가 없다. 판을 언제 고르고 무엇을 쥐는지는 `src/supervisor/knowledge/knowledge.md`에 있다.

- **켜는 순서:** ① 첫 글이 병합돼 있고 현관이 지식 글 조회를 켰는지 본다. ② 감독, 세션 실행기, 본체를 이 범위를 아는 판으로 올린다. 본체는 init이 인자 `knowledge`를 받는 판인지 확인한다: 범위는 알지만 이 인자를 모르는 앞의 판은 ④에서 81로 끝나 뜨지 않는다. ③ 감독에 `OLIVE_SEARCH_MEMORY=on`과 `OLIVE_KNOWLEDGE=on`. 기록 `knowledge_search`의 `linked`가 `true`인지 본다. ④ 본체 init의 인자 `search-memory`와 그 뒤의 `knowledge`(`memos`가 있으면 그 뒤). 현관보다 먼저 켜면 `unknown`이 나고, 감독보다 먼저 본체를 켜면 절차나 규칙을 묻는 말마다 지식 글을 확인하지 못했다는 말이 붙는다.
- **끄는 순서:** 본체 init의 인자 `knowledge`(`remember`가 있으면 함께) → 감독의 `OLIVE_KNOWLEDGE` → 현관의 조회 → 이미지. 현관만 끄면 감독 메모리의 앞 판이 계속 나온다. 지난 일 찾기까지 끄려면 위의 끄는 순서를 따른다.
- **`OLIVE_SEARCH_MEMORY`만 빼면 감독이 91로 뜨지 않는다.** 둘을 함께 빼거나 `OLIVE_KNOWLEDGE`를 먼저 뺀다.
- **글까지 찾아 맞는 것이 없으면 말없이 아는 대로 답한다.** 이 홈랩에서 정한 규칙인 것처럼 말하지는 않는다. 찾지 못했다고 밝히는 것은 지식 글이나 전에 배운 것, 적어 둔 것을 콕 집어 물었을 때이고, 다 보지 못했거나 읽지 못한 것은 묻지 않아도 밝힌다.
- **새 세션의 첫 답 전에 `lessons/always/`의 글을 한 번 읽는다.** 늘 알아야 할 짧은 규칙은 이 폴더에, 필요할 때 찾을 긴 절차는 다른 폴더에 둔다. 감독은 관리자의 말을 세션에 넘기는 순간 읽기를 시작하고, 본체를 `KNOWLEDGE_FIRST_WAIT_MS`까지만 기다리게 한다. 읽지 못해도 답은 나가고, 오류나 모름이었으면 본체가 다음 말에서 한 번만 더 읽는다. 첫 말 뒤의 감독 기록 `knowledge_read`는 감독이 판을 읽은 결과와 걸린 시간(`tookMs`)이고, 본체가 첫 답 전에 그 글을 받았는지는 이 기록으로 알 수 없다. 모델이 이 지시를 지키는지는 시험으로 보이지 못한다.
- **지식 글 찾기를 켠 채 첫 읽기 재시도를 도입할 때는 감독을 먼저 올리고, 되돌릴 때는 본체를 먼저 내린다.** 앞 판 감독은 두 번째 규칙 조회에 4초 상한을 적용하지 않는다.
- **물어 본 세션은 그 뒤 병합된 글을 다음 세션까지 보지 못한다.** 첫 읽기가 있어 대개 그날의 첫 말 뒤에 병합한 글이 그렇다. 세션은 매일 04:00에 바뀐다.
- **병합된 글을 지우려면** 지우는 PR을 병합한 다음 그 지식 글을 물은 대화의 말에 답장으로 "잊어 줘"라고 한다. **봇의 `FRONT_FORGET`이 켜져 있을 때만 듣는다:** 꺼져 있으면 본체가 지울 수 없다고 답한다. 급하면 감독을 다시 띄운다.
- **되돌리기:** 지식 글 찾기는 장부에 남기는 것이 없다. 감독 이미지는 장부의 판이 막지 않는 데까지만 되돌린다(아래 "대화에서 배우기"). 이 환경을 모르는 앞 판의 감독은 `OLIVE_KNOWLEDGE`를 읽지 않는다. 본체는 인자부터 뺀다: 이 인자를 모르는 앞 판의 본체는 81로 끝나 뜨지 않는다.
- **종단 시험:** `test/e2e/diagnosis-roundtrip.test.ts`의 "지식 글 찾기".

### 대화에서 배우기

**관리자가 대화에서 알려 주거나 바로잡은 문장을 30일 동안 쓰고, 지식 저장소에 병합하면 계속 쓴다.** 스위치는 둘이고 기본은 모두 꺼짐이다: 감독의 `OLIVE_LEARN` 과 본체 init의 인자 `learn`. 끈 감독의 도구와 답, 끈 본체의 지시와 도구 목록은 그대로다.

**PR을 만드는 것은 현관이다.** 켠 감독은 현관이 물으면(`learned_fetch`) 병합을 기다리는 문장의 묶음으로 답하고, 현관이 병합 없이 닫혔다고 알린 문장을 닫는다. 현관의 그 기능이 꺼져 있으면 저장한 문장은 PR로 올라오지 않고 30일 뒤에 사라진다. 기동 기록 `learning` 은 세 칸이 모두 `true` 다.

- **도구가 하는 일과 기록 줄은** `src/supervisor/learned/learned.md` 에 있다. 지표가 될 줄(`learned_notes`)은 켜기 전에 homelab의 변환이 알아야 한다.
- **저장된 문장의 정리는 스위치와 상관없이 1분마다 돈다.** 근거가 된 말을 취소하거나 잊은 문장과 그 말을 받은 때부터 30일이 된 문장의 글을 지운다. 무엇이 언제 사라지는지는 `src/supervisor/learned/learned.md` 에 있다.
- **장부 판 21까지만 아는 감독 이미지로는 되돌리지 못한다:** 이 감독이 한 번 뜨면 켜지 않았어도 장부가 판 22가 되고, 판 21까지만 아는 감독은 `too_new` 로 뜨지 못한다(`src/ledger/ledger.md` "마이그레이션"). **되돌릴 이미지는 판 22를 아는 것이어야 한다.**
- **배우기를 끄면** 저장된 문장은 더 쓰이지 않는다. 취소, 잊기, 30일은 그대로 지킨다. 병합된 문장의 파일은 남는다: 끈 감독은 지금 대화가 그 글을 읽었는지 몰라 지워도 되는지 모른다.
- **켠 감독의 지식 글 답에는 배운 문장(`learned`)이 늘 함께 온다.** 관리자가 직접 한 말 가운데 사실과 규칙만 병합 전에 나온다. 관리자가 다르게 말한 글은 근거로 쓰지 말라는 표시가 붙는다. 무엇을 내주고 가리는지는 `src/supervisor/learned/learned.md` 의 "찾기의 답" 에 있다.
- **병합된 배운 글(`lessons/learned.md`)은 켠 감독만 내준다.** 빼거나 잊은 문장의 줄은 가린다. 줄의 꼴이 하나라도 틀리면 그 글이 통째로 빠지고 기록 `learned_page` 에 `malformed` 가 남는다. 끈 감독은 그 글을 내주지 않고, 배운 줄이 하나라도 있으면 `unseen` 으로 센다.
- **병합한 것은 다음 새 대화부터 병합된 것으로 나온다.** 세션은 처음 읽은 판을 끝까지 쓴다.
- **켜는 차례:** 감독의 `OLIVE_LEARN=on`, 그다음 본체 init의 인자 `learn`. 이 저장소의 두 스위치만 적은 것이고, 현관의 스위치는 homelab의 런북이 정한다. 본체만 켜면 모델이 부를 때마다 모르는 도구로 거절된다. **끄는 차례는 거꾸로다.** 이 인자를 모르는 앞 판의 본체는 81로 끝나 뜨지 않으므로 이미지를 되돌리기 전에 인자부터 뺀다. `knowledge` 를 뺄 때도 함께 뺀다.
- **번호와 날짜는 장부에 남는다.** 글은 지워도 번호는 지우지 않는다: 늦게 병합된 PR에서 지운 문장이 되살아나지 않게 한다.
- **`OLIVE_KNOWLEDGE` 만 빼면 감독이 91로 뜨지 않는다.** 둘을 함께 빼거나 `OLIVE_LEARN` 을 먼저 뺀다.

### 기억해 달라는 말

**저장하지 않고 "기억할게요"라고만 답하지 않게 한다.** 본체에는 저장하는 도구가 없다. 오래 남기는 것은 `기억해 둬: 문장` 꼴의 글을 지식 저장소의 PR로 올리는 봇의 몫이고, 봇이 받은 글은 본체에 오지 않는다. 스위치는 본체 init의 인자 `remember`(차례는 위 "본체 init"의 표) 하나, 기본은 꺼짐이다. 바뀌는 것은 지시뿐이다.

- **켠 본체의 답:**
  - 그 꼴이 아닌 "기억해 둬", "기억해줘": 이 대화에서만 기억하고, 답 끝에 안내 한 문장(`src/body/config.ts`의 `REMEMBER_GUIDE`)을 더한다. 옮겨 온 글을 가리키면 저장할 문장을 한 문장으로 써 보인다.
  - `기억해 둬: …` 꼴이 본체에 옴: 봇의 저장하는 길이 꺼진 것이므로 저장하지 못했다고 답한다.
  - 기억해 두라고 한 것을 물음: 답하기 전에 지식 글(`knowledge`)에서 찾는다.
- **켜는 순서:** ① 위 "지식 글 찾기"까지 켠다. ② 본체를 이 인자를 아는 판으로 올린다. ③ 봇의 저장하는 길과 함께 본체 init의 인자 `remember`(`forget`이 있으면 그 앞). 본체만 켜면 안내대로 보낸 글이 저장되지 않고, 본체가 저장하지 못했다고 답한다.
- **끄는 순서:** 본체 init의 인자 `remember` → 이미지. **`search-memory`나 `knowledge`를 뺄 때는 이 인자도 함께 뺀다.** 이 인자만 남기거나 이 인자를 모르는 앞 판의 본체에 주면 81로 끝나 뜨지 않는다.
- **안내 문장을 바꿀 때:** 적힌 꼴은 봇이 저장할 말로 읽는 꼴이어야 하고, "할게요"처럼 봇이 답인지 모르는 글로 세는 말끝을 넣지 않는다(`test/body/init.test.ts`). 모델이 문장을 그대로 옮기는지는 시험으로 보이지 못한다.

### 지워 달라는 말

**지우지 않고 "지웠어요"라고 답하지 않게 한다.** 본체에는 지우는 도구가 없다(`ask-forget`도 확인 버튼을 부탁할 뿐이다). 지우는 것은 관리자가 지울 말에 답장으로 보낸 `잊어 줘`를 받는 봇의 몫이고, 봇이 받은 글은 본체에 오지 않는다. 지시만 있고 코드가 답을 막지는 않는다.

- **모든 본체(스위치 없음):** 저장된 말이나 기록을 지우거나 잊어 달라는 말에 지울 수 없다고 답하고, 지웠다거나 잊었다고 하지 않는다. 앞말은 세션이 바뀔 때까지 대화에 남아 있다. 앞의 부탁이나 조건을 거두거나 바꾸는 말("그 조건은 잊어 줘, B로 봐 줘")은 지워 달라는 말이 아니라서 그대로 따라 답하되, 이때도 지웠다거나 잊었다고는 하지 않는다.
- **인자 `forget`을 켠 본체:** 관리자가 직접 쓴 말이면 봇이 받는 꼴을 안내한다(`src/body/config.ts`의 `FORGET_GUIDE`). 진단 기록, 메모, 올리브의 답에는 안내하지 않는다. `잊어 줘`뿐인 글이 본체에 오면 봇이 받지 않은 것이므로, 지우지 못했다고 답하고 그 세션에서는 더 안내하지 않는다.
  - 따옴표, 백틱, 그림 글자, 말줄임표(…)나 부탁의 인사말이 붙은 "잊어 줘"는 봇이 켜져 있어도 받지 않는다. 다른 글자 없이 그 말만 보내 달라고 한다(`FORGET_BARE`).
  - `remember`도 켰으면, `기억해 둬: 문장`으로 저장한 글에는 `잊어 줘` 대신 지식 저장소의 PR을 닫거나 그 파일을 지우는 PR을 병합하고 새 대화에서 확인하라고 답한다(`FORGET_SAVED`).
- **인자 `ask-forget`을 켠 본체:** 관리자가 직접 쓴 말을 지워 달라고 하면 도구 `ask_forget` 을 인자 없이 부른다. 지울 말은 현관이 고른다: 그 말이 답장이면 가리킨 말, 아니면 바로 앞의 말이다. 현관이 확인 버튼을 보내기로 적었으면(`ok`) 글을 더 내지 않고, 거절하거나 모르면 `FORGET_GUIDE` 로 답한다. 그래서 봇의 버튼만 꺼져 있어도 지웠다는 말은 나가지 않는다.
  - 감독에는 스위치가 없다. 이 인자가 없는 본체의 연결기는 이 도구를 감독까지 넘기지 않는다.
- **한계: 진단 메모를 지우는 길은 안내하지 않는다.** 그 진단을 부탁한 말을 잊으면 메모도 닫히지만(`src/supervisor/memos/memos.md` "언제 사라지는가"), 본체는 메모를 지울 수 없다고만 답한다.
- **켜는 순서:** ① 본체를 이 인자를 아는 판으로 올린다. ② 봇의 `FRONT_FORGET=on`. ③ ②에 바로 이어서 본체 init의 인자 `forget`을 더하고(차례는 위 "본체 init"의 표) 세션 판도 새로 올린다. 봇만 켜 둔 동안에는 봇이 지울 수 있는 말에도 본체가 지울 수 없다고만 답하고, 본체만 켜면 안내대로 보낸 글이 지워지지 않는다.
- **끄는 순서:** 본체 init의 인자 `forget`과 새 세션 판 → 봇의 `FRONT_FORGET` → 이미지. **이 인자를 모르는 앞 판의 본체는 81로 끝나 뜨지 않는다:** 이미지를 되돌리기 전에 인자부터 뺀다.
- **확인 버튼까지 켜는 순서:** ① 위의 셋을 켜고 답장 `잊어 줘`로 지워지는지 본다. ② 봇의 `FRONT_ERASE_ASK=on`. ③ 본체 init의 인자 `forget`을 `ask-forget`으로 바꾸고 세션 판도 새로 올린다. 끄는 순서는 거꾸로다. 급하면 봇의 값만 먼저 꺼도 된다.
- **문장을 바꿀 때:** 적힌 꼴은 봇의 `FORGET`(homelab-bot의 `src/front-intake.ts`)이 받는 꼴이어야 한다. "게요"나 "진단"처럼 봇이 답인지 모르는 글로 세는 낱말을 답에 넣지 않는다(`test/body/init.test.ts`가 봇의 두 식의 사본으로 본다. 봇이 바꾸면 사본도 바꾼다). 모델이 문장을 그대로 옮기는지는 시험으로 보이지 못한다.

### 시작 알림의 목적

**맡긴 일이 끝나기 전에 보내는 첫 알림을 현관이 답으로 읽지 않게 한다.** 스위치는 둘이고 기본은 모두 꺼짐이다: 감독의 `OLIVE_REPLY_START`와 본체 init의 인자 `reply-start`(차례는 위 "본체 init"의 표). 둘 다 켜야 `purpose: "start"`가 나간다. 하나만 켜면 나가는 글은 모두 `answer`다.

- **시작인 것:** `start_worker`로 맡긴 일이 끝나기 전에 그 일로 처음 보내는 알림뿐이다. 결과를 담은 글, 되묻는 글, 맡기지 못했거나 거뒀다는 글은 답이다. 본체가 `request_reply`의 `purpose`에 적고(`src/session/tool-wire.ts`의 `withStarts`), 칸이 없으면 답이다. 연결기와 제어가 내는 실패 글에는 칸이 없다.
- **켜는 차례:** ① `start`를 받는 현관을 배포하고 앞 판의 현관이 모두 내려갔는지 본다. ② 이 감독을 꺼진 채, 이 본체를 인자 없이 올린다. ③ `OLIVE_REPLY_START=on`(기록 `reply_start`의 `mode=on`). ④ 본체 init의 인자 `reply-start`. 이 인자를 모르는 앞 판의 본체에 주면 81로 끝나 뜨지 않는다.
- **끄는 차례:** 감독의 `OLIVE_REPLY_START` → 본체 init의 인자 `reply-start` → 이미지. **현관을 앞 판으로 되돌릴 때는 감독의 스위치를 먼저 끈다:** 받지 않는 현관은 시작 알림을 거절하고, 그 알림은 사람에게 가지 않는다. 감독이 다시 뜨므로 진행 중인 말은 위 "감독을 다시 띄우기 전에"를 따른다.
- **이미 낸 알림은 낸 때의 목적을 따른다.** 스위치를 꺼도 `start`로 낸 것은 `start`로 다시 나가고 내용도 준다(`src/supervisor/frontdoor/reply-candidates.ts`의 `issuedPurpose`). **함정:** 이 함수가 없는 앞 판의 감독으로 되돌리면 그 알림의 내용을 주지 못한다. 현관이나 감독을 되돌리기 전에 스위치를 끄고, 이미 낸 알림이 모두 게시됐는지 본다.
- **본체가 칸을 잘못 적으면:**
  - 답을 `start`로 적음: 글은 그대로 게시되지만 현관이 답으로 세지 않아 완료 표시가 달리지 않는다. 연결기가 그 턴을 한 번 되돌리므로 본체가 같은 답을 한 번 더 보낼 수 있다(되돌리는 글은 이미 답했으면 그대로 끝내라고 한다). 그 말이 세션의 마지막 말인 채 세션이 바뀌면 답을 끝내지 못했다는 안내가 하나 더 나간다.
  - 시작 알림에 칸을 빼거나 `answer`로 적음: 이 기능이 없을 때와 같다. 현관이 글의 낱말로 가르고, 틀리면 일이 끝나기 전에 완료 표시가 달린다.
- **거절:** 켠 감독은 `start`·`answer`가 아닌 `purpose`를 `malformed_argument`로 거절한다. 꺼진 감독은 이 칸을 보지 않는다. 꺼진 본체의 연결기는 이 칸이 든 답을 감독에 넘기지 않고 `unknown_field`로 거절하며 답 호출로 세지 않는다.

### 작성 배정

관리자의 "고쳐 줘"를 작성 작업자에게 맡기는 길을 켠다. 설명은 `src/supervisor/runtime/author-assign.md`다. 결과는 보관한 변경 묶음이고 이 배정은 PR을 만들지 않는다(초안 PR의 부탁은 아래 "자체 리뷰 배정").

- **켜기:** 진단이 켜진 감독에 환경 `OLIVE_AUTHOR_*` 둘을 넣는다. `OLIVE_PROFILE_REVISIONS`에 `code_author` 칸(진단과 같은 값)이, `OLIVE_TARGETS`에 역할 표(`src/supervisor/roles/policy.ts`)가 정한 작성 대상이 없으면 91이다.
- **등록표에 활성 작성 실행기가 없으면** 감독은 뜨고 작성만 꺼진다.
- **켜거나 끄기 전에:** **새 부탁을 멈추고, 진행 중인 말의 최종 답이 모두 나온 뒤에 감독이나 세션 파드를 다시 띄운다.** 마지막 교체까지 멈춘 채로 둔다. 기다리지 못한 말은 답 없이 끝나므로 교체 뒤에 다시 부탁한다. 보는 법은 위 "감독을 다시 띄우기 전에"에 있다.
- **올리는 차례:** 작성 이미지와 실행기 → 감독의 `OLIVE_AUTHOR_*` → 기록 `author_tools`의 `linked`가 `true`인지 확인 → 본체 init의 다섯째 인자 `author`. 본체만 켜면 맡길 수 있다고 말하고 늘 거절당한다.
- **끄기 전에:** 자체 리뷰가 켜져 있으면 아래 "자체 리뷰 배정"의 끄는 차례를 먼저 마친다. `OLIVE_REVIEW_*`가 남은 채 `OLIVE_AUTHOR_*`를 빼면 감독이 91로 끝나 뜨지 않는다.
- **끄는 차례:** 본체 init의 다섯째 인자 → 감독의 `OLIVE_AUTHOR_*` → 관리 명령 `holds`의 `runs`에 `executor/code_author/`로 시작하는 `executorId`가 없는지 확인(`truncated`가 `false`일 때만 믿는다) → 등록표의 작성 줄과 작성 실행기. 시작하지 않은 작성은 감독이 스스로 닫는다. **함정:** 시작한 작성이 남은 채 실행기를 내리면 그 실행의 끝을 확인하지 못해 새 진단도 배정되지 않고, 관리자가 자리를 풀어야 한다(아래 "감독 관리 통로"의 "자리 풀기").
- **`OLIVE_TARGETS`의 작성 대상은 확정 전인 게시가 없을 때만 뺀다.** 부탁한 초안 PR마다 현관이 올렸거나 거절했거나, 마지막 변경 묶음을 보관한 지 `ARTIFACT_RETENTION_MS`(`src/supervisor/scheduler/artifact-store.ts`)가 지났으면 된다. 확정 전인 게시를 보여 주는 관리 명령은 없어 현관에서 본다. **함정:** 대상을 빼면 감독이 묶음 보관소를 열지 않아, 현관이 아직 받지 못한 후보는 `unavailable`로 끝난다.
- **감독은 작성 실행기에 진짜 구독 토큰을 보내지 않는다.** 고정 가짜 값을 보내고(`src/supervisor/dispatch/role-credential.ts`) 모델 중계가 자기 토큰으로 바꾼다. **함정:** 받은 값을 바꾸지 않는 중계를 붙이면 모든 작성이 로그인 실패로 끝난다.
- **기록:** `author_assign`(숫자), `author_tools`(`linked`: 실제 현관, 세션 정책, 활성 진단·작성 실행기가 모두 있어 작성 도구를 이었는가. `authorExecutors`: 활성 작성 실행기 수), `author_base`(기준을 읽지 못한 까닭).
- **종단 시험:** `test/e2e/author-roundtrip.test.ts`.

### 자체 리뷰 배정

작성이 낸 변경을 작성과 다른 모델이 한 번 보게 맡긴다. 같은 회사의 모델이라 같은 실수를 함께 놓칠 수 있다. **기본은 꺼짐이다.** 구독 자격으로만 돈다. 켜고 끄는 차례, 거절의 뜻, 진단이 기다리는 시간은 `src/supervisor/runtime/review-assign.md`에 있다.

- **켜기:** 작성이 켜진 감독에 환경 `OLIVE_REVIEW_*` 둘을 넣는다. `OLIVE_PROFILE_REVISIONS`에 `pr_review` 칸(진단과 같은 값)이, `OLIVE_TARGETS`에 역할 표가 정한 대상 `reviewer`가 없으면 91이다. 등록표에 그 대상의 활성 리뷰 실행기가 없으면 감독은 뜨고 리뷰만 꺼진다(기록 `review_tools`의 `reviewExecutors`가 0).
- **켜거나 끄기 전에:** **새 부탁을 멈추고, 진행 중인 말의 최종 답이 모두 나온 뒤에 감독이나 세션 파드를 다시 띄운다.** 마지막 교체까지 멈춘 채로 둔다. 기다리지 못한 말은 답 없이 끝나므로 교체 뒤에 다시 부탁한다. 보는 법은 위 "감독을 다시 띄우기 전에"에 있다.
- **초안 PR의 부탁:** 이 스위치가 켜진 감독만 게시 도구 `request_publication`으로 변경을 낸다(기록 `publication_tool`). 본체는 다섯째 인자를 `publish`로 바꿔야 부른다. 검증과 리뷰의 통과가 같은 묶음에 있고, 관리자가 그 말에서 PR로 올려 달라고 한 변경만 나간다(`src/supervisor/frontdoor/publication-tool.md`).
- **끄는 차례:** 본체 init의 다섯째 인자를 `author`로 → 감독의 `OLIVE_REVIEW_*`(이미지는 그대로) → 관리 명령 `status`의 `queued`가 `0`인지, `holds`의 `runs`와 `slotHolds`에 `executor/pr_review/`로 시작하는 `executorId`가 없는지 확인(`truncated`가 `false`일 때만 믿는다) → 등록표의 리뷰 줄과 리뷰 실행기 → 감독 이미지. `queued`가 양수면 되돌리지 않고 0을 기다린다. 예외 하나는 `src/supervisor/runtime/review-assign.md` "끄기"에 있다. **함정:** 이 확인 없이 감독 이미지를 되돌리면, 시작하지 않은 리뷰가 작업자 자리를 묶어 진단이 멈춘다. `holds`에는 시작하지 않은 리뷰가 보이지 않는다.

### 보호 파일과 확인 카드

**`AGENTS.md`나 `CLAUDE.md`를 고친 변경을 버리지 않고 현관까지 내, 관리자가 확인 카드에 답한 뒤 초안 PR이 되게 한다.** 스위치는 감독의 `OLIVE_CARD_PATHS` 하나이고 기본은 꺼짐이다. 꺼진 동안은 보호 파일을 건드린 변경을 모두 거절한다.

- **켜도 거절하는 것:** CI 설정(`.github`), 키, 자격, `.env`, `.npmrc` 등 늘 거절하는 목록이다. 카드로 물을 파일과 함께 고쳐도 거절한다. 두 목록은 `src/author/bundle.md` "보호 경로"에 있다.
- **두 실행기에는 따로 설정이 없다.** 켠 감독이 작성의 부탁에 `card_paths: "on"`을 싣고, 리뷰의 부탁이 그것을 이어받는다. 감독은 결과를 읽을 때와 후보를 낼 때 지금의 스위치와 그 부탁의 칸을 함께 본다. 한쪽이라도 꺼져 있으면 거절한다.
- **켜는 차례:** ① 봇이 보호 파일의 확인 카드를 띄우는지 본다(봇의 `FRONT_PUBLICATION`, `FRONT_APPROVAL`). 꺼져 있으면 봇이 후보를 거절한다. ② 작성과 리뷰 실행기, 감독, 본체를 이 칸을 아는 판으로 올린다. 스위치는 꺼 둔다. ③ 새 부탁을 멈추고 진행 중인 말의 최종 답이 나온 뒤 `OLIVE_CARD_PATHS=on`(기록 `card_paths`의 `mode=on`).
- **함정, 실행기보다 먼저 켤 때:** 칸을 모르는 작성 실행기는 보호 파일과 상관없는 부탁까지 모두 `request_invalid`로 끝낸다. 리뷰 실행기만 앞 판이면 리뷰가 그렇게 끝나 PR이 나가지 않는다.
- **끄는 차례:** 감독의 `OLIVE_CARD_PATHS` → 이미지. 켠 동안 맡긴 변경에 보호 파일이 있으면 `bundle_rejected`나 `protected_path`로 거절된다. **함정:** 이미 낸 후보는 스위치를 꺼도 거두지 않는다. 떠 있는 카드에 `취소`로 답한다. 켠 동안 맡긴 부탁이 남은 채 이 칸을 모르는 감독으로 되돌리면 그 결과를 `request_unreadable`로 읽는다.
- **본체는 카드가 떴는지 모른다.** 초안 PR을 부탁한 뒤의 말은 확인이 필요한 파일이 있으면 카드가 먼저 뜬다는 것까지 말한다(`src/body/config.ts`의 `PUBLISH_INSTRUCTION`).
- **종단 시험:** `test/e2e/review-roundtrip.test.ts`의 "확인 카드로 물을 파일".

### 고친 내용을 답에 넣기

**통과한 변경의 답에 바뀐 파일의 이름과, 작성 모델이 쓴 제목과 짧은 설명을 넣는다.** 스위치는 둘이고 기본은 모두 꺼짐이다: 감독의 `OLIVE_CHANGE_NOTES`가 결과에 칸 `author_notes`를 싣고, 본체 init의 인자 `change-notes`가 그 칸으로 답하게 한다. 칸의 꼴은 `src/supervisor/runtime/author-assign.md` "고친 내용"에 있다.

- **설명은 확인하지 않은 글이다.** 작성 모델의 말이고 실제 변경과 맞는지 아무도 견주지 않는다. 본체는 답에 그 말을 꼭 붙인다.
- **비밀이나 봇의 공개 검사에 걸리는 글은 그 칸만 빠지고**, 본체가 뺐다고 말한다. 변경의 상태와 PR은 그대로다.
- **함정: 저장소의 글이 본체를 시키는 글로 설명에 들어올 수 있다.** 감독은 멘션, 링크, 서식을 없애지만 글의 뜻은 보지 않는다. 따르지 말라는 것은 본체의 지시이고, 모델이 그것을 지키는지는 시험으로 보이지 못한다.
- **켜는 차례:** ① 감독과 본체를 이 칸을 아는 판으로 올린다. 스위치는 꺼 둔다. ② 본체 init의 맨 끝에 `change-notes`를 더하고 세션 판도 새로 올린다. 칸이 오지 않는 동안은 지금처럼 답한다. ③ 새 부탁을 멈추고 진행 중인 말의 최종 답이 나온 뒤 감독의 `OLIVE_CHANGE_NOTES=on`(기록 `change_notes`의 `mode=on`). 감독을 먼저 켜면 설명을 받은 본체가 받지 못했다고 답한다.
- **끄는 차례:** 감독의 `OLIVE_CHANGE_NOTES` → 본체 init의 인자 `change-notes`와 새 세션 판 → 이미지. **이 인자를 모르는 앞 판의 본체는 81로 끝나 뜨지 않는다:** 본체 이미지를 되돌리기 전에 인자부터 뺀다. 이 이름을 모르는 앞 판의 감독은 환경을 무시한다.
- **`author`나 `publish`를 빼려면 이 인자를 먼저 뺀다.** 혼자 남으면 본체가 81로 끝난다. 감독 쪽은 작성이 꺼져 있어도 `on`을 받는다: 앞서 맡긴 변경의 답에도 칸을 싣는다.
- **종단 시험:** `test/e2e/author-roundtrip.test.ts`와 `test/e2e/review-roundtrip.test.ts`의 "고친 내용의 글".

### 격리 읽기 배정

공개 PR이나 이슈 하나의 글을 도구 없는 작업자에게 읽힌다. **기본은 꺼짐이다.** 부탁의 꼴, 결과, 켜고 끄는 차례는 `src/supervisor/runtime/reader-assign.md`에 있다.

- **켜기:** 진단이 켜진 감독에 환경 `OLIVE_READER_*` 둘을 넣는다. 작성은 꺼져 있어도 된다. `OLIVE_PROFILE_REVISIONS`에 `isolated_reader` 칸(진단과 같은 값)이, `OLIVE_TARGETS`에 역할 표가 정한 대상 `reader`가 없으면 91이다. 등록표에 그 대상의 활성 읽기 실행기가 없으면 감독은 뜨고 읽기만 꺼진다.
- **켜거나 끄기 전에:** **새 부탁을 멈추고, 진행 중인 말의 최종 답이 모두 나온 뒤에 감독이나 세션 파드를 다시 띄운다.** 마지막 교체까지 멈춘 채로 둔다. 기다리지 못한 말은 답 없이 끝나므로 교체 뒤에 다시 부탁한다. 보는 법은 위 "감독을 다시 띄우기 전에"에 있다.
- **이슈는 역할, 감독, 본체가 모두 이슈를 아는 판일 때만 읽힌다.** 섞이면 이슈만 거절되거나 버려지고 PR은 읽힌다(`src/supervisor/runtime/reader-assign.md` "판이 섞였을 때").
- **같은 입력에서 읽기와 작성은 하나만 받는다.** 먼저 부탁한 것이 취소됐거나 끝났어도 같다.
- **올리는 차례:** 읽기 이미지와 실행기 → 새 본체 이미지(읽기 인자 없이) → 감독의 `OLIVE_READER_*` → 기록 `reader_tools`의 `linked`가 `true`인지 확인 → 본체 init의 인자 `reading`(차례는 위 "본체 init"의 표). 본체만 켜면 읽힐 수 있다고 말하고 늘 거절당한다. 이 인자를 모르는 앞 판의 본체 이미지에 주면 81로 끝나 뜨지 않는다. **함정:** 앞 판의 본체는 `isolated_reader` 부탁을 막지 않는다. 감독의 읽기를 먼저 켜면 읽기의 지시가 없는 본체의 부탁이 접수될 수 있다.
- **끄는 차례:** 읽기를 맡긴 말의 진단까지 끝남 → 본체 init의 인자 `reading`(되돌릴 때도 감독에서 읽기를 끌 때까지 새 본체 이미지를 둔다) → 감독의 `OLIVE_READER_*`(이미지는 그대로) → 관리 명령 `runs`에 `isolated_reader`의 `queued`가 0건이고 `holds`의 `runs`와 `slotHolds`에 `executor/isolated_reader/`로 시작하는 `executorId`가 없는지 확인(둘 다 `truncated`가 `false`일 때만 믿는다) → 등록표의 읽기 줄과 실행기 → 감독 이미지. **함정:** 이 확인 없이 이미지를 되돌리면 시작하지 않은 읽기가 작업자 자리를 묶을 수 있다.
- **기록:** `reader_assign`(숫자), `reader_tools`(`linked`: 읽기의 부탁을 이었는가. `readerExecutors`: 대상 `reader`의 활성 읽기 실행기 수).
- **종단 시험:** `test/e2e/reader-roundtrip.test.ts`.

### 공개 PR 리뷰 배정

공개 PR 하나의 두 커밋을 고정해 리뷰 작업자에게 맡기고 판정과 수만 받는다. 지적은 본체를 거치지 않고 현관의 게시 후보로만 나간다. **기본은 꺼짐이다.** 구독 자격으로만 돈다. 부탁의 꼴, 결과, 켜고 끄는 차례는 `src/supervisor/runtime/pull-assign.md`에 있다.

- **켜는 값:** 진단이 켜진 감독에 환경 `OLIVE_PULL_REVIEW_*` 둘을 넣는다. 작성과 자체 리뷰는 꺼져 있어도 된다. `OLIVE_PROFILE_REVISIONS`에 `pr_review` 칸(진단과 같은 값)이, `OLIVE_TARGETS`에 대상 `reviewer`가 없으면 91이다. 등록표에 그 대상의 활성 리뷰 실행기가 없으면 감독은 뜨고 PR 리뷰만 꺼진다.
- **관리자의 말에 PR이 적혀 있어야 맡긴다:** 링크(`https://github.com/<소유 계정>/<저장소>/pull/<번호>`)나 `<소유 계정>/<저장소>#<번호>` 하나다. 번호만 말하거나, 다른 PR이거나, 번호 뒤에 다른 숫자가 이어지면 감독이 `pull_not_named`로 거절하고 본체가 되묻는다.
- **실행기가 먼저다:** 리뷰 실행기의 이미지와 프로필의 `inputFile`(`"bundle_or_pull_request"`)을 감독의 설정보다 먼저 바꾼다. 감독은 실행기가 받을 수 있는지 미리 알지 못해, 늦으면 부탁이 리뷰 없이 닫힌다.
- **PR에 다는 것은 현관이다:** 끝난 리뷰를 본체가 `request_publication`으로 부탁하면 감독이 후보 하나를 낸다. 이 스위치가 함께 켜고 따로 끄는 값은 없다. 댓글 리뷰만 달리고 승인이나 병합은 없다(`src/supervisor/frontdoor/publication-tool.md` "PR 리뷰 후보").
- **켜거나 끄기 전에:** 새 부탁을 멈추고, 진행 중인 말의 최종 답이 모두 나온 뒤에 감독이나 세션 파드를 다시 띄운다. 보는 법은 위 "감독을 다시 띄우기 전에"에 있다. **끄거나 감독 이미지를 바꿀 때는 이미 낸 리뷰가 현관에서 `posted`나 `not_posted`로 확정될 때까지도 기다린다:** 그 전에 끄면 그 리뷰는 PR에 달리지 않는다.
- **끄는 차례:** 본체 init의 인자 `pull-review` → 감독의 `OLIVE_PULL_REVIEW_*`(이미지는 그대로) → 관리 명령 `runs`에 `pr_review`의 `queued`가 0건이고 `holds`의 `runs`와 `slotHolds`에 `executor/pr_review/`로 시작하는 `executorId`가 없는지 확인(둘 다 `truncated`가 `false`일 때만 믿는다) → 감독 이미지. 자체 리뷰를 켠 채 이것만 끌 때는 앞의 둘까지다. **함정:** 두 명령은 자체 리뷰의 줄과 구별하지 않는다.
- **기록:** `pull_review_assign`(숫자), `pull_review_tools`(`linked`: PR 리뷰의 부탁을 이었는가. `reviewExecutors`: 대상 `reviewer`의 활성 리뷰 실행기 수), `pull_pin`(PR을 고정하지 못했을 때의 `kind`와 `why`. `not_named`는 관리자가 말한 PR과 인자가 다른 것이고 `why`가 없다. 저장소와 번호는 남기지 않는다).
- **종단 시험:** `test/e2e/pull-review-roundtrip.test.ts`.

### 감독 관리 통로

`homelab olive status --apply`가 감독 상태를 읽는 길이다(D-60). CLI가 감독 컨테이너에서 `bun src/main/admin.ts status`를 kubectl exec로 부르고, 관리 진입점은 감독 프로세스가 듣는 경로 유닉스 소켓에 붙어 요청 한 줄을 쓰고 답 한 줄을 받는다. 현관이 꺼져 있어도 본다. 같은 통로에 시험 클러스터 전용 명령 `test-job`(시험 작업 넣기, D-98·D-101)과 관리자 자리 풀기(`holds`와 쓰기 다섯, D-149 ④·D-156, 다섯째는 장부 판 10의 `waive-finalize`), 실행 목록 읽기 `runs`(아래 "실행 목록"), 계정 명령 여섯(아래 "계정")이 있다(아래). 코드는 `src/supervisor/admin/`(말 `protocol.ts`, 상태 읽기 `status.ts`, 시험 작업 `test-job.ts`, 자리 풀기 `release.ts`, 실행 목록 `runs.ts`, 계정 `accounts.ts`, 명령 디스패치 `commands.ts`, 듣기 `listener.ts`, 붙기 `client.ts`)다.

- **소켓:** `/tmp/olive-admin.sock`(코드 상수, 환경으로 받지 않는다). 감독이 기동을 마친 직후, 복원 전부터 듣고 권한을 `0600`으로 둔다. 감독과 exec로 들어온 진입점은 같은 컨테이너의 같은 uid다. 경로에 지난 프로세스의 소켓이 남아 있으면(emptyDir는 컨테이너 재시작에도 남는다) 지우고 듣는다. 소켓이 아닌 파일이면 지우지 않고 듣지 않는다. 듣지 못해도 감독은 계속 돈다: 기록에 `admin_listen_failed`가 남고 상태 조회는 "닿지 못함"(1)이 된다. 정상 끝 차례 뒤에는 소켓 파일이 사라진다.
- **감독의 두 번째 듣기:** 감독의 듣기는 연결 서버의 TCP와 이 소켓 둘이다. 이 소켓은 실행기 쪽 듣기와 같은 규칙(unix 경로 하나, TCP·abstract 없음)을 지킨다(`test/entrypoints.test.ts`).
- **상태 한 줄:** homelab CLI가 검사하는 `olive-supervisor-status/v1`의 여덟 칸 그대로다(`schema`, `alive`, `queued`, `running`, `diagnosis`, `stop`, `stopGeneration`, `intakeOpen`). `alive`는 끝 차례에 들지 않았고 끝낼 사유가 없음, `queued`는 배정 전 부탁과 자리를 받기 전 실행(`queued`)의 수, `running`은 자리를 쥔 실행(모름·정리 대기 포함, 복원 2단계가 남긴 장부 밖 실행의 점유 관측 포함, 같은 실행·세대는 하나로 센다)의 수, `diagnosis`는 진단 일시 중지의 끝이 장부 시계보다 뒤면 `paused`, `stop`은 정지가 아니면 `none`·실행 쪽 소멸까지 확인했으면(`runtime_verified`) `stopped`·그 밖의 정지는 `stopping`, `intakeOpen`은 조립이 살아 있고 5단계의 허가를 받아들였고 장부가 같은 읽기에서 열림으로 판정할 때만 참이다.
- **현관 이상 신호:** 감독의 상태 답(관리 통로의 말)에는 상태 한 줄과 따로 `signals` 칸이 있다. 현관이 알린 사실 가운데 적용하지 않은 것의 건수다: `unknownTarget`(감독이 낸 적 없는 대상을 가리킨 병합·승인·게시 사실, D-214), `conflict`(이미 적용된 병합과 다른 병합 관측), `candidateMismatch`(낸 게시와 후보 digest가 다른 게시 사실). 같은 고장 표시 없는 장부 읽기(`peekStatus`)로 세고 상한에서 멈춘다. 사실 표를 지우지 않아 건수가 줄지 않으므로, 상한(1,000,000)에 닿은 수는 999,999에서 포화한 값으로 내고 상태는 알려진 값 그대로다(이 수는 상태 판정과 무관하다). 음수처럼 꼴이 틀린 수만 상태 전체가 모름(`out_of_range`)이다. 관리 진입점의 stdout 상태 한 줄(v1)에는 싣지 않는다: CLI가 칸을 정확히 대조하므로 싣으려면 판을 올리고 CLI와 함께 바꾼다. 경보 판정은 하지 않는다(O16).
- **상태 조회는 감독 상태를 바꾸지 않는다:** 조립(`boot.ts`의 `const admin`)이 넘기는 것은 조립 상태(변수 읽기), 복원기의 `statusView`(장부 `peekStatus` 한 번), 공유 시계의 `peek`뿐이다. `peekStatus`는 다른 장부 읽기와 달리 실패해도 장부를 고장으로 표시하지 않고 접수 허가를 버리지 않는다: 그 조회만 `ledger_unreadable`(1)이고 감독의 접수·끝 차례는 그대로다. 장부가 정말 고장이면 감독 자신의 다음 읽기·쓰기가 본다. `peek`는 `now()`가 낼 값을 읽되 공유 하한을 올리지 않아, 조회가 다음 박자의 시계 판정(`regressed`)을 바꾸지 않는다. 장부 쓰기·송신·끝낼 사유의 래치(`look()`)를 부르지 않고, 도구 처리기의 포트(`RunningSupervisor.tools`)를 쓰지 않는다(S42). 상태 읽기는 한 동기 구간이라 읽는 사이에 장부가 바뀌지 않는다. 개수는 줄을 객체로 펼치지 않고 1,000,000에서 멈춰 센다. 함정: 조건에 맞는 줄을 찾는 훑기는 실행 표 크기만큼 돈다(상태 칸에 색인이 없다). 끝난 실행 10만 줄에서 조회 1회 약 8ms, 100만 줄에서 약 91ms였다(메모리 DB, 11회 중앙값). 관리 조회는 사람이 부르는 드문 명령이라 이 비용을 받아들인다. 색인은 장부 판을 올리는 PR에서 더한다.
- **이미 생긴 끝낼 사유:** 감독의 박자가 아직 붙잡지 않았어도 장부가 이미 고장으로 표시됐으면 조회는 `ledger_unreadable`(1)이고, 받아들인 접수 허가가 장부에서 사라졌거나 받아들이지 않은 허가가 열려 있으면 `alive:false`다. 래치(`look()`)는 부르지 않고 같은 읽기의 값만 견준다.
- **명령:** 요청은 `{"command":"status"}` 한 줄, 시험 작업은 `{"command":"test-job","owner":…,"key":…,"role":…,"purpose":…,"sourceRef":…,"inputDigest":…}` 한 줄, 자리 풀기는 `{"command":"holds"}`이거나 쓰기 명령 이름과 그 칸(아래 "자리 풀기", 값은 모두 문자열) 한 줄이다. 실행 목록은 `{"command":"runs"}` 한 줄이다. 계정은 `{"command":"accounts"}`이거나 명령 이름과 그 칸(`protocol.ts`의 `ACCOUNT_FIELDS`, 값은 모두 문자열) 한 줄이다. 새 명령은 `protocol.ts`의 `ADMIN_COMMANDS`와 `commands.ts`의 처리기 표에 함께 더한다.

**시험 작업 넣기(`test-job`).** 본체 세션(O10) 없이 시험 클러스터에서 실제 연결 위의 "작업 한 바퀴"를 보려고 배정 대기 부탁 한 줄을 넣는다. `bun src/main/admin.ts test-job <owner> <key> <role> <purpose> <sourceRef> <inputDigest>`이고 성공하면 stdout에 `{"schema":"olive-test-job/v1","outcome":"created"|"existing","ref":"<부탁 참조>"}` 한 줄이다.

- **켜기:** 감독 환경 `OLIVE_TEST_JOBS=on`일 때만 받는다. 꺼져 있으면 조립(`boot.ts`의 `const testJob`)이 쓰기 포트를 만들지 않고 처리기는 칸을 보지 않고 늘 `disabled`(1)다. 켜졌는지는 감독 기록 `admin_listening testJobs=…`에 남는다.
- **효과는 장부 쓰기 하나:** 본체의 `start_worker`가 도구 어댑터로 적는 것과 같은 장부 연산 `recordToolRequest` 한 번이다(같은 표 `tool_requests`, 단계 `waiting_assignment`, 세션 칸은 고정 값 `admin-test-job`, 호출 ID·참조 후보는 감독의 CSPRNG, 기록 시각은 공유 시계의 `peek`). 조립은 그 쓰기 하나와 장부 읽기 둘(`listInputs`·`listWaitingToolRequests`, 아래 "배정될 수 있는가")만 담아 넘긴다. 설정이 끄는 것은 이 `recordToolRequest` 쓰기 하나다: 자리 풀기의 장부 쓰기 넷(`closeRunByOperator`·`abandonResult`·`releaseSlotHold`·`waiveFinalize`)은 설정과 무관하게 늘 켜져 있다(아래 "자리 풀기"). 관리 통로 폴더에서 장부 멤버를 꺼내는 곳은 `test-job.ts`(이 셋)와 `release.ts`(자리 풀기의 쓰기 넷과 고장을 표시하지 않는 읽기 둘), `runs.ts`(고장을 표시하지 않는 읽기 하나), `accounts.ts`(아래 "계정")뿐이다(구조 분해·별칭으로 꺼내는 것도 센다, `test/supervisor/admin/static.test.ts`). 송신은 없다.
- **도구 경로와의 관계:** 도구 처리기(`scheduler/tools.ts`)와 그 포트(`RunningSupervisor.tools`)를 거치지 않는다. 그래서 처리기가 장부 전에 보는 세션(`liveSession`)·입력 고정(`inputPinned`)·정책(`judge`)은 보지 않는다. 장부의 검사는 그대로 지난다: **소유자(`owner`)는 장부가 이미 접수한 입력(`inputs`의 요청 ID)이어야 한다**(외래 키. 아니면 `invariant_violation`(1)이고 아무것도 적히지 않는다). 이 명령은 소유자 입력을 만들지 않는다. 같은 트랜잭션에서 정지·접수 허가를 다시 본다(쓰기 모드 `start`).
- **배정될 수 있는가:** 소유자 입력이 취소·만료된 부탁은 배정이 늘 거절하고(`input_cancelled`·`input_expired`) 지우는 관리 명령이 없다. 그래서 쓰기 전에 장부 읽기 `listInputs`로 소유자 입력을 보고, 취소됐거나 만료(공유 시계 `peek`가 만료 시각 정각 이후)면 `owner_inactive`(1)이고 아무것도 적지 않는다. 장부에 없는 소유자는 여기서 거절하지 않고 위의 외래 키가 막는다. 대기 한도는 **배정될 수 있는 대기만** 센다: 상태의 `queued`가 한도에 닿았을 때만 `listWaitingToolRequests`를 읽어 소유자 입력이 취소·만료된 대기 부탁을 뺀다. 그런 막힌 줄은 그대로 남는다(정리는 관리자 닫기, 뒤 조각). **함정:** 이 두 읽기는 `peekStatus`와 달리 실패하면 장부를 고장으로 표시하고 접수 허가를 버린다(쓰기의 실패와 같다). 그래서 켜진 감독에서만 있다.
- **배정이 보는 출처:** 시험 작업은 출처를 따로 두지 않는다. 배정 박자는 소유자 입력의 `source`를 정책의 `originOf`로 나누고, 나누지 못한 입력의 일은 보류한다. 운영 값의 배정 정책은 요청 한도가 0이고 실행 계획·배정 전 사실이 비어 있어 배정하지 않는다. 시험 값(이 명령이 켜진 값)에서는 시험 배정 값(위)이 채우고, 배정 전 사실 다섯은 고정 T1 부탁(위 "시험 배정 값")만 지나며 그 밖의 부탁은 앞 실행 사실이 `true`면 `refused`/`prior_run_end_unconfirmed`, `false`면 다섯 이름, 실행·점유 읽기 실패면 여섯 이름의 `evidence_missing`으로 보류된다(고정 계정은 `OLIVE_ACCOUNT_NAME`이 없거나 빈 값일 때만 비어 있다. `originOf`는 대역 출처만 `admin`이고 대역이 없으면 늘 없음). 대역 없음(기본)에서는 현관이 없어 복원 5단계를 마치지 못하므로 이 명령은 `restore_not_done`(3)이다. 시험 현관 대역(위)이 켜지면 5단계 뒤 대역의 소유자 입력으로 부탁 한 줄이 적힌다.
- **차례(한 동기 구간):** 칸 검사 → 상태 읽기(`status`와 같은 `readStatus`: 복원·살아 있음·정지·접수·대기 수. 장부를 고장으로 표시하지 않는 `peekStatus`) → 시각(`peek`) → 소유자 입력(`listInputs`) → 대기 한도(한도에 닿았을 때만 `listWaitingToolRequests`) → 참조 후보·호출 ID → 쓰기 함수 꺼내기 → 문 한 번(`gate(limit)`) → 호출 하나. 문은 조립이 만든 함수 하나로, 끝 차례·끝낼 사유·복원 5단계·받아들인 허가·박자 기한을 변수로 보고(`closed` → `not_alive`) 맨 끝에 단조 시각을 읽어 요청 기한을 본다(정각 이후·시각 모름 → `late`). 래치 `look()`를 부르지 않고 장부를 읽지 않는다. 요청 기한은 관리 소켓이 그 연결에 정한 요청 받기 기한(`serverWaitMs`)이다. 함정: 조립 상태와 기한을 두 포트로 나누면 앞 문을 지난 뒤 둘째 읽기 사이에 생긴 끝 차례를 보지 못한다(하네스 훑기가 찾은 틈).
- **같은 키로 다시 부르기:** `(owner, key)`가 같고 내용이 같은 줄이 있으면 새로 적지 않고 `existing`(0), 내용이 다르면 `conflict`(1)다. 단 대기 한도를 먼저 보므로, 답을 받지 못한(`timeout`·`write_unknown` 등) 부탁이 아직 대기 중이고 배정될 수 있으면 다시 부른 요청은 `limit`(1)이다. 새 줄은 생기지 않는다. 그때는 `status`의 `queued`로 본다.

| 칸 | 꼴(장부의 규칙) |
|---|---|
| `owner` | 장부가 접수한 입력의 요청 ID(UUID 소문자) |
| `key` | 재시도 키(1~200자, 첫 글자 영숫자, `A-Za-z0-9._:/@+=-`) |
| `role` | 계약 v1의 역할 다섯 중 하나 |
| `purpose` | 목적 분류 코드(`[a-z][a-z0-9_]{0,63}`) |
| `sourceRef`·`inputDigest` | 원본 참조(`<종류>/<UUID>`)·입력 SHA-256(소문자 hex 64자) |

**자리 풀기(D-149 ④, D-156).** 작업 자리를 쥔 채 스스로 풀리지 않는 실행을 관리자가 푸는 길이다. 읽기 `holds` 하나와 장부 쓰기마다 명령 하나다. homelab CLI(`homelab olive release`, 뒤 작업 D-160)가 `holds`로 앞 상태를 읽어 절차를 고르고, 쓰기 전에 다시 읽는다. 그 사이 상태가 바뀌면 쓰지 않는다: 두 닫기는 CLI가 본 앞 상태(`fromState`)를 싣고 감독이 쓰기 직전 같은 동기 구간에서 지금 줄과 견주어 다르면 `state_changed`(1)로 거절한다. 결과 포기는 종료 영수증 ID, 점유 관측 풀기는 관측 번호·세대로 장부가 그 줄을 대조해 거절한다. 확정 멈춤의 대상(관리자가 닫은 `not_started` 실행)은 `holds`에 나오지 않아 앞 상태를 싣지 않고, 장부가 닫기 근거와 확정 대상을 같은 트랜잭션에서 본다. 장부 쪽 조건과 거절 순서는 `src/ledger/ledger.md`의 "관리자가 실패로 닫기"(저장소 비움 닫기 포함)·"관리자가 결과 포기"·"점유 관측 풀기"·"닫힌 실행의 확정 멈춤"이다.

| 명령(argv 차례) | 장부 연산 | 받는 앞 상태 | 성공 답 |
|---|---|---|---|
| `holds` | `peekHolds`(읽기, 장부를 고장으로 표시하지 않음) | | 자리 목록 한 줄 |
| `close-unconfirmed <runId> <fromState> <podName> <podStartedAt>` | `closeRunByOperator`, 방법 `pod_replaced`(D-91·D-96·D-97) | 작업자 `unknown_running`·`stopping`(종료 확인 없음) | `closed` |
| `abandon-result <runId> <reason> <stopReceiptId>` | `abandonResult`(D-148·D-157·D-168) | 작업자 `checking` | `abandoned` |
| `close-store-reset <runId> <fromState> <podName> <podStartedAt>` | `closeRunByOperator`, 방법 `store_reset`(D-158) | 작업자 `checking`·`ready_result`·`failed_stopped`(실패 시각 있음) | `closed` |
| `release-hold <executorId> <runId> <runGeneration> <observation> <podName> <podStartedAt>` | `releaseSlotHold`, 방법 `pod_replaced`(D-161) | 슬롯을 막는 점유 관측 | `hold_released` |
| `waive-finalize <executorId> <runId> <checkedBy> <podName> <podStartedAt>` | `waiveFinalize`, 방법 `store_reset`(D-173 출구, 판 10) | 관리자가 파드 교체로 닫은 `not_started` 작업자 실행 가운데 감독이 버림 확정을 내는 실행(영수증·보고를 받음, 정리 영수증 없음). `executorId`는 저장소를 비운 실행기이고 그 실행의 지정 실행기여야 한다(다르면 `reference_mismatch`, 쓰지 않음). 새 파드는 닫은 시각 이후에 떠야 한다 | `waived`(`released: false`: 그 실행은 닫을 때 이미 자리를 놓았다) |

- **이름:** 명령은 설계안 후보 그대로다. 칸 이름은 장부 연산의 입력 이름 그대로 두어(CLI·통로·장부가 한 이름) 옮기는 자리의 실수를 줄인다. 닫기·풀기의 확인 방법(`checkedBy`)은 명령이 정하고 시각(`now`)은 감독이 공유 시계의 `peek`로 읽으므로 칸이 아니다. 확정 멈춤의 `checkedBy`는 장부의 목록(처음에는 `store_reset` 하나)이 늘 수 있어 결과 포기의 `reason`처럼 칸이다. `fromState`는 장부 입력이 아니다: CLI가 `holds`로 본 그 줄의 `state`이고, 닫은 근거 줄의 `fromState`와 같은 이름이다. 답의 `outcome`은 후보의 `released` 대신 `hold_released`다: 답의 `released` 칸과 글자가 겹치지 않게.
- **켜기:** 설정 스위치 없이 늘 받는다(운영 관리 기능, D-91의 "CLI 전용"). 접수 닫힘·정지·사본 보류 중에도 받는다(장부의 쓰기 모드 `new`가 막지 않는다). 조립(`boot.ts`의 `const release`)이 늘 만들고 기록 `admin_listening`에는 칸이 없다.
- **복원 5단계 전에는 받지 않는다(`restore_not_done`, 3):** `holds`도 쓰기도 장부를 부르지 않는다. 처리기의 상태 읽기와 조립의 문이 따로 본다. 까닭: (1) 겹침은 없다: 실행 줄·점유 관측을 읽고 쓰는 복원 단계는 그 읽기와 쓰기가 한 동기 구간이고(2단계는 마지막 `await`(점유 답) 뒤에 `listRuns` → `holdSlots` → `recordRunSightings`, 3·5단계는 `await`이 없다), 1·4단계는 정지 기록·게시만 다루어 자리 풀기가 쓰는 줄을 건드리지 않는다. 관리 요청은 이벤트 루프의 다른 차례라 그 구간 사이에 끼지 않고, 장부 연산은 트랜잭션 안에서 조건을 다시 본다(`src/ledger/restore.ts`). (2) 그래도 막는 것은 읽는 값 때문이다: 1단계 전에는 정지 기록이 현관 기록과 합쳐지지 않았고(근거 줄의 정지 세대가 합치기 전 값이 된다), 2단계 전에는 실행기 점유 답이 반영되지 않아 장부 밖 실행의 점유 관측이 빠진 채 `slotFree`가 `true`일 수 있고, 3단계 전에는 앞 프로세스의 진행 중 실행이 `unknown_running`으로 옮겨지기 전이라 다음 행동이 `none`으로 보인다. CLI가 이 값으로 절차를 고르면 안내가 틀린다. 상태 조회의 `restore_not_done`과 같은 판단이다. (3) 잃는 것: 5단계를 마치지 못하는 감독(현관도 시험 현관 대역도 없음)에서는 풀 수 없다. 그런 감독은 접수 허가가 없어 그 프로세스에서 새 작업을 시작하지 않으므로 푼 자리를 쓸 일이 없다. 5단계는 한 프로세스에서 한 번 마치면 다시 돌지 않는다. 넓힐 때는 조립의 문과 처리기의 복원 판정만 바꾸면 된다(장부·이관 변경 없음).
- **차례(쓰기, 한 동기 구간):** 칸 검사 → 상태 읽기(`readStatus`: 복원·살아 있음, `peekStatus`) → 시각(`peek`) → 파드 시각 대조(`podStartedAt`이 감독의 지금보다 늦으면 `pod_started_later`, 장부를 부르지 않음) → 두 닫기만 앞 상태 대조(`peekRunState`: 장부를 고장으로 표시하지 않는 읽기. 있는 실행의 상태가 `fromState`와 다르면 `state_changed`이고 장부를 부르지 않는다. 없는 실행은 장부가 `unknown_run`으로 거절한다. 읽지 못하면 `ledger_unreadable`) → 쓰기 함수 꺼내기 → 문 한 번(`gate(limit)`: 끝 차례·끝낼 사유·박자 기한은 `not_alive`, 5단계 전은 `restore_not_done`, 요청 기한 정각 이후는 `late`. 접수 허가는 보지 않는다) → 호출 하나 → 답 대조 → 자리 읽기(`peekHolds`) → 기록 한 줄. 래치 `look()`를 부르지 않는다. 박자 사이에 든 쓰기는 박자가 뒤에 부르는 장부 연산이 트랜잭션 안에서 다시 본다. **함정:** 앞 상태 대조가 쓰기와 같은 줄을 보는 것은 처리기가 동기 함수이고 장부를 쓰는 것이 감독 프로세스 하나라서다. 대조와 호출 사이에 다른 장부 쓰기(결과 검사의 판정 등)가 끼지 않는다. 처리기에 `await`를 들이면 이 보장이 깨진다(`test/supervisor/admin/release-recheck.test.ts`의 정적 검사).
- **칸의 꼴:** `runId`·`stopReceiptId`는 UUID 소문자, `fromState`는 장부의 실행 상태 이름 하나, `reason`은 `no_answer`·`not_known`·`unstorable`, 확정 멈춤의 `checkedBy`는 `store_reset`, `executorId`는 장부의 실행기 ID 꼴, `runGeneration`·`observation`·`podStartedAt`(Unix epoch 밀리초)은 앞의 0 없는 10진 안전 정수 문자열이다. `podName`의 Kubernetes 이름 규칙은 장부가 보고, 어기면 장부의 입력 오류(쓰기 전)라 `malformed`다. 칸이 하나라도 많거나 적거나 틀리면 `malformed`이고 장부를 부르지 않는다. `stopReceiptId`·`runGeneration`·`observation`은 `holds`가 실은 값을 그대로 넘긴다(ledger.md "판 9의 자리 풀기를 부르는 쪽").
- **쓰기의 답:** stdout에 `{"schema":"olive-release/v1","outcome":…,"runId":…,"released":…,"slotFree":…}` 한 줄이다. `released`는 그 쓰기의 대상(실행 줄, 점유 관측)이 작업자 자리를 놓았다는 것이고(닫기·점유 풀기는 `true`, 결과 포기는 `false`: `failed_stopped`는 수명 박자의 실패 확정과 실행기의 정리 영수증 뒤에 놓는다), `slotFree`는 쓰기 뒤에 따로 읽은 "작업자 자리를 쓸 수 있다"다. 같은 종류의 다른 실행이나 점유 관측이 막으면 `released`가 `true`여도 `false`이고, 읽지 못하면 `null`이다(쓰기의 결과는 그대로). 실행기 저장소 쪽 잔여(실행기 쪽 출구, 뒤 작업)는 이 값에 들지 않는다: 감독 쪽 자리가 풀려도 실행기가 새 시작을 거절할 수 있다.
- **장부의 거절:** 답은 `{"reply":"refused","reason":"ledger_refused","refusal":"<장부의 거절 이름>"}`이고 진입점은 1과 stderr `감독이 요청을 거절했다(ledger_refused:<이름>)`이다. 이름은 장부의 `REFUSALS` 그대로다(`protocol.ts`의 `LEDGER_REFUSALS`, 시험이 대조한다). 통로의 사유(`reason`)와 칸을 나눈 까닭: `stopped`·`intake_closed`·`invariant_violation`처럼 같은 글자가 통로와 장부에서 뜻이 다르다. 거절이면 아무것도 적히지 않았고 자리는 그대로다. 쓰기를 부른 뒤 답이 넘긴 값과 맞지 않거나(모르는 거절 이름 포함) 호출이 던지면 `write_unknown`(1)이다: 적혔는지 모르므로 `holds`로 다시 읽는다. **확정 멈춤(`waive-finalize`)은 `holds`로 확인할 수 없다:** 대상(관리자가 닫은 `not_started` 실행)과 근거 줄이 `holds`에 나오지 않아 쓰기 전후 출력이 같다. 같은 실행·같은 확인 근거(`executorId`·`checkedBy`·`podName`·`podStartedAt`)로 다시 요청해 `waived`(이번에 적힘)나 `ledger_refused:waiver_exists`(이 실행에 멈춤 근거가 이미 있다)를 확인한다. `waiver_exists`는 실행 ID만 본 답이라 이번 요청의 파드·시각이 적혔다는 뜻이 아니다: 다른 요청이 다른 파드의 근거를 먼저 적었어도 같은 답이다. 멈춤 상태는 어느 경우든 같다. 장부는 `waiver_exists`를 `finalize_not_due`보다 먼저 보므로, 다시 요청한 답이 `finalize_not_due`면 근거 줄은 없다: 앞 요청은 적지 않았고, 그 사이 정리 영수증이 와 이미 확정 대상에서 빠졌을 수 있다(멈출 것이 없다). 관리 진입점도 두 경우를 `write_unknown`(1, stdout 비움)으로 낸다: 쓰기 요청 한 줄을 다 보낸 뒤 유효한 답 한 줄을 받지 못하면(연결 닫힘·답 상한 초과·꼴 틀림·기한·시계) `write_unknown:<closed|too_long|malformed|timeout|clock>`, 받은 성공 답의 `runId`가 요청과 다르거나 명령이 정한 `outcome`·`released`(두 닫기 `closed`/`true`, 결과 포기 `abandoned`/`false`, 점유 관측 풀기 `hold_released`/`true`, 확정 멈춤 `waived`/`false`)가 아니거나 결과 포기의 답이 `slotFree: true`이거나(포기한 실행은 `failed_stopped`로 자리를 쥐므로 같은 처리에서 읽은 자리는 `false`나 `null`이다. 닫기·점유 풀기는 다른 실행이 자리를 쥘 수 있어 세 값을 다 받는다) 다른 명령의 답 꼴이어도, 자리 풀기 쓰기의 `ledger_refused`에 `refusal`이 없어도(이름 없는 두 칸 거절은 `test-job`의 꼴이다) `write_unknown:mismatched`다. 연결 전 실패(`no_socket` 등)·다 보내지 못한 요청(`write_failed`)·`holds`·감독의 명시 거절은 각 사유 그대로다.
- **`holds` 한 줄:** `{"schema":"olive-holds/v2","slotFree":…,"runs":[…],"slotHolds":[…],"truncated":…}`. `runs`는 자리를 쥔 실행 줄(대기 순번 차례)마다 `runId`·`kind`·`state`·`executorId`·`runGeneration`·`accepted`(접수 영수증 있음, D-94 안내)·`finalizeSent`(확정 지시를 적음)·`closableAt`(관리자 닫기가 닫을 수 있게 되는 시각 = 시작·갱신 발행 최댓값 + 31000ms, `task_start`가 없거나 `session_start`가 섞이면 `null`: 기다려도 닫히지 않는다)·`checkingSince`(`checking`에만, 결과를 기다리기 시작한 장부 시각(Unix epoch 밀리초) = 그 실행의 종료 확인 영수증을 받은 시각(`deliveries.received_at`). 감독이 다시 떠도 같다. 다른 상태는 `null`)·`stopReceiptId`(`checking`에만, 결과 포기에 그대로 넘길 값)·`next`다. 결과 포기 전에 `checkingSince`로 결과를 얼마나 기다렸는지 본다. 결과 기다림 경보(`result_check_alert`의 `waitedMs`)는 그 감독 프로세스가 `checking`을 처음 본 박자부터 세어 재시작하면 다시 세므로 이 값으로 잰 시간보다 짧을 수 있다. 판 2(`olive-holds/v2`)의 실행 줄은 칸이 열한 개라, 칸을 정확히 대조하는 v1 읽는 쪽은 이 줄을 해석하지 못한다(모르는 판). `slotHolds`는 슬롯을 막는 점유 관측(관측 번호 차례)마다 `observation`·`executorId`·`runId`·`kind`·`runGeneration`·`why`·`heldAt`(관측을 적은 감독 시각: 새 파드는 그 뒤에 떠야 한다)·`next`(늘 `release_hold`)다. 장부에서 64줄까지 읽고, 답 한 줄이 4,096바이트를 넘으면 점유 관측의 끝부터, 그다음 실행 줄의 끝부터 빼고 `truncated: true`다(64줄에서 멈춘 것도 `true`).
- **다음 행동(`next`, 앞 상태로 정한다):** `close_unconfirmed`는 작업자 `unknown_running`·`stopping`(종료 확인 없음), `abandon_result`는 작업자 `checking`(미반영 결과 보고가 있으면 장부가 `report_pending`, 사유 없는 취소만 있으면 `outcome_unknown`으로 거절한다. `report_pending`이면 결과 검사 박자가 그 보고를 판정하기를 기다린다. `outcome_unknown`이면 결과를 기다리거나(보고가 오면 결과 검사가 판정한다), D-158의 전제(그 실행기 저장소를 비우고 작업자 파드를 새로 띄움)를 확인한 뒤 저장소 비움 닫기로 간다. 저장소를 비우면 그 실행기의 다른 기록도 잃는다), `wait_cleanup`은 `ready_result`·`cleanup_pending`·지금 정지 세대의 확정 지시가 이미 적힌 `failed_stopped`(실행기가 그 확정의 정리 영수증을 낼 수 있다. 수명 박자도 `already_recorded`를 확정 outcome·실패 시각보다 먼저 본다. `finalizeSent`는 세대를 가리지 않으므로 이 판단에 쓰지 않는다)·확정할 수 있는 `failed_stopped`(실패 시각이 있고 수명 박자와 같은 식(`failedOutcome`)으로 확정 outcome을 정할 수 있음. 확정·정리 영수증을 기다린다. 실행기가 영영 돌아오지 않으면 저장소를 비운 뒤 `close-store-reset`, `cleanup_pending`은 그 목록 밖), `close_store_reset`은 지금 정지 세대의 확정 지시가 없고 실패 시각은 있으나 확정 outcome을 장부 사실로 정할 수 없는 `failed_stopped`(사유 없는 취소 지시가 있거나 종료 exit를 모름. 수명 박자가 `finalize_withheld`/`outcome_unknown`으로 확정을 보류해 기다려도 자리가 풀리지 않는다. D-158의 전제를 확인한 뒤 `close-store-reset`), `none`은 `preparing`·`running`(진행 중), 지금 정지 세대의 확정 지시가 없고 실패 시각이 없는 `failed_stopped`(판 8 전에 실패한 줄, 장부 초기화, D-162), 세션 줄이다.
- **기록:** 쓰기 요청마다 감독 로그 `admin_release` 한 줄(`command`, `runId`(칸 검사를 지난 요청만), `result`(`closed`·`abandoned`·`hold_released`·`waived`·`refused`·`unknown`), `reason`(통로의 사유, 장부가 거절했으면 장부의 거절 이름), `slotFree`)이다. 파드 이름은 옮기지 않는다: 운영 장부의 근거 줄에만 남는다. `holds`는 기록하지 않는다.
- **함정:** `holds`와 쓰기 뒤의 자리 읽기는 `peekStatus`처럼 실패해도 장부를 고장으로 표시하지 않고 접수 허가를 버리지 않는 `peekHolds`다. 관리 통로는 늘 켜져 있어, 사람이 부른 조회의 일시 오류가 접수를 닫고 감독을 끝내면 안 된다. 장부가 이미 고장으로 표시됐으면 `holds`는 `ledger_unreadable`이고, 쓰기도 장부를 부르기 전의 상태 읽기에서 `ledger_unreadable`(1, 적힌 것 없음)이다. 쓰기 트랜잭션에서 고장을 처음 만나면 장부가 `ledger_unwritable`로 거절하고(`ledger_refused:ledger_unwritable`, 적힌 것 없음), 장부가 고장으로 표시되므로 그 뒤의 요청은 앞의 `ledger_unreadable`이다.

**실행 목록(`runs`).** 도는 실행, 대기 실행, 최근에 끝난 실행과 그 까닭을 한 번에 보는 읽기다. `holds`는 자리를 쥔 실행만 내므로 시작 전 실행과 끝난 실행은 이것으로 본다. 인자가 없고, 설정 없이 늘 받는다.

- **한 줄:** `{"schema":"olive-runs/v1","runs":[…],"truncated":…}`. 줄마다 칸은 여섯이다: `runId`, `role`(`session`이나 계약의 역할 이름), `executorId`, `state`(장부의 실행 상태), `changedAt`(그 상태가 된 장부 시각, Unix epoch 밀리초), `reason`(끝난 까닭, 끝나지 않았으면 `null`). **이름·단계·시각만 싣는다:** 질문, 결과, 오류의 글과 입력 ID, 계정, 경로, digest를 담는 칸을 더하지 않는다.
- **차례:** 자리를 쥔 것, 대기(`queued`), 끝난 것(`finalized`·`not_started`)이고 각각 새 것부터다. 끝난 것은 늦게 끝난 열(`RUNS_LIMITS.ended`)까지만 싣는다.
- **끝난 까닭(`reason`):**

  | 이름 | 뜻 |
  |---|---|
  | `completed` | 결과의 digest가 적힌 채 확정됐다 |
  | `cancelled` | 수명 박자의 확정 판정(`failedOutcome`)이 취소다. 시작 전에 닫힌 실행은 닫힌 때보다 먼저 그 입력이 취소돼 있었을 때다(두 시각이 같으면 순서를 몰라 `unknown`이다) |
  | `deadline` | 같은 판정이 실패이고 종료 영수증이 기한이라고 적었다 |
  | `failed` | 같은 판정이 실패다. 관리자가 닫은 실행(`not_started`)도 이것이다 |
  | `unknown` | 장부의 사실로 위 넷 가운데 하나로 정하지 못한다 |

- **`not_started`의 `unknown`은 시작하지 않았다는 뜻이고 까닭만 모른다:** 대기 실행을 닫을 때 장부는 까닭을 적지 않는다. 본체의 취소, 바뀐 정책, 쓸 수 없는 질문으로 닫힌 실행이 모두 이것이다. 실행기가 받은 적 없어 닫힌 실행(D-90)도 같다. 세션은 늘 `unknown`이다: 결과도 확정도 없다.
- **배정 전 부탁은 나오지 않는다:** 부탁은 배정될 때 실행 줄이 되므로 그 전에는 실행 ID도 실행기도 없다. `status`의 `queued`가 이 목록의 `queued` 줄 수보다 크면 그 차이가 배정 전 부탁이다(`truncated`가 `false`일 때. 두 답은 따로 읽으므로 그 사이에 배정된 것만큼 어긋날 수 있다).
- **잘림(`truncated`):** 답 한 줄이 4,096바이트를 넘으면 뒤의 줄부터 뺀다. 끝난 것의 오래된 것, 대기의 오래된 것 차례로 빠지고 도는 것이 끝까지 남는다. 끝나지 않은 실행을 장부에서 64줄(`RUNS_LIMITS.open`)까지만 읽고 멈춘 것도 `true`다. 끝난 것이 열을 넘어 싣지 않은 것은 잘림이 아니다.
- **감독의 상태를 바꾸지 않는다:** 장부 읽기는 실패해도 장부를 고장으로 표시하지 않고 접수 허가를 버리지 않는 `peekRuns` 하나이고, 기록을 남기지 않는다. 함정: 끝난 줄을 고르는 훑기는 실행 표 크기만큼 돈다(`status`의 개수와 같다).

**계정.** 관리자가 구독 계정과 API 키의 상태를 보고, 역할 하나가 잠시 쓸 계정을 고르고, 잠금과 거절을 푸는 길이다. 읽기 둘과 장부 쓰기마다 명령 하나다. 고르기는 장부에 적기만 하고 도는 실행을 바꾸지 않는다. **답의 `switching`이 `false`면 고른 것이 실제 실행에 쓰인다고 말할 수 없다.** 역할 하나의 명령(`account-use`, `account-auto`, `account-resume`)과 목록의 역할 줄(`seats`)은 그 역할의 값이다: `OLIVE_ACCOUNT_SWITCHING=on`이면 진단과 본체는 `true`, 중계의 자격으로 모델을 부르는 역할은 `false`다. 역할이 없는 `account-unlock`은 모든 역할이 바뀔 때만 `true`라 지금은 늘 `false`다. 본체에 고른 계정은 **다음 새 대화부터** 쓰인다: 도는 대화는 그대로이고, 고른 기한 안에 새 대화가 열리고 그때 그 계정을 쓸 수 있어야 바뀐다. 새 대화는 늦어도 하루 교체(`src/supervisor/dispatch/session-loop.md` "하루 교체") 때 열리므로 짧게 고른 것은 쓰이지 않고 끝날 수 있다. 자기 실패로 계정이 막힌 대화는 감독이 바로 끝내므로 그때도 새 대화가 열린다. 목록의 본체 다음 후보는 저절로 바뀌는 상한(60분에 한 번)과 앞 계정으로 돌아가는 규칙을 세지 않아, 실제로 여는 계정과 다를 수 있다.
| 명령과 인자 | 하는 일 | 성공의 `outcome` |
|---|---|---|
| `accounts` | 등록된 계정과 장부에 남은 계정 전부, 역할마다의 다음 후보와 수동 선택 | (목록 한 줄) |
| `account-status <account>` | 위와 같은 꼴에서 그 계정의 줄만 | (목록 한 줄) |
| `account-use <account> <method> <seat> [<minutes>]` | 그 역할의 수동 선택을 적는다(앞의 선택을 바꾼다). 빼면 1,440분, 1분부터 10,080분(7일)까지 | `picked` |
| `account-auto <seat>` | 그 역할의 수동 선택을 지운다 | `pick_cleared`, 없었으면 `nothing_to_clear` |
| `account-unlock <account> subscription` | 구독 인증 실패의 잠금만 푼다 | `unlocked`, 잠겨 있지 않았으면 `nothing_to_unlock` |
| `account-resume <account> <seat>` | 접근 정책이나 구독 결제로 거절당해 기다리는 역할 하나를 푼다 | `resumed`, 기다리지 않았으면 `nothing_to_resume` |

- **역할(`seat`)** 은 `orchestrator`(본체)와 작업자 역할 이름이다. 본체와 작업자 전체를 한꺼번에 고르는 명령은 없다: 쓰기 하나가 장부 연산 하나여야 일부만 적힌 상태가 생기지 않는다.
- **등록 설정:** `src/supervisor/accounts/registry.ts`가 읽는다(꼴과 거절은 `src/supervisor/accounts/account-judge.md` "등록 설정"). 설정이 없으면 답의 `source`가 `fixed`이고, 등록은 고정 계정(`OLIVE_ACCOUNT_NAME`)이 있으면 그 하나, 없으면 0개다.
- **등록 밖의 계정:** 등록에서 빠져도 장부의 잠금, 대기, 선택은 그대로 남고 목록에 `registered: false`로 보인다. 같은 이름을 다시 등록하면 처음 본 때(`seenAt`, `since`) 그대로 이어지고, 잠긴 계정은 고를 수 없다. 등록 밖이어도 풀 수 있다.
- **푸는 범위가 다르다:** 잠금 풀기는 대기를, 대기 풀기는 잠금을 풀지 않는다. 한도, 지출 한도, 소진, 보류는 실제 일의 성공이나 시각으로만 풀리고 비상 정지는 이 명령들이 닿지 않는다.
- **실패와 성공을 적는 것은 `OLIVE_ACCOUNT_RECORD=on`일 때뿐이다**(`src/supervisor/accounts/record.ts`). 끄면 새로 적지 않고, 이미 적힌 상태는 목록에 남는다. 적는 것은 자기 계정으로 모델을 부르는 역할의 실패뿐이다: 결과가 확정된 진단과, 까닭 이름을 실어 보낸 본체의 턴. 본체의 까닭은 실패를 알리는 고정 글이 실어 온다(`src/supervisor/runtime/boot.md` "실패한 턴의 까닭").
- **적힌 한도는 그 계정의 모델이 다시 답하면 목록에서 사라진다.** 세는 것은 한도 뒤에 시작한 진단이 끝까지 쓴 메모와, 한도 뒤에 받은 말에 본체의 모델이 쓴 답 글이나 부른 작업자·게시 도구다. 실패를 알리는 고정 글은 세지 않는다(`src/supervisor/accounts/account-judge.md` "성공을 적는 곳"). 그래서 풀린 한도도 그 계정의 다음 답이나 진단까지 목록에 남을 수 있다. 확인할 때가 지난 줄은 고르기를 막지 않는다.
- **적힌 상태가 바꾸는 것은 이 명령들의 답과, `OLIVE_ACCOUNT_SWITCHING=on`일 때 작업자 배정과 본체의 새 세션의 계정이다.** 답에서는 목록의 막힘과 다음 후보, `account-use`의 거절(`method_locked`, `account_waiting`)과 `effect`. 적은 기록과 적지 못한 까닭은 감독 로그 `account_record` 한 줄이다. `OLIVE_ACCOUNT_SWITCHING=on`이면 잠깐 적지 못한 실패는 `retrying` 한 줄을 남기고 적힐 때까지 다시 적으며, 그동안 진단과 격리 읽기의 배정과 본체의 새 세션은 기다린다. 본체의 새 세션이 기다리는 까닭은 감독 로그 `session_beat`의 `reason`에 있다. 계정이 모두 막혔거나(`all_blocked`), 거절로 기다리거나(`account_waiting`), 60분 상한에 걸린(`account_switch_capped`) 동안 온 관리자의 말에는 감독이 안내를 내고(로그 `blocked_notice`), 그 밖의 까닭이면 답 없이 기다린다.
- **거절당한 계정을 다시 고르는 것은 해제가 아니다**(`account_waiting`). 다른 계정은 고를 수 있고, 거절보다 뒤에 고른 그 계정만 쓰인다. 고른 때가 거절의 때를 지나지 않았으면 `clock_behind`로 거절한다: 적어도 거절을 넘지 못하는 선택이라서다. 거절이 막 적혔으면 다음 박자 뒤에 다시 부른다.
- **`OLIVE_ACCOUNT_SWITCHING=on`이면 감독 로그에 1분마다 상태 줄이 나온다:** 계정마다 `account_watch`(잠김, 넘어감, 거절. 넘어감은 본체의 맨 앞 계정과 본체에 직접 고른 계정의 한도다), 본체에 `account_watch_main`(모두 막힘). 바깥의 경보가 글자로 읽으므로 꼴을 바꾸려면 그쪽과 함께 바꾼다(`src/supervisor/accounts/account-judge.md` "알림이 읽는 상태 줄").
- **감독 로그에 1분마다 안내 줄 `account_note` 하나가 나온다:** 수동 선택 중인가, 구독 토큰의 만료가 30일 안인가, 발급 기록을 모르는가를 0과 1로만 적는다. `OLIVE_ACCOUNT_SWITCHING`과 상관없이 나온다. 바깥의 변환이 글자로 읽으므로 꼴을 바꾸려면 그쪽과 함께 바꾼다(같은 문서 "하루 글이 읽는 안내 줄").
- **목록의 줄마다 구독 토큰이 끊기는 때(`tokenExpiry`)가 있다:** `{"kind":"known","at":<epoch ms>}`는 발급 기록의 때 + 365일, `{"kind":"unknown"}`은 기록을 모르거나 아직 읽지 않은 것, `null`은 셀 대상이 아닌 줄(등록 밖, 꺼 둔 계정, 구독이 아닌 방식)이다. 감독이 1분마다 읽어 둔 값이고 토큰을 확인한 것은 아니다(같은 문서 "하루 글이 읽는 안내 줄"). **이 칸을 모르는 CLI는 답 전체를 버리고 목록을 모름으로 보인다: 이 칸을 읽는 CLI를 감독보다 먼저 깐다.**
- **고른 때는 공유 시계가 이미 확정한 하한이다**(`src/supervisor/runtime/shared-clock.ts`의 `floor`). 선택 기간도 그때부터 세므로 `until`이 벽시계로 센 값보다 조금 이를 수 있다. 같은 감독이 그 뒤에 받는 거절은 하한보다 이르지 않아, 시계가 물러나도 거절을 모르고 고른 선택이 그 거절을 넘지 못한다. 감독이 다시 뜨면 하한이 0부터라 이 보장이 끊긴다: `OLIVE_ACCOUNT_SWITCHING=on`이면 거절을 적을 때 다시 뜨기 전의 선택을 거절의 때로 낮추고(목록의 `pickedAt`도 바뀐다), 적기만 켠 감독은 낮추지 않는다. 하한이 아직 없으면 `clock_unavailable`이고 쓰지 않는다. 계정 명령은 하한을 올리지 않는다: 벽시계가 튄 순간에 불러도 다음 박자의 배정, 재전송, 수명 갱신은 부르지 않은 때와 같다.
- **한도에 걸린 계정은 고를 수 있다.** 답의 `effect`가 `blocked`면 적혔지만 그 계정이 지금 막혀 있다는 뜻이고, 그동안 역할은 자동 순서를 따른다. 그 역할에 풀지 않은 거절이 있으면 자동 순서로 가지 않고 계속 기다린다(`idle`이 `account_waiting`).
- **쓰기 전에 계정 표를 먼저 읽는다:** 계정 표가 없는 옛 장부나 고장 난 장부면 `ledger_unreadable`이고 쓰기를 부르지 않는다. 읽지 않고 쓰면 장부 전체가 고장으로 표시되고 감독이 끝난다.
- **기록:** 쓰기 요청마다 감독 로그 `admin_account` 한 줄(`command`, `account`, `seat`, `result`, `reason`)이다. 등록에도 장부에도 없는 이름은 옮기지 않는다: 잘못 붙여 넣은 글일 수 있다.
- **답이 상한(4,096바이트)을 넘으면** 줄을 빼고 뺀 수를 `omitted`에 싣는다. 막힌 것이 없는 줄(등록된 것 먼저), 막힌 등록된 줄, 등록 밖의 잠기거나 한도에 걸린 줄, 등록 밖이면서 역할을 기다리게 하는 줄의 차례다: 맨 뒤의 것은 이 목록이 아니면 이름을 알 길이 없다. 빠진 계정은 이름을 알면 `account-status`로 본다.

**모름 갈래와 종료 코드**(D-61의 CLI 공통 규칙: 0 완료, 1 실패, 3 대기, 64 사용법). 0이 아니면 stdout에 아무것도 쓰지 않고 stderr에 사유 낱말을 실은 한 줄만 쓴다.

| 코드 | 경우 | stderr의 사유 |
|---|---|---|
| 0 | 알려진 상태. stdout에 상태 한 줄 | 없음 |
| 3 | 감독은 답했지만 복원 5단계를 받아들이기 전이다. 장부를 읽지 않는다(복원 전 장부 값은 현관 기록과 합치기 전이라 내지 않는다) | `restore_not_done` |
| 1 | 감독에 닿지 못했다(감독 없음·기동 전·듣기 실패) | `no_socket`(소켓 파일 없음), `not_listening`(듣는 프로세스 없음), `connect_failed` |
| 1 | 감독이 상태를 읽지 못했다 | `ledger_unreadable`(끝 차례 뒤 포함), `stop_unrecorded`, `clock_unavailable`, `out_of_range`, `read_threw` |
| 1 | 답을 받지 못했다(자리 풀기와 계정의 쓰기는 요청을 다 보낸 뒤면 아래 `write_unknown:<까닭>`) | `timeout`, `closed`, `too_long`, `malformed`, `write_failed`, `clock` |
| 1 | 감독이 요청을 거절했다 | `busy`, `malformed`, `unknown_command` |
| 0 | 시험 작업: 새로 적었거나(`created`) 같은 줄이 이미 있다(`existing`). stdout에 시험 작업 한 줄 | 없음 |
| 3 | 시험 작업: 복원 5단계 전. 장부를 읽지 않는다 | `restore_not_done` |
| 1 | 시험 작업을 거절했다. 장부에 새로 적힌 것이 없다 | `disabled`(설정 꺼짐), `malformed`(칸 수·꼴), `not_alive`(끝 차례·끝낼 사유·문 닫힘), `stopped`, `intake_closed`, `owner_inactive`(소유자 입력이 취소·만료), `limit`(배정될 수 있는 대기 한도), `late`(요청 기한 정각 이후), `conflict`, `invariant_violation`(소유자가 접수한 입력이 아님 등), `ledger_refused`(그 밖의 장부 거절) |
| 1 | 시험 작업: 쓰기를 부르기 전에 멈췄다(적힌 것 없음) | `ledger_unreadable`(상태 읽기, 또는 `listInputs`·`listWaitingToolRequests` 실패: 이때 장부는 고장으로 표시된다), `stop_unrecorded`, `clock_unavailable`, `out_of_range`, `read_threw`, `random_unavailable` |
| 1 | 시험 작업: 쓰기를 불렀지만 답이 넘긴 값과 맞지 않거나 던졌다. **적혔는지 모른다** | `write_unknown` |
| 0 | 자리 풀기: `holds`는 자리 목록 한 줄, 쓰기는 자리 풀기 한 줄을 stdout에 | 없음 |
| 3 | 자리 풀기: 복원 5단계 전. 장부를 부르지 않는다 | `restore_not_done` |
| 1 | 자리 풀기를 장부가 거절했다. 적힌 것 없음 | `ledger_refused:<장부의 거절 이름>` |
| 1 | 자리 풀기를 통로가 거절했다. 적힌 것 없음 | `malformed`(칸 수·꼴, 파드 이름 규칙), `not_alive`(끝 차례·끝낼 사유·문 닫힘), `late`, `pod_started_later`(파드 시각이 감독 시계보다 늦음), `state_changed`(두 닫기: 지금 상태가 `fromState`와 다름, `holds`를 다시 읽는다), `disabled`(포트 없음: 조립 밖의 시험에서만) |
| 1 | 자리 풀기: 쓰기를 부르기 전에 멈췄다(적힌 것 없음) | `ledger_unreadable`(`holds`·상태 읽기), `stop_unrecorded`, `clock_unavailable`, `out_of_range`, `read_threw` |
| 1 | 자리 풀기: 쓰기를 불렀지만 답이 넘긴 값과 맞지 않거나 던졌다. 진입점이 쓰기 요청을 다 보낸 뒤 답 한 줄을 받지 못했거나 받은 답이 요청과 맞지 않는다. **적혔는지 모른다** | `write_unknown`, `write_unknown:<closed·too_long·malformed·timeout·clock·mismatched>` |
| 0 | 실행 목록: `runs` 한 줄을 stdout에 | 없음 |
| 3 | 실행 목록: 복원 5단계 전. 장부를 읽지 않는다 | `restore_not_done` |
| 1 | 실행 목록을 읽지 못했거나 거절했다 | `ledger_unreadable`, `out_of_range`(정한 이름 밖의 역할), `read_threw`, `malformed`, `disabled`(포트 없음: 조립 밖의 시험에서만) |
| 0 | 계정: 읽기는 `olive-accounts/v2` 한 줄, 쓰기는 `olive-account-action/v1` 한 줄을 stdout에. 할 일이 없었던 `nothing_to_*`도 0이다 | 없음 |
| 3 | 계정: 복원 5단계 전. 장부를 부르지 않는다 | `restore_not_done` |
| 1 | 계정을 통로가 거절했다. 적힌 것 없음 | `malformed`, `account_unknown`, `account_not_registered`, `account_disabled`, `method_not_allowed`, `credits_disabled`, `not_in_order`, `method_locked`, `account_waiting`, `clock_behind`, `duration_out_of_range`, `unlock_subscription_only`(뜻은 `protocol.ts`의 `REFUSED_REASONS`), `not_alive`, `late`, `disabled`(포트 없음) |
| 1 | 계정을 장부가 거절했다. 적힌 것 없음 | `ledger_refused:<장부의 거절 이름>` |
| 1 | 계정: 쓰기를 부르기 전에 멈췄다(적힌 것 없음) | `ledger_unreadable`, `stop_unrecorded`, `clock_unavailable`, `out_of_range`, `read_threw` |
| 1 | 계정: 쓰기의 답을 믿을 수 없다. **적혔는지 모른다.** `accounts`로 다시 읽는다 | `write_unknown`, `write_unknown:<closed·too_long·malformed·timeout·clock·mismatched>` |
| 64 | 인자가 `status`·`holds`·`runs`·`accounts` 하나이거나, `test-job`과 값 여섯, 자리 풀기 쓰기나 계정 명령과 그 칸 수의 값(빈 값 없음, 요청 한 줄 1,024바이트 이하)이 아니다 | 사용법 |

**기한과 상한.** 기한은 기다림을 시작하기 전에 정하고, 받는 순간의 단조 시각으로 판정한다(정각 이후면 타이머가 아직 불리지 않았어도 만료). 시각을 읽지 못하면 기한이 지난 것으로 본다.

| 자리 | 값 | 정하는 때 | 판정하는 때 | 넘으면 |
|---|---|---|---|---|
| 진입점: 붙기·요청·답 한 줄 | 5초(`clientWaitMs`). CLI의 kubectl 요청 상한 20초보다 짧게 | 붙기 전 | 연결 성공(정각 이후면 요청을 쓰지 않고 닫음)·답 한 줄·끊김·연결 실패를 받는 순간 | 1(`timeout`) |
| 감독: 요청 한 줄 받기 | 2초(`serverWaitMs`) | 연결을 받은 순간 | 줄바꿈까지 받은 순간 | 답하지 않고 닫음 |
| 감독: 답 한 줄 쓰기 | 2초(`serverWriteWaitMs`) | 첫 쓰기 전 | drain·타이머를 받는 순간(drain이 오지 않아도 타이머가 회수) | 남은 바이트를 버리고 닫음(연결 자리 회수) |
| 요청 한 줄 | 1,024바이트(줄바꿈 포함) | | | 답하지 않고 닫음 |
| 답 한 줄 | 4,096바이트(CLI가 받는 진입점 출력 상한과 같다) | | | 1(`too_long`) |
| 동시 관리 연결 | 4 | | 연결을 받는 순간 | `busy`를 답하고 닫음(1) |
| 시험 작업·자리 풀기·계정: 쓰기 | 요청 받기 기한(`serverWaitMs`, 2초) | 연결을 받은 순간 | 쓰기 바로 앞(문 다음) | `late`(1), 적지 않음 |
| 자리 풀기: `holds` | 장부에서 64줄(`RELEASE_LIMITS.holdsReadCap`), 답 한 줄 4,096바이트 | | 읽기·답을 만들 때 | 뒤의 줄을 빼고 `truncated: true` |
| 실행 목록: `runs` | 끝나지 않은 실행 64줄(`RUNS_LIMITS.open`), 끝난 실행 10줄(`RUNS_LIMITS.ended`), 답 한 줄 4,096바이트 | | 읽기·답을 만들 때 | 오래된 줄을 빼고 `truncated: true`(끝난 실행의 10줄은 잘림으로 세지 않음) |
| 시험 작업: 대기 | 1(`TEST_JOB_LIMITS.maxQueued`). 배정될 수 있는 대기(상태 한 줄의 `queued`: 배정 전 부탁 + 자리를 받기 전 실행, 출처 가리지 않음. 여기서 소유자 입력이 취소·만료된 대기 부탁을 뺀 수)가 이 수 이상이면 받지 않는다. 작업 자리는 통틀어 하나다 | | 상태 읽기, 한도에 닿으면 `listWaitingToolRequests` | `limit`(1) |

**뒤 조각이 지켜야 할 것.**

- **차트 짝(homelab):** `/tmp` emptyDir는 감독 컨테이너에만 붙이고(다른 컨테이너가 같은 볼륨을 붙이면 그 컨테이너가 소켓에 닿는다), 감독 컨테이너는 uid 하나로 돈다. `/tmp`를 읽기 전용으로 바꾸지 않는다(듣지 못하면 상태가 늘 1이다). 소켓 파일의 권한은 bind 때 umask로 정해지고 `0600`은 그 뒤라, 컨테이너의 umask는 그룹·기타의 쓰기를 막는 값(기본 022)으로 둔다.
- **homelab CLI:** 지금 CLI는 0이 아닌 코드를 모두 "감독 관리 진입점이 실패했다(exit N)"로 낸다. 3을 "복원 전이라 상태 모름"으로, 1을 "감독에 닿지 못함·읽지 못함"으로 보이는 일은 CLI 쪽 작업이다. stdout은 0일 때만 읽는다.
- **차트 짝(homelab), 시험 작업:** `OLIVE_TEST_JOBS`는 시험 클러스터의 값에서만 `on`으로 둔다. **운영 값에서 `on`이면 CI가 거절한다**(차트 쪽 확인은 그 PR의 일이다. 이 저장소의 기본은 꺼짐이고, `on`·`off` 밖의 값은 감독이 91로 뜨지 않는다). 소유자 입력은 현관(O08)이나 시험 현관 대역이 장부에 접수한 것만 쓴다: 이 명령이 입력을 만들지 않으므로 현관도 대역도 없는 클러스터에서는 한 바퀴를 볼 수 없다. `OLIVE_TEST_FRONTDOOR`도 같은 규칙이다: 시험 값에서만 `on`, 운영 값에서 `on`이면 CI가 거절한다. 감독은 그 `on`을 `OLIVE_ENVIRONMENT`가 `vm`일 때만 받으므로(D-125), 차트 쪽은 VM 값의 `registry.environment`를 `vm`으로 두고, CI가 대역 켜짐과 그 이름을 함께 대조한다(둘 다 뒤 homelab PR의 일). `OLIVE_TEST_REPLY`(위 "시험 고정 답")도 VM 값에서만 `on`이고, 운영 값에서 켠 것을 거절하는 CI는 homelab의 일이다. 감독은 그 `on`을 `vm` + 실제 현관 + 대역 꺼짐에서만 받는다.
- **homelab CLI, 시험 작업:** `homelab olive`의 시험 작업 명령은 `bun src/main/admin.ts test-job …`을 같은 exec로 부르고 0일 때만 stdout의 `olive-test-job/v1` 한 줄을 읽는다. `write_unknown`·`timeout`이면 같은 키로 다시 부르기 전에 `status`의 `queued`를 본다(위 "같은 키로 다시 부르기").
- **homelab CLI, 실행 목록:** 0일 때만 stdout의 `olive-runs/v1` 한 줄을 읽고 모르는 판은 해석하지 않는다. 이 명령을 모르는 옛 감독 이미지의 진입점은 사용법 오류(64)로 끝나므로, 64면 `status`와 `holds`만으로 보인다. 목록에서 빠진 실행을 완료로 적지 않는다: 열보다 오래전에 끝났거나 잘렸을 수 있다.
- **homelab CLI, 자리 풀기(`homelab olive release`, D-160):** `holds`를 읽어 실행마다 다음 행동과 절차를 보이고, 쓰기 전에 `holds`를 다시 읽어 맞는 명령 하나만 부른다. 0일 때만 stdout의 `olive-holds/v2`·`olive-release/v1` 한 줄을 읽고 모르는 판은 해석하지 않는다. 결과 포기(`abandon_result`)를 안내할 때 `checkingSince`부터 지금까지를 기다린 시간으로 보인다. 1이면 stderr의 `ledger_refused:<이름>`으로 장부의 거절 이름을 그대로 보인다(`pod_started_too_early`는 파드를 한 번 더 바꾸고, `start_may_launch`는 `closableAt`과 지시 이력으로 "기다린 뒤 파드 교체"와 "기다려도 안 됨"을 가른다, ledger.md "관리자 닫기를 부르는 쪽". 확정 멈춤(장부 판 10)의 거절 `reference_mismatch`(넘긴 실행기가 그 실행의 지정 실행기가 아님)·`not_operator_closed`·`waiver_exists`(이 실행에 멈춤 근거가 이미 있음, 이번 요청의 근거라는 뜻은 아님)·`finalize_not_due`의 다음 행동은 ledger.md "판 10의 확정 멈춤을 부르는 쪽"). 확정 멈춤의 `executorId`는 그 실행을 닫을 때 holds에서 본 그 실행의 `executorId`를 넘긴다. **배포 차례는 CLI가 먼저다:** `waive-finalize`와 장부 판 10의 새 거절 이름 셋·`waived`를 읽는 CLI를 판 10 이미지(digest)보다 먼저 배포한다(CLI는 목록 밖 거절 이름이 붙은 답을 해석하지 않는다. 판 9 이미지의 관리 진입점은 이 명령을 사용법 오류(64)로 거절한다). `released`와 `slotFree`를 두 줄로 따로 보이고, 실행기 쪽 출구가 들어가기 전에는 "감독 쪽 자리가 풀려도 실행기가 새 시작을 거절할 수 있다"를 함께 보인다. 파드 이름과 뜬 시각은 쿠버네티스에서 새 파드의 것을 읽어 넘기고 지어내지 않는다(D-97). 결과 포기의 사유는 사람이 고르고, 종료 영수증 ID는 `holds`의 값을 그대로 넘긴다. `write_unknown`·`timeout`이면 다시 쓰기 전에 `holds`를 읽는다. 확정 멈춤만은 `holds`로 확인할 수 없어 같은 근거로 다시 요청하고, `waived`·`waiver_exists`면 멈춘 것으로, `finalize_not_due`면 근거 줄 없이 멈출 것이 없는 것으로 보인다(위 "장부의 거절").

### 장부 사본 작업

감독 장부의 하루 한 번 사본을 R2에 둔다(D-204·D-266~D-269). 장부는 감독만 열 수 있어서, 별도 네임스페이스의 CronJob(`bun src/main/ledger-copy.ts`)이 감독 포트에 붙어 사본을 받는다. 감독 쪽은 `src/supervisor/transport/ledger-copy-socket.ts`, 설명은 `src/supervisor/transport/server.md` "장부 사본 내주기"다.

- **기본 꺼짐:** 감독은 `OLIVE_LEDGER_COPY_NAMESPACE`가 있을 때만 사본 작업 갈래를 연다. 없으면 사본 작업 인증서(`spiffe://olive.internal/ns/<ns>/ledger-copy`, 클라이언트 용도, DNS SAN 없음)는 실행기 판정으로 가서 `identity_mismatch`로 끊긴다.
- **계약 판 밖이다:** 두 끝이 같은 이미지에 들고, 사본 작업에는 서명 키가 없어 신원은 상호 TLS뿐이다. 바이트 꼴은 `src/ledger-copy/wire.ts` 하나가 원천이다(`olive-ledger-copy/1`: 요청 한 줄, 머리 한 줄, 사본 바이트).
- **감독이 하는 일:** 한 번에 하나, 요청 기한 10초, 전송 기한 600초. 장부의 `snapshotImage`(`createSnapshot`과 같은 그림을 디스크 없이 메모리로)로 사본을 떠서 보내고 놓는다. 감독 쪽에 지울 로컬 사본이 없다. **사본을 뜨는 동안 감독의 다른 일이 모두 기다린다**(상한 없음, `src/ledger/ledger.md` "사본"). 사본 상한은 128MiB [가정]이다(`LEDGER_COPY_MAX_BYTES`).
- **작업이 하는 일:** 바이트 수·sha256·SQLite 사본 기록(식별·장부·시각)·`quick_check`를 대조한 뒤 R2에 올리고(아래), 끝에 작업 폴더(`TMPDIR` 아래 새 폴더)를 지운다. 기록은 stdout JSON 한 줄(식별·크기·해시·객체 이름·사유·수)이다. 자격 값·R2 endpoint(계정 ID가 든다)·사본 바이트는 기록·argv·오류 글에 싣지 않는다.
- **R2 자격과 설정:** 차트가 주는 env `OLIVE_LEDGER_COPY_R2_DIR`(절대 경로. 그 안의 파일 `R2_ACCESS_KEY_ID`·`R2_SECRET_ACCESS_KEY`·`R2_ENDPOINT`), `OLIVE_LEDGER_COPY_BUCKET`(S3 버킷 이름 꼴), `OLIVE_LEDGER_COPY_RETENTION_DAYS`(1 이상 정수, 차트는 14, D-204). 자격 파일은 감독에 붙기 전에 읽는다(못 읽으면 `r2_unreadable`, 꼴이 틀리면 `r2_invalid`, 둘 다 111). endpoint는 https origin만 받는다.
- **R2 클라이언트:** 새 의존성 없이 Bun 내장 `Bun.S3Client`(SigV4, 지역 `auto`, path-style)를 쓴다(`src/ledger-copy/store.ts`). 목록 응답의 XML도 Bun이 읽는다.
- **객체 이름(D-267의 전용 버킷 안):** 사본 하나에 객체 둘, `ledger/<YYYYMMDDTHHMMSS.mmmZ>-<snapshotId>.db`(사본 그대로, D-268로 암호화 없음)와 같은 이름의 `.json`(짝 기록: `{"protocol":"olive-ledger-copy-object/1","snapshotId","ledgerId","takenAt","bytes","sha256"}` 한 줄). 시각은 감독이 사본을 뜬 때(UTC)이고 폭이 고정이라 이름 순이 시각 순이다. snapshotId는 사본마다 새 값이라 같은 날 다시 돌려도 앞 사본을 덮지 않는다. 원천은 `src/ledger-copy/objects.ts`다.
- **올리기와 대조:** 작업 폴더의 사본을 메모리로 다시 읽어 머리와 대조 → 사본 PUT 한 번 → 되읽어 크기·sha256 대조 → 짝 기록 PUT → 되읽어 대조. 대조가 끝나기 전에는 0이 아니다. **짝 기록이 있는 사본만 온전한 사본이다**(짝 기록은 사본 대조 뒤에만 올린다). 실패하면 이번 키(이번 snapshotId의 둘)만 짝 기록, 사본 차례로 지운다(기록의 `cleanup`: `none`·`removed`·`failed`).
- **PUT 한 번만 쓴다(multipart 없음):** R2의 PUT 한 번 상한 5GiB보다 사본 상한 128MiB가 작다. 넘는 머리는 받기에서 거절되고, 올리기도 `too_large`로 멈춘다. PUT 한 번은 다 받거나 객체가 없어서 부분 업로드가 남지 않는다. **함정:** Bun 1.4.5는 `Bun.file`을 넘기면 5MiB(기본 partSize)를 넘는 파일을 multipart로 올린다. 그래서 바이트로 넘긴다(시험이 가짜 수신점에서 POST·질의 붙은 PUT이 없음을 본다).
- **보관 지우기(14일, D-204·D-267):** 올려 대조한 뒤에만 `ledger/` 목록을 끝까지 읽어 지운다. 지우는 것은 이 작업의 이름 꼴이면서 이름의 시각이 지금보다 보관 일수를 넘게 오래된 객체뿐이다. **이번 사본과 짝 기록이 있는 가장 새 사본은 나이와 상관없이 남긴다.** 다른 접두사·다른 이름 꼴은 건드리지 않는다. 방금 올린 사본이 목록에 없으면 아무것도 지우지 않는다(`missing_new`). 같은 사본은 짝 기록을 먼저 지우고, 짝 기록을 못 지우면 사본도 남긴다. 목록·지우기 실패는 올리기 성공을 뒤집지 않고 116으로 드러난다.
- **기한:** 받기 660초, 그 뒤 R2 전체(올리기·되읽기·목록·지우기) 900초. 합(1560초)이 차트의 `activeDeadlineSeconds` 1800보다 짧아 기록 한 줄이 남는다. 기한을 넘긴 단계는 `timeout`이다.
- **따로인 것:** 사본에서 뜬 장부의 보류를 푸는 관리 명령.

| 코드 | 이름 | 뜻 |
|---|---|---|
| 0 | `ok` | 받고 대조하고 R2에 올려 되읽어 대조했고, 보관 지우기도 끝났다(`object`·`deleted`·`kept`) |
| 110 | `settings` | 환경이 없거나 꼴이 틀렸다(`OLIVE_SUPERVISOR_ADDR`(IPv4:포트)·`OLIVE_SUPERVISOR_SERVER_NAME`·`OLIVE_SUPERVISOR_URI`·`OLIVE_TLS_DIR`·`OLIVE_TRUST_DIR`·`OLIVE_LEDGER_COPY_R2_DIR`·`OLIVE_LEDGER_COPY_BUCKET`·`OLIVE_LEDGER_COPY_RETENTION_DAYS`) |
| 111 | `material` | 인증서·키·신뢰 묶음·R2 자격 파일을 읽지 못했거나 꼴이 틀렸다(`reason`: `unreadable`·`certificate_shape` 등, `r2_unreadable`·`r2_invalid`). 감독에 붙기 전이다 |
| 112 | `unreachable` | 감독에 붙지 못했다(감독이 꺼진 동안은 새 사본이 없다, D-266) |
| 113 | `refused` | 감독이 거절했다(`busy`·`bad_request`·`snapshot_hold`·`too_large` 등, 기록의 `reason`) |
| 114 | `transfer` | 머리·바이트 수·해시·사본 기록이 맞지 않거나 작업 폴더에 쓰지 못했다. 감독이 이 신원을 받지 않을 때(TLS 1.3에서 거절이 붙은 뒤에 온다)도 머리 전에 닫혀 여기다 |
| 115 | `upload` | 받았지만 R2에 올려 대조하지 못했다. `step`(`read_source`·`put_copy`·`verify_copy`·`put_manifest`·`verify_manifest`), `reason`(`auth`·`no_bucket`·`not_found`·`network`·`timeout`·`other`·`mismatch`·`source_mismatch`·`io`·`name`·`too_large`), `cleanup` |
| 116 | `prune` | 새 사본은 R2에 올려 대조했지만 보관 지우기가 실패했다. `step`(`list`·`delete`), `reason`(목록·지우기의 실패 이름 또는 `missing_new`), `deleted`·`failed`(객체 수) |

### 이 진입점에 없는 것

- **현관(O08):** 권위 정지 기록·게시 결과·현관과 관측 중계의 이웃 행을 주는 포트. 실제 현관과 시험 현관 대역이 모두 꺼져 있으면(기본) 셋 다 던지고(모름) 복원 1단계가 모름으로 남는다. 시험 값에서는 시험 현관 대역(위)이 대신한다. 실제 현관의 허용 이름은 위 "실제 현관" 절을 따른다.
- **새 시작 지시(D-90 자동 닫기와의 관계):** D-90 박자의 증거 포트는 이 진입점에 있다(같은 답 줄의 증거·맡기지 않을 실행기, 프로세스당 증거 장부 하나). 그래도 실제 현관과 시험 현관 대역이 모두 꺼져 있으면 장부에 이미 있는 시작(앞 프로세스가 적은 것)이 닫히지 않는다: 순서기는 복원 5단계를 받아들인 뒤에만 박자를 부르는데, 현관 포트가 없어 복원 1단계를 되풀이하므로 D-90 박자는 늘 `skipped:restore_not_done`이고 그 실행은 그 상태(`preparing` 등) 그대로 남는다. 복원을 마친 뒤에도 닫히는 것은 D-90 조건을 모두 충족한 기존 시작뿐이다: 시한 뒤 반영된 빈 전체 인사가 그 실행을 싣지 않았고, **다른 장부 열기(앞 프로세스)의 송신 표식이 없어야 한다**. 앞 프로세스가 표식을 적고 실었을 수 있는 시작은 장부가 `sent_by_other_open`으로 거절해 닫지 않는다. 같은 박자의 새 인사 갈래(그 실행기의 인사가 시한 전뿐이면 연결을 한 번 닫아 다시 인사하게 함)도 복원 5단계 뒤에만 돌고, 장부가 거절할 시작이어도 연결은 닫힐 수 있다(`src/supervisor/dispatch/unreceived.md` "새 인사를 부르는 갈래"). 반영된 전체 인사가 아예 없는 실행기(`no_full`)는 이 갈래가 닫지 않으므로, 그 실행기의 받은 적 없는 시작은 관리자 닫기(D-91)로 간다. 이 진입점에서 새로 닫힐 시작이 생기지 않는 것은 증거가 아니라, 현관이 둘 다 꺼져 있으면 접수가 열리지 않고 현관이 있어도 아래 배정 정책이 운영 값에서 요청 한도 0·실행 계획 없음·사실 모름이라 새 시작이 적히지 않기 때문이다. 시험 값에서는 고정 T1 부탁(위 "시험 배정 값", D-130)만 배정 전 사실을 지나 새 시작이 적힐 수 있고, 나머지 부탁은 배정 전 사실 다섯이 모름이라 적히지 않는다(고정 계정은 `OLIVE_ACCOUNT_NAME`이 없거나 빈 값일 때만 비어 있다).
- **배정 정책의 빈 칸(운영 값의 실행 계획·요청 한도·배정 전 사실):** 진단 설정이 있으면 진단에만 채우고(위 "진단 배정"), 작성 설정과 활성 작성 실행기까지 있으면 작성에도 채운다(위 "작성 배정"). 아래는 둘 다 없을 때다. 채운 칸은 넷이다(`src/supervisor/runtime/assign-policy.md`). 등록행은 조립이 적용한 등록표 문서의 활성 행에서 만들고 키 식별은 등록표 상태(`keyFor`)의 답만 쓴다. 기대 프로필 revision은 `OLIVE_PROFILE_REVISIONS`에서, 고정 계정은 `OLIVE_ACCOUNT_NAME`에서(D-126. 없으면 비어 있어 고르기가 `no_account`로 보류한다), 자격 판은 `OLIVE_ACCOUNT_REVISION`에서 오고, 자격 참조 포트는 값 송신과 같은 파일 포트·정책의 `roleCredentialPort`다(가짜 값을 받는 역할에는 파일을 열지 않는다). **자격은 후보가 있을 때만 묻는다:** 배정 박자는 자격 없이 먼저 고르고, 부탁·배정 전 사실·역할·대상·허용 표·등록행·기대 revision과 고정 계정을 모두 통과한 후보가 있을 때만 자격 참조를 묻는다(`src/supervisor/dispatch/assign-loop.md` "잇기"). 맞는 실행기가 없는 부탁에서는 자격 파일을 열지 않는다. 실행 계획·요청 한도·배정 전 사실은 시험 값에서만 시험 배정 값(위)이 채운다. **운영 값의 박자는 부탁을 고르기 전에 멈춘다:** 진입점의 요청 한도가 `{ admin: 0, alert: 0 }`이라, 접수가 열리고 박자 처음의 읽기가 모두 알려져도 `planNext`가 그 정책을 거절해 박자 전체가 `not_run`/`policy_rejected`로 끝난다. 시험 값에서는 한도가 양수라 그다음 배정 전 사실을 보고, 고정 T1 부탁(D-130)이 아니면 앞 실행 사실이 `true`면 `refused`/`prior_run_end_unconfirmed`, `false`면 근거 원천이 없는 다섯 사실로, 실행·점유 읽기 실패면 여섯 사실로 `evidence_missing` 보류된다(고르기는 사실을 역할·등록보다, `true`인 사실을 누락보다 먼저 본다). 기존 실행 줄의 값 송신(`borrowCredentialValue`)은 revision을 보지 않고 계정·방식·지문과 실행 상태·접수 문으로 판단한다. 기동 기록 `assign_inputs`(판 값이 있는가, 기대 revision의 쓰임 `none`·`single`·`split`, 계정 수), `test_assign`(시험 배정 값의 켜짐·실행 계획 수·요청 한도)와 `assign_policy`(등록행 수)에 채운 것이 남는다.
- **도구 처리기를 부르는 길:** 처리기 포트를 만드는 자리(`RunningSupervisor.tools`)만 있다.
- **장부 경보 `closed_run_started`의 전달(E16): 감독 로그 한 줄뿐(D-127).** 닫힌 실행의 늦은 시작 영수증마다 `ledger_alert` 한 줄(`reason: closed_run_started`, 실행 ID, `delivery`)을 남긴다. 상태 한 줄·지표·알림으로는 내지 않는다. 같은 영수증(실행 ID·영수증 ID)의 재전송은 프로세스에서 한 줄뿐이고, 감독이 다시 뜨면 다시 한 줄(`duplicate`)을 남긴다(`src/supervisor/runtime/boot.md` S43·"남는 한계").
- **닫힌 실행의 "아직 돈다"는 답(E17): 경보 한 줄뿐이고 자리는 막지 않는다(D-128).** 닫힌 실행을 지정 실행기가 같은 세대의 `running`으로 답하면(인사·조회) 장부가 답에 경보(`closed_run_running`)를 싣고 감독이 E16과 같은 `ledger_alert` 한 줄(`coverage`)로 낸다(같은 실행의 같은 경보는 프로세스에서 한 줄). 상태·점유는 그대로라 같은 종류의 다음 시작은 막히지 않는다(`src/ledger/ledger.md` "닫힌 실행이 아직 돈다는 운영 답").
- **차트 짝(N5c).** 연결 하나 닫기(`closeConnection`)는 위 D-90 박자의 새 인사 갈래만 부른다.

## 공개 저장소

tailnet 이름(`*.ts.net`)과 Tailscale 주소를 코드·로그·이미지에 두지 않는다(공용 빌드가 막는다). 시크릿 값은 저장소·로그·이미지에 두지 않는다. 개발·빌드·시험의 비밀은 Infisical에서 환경변수로만 받고 파일(`.env` 등)로 만들지 않는다. 실행 시의 키는 다르다: 작업자 실행기는 키 **경로**만 환경에서 읽고, PEM **값**(효과 서명 개인 키, TLS 키)은 제어 컨테이너에만 붙인 Secret 파일에서 읽는다(D-73·D-100).
