import { expect, test } from "bun:test";
import { list, readText } from "./files.ts";
import { BUN_LICENSE_PATH, bunLicenseAdd } from "./images/bun-license.ts";

const pinned = (await readText(".bun-version")).trim();

test("pins: .bun-version은 정확한 x.y.z 한 줄이다", async () => {
  expect(await readText(".bun-version")).toMatch(/^\d+\.\d+\.\d+\n$/);
});

test("pins: 시험을 도는 bun이 .bun-version과 같다", () => {
  expect(Bun.version).toBe(pinned);
});

test("pins: @types/bun이 package.json과 bun.lock에서 .bun-version과 같다", async () => {
  const pkg = JSON.parse(await readText("package.json"));
  expect(pkg.devDependencies["@types/bun"]).toBe(pinned);
  expect(await readText("bun.lock")).toContain(`"@types/bun": ["@types/bun@${pinned}"`);
});

test("pins: package.json의 의존성은 모두 정확한 버전이다", async () => {
  const pkg = JSON.parse(await readText("package.json"));
  const all = { ...pkg.dependencies, ...pkg.devDependencies } as Record<string, string>;
  for (const [name, version] of Object.entries(all)) {
    expect(`${name}@${version}`).toMatch(/@\d+\.\d+\.\d+$/);
  }
});

test("pins: Dockerfile의 oven/bun 기반 이미지는 slim·distroless 둘이고 .bun-version 태그와 digest로 고정된다", async () => {
  const images = (await readText("Dockerfile"))
    .split("\n")
    .map((line) => /^FROM\s+(\S+)/.exec(line)?.[1])
    .filter((image): image is string => image?.startsWith("oven/bun") ?? false);
  const variants = images.map((image) => {
    const match = /^oven\/bun:(\d+\.\d+\.\d+)-(slim|distroless)@sha256:[0-9a-f]{64}$/.exec(image);
    expect(match, image).not.toBeNull();
    expect(match![1]).toBe(pinned);
    return match![2];
  });
  expect(variants).toEqual(["slim", "distroless"]);
});

// 올리는 이미지의 목록은 build.yaml이 정한다. file이 없는 job은 공용 빌드의 기본값인 뿌리의 Dockerfile을 짓는다.
// 아직 올리지 않는 이미지는 글이 없어도 되지만, 받는다면 같은 판의 같은 글이어야 한다.
test("pins: build.yaml이 올리는 이미지는 모두 Bun의 저작권 글을 받고, 그 글을 받는 이미지는 모두 .bun-version의 태그와 같은 해시를 쓴다", async () => {
  const { jobs } = Bun.YAML.parse(await readText(".github/workflows/build.yaml")) as { jobs: Record<string, { with?: { file?: string } }> };
  const published = Object.values(jobs).map((job) => job.with?.file ?? "Dockerfile");
  expect(published).toContain("Dockerfile");
  const files = ["Dockerfile", ...(await list("images/*/Containerfile"))];
  const expected = await Promise.all(["", "/rootfs"].map((rootfs) => bunLicenseAdd(`${rootfs}${BUN_LICENSE_PATH}`)));
  const holders: string[] = [];
  for (const file of files) {
    const received = (await readText(file)).split("\n").filter((line) => !line.startsWith("#") && line.includes("oven-sh/bun/"));
    for (const line of received) expect(expected, file).toContain(line);
    if (received.length > 0) holders.push(file);
  }
  expect(published.filter((file) => !holders.includes(file))).toEqual([]);
});

// 본체의 인증 확인(src/body/auth-watch.ts)이 읽는 디버그 로그의 꼴을 실제로 잰 Claude Code의 판이다. 꼴이 바뀌어도 시험의 예문은 그대로라 통과하고,
// 파드 로그에는 "모름"만 남아 끊김을 알리지 못한다. 새 판을 가짜 API로 띄워 정상·304·404·401·403·500의 줄을 다시 잰 뒤에만 더한다.
const AUTH_LINES_MEASURED = ["2.1.348", "2.1.358"];

test("pins: 본체의 인증 확인 줄을 잰 Claude Code의 판에 본체가 쓰는 판이 들어 있다", async () => {
  const body = /^- \*\*판은 (\d+\.\d+\.\d+)이어야 한다/m.exec(await readText("README.md"))?.[1];
  expect(AUTH_LINES_MEASURED, 'README "본체 init(본체 쪽)" 10의 줄을 새 판에서 다시 재고 AUTH_LINES_MEASURED에 더한다').toContain(body!);
});

// 막은 호출을 쓰면 죽는 필터로 진단 이미지와 Claude Code를 한 바퀴 돌려, 쓰지 않는 것을 확인한 판이다. 잰 뒤에만 고친다.
const SEAL_MEASURED = { bun: "1.4.5", claude: "2.1.358" };

test("pins: 대리의 필터를 잰 Bun과 Claude Code의 판이 지금 쓰는 판이다", async () => {
  const claude = /clientInfo: \{ name: "claude-code", version: "([^"]+)" \}/.exec(await readText("test/diagnosis/fake-claude.ts"))?.[1];
  expect({ bun: pinned, claude }, 'README "판을 올리면 필터를 다시 잰다"를 하고 SEAL_MEASURED를 고친다').toEqual(SEAL_MEASURED);
});
