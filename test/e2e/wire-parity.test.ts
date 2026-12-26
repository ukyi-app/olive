// 작성 역할이 없는 조립의 세션 한 번과 진단 한 번이, 결과 묶음을 나르는 코드가 없는 판과 같은 틀을 같은 시각에 같은 차례로 낸다.
// 기대값(fixtures/wire-without-author.json)은 그 판(커밋 cebe4f4d)의 src에 wire-seed.ts, wire-scenario.ts, session-world.ts를 얹어 돌린 출력이다.
// 세션·진단의 봉투를 뜻해서 바꾸는 변경만 기대값을 다시 만든다. 어느 틀이 왜 달라졌는지 본 뒤 아래 명령의 출력으로 바꾼다:
//   OLIVE_WIRE_OUT=<파일> bun test --preload ./test/e2e/wire-seed.ts ./test/e2e/wire-scenario.ts
import { expect, test } from "bun:test";
import { join } from "node:path";
import { scratch } from "../executor/support.ts";

const ROOT = join(import.meta.dir, "../..");
// 호스트가 몹시 바쁘면 시나리오가 "아무 일도 없다"를 이르게 볼 수 있어 어긋난 때만 다시 돌린다. 코드가 달라서 난 차이는 돌릴 때마다 그대로 남는다.
const ATTEMPTS = 3;

async function wires(): Promise<unknown> {
  const out = join(scratch("olive-wire-"), "out.json");
  const child = Bun.spawn([process.execPath, "test", "--preload", "./test/e2e/wire-seed.ts", "./test/e2e/wire-scenario.ts"], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? "", TMPDIR: process.env.TMPDIR ?? "/tmp", OLIVE_WIRE_OUT: out },
    stdout: "pipe",
    stderr: "pipe",
  });
  const said = await new Response(child.stderr).text();
  return (await child.exited) === 0 ? await Bun.file(out).json() : said;
}

test("작성 역할이 없는 조립: 세션 한 번과 진단 한 번의 틀이 묶음을 나르는 코드가 없는 판과 바이트, 시각, 차례까지 같다", async () => {
  const expected = await Bun.file(join(import.meta.dir, "fixtures/wire-without-author.json")).json();
  let got = await wires();
  for (let i = 1; i < ATTEMPTS && !Bun.deepEquals(got, expected); i++) got = await wires();
  expect(got).toEqual(expected);
}, 240_000);
