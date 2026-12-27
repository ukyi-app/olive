import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CONNECTOR_PATH } from "../../src/body/config.ts";
import { readText, root } from "../files.ts";
import { BUN_LICENSE_PATH, bunLicenseCopy, fetching, licenseChecks } from "./licenses.ts";

// 본체 이미지(images/body/)의 계약: 기반 이미지 고정, Claude Code 배포본 없음과 붙일 자리, 본체 init·MCP 연결기의 musl 컴파일과 자리,
// uid 10002, 쓰기 가능한 곳 /b 하나, 관리 설정의 자리.

const CONTAINERFILE = "images/body/Containerfile";
// 배포본을 붙일 자리. 본체 init의 셋째 인자(homelab 세션 파드 차트가 주는 /opt/claude/claude)의 폴더이고, 차트가 이 폴더에 읽기 전용으로 붙인다.
const CLAUDE_DIR = "/opt/claude";
// 본체 init의 자리. homelab 세션 파드 차트의 session.body.initPath가 이 값이고 본체 컨테이너 argv의 첫 자리다.
const INIT_PATH = "/opt/olive/olive-body-init";

type Stage = { base: string; name?: string; lines: string[] };

// 주석을 빼고 `\` 줄 잇기를 합친 뒤 FROM마다 단계로 나눈다(test/dockerfile.test.ts와 같은 읽기).
async function stages(): Promise<Stage[]> {
  const logical = (await readText(CONTAINERFILE))
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n")
    .replace(/\\\n\s*/g, " ")
    .split("\n")
    .map((line) => line.trim().replace(/\s+/g, " "))
    .filter(Boolean);
  const result: Stage[] = [];
  for (const line of logical) {
    const from = /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?$/i.exec(line);
    if (from) result.push({ base: from[1]!, name: from[2], lines: [] });
    else result.at(-1)!.lines.push(line);
  }
  return result;
}

function stage(all: Stage[], name: string): Stage {
  const found = all.find((s) => s.name === name);
  expect(found, `단계 ${name}`).toBeDefined();
  return found!;
}

// RUN 하나를 && 로 쪼갠다. 검사 사이가 ;나 ||로 끊기면 앞 검사의 실패가 뒤를 막지 못하므로 조각 전체를 견준다.
function chain(run: string): string[] {
  expect(run.startsWith("RUN ")).toBe(true);
  return run.slice("RUN ".length).split(" && ");
}

test("본체 이미지: 단계는 body-build, license-files, runtime-files, image-check, 이름 없는 최종 단계 순서다(배포본을 받는 단계가 없다)", async () => {
  const all = await stages();
  expect(all.map((s) => s.name ?? "(final)")).toEqual(["body-build", "license-files", "runtime-files", "image-check", "(final)"]);
  expect(stage(all, "image-check").base).toBe("runtime-files");
  expect(all.at(-1)!.base).toBe("runtime-files");
});

test("본체 이미지: runtime-files의 기반은 alpine x.y.z 태그와 digest다", async () => {
  expect(stage(await stages(), "runtime-files").base).toMatch(/^alpine:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
});

test("본체 이미지: body-build의 기반은 .bun-version 판의 oven/bun alpine(musl) 태그와 digest다", async () => {
  const pinned = (await readText(".bun-version")).trim();
  const match = /^oven\/bun:(\d+\.\d+\.\d+)-alpine@sha256:[0-9a-f]{64}$/.exec(stage(await stages(), "body-build").base);
  expect(match).not.toBeNull();
  expect(match![1]).toBe(pinned);
});

test("본체 이미지: license-files는 Dockerfile의 slim과 같은 판과 digest이고 아무 일도 하지 않는다", async () => {
  const slim = /^FROM (\S+-slim@\S+) AS deps$/m.exec(await readText("Dockerfile"))?.[1];
  expect(slim).toBeDefined();
  expect(stage(await stages(), "license-files")).toEqual({ base: slim!, name: "license-files", lines: [] });
});

test("본체 이미지: body-build가 판을 대조한 뒤 두 진입점을 musl 대상으로 autoload 없이 컴파일한다", async () => {
  const build = stage(await stages(), "body-build").lines;
  const flags = "--compile --target=bun-linux-x64-musl --no-compile-autoload-dotenv --no-compile-autoload-bunfig";
  expect(build.slice(0, 3)).toEqual(["WORKDIR /app", "COPY .bun-version ./", "COPY src ./src"]);
  expect(build).toHaveLength(4);
  expect(chain(build[3]!)).toEqual([
    'expected="$(cat .bun-version)"',
    'test -n "$expected"',
    'version="$(bun --version)"',
    'test "$version" = "$expected"',
    `bun build ${flags} src/main/body-init.ts --outfile /out/olive-body-init`,
    `bun build ${flags} src/main/body-mcp.ts --outfile /out/olive-body-mcp`,
  ]);
});

// 대조: 관리 설정이 띄우는 연결기 경로(config/claude/managed-mcp.json)와 이미지가 연결기를 놓는 경로, image-check가 띄워 보는 경로가
// 같아야 한다. Containerfile은 JSON을 읽지 못해 경로를 따로 적으므로 갈라지면 이 시험이 실패한다.
test("본체 이미지: 연결기는 managed-mcp.json의 command 자리에, 본체 init은 기본 명령의 자리에 놓인다", async () => {
  const managed = JSON.parse(await readText("config/claude/managed-mcp.json")) as { mcpServers: { olive: { command: string } } };
  const mcp = managed.mcpServers.olive.command;
  expect(mcp).toBe("/opt/olive/olive-body-mcp");
  // 본체 init이 Claude의 자식 가운데 연결기를 알아보는 이름. 갈라지면 연결기를 찾지 못해 멀쩡한 세션을 상한마다 끝낸다.
  expect(CONNECTOR_PATH).toBe(mcp);
  const all = await stages();
  const files = stage(all, "runtime-files").lines;
  expect(files).toContain(`COPY --from=body-build --chmod=0555 /out/olive-body-mcp ${mcp}`);
  expect(files).toContain(`COPY --from=body-build --chmod=0555 /out/olive-body-init ${INIT_PATH}`);
  const checks = stage(all, "image-check").lines.filter((line) => line.startsWith("RUN ")).flatMap(chain);
  expect(checks).toContain(`{ env -i ${mcp} relative; test "$?" -eq 2; }`);
  expect(checks).toContain(`{ env -i ${INIT_PATH}; test "$?" -eq 81; }`);
  expect(all.at(-1)!.lines.at(-1)).toBe(`CMD ${JSON.stringify([INIT_PATH])}`);
});

test("본체 이미지: --from이 없는 COPY의 원본은 모두 저장소에 있는 파일이나 폴더다", async () => {
  const sources = (await stages())
    .flatMap((s) => s.lines)
    .filter((line) => line.startsWith("COPY ") && !line.startsWith("COPY --from="))
    .flatMap((line) => line.split(" ").slice(1, -1).filter((part) => !part.startsWith("--")));
  expect(sources.length).toBeGreaterThan(0);
  for (const source of sources) expect(existsSync(join(root, source)), source).toBe(true);
});

// 배포본은 세션 파드 차트의 init이 받아 붙인다(고정 값의 원천은 차트 값). 이미지가 배포본을 들이는 길은 바깥에서 받기와 저장소·다른 단계에서
// 복사하기 둘이라 둘 다 닫혀 있는지 본다. 공개 레지스트리에 올리는 이미지에 제3자 배포본이 실리지 않게 하는 계약이다.
test("본체 이미지: 바깥에서 받는 줄(ADD·wget·curl·URL)이 없고, Bun의 저작권 글은 저장소의 것을 옮기고, /opt/claude 아래로 복사하는 COPY가 없다", async () => {
  const all = await stages();
  const lines = all.flatMap((s) => s.lines);
  expect(fetching(lines)).toEqual([]);
  expect(stage(all, "runtime-files").lines).toContain(bunLicenseCopy(BUN_LICENSE_PATH));
  const copies = lines.filter((line) => line.startsWith("COPY "));
  expect(copies.length).toBeGreaterThan(0);
  for (const line of copies) expect(line.split(" ").at(-1)!.startsWith(CLAUDE_DIR), line).toBe(false);
});

// 컴파일한 Bun은 libstdc++·libgcc_s에 동적 링크된다(oven/bun alpine의 bun과 같다). 컴파일한 단계의 그 파일을 옮긴다.
// 모드는 COPY에서 준다(뒤 RUN의 chmod는 파일을 새 층에 다시 적는다).
test("본체 이미지: runtime-files가 다른 단계에서 받는 것은 두 실행 파일, 두 공유 라이브러리, 라이선스 전문 셋이다", async () => {
  const copies = stage(await stages(), "runtime-files").lines.filter((line) => line.startsWith("COPY --from="));
  expect(copies).toEqual([
    `COPY --from=body-build --chmod=0555 /out/olive-body-init ${INIT_PATH}`,
    "COPY --from=body-build --chmod=0555 /out/olive-body-mcp /opt/olive/olive-body-mcp",
    "COPY --from=body-build --chmod=0444 /usr/lib/libstdc++.so.6.0.34 /usr/lib/libstdc++.so.6",
    "COPY --from=body-build --chmod=0444 /usr/lib/libgcc_s.so.1 /usr/lib/libgcc_s.so.1",
    "COPY --from=license-files /usr/share/common-licenses/LGPL-2 /usr/share/common-licenses/LGPL-2.1 /usr/share/common-licenses/Apache-2.0 /usr/share/common-licenses/",
  ]);
});

test("본체 이미지: runtime-files가 관리 설정 둘·실행 파일·라이브러리를 root 읽기 전용으로 두고 /b만 10002에 준다", async () => {
  const files = stage(await stages(), "runtime-files").lines;
  expect(files).toContain("COPY config/claude/managed-settings.json config/claude/managed-mcp.json /etc/claude-code/");
  const runs = files.filter((line) => line.startsWith("RUN "));
  expect(runs).toHaveLength(1);
  expect(chain(runs[0]!)).toEqual([
    "chmod 0755 /etc/claude-code /tmp /var/tmp /opt/olive",
    "chmod 0444 /etc/claude-code/managed-settings.json /etc/claude-code/managed-mcp.json",
    `mkdir -m 0755 ${CLAUDE_DIR}`,
    "mkdir -m 0700 /b",
    "chown 10002:10002 /b",
  ]);
});

test("본체 이미지: image-check가 빈 붙일 자리·배포본 0개·소유·모드·쓰기 가능한 곳을 root로, 판과 진입점을 uid 10002로 && 사슬 하나씩 본다", async () => {
  const check = stage(await stages(), "image-check").lines;
  expect(check[0]).toBe("COPY .bun-version /build/");
  const runs = check.filter((line) => line.startsWith("RUN "));
  expect(runs).toHaveLength(2);
  expect(chain(runs[0]!)).toEqual([
    `test -d ${CLAUDE_DIR}`,
    `test ! -L ${CLAUDE_DIR}`,
    `test "$(stat -c '%u:%g:%a' ${CLAUDE_DIR})" = "0:0:755"`,
    // 빈 폴더와 이름 검사는 대입으로 받는다. test -z "$(명령)"은 명령이 실패해도 빈 문자열이라 통과한다.
    `opt_claude="$(ls -A ${CLAUDE_DIR})"`,
    'test -z "$opt_claude"',
    'named="$(find / -xdev \\( -path /proc -o -path /sys -o -path /dev \\) -prune -o -name claude ! -path /opt/claude -print)"',
    'test -z "$named"',
    `test "$(stat -c '%u:%g:%a' /opt/olive)" = "0:0:755"`,
    `test "$(stat -c '%u:%g:%a' ${INIT_PATH})" = "0:0:555"`,
    `test "$(stat -c '%u:%g:%a' /opt/olive/olive-body-mcp)" = "0:0:555"`,
    `test "$(stat -c '%u:%g:%a' /usr/lib/libstdc++.so.6)" = "0:0:444"`,
    `test "$(stat -c '%u:%g:%a' /usr/lib/libgcc_s.so.1)" = "0:0:444"`,
    `test "$(stat -c '%u:%g:%a' /etc/claude-code)" = "0:0:755"`,
    `test "$(stat -c '%u:%g:%a' /etc/claude-code/managed-settings.json)" = "0:0:444"`,
    `test "$(stat -c '%u:%g:%a' /etc/claude-code/managed-mcp.json)" = "0:0:444"`,
    `test "$(stat -c '%u:%g:%a' /b)" = "10002:10002:700"`,
    'writable="$(find / -xdev \\( -path /proc -o -path /sys -o -path /dev \\) -prune -o \\( -type f -o -type d \\) \\( -perm -0002 -o -user 10002 -o -group 10002 \\) -print)"',
    'test "$writable" = "/b"',
    ...licenseChecks(""),
  ]);
  // 판과 진입점은 root가 아니라 본체 uid로 띄워 본다(그 uid가 실행할 수 있는지도 함께 본다).
  // 진입점의 기대 종료 코드: 본체 init 인자 없음 81(BODY_EXIT.config), 연결기 상대 경로 인자 2, 빈 표준 입력 0(src/main/body-mcp.ts 머리).
  expect(check.indexOf("USER 10002:10002")).toBeGreaterThan(check.indexOf(runs[0]!));
  expect(check.indexOf("USER 10002:10002")).toBeLessThan(check.indexOf(runs[1]!));
  expect(chain(runs[1]!)).toEqual([
    'bun_expected="$(cat /build/.bun-version)"',
    'test -n "$bun_expected"',
    `init_bun="$(env -i BUN_BE_BUN=1 ${INIT_PATH} --version)"`,
    'test "$init_bun" = "$bun_expected"',
    'mcp_bun="$(env -i BUN_BE_BUN=1 /opt/olive/olive-body-mcp --version)"',
    'test "$mcp_bun" = "$bun_expected"',
    `{ env -i ${INIT_PATH}; test "$?" -eq 81; }`,
    '{ env -i /opt/olive/olive-body-mcp relative; test "$?" -eq 2; }',
    "env -i /opt/olive/olive-body-mcp < /dev/null",
    "touch /b/image-check.ok",
  ]);
});

test("본체 이미지: 최종 단계는 image-check의 결과 파일을 붙여 본 뒤 uid 10002와 인자 없는 본체 init(81로 끝남)만 얹는다", async () => {
  const final = (await stages()).at(-1)!;
  expect(final.lines).toEqual([
    "RUN --mount=type=bind,from=image-check,source=/b/image-check.ok,target=/run/image-check.ok test -f /run/image-check.ok",
    "USER 10002:10002",
    "ENTRYPOINT []",
    `CMD ["${INIT_PATH}"]`,
  ]);
});

test("본체 이미지: 듣는 포트를 적지 않는다", async () => {
  const lines = (await stages()).flatMap((s) => s.lines);
  expect(lines.filter((line) => /^EXPOSE\b|\bPORT=/i.test(line))).toEqual([]);
});
