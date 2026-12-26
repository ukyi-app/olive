// 표준 입력의 압축본을 읽게 하고, 판정과 그동안 는 최대 메모리를 적는다. 메모리의 최고값은 프로세스마다 하나라 시험과 따로 돈다.
import { readArchive } from "../../src/author/archive.ts";
import { COMMIT } from "./tar.ts";

const archive = await Bun.stdin.bytes();
// 리눅스의 maxRSS는 KiB다.
const before = process.resourceUsage().maxRSS;
const read = await readArchive(archive, COMMIT);
console.log(JSON.stringify({ reason: read.ok ? "ok" : read.reason, grownMiB: Math.round((process.resourceUsage().maxRSS - before) / 1024) }));
