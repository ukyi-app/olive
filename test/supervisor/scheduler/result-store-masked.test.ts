// 보관하기 전의 비밀 검사(result-release.ts의 storeScanned)와 끝난 입력의 결과 정리(result-store.ts의 sweepResults). 실제 파일 백엔드로 본다.
// 심는 비밀은 모두 지어낸 값이다(test/secret-scan/plants.ts). 보관 폴더의 바이트는 파일 이름과 상관없이 모두 읽어 센다(임시 사본 포함).
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Result, resultDigest } from "../../../src/contract/v1/index.ts";
import { releaseResult, storeScanned } from "../../../src/supervisor/scheduler/result-release.ts";
import { createFileResultBackend, type FilePort, nodeFilePort } from "../../../src/supervisor/scheduler/result-store-file.ts";
import {
  listStored,
  readCandidate,
  readStored,
  type ResultBackend,
  resultBody,
  storeBrief,
  storeReply,
  sweepResults,
  sweepStored,
} from "../../../src/supervisor/scheduler/result-store.ts";
import { tempDir } from "../../ledger/helpers.ts";
import * as plants from "../../secret-scan/plants.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const NOTICE = "비밀로 보이는 글이 있어 내주지 않음";
const RESULT: Result = { role: "diagnosis", outcome: "completed", summary: "기동에 실패한다", items: [{ kind: "finding", text: "사건 세 번" }], refs: [] };
const TOKEN = plants.GITHUB_TOKEN;
const MASKABLE: Result = { ...RESULT, summary: `토큰 ${TOKEN} 뒤의 글`, items: [{ kind: "risk", text: plants.PRIVATE_KEY }] };
// 나뉘어 있어 가릴 자리를 짚지 못하는 비밀.
const SPLIT: Result = { ...RESULT, summary: `${TOKEN.slice(0, 12)} ${TOKEN.slice(12, 24)} ${TOKEN.slice(24)}` };
const SECRETS = [TOKEN, TOKEN.slice(0, 12), TOKEN.slice(12, 24), plants.PEM_BODY];

function store(files: FilePort = nodeFilePort): { backend: ResultBackend; dir: string } {
  const dir = tempDir();
  const made = createFileResultBackend({ dir, maxRecordBytes: 20_480, files });
  if (made.status !== "ok") throw new Error("backend");
  return { backend: made.backend, dir };
}
const report = (result: Result, over: { runId?: string; owner?: string; now?: number } = {}) => ({
  runId: randomUUID(),
  owner: randomUUID(),
  digest: resultDigest(result),
  body: resultBody(result),
  now: NOW,
  ...over,
});
function kept(backend: ResultBackend, input: ReturnType<typeof report>) {
  const answer = storeScanned(backend, input);
  if (answer.status !== "stored") throw new Error(JSON.stringify(answer));
  return answer;
}
const planted = (dir: string) => readdirSync(dir).reduce((n, name) => n + SECRETS.filter((secret) => readFileSync(join(dir, name)).includes(secret)).length, 0);
const fileOf = (dir: string, ref: string) => join(dir, ref.slice("results/".length));
const gate = { readable: () => ({ known: true as const, value: true }) };
const textOf = (backend: ResultBackend, ref: string, input: ReturnType<typeof report>) => {
  const read = readStored({ backend, gate }, { ref, owner: input.owner, digest: input.digest });
  if (read.status !== "ok") throw new Error(read.status);
  return JSON.parse(new TextDecoder().decode(read.bytes)) as Result;
};

test("비밀이 없는 결과는 보고한 바이트 그대로 보관한다", () => {
  const { backend, dir } = store();
  const input = report(RESULT);
  const { ref } = kept(backend, input);
  const read = readStored({ backend, gate }, { ref, owner: input.owner, digest: input.digest });
  expect(read.status === "ok" && Buffer.compare(read.bytes, input.body) === 0).toBe(true);
  expect(readdirSync(dir)).toHaveLength(1);
});

test("가릴 수 있는 비밀은 가린 글만, 짚지 못하는 비밀은 안내 글만 보관한다. 보관 폴더의 어떤 파일에도 비밀이 없고 보고한 digest로 읽힌다", () => {
  const { backend, dir } = store();
  const maskable = report(MASKABLE);
  const split = report(SPLIT);
  const a = kept(backend, maskable);
  const b = kept(backend, split);
  expect(planted(dir)).toBe(0);
  expect(textOf(backend, a.ref, maskable)).toEqual({ ...MASKABLE, summary: "토큰 [masked:credential] 뒤의 글", items: [{ kind: "risk", text: expect.stringContaining("[masked:") }] } as never);
  expect(textOf(backend, b.ref, split)).toEqual({ ...RESULT, summary: NOTICE, items: [], refs: [] });
  // 내줄 때의 검사를 다시 지나도 가린 글이 바뀌지 않는다.
  for (const [ref, input] of [[a.ref, maskable], [b.ref, split]] as const) {
    const once = textOf(backend, ref, input);
    expect(releaseResult(resultBody(once))).toEqual({ status: "ok", result: once });
  }
});

test("여러 칸에 나뉜 개인 키는 안내 글만 보관하고, 보관 폴더에 키의 본문이 없다", () => {
  const { backend, dir } = store();
  const input = report({ ...RESULT, items: plants.PRIVATE_KEY.split("\n").map((text) => ({ kind: "finding", text })) });
  const { ref } = kept(backend, input);
  expect(planted(dir)).toBe(0);
  expect(textOf(backend, ref, input)).toEqual({ ...RESULT, summary: NOTICE, items: [], refs: [] });
});

test("검사가 던지면 unknown이고 폴더에 아무 파일도 없다. 검사가 돌아오면 같은 보고가 보관된다", () => {
  const { backend, dir } = store();
  const input = report(MASKABLE);
  const failing = () => {
    throw new Error("검사 장애");
  };
  expect(storeScanned(backend, input, failing)).toEqual({ status: "unknown" });
  expect(readdirSync(dir)).toEqual([]);
  expect(kept(backend, input)).toMatchObject({ created: true });
  expect(planted(dir)).toBe(0);
});

test("최종 이름을 붙이지 못하고 끊긴 넣기의 임시 사본에도 비밀이 없다", () => {
  const broken = () => {
    throw Object.assign(new Error("EIO"), { code: "EIO" });
  };
  const { backend, dir } = store({ ...nodeFilePort, link: broken, unlink: broken } as FilePort);
  for (const result of [MASKABLE, SPLIT]) expect(storeScanned(backend, report(result))).toEqual({ status: "unknown" });
  expect(readdirSync(dir).filter((name) => name.endsWith(".partial"))).toHaveLength(2);
  expect(planted(dir)).toBe(0);
});

test("가린 결과의 재전송은 같은 참조의 한 벌이고, 같은 실행의 다른 결과나 다른 소유자는 conflict다", () => {
  const { backend, dir } = store();
  const input = report(MASKABLE);
  const first = kept(backend, input);
  expect(kept(backend, { ...input, now: NOW + 5 })).toEqual({ status: "stored", ref: first.ref, created: false });
  expect(readdirSync(dir)).toHaveLength(1);
  // 가린 뒤의 글이 같아도 보고한 digest가 다르면 다른 결과다.
  const other = report({ ...MASKABLE, summary: MASKABLE.summary.replace(TOKEN, `${TOKEN.slice(0, -1)}9`) }, { runId: input.runId, owner: input.owner });
  expect(storeScanned(backend, other)).toEqual({ status: "conflict" });
  expect(storeScanned(backend, { ...input, owner: randomUUID() })).toEqual({ status: "conflict" });
  expect(textOf(backend, first.ref, input).summary).toContain("[masked:credential]");
});

test("보고한 digest와 다른 본문은 가리기와 상관없이 거절하고, 보관한 뒤 바뀐 가린 본문은 corrupt다", () => {
  const { backend, dir } = store();
  expect(storeScanned(backend, { ...report(MASKABLE), digest: resultDigest(RESULT) })).toEqual({ status: "rejected", reason: "digest_mismatch" });
  expect(readdirSync(dir)).toEqual([]);
  const input = report(MASKABLE);
  const { ref } = kept(backend, input);
  const bytes = readFileSync(fileOf(dir, ref));
  bytes[bytes.length - 1]! ^= 1;
  writeFileSync(fileOf(dir, ref), bytes);
  expect(readStored({ backend, gate }, { ref, owner: input.owner, digest: input.digest })).toEqual({ status: "corrupt" });
  expect(storeScanned(backend, input)).toEqual({ status: "unknown" });
});

test("가린 결과는 현관 후보로 내주지 않는다: 후보는 digest가 가리키는 바이트여야 하는데 그 바이트를 보관하지 않는다", () => {
  const { backend } = store();
  const ask = (input: ReturnType<typeof report>, ref: string) =>
    readCandidate({ backend, gate, candidates: { candidate: () => ({ known: true, value: { ref } }) } }, { digest: input.digest, offset: 0, length: 64, maxChunkBytes: 64, maxContentBytes: 20_000 });
  const masked = report(MASKABLE);
  const clean = report(RESULT);
  expect(ask(masked, kept(backend, masked).ref)).toEqual({ status: "unavailable" });
  expect(ask(clean, kept(backend, clean).ref)).toMatchObject({ status: "ok" });
});

test("보관소에 바로 넣는 storeResult를 부르는 곳은 비밀 검사를 하는 result-release.ts뿐이다", () => {
  const src = join(import.meta.dir, "../../../src");
  const callers = [...new Bun.Glob("**/*.ts").scanSync(src)].filter((path) => /(?<!function )\bstoreResult\b/.test(readFileSync(join(src, path), "utf8").replace(/\/\/.*$/gm, "")));
  expect(callers).toEqual(["supervisor/scheduler/result-release.ts"]);
});

// ---- 끝난 입력의 결과 정리 ----

const endings = (...owners: string[]) => ({ ended: () => ({ known: true as const, value: owners }) });
const pend = (dir: string, ref: string) => renameSync(fileOf(dir, ref), join(dir, `.${ref.slice(8)}.partial`));

test("결과 정리: 끝난 입력의 결과는 가린 것과 임시 사본까지 지우고, 다른 입력의 결과와 질문·답 글은 남긴다", () => {
  const { backend, dir } = store();
  const owner = randomUUID();
  const plain = kept(backend, report(RESULT, { owner }));
  const masked = kept(backend, report(MASKABLE, { owner }));
  const partial = kept(backend, report(SPLIT, { owner }));
  const others = kept(backend, report(RESULT));
  const othersPartial = kept(backend, report(RESULT));
  const body = new TextEncoder().encode("글");
  const digest = new Bun.CryptoHasher("sha256").update(body).digest("hex");
  const brief = storeBrief(backend, { owner, retryKey: "k", body, now: NOW, expiresAt: NOW + HOUR });
  const reply = storeReply(backend, { outputJobId: randomUUID(), inputJobId: owner, digest, body, now: NOW, expiresAt: NOW + HOUR });
  if (brief.status !== "stored" || reply.status !== "stored") throw new Error("준비");
  pend(dir, partial.ref);
  pend(dir, othersPartial.ref);
  const mine = [plain.ref, masked.ref, partial.ref];
  // 장부에 적힌 참조라 고아 정리는 나이와 상관없이 남긴다.
  expect(sweepStored(backend, { keep: [...mine, others.ref], before: NOW + 1_000 * HOUR })).toMatchObject({ deleted: [] });
  const answer = sweepResults(backend, { now: NOW }, endings(randomUUID(), owner));
  if (answer.status !== "ok") throw new Error(answer.status);
  expect([[...answer.deleted].sort(), answer.failed, answer.unverified]).toEqual([mine.sort(), [], []]);
  expect(readdirSync(dir).sort()).toEqual([others.ref.slice(8), brief.ref.slice(8), reply.ref.slice(8), `.${othersPartial.ref.slice(8)}.partial`].sort());
});

test("결과 정리: 끝난 입력을 모르면(모름·던짐·꼴 밖) 아무것도 지우지 않고 unknown(ledger), 보관소를 읽지 못하면 unknown(store)이다", () => {
  const { backend, dir } = store();
  const input = report(RESULT);
  const { ref } = kept(backend, input);
  const broken = [
    () => ({ known: false }),
    () => ({ known: true, value: "all" }),
    () => ({ known: true, value: [input.owner, "x"] }),
    () => {
      throw new Error("장부");
    },
  ];
  for (const ended of broken) expect(sweepResults(backend, { now: NOW }, { ended } as never), String(ended)).toEqual({ status: "unknown", cause: "ledger" });
  const wrap = (over: Partial<ResultBackend>) => new Proxy(backend, { get: (target, name) => Reflect.get(over, name) ?? Reflect.get(target, name) });
  const down = () => ({ status: "unknown" as const });
  for (const over of [{ sync: down }, { keys: down }, { pendingKeys: down }]) {
    expect(sweepResults(wrap(over), { now: NOW }, endings(input.owner))).toEqual({ status: "unknown", cause: "store" });
  }
  expect(sweepResults(backend, { now: -1 }, endings(input.owner))).toEqual({ status: "invalid" });
  expect(existsSync(fileOf(dir, ref))).toBe(true);
  expect(sweepResults(wrap({ remove: down }), { now: NOW }, endings(input.owner))).toEqual({ status: "ok", deleted: [], failed: [ref], unverified: [] });
  expect(sweepResults(backend, { now: NOW }, endings(input.owner))).toEqual({ status: "ok", deleted: [ref], failed: [], unverified: [] });
});

test("결과 정리: 머리가 손상돼 누구의 것인지 모르는 기록은 남기고 unverified로 알린다", () => {
  const { backend, dir } = store();
  const input = report(MASKABLE);
  const { ref } = kept(backend, input);
  writeFileSync(fileOf(dir, ref), readFileSync(fileOf(dir, ref)).subarray(0, 40));
  expect(listStored(backend)).toEqual({ status: "ok", entries: [{ ref, state: "damaged" }] });
  expect(sweepResults(backend, { now: NOW }, endings(input.owner))).toEqual({ status: "ok", deleted: [], failed: [], unverified: [ref] });
  expect(existsSync(fileOf(dir, ref))).toBe(true);
});
