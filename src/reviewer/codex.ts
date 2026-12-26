// 자료 하나로 Codex를 한 번 돌리고 끝을 닫힌 값으로 돌려준다. 자체 리뷰에서 프로세스를 띄우는 단 한 자리다.
// 자료는 표준 입력으로만, 자격은 이 실행의 폴더에 쓴 파일 하나로만 준다. 폴더는 끝나면 지운다. 기록을 남기지 않는다.
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { relayUrlFrom } from "../diagnosis/settings.ts";
import {
  authFile, authPath, catalogPath, CODEX_ARGV, CODEX_VERSION, codexConfig, codexDirs, codexEnv, configPath, type Credential, credentialFrom, type CredentialProblem, MODEL_CATALOG, REVIEW_MODEL,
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

export function attemptOf(end: ReviewEnd): Attempt {
  if (end.kind === "finished") return { state: "finished", result: end.answer };
  if (end.kind === "timed_out" || end.kind === "cancelled") return { state: "failed", reason: end.kind };
  if (end.kind === "login_failed") return { state: "failed", reason: "credential_missing" };
  if (end.kind === "not_started" && end.reason === "cancelled") return { state: "failed", reason: "cancelled" };
  if (end.kind === "not_started" && CREDENTIAL_REASONS.includes(end.reason)) return { state: "failed", reason: "credential_missing" };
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
  try {
    for (const path of made) rmSync(path, { recursive: true, force: true });
  } catch {
    return failed("cleanup_failed");
  }
  return end;
}

const VERSION_MS = 10_000;

async function versionMatches({ codexBin, signal }: ReviewOptions, env: Record<string, string>): Promise<boolean> {
  try {
    const probe = Bun.spawn([codexBin, "--version"], { env, stdin: "ignore", stdout: "pipe", stderr: "ignore", signal, timeout: VERSION_MS, killSignal: "SIGKILL", maxBuffer: 4096 });
    const [text, code] = await Promise.all([new Response(probe.stdout).text(), probe.exited]);
    return code === 0 && text.trim() === `codex-cli ${CODEX_VERSION}`;
  } catch {
    return false;
  }
}

async function launch(options: ReviewOptions, credential: Credential, deadline: number): Promise<ReviewEnd> {
  const { limits, signal } = options;
  const dirs = codexDirs(options.stateDir);
  const env = codexEnv(dirs);
  // 줄에는 판이 나오지 않는다. 띄우기 전에 묻는다. 자격 파일은 그 뒤에 쓴다.
  const matches = await versionMatches(options, env);
  // 여기서 띄우기까지 await를 두지 않는다. 두면 그 사이의 취소가 Codex를 띄운다.
  if (signal.aborted) return notStarted("cancelled");
  if (!matches) return notStarted("version_mismatch");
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
  const alive = () => child.exitCode === null && child.signalCode === null;
  const stop = (end: ReviewEnd) => {
    cause ??= end;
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
  }).then((fits) => {
    if (!fits) stop(failed("output_limit"));
  });

  const code = await child.exited;
  clearTimeout(timer);
  clearTimeout(killer);
  signal.removeEventListener("abort", abort);
  // 남은 후손이 표준 출력을 쥐고 있으면 끝이 오지 않는다. 이미 나온 줄을 읽을 만큼만 기다린다.
  await Promise.race([read, Bun.sleep(500)]);
  void reader.cancel().catch(() => {});

  if (cause !== null) return cause;
  const end = stream.finish(code === 0);
  return end.kind === "finished" && echoes(end.answer, credential.accessToken) ? failed("credential_in_answer") : end;
}

// 줄 하나나 전체가 상한을 넘으면 false. 줄이 끝나기 전에도 센다: 줄바꿈 없는 출력이 메모리를 채우지 못한다.
async function readLines(reader: ReadableStreamDefaultReader<Uint8Array>, limits: ReviewLimits, onLine: (line: string) => void): Promise<boolean> {
  let total = 0;
  let parts: Uint8Array[] = [];
  let pending = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limits.outputBytes) return false;
      let from = 0;
      for (let at = value.indexOf(10); at >= 0; at = value.indexOf(10, from)) {
        if (pending + at - from > limits.lineBytes) return false;
        parts.push(value.subarray(from, at));
        onLine(Buffer.concat(parts).toString("utf8"));
        parts = [];
        pending = 0;
        from = at + 1;
      }
      pending += value.length - from;
      if (pending > limits.lineBytes) return false;
      parts.push(value.slice(from));
    }
  } catch {
    // 읽기를 거둔 뒤다. 읽은 줄로 판정한다.
    return true;
  }
  if (pending > 0) onLine(Buffer.concat(parts).toString("utf8"));
  return true;
}
