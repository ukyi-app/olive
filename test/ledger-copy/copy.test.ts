// 장부 사본 내주기(D-266)의 끝에서 끝: 실제 임시 장부(쓰기가 도는 중), 실제 TLS(루프백), 사본 작업 쪽 받기·대조.
// 감독 쪽은 tls-server.ts의 사본 작업 갈래 + ledger-copy-socket.ts, 작업 쪽은 ledger-copy/job.ts와 진입점 프로세스다.
import { constants as sqliteOpen, Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import { type Ledger, SNAPSHOT_FAILURES, type SnapshotImageResult } from "../../src/ledger/index.ts";
import { SNAPSHOT_UNOPENED } from "../../src/ledger/snapshot.ts";
import { SNAPSHOT_FILE } from "../../src/ledger-copy/fetch.ts";
import { type JobDeps, type JobSettings, LEDGER_COPY_EXIT, runCopyJob } from "../../src/ledger-copy/job.ts";
import { COPY_REFUSALS, type CopyHeader, headerLine, LEDGER_COPY_MAX_BYTES, REQUEST_LINE } from "../../src/ledger-copy/wire.ts";
import { createLedgerCopyReceiver, type LedgerCopyNote } from "../../src/supervisor/transport/ledger-copy-socket.ts";
import { type CertifiedLedgerCopyConnection, type ServerRejectReason, startTlsServer, type TlsServer } from "../../src/supervisor/transport/tls-server.ts";
import { parseIdentityUri } from "../../src/transport/tls-policy.ts";
import { type Issued, makePki, SUPERVISOR_DNS, SUPERVISOR_URI } from "../transport/certs.ts";
import { digest, NOW, ready, open, tempPath, worker, WORKER_EXECUTOR } from "../ledger/helpers.ts";
import { root } from "../files.ts";
import { AGENT_EXIT } from "../../src/agent/agent.ts";
import { BODY_EXIT } from "../../src/body/exit.ts";
import { EXECUTOR_EXIT } from "../../src/executor/runtime.ts";
import { AGENT_INSTALL_EXIT } from "../../src/main/agent-install.ts";
import { LEDGER_INIT_EXIT } from "../../src/main/ledger-init.ts";
import { RESULT_DIR_INIT_EXIT } from "../../src/main/result-dir-init.ts";
import { ROLE_AGENT_EXIT } from "../../src/main/role-agent.ts";
import { SESSION_EXIT } from "../../src/session/runtime.ts";
import { SUPERVISOR_EXIT } from "../../src/supervisor/runtime/boot.ts";

const HOST = "127.0.0.1";
const COPY_NS = "olive-ledger-copy";
const COPY_URI = `spiffe://olive.internal/ns/${COPY_NS}/ledger-copy`;
const pki = makePki();
const supervisorLeaf = pki.supervisor();
const copyLeaf = pki.executor({ subject: "ledger-copy", uris: [COPY_URI] });
// 사본에 든 값이 작업의 기록에 새지 않는지 보는 표식(입력 digest로 장부에 넣는다).
const MARKER = digest("ledger-copy-marker");

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const timer = (ms: number, fire: () => void) => {
  const handle = setTimeout(fire, ms);
  return () => clearTimeout(handle);
};

function workRoot(): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "olive-copy-work-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 쓰기가 계속 도는 장부. 1ms마다 nonce 하나를 써서 nonces 표에 줄을 더한다.
function busyLedger(): { ledger: Ledger; writes: () => number; path: string } {
  const path = tempPath();
  const ledger = ready(open(path));
  const admitted = ledger.admitRun(worker({ inputDigest: MARKER }));
  if (!admitted.ok) throw new Error(admitted.reason);
  let writes = 0;
  const handle = setInterval(async () => {
    const ok = await ledger.nonceStore().consume(WORKER_EXECUTOR, randomBytes(16).toString("hex"), NOW + 600_000);
    if (ok === true) writes += 1;
  }, 1);
  cleanup.push(() => clearInterval(handle));
  return { ledger, writes: () => writes, path };
}

interface Supervisor {
  readonly server: TlsServer;
  readonly notes: LedgerCopyNote[];
  readonly rejected: ServerRejectReason[];
  readonly executors: number[];
}

async function supervisor(options: {
  snapshot?: (maxBytes: number) => SnapshotImageResult;
  ledger?: Ledger;
  namespace?: string | null;
  onLedgerCopy?: (connection: CertifiedLedgerCopyConnection) => void;
}): Promise<Supervisor> {
  const notes: LedgerCopyNote[] = [];
  const rejected: ServerRejectReason[] = [];
  const executors: number[] = [];
  const snapshot = options.snapshot ?? ((maxBytes: number) => options.ledger!.snapshotImage({ maxBytes }));
  const receiver = createLedgerCopyReceiver({ snapshot, setTimer: timer, requestWaitMs: 2_000, transferWaitMs: 10_000, observe: (note) => notes.push(note) });
  const namespace = options.namespace === undefined ? COPY_NS : options.namespace;
  const server = await startTlsServer({
    host: HOST,
    port: 0,
    material: { certificatePem: supervisorLeaf.pem, privateKeyPem: supervisorLeaf.keyPem, trustBundlePem: pki.ca.pem },
    now: Date.now,
    onConnection: (connection) => {
      executors.push(1);
      connection.socket.destroy();
    },
    ...(namespace === null ? {} : { onLedgerCopy: options.onLedgerCopy ?? ((connection) => receiver.admit(connection)), ledgerCopyNamespace: namespace }),
    onRejected: (reason) => rejected.push(reason),
  });
  cleanup.push(() => {
    receiver.close();
    return server.close();
  });
  return { server, notes, rejected, executors };
}

function settingsFor(port: number): JobSettings {
  return { address: HOST, port, serverName: SUPERVISOR_DNS, supervisorUri: SUPERVISOR_URI, files: { certificate: "/c", privateKey: "/k", trustBundle: "/t" } };
}

// leftovers: 작업 폴더를 지우는 순간 그 안에 남아 있던 이름들. 받기가 실패하면 받는 쪽이 이미 지워 비어 있어야 한다.
function deps(work: string, leaf: Issued, upload: JobDeps["upload"]): JobDeps & { dirs: string[]; leftovers: string[][] } {
  const files: Record<string, string> = { "/c": leaf.pem, "/k": leaf.keyPem, "/t": pki.ca.pem };
  const dirs: string[] = [];
  const leftovers: string[][] = [];
  return {
    dirs,
    leftovers,
    readText: async (path) => files[path]!,
    now: Date.now,
    setTimer: timer,
    makeWorkDir: () => {
      const dir = mkdtempSync(join(work, "job-"));
      dirs.push(dir);
      return dir;
    },
    removeWorkDir: (dir) => {
      leftovers.push(readdirSync(dir));
      if (existsSync(join(dir, SNAPSHOT_FILE))) unlinkSync(join(dir, SNAPSHOT_FILE));
      rmdirSync(dir);
    },
    upload,
  };
}

const until = async (cond: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("기다리던 상태가 오지 않았다");
    await Bun.sleep(5);
  }
};

test("ledger-copy: 쓰기가 도는 장부의 일관된 사본을 TLS로 받아 대조하고, 감독 쪽 기록과 같은 해시를 올리기에 넘긴다", async () => {
  const { ledger, writes, path: ledgerPath } = busyLedger();
  await until(() => writes() >= 20);
  const sup = await supervisor({ ledger });
  const work = workRoot();
  const seen: { header: CopyHeader; nonces: number; version: number; quick: string; dirFiles: string[] }[] = [];
  const job = deps(work, copyLeaf, async (path, header) => {
    const db = new Database(`file:${path}?immutable=1`, sqliteOpen.SQLITE_OPEN_READONLY | sqliteOpen.SQLITE_OPEN_URI);
    try {
      seen.push({
        header,
        nonces: (db.query("SELECT COUNT(*) AS n FROM nonces").get() as { n: number }).n,
        version: (db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
        quick: (db.query("PRAGMA quick_check").get() as { quick_check: string }).quick_check,
        dirFiles: readdirSync(join(path, "..")),
      });
    } finally {
      db.close();
    }
    return { ok: true };
  });
  const before = writes();
  const outcome = await runCopyJob(settingsFor(sup.server.port), job);
  const after = writes();
  await until(() => writes() > after + 10);

  expect(outcome.code).toBe(LEDGER_COPY_EXIT.ok);
  expect(seen).toHaveLength(1);
  const got = seen[0]!;
  expect(got.quick).toBe("ok");
  expect(got.version).toBe(SNAPSHOT_UNOPENED);
  // 사본의 줄 수는 사본을 뜬 순간의 것: 받기 전 쓰기보다 적지 않고 받은 뒤 쓰기보다 많지 않다. 원본은 그 뒤에도 쓴다.
  expect(got.nonces).toBeGreaterThanOrEqual(before);
  expect(got.nonces).toBeLessThanOrEqual(after);
  // 작업 폴더에는 사본 하나뿐이고(곁 파일 없음), 끝나면 폴더째 없다.
  expect(got.dirFiles).toEqual([SNAPSHOT_FILE]);
  expect(job.dirs.every((dir) => !existsSync(dir))).toBe(true);
  expect(readdirSync(work)).toEqual([]);
  const sent = sup.notes.find((note) => note.kind === "sent") as Extract<LedgerCopyNote, { kind: "sent" }>;
  expect(sent).toMatchObject({ snapshotId: got.header.snapshotId, bytes: got.header.bytes, sha256: got.header.sha256 });
  expect(outcome.line).toEqual({ event: "ledger_copy", result: "ok", snapshotId: got.header.snapshotId, bytes: got.header.bytes, sha256: got.header.sha256 });
  // 감독 쪽 장부 폴더에는 사본 파일이 생기지 않는다(메모리로만 낸다).
  expect(readdirSync(join(ledgerPath, "..")).filter((name) => !name.startsWith("ledger.db"))).toEqual([]);
  // 막힌 시간은 실측 값으로 기록된다.
  expect(sent.blockedMs).toBeGreaterThan(0);
});

test("ledger-copy: 올리기 조각이 없으면 받고 대조한 사본을 지우고 upload(115)로 끝난다(0이 아니다)", async () => {
  const { ledger } = busyLedger();
  const sup = await supervisor({ ledger });
  const work = workRoot();
  const outcome = await runCopyJob(settingsFor(sup.server.port), deps(work, copyLeaf, null));
  expect(outcome.line).toMatchObject({ result: "upload", reason: "upload_unavailable" });
  expect(outcome.code).toBe(LEDGER_COPY_EXIT.upload);
  expect(readdirSync(work)).toEqual([]);
});

test("ledger-copy: 사본 작업 신원이 설정되지 않은 감독은 사본 작업 인증서를 identity_mismatch로 끊고 장부를 건드리지 않는다", async () => {
  let calls = 0;
  const sup = await supervisor({ namespace: null, snapshot: () => { calls += 1; throw new Error("불리면 안 된다"); } });
  const outcome = await runCopyJob(settingsFor(sup.server.port), deps(workRoot(), copyLeaf, null));
  expect(outcome.code).toBe(LEDGER_COPY_EXIT.transfer);
  expect(outcome.line.reason).toBe("protocol");
  await until(() => sup.rejected.length > 0);
  expect(sup.rejected).toEqual(["identity_mismatch"]);
  expect(calls).toBe(0);
});

test("ledger-copy: 다른 네임스페이스의 사본 작업 인증서와 실행기 인증서는 사본 갈래에 닿지 않는다", async () => {
  let calls = 0;
  const sup = await supervisor({ snapshot: () => { calls += 1; throw new Error("불리면 안 된다"); } });
  const stranger = pki.executor({ subject: "ledger-copy", uris: ["spiffe://olive.internal/ns/olive-other/ledger-copy"] });
  expect((await runCopyJob(settingsFor(sup.server.port), deps(workRoot(), stranger, null))).code).toBe(LEDGER_COPY_EXIT.transfer);
  await until(() => sup.rejected.length === 1);
  expect(sup.rejected).toEqual(["identity_mismatch"]);
  // 실행기 인증서는 실행기 갈래로 간다(사본 작업 역할의 자기 재료 판정에서 먼저 떨어지므로 직접 붙는다).
  const executor = pki.executor();
  const socket = tls.connect({ host: HOST, port: sup.server.port, servername: SUPERVISOR_DNS, key: executor.keyPem, cert: executor.pem, ca: pki.ca.pem, minVersion: "TLSv1.3" });
  socket.on("error", () => {});
  cleanup.push(() => socket.destroy());
  await until(() => sup.executors.length === 1);
  expect(calls).toBe(0);
  // 작업 쪽도 자기 leaf가 사본 작업 꼴이 아니면 붙기 전에 멈춘다.
  const own = await runCopyJob(settingsFor(sup.server.port), deps(workRoot(), executor, null));
  expect(own).toEqual({ code: LEDGER_COPY_EXIT.material, line: { event: "ledger_copy", result: "material", reason: "certificate_shape" } });
});

test("ledger-copy: 한 번에 하나다. 앞 연결이 끝나기 전에 온 작업은 busy로 거절되고 장부는 한 번만 불린다", async () => {
  let calls = 0;
  const { ledger } = busyLedger();
  const sup = await supervisor({ snapshot: (maxBytes) => { calls += 1; return ledger.snapshotImage({ maxBytes }); } });
  const holder = tls.connect({ host: HOST, port: sup.server.port, servername: SUPERVISOR_DNS, key: copyLeaf.keyPem, cert: copyLeaf.pem, ca: pki.ca.pem, minVersion: "TLSv1.3" });
  holder.on("error", () => {});
  cleanup.push(() => holder.destroy());
  await new Promise((resolve) => holder.once("secureConnect", resolve));
  await Bun.sleep(50);
  const outcome = await runCopyJob(settingsFor(sup.server.port), deps(workRoot(), copyLeaf, null));
  expect(outcome).toEqual({ code: LEDGER_COPY_EXIT.refused, line: { event: "ledger_copy", result: "refused", reason: "busy" } });
  expect(calls).toBe(0);
  // 앞 연결이 요청 기한(2초) 안에 요청하지 않으면 bad_request로 닫히고 자리가 빈다.
  await until(() => sup.notes.some((note) => note.kind === "refused" && note.reason === "bad_request"), 4_000);
  expect((await runCopyJob(settingsFor(sup.server.port), deps(workRoot(), copyLeaf, null))).code).toBe(LEDGER_COPY_EXIT.upload);
  expect(calls).toBe(1);
});

test("ledger-copy: 요청 줄의 꼴이 틀리면 bad_request 한 줄로 닫는다", async () => {
  let calls = 0;
  const sup = await supervisor({ snapshot: () => { calls += 1; throw new Error("불리면 안 된다"); } });
  for (const bad of ['{"protocol":"olive-ledger-copy/2"}\n', '{"protocol":"olive-ledger-copy/1","x":1}\n', `${new TextDecoder().decode(REQUEST_LINE)}extra`]) {
    const socket = tls.connect({ host: HOST, port: sup.server.port, servername: SUPERVISOR_DNS, key: copyLeaf.keyPem, cert: copyLeaf.pem, ca: pki.ca.pem, minVersion: "TLSv1.3" });
    socket.on("error", () => {});
    cleanup.push(() => socket.destroy());
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    await new Promise((resolve) => socket.once("secureConnect", resolve));
    socket.write(bad);
    await new Promise((resolve) => socket.once("close", resolve));
    expect([bad, Buffer.concat(chunks).toString()]).toEqual([bad, '{"protocol":"olive-ledger-copy/1","ok":false,"reason":"bad_request"}\n']);
  }
  expect(calls).toBe(0);
});

test("ledger-copy: 장부의 거절(snapshot_hold 등)은 그 이름 그대로 refused(113)로 끝나고 작업 폴더를 남기지 않는다", async () => {
  const sup = await supervisor({ snapshot: () => ({ ok: false, reason: "snapshot_hold", detail: "x" }) });
  const work = workRoot();
  const outcome = await runCopyJob(settingsFor(sup.server.port), deps(work, copyLeaf, null));
  expect(outcome).toEqual({ code: LEDGER_COPY_EXIT.refused, line: { event: "ledger_copy", result: "refused", reason: "snapshot_hold" } });
  expect(readdirSync(work)).toEqual([]);
});

test("ledger-copy: 바이트가 모자라거나 넘치거나 해시·사본 기록이 머리와 다르면 transfer(114)로 끝나고 받은 파일을 지운다", async () => {
  const { ledger } = busyLedger();
  const image = ledger.snapshotImage({ maxBytes: LEDGER_COPY_MAX_BYTES });
  if (!image.ok) throw new Error(image.reason);
  const header = { snapshotId: image.snapshotId, ledgerId: image.ledgerId, takenAt: image.takenAt, bytes: image.bytes, sha256: image.sha256 };
  const other = crypto.randomUUID();
  const cases: [string, Uint8Array, Uint8Array, string][] = [
    ["short", headerLine(header), image.image.subarray(0, image.bytes - 1), "transfer"],
    ["long", headerLine(header), new Uint8Array([...image.image, 0, 0, 0, 0]), "transfer"],
    ["digest", headerLine({ ...header, sha256: "0".repeat(64) }), image.image, "verify"],
    ["record", headerLine({ ...header, snapshotId: other, sha256: image.sha256 }), image.image, "verify"],
    ["header", new TextEncoder().encode('{"protocol":"olive-ledger-copy/1","ok":true}\n'), image.image, "protocol"],
  ];
  for (const [name, head, body, reason] of cases) {
    const sup = await supervisor({ onLedgerCopy: ({ socket }) => socket.once("data", () => socket.end(Buffer.concat([head, body]))) });
    const work = workRoot();
    const job = deps(work, copyLeaf, async () => ({ ok: true }));
    const outcome = await runCopyJob(settingsFor(sup.server.port), job);
    expect([name, outcome.code, outcome.line.reason]).toEqual([name, LEDGER_COPY_EXIT.transfer, reason]);
    // 넘치는 바이트는 닫힐 때까지 기다리지 않고 그 자리에서 끊는다(작업 폴더가 상대의 바이트로 차지 않게).
    if (name === "long") expect(outcome.line.detail).toBe("머리의 bytes보다 많이 왔다");
    expect([name, job.leftovers, readdirSync(work)]).toEqual([name, [[]], []]);
  }
});

test("ledger-copy: 진입점 프로세스는 기록 한 줄에 사본 내용·인증서·키를 싣지 않고 작업 폴더를 지운다", async () => {
  const { ledger } = busyLedger();
  const sup = await supervisor({ ledger });
  const files = workRoot();
  writeFileSync(join(files, "tls.crt"), copyLeaf.pem);
  writeFileSync(join(files, "tls.key"), copyLeaf.keyPem);
  writeFileSync(join(files, "ca-bundle.pem"), pki.ca.pem);
  const work = workRoot();
  const child = Bun.spawn([process.execPath, "src/main/ledger-copy.ts"], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "",
      TMPDIR: work,
      OLIVE_SUPERVISOR_ADDR: `${HOST}:${sup.server.port}`,
      OLIVE_SUPERVISOR_SERVER_NAME: SUPERVISOR_DNS,
      OLIVE_SUPERVISOR_URI: SUPERVISOR_URI,
      OLIVE_TLS_DIR: files,
      OLIVE_TRUST_DIR: files,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code).toBe(LEDGER_COPY_EXIT.upload);
  expect(stderr).toBe("");
  const lines = stdout.trimEnd().split("\n");
  expect(lines).toHaveLength(1);
  expect(Object.keys(JSON.parse(lines[0]!)).sort()).toEqual(["bytes", "event", "reason", "result", "sha256", "snapshotId"]);
  for (const secret of [MARKER, "BEGIN", copyLeaf.keyPem.split("\n")[1]!, work, files]) expect(stdout.includes(secret)).toBe(false);
  expect(readdirSync(work)).toEqual([]);
});

test("ledger-copy: 장부의 snapshotImage는 createSnapshot과 같은 판정을 쓴다(사본에서 뜬 보류 장부는 snapshot_hold, 상한 초과는 too_large)", () => {
  const dir = join(tempPath(), "..");
  const original = ready(open(join(dir, "original.db")));
  expect(original.snapshotImage({ maxBytes: 1 })).toMatchObject({ ok: false, reason: "too_large" });
  const made = original.createSnapshot({ path: join(dir, "copy.db"), maxBytes: LEDGER_COPY_MAX_BYTES });
  expect(made.ok).toBe(true);
  const held = open(join(dir, "copy.db"));
  expect(held.snapshotImage({ maxBytes: LEDGER_COPY_MAX_BYTES })).toMatchObject({ ok: false, reason: "snapshot_hold" });
});

test("ledger-copy: 종료 코드는 0 밖에서 서로 다르고 다른 진입점의 표와 겹치지 않는다", () => {
  const own = Object.values(LEDGER_COPY_EXIT).filter((code) => code !== 0);
  expect(new Set(own).size).toBe(own.length);
  const others = new Set<number>([64, 69]);
  for (const table of [AGENT_EXIT, BODY_EXIT, EXECUTOR_EXIT, AGENT_INSTALL_EXIT, LEDGER_INIT_EXIT, RESULT_DIR_INIT_EXIT, ROLE_AGENT_EXIT, SESSION_EXIT, SUPERVISOR_EXIT]) {
    for (const code of Object.values(table)) others.add(code);
  }
  for (const code of own) expect(others.has(code), String(code)).toBe(false);
});

test("ledger-copy: 신원 꼴과 거절 이름은 장부·TLS 판정의 원천과 맞는다", () => {
  expect(parseIdentityUri(COPY_URI)).toEqual({ kind: "ledger_copy", namespace: COPY_NS, uri: COPY_URI });
  for (const bad of [`${COPY_URI}/x`, "spiffe://olive.internal/ns/olive-ledger-copy/ledger_copy", "spiffe://olive.internal/ns/olive-ledger-copy/executor/ledger-copy/x"]) {
    expect([bad, parseIdentityUri(bad)?.kind]).toEqual([bad, undefined]);
  }
  // 실행기 대상 id가 ledger-copy인 신원은 실행기 그대로다.
  expect(parseIdentityUri("spiffe://olive.internal/ns/olive-reader/executor/ledger-copy")?.kind).toBe("executor");
  // 감독이 내는 장부 거절은 장부의 사본 거절 가운데 자리에 관한 둘을 뺀 것과 같다.
  const fromLedger = SNAPSHOT_FAILURES.filter((reason) => reason !== "target_exists" && reason !== "target_refused");
  expect(COPY_REFUSALS.filter((reason) => reason !== "busy" && reason !== "bad_request")).toEqual(fromLedger);
});
