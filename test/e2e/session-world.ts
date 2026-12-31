// 세션 종단 시험의 세계: 임시 장부·키·폴더, 실제 감독 조립, 실제 세션 실행기·본체 init 프로세스, 가짜 현관과 가짜 모델.
// 무엇이 실제이고 무엇이 가짜인지는 session-roundtrip.test.ts의 머리 주석에 있다. 이 파일을 쓰는 시험은 afterEach(cleanUp)을 건다.
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, randomUUID } from "node:crypto";
import { constants, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { join } from "node:path";
import * as tls from "node:tls";
import { BODY_FORGET, BODY_KNOWLEDGE, BODY_MEMORY, BODY_MEMOS, BODY_NOTES, BODY_PULLS, BODY_READING, BODY_REMEMBER, BODY_STARTS, type BodySwitches } from "../../src/body/config.ts";
import { rawPublicKey } from "../../src/contract/v1/index.ts";
import { assembleCandidate, type CandidateChunkReply, type Envelope, FRONTDOOR_CONTRACT } from "../../src/contract/v2/index.ts";
import { openLedger, RestoreStepError } from "../../src/ledger/index.ts";
import { liveFrontDoorFrom } from "../../src/main/supervisor.ts";
import { frontDoorOriginOf } from "../../src/supervisor/frontdoor/effects.ts";
import { bootSupervisor, type LogFields, type SupervisorDeps, type SupervisorSettings } from "../../src/supervisor/runtime/boot.ts";
import type { AuthorSettings } from "../../src/supervisor/runtime/author-assign.ts";
import { type DiagnosisSettings, withDiagnosis } from "../../src/supervisor/runtime/diagnosis-assign.ts";
import { createStoreProbe } from "../../src/supervisor/runtime/store-probe.ts";
import { createFileResultBackend, nodeFilePort } from "../../src/supervisor/scheduler/result-store-file.ts";
import { startConnectionServer } from "../../src/supervisor/transport/server.ts";
import { createFrameDecoder, encodeFrame } from "../../src/transport/framing.ts";
import { scratch } from "../executor/support.ts";
import { installFakes } from "../session/fake-body.ts";
import { writeNetDir } from "../session/proc-net-fixture.ts";
import { baseSettings, capturingMakers, type Captured, FILES, installedLedger, loopbackTime, resultDir, SESSION_TARGET } from "../supervisor/runtime/boot-world.ts";
import { makePki, SUPERVISOR_DNS, SUPERVISOR_URI } from "../transport/certs.ts";
import { installFakeModel } from "./fake-model.ts";

export const HOST = "127.0.0.1";
export const POLICY = "policy-1";
const FRONT_NAMESPACE = "olive-frontdoor";
const FRONT_DOOR_URI = `spiffe://olive.internal/ns/${FRONT_NAMESPACE}/front-door`;
const SESSION_URI = `spiffe://olive.internal/ns/${SESSION_TARGET.namespace}/executor/session`;
export const ACCOUNT = { account: "acct-a", method: "subscription" } as const;
export const STOP_GENERATION = 3;
const SESSION_ENTRY = join(import.meta.dir, "session-entry.ts");
const BODY_ENTRY = join(import.meta.dir, "../../src/main/body-init.ts");
export const SHORT_CONNECTOR_LIMIT = join(import.meta.dir, "../body/short-connector-limit.ts");
// 시험용 가짜 자격(진짜 토큰이 아니다).
export const SECRET = `fake-oauth-${randomUUID()}`;
// 차트가 본체 컨테이너에 주는 출구 프록시(homelab olive.sessionEgress.proxyURL = http://<clusterIP>:<port>, values.yaml 10.43.0.31:3128).
// 시험에서는 아무도 그 주소로 나가지 않는다(가짜 모델은 네트워크를 쓰지 않는다).
export const CHART_PROXY = "http://10.43.0.31:3128";
// 본체 컨테이너 환경에 섞여 있어도 모델에게 가면 안 되는 이름(다른 꼴의 프록시, 자격 계열).
const BODY_DECOYS = { https_proxy: "http://192.0.2.1:9", ANTHROPIC_API_KEY: "decoy-key", CLAUDE_CODE_OAUTH_TOKEN: "decoy-oauth" };
// 본체 init이 모델에게 주는 환경 이름(src/body/init.ts, README "본체 init(본체 쪽)" 4).
export const MODEL_ENV_KEYS = ["CLAUDE_CODE_OAUTH_TOKEN", "COLUMNS", "DISABLE_AUTOUPDATER", "HOME", "HTTPS_PROXY", "LINES", "PATH", "TERM", "TMPDIR"];
export const ME = process.getuid!();

export const cleanups: (() => unknown)[] = [];
// 이 파일을 쓰는 시험 파일이 afterEach에 건다. 뒤에 넣은 것부터 정리한다.
export async function cleanUp(): Promise<void> {
  for (const fn of cleanups.splice(0).reverse()) await fn();
}

function queue<T>() {
  const seen: T[] = [];
  const waiting: { match: (value: T) => boolean; done: (value: T) => void }[] = [];
  return {
    push(value: T) {
      seen.push(value);
      for (const w of waiting.splice(0)) {
        if (w.match(value)) w.done(value);
        else waiting.push(w);
      }
    },
    next(match: (value: T) => boolean, what: string, ms = 15_000): Promise<T> {
      const found = seen.find(match);
      if (found !== undefined) return Promise.resolve(found);
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`기다리던 ${what}이(가) 오지 않았다`)), ms);
        waiting.push({ match, done: (value) => (clearTimeout(timer), resolve(value)) });
      });
    },
    all: () => [...seen],
  };
}

export async function until(ready: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) throw new Error(`기다리던 ${what}이(가) 오지 않았다`);
    await Bun.sleep(20);
  }
}

const pemOf = {
  pub: (p: { publicKey: KeyObject }) => p.publicKey.export({ type: "spki", format: "pem" }).toString(),
  priv: (p: { privateKey: KeyObject }) => p.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};
export const sha256 = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");

function lines(stream: ReadableStream<Uint8Array>, into: string[]) {
  void (async () => {
    let rest = "";
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      rest += decoder.decode(chunk, { stream: true });
      const parts = rest.split("\n");
      rest = parts.pop()!;
      into.push(...parts);
    }
    if (rest !== "") into.push(rest);
  })();
}

// 도구 호출의 값이 늦게 닿거나(value_missing) 메타와 다른(value_mismatch) 고장. 감독이 검증한 메타를 도구 호출 모듈에 넘기기 직전에 바꿔 만든다: 시한을
// 이미 지난 때로 당기거나 지문을 다르게 한다. 함정: 감독의 시계를 앞으로 돌려 만들면 공유 시계의 하한이 올라가 다른 판단까지 멈춘다.
export type ValueFault = "value_missing" | "value_mismatch";
function withFaults(faults: ValueFault[]): SupervisorDeps["startServer"] {
  return (options) =>
    startConnectionServer({
      ...options,
      deliver: (output) => {
        if (output.kind !== "session_io" || output.verified.action !== "tool_call") return options.deliver(output);
        const { verified } = output;
        const fault = faults.shift();
        if (fault === "value_missing") return options.deliver({ ...output, verified: { ...verified, header: { ...verified.header, expires_at: verified.header.issued_at } } });
        if (fault === "value_mismatch") return options.deliver({ ...output, verified: { ...verified, body: { ...verified.body, value_digest: sha256("다른 값") } } });
        return options.deliver(output);
      },
    });
}

// 한 시험의 고정 재료와 폴더. switches는 본체에 켠 일이고 본체 init의 뒤쪽 인자와 연결기의 도구 목록에 함께 닿는다.
export function world(pki = makePki(), switches: BodySwitches = {}) {
  const root = scratch("olive-e2e-");
  const keys = { v1: generateKeyPairSync("ed25519"), v2: generateKeyPairSync("ed25519"), front: generateKeyPairSync("ed25519"), session: generateKeyPairSync("ed25519") };
  const dirs = Object.fromEntries(["store", "tls", "trust", "relay", "sessions", "body", "bin"].map((name) => [name, join(root, name)])) as Record<
    "store" | "tls" | "trust" | "relay" | "sessions" | "body" | "bin",
    string
  >;
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const sessionLeaf = pki.executor({ subject: "executor", uris: [SESSION_URI] });
  writeFileSync(join(dirs.tls, "tls.crt"), sessionLeaf.pem);
  writeFileSync(join(dirs.tls, "tls.key"), sessionLeaf.keyPem);
  writeFileSync(join(dirs.trust, "ca-bundle.pem"), pki.ca.pem);
  writeFileSync(join(dirs.trust, "supervisor-signing.pub"), pemOf.pub(keys.v1));
  const signingKey = join(root, "signing.key");
  writeFileSync(signingKey, pemOf.priv(keys.session));
  const { hcBin } = installFakes(root, "deliver");
  const model = installFakeModel(root, dirs.relay, switches);
  const ledger = installedLedger(Date.now());
  const results = resultDir();
  const marker = join(root, "marker");
  const podUid = randomUUID();
  // 수신점 검사가 읽는 net 폴더: 다섯 표의 머리 줄만 있다(수신점 0).
  const procNet = writeNetDir(join(root, "net"), []);
  // 현관의 정지 기록. 정지를 걸거나 푸는 시험이 바꾼다.
  const stop = { generation: STOP_GENERATION, stopped: false };
  // 현관이 아는 저장소의 기준(base_reply의 base). 없는 이름은 허용하지 않은 저장소다.
  const repositories: Record<string, object> = {};
  // 현관이 아는 PR의 고정 커밋(pull_reply의 pull). 키는 "저장소#번호"이고 없으면 허용하지 않은 저장소다.
  const pulls: Record<string, object> = {};
  // 현관이 내줄 지식 글의 조각(knowledge_chunk의 piece). null이면 이 묻기를 모르는 앞 판의 현관처럼 답하지 않는다.
  const knowledge: { piece: ((offset: number) => object) | null } = { piece: null };
  // 참인 동안 뜬 감독의 복원은 앞 실행을 옮기는 3단계에서 실패해 주기마다 다시 부르기만 한다.
  const restore = { held: false };
  // 앞으로 감독에 닿을 도구 호출에 차례로 낼 값의 고장. 비면 고장이 없다.
  const valueFaults: ValueFault[] = [];
  return { switches, stop, repositories, pulls, knowledge, restore, valueFaults, root, pki, keys, dirs, signingKey, hcBin, model, ledger, results, marker, podUid, procNet };
}
export type World = ReturnType<typeof world>;

// 세션 실행기 한 번. 세대 표식을 새로 쓰고 띄운다(표식이 바뀌면 파드 전체가 다시 뜬 세대다).
export function sessionExecutor(w: World, port: number) {
  writeFileSync(w.marker, randomBytes(32).toString("hex"));
  const proc = Bun.spawn([process.execPath, SESSION_ENTRY], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      OLIVE_INSTANCE: "0",
      OLIVE_POLICY_REVISION: POLICY,
      OLIVE_PROFILE_REVISION: "profile-1",
      OLIVE_SUPERVISOR_ADDR: `${HOST}:${port}`,
      OLIVE_SUPERVISOR_SERVER_NAME: SUPERVISOR_DNS,
      OLIVE_SUPERVISOR_URI: SUPERVISOR_URI,
      OLIVE_STORE_DIR: w.dirs.store,
      OLIVE_TLS_DIR: w.dirs.tls,
      OLIVE_TRUST_DIR: w.dirs.trust,
      OLIVE_SIGNING_KEY_FILE: w.signingKey,
      OLIVE_POD_UID: w.podUid,
      OLIVE_SESSION_BODY: "on",
      OLIVE_HC_BIN: w.hcBin,
      OLIVE_RELAY_DIR: w.dirs.relay,
      OLIVE_SESSION_DIR: w.dirs.sessions,
      OLIVE_E2E_MARKER: w.marker,
      OLIVE_E2E_PROC_NET: w.procNet,
    },
  });
  const log: string[] = [];
  lines(proc.stderr, log);
  lines(proc.stdout, log);
  cleanups.push(async () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill();
    await proc.exited;
  });
  return { proc, log };
}

export function bodyInit(w: World, preload?: string) {
  const proc = Bun.spawn([process.execPath, ...(preload === undefined ? [] : ["--preload", preload]), BODY_ENTRY, w.dirs.relay, w.dirs.body, w.model.path, String(ME), ...(w.switches.changes === undefined ? [] : [w.switches.changes]), ...(w.switches.reading === true ? [BODY_READING] : []), ...(w.switches.pulls === true ? [BODY_PULLS] : []), ...(w.switches.memory === true ? [BODY_MEMORY] : []), ...(w.switches.memos === true ? [BODY_MEMOS] : []), ...(w.switches.knowledge === true ? [BODY_KNOWLEDGE] : []), ...(w.switches.starts === true ? [BODY_STARTS] : []), ...(w.switches.remember === true ? [BODY_REMEMBER] : []), ...(w.switches.forget === true ? [BODY_FORGET] : []), ...(w.switches.notes === true ? [BODY_NOTES] : [])], {
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", HTTPS_PROXY: CHART_PROXY, ...BODY_DECOYS },
  });
  const log: string[] = [];
  lines(proc.stderr, log);
  lines(proc.stdout, log);
  cleanups.push(async () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill();
    await proc.exited;
  });
  return { proc, log };
}

// kubelet 대신 세션 파드 하나를 돌린다: 본체가 먼저 끝나면 본체 컨테이너만 다시 띄우고, 제어가 94로 끝나면 둘 다 새 세대로 다시 띄운다.
// 제어가 다른 코드로 끝나면 멈춘다. 새 파드는 w의 podUid를 새 값으로 바꿔 부른다.
export function sessionPod(w: World, port: number, bodyPreload?: string) {
  const bodyExits: (number | null)[] = [];
  const controlExits: (number | null)[] = [];
  const logs: string[][] = [];
  let over = false;
  // 뒤에 넣은 정리가 먼저 돈다: 띄울 때마다 넣어, 프로세스를 끝내기 전에 다시 띄우기를 막는다.
  const watched = <T extends { readonly log: string[] }>(container: T): T => {
    logs.push(container.log);
    cleanups.push(() => (over = true));
    return container;
  };
  void (async () => {
    while (!over) {
      let up = true;
      let body = watched(bodyInit(w, bodyPreload));
      const bodies = (async () => {
        for (;;) {
          await body.proc.exited;
          if (!up || over) return;
          bodyExits.push(body.proc.exitCode);
          body = watched(bodyInit(w, bodyPreload));
        }
      })();
      const control = watched(sessionExecutor(w, port));
      const code = await control.proc.exited;
      up = false;
      controlExits.push(code);
      if (body.proc.exitCode === null && body.proc.signalCode === null) body.proc.kill();
      await bodies;
      if (code !== 94) return;
    }
  })();
  return { bodyExits, controlExits, said: (text: string) => count(logs.flat(), (line) => line.includes(text)) };
}

// 진단 역할의 고정 배정 대상(src/supervisor/roles/policy.ts)과 그 네임스페이스. 배포의 대상 표와 같은 꼴이다.
export const DIAGNOSIS_TARGET = { target: "diagnosis", namespace: "olive-diagnosis", roles: ["diagnosis"] } as const;

// 진단을 켠 조립의 재료: 감독의 진단 설정과, 등록표에 둘 진단 실행기 한 줄(없으면 등록하지 않는다).
export interface DiagnosisWorker {
  readonly storeId: string;
  readonly publicKeyRaw: string;
}
export interface DiagnosisOptions {
  readonly settings: DiagnosisSettings;
  readonly worker?: DiagnosisWorker;
  // 작성까지 켠 조립의 재료: 작성 설정, 작성 실행기 한 줄.
  readonly author?: { readonly settings: AuthorSettings; readonly worker: DiagnosisWorker };
  // 자체 리뷰까지 켠 조립의 재료. settings가 없으면 등록표와 대상 표에는 리뷰 실행기가 있고 환경만 없는 감독이다.
  readonly review?: { readonly settings?: AuthorSettings; readonly worker: DiagnosisWorker };
  // 공개 PR 리뷰까지 켠 조립의 재료. 실행기는 자체 리뷰와 같은 하나다. settings의 뜻도 같다.
  readonly pulls?: { readonly settings?: AuthorSettings; readonly worker: DiagnosisWorker };
  // 격리 읽기까지 켠 조립의 재료. 작성이나 자체 리뷰 없이도 켠다.
  readonly reader?: { readonly settings: AuthorSettings; readonly worker: DiagnosisWorker };
}
export const AUTHOR_TARGET = { target: "author", namespace: "olive-author", roles: ["code_author"] } as const;
export const REVIEWER_TARGET = { target: "reviewer", namespace: "olive-reviewer", roles: ["pr_review"] } as const;
export const READER_TARGET = { target: "reader", namespace: "olive-reader", roles: ["isolated_reader"] } as const;

// 등록표: 세션 실행기 한 줄(저장소 ID는 세션 실행기가 처음 열 때 만든 값)과, 있으면 진단 실행기 한 줄.
function registry(w: World, storeId: string, worker: DiagnosisWorker | undefined, author: DiagnosisWorker | undefined, reviewer: DiagnosisWorker | undefined, reader: DiagnosisWorker | undefined): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      environment: "home",
      revision: 1,
      executors: [
        { target: SESSION_TARGET.target, role: "session", instance: "0", storage: storeId, public_key: rawPublicKey(w.keys.session.publicKey), active: true },
        ...(worker === undefined ? [] : [{ target: DIAGNOSIS_TARGET.target, role: "diagnosis", instance: "1", storage: worker.storeId, public_key: worker.publicKeyRaw, active: true }]),
        ...(author === undefined ? [] : [{ target: AUTHOR_TARGET.target, role: "code_author", instance: "2", storage: author.storeId, public_key: author.publicKeyRaw, active: true }]),
        ...(reviewer === undefined ? [] : [{ target: REVIEWER_TARGET.target, role: "pr_review", instance: "3", storage: reviewer.storeId, public_key: reviewer.publicKeyRaw, active: true }]),
        ...(reader === undefined ? [] : [{ target: READER_TARGET.target, role: "isolated_reader", instance: "4", storage: reader.storeId, public_key: reader.publicKeyRaw, active: true }]),
      ],
    }),
  );
}

// 결과 폴더의 잠금. 잠그면 새 파일을 만들지 못한다. 이것을 넘긴 감독은 쓰기 시험을 운영보다 자주 한다.
export interface ResultDisk {
  locked: boolean;
  // 쓰기 시험의 간격. 잇달아 두 번 실패하면 감독이 끝나므로, 그보다 오래 잠그고 도는 감독을 보는 시험은 늘린다.
  readonly probeEveryMs?: number;
}

export async function supervisor(w: World, storeId: string, diagnosis?: DiagnosisOptions, disk?: ResultDisk, time = loopbackTime(), over: Pick<SupervisorSettings, "accountRecord" | "accountSwitching" | "memoKeep" | "searchMemory" | "knowledge" | "replyStart" | "cardPaths" | "changeNotes"> = {}, accountRegistry?: object) {
  const keyFiles = new Map([
    ["/k/front-door.pub", pemOf.pub(w.keys.front)],
    ["/k/supervisor-v2.key", pemOf.priv(w.keys.v2)],
  ]);
  const loaded = await liveFrontDoorFrom({ namespace: FRONT_NAMESPACE, keyFiles: { frontDoorKey: "/k/front-door.pub", seal: "/k/supervisor-v2.key" } }, async (p) => {
    const text = keyFiles.get(p);
    if (text === undefined) throw new Error("ENOENT");
    return new TextEncoder().encode(text);
  });
  if (!loaded.ok) throw new Error(`${loaded.name} ${loaded.reason}`);
  const supervisorLeaf = w.pki.supervisor();
  const files = new Map<string, Uint8Array>([
    [FILES.certificate, new TextEncoder().encode(supervisorLeaf.pem)],
    [FILES.privateKey, new TextEncoder().encode(supervisorLeaf.keyPem)],
    [FILES.trustBundle, new TextEncoder().encode(w.pki.ca.pem)],
    [FILES.signingKey, new TextEncoder().encode(pemOf.priv(w.keys.v1))],
    [FILES.registry, registry(w, storeId, diagnosis?.worker, diagnosis?.author?.worker, (diagnosis?.review ?? diagnosis?.pulls)?.worker, diagnosis?.reader?.worker)],
  ]);
  if (accountRegistry !== undefined) files.set("/m/account-registry.json", new TextEncoder().encode(JSON.stringify(accountRegistry)));
  const base = baseSettings(w.ledger.path, w.results, {
    listen: { host: HOST, port: 0 },
    otherPeers: ["front-door"],
    registry: { environment: "home", targets: [...(diagnosis === undefined ? [{ target: "reader", namespace: "olive-reader", roles: ["diagnosis"] } as const] : [DIAGNOSIS_TARGET]), ...(diagnosis?.author === undefined ? [] : [AUTHOR_TARGET]), ...((diagnosis?.review ?? diagnosis?.pulls) === undefined ? [] : [REVIEWER_TARGET]), ...(diagnosis?.reader === undefined ? [] : [READER_TARGET]), SESSION_TARGET] },
    credentials: { dir: "/accounts", keys: { subscription: "CLAUDE_CODE_OAUTH_TOKEN" }, maxBytes: 16_384, revisionOf: () => "cred-1" },
    timing: { beatEveryMs: 20, beatWaitMs: 5_000, restoreStepWaitMs: 7_000, startupWaitMs: 10_000, stopWaitMs: 10_000 },
  });
  const assignment =
    diagnosis === undefined
      ? base.assign.assignment
      : { ...base.assign.assignment, allowed: [DIAGNOSIS_TARGET, ...(diagnosis.author === undefined ? [] : [AUTHOR_TARGET]), ...((diagnosis.review ?? diagnosis.pulls) === undefined ? [] : [REVIEWER_TARGET]), ...(diagnosis.reader === undefined ? [] : [READER_TARGET])].map(({ target, roles }) => ({ target, roles })), expected: { ...base.assign.assignment.expected, profile_revision: diagnosis.settings.briefProfile } };
  const settings = {
    ...base,
    assign: withDiagnosis({ ...base.assign, assignment, accounts: [ACCOUNT], originOf: frontDoorOriginOf }, diagnosis?.settings ?? null),
    ...(diagnosis === undefined ? {} : { diagnosis: diagnosis.settings }),
    ...(diagnosis?.author === undefined ? {} : { author: diagnosis.author.settings }),
    ...(diagnosis?.review?.settings === undefined ? {} : { review: diagnosis.review.settings }),
    ...(diagnosis?.pulls?.settings === undefined ? {} : { pullReview: diagnosis.pulls.settings }),
    ...(diagnosis?.reader === undefined ? {} : { reader: diagnosis.reader.settings }),
    ...over,
    ...(accountRegistry === undefined ? {} : { accountRegistryFile: "/m/account-registry.json" }),
  };
  const log = queue<{ event: string; fields: LogFields }>();
  const credentialReads: string[] = [];
  const captured: Captured = { pumps: 0, delivers: 0 };
  const make = capturingMakers(captured, [], {
    ...(disk === undefined ? {} : { storeProbe: (ports) => createStoreProbe({ ...ports, everyMs: disk.probeEveryMs ?? 200 }) }),
  });
  const deps: SupervisorDeps = {
    readFile: async (file) => {
      const bytes = files.get(file);
      if (bytes === undefined) throw new Error("ENOENT");
      return bytes;
    },
    openLedger,
    createResultBackend: (options) =>
      createFileResultBackend({
        ...options,
        files: {
          ...nodeFilePort,
          open: (path, flags, mode) => {
            if (disk?.locked === true && (flags & constants.O_CREAT) !== 0) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
            return nodeFilePort.open(path, flags, mode);
          },
        },
      }),
    startServer: withFaults(w.valueFaults),
    credentialFiles: {
      read: async (location) => {
        credentialReads.push(`${location.account}/${location.key}`);
        return { kind: "bytes", bytes: new TextEncoder().encode(SECRET) };
      },
    },
    frontDoor: loaded.front,
    wallNow: time.wall,
    monoNow: time.mono,
    setTimer: time.setTimer,
    random: time.random,
    log: (event, fields = {}) => log.push({ event, fields }),
    make: {
      ...make,
      restorer: (...given) => {
        const restorer = make.restorer(...given);
        const step3 = restorer.step3.bind(restorer);
        restorer.step3 = () => (w.restore.held ? Promise.reject(new RestoreStepError(3, "시험이 멈춘 복원")) : step3());
        return restorer;
      },
    },
  };
  const booted = await bootSupervisor(settings, deps, new AbortController().signal);
  if (!booted.ok) throw new Error(`감독이 뜨지 않았다: ${booted.step} ${booted.reason}`);
  const supervised = booted.running;
  let ended = false;
  void supervised.done.then(() => (ended = true));
  const stop = async () => {
    if (!ended) await supervised.stop();
  };
  cleanups.push(stop);
  const listening = (await log.next((e) => e.event === "boot_step" && e.fields.step === "server", "서버 시작")).fields.port as number;
  const front = await frontDoor(w, listening);
  return { port: listening, log, stop, front, credentialReads, done: supervised.done, ledger: captured.restorer!.ledger };
}

// 가짜 현관: 인사·정지 기록·저장소 기준·PR의 고정 커밋에 답하고, 원문 조회(source_fetch)에는 넣어 둔 원문의 조각으로, 낸 출력(reply_candidate)과 그 조회에는
// 올렸다고 확정(confirmed, posted)으로 답한다. 게시 후보(publication_candidate)와 그 조회에는 받기만 했다(pending)고 답한다.
async function frontDoor(w: World, port: number) {
  const leaf = w.pki.executor({ subject: "front-door", uris: [FRONT_DOOR_URI] });
  const socket = tls.connect({ host: HOST, port, servername: SUPERVISOR_DNS, ca: w.pki.ca.pem, key: leaf.keyPem, cert: leaf.pem, minVersion: "TLSv1.3" });
  socket.on("error", () => {});
  cleanups.push(() => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    socket.once("secureConnect", () => resolve());
    socket.once("close", () => reject(new Error("TLS가 맺어지지 않았다")));
  });
  const sources = new Map<string, Uint8Array>();
  const received = queue<Envelope>();
  const put = (action: string, body: unknown): Envelope => {
    const envelope = FRONTDOOR_CONTRACT.seal(
      { sender: "front-door", recipient: "supervisor", action, request_id: randomUUID(), issued_at: Date.now() - 1_000, nonce: randomBytes(16).toString("hex"), body },
      w.keys.front.privateKey,
    );
    const encoded = encodeFrame(new TextEncoder().encode(JSON.stringify(envelope)));
    if (!encoded.ok) throw new Error(encoded.reason);
    socket.write(encoded.frame);
    return envelope;
  };
  const posted = { state: "confirmed", result: { outcome: "posted" } };
  const respond = (e: Envelope) => {
    const body = e.body as Record<string, unknown>;
    if (e.header.action === "stop_record_lookup") put("stop_record", { in_reply_to: e.header.request_id, record: { state: "recorded", ...w.stop } });
    if (e.header.action === "base_lookup")
      put("base_reply", { in_reply_to: e.header.request_id, repository: body.repository, base: w.repositories[body.repository as string] ?? { state: "unavailable", reason: "repository_not_allowed" } });
    if (e.header.action === "pull_lookup")
      put("pull_reply", { in_reply_to: e.header.request_id, repository: body.repository, number: body.number, pull: w.pulls[`${body.repository as string}#${body.number as number}`] ?? { state: "unavailable", reason: "repository_not_allowed" } });
    if (e.header.action === "knowledge_fetch" && w.knowledge.piece !== null)
      put("knowledge_chunk", { in_reply_to: e.header.request_id, asked_commit: body.commit, offset: body.offset, piece: w.knowledge.piece(body.offset as number) });
    if (e.header.action === "source_fetch") {
      const bytes = sources.get(body.input_job_id as string)!;
      const offset = body.offset as number;
      const piece = { state: "chunk", total: bytes.length, chunk_b64url: Buffer.from(bytes.subarray(offset, offset + 32 * 1024)).toString("base64url") };
      put("source_chunk", { in_reply_to: e.header.request_id, input_job_id: body.input_job_id, source_ref: body.source_ref, source_digest: body.source_digest, offset, piece });
    }
    if (e.header.action === "reply_candidate")
      put("job_status", { in_reply_to: e.header.request_id, job_id: body.job_id, action: "reply_candidate", request_digest: e.header.body_digest, status: posted });
    if (e.header.action === "publication_candidate")
      put("job_status", { in_reply_to: e.header.request_id, job_id: body.job_id, action: "publication_candidate", request_digest: e.header.body_digest, status: { state: "pending" } });
    if (e.header.action === "job_lookup")
      put("job_status", { in_reply_to: e.header.request_id, job_id: body.job_id, action: body.action, request_digest: body.request_digest, status: body.action === "publication_candidate" ? { state: "pending" } : posted });
  };
  const decoder = createFrameDecoder();
  socket.on("data", (chunk: Buffer) => {
    for (const decoded of decoder.push(new Uint8Array(chunk)).envelopes) {
      const envelope = decoded.value as Envelope;
      received.push(envelope);
      respond(envelope);
    }
  });
  put("handshake", { policy_revision: POLICY });
  await received.next((e) => e.header.action === "handshake_reply", "인사의 답");
  // 현관 입력 하나를 낸다. 원문은 B-F05 입력 자료이고 request에 가짜 모델의 호출 계획을 싣는다.
  const submitted = new Map<string, unknown>();
  const statusOf = async (body: unknown, action = "input_submit") => {
    const sent = put(action, body);
    const reply = await received.next((e) => e.header.action === "job_status" && (e.body as { in_reply_to?: unknown }).in_reply_to === sent.header.request_id, `${action}의 답`);
    return (reply.body as { status: unknown }).status;
  };
  // 현관이 낸 출력의 후보를 물어 받은 바이트. 조각 하나에 드는 후보만 쓴다.
  const bytesIn = async (output: Envelope): Promise<Uint8Array> => {
    const digest = (output.body as { candidate_digest: string }).candidate_digest;
    const ask = put("candidate_fetch", { candidate_digest: digest, offset: 0 });
    const chunk = await received.next((e) => e.header.action === "candidate_chunk" && (e.body as { in_reply_to?: unknown }).in_reply_to === ask.header.request_id, "후보 조각");
    const assembled = assembleCandidate(digest, [{ answered: true, reply: chunk.body as CandidateChunkReply }]);
    if (assembled.kind !== "complete") throw new Error(`후보를 모으지 못했다: ${assembled.kind}`);
    return assembled.bytes;
  };
  // 관리자가 겪는 답의 글.
  const textIn = async (output: Envelope): Promise<string> => (JSON.parse(new TextDecoder().decode(await bytesIn(output))) as { text: string }).text;
  // said는 관리자가 말로 적은 글이다. 가짜 모델이 읽지 않게 계획의 다음 줄에 둔다: 계획의 JSON 안에 넣으면 따옴표 속의 글이 되어 부탁으로 세지 않는다.
  const submit = async (calls: unknown[][], said?: string) => {
    const jobId = randomUUID();
    const bytes = new TextEncoder().encode(JSON.stringify({ v: 1, request: [JSON.stringify({ calls }), ...(said === undefined ? [] : [said])].join("\n"), quoted: [] }));
    sources.set(jobId, bytes);
    const body = { job_id: jobId, stop_generation: w.stop.generation, source: "admin", source_ref: { ref: `originals/${jobId}`, digest: sha256(bytes), expires_at: Date.now() + 86_400_000 } };
    submitted.set(jobId, body);
    return { jobId, bytes, status: await statusOf(body) };
  };
  // 같은 job_id의 같은 본문을 다시 낸다(현관의 재전송).
  const resubmit = (jobId: string) => statusOf(submitted.get(jobId));
  return { received, put, submit, resubmit, statusOf, textIn, bytesIn };
}

export const modelResults = (w: World) =>
  readFileSync(w.model.results, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as ModelNote);
export interface ModelNote {
  readonly source: "env" | "instruction" | "input" | "plan";
  readonly keys?: string[];
  readonly proxy?: string | null;
  readonly sha?: string;
  readonly name?: string;
  readonly answer?: { result?: { content: { type: string; text: string }[]; isError: boolean }; error?: { code: number; message: string } };
}

// 세션 실행기와 감독 사이의 TCP 중계. 연결을 끊어(cut) 세션 실행기가 다시 붙게 하고, 감독을 다시 띄우면 대상 포트를 바꾼다.
export function proxy() {
  const target = { port: 0 };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const upstream = net.connect(target.port, HOST);
    client.pipe(upstream);
    upstream.pipe(client);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => {
        sockets.delete(socket);
        client.destroy();
        upstream.destroy();
      });
    }
  });
  const listening = new Promise<number>((resolve) => server.listen(0, HOST, () => resolve((server.address() as net.AddressInfo).port)));
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return { target, listening, cut: () => [...sockets].forEach((socket) => socket.destroy()) };
}

export const textOf = (note: ModelNote | undefined) => JSON.parse(note!.answer!.result!.content[0]!.text) as Record<string, unknown>;
export const count = <T,>(items: readonly T[], match: (item: T) => boolean) => items.filter(match).length;

// 새 파드의 첫 기동. 규칙 확인용 재시작(94)으로 끝나고 저장소 ID가 생긴다. 감독에 붙지 않으므로 주소는 자리값이다.
export async function firstBoot(w: World): Promise<string> {
  const code = await sessionExecutor(w, 9).proc.exited;
  if (code !== 94) throw new Error(`첫 기동이 ${code}로 끝났다`);
  return readFileSync(join(w.dirs.store, "storage-id"), "utf8").trim();
}

// 세션이 running이고 말 하나에 답까지 한 상태.
export async function answeredSession() {
  const w = world();
  const storeId = await firstBoot(w);
  const sup = await supervisor(w, storeId);
  const relay = proxy();
  relay.target.port = sup.port;
  const port = await relay.listening;
  const body = bodyInit(w);
  const exec = sessionExecutor(w, port);
  await running(sup);
  const first = await sup.front.submit([["request_reply", { text: "교체 앞" }]]);
  await answered(sup, first.jobId);
  // 옛 파드가 끝난다. 세션 실행은 정지 지시 없이 끊긴다.
  const removePod = async () => {
    for (const { proc } of [exec, body]) proc.kill("SIGTERM");
    await Promise.all([exec.proc.exited, body.proc.exited]);
  };
  return { w, storeId, sup, relay, port, first, removePod };
}
export type Supervisor = Awaited<ReturnType<typeof supervisor>>;

export const running = (sup: Supervisor) => sup.log.next((e) => e.event === "session_input" && e.fields.reason === "no_pending_input", "running이 된 세션", 25_000);
export async function answered(sup: Supervisor, jobId: string) {
  await sup.log.next((e) => e.event === "session_receipt" && e.fields.inputJobId === jobId && e.fields.kind === "applied", "입력의 반영", 20_000);
  await sup.front.received.next((e) => e.header.action === "reply_candidate" && (e.body as { input_job_id?: unknown }).input_job_id === jobId, "입력의 답", 20_000);
}
export const replies = (sup: Supervisor, jobId: string) => count(sup.front.received.all(), (e) => e.header.action === "reply_candidate" && (e.body as { input_job_id?: unknown }).input_job_id === jobId);
export const beats = (sup: Supervisor, kind: string) => sup.log.all().filter((e) => e.event === "session_beat" && e.fields.kind === kind);
export const arrivals = (w: World, bytes: Uint8Array) => count(modelResults(w), (r) => r.source === "input" && r.sha === sha256(bytes));
