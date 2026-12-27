import { expect, test } from "bun:test";
import { ACTION_SPECS } from "../../src/contract/v1/actions.ts";
import { ACTIONS } from "../../src/contract/v1/header.ts";
import { INSTRUCTIONS, parseTaskStart } from "../../src/contract/v1/instruction.ts";
import { REVIEW_BUNDLE_MAX_BYTES } from "../../src/contract/v1/limits.ts";
import { ROLES } from "../../src/contract/v1/role.ts";
import { FORBIDDEN_FIELD_NAMES } from "../../src/contract/v1/schema.ts";
import { ARTIFACT_MAX_BYTES } from "../../src/transport/artifact.ts";
import { buildCases, freshKeys, ISSUED } from "./cases.ts";
import { verifyCase, withBody } from "./support.ts";

const keys = freshKeys();
const cases = buildCases(keys);

test("instruction: 지시(감독 → 실행기)는 여섯뿐이다", () => {
  expect([...INSTRUCTIONS]).toEqual(["session_start", "session_stop", "task_start", "task_cancel", "run_renew", "result_finalize"]);
  const fromSupervisorWithEffect = ACTIONS.filter((a) => ACTION_SPECS[a].from.includes("supervisor") && ACTION_SPECS[a].class !== "transport");
  expect(fromSupervisorWithEffect.sort()).toEqual([...INSTRUCTIONS].sort());
  for (const action of INSTRUCTIONS) expect(ACTION_SPECS[action]).toMatchObject({ class: "instruction", from: ["supervisor"] });
  // 감독이 내는 전송 메시지는 읽기(status_query), 받음 확인(ack), 정지 세대 맞춤의 답(stop_sync_reply)뿐이다.
  // 실행을 열거나 지목하지 않고 자격을 싣지 않는다.
  const transport = ACTIONS.filter((a) => ACTION_SPECS[a].from.includes("supervisor") && ACTION_SPECS[a].class === "transport");
  expect(transport.sort()).toEqual(["ack", "status_query", "stop_sync_reply"]);
  for (const action of transport) expect(ACTION_SPECS[action]).toMatchObject({ opensRun: false, runField: null });
});

test("instruction: 여섯 밖의 종류는 거절한다", async () => {
  const base = cases.find((c) => c.name === "reject/unknown-action")!;
  expect(await verifyCase(base)).toEqual({ ok: false, reason: "unknown_action" });
  for (const action of ["task_restart", "exec", "run_command", "Task_Start", ""]) {
    const c = structuredClone(base);
    c.message.header.action = action as never;
    expect(await verifyCase(c), action).toEqual({ ok: false, reason: "unknown_action" });
  }
});

test("instruction: 명령·이미지·볼륨·argv·환경 칸이 있으면 어느 깊이든 거절한다(완료 조건 4)", async () => {
  for (const name of ["session-start", "task-start", "task-cancel", "run-renew", "result-finalize", "session-stop"]) {
    for (const field of FORBIDDEN_FIELD_NAMES) {
      const top = withBody(cases, keys, name, (b) => {
        b[field] = "x";
      });
      expect(await verifyCase(top), `${name}.${field}`).toEqual({ ok: false, reason: "forbidden_field" });
    }
    for (const field of ["Command", "IMAGE", "env-vars", "host_path", "entry_point"]) {
      const spelled = withBody(cases, keys, name, (b) => {
        b[field] = "x";
      });
      expect(await verifyCase(spelled), `${name}.${field}`).toEqual({ ok: false, reason: "forbidden_field" });
    }
  }
  const nested = withBody(cases, keys, "task-start", (b) => {
    (b.credential as Record<string, unknown>).env = { TOKEN: "x" };
  });
  expect(await verifyCase(nested)).toEqual({ ok: false, reason: "forbidden_field" });
});

test("instruction: 모르는 칸과 빠진 칸은 거절한다", async () => {
  for (const name of ["session-start", "session-stop", "task-start", "task-cancel", "run-renew", "result-finalize"]) {
    expect(await verifyCase(withBody(cases, keys, name, (b) => void (b.priority = 1))), name).toEqual({ ok: false, reason: "unknown_field" });
    expect(await verifyCase(withBody(cases, keys, name, (b) => void delete b.run_id)), name).toEqual({ ok: false, reason: "body_malformed" });
  }
});

test("instruction: 작업 시작의 역할은 실행기의 고정 역할과 같아야 한다", async () => {
  for (const role of ROLES) {
    const result = await verifyCase(withBody(cases, keys, "task-start", (b) => {
      b.role = role;
      if (role === "pr_review") b.bundle = { digest: "d".repeat(64), length: 1 };
    }));
    expect(result.ok ? "ok" : result.reason, role).toBe(role === "diagnosis" ? "ok" : "role_mismatch");
  }
  expect(await verifyCase(withBody(cases, keys, "task-start", (b) => void (b.role = "session")))).toEqual({ ok: false, reason: "body_malformed" });
});

test("instruction: 변경 묶음의 지문과 길이는 pr_review의 시작에 반드시 있고, 다른 역할의 시작에는 모르는 칸이다", async () => {
  const digest = "d".repeat(64);
  const start = cases.find((c) => c.name === "accept/task-start")!.message.body as Record<string, unknown>;
  const ctx = { recipient: { kind: "worker_executor", role: "pr_review" }, header: { issued_at: ISSUED } } as unknown as Parameters<typeof parseTaskStart>[2];
  for (const length of [1, 1_048_576]) expect(parseTaskStart({ ...start, role: "pr_review", bundle: { digest, length } }, "body", ctx).bundle).toEqual({ digest, length });
  // 표본의 받는 쪽은 진단 실행기다. 꼴이 맞는 리뷰 시작은 역할에서, 꼴이 틀린 것은 그 앞에서 거절된다.
  const reason = async (role: string, bundle?: unknown) => {
    const result = await verifyCase(withBody(cases, keys, "task-start", (b) => void Object.assign(b, { role }, bundle === undefined ? {} : { bundle })));
    return result.ok ? "ok" : result.reason;
  };
  expect(await reason("pr_review", { digest, length: 1 })).toBe("role_mismatch");
  for (const bad of [undefined, null, { digest }, { digest, length: 0 }, { digest, length: 1_048_577 }, { digest: "D".repeat(64), length: 1 }]) expect(await reason("pr_review", bad), JSON.stringify(bad)).toBe("body_malformed");
  expect(await reason("pr_review", { digest, length: 1, note: "x" })).toBe("unknown_field");
  for (const role of ROLES) if (role !== "pr_review") expect(await reason(role, { digest, length: 1 }), role).toBe("unknown_field");
  // 나르는 틀의 상한과 갈라지면 접수한 묶음을 받지 못하거나, 나를 수 있는 묶음을 접수하지 않는다.
  expect(REVIEW_BUNDLE_MAX_BYTES).toBe(ARTIFACT_MAX_BYTES);
});

test("instruction: 공개 PR 리뷰의 시작은 묶음 대신 subject를 싣는다. 리뷰의 시작에는 둘 가운데 정확히 하나가 있고, 다른 역할의 시작에는 모르는 칸이다", async () => {
  const start = cases.find((c) => c.name === "accept/task-start")!.message.body as Record<string, unknown>;
  const ctx = { recipient: { kind: "worker_executor", role: "pr_review" }, header: { issued_at: ISSUED } } as unknown as Parameters<typeof parseTaskStart>[2];
  const bundle = { digest: "d".repeat(64), length: 1 };
  const parsed = parseTaskStart({ ...start, role: "pr_review", subject: "pull_request" }, "body", ctx);
  expect([parsed.subject, Object.hasOwn(parsed, "bundle")]).toEqual(["pull_request", false]);
  // 칸을 안 쓰는 시작의 본문에는 빈 칸도 남지 않는다: 남으면 모든 시작의 digest가 바뀐다.
  expect(Object.keys(parseTaskStart(start, "body", { ...ctx, recipient: { kind: "worker_executor", role: "diagnosis" } } as typeof ctx)).sort()).toEqual(Object.keys(start).sort());
  expect(Object.hasOwn(parseTaskStart({ ...start, role: "pr_review", bundle }, "body", ctx), "subject")).toBe(false);
  const reason = async (role: string, more: object) => {
    const result = await verifyCase(withBody(cases, keys, "task-start", (b) => void Object.assign(b, { role }, more)));
    return result.ok ? "ok" : result.reason;
  };
  expect(await reason("pr_review", { subject: "pull_request" })).toBe("role_mismatch");
  for (const bad of [null, "", "bundle", "pull_review", true, { kind: "pull_request" }]) expect(await reason("pr_review", { subject: bad }), JSON.stringify(bad)).toBe("body_malformed");
  expect([await reason("pr_review", {}), await reason("pr_review", { subject: "pull_request", bundle })]).toEqual(["body_malformed", "unknown_field"]);
  for (const role of ROLES) if (role !== "pr_review") expect(await reason(role, { subject: "pull_request" }), role).toBe("unknown_field");
});

test("instruction: 값의 범위(기한, 임대, 결과 digest, 사유)", async () => {
  const reason = async (name: string, change: (b: Record<string, unknown>) => void) => {
    const result = await verifyCase(withBody(cases, keys, name, change));
    return result.ok ? "ok" : result.reason;
  };
  expect(await reason("task-start", (b) => void (b.deadline_at = ISSUED))).toBe("body_malformed");
  expect(await reason("task-start", (b) => void (b.budget_tokens = 0))).toBe("body_malformed");
  expect(await reason("run-renew", (b) => void (b.lease_until = ISSUED + 30_001))).toBe("body_malformed");
  expect(await reason("run-renew", (b) => void (b.lease_until = ISSUED))).toBe("body_malformed");
  expect(await reason("result-finalize", (b) => void (b.result_digest = null))).toBe("body_malformed");
  expect(await reason("result-finalize", (b) => void Object.assign(b, { outcome: "failed", result_digest: null }))).toBe("ok");
  expect(await reason("result-finalize", (b) => void (b.outcome = "failed"))).toBe("body_malformed");
  expect(await reason("session-stop", (b) => void (b.reason = "because"))).toBe("body_malformed");
  expect(await reason("session-start", (b) => void (b.takeover_receipt_id = null))).toBe("ok");
  expect(await reason("session-start", (b) => void delete b.rule_check_id)).toBe("body_malformed");
  expect(await reason("session-start", (b) => void ((b.credential as Record<string, unknown>).value = "secret"))).toBe("unknown_field");
});
