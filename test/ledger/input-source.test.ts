// 입력 원문의 수명(inputSource)과 끝난 입력의 목록(endedInputs). 새 부탁의 거절과 저장한 질문의 정리가 둘에 기댄다. 끝남은 취소, 잊음, 받은
// 때 정한 만료의 정각부터다. 실제 장부 파일로 본다.
import { expect, test } from "bun:test";
import { type Ledger, LedgerInputError, loadMigrations } from "../../src/ledger/index.ts";
import { digest, id, must, NOW, open, ready, tempPath } from "./helpers.ts";

const EXPIRES = NOW + 168 * 3_600_000;

function accepted(ledger: Ledger, expiresAt = EXPIRES): { owner: string; ref: string } {
  const owner = id();
  const ref = `inbox/${owner}`;
  must(ledger.enqueueInput({ requestId: owner, source: "admin-dm", sourceRef: { ref, expiresAt }, receivedAt: NOW }));
  return { owner, ref };
}
function forget(ledger: Ledger, sourceRef: string, now = NOW): void {
  const jobId = id();
  must(ledger.applyFrontDoorForget({ sender: "front-door", jobId, requestDigest: digest(`forget ${jobId}`), sourceRef, now }));
}
const source = (ledger: Ledger, requestId: string, now = NOW) => ledger.inputSource({ requestId, now });
const ended = (ledger: Ledger, now = NOW) => ledger.endedInputs({ now });

test("만료: 1밀리초 전에는 살아 있고 정각부터 끝났다. 접수하지 않은 입력은 끝난 것이 아니라 null이다", () => {
  const ledger = ready(open(tempPath()));
  const { owner } = accepted(ledger);
  const later = accepted(ledger, EXPIRES + 1);
  expect(source(ledger, owner, EXPIRES - 1)).toEqual({ known: true, value: { expiresAt: EXPIRES, ended: false } });
  expect(ended(ledger, EXPIRES - 1)).toEqual({ known: true, value: [] });
  expect(source(ledger, owner, EXPIRES)).toEqual({ known: true, value: { expiresAt: EXPIRES, ended: true } });
  expect(ended(ledger, EXPIRES)).toEqual({ known: true, value: [owner] });
  expect(ended(ledger, EXPIRES + 1)).toEqual({ known: true, value: [owner, later.owner] });
  expect(source(ledger, id())).toEqual({ known: true, value: null });
});

test("취소와 잊음: 만료 전이라도 곧바로 끝났고, 잊은 입력은 잊은 때보다 이른 시각으로 물어도 끝났다", () => {
  const ledger = ready(open(tempPath()));
  const live = accepted(ledger);
  const cancelled = accepted(ledger);
  const forgotten = accepted(ledger);
  must(ledger.cancelInput(cancelled.owner, NOW));
  forget(ledger, forgotten.ref);
  expect(source(ledger, live.owner)).toMatchObject({ value: { ended: false } });
  expect(source(ledger, cancelled.owner)).toEqual({ known: true, value: { expiresAt: EXPIRES, ended: true } });
  for (const now of [NOW, NOW - 1]) {
    expect(source(ledger, forgotten.owner, now), String(now)).toMatchObject({ value: { ended: true } });
    expect(ended(ledger, now), String(now)).toEqual({ known: true, value: [cancelled.owner, forgotten.owner] });
  }
});

test("잊음 표식의 칸이 없는 앞 판의 장부에서도 잊은 입력은 당겨진 만료로 끝난다", () => {
  const ledger = ready(open(tempPath(), { migrations: loadMigrations().slice(0, 15) }));
  const live = accepted(ledger);
  const forgotten = accepted(ledger);
  forget(ledger, forgotten.ref);
  expect(source(ledger, live.owner)).toMatchObject({ value: { ended: false } });
  expect(ended(ledger)).toEqual({ known: true, value: [forgotten.owner] });
});

test("읽지 못하면 빈 답이 아니라 known: false이고, 물은 값의 꼴이 틀리면 던진다", () => {
  let fail = false;
  const ledger = ready(
    open(tempPath(), {
      faults: {
        at(point) {
          if (fail && point === "read") throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
        },
      },
    }),
  );
  const { owner } = accepted(ledger);
  expect(() => ended(ledger, 0)).toThrow(LedgerInputError);
  expect(() => source(ledger, "x")).toThrow(LedgerInputError);
  fail = true;
  expect(source(ledger, owner)).toMatchObject({ known: false });
  expect(ended(ledger)).toMatchObject({ known: false });
});
