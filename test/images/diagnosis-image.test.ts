import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { MODEL_TOOLS, SERVER_NAME } from "../../src/diagnosis/relay-routes.ts";
import { DIAGNOSIS_EXIT } from "../../src/main/diagnosis.ts";
import { readText, root } from "../files.ts";
import { builtPrograms, expectProgramLayer } from "./layers.ts";
import { BUN_LICENSE_PATH, bunLicenseCopy, fetching, licenseChecks } from "./licenses.ts";

// 진단 역할 이미지(images/diagnosis/)의 계약. 이미지 안의 파일과 실행은 빌드의 image-check 단계가 보고, 여기서는 그 검사가 빠지지 않는지와
// 빌드가 보지 못하는 것(고정, 최종 단계의 설정, 관리 설정과 코드의 대조)을 본다.
const FILE = "images/diagnosis/Containerfile";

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

test("진단 이미지: 바탕은 olive 이미지와 같은 판과 digest의 glibc Bun 둘이고, 최종 단계는 scratch다", async () => {
  const all = await stages(FILE);
  expect(all.map(({ name }) => name)).toEqual(["diagnosis-build", "base-files", "image-check", "run-check", "(final)"]);
  const olive = (await stages("Dockerfile")).map(({ base }) => base).filter((base) => base.startsWith("oven/bun:"));
  expect([all[0]!.base, all[1]!.base]).toEqual(olive);
  expect(all.slice(2).map(({ base }) => base)).toEqual(["diagnosis-build", "scratch", "scratch"]);
});

test("진단 이미지: 최종 단계는 검사한 파일을 옮기고 uid 10002와 기본 명령만 얹는다. 환경과 포트가 없다", async () => {
  const all = await stages(FILE);
  const { lines: final } = all.at(-1)!;
  expect(final.filter((line) => !line.startsWith("COPY "))).toEqual(["USER 10002:10002", 'CMD ["/opt/olive/olive-diagnosis"]']);
  expectProgramLayer(final, "/opt/olive/olive-diagnosis", "/etc/claude-code/managed-settings.json");
  // 연결기는 큰 층에 남는다. 묶이는 소스가 조회 도구뿐이라 역할 프로그램보다 드물게 바뀐다.
  expect(builtPrograms(all.find(({ name }) => name === "image-check")!.lines, "diagnosis-build")).toEqual(["/opt/olive/olive-diagnosis", "/opt/olive/olive-diagnosis-mcp"]);
  expect(all.flatMap(({ lines }) => lines).filter((line) => /^(?:ENV|ARG|EXPOSE)\b/.test(line))).toEqual([]);
});

test("진단 이미지: 바깥에서 받는 줄이 없고, image-check가 저장소의 Bun 저작권 글을 최종 파일에 놓는다", async () => {
  const all = await stages(FILE);
  expect(fetching(all.flatMap(({ lines }) => lines))).toEqual([]);
  expect(all.find(({ name }) => name === "image-check")!.lines).toContain(bunLicenseCopy(`/rootfs${BUN_LICENSE_PATH}`));
});

test("진단 이미지: 두 진입점을 autoload 없이 glibc 대상으로 컴파일하고, 이미지의 바탕에서 uid 10002로 띄워 본다", async () => {
  const [build, , check, runs] = await stages(FILE);
  const chain = (line: string) => line.slice("RUN ".length).split(" && ");
  const flags = "--compile --target=bun-linux-x64 --no-compile-autoload-dotenv --no-compile-autoload-bunfig";
  expect(chain(build!.lines.at(-1)!).slice(-2)).toEqual([`bun build ${flags} src/main/diagnosis.ts --outfile /out/olive-diagnosis`, `bun build ${flags} src/main/diagnosis-mcp.ts --outfile /out/olive-diagnosis-mcp`]);
  const files = chain(check!.lines.at(-1)!);
  for (const variable of ["claude", "tools", "writable"]) expect(files).toContain(`test -z "$${variable}"`);
  for (const part of licenseChecks("/rootfs")) expect(files).toContain(part);
  // 띄워 보는 파일은 최종 단계와 같은 두 층이다.
  expectProgramLayer(runs!.lines.slice(0, -2), "/opt/olive/olive-diagnosis", null);
  expect(runs!.lines.at(-2)).toBe("USER 10002:10002");
  const [shell, flag, script] = JSON.parse(runs!.lines.at(-1)!.slice(runs!.lines.at(-1)!.indexOf("["))) as string[];
  const started = script!.split(" && ");
  expect([shell, flag]).toEqual(["/mnt/usr/bin/dash", "-c"]);
  expect(started.slice(-2)).toEqual([`{ /opt/olive/olive-diagnosis; test "$?" -eq ${DIAGNOSIS_EXIT.config}; }`, '{ /opt/olive/olive-diagnosis-mcp; test "$?" -eq 2; }']);
  // 검사 사이를 ;로 끊거나 ||로 넘기면 앞 검사의 실패가 묻힌다. 종료 코드를 보는 두 묶음만 예외다.
  expect([...files, ...started.slice(0, -2)].filter((part) => /;|\|\|/.test(part))).toEqual([]);
});

test("진단 이미지: 저장소에서 옮기는 파일이 모두 있다", async () => {
  const sources = (await stages(FILE)).flatMap(({ lines }) => lines).filter((line) => line.startsWith("COPY ") && !line.includes("--from=")).flatMap((line) => line.split(" ").slice(1, -1).filter((part) => !part.startsWith("--")));
  expect(sources.filter((source) => !existsSync(join(root, source)))).toEqual([]);
  expect(sources).toContain("config/diagnosis/managed-settings.json");
});

test("진단 관리 설정: 허락하는 것은 조회 도구뿐이고, 막는 목록은 본체와 같고, 훅이 없다", async () => {
  const settings = JSON.parse(await readText("config/diagnosis/managed-settings.json"));
  const body = JSON.parse(await readText("config/claude/managed-settings.json"));
  expect(settings.permissions).toEqual({ ...body.permissions, allow: [...MODEL_TOOLS] });
  expect([settings.allowManagedPermissionRulesOnly, settings.allowManagedHooksOnly, settings.hooks]).toEqual([true, true, undefined]);
  expect(settings.allowedMcpServers).toEqual([{ serverName: SERVER_NAME }]);
});
