// 표준 입력의 압축본을 읽게 하고, 판정과 그동안 는 최대 메모리를 적는다. 메모리의 최고값은 프로세스마다 하나라 시험과 따로 돈다.
import { readFileSync } from "node:fs";
import { readArchive } from "../../src/author/archive.ts";
import { COMMIT } from "./tar.ts";

// resourceUsage().maxRSS는 띄운 프로세스의 최고값에서 시작해, 그보다 낮은 증가를 0으로 낸다.
function peakKiB(): number {
  const found = /^VmHWM:\s+(\d+) kB$/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1];
  if (found === undefined) throw new Error("/proc/self/status에 VmHWM이 없다");
  return Number(found);
}

const archive = await Bun.stdin.bytes();
const before = peakKiB();
const read = await readArchive(archive, COMMIT);
console.log(JSON.stringify({ reason: read.ok ? "ok" : read.reason, grownMiB: Math.round((peakKiB() - before) / 1024) }));
