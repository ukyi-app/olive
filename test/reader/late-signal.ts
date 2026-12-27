// run.test.ts가 띄우는 프로그램. 마지막 응답을 푸는 동안(다른 일이 돌지 못하는 동안) 온 종료 신호를 만든다: 수집을 흉내 내는 동안 이벤트 루프를 붙잡고 있어
// 신호의 처리기가 돌지 못한다. 처리기는 진입점(src/main/reader.ts)과 같다. 모델을 부른 수와 결과의 까닭을 낸다.
import { runRole } from "../../src/reader/run.ts";
import { batch, requestOf } from "./role-support.ts";

const stop = new AbortController();
process.on("SIGTERM", () => stop.abort());
let reads = 0;
const result = await runRole(
  { input: requestOf(), claudeBin: "/absent", stateDir: "/absent", auth: { method: "subscription", token: "placeholder" }, relayUrl: "http://203.0.113.7:8080", proxy: "http://203.0.113.9:3128", signal: stop.signal },
  {
    collect: async () => {
      await Bun.sleep(0);
      await Bun.write(Bun.stdout, "ready\n");
      const until = performance.now() + 700;
      while (performance.now() < until);
      return { ok: true, batch, bytes: new Uint8Array(), omitted: [], requests: 1 };
    },
    read: async () => {
      reads += 1;
      return { kind: "stopped", reason: "cancelled", resetsAt: null };
    },
  },
);
console.log(JSON.stringify({ reads, stage: result.items[0]?.text }));
process.exit(0);
