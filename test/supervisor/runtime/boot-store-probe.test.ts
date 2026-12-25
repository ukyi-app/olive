// 조립(boot.ts)이 결과 보관소에 쓸 수 있는지 스스로 시험하는 자리. 실제 파일 보관소와 실제 장부를 쓰고, 파일 호출의 실패와 걸린 시간만 끼워
// 넣는다(폴더의 권한을 바꾸면 root로 도는 이미지의 시험 단계에서 막히지 않는다). 시계는 손으로 돌린다.
import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { constants, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openLedger } from "../../../src/ledger/index.ts";
import { probeStore } from "../../../src/supervisor/runtime/store-probe.ts";
import { createFileResultBackend, type FilePort, nodeFilePort } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { type ResultBackend, storeBrief, storeReply, storeResult, sweepBriefs, sweepReplies, sweepResults, sweepStored } from "../../../src/supervisor/scheduler/result-store.ts";
import { resultDir, WALL, type World, world } from "./boot-world.ts";

const EVERY_MS = 60_000;
const errno = (code: string) => Object.assign(new Error(`${code}: 시험이 넣은 실패`), { code });

// 새 파일 만들기를 세고, 막거나, 그 안에서 일을 벌이는 파일 포트.
function disk() {
  const state = { locked: false, tried: 0, bytes: 0, onCreate: () => {} };
  const files: FilePort = {
    ...nodeFilePort,
    open: (path, flags, mode) => {
      if ((flags & constants.O_CREAT) !== 0) {
        state.tried += 1;
        state.onCreate();
        if (state.locked) throw errno("EACCES");
      }
      return nodeFilePort.open(path, flags, mode);
    },
    write: (fd, bytes, offset, length) => {
      const n = nodeFilePort.write(fd, bytes, offset, length);
      state.bytes += n;
      return n;
    },
  };
  return { state, files };
}

function arrange(over: Parameters<typeof world>[0] = {}) {
  const { state, files } = disk();
  const w = world({ ...over, deps: { createResultBackend: (options) => createFileResultBackend({ ...options, files }), ...over.deps } });
  return { w, disk: state };
}

// 시계를 한 번에 크게 옮기면 진행 중인 박자가 기한을 넘긴다. 박자 간격씩 돌린다.
async function beats(w: World, count: number) {
  await w.time.flush();
  for (let i = 0; i < count; i += 1) await w.time.advance(w.settings.timing.beatEveryMs);
}

async function started(over?: Parameters<typeof world>[0]) {
  const { w, disk } = arrange(over);
  const booted = await w.boot();
  if (!booted.ok) throw new Error(`기동하지 못했다: ${booted.step} ${booted.reason}`);
  let ended: number | null = null;
  void booted.running.done.then((code) => (ended = code));
  await beats(w, 10);
  return {
    w,
    disk,
    running: booted.running,
    ended: () => ended,
    // 단조 시계와 벽시계를 함께 옮기고 주기를 한 번 넘게 돌린다.
    async pass(ms: number) {
      w.wall += ms;
      w.time.set(w.time.monoNow() + ms);
      await beats(w, 2);
    },
  };
}

const left = (w: World) => readdirSync(w.settings.resultDir);
const fatal = (w: World) => w.events.filter((e) => e.event === "fatal").map((e) => e.fields.reason);
const failures = (w: World) => w.events.filter((e) => e.event === "store_probe").map((e) => e.fields);
const openedStep = (w: World) => w.events.find((e) => e.event === "restore_step" && e.fields.step === 5)?.fields.intakeMayOpen;

describe("도는 중", () => {
  test("뜰 때 한 번, 그 뒤 60초마다 상한 크기의 기록을 실제로 쓰고 지운다: 남는 파일도 기록도 없이 계속 돈다", async () => {
    const s = await started();
    expect(openedStep(s.w)).toBe(true);
    expect(s.disk.tried).toBe(1);
    expect(s.disk.bytes).toBeGreaterThan(16_384);
    await s.pass(EVERY_MS - 5_000);
    expect(s.disk.tried).toBe(1);
    for (let i = 0; i < 5; i += 1) {
      await s.pass(i === 0 ? 5_000 : EVERY_MS);
      expect([s.disk.tried, left(s.w)]).toEqual([i + 2, []]);
    }
    expect([failures(s.w), s.ended()]).toEqual([[], null]);
    expect(await s.running.stop()).toBe(0);
  });

  test("잇달아 두 번 쓰지 못하면 96이고, 기록에는 까닭의 이름만 있다", async () => {
    const s = await started();
    s.disk.locked = true;
    await s.pass(EVERY_MS);
    expect([failures(s.w), s.ended()]).toEqual([[{ reason: "unwritable" }], null]);
    await s.pass(EVERY_MS);
    expect(s.ended()).toBe(96);
    expect(fatal(s.w)).toEqual(["result_dir_unwritable"]);
    expect(s.disk.tried).toBe(3);
    const said = JSON.stringify(s.w.events);
    expect([s.w.settings.resultDir, "EACCES", "시험이 넣은 실패"].filter((text) => said.includes(text))).toEqual([]);
    expect(left(s.w)).toEqual([]);
  });

  test("한 번 실패하고 회복하면 계속 돌고, 떨어진 실패는 쌓이지 않는다", async () => {
    const s = await started();
    for (const locked of [true, false, true, false]) {
      s.disk.locked = locked;
      await s.pass(EVERY_MS);
    }
    expect(s.disk.tried).toBe(5);
    expect([failures(s.w).length, fatal(s.w), s.ended(), left(s.w)]).toEqual([2, [], null, []]);
    expect(await s.running.stop()).toBe(0);
  });

  test("현관이 없어 복원을 마치지 못한 동안에도 시험한다", async () => {
    const { w, disk } = arrange();
    w.front.stop = () => Promise.reject(new Error("front_door_absent"));
    const booted = await w.boot();
    if (!booted.ok) throw new Error(booted.reason);
    await beats(w, 10);
    disk.locked = true;
    for (let i = 0; i < 2; i += 1) {
      w.time.set(w.time.monoNow() + EVERY_MS);
      await beats(w, 2);
    }
    expect(openedStep(w)).toBeUndefined();
    expect(await booted.running.done).toBe(96);
    expect(fatal(w)).toEqual(["result_dir_unwritable"]);
  });

  test("느린 디스크: 간격보다 오래 걸려도 쓰고 지웠으면 실패가 아니고, 걸린 시간은 박자의 기한에 들지 않는다", async () => {
    const s = await started();
    let finished = 0;
    s.disk.onCreate = () => s.w.time.set((finished = s.w.time.monoNow() + EVERY_MS * 2));
    for (let i = 0; i < 3; i += 1) {
      await s.pass(EVERY_MS);
      // 손으로 돌리는 시계의 advance는 그 안에서 옮긴 시각을 되돌린다. 시험이 끝난 시각에서 이어 간다.
      s.w.time.set(finished);
      await beats(s.w, 5);
      expect(s.disk.tried).toBe(i + 2);
    }
    expect([failures(s.w), fatal(s.w), s.ended()]).toEqual([[], [], null]);
    expect(await s.running.stop()).toBe(0);
  });
});

describe("뜰 때", () => {
  test("쓰지 못하면 서버를 열기 전에 94(result_dir:unwritable)이고 장부를 닫는다", async () => {
    const { w, disk } = arrange();
    disk.locked = true;
    expect(await w.boot()).toEqual({ ok: false, step: "ledger", code: 94, reason: "result_dir:unwritable" });
    expect(w.fake.starts).toBe(0);
    const again = openLedger(w.ledgerPath, { clock: () => WALL, mode: "reopen" });
    expect(again.ok).toBe(true);
    if (again.ok) again.ledger.close();
  });

  test("다른 감독이 장부를 쥐고 있으면 그 감독의 폴더에 시험 기록을 쓰지 않는다", async () => {
    const s = await started();
    const other = arrange({ settings: { ledgerPath: s.w.settings.ledgerPath, resultDir: s.w.settings.resultDir } });
    expect(await other.w.boot()).toMatchObject({ ok: false, code: 94, reason: "open:locked" });
    expect(other.disk.tried).toBe(0);
    expect(await s.running.stop()).toBe(0);
  });
});

describe("끝 차례와 겹침", () => {
  test("시험이 실패하는 사이 정지 요청이 오면 96으로 바꾸지 않고 0으로 끝난다", async () => {
    const s = await started();
    s.disk.locked = true;
    await s.pass(EVERY_MS);
    s.disk.onCreate = () => void s.running.stop();
    await s.pass(EVERY_MS);
    expect(s.disk.tried).toBe(3);
    expect([s.ended(), fatal(s.w)]).toEqual([0, []]);
  });

  test("같은 주기의 앞일이 끝 차례를 시작하면 시험을 시작하지 않는다", async () => {
    const stop = { armed: false, asked: 0, now: () => {} };
    const { w, disk } = arrange();
    const testInput = () => {
      if (stop.armed) {
        stop.asked += 1;
        stop.now();
      }
      throw new Error("입력 없음");
    };
    w.deps = { ...w.deps, frontDoor: { ...w.deps.frontDoor, testInput } as never };
    const booted = await w.boot();
    if (!booted.ok) throw new Error(booted.reason);
    await beats(w, 10);
    stop.now = () => void booted.running.stop();
    stop.armed = true;
    w.time.set(w.time.monoNow() + EVERY_MS);
    await beats(w, 2);
    expect([stop.asked, disk.tried]).toEqual([1, 1]);
    expect(await booted.running.done).toBe(0);
  });
});

// 넣고 지우기 전에 죽은 자리마다 남는 것. 죽은 뒤에는 정리도 하지 못하므로 그 뒤의 지우기는 모두 실패시킨다.
const CRASHES = {
  "다 넣고 지우기 전": {},
  "최종 이름을 붙이기 전": { link: () => { throw errno("EIO"); } },
  "반쯤 쓴 뒤": { write: (fd: number, bytes: Uint8Array, offset: number) => { nodeFilePort.write(fd, bytes, offset, 100); throw errno("EIO"); } },
} satisfies Record<string, Partial<FilePort>>;

function backendAt(dir: string, files: FilePort = nodeFilePort): ResultBackend {
  const made = createFileResultBackend({ dir, maxRecordBytes: 32_768, files });
  if (made.status !== "ok") throw new Error(made.reason);
  return made.backend;
}
function crash(dir: string, at: keyof typeof CRASHES) {
  let created = false;
  const files: FilePort = {
    ...nodeFilePort,
    open: (path, flags, mode) => {
      created ||= (flags & constants.O_CREAT) !== 0;
      return nodeFilePort.open(path, flags, mode);
    },
    unlink: (path) => {
      if (created) throw errno("EIO");
      nodeFilePort.unlink(path);
    },
    ...CRASHES[at],
  };
  expect(probeStore(backendAt(dir, files))).toBe(false);
}

describe("앞 감독이 남긴 시험 기록", () => {
  for (const at of Object.keys(CRASHES) as (keyof typeof CRASHES)[]) {
    test(`${at}에 죽어 남아도 다음 기동이 지우고 새로 써 본다`, async () => {
      const dir = resultDir();
      crash(dir, at);
      const before = readdirSync(dir);
      expect(before.length).toBeGreaterThan(0);
      const s = await started({ settings: { resultDir: dir } });
      expect(s.disk.bytes).toBeGreaterThan(16_384);
      expect(readdirSync(dir)).toEqual([]);
      expect([failures(s.w), s.ended()]).toEqual([[], null]);
      expect(await s.running.stop()).toBe(0);
    });
  }

  test("남은 기록을 정리가 만나면 질문의 정리만 지우고, 다른 정리는 세지 않으며, 실제 질문·결과·답 글은 바이트까지 그대로다", () => {
    for (const at of ["다 넣고 지우기 전", "최종 이름을 붙이기 전"] as const) {
      const dir = resultDir();
      const backend = backendAt(dir);
      const body = new TextEncoder().encode("실제 글");
      const digest = createHash("sha256").update(body).digest("hex");
      const owner = randomUUID();
      const expiresAt = WALL + 3_600_000;
      const real = [
        storeBrief(backend, { owner, retryKey: "start_worker:x:read", body, now: WALL, expiresAt }),
        storeResult(backend, { runId: randomUUID(), owner, digest, body, now: WALL }),
        storeReply(backend, { outputJobId: randomUUID(), inputJobId: owner, digest, body, now: WALL, expiresAt }),
      ];
      expect(real.map((answer) => answer.status)).toEqual(["stored", "stored", "stored"]);
      const snapshot = () => new Map(readdirSync(dir).map((name) => [name, readFileSync(join(dir, name)).toString("hex")]));
      const kept = snapshot();
      crash(dir, at);
      expect(snapshot().size).toBeGreaterThan(3);

      const none = { ended: () => ({ known: true as const, value: [] }) };
      const now = WALL + 1;
      expect(sweepResults(backend, { now }, none)).toEqual({ status: "ok", deleted: [], failed: [], unverified: [] });
      expect(sweepStored(backend, { keep: [], before: 0, since: WALL })).toEqual({ status: "ok", deleted: [], failed: [], unverified: [] });
      expect(sweepReplies(backend, { registered: [], now, orphanBefore: 0, since: WALL }, { close: () => [] })).toEqual({ status: "ok", deleted: [], failed: [], mismatched: [] });
      expect(snapshot().size).toBeGreaterThan(3);
      const briefs = sweepBriefs(backend, { now }, none);
      expect(briefs).toMatchObject({ status: "ok", failed: [], unverified: [], endings: "applied" });
      expect(briefs.status === "ok" && briefs.deleted.length).toBe(1);
      expect(snapshot()).toEqual(kept);
      // 시험 자체도 실제 기록을 건드리지 않는다.
      expect(probeStore(backend)).toBe(true);
      expect(snapshot()).toEqual(kept);
    }
  });
});
