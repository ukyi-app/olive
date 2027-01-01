import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { COMMANDS } from "../../src/author/commands.ts";
import { HOMELAB_SMOKE } from "../../src/author/request.ts";
import { AUTHOR_EXIT } from "../../src/main/author.ts";
import { readText, root } from "../files.ts";
import { builtPrograms, expectProgramLayer } from "./layers.ts";
import { BUN_LICENSE_PATH, bunLicenseCopy, fetching } from "./licenses.ts";

// 작성 역할 이미지(images/author/)의 계약. 이미지 안의 파일과 실행은 빌드의 image-check와 run-check가 보고, 여기서는 그 검사가 빠지지 않는지와
// 빌드가 보지 못하는 것(고정, 기본 명령, 코드의 표와의 대조)을 본다. 레지스트리에 올리는 job의 꼴은 test/repo.test.ts가 본다.
const FILE = "images/author/Containerfile";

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
  const configured = (await stage("configured")).lines;
  expect(configured.filter((line) => !line.startsWith("COPY "))).toEqual(["USER 10002:10002", 'CMD ["/opt/olive/olive-author"]']);
  expect(all.at(-1)!.lines.filter((line) => !line.startsWith("COPY "))).toEqual([]);
  expectProgramLayer([...configured, ...all.at(-1)!.lines], "/opt/olive/olive-author", "/etc/passwd");
  expect(builtPrograms((await stage("image-check")).lines, "author-build")).toEqual(["/opt/olive/olive-author"]);
  expect(all.flatMap(({ lines }) => lines).filter((line) => /^(?:ENV|ARG|EXPOSE|VOLUME)\b/.test(line))).toEqual([]);
});

test("작성 이미지: 밖에서 받는 파일은 날짜로 고정한 보관소의 패키지 넷이고 모두 해시로 대조한다. Bun의 저작권 글은 저장소의 것을 옮긴다", async () => {
  const added = fetching((await stages(FILE)).flatMap((one) => one.lines));
  expect(added.map((line) => /^ADD --checksum=sha256:[0-9a-f]{64} https:\/\/snapshot\.debian\.org\/archive\/debian\/\d{8}T\d{6}Z\/pool\/main\/\S+_amd64\.deb \/debs\/([a-z0-9]+)\.deb$/.exec(line)?.[1])).toEqual(["bubblewrap", "socat", "libwrap0", "git"]);
  expect((await stage("image-check")).lines).toContain(bunLicenseCopy(`/rootfs${BUN_LICENSE_PATH}`));
});

test("작성 이미지: 진입점을 autoload 없이 glibc 대상으로 컴파일하고, 파일과 실행의 검사를 빠뜨리지 않는다", async () => {
  expect(chain((await stage("author-build")).lines.at(-1)!).at(-1)).toBe("bun build --compile --target=bun-linux-x64 --no-compile-autoload-dotenv --no-compile-autoload-bunfig src/main/author.ts --outfile /out/olive-author");
  const files = chain((await stage("image-check")).lines.at(-1)!);
  for (const variable of ["managed", "tools", "raised", "writable"]) expect(files).toContain(`test -z "$${variable}"`);
  for (const variable of ["mounts", "owned", "programs"]) expect(files.filter((part) => part.startsWith(`test "$${variable}" = `))).toHaveLength(1);
  // 받은 패키지와 Bun의 저작권 글, 그 글들이 이름으로 가리키는 전문이 이미지에 남는다.
  for (const name of ["bubblewrap/copyright", "socat/copyright", "libwrap0/copyright", "git/copyright", "bun/LICENSE.md"]) expect(files).toContain(`test -s /rootfs/usr/share/doc/${name}`);
  for (const name of ["GPL-2", "LGPL-2", "LGPL-2.1", "Apache-2.0"]) expect(files).toContain(`test -s /rootfs/usr/share/common-licenses/${name}`);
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
  const sources = (await stages(FILE)).flatMap(({ lines }) => lines).filter((line) => line.startsWith("COPY ") && !line.includes("--from=")).flatMap((line) => line.split(" ").slice(1, -1).filter((part) => !part.startsWith("--")));
  expect(sources.filter((source) => !existsSync(join(root, source)))).toEqual([]);
});
