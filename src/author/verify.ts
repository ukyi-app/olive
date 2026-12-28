// 변경 묶음을 정해진 명령 하나로 검증하고, 그 결과를 묶음의 digest에 묶은 영수증을 낸다. 밖으로 나갈 바이트(묶음과 로그)의 비밀 검사도 여기서 한다.
// 차례와 까닭의 표, 남은 프로세스를 세는 법의 한계는 verify.md에 있다.
import { createHash } from "node:crypto";
import { readdir, readFile, readlink } from "node:fs/promises";
import { canonicalJson } from "../contract/v1/index.ts";
import { type FindingKind, type ScanResult, scanText, withoutInvisible } from "../secret-scan/scan.ts";
import type { ArchiveFile } from "./archive.ts";
import { type BundleHead, readBundle } from "./bundle.ts";
import { COMMANDS, type CommandTable } from "./commands.ts";
import { GIT_SHA } from "./git-object.ts";
import { type NotRunReason, runSandboxed, type SandboxDeps } from "./sandbox.ts";
import { checkSource, rebuildSource, type SourceRejected, type SourceRejection } from "./source.ts";

const digest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

// ---- 영수증 ----

export const RECEIPT_FORMAT = "olive-verification-receipt/v1";
export const OUTCOMES = ["passed", "failed", "timed_out", "output_limit", "exit_unknown", "stop_unconfirmed"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export type Receipt = {
  format: typeof RECEIPT_FORMAT;
  bundle_digest: string;
  repository: number;
  base_commit: string;
  result_tree: string;
  command_id: string;
  commands_revision: string;
  tool_digest: string;
  // 통과는 passed 하나뿐이다.
  outcome: Outcome;
  exit_code: number | null;
  // 함께 돌려준 로그의 SHA-256. 로그를 뺐으면 null이다: 짧은 비밀은 해시에서 되찾을 수 있다.
  log_digest: string | null;
  log_bytes: number;
  verified_at: number;
};

type Check = (value: unknown) => boolean;
const matches = (pattern: RegExp): Check => (value) => typeof value === "string" && pattern.test(value);
const whole = (min: number, max = Number.MAX_SAFE_INTEGER): Check => (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const orNull = (check: Check): Check => (value) => value === null || check(value);
const gitSha = matches(GIT_SHA);
const sha256 = matches(/^[0-9a-f]{64}$/);
const SHAPE: Readonly<Record<keyof Receipt, Check>> = {
  format: (value) => value === RECEIPT_FORMAT,
  bundle_digest: sha256,
  repository: whole(1),
  base_commit: gitSha,
  result_tree: gitSha,
  command_id: matches(/^[a-z][a-z0-9-]{0,63}$/),
  commands_revision: sha256,
  tool_digest: sha256,
  outcome: (value) => (OUTCOMES as readonly unknown[]).includes(value),
  exit_code: orNull(whole(0, 255)),
  log_digest: orNull(sha256),
  log_bytes: whole(0),
  verified_at: whole(1),
};
function isReceipt(value: unknown): value is Receipt {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const checks = Object.entries(SHAPE);
  return Object.keys(value).length === checks.length && checks.every(([name, check]) => Object.hasOwn(value, name) && check((value as Record<string, unknown>)[name]));
}

export type ReceiptRejection = "receipt_unreadable" | "receipt_shape" | "receipt_inconsistent" | "other_bundle" | "commands_changed";

// 영수증과 묶음을 함께 받는다. head는 readBundle이 이 묶음에서 읽은 머리다.
export function readReceipt(bytes: Uint8Array, bundle: Uint8Array, head: BundleHead, commands: CommandTable = COMMANDS): { readonly ok: true; readonly receipt: Receipt } | { readonly ok: false; readonly reason: ReceiptRejection } {
  const refuse = (reason: ReceiptRejection) => ({ ok: false, reason }) as const;
  let receipt: unknown;
  try {
    receipt = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return refuse("receipt_unreadable");
  }
  if (!isReceipt(receipt)) return refuse("receipt_shape");
  // 같은 칸을 두 번 적은 글은 읽는 쪽마다 다른 값을 고른다.
  if (!Buffer.from(canonicalJson(receipt)).equals(bytes)) return refuse("receipt_unreadable");
  const { outcome, exit_code } = receipt;
  if (outcome === "passed" ? exit_code !== 0 : outcome === "failed" ? exit_code === null || exit_code === 0 : exit_code !== null) return refuse("receipt_inconsistent");
  if (receipt.bundle_digest !== digest(bundle) || (["repository", "base_commit", "result_tree"] as const).some((name) => receipt[name] !== head[name])) return refuse("other_bundle");
  if (receipt.commands_revision !== commands.revision || receipt.tool_digest !== commands.find(receipt.repository, receipt.command_id)?.toolchain.sha256) return refuse("commands_changed");
  return { ok: true, receipt };
}

// ---- 남은 프로세스 ----

const SCANS = 3;
const SCAN_GAP_MS = 25;

// 이 PID 공간에서 자기와 자기 조상이 아닌 산 프로세스의 수. 확인하지 못했으면 null이다.
export async function leftoverProcesses(proc = "/proc"): Promise<number | null> {
  try {
    for (let scan = 0; scan < SCANS; scan++) {
      if (scan > 0) await Bun.sleep(SCAN_GAP_MS);
      const count = await countOthers(proc);
      if (count !== 0) return count;
    }
    return 0;
  } catch {
    // 읽는 사이에 사라진 것도 여기다. 번호를 옮겨 다니는 프로세스는 늘 그렇게 보여, 끝났다는 증거가 아니다.
    return null;
  }
}

async function countOthers(proc: string): Promise<number | null> {
  // 다른 PID 공간의 /proc이면 자기 번호가 다르거나 번호가 둘 이상이다.
  if ((await readlink(`${proc}/self`)) !== String(process.pid)) return null;
  if (await hidesProcesses(proc)) return null;
  const seen = new Map<number, { parent: number; dead: boolean }>();
  for (const name of await readdir(proc)) {
    if (!/^\d+$/.test(name)) continue;
    const status = await readFile(`${proc}/${name}/status`, "utf8");
    const field = (key: string) => new RegExp(`^${key}:[ \\t]+(.+)$`, "m").exec(status)?.[1]?.trim();
    const [state, parent, threads] = [field("State"), field("PPid"), field("Threads")];
    if (state === undefined || parent === undefined || threads === undefined) return null;
    if (Number(name) === process.pid && field("NSpid") !== name) return null;
    // 거두지 않은 좀비에는 도는 코드가 없다. 앞머리 스레드만 끝난 프로세스도 Z로 보이지만 그때는 스레드가 둘 이상이다.
    seen.set(Number(name), { parent: Number(parent), dead: /^[ZX]/i.test(state) && Number(threads) <= 1 });
  }
  for (let pid = process.pid; pid !== 0; ) {
    const own = seen.get(pid);
    if (own === undefined) return null;
    seen.delete(pid);
    pid = own.parent;
  }
  return [...seen.values()].filter(({ dead }) => !dead).length;
}

// hidepid가 걸린 /proc은 다른 계정의 프로세스를 목록에서 뺀다.
async function hidesProcesses(proc: string): Promise<boolean> {
  const mounts = (await readFile(`${proc}/self/mountinfo`, "utf8")).split("\n").filter((line) => line.split(" ")[4] === "/proc");
  // 겹쳐 붙었으면 마지막 것이 보인다.
  const options = / - proc \S+ (\S+)$/.exec(mounts.at(-1) ?? "")?.[1];
  return options === undefined || /(?:^|,)hidepid=(?!0|off)/.test(options);
}

// ---- 비밀 검사 ----

const WINDOW = 16;
const squash = (text: string): string => text.replace(/[^A-Za-z0-9]/g, "");

// 자격마다 그대로와 base64의 세 자리에서 16자 조각을 모두 뽑는다. 영숫자만 견주므로 줄바꿈, 따옴표, base64의 두 글자표가 가르지 못한다.
// 견줄 만큼 길지 않은 자격이 있거나 자격이 하나도 없으면 null이다.
function credentialPieces(credentials: readonly string[]): readonly string[] | null {
  if (credentials.length === 0 || credentials.some((value) => squash(value).length < WINDOW)) return null;
  const forms = credentials.flatMap((value) => [value, ...[0, 1, 2].map((shift) => {
    const bytes = Buffer.concat([Buffer.alloc(shift), Buffer.from(value)]);
    // 앞뒤의 다른 바이트와 섞이는 글자는 뺀다.
    return bytes.subarray(0, bytes.length - (bytes.length % 3)).toString("base64").slice(Math.ceil((shift * 4) / 3));
  })]);
  return [...new Set(forms.map(squash).flatMap((form) => Array.from({ length: Math.max(1, form.length - WINDOW + 1) }, (_, at) => form.slice(at, at + WINDOW))))];
}

function holdsCredential(text: string, pieces: readonly string[]): boolean {
  const decoded = text.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  return [text, decoded].map(squash).some((form) => pieces.some((piece) => form.includes(piece)));
}

type SecretKind = FindingKind | "split_credential" | "residual";
function kindOf(result: ScanResult): SecretKind | null {
  if (result.verdict === "clean") return null;
  return result.findings[0]?.kind ?? (result.verdict === "blocked" ? result.reason : "residual");
}
const secretIn = (text: string): SecretKind | null => kindOf(scanText(text));

// 새로 나가는 비밀 꼴이 든 첫 글의 자리. 기준 커밋에 같은 줄이 있으면 그 줄의 비밀 꼴은 새로 나가는 것이 아니다: 시험의 가짜 비밀번호나 잠금 파일의 해시가 그렇다.
// 글마다 전체를 한 번만 가리고 그때 바뀐 줄로 판정한다. 아는 줄을 먼저 바꾸거나 빼고 다시 가리면, 그 줄에서 이어지는 새 값이 단서를 잃고 지나간다.
function newSecretIn(texts: readonly string[], base: readonly ArchiveFile[]): { readonly at: number; readonly kind: SecretKind } | null {
  const suspects = texts.flatMap((text, at) => {
    const result = scanText(text);
    const kind = kindOf(result);
    return kind === null ? [] : [{ at, kind, lines: result.verdict === "masked" ? changedLines(text, result.text) : null }];
  });
  const unknown = new Set(suspects.flatMap(({ lines }) => lines ?? []));
  dropKnown(unknown, base);
  return suspects.find(({ lines }) => lines === null || lines.some((line) => unknown.has(line))) ?? null;
}

// 가려서 바뀐 줄의 원문. 바이트마다 글자 하나인 latin1 글로 돌려준다. 가린 자리가 줄바꿈을 삼켜 줄끼리 견줄 수 없으면 null이다.
function changedLines(text: string, masked: string): readonly string[] | null {
  // 검사기는 보이지 않는 글자를 뺀 글을 가린다. 원문과 바로 견주면 그 글자만 든 줄도 바뀐 줄로 보인다.
  const [scanned, after] = [withoutInvisible(text).split("\n"), masked.split("\n")];
  if (scanned.length !== after.length) return null;
  return text.split("\n").filter((_, at) => scanned[at] !== after[at]).map((line) => Buffer.from(line).toString("latin1"));
}

// 기준 파일의 줄과 바이트까지 같은 것을 뺀다. 기준은 UTF-8이 아닐 수 있다: 글자로 풀면 틀린 바이트가 진짜 U+FFFD와 같아진다.
function dropKnown(lines: Set<string>, base: readonly ArchiveFile[]): void {
  const lengths = new Set([...lines].map(({ length }) => length));
  for (const { content } of lines.size === 0 ? [] : base) {
    const bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
    for (let from = 0; from <= bytes.length; ) {
      const found = bytes.indexOf(0x0a, from);
      const to = found === -1 ? bytes.length : found;
      if (lengths.has(to - from)) lines.delete(bytes.toString("latin1", from, to));
      from = to + 1;
    }
  }
}

// 글로 읽을 수 없는 로그는 검사할 수 없다. 상한에서 잘린 로그만 끝의 미완성 글자를 봐준다.
function logText(log: Uint8Array, cut: boolean): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(log, { stream: cut });
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

// ---- 검증 ----

export interface VerifyInput {
  // 아래 다섯은 부른 쪽이 원 요청에서 아는 값이다. 묶음에서 읽어 넘기지 않는다.
  readonly repository: number;
  readonly base_commit: string;
  readonly base_tree: string;
  readonly bundle_digest: string;
  readonly command_id: string;
  // 기준 원본의 파일 전부. 작성 모델이 닿지 못한 자리에서 온 것이고, 끝날 때까지 고치지 않는다.
  readonly files: readonly ArchiveFile[];
  readonly bundle: Uint8Array;
  // 새로 만들 폴더. 조건은 rebuildSource와 같고, 다 쓴 뒤 부른 쪽이 지운다.
  readonly folder: string;
  // 이 역할이 쥔 자격 값 전부. 하나도 없으면 검사하지 못한 것으로 본다.
  readonly credentials: readonly string[];
  readonly now: () => number;
  // readBundle의 cardPaths와 같다. 없으면 거절한다.
  readonly cardPaths?: boolean;
}

export type VerifyNotRun = Exclude<NotRunReason, "aborted"> | SourceRejection | "command_unknown" | "credential_uncheckable" | "bundle_digest_mismatch" | "base_commit_mismatch" | "author_running" | "author_unknown";
export type VerifyRejection = SourceRejection | "credential_in_bundle" | "credential_in_log" | "secret_in_title" | "secret_in_body" | "secret_in_path" | "secret_in_file";

type SecretFile = "secret_in_path" | "secret_in_file";

// 모델이 지은 이름은 싣지 않는다: 이름표 없이는 비밀로 보이지 않는 값이 이름에도 있을 수 있다.
interface Place {
  // 기준에 있고 묶음의 entries에는 없는 이름일 때만 있다.
  readonly path: string | null;
  // 묶음의 entries에서 몇 번째인지. 1부터 센다.
  readonly file: number | null;
  readonly code: string | null;
}

export type Verified =
  // 명령이 한 번도 시작되지 않았다. 묶음은 검사하지 않았다. rule은 protected_path일 때 걸린 보호 목록의 글자다.
  | ({ readonly state: "not_run"; readonly reason: VerifyNotRun; readonly rule: string | null } & Place)
  // 명령은 돌았지만 내보낼 것이 없다.
  | ({ readonly state: "rejected"; readonly reason: Exclude<VerifyRejection, SecretFile> } & Place)
  | { readonly state: "rejected"; readonly reason: SecretFile; readonly path: null; readonly code: string; readonly file: number }
  // bundle과 log는 비밀 검사를 지난 바이트다. log가 null이면 걸려서 뺐다. 통과했는지는 receipt.outcome이 정한다.
  | { readonly state: "receipt"; readonly receipt: Receipt; readonly bytes: Uint8Array; readonly bundle: Uint8Array; readonly log: Uint8Array | null };

// 시험만 바꾼다.
export interface VerifyDeps {
  readonly commands: CommandTable;
  readonly proc: string;
  readonly sandbox: Partial<SandboxDeps>;
}

export async function verifyBundle(input: VerifyInput, protect: readonly string[], signal: AbortSignal, deps: Partial<VerifyDeps> = {}): Promise<Verified> {
  const { repository, base_commit, base_tree, command_id, files, folder, cardPaths = false } = input;
  const commands = deps.commands ?? COMMANDS;
  // 기다리는 사이에 부른 쪽이 버퍼를 다시 써도 검증한 바이트, 검사한 바이트, 돌려주는 바이트가 갈리지 않는다.
  const bundle = new Uint8Array(input.bundle);
  const pieces = credentialPieces(input.credentials);
  const nowhere = { path: null, file: null, code: null };
  const notRun = (reason: VerifyNotRun, at: Partial<Place & { rule: string | null }> = {}): Verified => ({ state: "not_run", reason, rule: null, ...nowhere, ...at });
  const rejected = (reason: Exclude<VerifyRejection, SecretFile>, at: Partial<Place> = {}): Verified => ({ state: "rejected", reason, ...nowhere, ...at });

  const command = commands.find(repository, command_id);
  if (command === null) return notRun("command_unknown");
  if (pieces === null) return notRun("credential_uncheckable");
  const bundle_digest = digest(bundle);
  if (bundle_digest !== input.bundle_digest) return notRun("bundle_digest_mismatch");
  const read = readBundle(bundle, protect, repository, cardPaths);
  if (!read.ok) return notRun(read.reason, { file: read.file, rule: read.rule });
  if (read.head.base_commit !== base_commit) return notRun("base_commit_mismatch");
  const { head, contents } = read;
  const paths = head.entries.map(({ path }) => path);
  const placeOf = ({ path, code }: SourceRejected): Place => {
    const at = path === null ? -1 : paths.indexOf(path);
    if (at !== -1) return { path: null, file: at + 1, code };
    // 도는 명령이 만든 파일의 이름도 모델이 지은 것이다.
    const known = path !== null && files.some((file) => file.path === path) && secretIn(path) === null && !holdsCredential(path, pieces);
    return { path: known ? path : null, file: null, code };
  };

  const left = await leftoverProcesses(deps.proc);
  if (left !== 0) return notRun(left === null ? "author_unknown" : "author_running");
  const built = await rebuildSource({ folder, files, base_tree, repository, bundle, cardPaths }, protect, signal);
  if (!built.ok) return notRun(built.reason, placeOf(built));
  const run = await runSandboxed(folder, command, signal, deps.sandbox);
  if (run.state === "not_run") return notRun(run.reason === "aborted" ? "cancelled" : run.reason);
  const same = await checkSource(folder, built.leaves, signal);
  // checkSource는 마지막 파일을 재기 전에만 취소를 본다. 여기부터 끝까지는 await가 없다.
  if (signal.aborted || run.end.kind === "aborted") return rejected("cancelled");
  if (!same.ok) return rejected(same.reason, placeOf(same));

  const texts = [...contents.values()].map((content) => Buffer.from(content).toString("utf8"));
  // 이어 붙여 본다: 두 파일에 나눠 적은 자격도 걸린다.
  if (holdsCredential([head.title, head.body, ...paths, ...texts].join(""), pieces)) return rejected("credential_in_bundle");
  for (const [reason, text] of [["secret_in_title", head.title], ["secret_in_body", head.body]] as const) {
    const kind = secretIn(text);
    if (kind !== null) return rejected(reason, { code: kind });
  }
  for (const [at, { change, path }] of head.entries.entries()) {
    // 이미 있던 이름은 새로 나가는 것이 아니다.
    const kind = change === "added" ? secretIn(path) : null;
    if (kind !== null) return { state: "rejected", reason: "secret_in_path", path: null, code: kind, file: at + 1 };
  }
  const secret = newSecretIn(texts, files);
  if (secret !== null) return { state: "rejected", reason: "secret_in_file", path: null, code: secret.kind, file: paths.indexOf([...contents.keys()][secret.at]!) + 1 };
  // 샌드박스 안에는 자격이 없다. 로그에 있으면 격리가 뚫린 것이라 결과도 믿지 않는다.
  if (holdsCredential(Buffer.from(run.log).toString("utf8"), pieces)) return rejected("credential_in_log");
  const text = logText(run.log, run.logBytes > run.log.byteLength);
  const log = text !== null && secretIn(text) === null ? run.log : null;

  const { end } = run;
  const receipt: Receipt = {
    format: RECEIPT_FORMAT, bundle_digest, repository, base_commit, result_tree: head.result_tree,
    command_id, commands_revision: commands.revision, tool_digest: command.toolchain.sha256,
    outcome: end.kind === "exited" ? (end.code === 0 ? "passed" : "failed") : end.kind,
    exit_code: end.kind === "exited" ? end.code : null,
    log_digest: log === null ? null : run.logDigest, log_bytes: run.log.byteLength,
    verified_at: input.now(),
  };
  return { state: "receipt", receipt, bytes: new Uint8Array(Buffer.from(canonicalJson(receipt))), bundle, log };
}
