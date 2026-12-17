// 장부 사본 작업 한 바퀴(D-266): 감독에 붙어 사본을 받고 대조한 뒤 R2에 올려 되읽어 대조하고, 그 뒤에 보관 기간이 지난 사본을 지운다.
// 진입점은 src/main/ledger-copy.ts다. 환경·파일·시계·작업 폴더·R2 포트는 포트로 받는다. 결과는 종료 코드와 기록 한 줄이고,
// 기록에는 식별·크기·해시·객체 이름·사유·수만 싣는다(사본의 바이트, 작업 폴더 경로, 자격 값, R2 endpoint는 싣지 않는다).
import { isIP } from "node:net";
import { join } from "node:path";
import { createTlsClient, TlsConnectError } from "../transport/tls-client.ts";
import { TlsMaterialError } from "../transport/tls-policy.ts";
import { type FetchFailure, fetchSnapshot } from "./fetch.ts";
import { DAY_MS } from "./objects.ts";
import { type ObjectStore, type R2Config, R2_FILES, r2ConfigOf } from "./store.ts";
import { pruneCopies, uploadCopy } from "./upload.ts";

// 0 밖의 코드는 다른 진입점의 표와 겹치지 않는다(test/ledger-copy/copy.test.ts). 차트의 실패 Job에서 코드로 원인을 가른다.
export const LEDGER_COPY_EXIT = {
  ok: 0,
  // 환경이 없거나 꼴이 틀렸다. 감독에 붙기 전이다.
  settings: 110,
  // 인증서·키·신뢰 묶음·R2 자격 파일을 읽지 못했거나 판정·꼴에서 떨어졌다. 감독에 붙기 전이다.
  material: 111,
  // 감독에 붙지 못했다(꺼짐, 주소, 감독 인증서 판정). 감독이 꺼진 동안은 새 사본이 없다(D-266의 "건너뜀").
  unreachable: 112,
  // 감독이 거절했다(busy, snapshot_hold, too_large 등). 사유는 기록의 reason이다.
  refused: 113,
  // 머리·바이트 수·해시·SQLite 대조가 맞지 않았거나 작업 폴더에 쓰지 못했다.
  transfer: 114,
  // 사본은 받았지만 R2에 올려 대조하지 못했다. 기록의 step·reason·cleanup이 어디서 왜인지와 이번 키를 지웠는지다.
  upload: 115,
  // 올려 대조했지만(새 사본은 R2에 있다) 보관 기간이 지난 사본의 목록·지우기가 실패했다.
  prune: 116,
} as const;

export const LEDGER_COPY_ENV = [
  "OLIVE_SUPERVISOR_ADDR",
  "OLIVE_SUPERVISOR_SERVER_NAME",
  "OLIVE_SUPERVISOR_URI",
  "OLIVE_TLS_DIR",
  "OLIVE_TRUST_DIR",
  "OLIVE_LEDGER_COPY_R2_DIR",
  "OLIVE_LEDGER_COPY_BUCKET",
  "OLIVE_LEDGER_COPY_RETENTION_DAYS",
] as const;

// 감독의 기한(transport/ledger-copy-socket.ts의 DEFAULT_TRANSFER_WAIT_MS 600초)보다 조금 길게 둔다. 감독이 먼저 끊으면 transfer로 갈린다.
const FETCH_WAIT_MS = 660_000;
// 받은 뒤 올리기·되읽기·목록·지우기 전체의 기한. 받기 기한과 더해(1560초) 차트 CronJob의 activeDeadlineSeconds 1800보다 짧아,
// 파드가 끊기기 전에 기록 한 줄과 종료 코드가 남는다.
const R2_WAIT_MS = 900_000;

// S3 버킷 이름 꼴(소문자·숫자·하이픈, 3~63자).
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

export interface JobSettings {
  readonly address: string;
  readonly port: number;
  readonly serverName: string;
  readonly supervisorUri: string;
  readonly files: { readonly certificate: string; readonly privateKey: string; readonly trustBundle: string };
  readonly r2: {
    readonly files: { readonly accessKeyId: string; readonly secretAccessKey: string; readonly endpoint: string };
    readonly bucket: string;
    readonly retentionMs: number;
  };
}

export type JobEnv = { readonly ok: true; readonly settings: JobSettings } | { readonly ok: false; readonly name: string; readonly problem: "missing" | "invalid" };

export function jobSettingsFromEnv(env: Readonly<Record<string, string | undefined>>): JobEnv {
  for (const name of LEDGER_COPY_ENV) if ((env[name] ?? "") === "") return { ok: false, name, problem: "missing" };
  const invalid = (name: string): JobEnv => ({ ok: false, name, problem: "invalid" });
  // 차트는 Service의 고정 IPv4와 포트를 "주소:포트"로 준다.
  const match = /^([^:]+):(\d{1,5})$/.exec(env.OLIVE_SUPERVISOR_ADDR!);
  const port = match ? Number(match[2]) : 0;
  if (!match || isIP(match[1]!) !== 4 || port < 1 || port > 65_535) return invalid("OLIVE_SUPERVISOR_ADDR");
  for (const name of ["OLIVE_TLS_DIR", "OLIVE_TRUST_DIR", "OLIVE_LEDGER_COPY_R2_DIR"] as const) if (!env[name]!.startsWith("/")) return invalid(name);
  if (!BUCKET.test(env.OLIVE_LEDGER_COPY_BUCKET!)) return invalid("OLIVE_LEDGER_COPY_BUCKET");
  // 차트는 14(D-204)를 준다. 0이면 새 사본 말고 모두 지우게 되어 받지 않는다.
  if (!/^[1-9]\d{0,3}$/.test(env.OLIVE_LEDGER_COPY_RETENTION_DAYS!)) return invalid("OLIVE_LEDGER_COPY_RETENTION_DAYS");
  const r2Dir = env.OLIVE_LEDGER_COPY_R2_DIR!;
  return {
    ok: true,
    settings: {
      address: match[1]!,
      port,
      serverName: env.OLIVE_SUPERVISOR_SERVER_NAME!,
      supervisorUri: env.OLIVE_SUPERVISOR_URI!,
      files: {
        certificate: join(env.OLIVE_TLS_DIR!, "tls.crt"),
        privateKey: join(env.OLIVE_TLS_DIR!, "tls.key"),
        trustBundle: join(env.OLIVE_TRUST_DIR!, "ca-bundle.pem"),
      },
      r2: {
        files: {
          accessKeyId: join(r2Dir, R2_FILES.accessKeyId),
          secretAccessKey: join(r2Dir, R2_FILES.secretAccessKey),
          endpoint: join(r2Dir, R2_FILES.endpoint),
        },
        bucket: env.OLIVE_LEDGER_COPY_BUCKET!,
        retentionMs: Number(env.OLIVE_LEDGER_COPY_RETENTION_DAYS) * DAY_MS,
      },
    },
  };
}

export interface JobDeps {
  readonly readText: (path: string) => Promise<string>;
  readonly now: () => number;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  // 이 작업만 쓰는 빈 폴더를 만들고, 끝에 그 폴더를 (안의 사본과 함께) 지운다.
  readonly makeWorkDir: () => string;
  readonly removeWorkDir: (dir: string) => void;
  // 작업 폴더의 사본을 올리기 직전에 다시 읽는다.
  readonly readBytes: (path: string) => Promise<Uint8Array>;
  readonly openStore: (config: R2Config) => ObjectStore;
}

export type JobLine = Readonly<Record<string, string | number>>;

export interface JobOutcome {
  readonly code: (typeof LEDGER_COPY_EXIT)[keyof typeof LEDGER_COPY_EXIT];
  readonly line: JobLine;
}

export async function runCopyJob(settings: JobSettings, deps: JobDeps): Promise<JobOutcome> {
  const out = (code: JobOutcome["code"], line: JobLine): JobOutcome => ({ code, line: { event: "ledger_copy", ...line } });
  let material: { certificatePem: string; privateKeyPem: string; trustBundlePem: string };
  try {
    material = {
      certificatePem: await deps.readText(settings.files.certificate),
      privateKeyPem: await deps.readText(settings.files.privateKey),
      trustBundlePem: await deps.readText(settings.files.trustBundle),
    };
  } catch {
    return out(LEDGER_COPY_EXIT.material, { result: "material", reason: "unreadable" });
  }
  // R2 자격은 감독에 붙기 전에 읽는다. 사본을 뜨는 동안 감독 쓰기가 막히므로, 올리지 못할 실행은 감독에 닿지 않는다.
  const r2Files = settings.r2.files;
  let r2Values: { accessKeyId: string; secretAccessKey: string; endpoint: string };
  try {
    r2Values = { accessKeyId: await deps.readText(r2Files.accessKeyId), secretAccessKey: await deps.readText(r2Files.secretAccessKey), endpoint: await deps.readText(r2Files.endpoint) };
  } catch {
    return out(LEDGER_COPY_EXIT.material, { result: "material", reason: "r2_unreadable" });
  }
  const r2Config = r2ConfigOf(r2Values, settings.r2.bucket);
  let store: ObjectStore;
  try {
    if (r2Config === null) throw new Error("r2_invalid");
    store = deps.openStore(r2Config);
  } catch {
    return out(LEDGER_COPY_EXIT.material, { result: "material", reason: "r2_invalid" });
  }
  let client: ReturnType<typeof createTlsClient>;
  try {
    client = createTlsClient({
      address: settings.address,
      port: settings.port,
      supervisorDnsName: settings.serverName,
      supervisorUri: settings.supervisorUri,
      material,
      now: deps.now,
      role: "ledger_copy",
    });
  } catch (error) {
    return out(LEDGER_COPY_EXIT.material, { result: "material", reason: error instanceof TlsMaterialError ? error.reason : "rejected" });
  }
  const dir = deps.makeWorkDir();
  try {
    let socket;
    try {
      socket = (await client.connect()).socket;
    } catch (error) {
      const failure = error instanceof TlsConnectError ? error.failure : null;
      return out(LEDGER_COPY_EXIT.unreachable, { result: "unreachable", reason: failure === null ? "unknown" : "reason" in failure ? failure.reason : failure.kind });
    }
    const fetched = await fetchSnapshot({ socket, dir, setTimer: deps.setTimer, waitMs: FETCH_WAIT_MS });
    if (!fetched.ok) return failed(fetched.failure);
    const { snapshotId, bytes, sha256 } = fetched.header;
    const r2 = { store, readBytes: deps.readBytes, now: deps.now, setTimer: deps.setTimer };
    const deadlineAt = deps.now() + R2_WAIT_MS;
    const uploaded = await uploadCopy(r2, fetched.path, fetched.header, deadlineAt);
    if (!uploaded.ok) {
      const { step, reason, cleanup } = uploaded;
      return out(LEDGER_COPY_EXIT.upload, { result: "upload", step, reason, cleanup, snapshotId, bytes, sha256 });
    }
    const object = uploaded.keys.copy;
    const pruned = await pruneCopies(r2, uploaded.keys, settings.r2.retentionMs, deadlineAt);
    if (!pruned.ok) {
      return out(LEDGER_COPY_EXIT.prune, { result: "prune", step: pruned.step, reason: pruned.reason, deleted: pruned.deleted, failed: pruned.failed, object, snapshotId, bytes, sha256 });
    }
    return out(LEDGER_COPY_EXIT.ok, { result: "ok", object, deleted: pruned.deleted, kept: pruned.kept, snapshotId, bytes, sha256 });
  } finally {
    client.close();
    deps.removeWorkDir(dir);
  }

  function failed(failure: FetchFailure): JobOutcome {
    if (failure.kind === "refused") return out(LEDGER_COPY_EXIT.refused, { result: "refused", reason: failure.reason });
    return out(LEDGER_COPY_EXIT.transfer, { result: "transfer", reason: failure.kind, detail: failure.detail });
  }
}
