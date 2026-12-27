# 올리브 이미지 계약(감독과 작업자 실행기가 이 이미지 하나를 쓰고, 역할은 실행 명령으로 고른다):
# - amd64 단일 빌드. app-build가 --platform linux/amd64로 부른다. 아키텍처별 파일을 받아야 하면
#   ARG TARGETARCH를 기본값 없이 선언한다. 기본값이 있으면 그것이 플랫폼 인자를 이긴다.
# - test 단계가 있어야 한다. app-build가 --target test로 시험을 돌린다. 공용 빌드는 마지막 단계를 이미지로 낸다.
# - 비root uid 65532. 루트 파일시스템은 읽기 전용이고, 쓰기는 파드가 컨테이너마다 붙인 마운트에서만 된다: 감독·장부 초기화·작업자 실행기
#   제어 컨테이너의 /tmp(init 컨테이너에는 없다. homelab CI의 olive-executor-split·olive-supervisor-env가 init의 표 밖
#   마운트를 막는다), init 컨테이너의 /opt/olive-agent(emptyDir agent-bin, 대리 설치 대상)와 /opt/olive-generation(세대 표식), 작업자 실행기 제어 컨테이너의
#   저장소 폴더(OLIVE_STORE_DIR)와 링크 폴더(대리 소켓), 감독의 장부·결과 폴더(README "이미지 계약"). 듣는 포트를 이미지에 적지 않는다.
# - hc 실행 파일과 /etc/claude-code가 없다(D-37). 모델 CLI를 넣지 않는다.
# - 들이는 실행 파일은 대리 하나다: /opt/olive/olive-agent(src/main/role-agent.ts를 컴파일한 glibc 동적 링크 파일, D-107).
#   이 이미지에서는 돌지 않고, init 컨테이너가 bun src/main/agent-install.ts로 공유 볼륨에 놓아 역할 컨테이너(glibc 계열)가 돌린다(D-103).
#   BUN_OPTIONS·BUN_BE_BUN·BUN_JSC_*·LD_PRELOAD는 대리 코드보다 먼저 읽히고 컴파일 플래그로 끌 수 없다. 역할 컨테이너 환경이 막는다(README "뒤 조각").
# 기반 이미지는 digest로 고정하고 Renovate가 올린다. 두 FROM, .bun-version, @types/bun은 같은 Bun 버전이다.

# 셸이 있는 slim 단계. 고정 파일과 기반 이미지 안의 실제 Bun 버전이 다르면 여기서 멈춘다.
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS deps
WORKDIR /app
COPY .bun-version package.json bun.lock ./
RUN test "$(bun --version)" = "$(cat .bun-version)" \
  && bun install --frozen-lockfile --production

# 역할 컨테이너의 대리를 Bun 런타임째 파일 하나로 만든다. deps가 이미 대조한 bun을 쓰므로 내장 판이 .bun-version과 같다.
# - --target=bun-linux-x64: 빌드 호스트와 같은 대상이라 이 bun 자신을 담고 내려받지 않는다(musl 대상은 이 glibc 단계에서 런타임을 내려받는다).
#   Bun에는 정적 리눅스 대상이 없어 이 파일은 glibc 로더에 묶이므로 역할 이미지는 glibc 계열로 한정한다(D-107).
#   dumpable.ts가 여는 "libc.so.6"은 musl에서도 열린다(src/body/reap.ts). 이 한정은 libc 이름 때문이 아니다.
# - autoload 끔: 컴파일 파일은 기본으로 실행 폴더의 .env와 bunfig.toml(preload 포함)을 읽는다. 대리는 역할 컨테이너의 작업 폴더에서
#   prepare 전에 뜨므로, 끄지 않으면 그 폴더에 파일을 둘 수 있는 쪽이 대리의 환경을 바꾸거나 코드를 먼저 돌릴 수 있다.
FROM deps AS agent-build
COPY src ./src
RUN bun build --compile --target=bun-linux-x64 --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  src/main/role-agent.ts --outfile /out/olive-agent

# 최종 이미지의 파일 내용. 마지막 단계는 이 위에 실행 설정만 얹는다.
FROM oven/bun:1.4.5-distroless@sha256:3a210956422ad81cf7532e1fc1f2eb9275d6ef4c2337a9d25d530f798e80726a AS runtime-files
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY --from=agent-build /out/olive-agent /opt/olive/olive-agent
# Bun의 저작권 글. 공개 레지스트리에 올리는 이미지인데 oven/bun 이미지에는 이 글이 없다. 태그는 .bun-version의 판이고, 판을 올리면 해시도 다시 잰다.
# 이 글은 함께 링크된 것(JavaScriptCore 등)의 라이선스를 이름과 링크로만 적는다. LGPL과 Apache의 전문은 바탕의 common-licenses에 있다.
ADD --checksum=sha256:362fe32c954ec829240bd7429c53d705eef08c6bfa45ffc2d02005f857cba4dd --chmod=0644 https://raw.githubusercontent.com/oven-sh/bun/bun-v1.4.5/LICENSE.md /usr/share/doc/bun/LICENSE.md

# distroless에는 셸이 없어 최종 단계에서 RUN을 쓸 수 없다. 그래서 최종 이미지의 파일 내용을 셸이 있는 단계로 통째로
# 복사해 검사한다. 최종 단계는 runtime-files에 실행 설정(USER·ENTRYPOINT·CMD)만 더하므로 파일 내용은 같다.
# - Bun 버전: distroless의 bun을 직접 실행한다. 심링크면 /rootfs 밖(이 단계의 bun)을 가리킬 수 있어 일반 파일인지 먼저 본다.
# - hc: 이름이 hc인 것은 종류와 위치를 가리지 않고 하나도 없어야 한다(감독·작업자 파드에 hc가 없다, O09 완료 조건).
# - /etc/claude-code: 관리 설정이 있으면 옛 작성 어댑터가 시작을 거절한다(supervisor.md §5.1). 깨진 심링크도 막으려고 -L도 본다.
# - 대리: 일반 실행 파일이고, BUN_BE_BUN=1이면 대리 대신 내장 bun으로 돌아 그 판을 찍는다(제어와 같은 판인지).
#   이 단계는 glibc라 실제로 뜨므로, 환경 없이 띄우면 대리 진입점의 "환경 없음" 81로 끝나는지 본다(묶음이 진입점을 타는지).
# - 저작권 글: Bun의 글과 그 글이 이름으로 가리키는 전문이 있고 비지 않았다.
FROM deps AS image-check
COPY --from=runtime-files / /rootfs/
# - 판은 대입 한 줄로 받아 그 명령의 성공과 값 비교를 따로 && 로 잇는다. test "$(명령)" = "…"는 명령이 실패해도
#   찍은 문자열만 맞으면 통과한다(비교의 종료 코드만 남는다). 기대값이 비면 두 빈 문자열이 같아지므로 비지 않은지도 본다.
# - 모든 검사는 한 RUN의 && 사슬이다. 하나라도 ;로 끊기면 앞 검사의 실패가 결과 파일 만들기를 막지 못한다.
RUN expected="$(cat /app/.bun-version)" && test -n "$expected" \
  && test -f /rootfs/usr/local/bin/bun && test ! -L /rootfs/usr/local/bin/bun \
  && runtime_version="$(env -i /rootfs/usr/local/bin/bun --version)" && test "$runtime_version" = "$expected" \
  && test -z "$(find /rootfs -name hc -print -quit)" \
  && test ! -e /rootfs/etc/claude-code && test ! -L /rootfs/etc/claude-code \
  && test -f /rootfs/opt/olive/olive-agent && test ! -L /rootfs/opt/olive/olive-agent && test -x /rootfs/opt/olive/olive-agent \
  && agent_version="$(env -i BUN_BE_BUN=1 /rootfs/opt/olive/olive-agent --version)" && test "$agent_version" = "$expected" \
  && { env -i /rootfs/opt/olive/olive-agent; test "$?" -eq 81; } \
  && test -s /rootfs/usr/share/doc/bun/LICENSE.md && test -s /rootfs/usr/share/common-licenses/LGPL-2 \
  && test -s /rootfs/usr/share/common-licenses/LGPL-2.1 && test -s /rootfs/usr/share/common-licenses/Apache-2.0 \
  && touch /image-check.ok

# 위 검사 결과 파일을 받아 오는 것이 test가 image-check를 기다리게 하는 장치다. BuildKit은 목표 단계가 기대지 않는
# 단계를 건너뛴다. app-build의 push job은 test job 뒤에 같은 커밋·같은 digest로 다시 빌드한다.
FROM deps AS test
COPY --from=image-check /image-check.ok /tmp/image-check.ok
RUN bun install --frozen-lockfile
COPY . .
# `bun test`를 바로 부르지 않는다. 시험이 0개인 파일이 있어도 0으로 끝나기 때문이다. `bun run test`(test/run.ts)는
# JUnit 결과에서 파일마다 실제로 실행된 시험 수를 확인하고, 결과가 없거나 0개인 파일이 있으면 실패한다.
RUN bun run check && bun run test

# 역할을 고르지 않으면 실패하는 진입점을 기본으로 둔다. 파드는 command로 역할을 고른다(README "이미지 계약").
# ENTRYPOINT를 비워 command가 그대로 돌게 한다. 기반 이미지의 ENTRYPOINT(bun)에 기대지 않는다.
FROM runtime-files
USER 65532:65532
ENTRYPOINT []
CMD ["bun", "src/main/no-role.ts"]
