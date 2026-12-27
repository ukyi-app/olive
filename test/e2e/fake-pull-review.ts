// 공개 PR 리뷰의 부탁을 실제 역할의 차례(runRole)에 넣는다. 가짜는 GitHub에서 받기, 모델, 이 컨테이너의 사정(메모리 폴더, 남은 프로세스)뿐이다. 묶음 파일을 열면 던진다.
import { join } from "node:path";
import { attemptOf } from "../../src/reviewer/codex.ts";
import { runRole, type Steps, STEPS } from "../../src/reviewer/run.ts";
import { fakeToken } from "../reviewer/codex-support.ts";
import { answerOf, finding } from "../reviewer/role-support.ts";
import { encode } from "../reviewer/support.ts";
import { archiveOf, SIDES } from "./pull-sides.ts";

const steps = {
  ...STEPS,
  isMemory: () => true,
  leftover: async () => 0,
  open: () => {
    throw new Error("PR 리뷰가 묶음을 열었다");
  },
  download: async ({ commit }: { commit: string }) => {
    const side = Object.values(SIDES).find((one) => one.commit === commit);
    if (side === undefined) throw new Error("모르는 커밋");
    return { ok: true, bytes: archiveOf(side) };
  },
  // 자료에 적힌 변경의 이름을 옮겨 적는 리뷰어다.
  review: async ({ material }: { material: Uint8Array }) => {
    const digest = /^bundle_digest: (.*)$/m.exec(Buffer.from(material).toString("utf8"))![1]!;
    const end = { kind: "finished", answer: encode(answerOf(digest, "changes_requested", [finding()])) } as const;
    return { end, attempt: attemptOf(end), reviewer: { tool: "codex", version: "0.0.0", model: "model" } };
  },
} as unknown as Steps;

export const pullReview = (input: Uint8Array, folder: string) =>
  runRole({ input, bundleFile: "/absent/bundle", codexBin: "/absent/bin", stateDir: join(folder, "review-state"), auth: { method: "subscription", token: fakeToken() }, relayUrl: "http://203.0.113.7:8080", proxy: "http://127.0.0.1:1", signal: new AbortController().signal }, steps);
