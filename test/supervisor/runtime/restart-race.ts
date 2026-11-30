// 감독 재시작과 실행기 재접속이 겹치는 사건 순서를 조립(boot.ts)에 넣는 세계. 실제 연결 표(Connections)에 서명한 맞춤 요청·인사를
// 넣고, 판단의 출력을 조립의 deliver에 넘긴다(실제 서버의 차례와 같다). 바탕은 boot-world.ts(실제 임시 장부, 손으로 돌리는 시계)다.
// 현관의 이웃 행은 open()을 부를 때 답한다: 그 전까지 복원 2단계는 판·점유를 읽지 못하고 기다린다.
import { expect } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { type RunStatus, sealEnvelope } from "../../../src/contract/v1/index.ts";
import type { SupervisorTiming } from "../../../src/supervisor/runtime/boot.ts";
import { Connections, type Event } from "../../../src/supervisor/transport/connections.ts";
import { executorKey, FILES, FRONT_ROWS, registryDoc, world } from "./boot-world.ts";

const PEER = { kind: "executor", target: "reader", namespace: "olive-reader", uri: "spiffe://olive.internal/ns/olive-reader/executor/reader" } as const;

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
  w.front.peers = () => gate.promise;
  const options = () => w.fake.options!;
  const ctx = () => ({ now: options().clock(), stop: options().restorer(), registry: options().registry });
  const step = (event: Event) => {
    const stepped = table.step(event, ctx(), options().reply);
    table = stepped.table;
    for (const out of stepped.outputs) {
      if (out.kind === "close") throw new Error(`연결이 거절됨: ${JSON.stringify(out)}`);
      if (out.kind !== "send_reply") options().deliver(out);
    }
    return stepped.outputs;
  };
  const say = async (connection: number, who: number, action: "stop_sync_request" | "hello", body: unknown) => {
    const envelope = sealEnvelope(
      { sender: executorOf(who), recipient: "supervisor", action, request_id: randomUUID(), stop_generation: 0, run_generation: 0, issued_at: options().clock(), nonce: randomBytes(16).toString("hex"), body } as never,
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
    open: () => gate.resolve(FRONT_ROWS),
    // 그 연결이 끊겼다(서버가 연결 표에 넘기는 닫힘 사건). 줄에 선 그 연결의 답은 남는다.
    disconnect: (connection: number) => step({ kind: "closed", connection }),
    // 맞춤 → 인사(occupancy full). 인사의 출력은 occupancy와 candidate다.
    greet: async (who: number, runs: RunStatus[]) => {
      const connection = await begin(who);
      expect((await say(connection, who, "hello", hello(runs))).map((out) => out.kind)).toEqual(["occupancy", "candidate"]);
      return connection;
    },
    judged: (n: number) => w.events.find((e) => e.event === "restore_step" && e.fields.step === n)?.fields,
  };
}
