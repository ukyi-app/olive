// 자료 하나로 Codex를 한 번 돌리고 끝을 닫힌 값으로 돌려준다. 자체 리뷰에서 프로세스를 띄우는 단 한 자리다.
// 자료는 표준 입력으로만, 자격은 이 실행의 폴더에 쓴 파일 하나로만 준다. 폴더는 끝나면 지운다. 기록을 남기지 않는다.
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { relayUrlFrom } from "../diagnosis/settings.ts";
import {
  authFile, authPath, catalogPath, CODEX_ARGV, CODEX_VERSION, codexConfig, type CodexDirs, codexDirs, codexEnv, configPath, type Credential, credentialFrom, type CredentialProblem, MODEL_CATALOG, REVIEW_MODEL,
} from "./codex-config.ts";
import { type RunFailure, ReviewStream, type StreamEnd } from "./codex-events.ts";
import type { Attempt } from "./review.ts";

export interface ReviewLimits {
  // 부른 때부터 끝내라고 할 때까지.
  readonly totalMs: number;
  // SIGTERM 뒤 SIGKILL까지.
  readonly graceMs: number;
  readonly lineBytes: number;
  // 표준 출력 전체.
  readonly outputBytes: number;
}

export const REVIEW_LIMITS: ReviewLimits = { totalMs: 15 * 60_000, graceMs: 3_000, lineBytes: 1024 * 1024, outputBytes: 4 * 1024 * 1024 };

export interface ReviewOptions {
  readonly codexBin: string;
  // makeMaterial이 낸 바이트 그대로. 비밀 검사를 지난 묶음에서 나온 것이어야 한다.
  readonly material: Uint8Array;
  // 이 실행만 쓰는 빈 폴더. home, codex, tmp, work를 만들고 끝나면 지운다.
  readonly stateDir: string;
  // method는 설정에서 온 글 그대로다. token은 구독 로그인의 access token이거나, 중계가 바꿔 넣을 같은 꼴의 가짜다.
  readonly auth: { readonly method: string; readonly token: string };
  // 모델 중계. http://<IP>:<포트>. 모델로 가는 길은 이것 하나다.
  readonly relayUrl: string;
  readonly limits: ReviewLimits;
  readonly signal: AbortSignal;
  // 이미지의 뿌리. 관리 설정을 여기서 찾는다. 시험만 다른 값을 준다.
  readonly root?: string;
  // 파일이나 폴더를 통째로 지운다. 지우지 못하면 던진다. 시험만 다른 값을 준다.
  readonly remove?: (path: string) => void;
}

export type NotStarted =
  | CredentialProblem
  | "relay_invalid"
  | "path_invalid"
  | "material_invalid"
  // 기계의 Codex 설정(/etc/codex)이 있다. 이 실행의 설정보다 앞서거나 섞인다.
  | "image_unfit"
  | "state_dir_failed"
  | "credential_exposed"
  | "version_mismatch"
  | "cancelled"
  | "launch_failed";

export type ReviewEnd =
  | { readonly kind: "not_started"; readonly reason: NotStarted }
  | StreamEnd
  | { readonly kind: "timed_out" }
  | { readonly kind: "cancelled" };

export interface ReviewRun {
  readonly end: ReviewEnd;
  // settleReview에 그대로 넘기는 값.
  readonly attempt: Attempt;
  // 무엇이 봤는가. 판은 띄우기 전에 실행 파일에 물어 맞춘 것이고, 모델은 서버가 바꾸면 실패로 끝난다.
  readonly reviewer: { readonly tool: "codex"; readonly version: string; readonly model: string };
}

const CREDENTIAL_REASONS: readonly NotStarted[] = ["auth_not_subscription", "credential_unusable", "credential_expired"];
const credentialMissing = (reason: NotStarted): boolean => CREDENTIAL_REASONS.includes(reason) || reason.startsWith("plan_unsupported:");

export function attemptOf(end: ReviewEnd): Attempt {
  if (end.kind === "finished") return { state: "finished", result: end.answer };
  if (end.kind === "timed_out" || end.kind === "cancelled") return { state: "failed", reason: end.kind };
  if (end.kind === "login_failed") return { state: "failed", reason: "credential_missing" };
  if (end.kind === "not_started" && end.reason === "cancelled") return { state: "failed", reason: "cancelled" };
  if (end.kind === "not_started" && credentialMissing(end.reason)) return { state: "failed", reason: "credential_missing" };
  return { state: "failed", reason: "reviewer_failed" };
}

export async function runReview(options: ReviewOptions): Promise<ReviewRun> {
  const end = await run(options);
  return { end, attempt: attemptOf(end), reviewer: { tool: "codex", version: CODEX_VERSION, model: REVIEW_MODEL } };
}

const notStarted = (reason: NotStarted): ReviewEnd => ({ kind: "not_started", reason });
const failed = (reason: RunFailure): ReviewEnd => ({ kind: "failed", reason });

const pathOk = (path: string): boolean => {
  try {
    return isAbsolute(path) && !/[\x00-\x1f\x7f]/.test(path) && realpathSync(path) === path;
  } catch {
    return false;
  }
};

// 토큰의 조각이 글에 있는가. 줄바꿈이나 빈칸을 끼워 넣은 것도 잡는다. 머리는 모든 토큰이 같아서 보지 않고, 몸은 공개된 글의 base64와 겹칠 수 있어 길게 본다.
const SIGNATURE_CHARS = 16;
const PAYLOAD_CHARS = 32;
function echoes(bytes: Uint8Array, token: string): boolean {
  const text = Buffer.from(bytes).toString("utf8").replace(/\s+/g, "");
  const [, payload = "", signature = ""] = token.split(".");
  const has = (part: string, size: number) => {
    for (let at = 0; at + size <= part.length; at += 1) if (text.includes(part.slice(at, at + size))) return true;
    return false;
  };
  return has(signature, SIGNATURE_CHARS) || has(payload, PAYLOAD_CHARS);
}

async function run(options: ReviewOptions): Promise<ReviewEnd> {
  const { auth, limits, material, relayUrl, signal, stateDir } = options;
  const deadline = Date.now() + limits.totalMs;
  const credential = credentialFrom(auth, deadline);
  if (typeof credential === "string") return notStarted(credential);
  if (relayUrlFrom(relayUrl) === null) return notStarted("relay_invalid");
  if (!isAbsolute(options.codexBin) || !pathOk(stateDir)) return notStarted("path_invalid");
  if (material.length === 0) return notStarted("material_invalid");
  if (existsSync(join(options.root ?? "/", "etc/codex"))) return notStarted("image_unfit");
  if (echoes(material, auth.token)) return notStarted("credential_exposed");
  if (signal.aborted) return notStarted("cancelled");

  const dirs = codexDirs(stateDir);
  const made: string[] = [];
  let end: ReviewEnd;
  try {
    // 이미 있으면 실패한다: 앞 실행의 설정이나 자격을 물려받지 않고, 남의 폴더를 지우지도 않는다.
    for (const path of Object.values(dirs)) {
      mkdirSync(path, { mode: 0o700 });
      made.push(path);
    }
    end = await launch(options, credential, deadline);
  } catch {
    end = notStarted("state_dir_failed");
  }
  return cleared(made, dirs, options.remove ?? ((path) => rmSync(path, { recursive: true, force: true }))) ? end : failed("cleanup_failed");
}

// 이번에 만든 폴더만 지운다. 자격 파일이 먼저다: 뒤의 폴더를 지우지 못해도 자격은 남지 않는다.
function cleared(made: readonly string[], dirs: CodexDirs, remove: (path: string) => void): boolean {
  const gone = (path: string) => {
    try {
      remove(path);
      return true;
    } catch {
      return false;
    }
  };
  // 이것만 실패하면 그 폴더를 지울 때 다시 지운다. 판정은 폴더로 한다.
  if (made.includes(dirs.codex)) gone(authPath(dirs));
  return made.map(gone).every(Boolean);
}

const VERSION_MS = 10_000;
const VERSION_BYTES = 4096;

// 시간이 다 되거나 취소되어 답을 듣지 못했으면 null.
async function versionMatches({ codexBin, signal }: ReviewOptions, env: Record<string, string>, waitMs: number): Promise<boolean | null> {
  let probe: Bun.Subprocess<"ignore", "pipe", "ignore">;
  try {
    probe = Bun.spawn([codexBin, "--version"], { env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  } catch {
    return false;
  }
  const said: string[] = [];
  const reader = probe.stdout.getReader();
  const read = readLines(reader, { lineBytes: VERSION_BYTES, outputBytes: VERSION_BYTES }, (line) => said.push(line));
  // 함정: 프로그램이 끝나도 후손이 표준 출력을 쥐고 있으면 읽기가 끝나지 않는다. 둘을 함께 묶어 끊는다.
  const answered = await within(Promise.all([read, probe.exited]), waitMs, signal);
  void reader.cancel().catch(() => {});
  if (probe.exitCode === null && probe.signalCode === null) probe.kill("SIGKILL");
  await probe.exited;
  if (answered === null) return null;
  const [output, code] = answered;
  return output === "ended" && code === 0 && said.join("\n").trim() === `codex-cli ${CODEX_VERSION}`;
}

function within<T>(work: Promise<T>, waitMs: number, signal: AbortSignal): Promise<T | null> {
  const { promise, resolve } = Promise.withResolvers<null>();
  const quit = () => resolve(null);
  const timer = setTimeout(quit, Math.max(0, waitMs));
  signal.addEventListener("abort", quit, { once: true });
  if (signal.aborted) quit();
  return Promise.race([work, promise]).finally(() => {
    clearTimeout(timer);
    signal.removeEventListener("abort", quit);
  });
}

// 프로그램이 끝난 뒤 표준 출력의 끝을 기다리는 시간.
const DRAIN_MS = 2_000;

async function launch(options: ReviewOptions, credential: Credential, deadline: number): Promise<ReviewEnd> {
  const { limits, signal } = options;
  const dirs = codexDirs(options.stateDir);
  const env = codexEnv(dirs);
  // 줄에는 판이 나오지 않는다. 띄우기 전에 묻는다. 자격 파일은 그 뒤에 쓴다.
  const left = deadline - Date.now();
  const matches = await versionMatches(options, env, Math.min(VERSION_MS, left));
  // 여기서 띄우기까지 await를 두지 않는다. 두면 그 사이의 취소가 Codex를 띄운다.
  if (signal.aborted) return notStarted("cancelled");
  if (Date.now() >= deadline || (matches === null && left <= VERSION_MS)) return { kind: "timed_out" };
  if (matches !== true) return notStarted("version_mismatch");
  writeFileSync(catalogPath(dirs), JSON.stringify(MODEL_CATALOG), { mode: 0o600, flag: "wx" });
  writeFileSync(configPath(dirs), codexConfig(dirs, options.relayUrl), { mode: 0o600, flag: "wx" });
  writeFileSync(authPath(dirs), authFile(credential, new Date()), { mode: 0o600, flag: "wx" });

  let child: Bun.Subprocess<Uint8Array, "pipe", "ignore">;
  try {
    child = Bun.spawn([options.codexBin, ...CODEX_ARGV], { cwd: dirs.work, env, stdin: options.material, stdout: "pipe", stderr: "ignore" });
  } catch {
    return notStarted("launch_failed");
  }

  // 끝낸 까닭은 먼저 선 것 하나다.
  let cause: ReviewEnd | null = null;
  let killer: ReturnType<typeof setTimeout> | undefined;
  const stopped = Promise.withResolvers<null>();
  const alive = () => child.exitCode === null && child.signalCode === null;
  const stop = (end: ReviewEnd) => {
    cause ??= end;
    stopped.resolve(null);
    if (killer !== undefined || !alive()) return;
    child.kill("SIGTERM");
    killer = setTimeout(() => {
      if (alive()) child.kill("SIGKILL");
    }, limits.graceMs);
  };
  const timer = setTimeout(() => stop({ kind: "timed_out" }), Math.max(0, deadline - Date.now()));
  const abort = () => stop({ kind: "cancelled" });
  signal.addEventListener("abort", abort, { once: true });

  const stream = new ReviewStream();
  const reader = child.stdout.getReader();
  const read = readLines(reader, limits, (line) => {
    // 멈추기로 한 뒤의 줄은 판정을 바꾸지 않는다.
    if (cause !== null) return;
    stream.push(line);
    if (stream.halt !== null) stop(stream.halt);
  }).then((output) => {
    if (output === "over") stop(failed("output_limit"));
    return output;
  });

  const code = await child.exited;
  clearTimeout(killer);
  const before = cause;
  // 후손이 표준 출력을 쥐고 있으면 끝이 오지 않는다. 끝을 보지 못하면 뒤에 도구의 흔적이 더 있었는지 모르므로 답을 받지 않는다.
  // 전체 시간과 취소는 이 기다림이 끝날 때까지 살아 있다.
  const drain = setTimeout(() => stopped.resolve(null), DRAIN_MS);
  const output = await Promise.race([read, stopped.promise]);
  clearTimeout(drain);
  clearTimeout(timer);
  signal.removeEventListener("abort", abort);
  // 프로그램이 끝나며 정해진 실패는 그 뒤에 온 취소나 만료보다 앞선다.
  const end: ReviewEnd = before ?? stream.failure(code === 0) ?? cause ?? (output === "ended" ? stream.finish(code === 0) : failed("invalid_stream"));
  void reader.cancel().catch(() => {});
  return end.kind === "finished" && echoes(end.answer, credential.accessToken) ? failed("credential_in_answer") : end;
}

// ended: 출력의 끝까지 읽었다. over: 줄 하나나 전체가 상한을 넘었다. broken: 읽다가 실패했다. 줄이 끝나기 전에도 센다: 줄바꿈 없는 출력이 메모리를 채우지 못한다.
async function readLines(reader: ReadableStreamDefaultReader<Uint8Array>, limits: Pick<ReviewLimits, "lineBytes" | "outputBytes">, onLine: (line: string) => void): Promise<"ended" | "over" | "broken"> {
  let total = 0;
  let parts: Uint8Array[] = [];
  let pending = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limits.outputBytes) return "over";
      let from = 0;
      for (let at = value.indexOf(10); at >= 0; at = value.indexOf(10, from)) {
        if (pending + at - from > limits.lineBytes) return "over";
        parts.push(value.subarray(from, at));
        onLine(Buffer.concat(parts).toString("utf8"));
        parts = [];
        pending = 0;
        from = at + 1;
      }
      pending += value.length - from;
      if (pending > limits.lineBytes) return "over";
      parts.push(value.slice(from));
    }
  } catch {
    return "broken";
  }
  if (pending > 0) onLine(Buffer.concat(parts).toString("utf8"));
  return "ended";
}
