// 본체 쪽 앞 실행 폴더 지우기(src/body/sweep.ts). 기대값의 근거: D-264(세션 폴더는 파드 안에서 지운다)와 제어 쪽 지우기(src/session/sweep.ts)의
// 같은 판단: 뿌리 바로 아래 실행 이름(RUN_NAME)인 실제 폴더만 지우고, 링크·폴더 아닌 항목·뿌리 밖은 지우지 않고 그 이유로 멈춘다.
// 본체 쪽만의 기준: 지금 실행 이름은 남긴다.
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sweepEarlierRuns } from "../../src/body/sweep.ts";
import { scratch } from "../executor/support.ts";

const runName = () => randomBytes(16).toString("hex");

function rootWithRuns() {
  const base = scratch("olive-body-sweep-");
  const root = join(base, "b");
  const current = runName();
  const earlier = [runName(), runName()];
  for (const name of [current, ...earlier]) {
    mkdirSync(join(root, name, "home"), { recursive: true });
    writeFileSync(join(root, name, "home", "note"), name);
  }
  return { base, root, current, earlier };
}

test("지우기: 지금 실행이 아닌 실행 폴더만 지우고, 지금 실행과 실행 이름이 아닌 항목은 남긴다", async () => {
  const { root, current, earlier } = rootWithRuns();
  mkdirSync(join(root, "lost+found"));
  mkdirSync(join(root, current.toUpperCase()));
  writeFileSync(join(root, "plain"), "x");
  expect(await sweepEarlierRuns(root, current)).toEqual({ ok: true, removed: 2, kept: 4 });
  for (const name of earlier) expect(existsSync(join(root, name))).toBe(false);
  expect(readFileSync(join(root, current, "home", "note"), "utf8")).toBe(current);
  for (const name of ["lost+found", current.toUpperCase(), "plain"]) expect(existsSync(join(root, name)), name).toBe(true);
});

test("지우기: 뿌리가 없으면 지울 것이 없다", async () => {
  const base = scratch("olive-body-sweep-");
  expect(await sweepEarlierRuns(join(base, "none"), runName())).toEqual({ ok: true, removed: 0, kept: 0 });
});

test("지우기: 뿌리가 상대 경로·링크·폴더가 아니면 아무것도 지우지 않고 root_not_directory다", async () => {
  const { base, root, current, earlier } = rootWithRuns();
  expect(await sweepEarlierRuns("b", current)).toEqual({ ok: false, reason: "root_not_directory", path: "b" });
  const link = join(base, "link");
  symlinkSync(root, link);
  expect(await sweepEarlierRuns(link, current)).toEqual({ ok: false, reason: "root_not_directory", path: link });
  const plain = join(base, "plain");
  writeFileSync(plain, "x");
  expect(await sweepEarlierRuns(plain, current)).toEqual({ ok: false, reason: "root_not_directory", path: plain });
  for (const name of earlier) expect(existsSync(join(root, name, "home", "note"))).toBe(true);
});

test("지우기: 실행 이름인 항목이 뿌리 밖을 가리키는 링크면 따라가지 않고 symlink로 멈추며, 링크 대상은 그대로다", async () => {
  const base = scratch("olive-body-sweep-");
  const root = join(base, "b");
  mkdirSync(root);
  const outside = join(base, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep"), "keep");
  const link = join(root, runName());
  symlinkSync(outside, link);
  expect(await sweepEarlierRuns(root, runName())).toEqual({ ok: false, reason: "symlink", path: link });
  expect(readFileSync(join(outside, "keep"), "utf8")).toBe("keep");
  expect(existsSync(link)).toBe(true);
});

test("지우기: 실행 이름인 항목이 폴더가 아니면 not_directory로 멈춘다", async () => {
  const base = scratch("olive-body-sweep-");
  const root = join(base, "b");
  mkdirSync(root);
  const plain = join(root, runName());
  writeFileSync(plain, "x");
  expect(await sweepEarlierRuns(root, runName())).toEqual({ ok: false, reason: "not_directory", path: plain });
  expect(existsSync(plain)).toBe(true);
});

test("지우기: 실행 폴더 안의 링크는 따라가지 않고 링크 자체만 지운다(뿌리 밖 대상은 그대로)", async () => {
  const { base, root, current, earlier } = rootWithRuns();
  const outside = join(base, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep"), "keep");
  symlinkSync(outside, join(root, earlier[0]!, "home", "escape"));
  expect(await sweepEarlierRuns(root, current)).toEqual({ ok: true, removed: 2, kept: 1 });
  expect(readFileSync(join(outside, "keep"), "utf8")).toBe("keep");
});

test("정적: 본체 쪽은 지우기 판단을 따로 두지 않고 제어 쪽과 같은 규칙(src/session/sweep.ts의 sweepRoot)을 쓴다", async () => {
  const source = await Bun.file("src/body/sweep.ts").text();
  expect(source).toContain('import { type RootSweepResult, sweepRoot } from "../session/sweep.ts";');
  expect(/node:fs|\b(lstat|readdir|rm|unlink|rmdir)\(/.test(source)).toBe(false);
});
