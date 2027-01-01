// 지식 글의 판(src/supervisor/knowledge/knowledge.ts). 현관의 답은 이 시험이 지어낸 조각이다. 실제 연결과 도구를 지나는 길은 test/e2e/diagnosis-roundtrip.test.ts가 본다.
import { expect, test } from "bun:test";
import type { KnowledgeFetch, KnowledgePiece } from "../../../src/contract/v2/index.ts";
import type { KnowledgePieceOutcome } from "../../../src/supervisor/frontdoor/link.ts";
import { createKnowledge, KNOWLEDGE_ATTEMPTS_PER_POSITION, KNOWLEDGE_BUDGET_MS, KNOWLEDGE_FIRST_WAIT_MS, type KnowledgeNote } from "../../../src/supervisor/knowledge/knowledge.ts";
import { GITHUB_TOKEN } from "../../secret-scan/plants.ts";
import { importersInSrc } from "../frontdoor/symbol-uses.ts";
import { bundleBytes, CHUNK, commitOf, fullPages, type Page, pieceOf } from "./bundle.ts";

const [A, B] = [commitOf("a"), commitOf("b")];
const PAGES: readonly Page[] = [["INDEX.md", "# 색인"], ["runbooks/disk.md", "디스크를 비운다"]];
const ONE = { id: "session-1", generation: 1 };
const TWO = { id: "session-2", generation: 2 };
const ROOM = 50_000;
type Answer = KnowledgePieceOutcome | Promise<KnowledgePieceOutcome>;
type Respond = (asked: KnowledgeFetch, nth: number, options: { waitMs?: number; signal?: AbortSignal }) => Answer;
const chunk = (piece: KnowledgePiece): KnowledgePieceOutcome => ({ answered: true, piece });
const serve = (commit: string, bytes: Uint8Array): Respond => ({ offset }) => chunk(pieceOf(commit, bytes, offset));
const refuse = (reason: "not_configured" | "read_failed" | "too_large" | "changed"): Respond => () => chunk({ state: "unavailable", reason });

function rig(respond: Respond) {
  const state = { respond, linked: true, elapsed: 0 };
  const asked: KnowledgeFetch[] = [];
  const waits: (number | undefined)[] = [];
  const notes: KnowledgeNote[] = [];
  const timers = new Set<{ ms: number; fire: () => void }>();
  const link = {
    fetchKnowledgePiece: async (ask: KnowledgeFetch, options: { waitMs?: number; signal?: AbortSignal } = {}) => {
      asked.push(ask);
      waits.push(options.waitMs);
      return state.respond(ask, asked.length, options);
    },
  };
  const knowledge = createKnowledge({
    link: () => (state.linked ? link : undefined),
    elapsed: () => state.elapsed,
    setTimer: (ms, fire) => {
      const timer = { ms, fire };
      timers.add(timer);
      if (ms === 0) queueMicrotask(fire);
      return () => void timers.delete(timer);
    },
    observe: (note) => void notes.push(note),
  });
  return { state, asked, waits, notes, timers, knowledge };
}

test("상한 바로 안의 묶음(파일 64개, 262,144바이트, 9,000자)을 첫 답의 커밋으로 여덟 번에 이어 받는다. 기록에는 결과와 두 수뿐이다", async () => {
  const pages = fullPages(A);
  const bytes = bundleBytes(A, pages);
  expect([pages.length, bytes.length, [...pages[1]![1]].length]).toEqual([64, 262_144, 9_000]);
  const r = rig(serve(A, bytes));
  const chosen = await r.knowledge.choose(ONE, ROOM);
  expect(chosen).toMatchObject({ stale: null, edition: { commit: A, leftOut: [] } });
  expect(chosen!.edition.files.map(({ path, text }) => [path, text])).toEqual(pages.map((page) => [...page]));
  expect(r.asked).toEqual(Array.from({ length: 8 }, (_, n) => ({ commit: n === 0 ? null : A, offset: n * CHUNK })));
  expect(r.notes).toEqual([{ result: "ok", files: 64, bytes: 262_144 }]);
});

test("조각이 뒤섞이거나 digest가 다르면 판이 되지 않는다", async () => {
  const bytes = bundleBytes(A, fullPages(A));
  const other = bundleBytes(B, fullPages(B));
  const at = (offset: number, over: object = {}) => chunk({ ...pieceOf(A, bytes, offset), ...over } as KnowledgePiece);
  const cases: [string, Respond][] = [
    ["다른 묶음의 둘째 조각", ({ offset }) => (offset === 0 ? at(0) : chunk(pieceOf(B, other, offset)))],
    ["커밋만 같은 다른 묶음", ({ offset }) => (offset === 0 ? at(0) : chunk({ ...pieceOf(B, other, offset), commit: A } as KnowledgePiece))],
    ["앞 위치의 조각", ({ offset }) => at(Math.max(0, offset - CHUNK))],
    ["크기가 바뀜", ({ offset }) => at(offset, offset === 0 ? {} : { total: bytes.length - 1 })],
    ["digest가 다름", ({ offset }) => at(offset, { bundle_digest: "e".repeat(64) })],
    ["덜 찬 조각", ({ offset }) => at(offset, { chunk_b64url: Buffer.from(bytes.subarray(offset, offset + 100)).toString("base64url") })],
    ["크기를 넘는 조각", () => at(0, { total: 100 })],
  ];
  for (const [name, respond] of cases) {
    const r = rig(respond);
    expect([name, await r.knowledge.choose(ONE, ROOM), r.notes]).toEqual([name, null, [{ result: "bundle_mismatch", files: 0, bytes: 0 }]]);
  }
});

test("꼴이 어긋난 묶음은 판이 되지 않고, 상한과 경로의 꼴 바로 안은 된다", async () => {
  const text = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
  const base = { v: 1, commit: A, files: [{ path: "INDEX.md", text: "가" }], left_out: [] as object[] };
  const files = (...paths: string[]) => ({ ...base, files: paths.map((path) => ({ path, text: "가" })) });
  const many = (n: number) => Array.from({ length: n }, (_, i) => `runbooks/${String(i).padStart(3, "0")}.md`);
  const broken: [string, Uint8Array][] = [
    ["JSON이 아님", text("{")],
    ["UTF-8이 아님", new Uint8Array([...text(base).subarray(0, -3), 0xff, 0x5d, 0x7d])],
    ["BOM", new Uint8Array([0xef, 0xbb, 0xbf, ...text(base)])],
    ["배열", text([])],
    ["판", text({ ...base, v: 2 })],
    ["다른 커밋", text({ ...base, commit: B })],
    ["더한 칸", text({ ...base, note: "x" })],
    ["파일에 더한 칸", text({ ...base, files: [{ path: "INDEX.md", text: "가", mode: 1 }] })],
    ["빠진 칸", text({ v: 1, commit: A, files: [] })],
    ["칸의 차례", text({ v: 1, commit: A, left_out: [], files: [] })],
    ["거듭된 칸", text(`{"v":1,"commit":"${A}","files":[],"files":[],"left_out":[]}`)],
    ["다른 표기", text(JSON.stringify(base).replace("가", "\\uac00"))],
    ["공백", text(`${JSON.stringify(base)}\n`)],
    ["글이 글자가 아님", text({ ...base, files: [{ path: "INDEX.md", text: 1 }] })],
    ["짝 없는 서로게이트", text(`{"v":1,"commit":"${A}","files":[{"path":"INDEX.md","text":"\\ud800"}],"left_out":[]}`)],
    ["9,001자", text({ ...base, files: [{ path: "INDEX.md", text: "가".repeat(9_001) }] })],
    ["65개", text(files(...many(65)))],
    ["빠진 것까지 65개", text({ ...files(...many(64)), left_out: [{ path: "skills/a.md", reason: "too_large" }] })],
    ["차례가 거꾸로", text(files("runbooks/b.md", "runbooks/a.md"))],
    ["거듭된 경로", text(files("runbooks/a.md", "runbooks/a.md"))],
    ["두 목록에 함께", text({ ...files("runbooks/a.md"), left_out: [{ path: "runbooks/a.md", reason: "too_large" }] })],
    ["모르는 까닭", text({ ...base, left_out: [{ path: "runbooks/a.md", reason: "withheld" }] })],
    ...["README.md", "index.md", "docs/a.md", "runbooks/a.txt", "runbooks", "runbooks/../secrets.md", "runbooks/./a.md", "runbooks//a.md", "/runbooks/a.md", "INDEX.md/a.md", ""].map((path): [string, Uint8Array] => [`경로 ${path}`, text(files(path))]),
  ];
  for (const [name, bytes] of broken) {
    const r = rig(serve(A, bytes));
    expect([name, await r.knowledge.choose(ONE, ROOM), r.notes.map(({ result }) => result)]).toEqual([name, null, ["bundle_malformed"]]);
  }
  const fine: object[] = [
    { ...base, files: [{ path: "INDEX.md", text: "😀".repeat(9_000) }] },
    { ...files(...many(63)), left_out: [{ path: "skills/a.md", reason: "not_utf8" }] },
    files("INDEX.md", "lessons/a.md", "runbooks/깊은/곳/글.md", "skills/a/b.md"),
    { ...base, files: [] },
  ];
  for (const [n, value] of fine.entries()) expect([n, (await rig(serve(A, text(value))).knowledge.choose(ONE, ROOM))?.stale]).toEqual([n, null]);
});

test("changed는 처음부터 한 번만 다시 묻고, 시간 초과는 같은 위치를 상한까지만 다시 묻는다. 예산과 부르는 쪽의 남은 시간을 넘겨 묻지 않는다", async () => {
  const bytes = bundleBytes(A, fullPages(A));
  const moved = rig(({ offset }, nth) => (nth === 2 ? chunk({ state: "unavailable", reason: "changed" }) : chunk(pieceOf(A, bytes, offset))));
  expect((await moved.knowledge.choose(ONE, ROOM))?.stale).toBeNull();
  expect(moved.asked.slice(0, 4)).toEqual([{ commit: null, offset: 0 }, { commit: A, offset: CHUNK }, { commit: null, offset: 0 }, { commit: A, offset: CHUNK }]);
  const always = rig(refuse("changed"));
  expect([await always.knowledge.choose(ONE, ROOM), always.asked.length, always.notes[0]!.result]).toEqual([null, 2, "changed"]);

  const silent = rig(() => ({ answered: false, cause: "timeout" }));
  expect([await silent.knowledge.choose(ONE, ROOM), silent.asked.length]).toEqual([null, KNOWLEDGE_ATTEMPTS_PER_POSITION]);
  const cut = rig(() => ({ answered: false, cause: "disconnected" }));
  expect([await cut.knowledge.choose(ONE, ROOM), cut.asked.length]).toEqual([null, 1]);

  for (const [room, budget] of [[ROOM, KNOWLEDGE_BUDGET_MS], [12_000, 12_000]] as const) {
    const slow = rig((_, nth) => ((slow.state.elapsed += nth === 1 ? 10_000 : budget), { answered: false, cause: "timeout" }));
    expect([await slow.knowledge.choose(ONE, room), slow.waits, slow.notes[0]!.result]).toEqual([null, [budget, budget - 10_000], "budget"]);
  }
  const late = rig(serve(A, bytes));
  expect([await late.knowledge.choose(ONE, 0), late.asked]).toEqual([null, []]);
  const alone = rig(serve(A, bytes));
  alone.state.linked = false;
  expect([await alone.knowledge.choose(ONE, ROOM), alone.notes[0]!.result]).toEqual([null, "disconnected"]);
});

test("한 세션은 처음 고른 판을 끝까지 쓰고 다시 묻지 않는다. 다음 세션은 새로 읽고, 읽지 못하면 앞 판과 그 까닭이다. 모름은 굳지 않는다", async () => {
  const r = rig(refuse("read_failed"));
  expect(await r.knowledge.choose(ONE, ROOM)).toBeNull();
  r.state.respond = serve(A, bundleBytes(A, PAGES));
  const first = await r.knowledge.choose(ONE, ROOM);
  r.state.respond = serve(B, bundleBytes(B, PAGES));
  expect((await r.knowledge.choose(ONE, ROOM))!.edition).toBe(first!.edition);
  expect(r.asked).toHaveLength(2);
  // 같은 ID여도 세대가 다르면 다른 세션이다.
  expect(await r.knowledge.choose({ ...ONE, generation: 2 }, ROOM)).toMatchObject({ stale: null, edition: { commit: B } });
  r.state.respond = refuse("too_large");
  expect(await r.knowledge.choose({ ...TWO, generation: 3 }, ROOM)).toMatchObject({ stale: "too_large", edition: { commit: B } });
  r.state.respond = serve(A, bundleBytes(A, PAGES));
  expect(await r.knowledge.choose({ ...TWO, generation: 3 }, ROOM)).toMatchObject({ stale: "too_large", edition: { commit: B } });
});

test("같은 세션이 함께 물으면 현관에는 한 번 묻고 같은 판을 받는다. 얹힌 호출은 자기 시간이 다하면 먼저 모름으로 끝난다", async () => {
  const gate = Promise.withResolvers<void>();
  const bytes = bundleBytes(A, PAGES);
  const r = rig(async () => (await gate.promise, chunk(pieceOf(A, bytes, 0))));
  const [first, second, hurried] = [r.knowledge.choose(ONE, ROOM), r.knowledge.choose(ONE, ROOM), r.knowledge.choose(ONE, 5_000)];
  [...r.timers].find(({ ms }) => ms === 5_000)!.fire();
  expect(await hurried).toBeNull();
  gate.resolve();
  const [a, b] = await Promise.all([first, second]);
  expect([a!.edition === b!.edition, a!.edition.commit, r.asked.length]).toEqual([true, A, 1]);
});

test("세션의 첫 물음은 4초 안에 모름으로 끝나고 읽기는 이어진다. 같은 세션의 다음 물음은 그 읽기를 끝까지 기다려 받고, 다음 세션의 첫 물음은 다시 짧게 기다린다", async () => {
  expect(KNOWLEDGE_FIRST_WAIT_MS).toBeLessThanOrEqual(4_000);
  const gate = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const bytes = bundleBytes(A, PAGES);
  const r = rig(async (_, __, { signal }) => (signals.push(signal!), await gate.promise, chunk(pieceOf(A, bytes, 0))));
  const limits = () => [...r.timers].map(({ ms }) => ms);
  const first = r.knowledge.choose(ONE, ROOM);
  expect(limits()).toEqual([KNOWLEDGE_FIRST_WAIT_MS]);
  const [brief] = r.timers;
  r.timers.delete(brief!);
  brief!.fire();
  expect([await first, signals[0]!.aborted, r.notes]).toEqual([null, false, []]);
  const second = r.knowledge.choose(ONE, ROOM);
  expect(limits()).toEqual([ROOM]);
  gate.resolve();
  expect([(await second)!.edition.commit, r.asked.length, limits()]).toEqual([A, 1, []]);
  r.state.respond = () => new Promise(() => {});
  void r.knowledge.choose(TWO, ROOM);
  void r.knowledge.choose(TWO, ROOM);
  expect(limits()).toEqual([KNOWLEDGE_FIRST_WAIT_MS, ROOM]);
  // 부르는 쪽의 남은 시간이 더 짧으면 그만큼만이다.
  void r.knowledge.choose({ ...TWO, generation: 3 }, 1_000);
  expect(limits().at(-1)).toBe(1_000);
});

test("새 세션은 앞 세션이 읽던 것을 이어받지 않고 버린다: 지우는 병합보다 먼저 시작한 읽기로 지운 글을 고르지 않는다", async () => {
  const gate = Promise.withResolvers<void>();
  const old = bundleBytes(A, PAGES);
  const signals: AbortSignal[] = [];
  const r = rig(async (_, __, { signal }) => (signals.push(signal!), await gate.promise, chunk(pieceOf(A, old, 0))));
  const before = r.knowledge.choose(ONE, ROOM);
  await Bun.sleep(0);
  r.state.respond = serve(B, bundleBytes(B, [["INDEX.md", "지운 뒤"]]));
  const after = await r.knowledge.choose(TWO, ROOM);
  gate.resolve();
  expect([await before, signals[0]!.aborted, after!.edition.commit]).toEqual([null, true, B]);
  expect((await r.knowledge.choose(TWO, ROOM))!.edition.commit).toBe(B);
  expect(r.notes.map(({ result }) => result).sort()).toEqual(["cancelled", "ok"]);
});

test("앞 세션의 읽기가 끝나 가는 어느 순간에 새 세션이 물어도, 버린 읽기는 판이 되지 않는다", async () => {
  const before = new Set<number>();
  for (let ticks = 0; ticks < 40; ticks += 1) {
    const r = rig(serve(A, bundleBytes(A, PAGES)));
    void r.knowledge.choose(ONE, ROOM);
    for (let i = 0; i < ticks; i += 1) await Promise.resolve();
    const finished = r.notes.length;
    before.add(finished);
    r.state.respond = refuse("read_failed");
    // 먼저 끝난 읽기만 앞 판이 된다.
    const after = await r.knowledge.choose(TWO, ROOM);
    expect([ticks, after?.edition.commit ?? null, r.notes.slice(finished).map(({ result }) => result).sort()]).toEqual([ticks, finished === 1 ? A : null, finished === 1 ? ["read_failed"] : ["cancelled", "read_failed"]]);
  }
  expect([...before]).toEqual([0, 1]);
});

test("끝 차례에 읽던 것을 버리고 더 묻지 않는다", async () => {
  const r = rig((_, __, { signal }) => new Promise((resolve) => signal!.addEventListener("abort", () => resolve({ answered: false, cause: "timeout" }))));
  const waiting = r.knowledge.choose(ONE, ROOM);
  await Bun.sleep(0);
  r.knowledge.stop();
  expect([await waiting, await r.knowledge.choose(TWO, ROOM), r.asked.length]).toEqual([null, null, 1]);
});

test("비밀은 판을 짓기 전에 가리고, 가릴 자리를 짚지 못한 파일과 경로에 비밀이 든 파일만 뺀다. 원문은 판에도 기록에도 없다", async () => {
  // 쪼갠 자격은 가릴 자리를 짚지 못한다.
  const split = (GITHUB_TOKEN.match(/.{1,9}/g) ?? []).map((part) => `"${part}"`).join(" + ");
  const pages: Page[] = [["INDEX.md", "# 색인"], ["lessons/masked.md", `토큰은 ${GITHUB_TOKEN} 이다`], ["lessons/split.md", split], [`runbooks/${GITHUB_TOKEN}.md`, "이름이 비밀"], ["skills/plain.md", "평범한 글"]];
  const r = rig(serve(A, bundleBytes(A, pages, [["runbooks/long.md", "too_large"]])));
  const { edition } = (await r.knowledge.choose(ONE, ROOM))!;
  expect(edition.files.map(({ path, text }) => [path, text])).toEqual([["INDEX.md", "# 색인"], ["lessons/masked.md", expect.stringMatching(/^토큰은 \[masked:[a-z_]+\] 이다$/)], ["skills/plain.md", "평범한 글"]]);
  expect(edition.leftOut).toEqual([{ path: "runbooks/long.md", reason: "too_large" }, { path: "lessons/split.md", reason: "withheld" }, { path: null, reason: "withheld" }]);
  expect(JSON.stringify([edition, r.notes])).not.toContain(GITHUB_TOKEN.slice(0, 9));
  expect(r.notes).toEqual([{ result: "ok", files: 3, bytes: expect.any(Number) }]);
});

test("글을 검사하는 사이 이벤트 루프를 돌려준다", async () => {
  const r = rig(serve(A, bundleBytes(A, fullPages(A))));
  let reads = 0;
  Object.defineProperty(r.state, "elapsed", { get: () => (reads += 1) * 10 });
  expect((await r.knowledge.choose(ONE, ROOM))!.edition.files).toHaveLength(64);
  expect([...r.timers].filter(({ ms }) => ms === 0).length).toBeGreaterThan(10);
});

test("판을 짓는 모듈은 찾기 도구와 조립만 들이고, 장부와 파일에 닿지 않는다", async () => {
  const path = "src/supervisor/knowledge/knowledge.ts";
  expect(await importersInSrc(path)).toEqual(["src/supervisor/memory/search-memory.ts", "src/supervisor/runtime/boot.ts"]);
  const imports = [...(await Bun.file(new URL(`../../../${path}`, import.meta.url)).text()).matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
  expect(imports).toEqual(["node:crypto", "../../contract/v2/index.ts", "../../secret-scan/scan.ts", "../frontdoor/link.ts"]);
});

test("main을 따로 읽어도 세션의 판, 쥔 판, 첫 물음의 기다림, 기록이 바뀌지 않고, 세션은 그 읽기를 이어받지 않는다", async () => {
  const r = rig(serve(A, bundleBytes(A, PAGES)));
  expect((await r.knowledge.latest())?.commit).toBe(A);
  expect(r.notes).toEqual([]);
  // 쥔 판이 되지 않았다: 세션이 읽지 못하면 앞 판이 없다.
  r.state.respond = refuse("read_failed");
  expect(await r.knowledge.choose(ONE, ROOM)).toBeNull();

  r.state.respond = serve(A, bundleBytes(A, PAGES));
  expect((await r.knowledge.choose(ONE, ROOM))?.edition.commit).toBe(A);
  // main이 움직인 뒤 따로 읽는 중에 새 세션이 묻는다.
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  r.state.respond = async ({ offset }) => (await gate, chunk(pieceOf(A, bundleBytes(A, PAGES), offset)));
  const old = r.knowledge.latest();
  r.state.respond = serve(B, bundleBytes(B, PAGES));
  const from = r.asked.length;
  expect((await r.knowledge.choose(TWO, ROOM))?.edition.commit).toBe(B);
  expect(r.asked.length).toBe(from + 1);
  release();
  expect((await old)?.commit).toBe(A);
  expect((await r.knowledge.choose(TWO, ROOM))?.edition.commit).toBe(B);
  expect(await r.knowledge.latest()).toMatchObject({ commit: B });

  r.state.respond = refuse("read_failed");
  expect(await r.knowledge.latest()).toBeNull();
  r.knowledge.stop();
  r.state.respond = serve(B, bundleBytes(B, PAGES));
  const asked = r.asked.length;
  expect([await r.knowledge.latest(), r.asked.length]).toEqual([null, asked]);
});
