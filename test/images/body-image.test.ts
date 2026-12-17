import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readText, root } from "../files.ts";

// 본체 이미지(images/body/)의 계약: 기반 이미지 고정, 배포본 대조, 본체 init·MCP 연결기의 musl 컴파일과 자리, uid 10002,
// 쓰기 가능한 곳 /b 하나, 관리 설정의 자리.
// 배포본의 고정 값은 claude-code.sh 하나가 읽는다. 이 시험도 값을 따로 파싱하지 않고 같은 스크립트를 부른다.

const CONTAINERFILE = "images/body/Containerfile";
const RELEASE = "images/body/claude-code.release";
const SCRIPT = join(root, "images/body/claude-code.sh");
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

test("본체 이미지: 단계는 claude-fetch, body-build, runtime-files, image-check, 이름 없는 최종 단계 순서다", async () => {
  const all = await stages();
  expect(all.map((s) => s.name ?? "(final)")).toEqual(["claude-fetch", "body-build", "runtime-files", "image-check", "(final)"]);
  expect(stage(all, "image-check").base).toBe("runtime-files");
  expect(all.at(-1)!.base).toBe("runtime-files");
});

test("본체 이미지: 기반 이미지는 두 단계가 같은 alpine x.y.z 태그와 digest다", async () => {
  const all = await stages();
  const fetch = stage(all, "claude-fetch").base;
  expect(fetch).toMatch(/^alpine:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  expect(stage(all, "runtime-files").base).toBe(fetch);
});

test("본체 이미지: body-build의 기반은 .bun-version 판의 oven/bun alpine(musl) 태그와 digest다", async () => {
  const pinned = (await readText(".bun-version")).trim();
  const match = /^oven\/bun:(\d+\.\d+\.\d+)-alpine@sha256:[0-9a-f]{64}$/.exec(stage(await stages(), "body-build").base);
  expect(match).not.toBeNull();
  expect(match![1]).toBe(pinned);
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
    .flatMap((line) => line.split(" ").slice(1, -1));
  expect(sources.length).toBeGreaterThan(0);
  for (const source of sources) expect(existsSync(join(root, source)), source).toBe(true);
});

test("본체 이미지: claude-fetch가 고정 파일과 claude-code.sh로 받고, runtime-files가 그 파일을 /opt/claude/claude로 받는다", async () => {
  const all = await stages();
  expect(stage(all, "claude-fetch").lines).toEqual([
    "COPY images/body/claude-code.release images/body/claude-code.sh /build/",
    "RUN sh /build/claude-code.sh fetch /build/claude-code.release /out/claude",
  ]);
  expect(stage(all, "runtime-files").lines).toContain("COPY --from=claude-fetch /out/claude /opt/claude/claude");
});

// 컴파일한 Bun은 libstdc++·libgcc_s에 동적 링크된다(oven/bun alpine의 bun과 같다). 컴파일한 단계의 그 파일을 옮긴다.
// 모드는 COPY에서 준다(뒤 RUN의 chmod는 파일을 새 층에 다시 적는다).
test("본체 이미지: runtime-files가 body-build의 두 실행 파일과 두 공유 라이브러리를 정한 자리로 받는다", async () => {
  const copies = stage(await stages(), "runtime-files").lines.filter((line) => line.startsWith("COPY --from=body-build "));
  expect(copies).toEqual([
    `COPY --from=body-build --chmod=0555 /out/olive-body-init ${INIT_PATH}`,
    "COPY --from=body-build --chmod=0555 /out/olive-body-mcp /opt/olive/olive-body-mcp",
    "COPY --from=body-build --chmod=0444 /usr/lib/libstdc++.so.6.0.34 /usr/lib/libstdc++.so.6",
    "COPY --from=body-build --chmod=0444 /usr/lib/libgcc_s.so.1 /usr/lib/libgcc_s.so.1",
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
    "mkdir -m 0700 /b",
    "chown 10002:10002 /b",
  ]);
});

test("본체 이미지: image-check가 배포본·소유·모드·쓰기 가능한 곳을 root로, 판과 진입점을 uid 10002로 && 사슬 하나씩 본다", async () => {
  const check = stage(await stages(), "image-check").lines;
  expect(check[0]).toBe("COPY .bun-version images/body/claude-code.release images/body/claude-code.sh /build/");
  const runs = check.filter((line) => line.startsWith("RUN "));
  expect(runs).toHaveLength(2);
  expect(chain(runs[0]!)).toEqual([
    "sh /build/claude-code.sh verify /build/claude-code.release /opt/claude/claude",
    `test "$(stat -c '%u:%g:%a' /opt/claude/claude)" = "0:0:555"`,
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
  ]);
  // 판과 진입점은 root가 아니라 본체 uid로 띄워 본다(그 uid가 실행할 수 있는지도 함께 본다).
  // 진입점의 기대 종료 코드: 본체 init 인자 없음 81(BODY_EXIT.config), 연결기 상대 경로 인자 2, 빈 표준 입력 0(src/main/body-mcp.ts 머리).
  expect(check.indexOf("USER 10002:10002")).toBeGreaterThan(check.indexOf(runs[0]!));
  expect(check.indexOf("USER 10002:10002")).toBeLessThan(check.indexOf(runs[1]!));
  expect(chain(runs[1]!)).toEqual([
    'expected="$(sh /build/claude-code.sh version /build/claude-code.release)"',
    'test -n "$expected"',
    "mkdir /b/check",
    'version="$(env -i HOME=/b/check PATH=/usr/bin:/bin DISABLE_AUTOUPDATER=1 /opt/claude/claude --version)"',
    'test "$version" = "$expected (Claude Code)"',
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

test("본체 이미지: 듣는 포트와 셸 형식 ADD를 적지 않는다", async () => {
  const lines = (await stages()).flatMap((s) => s.lines);
  expect(lines.filter((line) => /^EXPOSE\b|\bPORT=/i.test(line))).toEqual([]);
  // 바깥에서 파일을 들이는 길은 claude-code.sh의 대조를 지나는 받기 하나다.
  expect(lines.filter((line) => /^ADD\b/i.test(line))).toEqual([]);
});

// 기대값의 근거: 운영 본체의 Claude Code 판 결정(D-257)과 같은 값을 쓰는 homelab 측정 차트의 claude 블록.
// 판을 바꾸면 D-249~D-251의 측정을 그 판으로 다시 해야 하므로, 이 시험도 함께 고치는 것이 그 확인을 거쳤다는 표시다.
test("본체 이미지: 고정 파일의 다섯 값이 D-257의 Claude Code 2.1.348 linux-x64-musl 배포본과 같다", async () => {
  const result = await sh(["values", join(root, RELEASE)]);
  expect(result).toEqual({
    code: 0,
    stdout: [
      "version=2.1.348",
      "platform=linux-x64-musl",
      "url=https://downloads.claude.ai/claude-code-releases/2.1.348/linux-x64-musl/claude",
      "sha256=2d9b5290f3441c2d61791f203172c5691ab391b4b588feb3d41013863ab17351",
      "size=305579144",
      "",
    ].join("\n"),
  });
});

// --- claude-code.sh의 대조 규칙. 받기는 가짜 wget(PATH 맨 앞)이 정한 바이트를 -O 자리에 쓰는 것으로 대신한다. ---

const work = mkdtempSync(join(tmpdir(), "olive-body-image-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
let seq = 0;

const CONTENT = new TextEncoder().encode("claude-code 배포본 대역\n");
const CONTENT_SHA = new Bun.CryptoHasher("sha256").update(CONTENT).digest("hex");
const FAKE_VERSION = "9.8.7";
const FAKE_URL = `https://downloads.claude.ai/claude-code-releases/${FAKE_VERSION}/linux-x64-musl/claude`;

function releaseText(overrides: Partial<Record<"version" | "platform" | "url" | "sha256" | "size", string>> = {}): string {
  const values = { version: FAKE_VERSION, platform: "linux-x64-musl", url: FAKE_URL, sha256: CONTENT_SHA, size: String(CONTENT.length), ...overrides };
  return `# 시험용\n\nversion=${values.version}\nplatform=${values.platform}\nurl=${values.url}\nsha256=${values.sha256}\nsize=${values.size}\n`;
}

interface Case {
  readonly dir: string;
  readonly release: string;
  readonly dest: string;
  // 가짜 wget이 부를 때마다 받은 인자를 한 줄씩 적는다.
  readonly calls: string;
}

// wget: "ok"면 served를 -O 자리에 쓰고 0, "fail"이면 반쯤 쓰고 4로 끝난다(busybox wget의 네트워크 실패 코드와 같은 자리).
function makeCase(release: string, served: Uint8Array = CONTENT, wget: "ok" | "fail" = "ok"): Case {
  const dir = join(work, String(++seq));
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const servedFile = join(dir, "served");
  writeFileSync(servedFile, served);
  const calls = join(dir, "wget-calls");
  const body =
    wget === "ok"
      ? `cp "${servedFile}" "$out"\nexit 0`
      : `head -c 3 "${servedFile}" > "$out"\nexit 4`;
  writeFileSync(
    join(bin, "wget"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\nout=''\nwhile [ $# -gt 0 ]; do\n  if [ "$1" = -O ]; then out=$2; shift; fi\n  shift\ndone\n${body}\n`,
  );
  chmodSync(join(bin, "wget"), 0o755);
  writeFileSync(join(dir, "claude-code.release"), release);
  return { dir, release: join(dir, "claude-code.release"), dest: join(dir, "out", "claude"), calls };
}

async function sh(args: string[], dir?: string): Promise<{ code: number; stdout: string }> {
  const path = dir === undefined ? "/usr/bin:/bin" : `${join(dir, "bin")}:/usr/bin:/bin`;
  const proc = Bun.spawn(["/bin/sh", SCRIPT, ...args], { env: { PATH: path }, stdout: "pipe", stderr: "pipe" });
  const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  return { code, stdout };
}

async function fetchCase(c: Case): Promise<number> {
  return (await sh(["fetch", c.release, c.dest], c.dir)).code;
}

function wgetCalls(c: Case): string[] {
  return existsSync(c.calls) ? readFileSync(c.calls, "utf8").trimEnd().split("\n") : [];
}

// 실패하면 놓을 경로에도 받다 만 이름에도 파일이 남지 않는다.
function nothingPlaced(c: Case): void {
  expect(existsSync(c.dest)).toBe(false);
  expect(existsSync(`${c.dest}.part`)).toBe(false);
}

test("claude-code.sh: 크기와 sha256이 같으면 고정 url에서 받은 파일을 놓을 경로에 0555로 두고 0으로 끝난다", async () => {
  const c = makeCase(releaseText());
  expect(await fetchCase(c)).toBe(0);
  expect(new Uint8Array(readFileSync(c.dest))).toEqual(CONTENT);
  expect(statSync(c.dest).mode & 0o7777).toBe(0o555);
  expect(existsSync(`${c.dest}.part`)).toBe(false);
  expect(wgetCalls(c)).toEqual([`-q -T 60 -O ${c.dest}.part ${FAKE_URL}`]);
});

test("claude-code.sh: 받은 파일의 크기가 다르면 67이고 아무것도 놓지 않는다", async () => {
  const c = makeCase(releaseText(), new TextEncoder().encode("다른 길이"));
  expect(await fetchCase(c)).toBe(67);
  nothingPlaced(c);
});

test("claude-code.sh: 크기가 같고 sha256이 다르면 68이고 아무것도 놓지 않는다", async () => {
  const flipped = CONTENT.slice();
  flipped[0] = flipped[0]! ^ 1;
  const c = makeCase(releaseText(), flipped);
  expect(await fetchCase(c)).toBe(68);
  nothingPlaced(c);
});

test("claude-code.sh: 받기가 실패하면 66이고 받다 만 파일을 지운다", async () => {
  const c = makeCase(releaseText(), CONTENT, "fail");
  expect(await fetchCase(c)).toBe(66);
  nothingPlaced(c);
});

test("claude-code.sh: 놓을 경로가 이미 있으면 받지 않고 69다(파일과 깨진 심링크 모두)", async () => {
  const file = makeCase(releaseText());
  mkdirSync(join(file.dir, "out"));
  writeFileSync(file.dest, "옛 파일");
  expect(await fetchCase(file)).toBe(69);
  expect(readFileSync(file.dest, "utf8")).toBe("옛 파일");
  expect(wgetCalls(file)).toEqual([]);

  const link = makeCase(releaseText());
  mkdirSync(join(link.dir, "out"));
  symlinkSync(join(link.dir, "없는 곳"), link.dest);
  expect(await fetchCase(link)).toBe(69);
  expect(wgetCalls(link)).toEqual([]);
});

// 꼴이 틀린 고정 파일은 받기 전에 65로 거절한다(받기가 한 번도 불리지 않는다).
const malformed: [string, string][] = [
  ["모르는 이름", releaseText() + "arch=x64\n"],
  ["겹친 이름", releaseText() + `version=${FAKE_VERSION}\n`],
  ["빠진 이름", releaseText().replace(/^size=.*\n/m, "")],
  ["= 없는 줄", releaseText() + "version\n"],
  ["판 꼴", releaseText({ version: "9.8", url: "https://downloads.claude.ai/claude-code-releases/9.8/linux-x64-musl/claude" })],
  ["glibc 배포본", releaseText({ platform: "linux-x64", url: `https://downloads.claude.ai/claude-code-releases/${FAKE_VERSION}/linux-x64/claude` })],
  ["판과 다른 url", releaseText({ url: "https://downloads.claude.ai/claude-code-releases/9.8.6/linux-x64-musl/claude" })],
  ["다른 호스트 url", releaseText({ url: `https://example.invalid/claude-code-releases/${FAKE_VERSION}/linux-x64-musl/claude` })],
  ["대문자 sha256", releaseText({ sha256: CONTENT_SHA.toUpperCase() })],
  ["짧은 sha256", releaseText({ sha256: CONTENT_SHA.slice(1) })],
  ["크기 0", releaseText({ size: "0" })],
  ["값 뒤 공백", releaseText({ size: `${CONTENT.length} ` })],
  ["CRLF 줄 끝", releaseText().replaceAll("\n", "\r\n")],
];
for (const [label, text] of malformed) {
  test(`claude-code.sh: 고정 파일 꼴이 틀리면 받지 않고 65다(${label})`, async () => {
    const c = makeCase(text);
    expect(await fetchCase(c)).toBe(65);
    nothingPlaced(c);
    expect(wgetCalls(c)).toEqual([]);
  });
}

test("claude-code.sh: 고정 파일이 없으면 65, 인자가 틀리면 64다", async () => {
  const c = makeCase(releaseText());
  expect((await sh(["fetch", join(c.dir, "없음.release"), c.dest], c.dir)).code).toBe(65);
  expect((await sh([], c.dir)).code).toBe(64);
  expect((await sh(["fetch", c.release], c.dir)).code).toBe(64);
  expect((await sh(["install", c.release, c.dest], c.dir)).code).toBe(64);
  expect(wgetCalls(c)).toEqual([]);
});

test("claude-code.sh verify: 같으면 0, 크기 67, sha256 68, 없거나 심링크면 70이고 받지 않는다", async () => {
  const c = makeCase(releaseText());
  const same = join(c.dir, "same");
  writeFileSync(same, CONTENT);
  expect((await sh(["verify", c.release, same], c.dir)).code).toBe(0);
  const longer = join(c.dir, "longer");
  writeFileSync(longer, new Uint8Array([...CONTENT, 0]));
  expect((await sh(["verify", c.release, longer], c.dir)).code).toBe(67);
  const flipped = join(c.dir, "flipped");
  writeFileSync(flipped, CONTENT.map((byte, i) => (i === 0 ? byte ^ 1 : byte)));
  expect((await sh(["verify", c.release, flipped], c.dir)).code).toBe(68);
  expect((await sh(["verify", c.release, join(c.dir, "없음")], c.dir)).code).toBe(70);
  const link = join(c.dir, "link");
  symlinkSync(same, link);
  expect((await sh(["verify", c.release, link], c.dir)).code).toBe(70);
  expect(wgetCalls(c)).toEqual([]);
});
