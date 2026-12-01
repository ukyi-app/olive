// 세션 실행기 하나가 필수일 때, 복원 2단계가 점유를 읽는 때의 연결 표에 따라 세션 슬롯 결과가 갈린다(D-144의 세션 슬롯판).
// 2단계는 현관 이웃 행의 답을 받은 뒤의 연결 표를 한 번 읽는다. 감독이 다시 떠도(D-197) 이 판정은 같으므로, 결과는 읽는 때의 표로만 정해진다.
// 표의 꼴은 점유 포트로 준다: before(첫 인사 전, 실행기 없음) / alive(장부 밖 running 인사가 살아 있음) /
// rejoined(끊겼다 빈 full로 다시 붙음) / not_started(같은 ID·세대 not_started로 다시 붙음). 남는 한계는 boot.md "남는 한계"의 D-144 단락이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { RunStatus } from "../../src/contract/v1/index.ts";
import { type OccupancyAnswer, type RestorePorts, Restorer } from "../../src/ledger/index.ts";
import { clock, open, SESSION_EXECUTOR, tempPath } from "./helpers.ts";

const GHOST: RunStatus = { run_id: "cba41caf-f9a6-4d38-b1e7-5953b22896a0", run_generation: 1, state: "running", last_receipt_id: null };
const cases: { name: string; present: boolean; runs: RunStatus[]; expected: { intake: boolean; sessionFree: boolean; holds: number[] } }[] = [
  { name: "before", present: false, runs: [], expected: { intake: false, sessionFree: true, holds: [] } },
  { name: "alive", present: true, runs: [GHOST], expected: { intake: true, sessionFree: false, holds: [1] } },
  { name: "rejoined", present: true, runs: [], expected: { intake: true, sessionFree: true, holds: [] } },
  { name: "not_started", present: true, runs: [{ ...GHOST, state: "not_started" }], expected: { intake: true, sessionFree: true, holds: [0] } },
];
for (const c of cases) {
  test("세션 실행기 하나, 2단계가 읽는 때의 표: " + c.name, async () => {
    const path = tempPath();
    const ledger = open(path);
    const ports: RestorePorts = {
      stopAuthority: { latestStop: async () => null },
      peers: {
        contracts: async () => [
          { peer: "front-door", contract: "olive-control/v2", policy: "match" },
          ...(c.present ? [{ peer: SESSION_EXECUTOR, contract: "olive-control/v1" as const, policy: "match" as const }] : []),
        ],
      },
      occupancy: { occupancy: async (): Promise<OccupancyAnswer[]> => (c.present ? [{ executorId: SESSION_EXECUTOR, coverage: "full", runs: c.runs.map((r) => ({ ...r })) }] : []) },
      publications: { lookup: async () => ({ kind: "pending" as const }) },
    };
    const restorer = new Restorer(ledger, ports, clock, { requiredPeers: ["front-door", SESSION_EXECUTOR] });
    await restorer.step1();
    await restorer.step2();
    await restorer.step3();
    await restorer.step4();
    const s5 = await restorer.step5();
    const sessionFree = ledger.slotFree("session");
    const workerFree = ledger.slotFree("worker");
    ledger.close();
    const db = new Database(path, { readonly: true });
    const rows = db.query("SELECT executor_id, run_id, holds_slot, kind, why FROM slot_holds ORDER BY observation").all() as { holds_slot: number }[];
    db.close();
    expect(s5.intakeMayOpen).toBe(c.expected.intake);
    expect(sessionFree).toEqual({ known: true, value: c.expected.sessionFree });
    expect(workerFree).toEqual({ known: true, value: true });
    expect(rows.map((r) => r.holds_slot)).toEqual(c.expected.holds);
  });
}
