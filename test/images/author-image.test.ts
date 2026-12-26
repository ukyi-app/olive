import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { COMMANDS } from "../../src/author/commands.ts";
import { HOMELAB_SMOKE } from "../../src/author/request.ts";
import { AUTHOR_EXIT } from "../../src/main/author.ts";
import { list, readText, root } from "../files.ts";

// 작성 역할 이미지(images/author/)의 계약. 이미지 안의 파일과 실행은 빌드의 image-check와 run-check가 보고, 여기서는 그 검사가 빠지지 않는지와
// 빌드가 보지 못하는 것(고정, 기본 명령, 코드의 표와의 대조, 레지스트리에 올리지 않는 것)을 본다.
const FILE = "images/author/Containerfile";
const WORKFLOW = ".github/workflows/author-image.yaml";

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
const chain = (line: string) => line.slice(line.startsWith("RUN --mount") ? line.indexOf(" read ") + 1 : "RUN ".length).split(" && ");
const stage = async (name: string) => (await stages(FILE)).find((one) => one.name === name)!;

test("작성 이미지: 바탕은 olive 이미지와 같은 판과 digest의 Bun이고, 최종 단계는 scratch다", async () => {
  const all = await stages(FILE);
  const [slim] = (await stages("Dockerfile")).map(({ base }) => base).filter((base) => base.startsWith("oven/bun:"));
  expect(all.map(({ name, base }) => [name, base])).toEqual([["base-files", slim!], ["author-build", "base-files"], ["image-check", "base-files"], ["configured", "scratch"], ["run-check", "configured"], ["(final)", "configured"]]);
});

test("작성 이미지: 최종 단계는 검사한 파일을 옮기고 uid 10002와 기본 명령만 얹는다. 어느 단계에도 환경과 포트가 없다", async () => {
  const all = await stages(FILE);
  expect((await stage("configured")).lines).toEqual(["COPY --from=image-check /rootfs/ /", "USER 10002:10002", 'CMD ["/opt/olive/olive-author"]']);
  // 이 COPY가 run-check를 빌드에 잇는다.
  expect(all.at(-1)!.lines).toEqual(["COPY --from=run-check /etc/passwd /etc/passwd"]);
  expect(all.flatMap(({ lines }) => lines).filter((line) => /^(?:ENV|ARG|EXPOSE|VOLUME)\b/.test(line))).toEqual([]);
});

test("작성 이미지: 밖에서 받는 파일은 날짜로 고정한 보관소의 패키지 넷이고 모두 해시로 대조한다", async () => {
  const lines = (await stages(FILE)).flatMap((one) => one.lines);
  const added = lines.filter((line) => line.startsWith("ADD "));
  expect(lines.filter((line) => /https?:\/\//.test(line))).toEqual(added);
  expect(added.map((line) => /^ADD --checksum=sha256:[0-9a-f]{64} https:\/\/snapshot\.debian\.org\/archive\/debian\/\d{8}T\d{6}Z\/pool\/main\/\S+_amd64\.deb \/debs\/([a-z0-9]+)\.deb$/.exec(line)?.[1])).toEqual(["bubblewrap", "socat", "libwrap0", "git"]);
});

test("작성 이미지: 진입점을 autoload 없이 glibc 대상으로 컴파일하고, 파일과 실행의 검사를 빠뜨리지 않는다", async () => {
  expect(chain((await stage("author-build")).lines.at(-1)!).at(-1)).toBe("bun build --compile --target=bun-linux-x64 --no-compile-autoload-dotenv --no-compile-autoload-bunfig src/main/author.ts --outfile /out/olive-author");
  const files = chain((await stage("image-check")).lines.at(-1)!);
  for (const variable of ["managed", "tools", "raised", "writable"]) expect(files).toContain(`test -z "$${variable}"`);
  for (const variable of ["mounts", "owned", "programs"]) expect(files.filter((part) => part.startsWith(`test "$${variable}" = `))).toHaveLength(1);
  // 받은 패키지마다 저작권 글이 이미지에 남는다.
  for (const name of ["bubblewrap", "socat", "libwrap0", "git"]) expect(files).toContain(`test -s /rootfs/usr/share/doc/${name}/copyright`);
  const { lines } = await stage("run-check");
  expect(lines).toHaveLength(1);
  const started = chain(lines[0]!);
  expect(started).toContain('test "$(id -u):$(id -g)" = "10002:10002"');
  expect(started).toContain('test -z "$refused"');
  expect(started.at(-1)).toBe(`{ /opt/olive/olive-author; test "$?" -eq ${AUTHOR_EXIT.config}; }`);
  for (const tool of ["bun", "bwrap", "git"]) expect(started.filter((part) => part.startsWith(`test "$(${tool} --version)" = `))).toHaveLength(1);
  // 검사 사이를 ;로 끊거나 ||로 넘기면 앞 검사의 실패가 묻힌다. 종료 코드를 보는 묶음만 예외다.
  expect([...files, ...started.slice(0, -1)].filter((part) => /;|\|\|/.test(part))).toEqual([]);
});

test("작성 이미지: 검증 명령의 Bun은 표가 적은 자리와 해시의 것이다", async () => {
  const { path, sha256 } = COMMANDS.find(HOMELAB_SMOKE, "smoke-test")!.toolchain;
  expect(chain((await stage("image-check")).lines.at(-1)!)[0]).toBe(`echo "${sha256} /rootfs${path}" | sha256sum -c -`);
});

test("작성 이미지: 저장소에서 옮기는 파일이 모두 있다", async () => {
  const sources = (await stages(FILE)).flatMap(({ lines }) => lines).filter((line) => line.startsWith("COPY ") && !line.includes("--from=")).flatMap((line) => line.split(" ").slice(1, -1));
  expect(sources.filter((source) => !existsSync(join(root, source)))).toEqual([]);
});

test("작성 이미지: PR에서만 짓고, 저장소를 읽는 권한뿐이고, 레지스트리에 올리는 곳이 없다", async () => {
  const text = await readText(WORKFLOW);
  const workflow = Bun.YAML.parse(text) as { on: object; permissions: object; jobs: Record<string, { permissions: object; steps: { uses?: string; run?: string }[] }> };
  expect([workflow.on, workflow.permissions]).toEqual([{ pull_request: null }, {}]);
  expect(Object.values(workflow.jobs).map(({ permissions }) => permissions)).toEqual([{ contents: "read" }]);
  const steps = Object.values(workflow.jobs).flatMap((job) => job.steps);
  expect(steps.flatMap(({ uses }) => uses ?? []).filter((uses) => !/^actions\/checkout@[0-9a-f]{40}$/.test(uses))).toEqual([]);
  const runs = steps.map(({ run }) => run ?? "").join("\n");
  expect(runs).toContain(`--file ${FILE} `);
  expect(runs).not.toMatch(/push|login|secrets/);
  const others = (await list(".github/workflows/*")).filter((path) => path !== WORKFLOW);
  for (const path of others) expect([path, (await readText(path)).includes("images/author")]).toEqual([path, false]);
});