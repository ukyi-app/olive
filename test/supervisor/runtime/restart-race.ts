// 감독 재시작과 실행기 재접속이 겹치는 사건 순서를 조립(boot.ts)에 넣는 세계. 실제 연결 표(Connections)에 서명한 맞춤 요청·인사·영수증을
// 넣고, 판단의 출력을 조립의 deliver에 넘긴다(실제 서버의 차례와 같다). 바탕은 boot-world.ts(실제 임시 장부, 손으로 돌리는 시계)다.
// 현관의 이웃 행은 open()을 부를 때 답한다: 그 전까지 복원 2단계는 판·점유를 읽지 못하고 기다린다.
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { type RunStatus, sealEnvelope } from "../../../src/contract/v1/index.ts";
import type { SupervisorTiming } from "../../../src/supervisor/runtime/boot.ts";
import { Connections, type Event } from "../../../src/supervisor/transport/connections.ts";
import { EXECUTOR, executorKey, FILES, FRONT_ROWS, registryDoc, world } from "./boot-world.ts";

export { EXECUTOR };

const PEER = { kind: "executor", target: "reader", namespace: "olive-reader", uri: "spiffe://olive.internal/ns/olive-reader/executor/reader" } as const;

// 장부에 없는 실행. 시험이 고른 ID다.
export const GHOST: RunStatus = { run_id: "cba41caf-f9a6-4d38-b1e7-5953b22896a0", state: "cleanup_pending", run_generation: 1, last_receipt_id: null };

// 실행기 who(등록표의 instance 번호)의 주체 이름.
export const executorOf = (who: number) => `executor/diagnosis/${who}/store-a`;

export type Race = ReturnType<typeof arrange>;

// 등록표의 활성 실행기 executors개(instance 0, 1 차례)와 실제 연결 표.
export function arrange(executors: number, timing: SupervisorTiming) {
  const w = world({ settings: { timing } });
  const keys = Array.from({ length: executors }, () => executorKey());
  w.files.set(FILES.registry, async () => registryDoc(keys.map((key) => ({ publicKeyRaw: key.raw }))));
  let table = Connections.start();
  w.fake.server.table = () => table;
  (w.fake.server as unknown as { recognized: (who: string) => number | null }).recognized = (who) =>
    table.candidates(w.fake.options!.restorer()).find((candidate) => table.get(candidate.connection)?.sync?.principal === who)?.connection ?? null;
  const gate = Promise.withResolvers<typeof FRONT_ROWS>();
  const front: number[] = [];
  const started = w.time.monoNow();
  const at = () => w.time.monoNow() - started;
  w.front.peers = () => {
    front.push(at());
    return gate.promise;
  };
  const options = () => w.fake.options!;
  const ctx = () => ({ now: options().clock(), stop: options().restorer(), registry: options().registry });
  // delivered: 점유·전달 출력을 deliver에 넘기기 직전에 부른다(사건의 차례를 적는 시험용).
  const trace = { delivered: null as (() => void) | null };
  const step = (event: Event) => {
    const stepped = table.step(event, ctx(), options().reply);
    table = stepped.table;
    for (const out of stepped.outputs) {
      if (out.kind === "close") throw new Error(`연결이 거절됨: ${JSON.stringify(out)}`);
      if (out.kind === "occupancy" || out.kind === "forward") trace.delivered?.();
      if (out.kind !== "send_reply") options().deliver(out);
    }
    return stepped.outputs;
  };
  const say = async (connection: number, who: number, action: "stop_sync_request" | "hello" | "receipt_stopped" | "receipt_cleaned", body: unknown, generation = 0) => {
    const envelope = sealEnvelope(
      { sender: executorOf(who), recipient: "supervisor", action, request_id: randomUUID(), stop_generation: 0, run_generation: generation, issued_at: options().clock(), nonce: randomBytes(16).toString("hex"), body } as never,
      keys[who]!.privateKey,
    );
    const checked = await table.check(connection, envelope, { ...ctx(), runGeneration: options().runGeneration, nonces: options().nonces });
    return step({ kind: "envelope", checked });
  };
  // 새 연결에서 맞춤 요청 → 답을 실음. 인사는 아직 보내지 않는다.
  const begin = async (who: number) => {
    const opened = table.open(PEER, options().clock());
    table = opened.table;
    expect((await say(opened.id, who, "stop_sync_request", { challenge: randomBytes(16).toString("hex") })).map((out) => out.kind)).toEqual(["send_reply"]);
    step({ kind: "reply_sent", connection: opened.id, at: options().clock() });
    return opened.id;
  };
  const hello = (runs: RunStatus[]) => ({ profile_revision: "profile-1", policy_revision: "policy-1", runs, unacked_ids: [] });
  return {
    w,
    front,
    say,
    trace,
    at,
    begin,
    hello,
    open: () => gate.resolve(FRONT_ROWS),
    // 맞춤 → 인사. 인사의 출력은 occupancy(full)와 candidate다.
    greet: async (who: number, runs: RunStatus[]) => {
      const connection = await begin(who);
      expect((await say(connection, who, "hello", hello(runs))).map((out) => out.kind)).toEqual(["occupancy", "candidate"]);
      return connection;
    },
    close: (connection: number) => void step({ kind: "closed", connection }),
    judged: (n: number) => w.events.find((e) => e.event === "restore_step" && e.fields.step === n)?.fields,
  };
}

// 끝 차례가 장부를 닫은 뒤 비활성 줄까지 전부 읽는다(slotHolds는 holds_slot = 1만 낸다).
export function holdRows(path: string): { executor_id: string; run_id: string; run_generation: number; holds_slot: number; why: string }[] {
  const db = new Database(path, { readonly: true });
  try {
    return db.query("SELECT executor_id, run_id, run_generation, holds_slot, why FROM slot_holds ORDER BY observation").all() as never;
  } finally {
    db.close();
  }
}
