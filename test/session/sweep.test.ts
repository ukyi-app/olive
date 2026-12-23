// 앞 세대의 세션 폴더 지우기(src/session/sweep.ts)와 그 조립(src/session/runtime.ts, 본체 포트의 sweep)을 실제 폴더로 본다.
// 기대값의 근거: 설계 4.2·D-264(새 세대가 앞 세대의 폴더를 지운다, CronJob 없음), 작업 계약 3(뿌리 밖·심볼릭 링크 거절, 지금 세대의 폴더는
// 지우지 않음), 작업 계약 4(기동 실패는 세션 전용 종료 코드, SESSION_EXIT.session_dir), relay-layout.ts의 RUN_NAME(실행 폴더 이름).
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GENERATION_TARGET } from "../../src/main/agent-install.ts";
import { createBodyProcessPort } from "../../src/session/body-port.ts";
import { sessionSettingsFromEnv } from "../../src/session/config.ts";
import { markerDigest, settleGeneration } from "../../src/session/generation.ts";
import { type SessionDeps, SESSION_EXIT, type SessionStartStep, startSessionExecutor } from "../../src/session/runtime.ts";
import type { BodyPort } from "../../src/session/start.ts";
import { SessionStore } from "../../src/session/store.ts";
import { type SweepResult, sweepRuns } from "../../src/session/sweep.ts";
import { POD_UID, scratch, sha256, supervisorKeys } from "../executor/support.ts";
import { SUPERVISOR_DNS, SUPERVISOR_URI } from "../transport/certs.ts";

const runName = () => randomBytes(16).toString("hex");

// 실행 폴더 하나(안에 파일과, 뿌리 밖 폴더를 가리키는 링크).
function runFolder(root: string, outside: string) {
  const name = runName();
  mkdirSync(join(root, name, "home"), { recursive: true });
  writeFileSync(join(root, name, "home", "note"), "x");
  symlinkSync(outside, join(root, name, "home", "out"));
  return name;
}

function roots() {
  const base = scratch("olive-sweep-");
  const outside = join(base, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep"), "outside");
  const sessions = join(base, "sessions");
  const relay = join(base, "relay");
  mkdirSync(sessions);
  mkdirSync(relay);
  return { base, outside, sessions, relay };
}

test("폴더 지우기: 두 뿌리 아래 실행 이름의 실제 폴더만 지우고, 다른 이름은 두며, 폴더 안의 링크는 따라가지 않는다", async () => {
  const r = roots();
  const names = [runFolder(r.sessions, r.outside), runFolder(r.sessions, r.outside), runFolder(r.relay, r.outside)];
  mkdirSync(join(r.sessions, "lost+found"));
  writeFileSync(join(r.relay, "README"), "x");
  expect(await sweepRuns([r.sessions, r.relay])).toEqual({ ok: true, removed: 3, kept: 2 });
  expect(readdirSync(r.sessions)).toEqual(["lost+found"]);
  expect(readdirSync(r.relay)).toEqual(["README"]);
  for (const name of names) expect(existsSync(join(r.sessions, name)) || existsSync(join(r.relay, name))).toBe(false);
  expect(readFileSync(join(r.outside, "keep"), "utf8")).toBe("outside");
});

test("폴더 지우기: 실행 이름의 항목이 링크면 따라가지도 지우지도 않고 symlink로 멈춘다. 링크가 가리킨 뿌리 밖 폴더는 그대로다", async () => {
  const r = roots();
  const link = runName();
  symlinkSync(r.outside, join(r.sessions, link));
  const result = await sweepRuns([r.sessions, r.relay]);
  expect(result).toEqual({ ok: false, reason: "symlink", root: r.sessions });
  expect(readFileSync(join(r.outside, "keep"), "utf8")).toBe("outside");
  expect(readdirSync(r.sessions)).toEqual([link]);
});

test("폴더 지우기: 뿌리가 링크·파일·상대 경로면 root_not_directory, 실행 이름의 파일은 not_directory, 없는 뿌리는 지울 것이 없다", async () => {
  const r = roots();
  const rootLink = join(r.base, "link-root");
  symlinkSync(r.sessions, rootLink);
  const inside = runFolder(r.sessions, r.outside);
  expect(await sweepRuns([rootLink])).toEqual({ ok: false, reason: "root_not_directory", root: rootLink });
  expect(existsSync(join(r.sessions, inside))).toBe(true);
  const file = join(r.base, "file-root");
  writeFileSync(file, "x");
  expect(await sweepRuns([file])).toEqual({ ok: false, reason: "root_not_directory", root: file });
  expect(await sweepRuns(["relative/root"])).toEqual({ ok: false, reason: "root_not_directory", root: "relative/root" });
  const plain = runName();
  writeFileSync(join(r.relay, plain), "x");
  expect(await sweepRuns([r.relay])).toEqual({ ok: false, reason: "not_directory", root: r.relay });
  expect(existsSync(join(r.relay, plain))).toBe(true);
  expect(await sweepRuns([join(r.base, "missing")])).toEqual({ ok: true, removed: 0, kept: 0 });
});

// 조립을 감독에 붙기 직전(TLS 단계)에 멈춰 기동 차례와 종료 코드를 본다.
async function bootUntilTls(options: { readonly accepted: boolean; readonly bodyPort: BodyPort }) {
  const dir = scratch("olive-sweep-store-");
  const marker = sha256(randomUUID());
  const store = await SessionStore.open(dir);
  await settleGeneration(store, { marker: sha256(randomUUID()), podUid: POD_UID, now: Date.now() });
  await settleGeneration(store, { marker, podUid: POD_UID, now: Date.now() });
  await store.ack(store.unacked().map((event) => event.id));
  if (options.accepted) {
    // 제어만 다시 뜬 세대: 이 세대에 접수(그리고 시작)한 실행이 있다.
    const runId = randomUUID();
    const receiptId = randomUUID();
    const startedId = randomUUID();
    expect(
      await store.commit((doc) => ({
        doc: {
          ...doc,
          runs: [
            ...doc.runs,
            {
              run_id: runId,
              run_generation: 4,
              stops: [],
              takeover_receipt_id: null,
              start: { request_id: randomUUID(), digest: sha256("b"), marker_digest: markerDigest(marker), credential_digest: sha256("c"), receipt_id: receiptId, started_receipt_id: startedId, broken_report_id: null },
            },
          ],
        },
        events: [
          { id: receiptId, action: "receipt_accepted", run_id: runId, run_generation: 4, body: { receipt_id: receiptId, run_id: runId, instruction_request_id: randomUUID(), instruction: "session_start" } },
          { id: startedId, action: "receipt_started", run_id: runId, run_generation: 4, body: { receipt_id: startedId, run_id: runId, instruction_request_id: randomUUID(), started_at: Date.now() } },
        ],
      })),
    ).toBe(true);
  }
  const signing = generateKeyPairSync("ed25519");
  const files = new Map<string, string>([
    ["/olive/signing.pem", String(signing.privateKey.export({ type: "pkcs8", format: "pem" }))],
    ["/olive/trust/supervisor-signing.pub", String(supervisorKeys.publicKey.export({ type: "spki", format: "pem" }))],
    ["/olive/tls/tls.crt", "cert"],
    ["/olive/tls/tls.key", "key"],
    ["/olive/trust/ca-bundle.pem", "ca"],
    [GENERATION_TARGET, marker],
  ]);
  const parsed = sessionSettingsFromEnv({
    OLIVE_INSTANCE: "session",
    OLIVE_POLICY_REVISION: "policy-r1",
    OLIVE_PROFILE_REVISION: "session-profile-r1",
    OLIVE_SUPERVISOR_ADDR: "127.0.0.1:1",
    OLIVE_SUPERVISOR_SERVER_NAME: SUPERVISOR_DNS,
    OLIVE_SUPERVISOR_URI: SUPERVISOR_URI,
    OLIVE_STORE_DIR: dir,
    OLIVE_TLS_DIR: "/olive/tls",
    OLIVE_TRUST_DIR: "/olive/trust",
    OLIVE_SIGNING_KEY_FILE: "/olive/signing.pem",
    OLIVE_POD_UID: POD_UID,
  });
  if (!parsed.ok) throw new Error(parsed.name);
  const steps: SessionStartStep[] = [];
  const logs: string[] = [];
  const deps: SessionDeps = {
    readText: async (path) => {
      const text = files.get(path);
      if (text === undefined) throw new Error("ENOENT");
      return text;
    },
    openStore: (at, now) => SessionStore.open(at, { now }),
    createTlsClient: () => {
      throw new Error("tls_stop_here");
    },
    wallNow: Date.now,
    monoNow: () => performance.now(),
    setTimer: () => () => {},
    random: () => 0,
    log: (line) => logs.push(line),
    onStep: (step) => steps.push(step),
    bodyPort: options.bodyPort,
  };
  return { result: await startSessionExecutor(parsed.settings, deps), steps, logs };
}

const realPort = (r: ReturnType<typeof roots>) =>
  createBodyProcessPort({ hcBin: "/nonexistent/hc", sessionDir: r.sessions, relayDir: r.relay, bodyUid: 10002, pollMs: 50, graceMs: 5_000, setTimer: () => () => {}, log: () => {} });

test("조립: 지금 세대에 접수한 실행이 없으면 감독에 붙기 전에 두 뿌리의 앞 세대 실행 폴더를 지운다", async () => {
  const r = roots();
  runFolder(r.sessions, r.outside);
  runFolder(r.relay, r.outside);
  const booted = await bootUntilTls({ accepted: false, bodyPort: realPort(r) });
  expect(booted.result).toMatchObject({ ok: false, step: "tls", code: SESSION_EXIT.supervisor_setup });
  expect(booted.steps).toEqual(["material", "store", "generation", "sweep", "peer", "link", "tls"]);
  expect(readdirSync(r.sessions)).toEqual([]);
  expect(readdirSync(r.relay)).toEqual([]);
  expect(booted.logs).toContain("앞 세대의 실행 폴더 2개를 지웠다(실행 이름이 아닌 항목 0개는 두었다)");
});

test("조립: 지금 세대에 접수한 실행이 있으면(제어만 다시 뜸) 지금 세대의 폴더를 지우지 않는다", async () => {
  const r = roots();
  const current = runFolder(r.sessions, r.outside);
  const currentRelay = runFolder(r.relay, r.outside);
  const booted = await bootUntilTls({ accepted: true, bodyPort: realPort(r) });
  expect(booted.result).toMatchObject({ ok: false, step: "tls" });
  expect(booted.steps).not.toContain("sweep");
  expect(readdirSync(r.sessions)).toEqual([current]);
  expect(readdirSync(r.relay)).toEqual([currentRelay]);
});

test("조립: 지우지 못하면 감독에 붙기 전에 session_dir(72)로 끝난다. 던지는 포트도 같다", async () => {
  const r = roots();
  symlinkSync(r.outside, join(r.sessions, runName()));
  const refused = await bootUntilTls({ accepted: false, bodyPort: realPort(r) });
  expect(refused.result).toEqual({ ok: false, step: "sweep", code: SESSION_EXIT.session_dir, reason: "sweep_symlink" });
  expect(refused.steps).toEqual(["material", "store", "generation", "sweep"]);
  expect(readFileSync(join(r.outside, "keep"), "utf8")).toBe("outside");

  const throwing: BodyPort = {
    launch: async () => ({ kind: "failed", reason: "aborted" }),
    sweep: (): Promise<SweepResult> => Promise.reject(new Error("EIO")),
  };
  expect((await bootUntilTls({ accepted: false, bodyPort: throwing })).result).toEqual({ ok: false, step: "sweep", code: SESSION_EXIT.session_dir, reason: "sweep_remove_failed" });
});
