import { expect, test } from "bun:test";
import { list, readText } from "./files.ts";

interface Job {
  readonly uses?: string;
  readonly with?: Record<string, unknown>;
  readonly permissions?: Record<string, string>;
}
const BUILD = ".github/workflows/build.yaml";
const buildJobs = async () => (Bun.YAML.parse(await readText(BUILD)) as { jobs: Record<string, Job> }).jobs;

test("repo: CODEOWNERS는 `* @ukkiee` 한 줄이다(줄을 더하면 homelab 자동 배포 조건이 멈춘다)", async () => {
  expect(await readText(".github/CODEOWNERS")).toBe("* @ukkiee\n");
});

// 이미지마다 job 하나가 공용 빌드를 부른다. 태그가 갈리면 이미지들이 다른 빌드 규칙으로 나온다.
test("repo: build.yaml의 모든 job은 공용 빌드를 SHA가 아닌 같은 app-build 태그 ref로 부른다", async () => {
  const uses = Object.values(await buildJobs()).map((job) => job.uses);
  for (const ref of uses) {
    expect(ref).toMatch(/^ukyi-app\/homelab\/\.github\/workflows\/app-build\.yaml@app-build-v\d+\.\d+\.\d+$/);
  }
  expect(new Set(uses).size).toBe(1);
});

// job의 이름, 접미사, 파일이 갈리면 한 이미지가 다른 이미지의 이름으로 올라간다. 배포 PR은 접미사 없는 olive 이미지만 낸다.
// source-date-epoch는 상수여야 한다. 빠지거나 판마다 바뀌면 내용이 같은 층도 배포마다 새로 쌓인다.
test("repo: build 말고는 job 이름이 images/ 아래 폴더 이름이고, 그 이미지를 olive-<이름>으로 배포 PR 없이 올린다", async () => {
  const { build, ...images } = await buildJobs();
  expect(build!.with).toEqual({ "source-date-epoch": "0" });
  expect(Object.keys(images)).toEqual(expect.arrayContaining(["body", "diagnosis", "author", "reviewer"]));
  const permissions = { contents: "read", packages: "write", "id-token": "write", attestations: "write" };
  expect(build!.permissions).toEqual(permissions);
  const files = await list("images/*/Containerfile");
  for (const [name, job] of Object.entries(images)) {
    const path = `images/${name}/Containerfile`;
    expect(files).toContain(path);
    expect([name, job.with]).toEqual([name, { "image-suffix": `-${name}`, file: path, context: ".", "test-target": "", "deploy-pr": false, "source-date-epoch": "0" }]);
    expect([name, job.permissions]).toEqual([name, permissions]);
  }
});

// 두 워크플로가 같은 이미지를 지으면 PR에서 검사한 규칙과 올리는 규칙이 갈릴 수 있다.
test("repo: images/ 아래 이미지마다 그것을 짓는 워크플로가 하나다", async () => {
  const workflows = await Promise.all((await list(".github/workflows/*")).map(readText));
  for (const path of await list("images/*/Containerfile")) {
    expect([path, workflows.filter((text) => text.includes(path)).length]).toEqual([path, 1]);
  }
});

test("repo: Renovate는 자동 병합을 끄고 이미지를 digest로 고정한다", async () => {
  const renovate = JSON.parse(await readText("renovate.json"));
  expect(renovate.automerge).toBe(false);
  expect(renovate.extends).toContain("docker:pinDigests");
});

// 파일마다 실행된 시험 수는 test/run.ts가 JUnit 결과로 확인한다. 그런데 `.only`는 같은 파일의 다른 시험을,
// `.if(false)`는 그 시험을 결과에 skip으로도 남기지 않고 빼 버린다. 파일에 하나만 남아도 그 확인을 통과하므로 소스에서 막는다.
test("repo: 시험 파일에 건너뛰거나 골라 돌리는 표시가 없다", async () => {
  const skipped = new RegExp(String.raw`\b(test|it|describe)\.(skip|only|todo|if|skipIf|todoIf)\b`);
  for (const file of await list("test/**/*.test.ts")) {
    expect(skipped.test(await readText(file)), file).toBe(false);
  }
});
