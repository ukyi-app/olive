// 배운 문장의 기록 줄(learned/watch.ts). 바깥의 변환이 글자로 읽으므로 실제 장부에서 나온 줄을 통째로 견준다.
import { expect, test } from "bun:test";
import { logLine } from "../../../src/main/supervisor.ts";
import { openLearnedFiles } from "../../../src/supervisor/learned/files.ts";
import { noteLearned } from "../../../src/supervisor/learned/watch.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { digest, must, NOW, open, ready, tempDir, tempPath } from "../../ledger/helpers.ts";
import { save, talk } from "./learned-world.ts";

test("정리 때의 줄은 일곱 칸이고 0도 낸다. 장부를 읽지 못하면 내지 않는다", () => {
  let fail = "";
  const ledger = ready(open(tempPath(), { faults: { at: (point: string) => { if (point === fail) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" }); } } }));
  const files = openLearnedFiles(tempDir(), createFileResultBackend);
  const lines = () => {
    const seen: string[] = [];
    noteLearned(ledger, (event, fields) => void seen.push(logLine(event, { ...fields })), NOW + 600_000);
    return seen;
  };
  expect(lines()).toEqual(["olive supervisor: learned_notes waiting=0 merged=0 saved=0 corrected=0 recorrected=0 dropped=0 merged_ever=0"]);
  const t = talk(ledger);
  const [gone] = [save(ledger, files, t), save(ledger, files, t), save(ledger, files, t, { sources: [t.words[1]!.owner], replaces: "runbooks/disk.md", replacesDigest: digest("옛 글") })];
  must(ledger.mergeLearned({ noteIds: [gone!], now: NOW + 600_000 }));
  must(ledger.closeLearned({ noteIds: [gone!], cause: "dropped", now: NOW + 600_000 }));
  expect(lines()).toEqual(["olive supervisor: learned_notes waiting=2 merged=0 saved=3 corrected=1 recorrected=0 dropped=1 merged_ever=1"]);
  // 위의 두 줄은 수가 겹쳐, 칸을 바꿔 찍어도 같다.
  const value = { waiting: 2, merged: 3, saved: 15, corrected: 5, recorrected: 1, dropped: 4, mergedEver: 6 };
  const seen: string[] = [];
  noteLearned({ peekLearnedCounts: () => ({ known: true, value }) }, (event, fields) => void seen.push(logLine(event, { ...fields })), NOW);
  expect(seen).toEqual(["olive supervisor: learned_notes waiting=2 merged=3 saved=15 corrected=5 recorrected=1 dropped=4 merged_ever=6"]);
  fail = "read";
  expect([lines(), ledger.health()]).toEqual([[], { writable: true }]);
});
