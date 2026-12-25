// 막은 호출을 쓰면 죽는 필터를 거는 대리. 판을 올렸을 때 실제 역할 프로그램이 막은 호출을 쓰는지 재는 데만 쓴다(README "판을 올리면 필터를 다시 잰다").
// 필터 말고는 제품 진입점(src/main/role-agent.ts)과 같은 조립이다. 이미지에는 들어가지 않는다.
import { productionParts } from "../../src/agent/agent.ts";
import { makeNonDumpable } from "../../src/agent/dumpable.ts";
import { seal } from "../../src/agent/seal.ts";
import { connectUnix, runRoleAgent } from "../../src/main/role-agent.ts";

await runRoleAgent({
  socketPath: process.env.OLIVE_AGENT_SOCKET!,
  runtime: {
    now: Date.now,
    setTimer: (ms, fire) => {
      const handle = setTimeout(fire, ms);
      return () => clearTimeout(handle);
    },
    exit: (code) => process.exit(code),
  },
  parts: { ...productionParts(), harden: () => makeNonDumpable() && seal("kill") },
  connect: connectUnix,
  connectWaitMs: 60_000,
  retryMs: 500,
  monoNow: () => performance.now(),
});
