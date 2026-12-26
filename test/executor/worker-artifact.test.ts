// 작업자 실행기가 결과 묶음의 원본을 맡고, 바이트를 결과보다 먼저 싣고, 받음 확인 뒤에만 지우는지. 역할이 묶음을 내는 자리는 띄우기의 결과에
// 끼워 넣는다(support.ts의 artifact).
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, writeFileSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { join } from "node:path";
import type { Envelope, Result } from "../../src/contract/v1/index.ts";
import { type ArtifactSpool, createArtifactSpool } from "../../src/executor/artifact-spool.ts";
import { fixProfile } from "../../src/executor/profile.ts";
import { parseProfile } from "../../src/executor/runtime.ts";
import { WorkerExecutor } from "../../src/executor/worker.ts";
import { ArtifactAssembler } from "../../src/transport/artifact.ts";
import { createArtifactFrameDecoder } from "../../src/transport/framing.ts";
import { Clock, credentialValue, fakeProfile, FakeTransport, fromSupervisor, onDiskEvents, reconnect, type Rig, type RigOptions, rig, scratch, scriptedIo, outboxWrite, sha256, start, syncReply, T0, until } from "./support.ts";

const MIB = 1_048_576;
const HOURS = 3_600_000;
const body = (length: number) => Uint8Array.from({ length }, (_, i) => (i * 131 + (i >> 8)) & 0xff);
const author = (options: RigOptions = {}) => rig({ role: "code_author", carries: true, artifact: body(100_000), ...options });
const originals = (r: Rig) => (existsSync(join(r.dir, "artifacts")) ? readdirSync(join(r.dir, "artifacts")) : []);
const ack = (r: Rig, ids: string[]) => r.connection.receive(fromSupervisor(r.clock, r.worker.name, "ack", { ids }, { stop_generation: 0 }));

async function finished(r: Rig, value?: Uint8Array) {
  const { runId } = await start(r, value === undefined ? {} : { value });
  await r.worker.idle();
  const report = r.transport.of("report_result").at(-1)!;
  return { runId, report, id: report.body.report_id, result: report.body.result };
}
// 실은 것을 감독처럼 읽는다: 결과마다 그 앞에 온전히 이어진 묶음의 지문을 짝짓는다.
function arrivals(transport: FakeTransport): (string | null)[] {
  const decoder = createArtifactFrameDecoder();
  const assembler = new ArtifactAssembler();
  let ready: string | null = null;
  const out: (string | null)[] = [];
  for (const item of transport.wire) {
    if (item instanceof Uint8Array) {
      for (const frame of decoder.push(item).frames) {
        const step = frame.kind === "artifact" ? assembler.push(frame.piece) : null;
        if (step?.kind === "done") ready = sha256(step.bytes);
      }
    } else if ((item as Envelope).header.action === "report_result") {
      out.push(ready);
      ready = null;
    }
  }
  return out;
}
const expectNoBytes = (result: Result) => {
  expect(result).toEqual({ role: "code_author", outcome: "failed", summary: "역할 프로그램의 결과 묶음을 맡지 못해 바이트가 없다", items: [], refs: [] });
};

test("1MiB 묶음: 바이트가 먼저 가고 결과에는 지문과 길이만 실린다", async () => {
  const bytes = body(MIB);
  const r = await author({ artifact: bytes });
  const { result } = await finished(r);
  expect(result.outcome).toBe("completed");
  expect(result.refs).toEqual([{ kind: "artifact", ref: "bytes:1048576", digest: sha256(bytes) }]);
  expect(arrivals(r.transport)).toEqual([sha256(bytes)]);
});

test("받음 확인 전에는 원본을 지우지 않고, 새 연결과 다시 뜬 뒤에도 처음부터 다시 보낸다. 확인이 오면 원본이 사라진다", async () => {
  const digest = sha256(body(100_000));
  const first = await author();
  const { id, report } = await finished(first);
  expect(originals(first)).toEqual([id]);
  await ack(first, onDiskEvents(first.dir, report.body.run_id).filter((e) => e.action !== "report_result").map((e) => e.id));
  await reconnect(first, 0);
  expect(arrivals(first.transport)).toEqual([digest]);
  const again = await author({ dir: first.dir, clock: first.clock });
  await again.worker.pruneArtifacts();
  expect(originals(again)).toEqual([id]);
  expect(again.transport.of("report_result").at(-1)!.body).toEqual(report.body);
  expect(arrivals(again.transport)).toEqual([digest]);
  await ack(again, [id]);
  expect(originals(again)).toEqual([]);
});

test("다시 보내기는 60초 간격이고, 그 전에는 영수증만 다시 간다", async () => {
  const r = await author();
  await finished(r);
  r.clock.advance(59_999);
  r.worker.tick();
  expect(r.transport.of("report_result")).toHaveLength(1);
  expect(r.transport.of("receipt_stopped").length).toBeGreaterThan(1);
  r.clock.advance(1);
  r.worker.tick();
  expect(arrivals(r.transport)).toHaveLength(2);
  expect(new Set(arrivals(r.transport)).size).toBe(1);
});

test("받음 확인이 끝내 없으면 결과 본문과 같은 168시간 정각에 원본도 지운다", async () => {
  const r = await author();
  await finished(r);
  r.clock.advance(168 * HOURS - 1);
  await r.worker.eraseBodies();
  await r.worker.pruneArtifacts();
  expect(originals(r)).toHaveLength(1);
  r.clock.advance(1);
  await r.worker.eraseBodies();
  expect(originals(r)).toEqual([]);
});

test("보고를 장부에 적지 못한 동안에는 원본을 지키고, 적힌 뒤 바이트와 결과를 보낸다", async () => {
  const disk = scriptedIo();
  const heal = disk.fail(outboxWrite("report_result"));
  const r = await author({ io: disk.io });
  await start(r);
  await r.worker.idle();
  await r.worker.pruneArtifacts();
  expect([originals(r).length, arrivals(r.transport)]).toEqual([1, []]);
  heal();
  expect(await r.worker.flush()).toBe(true);
  expect(arrivals(r.transport)).toEqual([sha256(body(100_000))]);
});

test("작성 역할이 결과에 스스로 적은 묶음 참조는 바이트가 없으므로 실패다. 넘긴 묶음이 함께 있어도 받지 않는다", async () => {
  for (const artifact of [undefined, body(10)]) {
    const r = await author({ mode: "claim-artifact", artifact });
    expectNoBytes((await finished(r)).result);
    expect(originals(r)).toEqual([]);
  }
});

test("원본을 쓰지 못하면 바이트 없음으로 실패한 결과를 내고, 쓰다 남은 파일은 다음 박자가 지운다", async () => {
  const lines: string[] = [];
  const inner: { spool?: ArtifactSpool } = {};
  const spool: ArtifactSpool = { put: async (id, bytes) => (await inner.spool!.put(id, bytes), Promise.reject(new Error("disk"))), read: (id) => inner.spool!.read(id), prune: (keep) => inner.spool!.prune(keep) };
  const r = await author({ spool, log: (line) => lines.push(line) });
  inner.spool = createArtifactSpool(r.dir);
  const { result, id } = await finished(r);
  expectNoBytes(result);
  expect(lines).toContain(`결과 묶음: 맡지 못했다 report=${id} reason=artifact_unsaved`);
  expect(arrivals(r.transport)).toEqual([null]);
  r.worker.tick();
  await until(() => originals(r).length === 0);
});

for (const [name, options, reason] of [
  ["빈 묶음", { artifact: new Uint8Array(0) }, "artifact_empty"],
  ["1MiB를 1바이트 넘는 묶음", { artifact: body(MIB + 1) }, "artifact_overflow"],
  ["칸을 켜지 않은 작성 프로필의 묶음", { carries: false }, "artifact_not_allowed"],
] as [string, RigOptions, string][]) {
  test(`${name}은 바이트 없음으로 실패한다`, async () => {
    const lines: string[] = [];
    const r = await author({ ...options, log: (line) => lines.push(line) });
    const { result, id } = await finished(r);
    expectNoBytes(result);
    expect(lines).toContain(`결과 묶음: 맡지 못했다 report=${id} reason=${reason}`);
    expect([originals(r), arrivals(r.transport)]).toEqual([[], [null]]);
  });
}

test("다른 역할이 묶음을 내면 그 결과는 실패이고, 묶음이 없는 결과는 전과 같은 바이트다(폴더도 생기지 않는다)", async () => {
  const wrong = await rig({ artifact: body(10) });
  expect((await finished(wrong)).result).toMatchObject({ role: "diagnosis", outcome: "failed", refs: [] });
  const plain = await rig();
  expect((await finished(plain)).result).toEqual({ role: "diagnosis", outcome: "completed", summary: "가짜 역할 프로그램이 끝났다", items: [], refs: [] });
  expect(existsSync(join(plain.dir, "artifacts"))).toBe(false);
  expect(plain.transport.wire.every((item) => !(item instanceof Uint8Array))).toBe(true);
});

test("묶음 안에 그 실행의 자격 값이 있으면 원본을 두지 않고 결과를 버린다", async () => {
  const value = credentialValue();
  const bytes = body(5_000);
  bytes.set(value, 1_234);
  const r = await author({ artifact: bytes });
  const { result } = await finished(r, value);
  expect(result).toMatchObject({ outcome: "failed", summary: "역할 프로그램의 결과에 그 실행의 자격 값이 들어 있어 결과를 버렸다", refs: [] });
  expect(originals(r)).toEqual([]);
});

// 원본을 읽지 못하는 동안을 흉내 낸다.
async function unreadable(options: RigOptions = {}) {
  const lines: string[] = [];
  const state = { broken: false, reads: 0 };
  const inner: { spool?: ArtifactSpool } = {};
  const spool: ArtifactSpool = {
    put: (id, bytes) => inner.spool!.put(id, bytes),
    read: (id) => (state.reads++, state.broken ? null : inner.spool!.read(id)),
    prune: (keep) => inner.spool!.prune(keep),
  };
  const r = await author({ spool, log: (line) => lines.push(line), ...options });
  inner.spool = createArtifactSpool(r.dir);
  return { r, state, lines };
}

test("원본을 읽지 못하면 결과도 보내지 않는다. 60초 뒤에 다시 읽고, 읽히면 바이트와 결과를 함께 보낸다", async () => {
  const { r, state, lines } = await unreadable();
  state.broken = true;
  const { runId } = await start(r);
  await r.worker.idle();
  expect(arrivals(r.transport)).toEqual([]);
  // 종료 영수증은 원본과 상관없이 간다.
  expect(r.transport.of("receipt_stopped")).toHaveLength(1);
  const [id] = originals(r);
  expect(lines).toEqual([`결과 묶음: 원본을 읽지 못했거나 달라져 결과를 보내지 않는다 run=${runId} report=${id}`]);
  for (let i = 0; i < 59; i++) {
    r.clock.advance(1_000);
    r.worker.tick();
  }
  expect(state.reads).toBe(1);
  state.broken = false;
  r.clock.advance(1_000);
  r.worker.tick();
  expect(arrivals(r.transport)).toEqual([sha256(body(100_000))]);
});

test("원본이 없어지거나 달라졌으면 새 연결에서도 결과를 보내지 않고, 감독이 그 실행을 포기해 확정하면 자리를 놓으며, 보고는 168시간에 지운다", async () => {
  const { r, lines } = await unreadable();
  const { id, runId } = await finished(r);
  // 길이는 같고 한 바이트만 다르다.
  const changed = readFileSync(join(r.dir, "artifacts", id));
  changed[0] = changed[0]! ^ 0xff;
  writeFileSync(join(r.dir, "artifacts", id), changed);
  await reconnect(r, 0);
  expect(arrivals(r.transport)).toEqual([]);
  expect(lines).toEqual([`결과 묶음: 원본을 읽지 못했거나 달라져 결과를 보내지 않는다 run=${runId} report=${id}`]);
  await r.connection.receive(fromSupervisor(r.clock, r.worker.name, "result_finalize", { run_id: runId, outcome: "failed", result_digest: null, stored_at: r.clock.now() }, { stop_generation: 0, run_generation: 1 }));
  expect(r.transport.of("receipt_cleaned")).toHaveLength(1);
  expect(r.store.run(runId)!.state).toBe("finalized");
  r.clock.advance(168 * HOURS);
  await r.worker.eraseBodies();
  expect([originals(r), r.store.unacked().filter((entry) => entry.action === "report_result")]).toEqual([[], []]);
});

test("프로필에서 묶음을 끄고 다시 떠도 전에 맡은 묶음의 결과를 바이트 없이 보내지 않는다", async () => {
  const first = await author();
  await finished(first);
  const again = await author({ dir: first.dir, clock: first.clock, carries: false });
  expect(arrivals(again.transport)).toEqual([]);
  expect(originals(again)).toHaveLength(1);
});

test("앞서 실은 것이 아직 나가지 않았으면 같은 묶음을 그 위에 쌓지 않고, 비면 다음 박자에 보낸다", async () => {
  const r = await author();
  await finished(r);
  let unsent = 32_769;
  r.transport.unsent = () => unsent;
  for (let i = 0; i < 3; i++) {
    r.clock.advance(60_000);
    r.worker.tick();
  }
  expect(arrivals(r.transport)).toHaveLength(1);
  unsent = 32_768;
  r.worker.tick();
  expect(arrivals(r.transport)).toHaveLength(2);
});

test("묶음이 없는 작성 보고는 영수증과 같은 10초 간격으로 다시 간다", async () => {
  const r = await author({ artifact: undefined });
  await finished(r);
  r.clock.advance(10_000);
  r.worker.tick();
  expect(arrivals(r.transport)).toEqual([null, null]);
});

test("저장 장애가 168시간 이어졌다가 풀려 보고가 본문 없이 적히면, 보류한 송신이 있어도 원본까지 지운다", async () => {
  const disk = scriptedIo();
  const heal = disk.fail(outboxWrite("report_result"));
  const r = await author({ io: disk.io });
  await start(r);
  await r.worker.idle();
  r.clock.advance(168 * HOURS);
  r.worker.tick();
  heal();
  expect(await r.worker.flush()).toBe(true);
  expect(originals(r)).toHaveLength(1);
  r.worker.tick();
  await until(() => originals(r).length === 0);
});

// dir을 디스크에 내리는 것만 실패시키고, 되돌리는 함수를 준다. 다른 파일과 폴더는 그대로 내려간다.
// 폴더의 권한을 빼서 흉내 내지 않는다: 이미지의 test 단계는 root로 돌아 권한이 막지 못한다.
async function failSync(dir: string): Promise<() => void> {
  const probe = await open(dir, "r");
  const proto = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const sync = proto.sync;
  const spy = spyOn(proto, "sync").mockImplementation(async function (this: FileHandle) {
    if (readlinkSync(`/proc/self/fd/${this.fd}`) === dir) throw Object.assign(new Error("disk"), { code: "EIO" });
    return sync.call(this);
  });
  return () => spy.mockRestore();
}

test("원본 폴더를 처음 만들 때 그 이름을 저장소에 내리지 못하면 맡지 않고, 내려질 때까지 다시 한다", async () => {
  const dir = realpathSync(scratch());
  const spool = createArtifactSpool(dir);
  const heal = await failSync(dir);
  try {
    for (const id of ["a", "b"]) await expect(spool.put(id, body(3))).rejects.toThrow("disk");
  } finally {
    heal();
  }
  await spool.put("c", body(3));
  expect(spool.read("c")).toEqual(body(3));
});

test("묶음이 없는 결과의 종료 시각은 결과를 검사하기 전에 읽는다", async () => {
  class Ticking extends Clock {
    ticking = false;
    override now = () => (this.ticking ? ++this.t : this.t);
  }
  const clock = new Ticking();
  const r = await rig({ clock });
  const survivors = r.cleanup.survivors.bind(r.cleanup);
  r.cleanup.survivors = async () => {
    const left = await survivors();
    clock.ticking = true;
    return left;
  };
  await start(r);
  await r.worker.idle();
  expect(r.transport.of("receipt_stopped")[0]!.body.stopped_at).toBe(T0 + 1);
});

test("쓰다 끊긴 임시 파일과 보고가 없는 원본은 정리가 지우고, 지우지 못하면 다음 박자가 다시 한다", async () => {
  const r = await author();
  const { id } = await finished(r);
  const at = join(r.dir, "artifacts");
  const orphan = "77777777-7777-4777-8777-777777777777";
  const leftovers = [orphan, `${orphan}.abc.tmp`].map((name) => join(at, name));
  // 그 이름에 폴더가 있으면 파일을 지우는 호출이 root에서도 실패한다.
  for (const path of leftovers) mkdirSync(path);
  await r.worker.pruneArtifacts();
  expect(originals(r)).toHaveLength(3);
  for (const path of leftovers) {
    rmdirSync(path);
    writeFileSync(path, "x");
  }
  r.worker.tick();
  await until(() => originals(r).length === 1);
  expect(originals(r)).toEqual([id]);
});

test("조각을 싣지 못하는 연결은 닫고, 바이트 없는 결과를 그 연결에 싣지 않는다", async () => {
  const r = await author();
  await finished(r);
  const transport = new FakeTransport();
  transport.sendValue = () => {
    throw new Error("backlog");
  };
  r.connection = r.link.open(transport);
  await r.connection.receive(syncReply(r, 0));
  expect(transport.closed).toBe(true);
  expect(transport.of("report_result")).toEqual([]);
});

test("프로필: 작성 역할만 결과 묶음을 켤 수 있고, 켰는데 원본 자리가 없으면 실행기를 만들지 않는다", async () => {
  const raw = { ...fakeProfile("complete", "/tmp", {}, "code_author"), artifact: "bytes" };
  expect(parseProfile(JSON.stringify(raw)).artifact).toBe("bytes");
  expect(() => parseProfile(JSON.stringify({ ...raw, role: "diagnosis" }))).toThrow("profile_artifact");
  expect(() => parseProfile(JSON.stringify({ ...raw, artifact: true }))).toThrow("profile_artifact");
  expect(() => fixProfile({ ...fakeProfile("complete", "/tmp"), artifact: "bytes" })).toThrow("artifact_invalid");
  const r = await author();
  const options = (r.worker as unknown as { options: ConstructorParameters<typeof WorkerExecutor>[0] }).options;
  expect(() => new WorkerExecutor({ ...options, artifacts: undefined })).toThrow("artifact_spool_missing");
});
