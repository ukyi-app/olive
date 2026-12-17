// 장부 사본 작업 한 바퀴(D-266): 감독에 붙어 사본을 받고 대조한 뒤 올리기에 넘긴다. 진입점은 src/main/ledger-copy.ts다.
// 환경·파일·시계·작업 폴더·올리기는 포트로 받는다. 결과는 종료 코드와 기록 한 줄이고, 기록에는 식별·크기·해시·사유만 싣는다
// (사본의 바이트, 작업 폴더 경로, 자격 값은 싣지 않는다).
//
// 함정: 올리기(R2, D-267)는 다음 조각이다. upload가 null이면 받고 대조한 사본을 지우고 upload_unavailable(115)로 끝난다.
// 0으로 끝내지 않는 까닭: 차트를 켰을 때 사본이 R2에 없는데 작업이 성공으로 보이면 안 된다.
import { isIP } from "node:net";
import { join } from "node:path";
import { createTlsClient, TlsConnectError } from "../transport/tls-client.ts";
import { TlsMaterialError } from "../transport/tls-policy.ts";
import { type FetchFailure, fetchSnapshot } from "./fetch.ts";
import type { CopyHeader } from "./wire.ts";

// 0 밖의 코드는 다른 진입점의 표와 겹치지 않는다(test/ledger-copy/copy.test.ts). 차트의 실패 Job에서 코드로 원인을 가른다.
export const LEDGER_COPY_EXIT = {
  ok: 0,
  // 환경이 없거나 꼴이 틀렸다. 감독에 붙기 전이다.
  settings: 110,
  // 인증서·키·신뢰 묶음을 읽지 못했거나 판정에서 떨어졌다.
  material: 111,
  // 감독에 붙지 못했다(꺼짐, 주소, 감독 인증서 판정). 감독이 꺼진 동안은 새 사본이 없다(D-266의 "건너뜀").
  unreachable: 112,
  // 감독이 거절했다(busy, snapshot_hold, too_large 등). 사유는 기록의 reason이다.
  refused: 113,
  // 머리·바이트 수·해시·SQLite 대조가 맞지 않았거나 작업 폴더에 쓰지 못했다.
  transfer: 114,
  // 사본은 받았지만 올리지 못했다(올리기 조각 없음 포함).
  upload: 115,
} as const;

export const LEDGER_COPY_ENV = ["OLIVE_SUPERVISOR_ADDR", "OLIVE_SUPERVISOR_SERVER_NAME", "OLIVE_SUPERVISOR_URI", "OLIVE_TLS_DIR", "OLIVE_TRUST_DIR"] as const;

// 감독의 기한(transport/ledger-copy-socket.ts의 DEFAULT_TRANSFER_WAIT_MS 600초)보다 조금 길게 둔다. 감독이 먼저 끊으면 transfer로 갈린다.
const FETCH_WAIT_MS = 660_000;

export interface JobSettings {
  readonly address: string;
  readonly port: number;
  readonly serverName: string;
  readonly supervisorUri: string;
  readonly files: { readonly certificate: string; readonly privateKey: string; readonly trustBundle: string };
}

export type JobEnv = { readonly ok: true; readonly settings: JobSettings } | { readonly ok: false; readonly name: string; readonly problem: "missing" | "invalid" };

export function jobSettingsFromEnv(env: Readonly<Record<string, string | undefined>>): JobEnv {
  for (const name of LEDGER_COPY_ENV) if ((env[name] ?? "") === "") return { ok: false, name, problem: "missing" };
  const invalid = (name: string): JobEnv => ({ ok: false, name, problem: "invalid" });
  // 차트는 Service의 고정 IPv4와 포트를 "주소:포트"로 준다.
  const match = /^([^:]+):(\d{1,5})$/.exec(env.OLIVE_SUPERVISOR_ADDR!);
  const port = match ? Number(match[2]) : 0;
  if (!match || isIP(match[1]!) !== 4 || port < 1 || port > 65_535) return invalid("OLIVE_SUPERVISOR_ADDR");
  for (const name of ["OLIVE_TLS_DIR", "OLIVE_TRUST_DIR"] as const) if (!env[name]!.startsWith("/")) return invalid(name);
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
    },
  };
}

export type UploadResult = { readonly ok: true } | { readonly ok: false; readonly detail: string };

export interface JobDeps {
  readonly readText: (path: string) => Promise<string>;
  readonly now: () => number;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  // 이 작업만 쓰는 빈 폴더를 만들고, 끝에 그 폴더를 (안의 사본과 함께) 지운다.
  readonly makeWorkDir: () => string;
  readonly removeWorkDir: (dir: string) => void;
  readonly upload: ((path: string, header: CopyHeader) => Promise<UploadResult>) | null;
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
    if (deps.upload === null) return out(LEDGER_COPY_EXIT.upload, { result: "upload", reason: "upload_unavailable", snapshotId, bytes, sha256 });
    const uploaded = await deps.upload(fetched.path, fetched.header);
    if (!uploaded.ok) return out(LEDGER_COPY_EXIT.upload, { result: "upload", reason: "upload_failed", detail: uploaded.detail, snapshotId, bytes, sha256 });
    return out(LEDGER_COPY_EXIT.ok, { result: "ok", snapshotId, bytes, sha256 });
  } finally {
    client.close();
    deps.removeWorkDir(dir);
  }

  function failed(failure: FetchFailure): JobOutcome {
    if (failure.kind === "refused") return out(LEDGER_COPY_EXIT.refused, { result: "refused", reason: failure.reason });
    return out(LEDGER_COPY_EXIT.transfer, { result: "transfer", reason: failure.kind, detail: failure.detail });
  }
}
