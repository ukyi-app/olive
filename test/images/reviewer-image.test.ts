import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { REVIEWER_EXIT } from "../../src/main/reviewer.ts";
import { readText, root } from "../files.ts";
import { builtPrograms, expectProgramLayer } from "./layers.ts";
import { BUN_LICENSE_PATH, bunLicenseCopy, fetching, licenseChecks } from "./licenses.ts";

// 자체 리뷰 역할 이미지(images/reviewer/)의 계약. 이미지 안의 파일과 실행은 빌드의 image-check와 run-check가 보고, 여기서는 그 검사가 빠지지 않는지와
// 빌드가 보지 못하는 것(고정, 기본 명령)을 본다. 레지스트리에 올리는 job의 꼴은 test/repo.test.ts가 본다.
const FILE = "images/reviewer/Containerfile";

interface Stage {
  readonly base: string;
  readonly name: string;
  readonly lines: string[];
}
async function stages(path: string): Promise<Stage[]> {
  const out: Stage[] = [];
  const logical = (await readText(path)).split("\n").filter((line) => !line.trimStart().startsWith("#")).join("\n").replace(/\\\n\s*/g, " ").split("\n");
  for (const line of logical.map((text) => text.trim().replace(/\s+/g, " ")).filter(Boolean)) {
    const from = /^FROM (\S+)(?: AS (\S+))?$/.exec(line);
    if (from !== null) out.push({ base: from[1]!, name: from[2] ?? "(final)", lines: [] });
    else out.at(-1)!.lines.push(line);
  }
  return out;
}
const linesOf = async (name: string) => (await stages(FILE)).find((one) => one.name === name)!.lines;
const chain = (line: string) => line.slice("RUN ".length).split(" && ");

test("리뷰 이미지: 두 바탕은 olive 이미지와 같은 판과 digest의 Bun이고, 최종 단계는 scratch다", async () => {
  const [slim, distroless] = (await stages("Dockerfile")).map(({ base }) => base).filter((base) => base.startsWith("oven/bun:"));
  expect((await stages(FILE)).map(({ name, base }) => [name, base])).toEqual([["reviewer-build", slim!], ["base-files", distroless!], ["image-check", "reviewer-build"], ["configured", "scratch"], ["run-check", "configured"], ["(final)", "configured"]]);
});

test("리뷰 이미지: 최종 단계는 검사한 파일을 옮기고 uid 10002와 기본 명령만 얹는다. 어느 단계에도 환경과 포트가 없다", async () => {
  const [configured, final] = [await linesOf("configured"), await linesOf("(final)")];
  expect(configured.filter((line) => !line.startsWith("COPY "))).toEqual(["USER 10002:10002", 'CMD ["/opt/olive/olive-reviewer"]']);
  expect(final.filter((line) => !line.startsWith("COPY "))).toEqual([]);
  expectProgramLayer([...configured, ...final], "/opt/olive/olive-reviewer", BUN_LICENSE_PATH);
  expect(builtPrograms(await linesOf("image-check"), "reviewer-build")).toEqual(["/opt/olive/olive-reviewer"]);
  expect((await stages(FILE)).flatMap(({ lines }) => lines).filter((line) => /^(?:ENV|ARG|EXPOSE|VOLUME)\b/.test(line))).toEqual([]);
});

test("리뷰 이미지: 바깥에서 받는 줄이 없고, Bun의 저작권 글은 저장소의 것을 옮긴다", async () => {
  expect(fetching((await stages(FILE)).flatMap(({ lines }) => lines))).toEqual([]);
  expect(await linesOf("image-check")).toContain(bunLicenseCopy(`/rootfs${BUN_LICENSE_PATH}`));
});

test("리뷰 이미지: 진입점을 autoload 없이 glibc 대상으로 컴파일하고, 파일과 실행의 검사를 빠뜨리지 않는다", async () => {
  expect(chain((await linesOf("reviewer-build")).at(-1)!).at(-1)).toBe("bun build --compile --target=bun-linux-x64 --no-compile-autoload-dotenv --no-compile-autoload-bunfig src/main/reviewer.ts --outfile /out/olive-reviewer");
  const files = chain((await linesOf("image-check")).at(-1)!);
  for (const variable of ["claude", "tools", "raised", "writable"]) expect(files).toContain(`test -z "$${variable}"`);
  expect(files).toContain('test "$programs" = "0:0:555:/rootfs/opt/olive/olive-reviewer"');
  for (const flag of ["-e", "-L"]) expect(files).toContain(`test ! ${flag} /rootfs/etc/claude-code`);
  for (const part of licenseChecks("/rootfs")) expect(files).toContain(part);
  // codex는 다시 들어오지 않는지 본다: 그것이 든 이미지는 공개하지 않는다.
  for (const name of ["sh", "bash", "dash", "busybox", "curl", "git", "bwrap", "bun", "nodebun", "claude", "codex", "kubectl"]) expect(files.find((part) => part.startsWith("tools="))).toContain(` -name ${name} `);
  const run = await linesOf("run-check");
  expect(run).toHaveLength(1);
  const [shell, flag, script] = JSON.parse(run[0]!.slice(run[0]!.indexOf("["))) as [string, string, string];
  const started = script.split(" && ");
  expect([shell, flag, started.at(-1)]).toEqual(["/mnt/usr/bin/dash", "-c", `{ /opt/olive/olive-reviewer; test "$?" -eq ${REVIEWER_EXIT.config}; }`]);
  expect(started).toContain('test "$user" = "10002:10002"');
  expect(started).toContain('variables="$(export -p)"');
  for (const name of ["BUN_", "LD_", "NODE_CHANNEL_FD"]) expect(started).toContain(`test "\${variables#*export ${name}}" = "$variables"`);
  // 검사 사이를 ;로 끊거나 ||로 넘기면 앞 검사의 실패가 묻힌다. 종료 코드를 보는 묶음만 예외다. find의 -exec는 {} +로 끝난다.
  expect([...files, ...started.slice(0, -1)].filter((part) => /;|\|\|/.test(part))).toEqual([]);
});

test("리뷰 이미지: 저장소에서 옮기는 파일이 모두 있다", async () => {
  const sources = (await stages(FILE)).flatMap(({ lines }) => lines).filter((line) => line.startsWith("COPY ") && !line.includes("--from=")).flatMap((line) => line.split(" ").slice(1, -1).filter((part) => !part.startsWith("--")));
  expect(sources.length).toBeGreaterThan(0);
  expect(sources.filter((source) => !existsSync(join(root, source)))).toEqual([]);
});
