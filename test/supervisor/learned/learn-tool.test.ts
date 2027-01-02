// 본체의 도구 learn(learned/learn-tool.ts)을 실제 장부와 실제 파일로 본다. 원문은 가짜 요청기가 주고, 읽는 사이에 일어나는 일은 그 요청기의 hook으로 만든다.
// 기대값의 근거: 도구의 거절 이름과 차례, 장부의 취소와 잊기, 지식 저장소의 줄의 꼴. 문장은 모두 지어낸 것이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { LEARN_PER_INPUT, LEARN_RETENTION_MS, LEARN_WAITING_MAX, type Ledger } from "../../../src/ledger/index.ts";
import { frontDoorOriginOf } from "../../../src/supervisor/frontdoor/effects.ts";
import type { SourceRead } from "../../../src/supervisor/frontdoor/sources.ts";
import type { Edition, Knowledge } from "../../../src/supervisor/knowledge/knowledge.ts";
import { sentencesIn } from "../../../src/supervisor/learned/file-lines.ts";
import { openLearnedFiles } from "../../../src/supervisor/learned/files.ts";
import { createLearnTool, LEARN, LEARN_LIST_MAX, type LearnAnswer } from "../../../src/supervisor/learned/learn-tool.ts";
import { createLearnedSweep } from "../../../src/supervisor/learned/sweep.ts";
import { type LearnedPorts, LEARNED_PAGE } from "../../../src/supervisor/learned/types.ts";
import { createSearchMemory, SEARCH_ANSWER_BY_MS, SEARCH_MEMORY } from "../../../src/supervisor/memory/search-memory.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { beginSession, digest, id, must, NOW, open, ready, tempDir, tempPath } from "../../ledger/helpers.ts";
import { GITHUB_TOKEN } from "../../secret-scan/plants.ts";
import { ask, DAY, forget, HOUR } from "../memos/memo-world.ts";
import { rowOf } from "./learned-world.ts";

const SAID = "노란 온실의 물탱크는 매주 화요일에 채운다";
const FACT = { sentence: SAID, kind: "fact", basis: [SAID] };
const REPEAT = "우리 집 규칙을 하나 더 알려 줄게";
const RUNBOOK = "runbooks/greenhouse.md";
const HEAD = "# 대화에서 배운 것\n\n봇이 아침마다 이 파일에 줄을 더하고 뺍니다. 손으로 고칠 때는 문장만 바꾸고 줄 끝의 번호는 그대로 둡니다.\n\n";
const page = (...lines: (readonly [noteId: string, sentence: string])[]) => ({ path: LEARNED_PAGE, text: HEAD + lines.map(([noteId, sentence]) => `- ${sentence} (사실, 관리자의 말, 2027-01-15) <!-- ${noteId} -->\n`).join("") });
const UNKNOWN: LearnAnswer = { outcome: "unknown", tool: LEARN };
const refused = (reason: string, field: string | null = null) => ({ outcome: "refused", tool: LEARN, reason, field }) as LearnAnswer;

interface Typed { readonly request: string; readonly quoted?: readonly string[]; readonly record?: readonly string[] }

function world({ path = tempPath() } = {}) {
  const dir = tempDir();
  const time = { now: NOW, mono: 0 };
  const state = { fail: "", nth: 0, edition: null as Edition | null, source: true };
  const at = (point: string) => {
    if (point === state.fail && (state.nth === 0 || (state.nth -= 1) === 0)) throw Object.assign(new Error(SAID), { code: "SQLITE_IOERR" });
  };
  const ledger = ready(open(path, { clock: () => time.now, faults: { at } }));
  const files = openLearnedFiles(dir, createFileResultBackend);
  const typed = new Map<string, Typed>();
  const hook = { read: (_: string): SourceRead | void => {}, put: (_: string) => {} };
  const seen = { logs: [] as [string, object][], reads: [] as string[], waits: [] as unknown[], lent: [] as Uint8Array[] };
  const ports = {
    ledger,
    files: { ...files, put: (name: string, bytes: Uint8Array) => (files.put(name, bytes) ? (hook.put(name), true) : false) },
    originOf: frontDoorOriginOf,
    clock: { peek: () => ({ state: "ok" as const, at: time.now }) },
    monoNow: () => time.mono,
    setTimer: () => () => {},
    random: { bytes: (length: number) => crypto.getRandomValues(new Uint8Array(length)) },
    source: () =>
      state.source
        ? {
            read: async (requestId: string, options?: { deadlineMs?: number }): Promise<SourceRead> => {
              seen.reads.push(requestId);
              seen.waits.push(options?.deadlineMs);
              await Promise.resolve();
              const told = hook.read(requestId);
              if (told) return told;
              // 요청기가 받는 두 판과 같은 칸과 차례다.
              const { request, quoted = [], record } = typed.get(requestId)!;
              const bytes = new TextEncoder().encode(JSON.stringify(record === undefined ? { v: 1, request, quoted } : { v: 2, request, quoted, record }));
              seen.lent.push(bytes);
              return { kind: "complete", bytes };
            },
          }
        : null,
    knowledge: () => ({ chosen: () => state.edition }) as unknown as Knowledge,
    log: (event: string, fields: object) => void seen.logs.push([event, fields]),
  } satisfies LearnedPorts;
  const tool = createLearnTool(ports);
  let session: ReturnType<typeof beginSession> | undefined;
  let seq = 0;
  // 말 하나를 받아 처리하는 중으로 둔다.
  const say = (content: string | Typed = SAID, { fresh = false, source = "admin" as "admin" | "alert" } = {}) => {
    const said = source === "admin" ? ask(ledger, time.now) : { owner: id(), sourceRef: `source-store/${id()}` };
    if (source === "alert") must(ledger.applyFrontDoorInput({ sender: "front-door", jobId: said.owner, requestDigest: digest(said.owner), stopGeneration: 0, source, sourceRef: { ref: said.sourceRef, digest: digest("source"), expiresAt: time.now + DAY }, now: time.now }));
    if (fresh || session === undefined) session = beginSession(ledger, { now: time.now, ...(session === undefined ? {} : { previous: session }) });
    must(ledger.setProcessedSeq({ sessionId: session.sessionId, processedSeq: (seq += 1) }));
    typed.set(said.owner, typeof content === "string" ? { request: content } : content);
    now = said.owner;
    const read = ledger.liveSession();
    if (read.known && read.value !== null) live = { id: read.value.sessionId, generation: read.value.generation };
    return { ...said, runId: session.runId, sessionId: session.sessionId };
  };
  let now: string | null = null;
  let live = { id: "", generation: 0 };
  const facts = (over: object = {}) => ({ runId: session!.runId, session: live, inputJobId: now, callId: id(), receivedAt: time.now, ...over });
  const call = async (args: unknown, { waited = 0, connected = () => true, over = {}, using = tool }: { waited?: number; connected?: () => boolean; over?: object; using?: typeof tool } = {}) =>
    (await using.handlers[LEARN]!(facts(over), args, waited, connected)) as LearnAnswer;
  const saved = async (args: object = {}) => {
    const answer = await call({ ...FACT, ...args });
    if (answer.outcome !== "ok" || answer.did !== "saved") throw new Error(JSON.stringify(answer));
    return answer;
  };
  const listed = async () => {
    const answer = await call({ list: true });
    if (answer.outcome !== "ok" || answer.did !== "listed") throw new Error(JSON.stringify(answer));
    return answer;
  };
  // 표의 줄 수(닫힌 것도)와 파일.
  const kept = () => {
    const copy = join(tempDir(), "rows.db");
    must(ledger.createSnapshot({ path: copy, maxBytes: 64 * 1024 * 1024 }));
    const db = new Database(copy);
    try {
      return { rows: (db.query("SELECT COUNT(*) AS n FROM learned_notes").get() as { n: number }).n, files: files.list()!.length };
    } finally {
      db.close();
    }
  };
  const textOf = (noteId: string) => {
    const read = files.read(noteId);
    return read.status === "ok" ? new TextDecoder().decode(read.bytes) : read.status;
  };
  const edition = (...pages: { path: string; text: string }[]) => void (state.edition = { commit: "c".repeat(40), files: pages, leftOut: [] });
  return { path, dir, time, state, ledger, files, hook, seen, ports, tool, say, facts, call, saved, listed, kept, textOf, edition, row: (noteId: string) => rowOf(ledger, noteId) };
}
type World = ReturnType<typeof world>;
const NONE = { rows: 0, files: 0 };

test("관리자가 직접 한 말을 저장하면 파일에는 문장, 장부에는 번호와 근거와 때가 남고, 글과 지문은 그 파일 밖에 없다. 빌린 원문은 지운다", async () => {
  const w = world();
  const said = w.say();
  w.time.now += HOUR;
  const answer = await w.saved();
  // 말을 받은 때(2027-01-15 17:00 한국)부터 30일이다.
  expect(answer).toEqual({ outcome: "ok", tool: LEARN, did: "saved", note_id: answer.note_id, grade: "said", used_before_merge: true, expires_on: "2027-02-14", replaces: null });
  const index = w.ledger.peekLearned({ now: w.time.now });
  expect(index.known && index.value.entries).toMatchObject([{ noteId: answer.note_id, kind: "fact", grade: "said", sessionId: said.sessionId, saidAt: NOW, learnedAt: NOW + HOUR, expiresAt: NOW + LEARN_RETENTION_MS, sources: [said.owner], replaces: null }]);
  expect([w.textOf(answer.note_id), w.kept()]).toEqual([SAID, { rows: 1, files: 1 }]);
  expect(w.seen.logs).toEqual([["learn", { tool: LEARN, did: "saved", reason: null }]]);
  expect(w.seen.lent.map((bytes) => bytes.every((byte) => byte === 0))).toEqual([true]);
  const stored = readdirSync(dirname(w.path)).filter((name) => name.startsWith(basename(w.path))).map((name) => readFileSync(join(dirname(w.path), name)));
  for (const secret of [SAID, digest(SAID), Buffer.from(digest(SAID), "hex")]) expect(stored.some((bytes) => bytes.includes(secret))).toBe(false);
});

test("병합 전에 쓰는 것은 관리자의 말에서 온 사실과 규칙뿐이다", async () => {
  for (const [kind, used] of [["fact", true], ["rule", true], ["preference", false], ["cause", false]] as const) {
    const w = world();
    w.say();
    expect([kind, (await w.saved({ kind })).used_before_merge]).toEqual([kind, used]);
  }
  const w = world();
  w.say("응, 맞아");
  expect(await w.saved({ basis: ["응, 맞아"] })).toMatchObject({ grade: "arranged", used_before_merge: false });
});

test("앞의 두 말까지 근거가 되고, 기한은 근거 가운데 가장 이른 말부터다. 직접 한 말로 판정하면 더 앞의 말은 읽지 않는다", async () => {
  const w = world();
  const far = w.say("셋 앞의 말이라 근거가 되지 못한다");
  w.time.now += HOUR;
  const first = w.say();
  w.time.now += DAY;
  const second = w.say("다른 이야기를 하자");
  const third = w.say(REPEAT);
  const answer = await w.saved({ basis: [SAID, REPEAT] });
  expect(w.seen.reads).toEqual([third.owner, second.owner, first.owner]);
  const index = w.ledger.peekLearned({ now: w.time.now });
  expect(index.known && index.value.entries[0]).toMatchObject({ noteId: answer.note_id, sources: [third.owner, first.owner], saidAt: NOW + HOUR });
  expect(await w.call({ ...FACT, basis: ["셋 앞의 말이라 근거가 되지 못한다"] })).toEqual(refused("basis_not_found", "basis"));
  expect(w.seen.reads).not.toContain(far.owner);
  w.seen.reads.length = 0;
  w.hook.read = (requestId) => (requestId === third.owner ? undefined : { kind: "unavailable" });
  expect(await w.call({ ...FACT, sentence: REPEAT, basis: [REPEAT] })).toMatchObject({ did: "saved" });
  expect(w.seen.reads).toEqual([third.owner]);
});

test("지금 말에는 인용으로만 있어도 앞의 말에서 직접 했으면 직접 한 말이다. 그 앞의 말을 읽지 못하면 등급을 낮추지 않고 모름이다", async () => {
  const w = world();
  const first = w.say();
  const now = w.say(`"${SAID}" 이렇게 적어 둬`);
  expect(await w.saved()).toMatchObject({ grade: "said", used_before_merge: true });
  expect(w.seen.reads).toEqual([now.owner, first.owner]);
  const before = w.kept();
  w.hook.read = (requestId) => (requestId === first.owner ? { kind: "unavailable" } : undefined);
  expect([await w.call(FACT), w.kept()]).toEqual([UNKNOWN, before]);
});

test("꼴이 틀린 인자와 저장하지 않는 문장은 까닭과 칸으로 거절하고, 원문을 읽지도 아무것도 남기지도 않는다", async () => {
  const w = world();
  w.say();
  const long = (size: number) => "가".repeat(size);
  const cases: [args: unknown, reason: string, field: string | null][] = [
    ["문장", "malformed_argument", null],
    [[], "malformed_argument", null],
    [{}, "malformed_argument", null],
    [{ ...FACT, grade: "said" }, "unknown_field", "grade"],
    [{ kind: "fact", basis: [SAID] }, "malformed_argument", "sentence"],
    [{ ...FACT, drop: id() }, "malformed_argument", "drop"],
    [{ drop: id(), list: true }, "malformed_argument", "list"],
    [{ drop: id(), kind: "fact" }, "malformed_argument", "kind"],
    [{ list: true, replaces: RUNBOOK }, "malformed_argument", "replaces"],
    [{ list: false }, "malformed_argument", "list"],
    [{ drop: "방금 것" }, "malformed_argument", "drop"],
    [{ unmark: 3 }, "malformed_argument", "unmark"],
    [{ ...FACT, sentence: 3 }, "malformed_argument", "sentence"],
    [{ ...FACT, kind: "secret" }, "malformed_argument", "kind"],
    [{ ...FACT, basis: SAID }, "malformed_argument", "basis"],
    [{ ...FACT, basis: [] }, "malformed_argument", "basis"],
    [{ ...FACT, basis: [SAID, SAID, SAID, SAID] }, "malformed_argument", "basis"],
    [{ ...FACT, basis: [""] }, "malformed_argument", "basis"],
    [{ ...FACT, basis: [long(301)] }, "malformed_argument", "basis"],
    [{ ...FACT, replaces: "" }, "malformed_argument", "replaces"],
    [{ ...FACT, replaces: long(121) }, "malformed_argument", "replaces"],
    ...["", "   ", long(201), `${SAID}\n둘째 줄`, `${SAID}\u2028`, `${SAID}\u0000`, `${SAID}\u202e`, "\ud800", `${SAID} <!-- x`, `${SAID} --> x`,
      // 꾸밈을 이름 사이에 끼우면 비밀 검사가 이름을 읽지 못하므로, 꾸밈이 든 문장은 이름이 읽히지 않아도 받지 않는다.
      "현관 door_pín은 0000이다", "현관 비밀<u>번호</u>는 0000이다",
      // 저장한 글과 검사한 글이 같아야 한다: 정규화하면 바뀌는 글자가 이름에 붙으면 이름의 끝을 읽지 못하고, 꾸민 수는 숫자로 세지 못한다.
      "현관 PINª 0000이다", "물탱크는 \u115f매일 채운다", "ℹOTP 0000이다", "①Password 0000이다", "현관 핀은 ❶❷❸❹이다", "현관 핀은 ➀➁➂➃이다", "온실은 25℃로 맞춘다", "점검은 ~주말",
      "물탱크는 `탱크-1`이다", "물탱크는 __매일__ 채운다", "물탱크는 ~~매일~~ 채운다", "물탱크는 '매일' 채운다", "물탱크는 “매일” 채운다", "규칙: 물탱크는 매일 채운다", "물탱크 → 온실", "물탱크는 매일 채운다 🌷", "물탱크는 \u200b매일 채운다",
    ].map((sentence): [unknown, string, string] => [{ ...FACT, sentence }, "sentence_not_allowed", "sentence"]),
    // 가려서 통과하는 것도 저장하지 않는다.
    [{ ...FACT, sentence: `온실 토큰은 ${GITHUB_TOKEN} 이다` }, "secret", "sentence"],
    [{ ...FACT, sentence: "온실 접속은 password=tulip42garden 이다" }, "secret", "sentence"],
    // 공통 검사가 꼴을 몰라도 이름이 비밀을 뜻하면 저장하지 않는다. 값의 꼴, 어순, 이름 속의 빈칸을 가리지 않는다.
    ...[
      "온실 문 핀 번호는 0000이다", "현관핀번호는 0000이다", "온실 비밀번호는 tulip42다", "온실 비번: 12-34-56", "온실 와이파이 암호는 red-tulip이다", "패스워드는 tulip!이다", "패스 코드는 튤립이다", "인증 번호 000 000", "인증  번호는 000000이다", "확인_코드는 000000이다",
      "복구 코드는 ab12-cd34다", "백업 코드는 000000이다", "온실 password는 tulip42다", "passcode is 0000", "the passphrase is red-tulip", "otp 000000", "recovery code: 000-000", "verification code is 000000", "backup  code is 000000", "pin-code 0000",
      "공동 현관 비밀번호는 00*00#이다", "비밀번호는 00#00이다", "현관 인증번호는 00/00/00이다", "복구 코드는 00·00·00이다", "온실 비밀 번호는 ０００0이다", "온실 비밀\u200b번호는 0000이다",
      // 값이 없어도 막는다.
      "비밀번호는 분기마다 바꾼다", "비밀번호는 1Password에 둔다", "복구 **코드**는 금고에 둔다", "현관 **비밀**번호는 0000이다", "온실 암**호**는 튤립이다", "현관 암**호**화분0000이다", "현관 암호화분0000이다", "인증/번호는 000000이다", "현관 암호**화분0000**입니다", "현관 암호**화**요일에 바꾼다", "현관 __암__호는 0000이다", "복구 코드는 금고에 둔다", "OTP 앱은 하나만 쓴다", "현관 pass_w_ord는 비워 둔다", "현관 비´밀번호는 0000이다", "현관 PIN№0000이다", "현관 암\u1112\u0332\u1169\u0332화분0000이다", "the p\u0301assword is 0000", "현관 비밀번\u1112**\u1169**는 0000이다", "현관 암\u1112**\u1169**화분0000이다", "현관 암호화분은 비워 둔다", "현관 암호화분-0이다", "현관 비\u0332밀번호는 0000이다", "the **p**assword is 0000", "the **recov**ery code is private", "현관 P**IN**_étage는 0000이다", "현관 o**tp**_code는 0000이다", "현관 비~~밀~~번호는 0000이다", "현관 비~밀번호는 0000이다", "현관 비|밀번호는 0000이다", "현관 ~1차비~밀번호는 0000이다", "현관 비·밀번.호는 비워 둔다", "복/구 코드는 금고에 둔다", "the veri_fica_tion code is private", "back_up_code는 금고에 둔다", "O_T_P_code는 금고에 둔다", "현관 p_i_n number는 비워 둔다",
      // 핀은 숫자가 셋부터다.
      "현관 핀을 0000으로 바꿨다", "현관핀은 0000이다", "현관 핀으론 0000을 쓴다", "현관 핀마저 0000이다", "the PINs are 0000 and 1111", "현관 door_P_I_N은 0000이다", "0000이 현관 핀이다", "현관 핀은 000이다", "0000이 온실 문 PIN이다", "현관 핀은 0*0*0이다", "핀 수가 120개인 커넥터를 쓴다",
      // 토큰과 키는 영문자와 숫자가 섞인 여덟 글자부터다.
      "온실 토큰은 tulip4242다", "온실 API키는 tu-li-p4 이다", "tulip42x 가 시크릿이다", "현관 키마저 tulip1234다", "현관 키조차 tulip1234다", "집마다 둔 키마다 tulip1234를 쓴다", "서비스키는 tulip1234다", "온실 to_ken은 tulip4242다", "온실 **키**는 tulip1234다",
    ].map((sentence): [unknown, string, string] => [{ ...FACT, sentence }, "secret", "sentence"]),
  ];
  for (const [args, reason, field] of cases) expect(await w.call(args), JSON.stringify(args)).toEqual(refused(reason, field));
  expect([w.seen.reads, w.kept()]).toEqual([[], NONE]);
  expect(w.seen.logs).toEqual(cases.map(([, reason]) => ["learn", { tool: LEARN, did: null, reason }]));
  expect(JSON.stringify(w.seen.logs)).not.toMatch(/온실|grade/);
  // 경계는 받는다.
  expect(await w.call({ ...FACT, sentence: `${SAID} ${long(200 - [...SAID].length - 1)}`, replaces: undefined })).toMatchObject({ did: "saved" });
});

test("비밀의 이름과 닮았거나, 토큰, 키, 핀을 값 없이 말한 사실은 저장한다", async () => {
  const facts = [
    "토큰은 한 시간마다 바뀐다", "토큰은 3600초마다 바뀐다", "토큰 상한은 200,000", "키는 node-1에 둔다", "핀 수가 40개인 커넥터를 쓴다", "핀 헤더는 납땜한다", "핀란드 서버는 2027년에 켠다", "암호화는 켜 둔다", "백업 암호화는 AES-256으로 한다",
    "1Password는 365일 쓴다", "장비번호는 1234다", "hotplug 장치는 1234개다", "shipping 서버는 192칸이다", "스키마 판은 release-2027이다", "키보드는 model-2027x다",
    // 꾸밈이 아닌 기호는 받는다.
    "점검은 월~금 9시~18시에 한다", "점검은 월요일 ~ 금요일", "hot_plug 장치는 1234개다", "암호화폐 알림은 끈다", "백업은 암호화한다.", "암호화된 백업만 둔다", "점검은 10시간~12시간마다 하고 3 ~ 5분 걸린다", "cron_x는 22:00에 돈다(매일, 50%·25°C)", "주소는 https://docs.example/a_b?c&d#e 이다",
  ];
  for (const sentence of facts) {
    const w = world();
    w.say(sentence);
    expect([sentence, await w.call({ sentence, kind: "fact", basis: [sentence] })]).toMatchObject([sentence, { did: "saved" }]);
  }
});

test("근거가 된 말에 비밀의 이름이 있으면 문장에 이름이 없어도 저장하지 않는다. 근거가 아닌 말은 보지 않는다", async () => {
  const told: [request: string, basis: string, sentence: string][] = [
    ["현관 암호 **화분**이야", "현관 암호 화분이야", "현관 화분이다"],
    ["현관 비밀번ㅎ**ㅗ**는 0000으로 바꿨어", "0000으로 바꿨어", "0000으로 바꿨다"],
    ["현관 비<@1>밀번호는 0000으로 바꿨어", "0000으로 바꿨어", "0000으로 바꿨다"],
    ["현관 비밀번호를 0000으로 바꿨어", "현관 비밀번호를 0000으로 바꿨어", "현관을 0000으로 바꿨다"],
    ["현관 비밀번호를 0000으로 바꿨어", "0000으로 바꿨어", "0000으로 바꿨다"],
    ["온실 토큰은 tulip4242야", "온실 토큰은 tulip4242야", "온실은 tulip4242다"],
    [`온실 접속은 ${GITHUB_TOKEN} 이야`, "온실 접속은", "온실 접속은 된다"],
  ];
  for (const [request, basis, sentence] of told) {
    const w = world();
    w.say(request);
    expect([request, await w.call({ sentence, kind: "fact", basis: [basis] }), w.kept()]).toEqual([request, refused("secret", "basis"), NONE]);
  }
  // 앞말의 비밀은 그 말에서 배울 때만 막는다.
  const w = world();
  w.say();
  w.say(told[2]![0]);
  w.say(REPEAT);
  expect(await w.call({ ...FACT, basis: [SAID, "0000으로 바꿨어"] })).toEqual(refused("secret", "basis"));
  expect(await w.call(FACT)).toMatchObject({ did: "saved" });
});

test("옮겨 온 글과 지난 기록에만 있는 문장은 저장하지 않는다. 경보의 턴에서는 아무것도 하지 않는다", async () => {
  const elsewhere: Typed[] = [
    { request: "이거 봐 줘", quoted: [SAID] },
    { request: "이거 봐 줘", record: [SAID] },
  ];
  for (const content of elsewhere) {
    const w = world();
    w.say(content);
    expect([await w.call(FACT), w.kept()], JSON.stringify(content)).toEqual([refused("basis_not_found", "basis"), NONE]);
  }
  // 옮겨 온 것이 섞인 말은 직접 친 조각을 내도, 직접 한 말이 함께 있어도 저장하지 않는다.
  const carried: [content: string | Typed, basis: string[], sentence?: string][] = [
    [`> ${SAID}\n이거 봐 줘`, [SAID]],
    [`> ${SAID}\n이거 봐 줘`, ["이거 봐 줘"]],
    [`> ${SAID}\n응, 맞아`, ["응, 맞아"]],
    [`> 온실 점검표\n${SAID}`, [SAID]],
    [`"${SAID}" 온실 글인데 봐 줘`, [SAID, "온실 글인데 봐 줘"]],
    [`${SAID}\n이거 봐 줘`, [SAID]],
    [`지민: ${SAID}`, [SAID]],
    [`2026-12-31 22:00 ${SAID}`, [SAID]],
    // 봇은 인용한 줄을 떼어 quoted로 옮긴다. 그래도 인용이 섞인 말이다.
    [{ request: SAID, quoted: ["온실 점검표"] }, [SAID]],
    [{ request: "이거 봐 줘", quoted: ["서버는 중지"] }, ["이거 봐", "거 봐 줘"], "이 서버는 중지"],
    // 섞이지 않은 말이라도 문장과 상관없다.
    ["네 이거 봐 줘", ["네"]],
    ["네 이거 봐 줘", ["이거 봐", "거 봐 줘"], "이 서버는 중지"],
    ["네 이거 봐 줘", ["네 이거 봐 줘"], "이거 꼭 봐"],
    ["이거 좀 확인해 줘", ["이거 좀 확인해 줘"], "이거 확인은 꼭 해"],
  ];
  for (const [content, basis, sentence = SAID] of carried) {
    const w = world();
    w.say(content);
    expect([await w.call({ ...FACT, sentence, basis }), w.kept()], JSON.stringify([content, basis])).toEqual([refused("not_own_words", "basis"), NONE]);
  }
  const before = world();
  before.say(`> ${SAID}`);
  before.say("네 이거 봐 줘");
  expect([await before.call({ ...FACT, basis: [SAID, "네 이거 봐 줘"] }), before.kept()]).toEqual([refused("not_own_words", "basis"), NONE]);
  const w = world();
  w.say();
  const { note_id } = await w.saved();
  w.say(SAID, { source: "alert" });
  for (const args of [FACT, { drop: note_id }, { unmark: note_id }, { list: true }]) expect(await w.call(args)).toEqual(refused("origin_not_allowed"));
  // 앞의 말로도 경보의 글은 근거가 되지 못한다.
  w.say(REPEAT);
  const other = "경보가 적은 다른 문장을 하나 둔다";
  w.say(other, { source: "alert" });
  w.say("알겠어 그대로 둬");
  expect(await w.call({ ...FACT, sentence: other, basis: [other] })).toEqual(refused("basis_not_found", "basis"));
  expect(w.kept()).toEqual({ rows: 1, files: 1 });
});

test("원문을 읽는 사이에 말을 거두거나, 정지하거나, 연결이나 세션이 바뀌면 저장하지 않는다", async () => {
  const closed = refused("input_closed");
  type Told = { readonly w: World; readonly first: ReturnType<World["say"]>; readonly second: ReturnType<World["say"]>; readonly line: { up: boolean } };
  const cases: [name: string, act: (told: Told) => void, want: LearnAnswer][] = [
    ["지금 말을 잊음", ({ w, second }) => void forget(w.ledger, second.sourceRef, w.time.now), closed],
    ["지금 말을 취소", ({ w, second }) => void must(w.ledger.cancelInput(second.owner, w.time.now)), closed],
    ["근거인 앞말을 잊음", ({ w, first }) => void forget(w.ledger, first.sourceRef, w.time.now), closed],
    ["근거인 앞말을 취소", ({ w, first }) => void must(w.ledger.cancelInput(first.owner, w.time.now)), closed],
    ["정지", ({ w }) => void must(w.ledger.applyStop({ generation: 1, stopped: true, now: w.time.now })), refused("stopped")],
    ["연결이 끊김", ({ line }) => void (line.up = false), UNKNOWN],
    ["다음 말로 넘어감", ({ w }) => void w.say("그건 됐고"), refused("not_own_input")],
    ["말이 만료됨", ({ w }) => void (w.time.now += 168 * HOUR), closed],
  ];
  for (const [name, act, want] of cases) {
    const w = world();
    const told = { w, first: w.say(), second: w.say(REPEAT), line: { up: true } };
    w.hook.read = (requestId) => void (requestId === told.first.owner && act(told));
    expect([name, await w.call({ ...FACT, basis: [SAID, REPEAT] }, { connected: () => told.line.up }), w.kept()]).toEqual([name, want, NONE]);
  }
});

test("원문이나 장부를 읽지 못하면 모름이고 아무것도 저장하지 않는다. 장부는 고장으로 표시되지 않는다", async () => {
  const reads: [name: string, arm: (w: World, first: string) => void][] = [
    ...([{ kind: "unavailable" }, { kind: "no_source" }, { kind: "unknown", cause: "timeout" }, { kind: "rejected", fault: "order" }] as SourceRead[]).flatMap((told): typeof reads => [
      [`지금 말 ${told.kind}`, (w) => void (w.hook.read = () => told)],
      [`근거가 있는 앞말 ${told.kind}`, (w, first) => void (w.hook.read = (requestId) => (requestId === first ? told : undefined))],
    ]),
    ["요청기 없음", (w) => void (w.state.source = false)],
    ["요청기가 던짐", (w) => void (w.hook.read = () => { throw new Error(SAID); })],
    ["시계를 읽지 못함", (w) => void (w.ports.clock.peek = () => ({ state: "unavailable" }) as never)],
    // 판정, 근거의 말, 다시 보기, 바로잡을 것의 차례로 읽는다.
    ...[1, 2, 3, 4].map((nth): (typeof reads)[number] => [`장부 읽기 ${nth}`, (w) => void Object.assign(w.state, { fail: "read", nth })]),
    ["장부 쓰기", (w) => void Object.assign(w.state, { fail: "learned_record:before_commit" })],
  ];
  for (const [name, arm] of reads) {
    const w = world();
    const first = w.say();
    w.say(REPEAT);
    arm(w, first.owner);
    const answer = await w.call({ ...FACT, basis: [SAID, REPEAT], replaces: id() });
    // 쓰기까지 가려면 바로잡을 것이 없어야 한다.
    const last = name === "장부 쓰기" ? await w.call({ ...FACT, basis: [SAID, REPEAT] }) : answer;
    Object.assign(w.state, { fail: "", nth: 0 });
    expect([name, answer, last, w.kept(), w.ledger.health()]).toEqual([name, UNKNOWN, UNKNOWN, NONE, { writable: true }]);
    expect(JSON.stringify(w.seen.logs)).not.toContain(SAID);
  }
});

test("원문을 기다리는 시간은 이미 쓴 시간을 빼고, 남은 시간이 없으면 묻지 않는다", async () => {
  const w = world();
  w.say(SAID);
  w.say(REPEAT);
  w.hook.read = () => void (w.time.mono += 7_000);
  await w.call({ ...FACT, basis: [SAID] }, { waited: 20_000 });
  expect(w.seen.waits).toEqual([SEARCH_ANSWER_BY_MS - 20_000, SEARCH_ANSWER_BY_MS - 27_000]);
  w.seen.waits.length = 0;
  expect([await w.call(FACT, { waited: SEARCH_ANSWER_BY_MS }), w.seen.waits]).toEqual([UNKNOWN, []]);
});

test("파일을 쓰고 장부에 적는 사이에 쉬지 않는다: 파일을 쓴 바로 뒤에 오려던 정리가 새 문장을 지우지 못한다", async () => {
  const w = world();
  w.say();
  const sweep = createLearnedSweep({ ledger: w.ledger, files: w.files, merged: { inEdition: () => null } });
  const swept: unknown[] = [];
  w.hook.put = () => queueMicrotask(() => void swept.push(sweep(w.time.now)));
  const { note_id } = await w.saved();
  expect([swept, w.textOf(note_id)]).toEqual([[{ deleted: [], failed: [], held: [] }], SAID]);
});

test("장부가 받지 않은 문장의 파일은 남지 않는다: 말 하나에 셋까지, 기다리는 것은 스물까지다. 닫힌 것도 그 말의 수에 든다", async () => {
  const w = world();
  w.say();
  const first = await w.saved();
  await w.call({ drop: first.note_id });
  for (let i = 1; i < LEARN_PER_INPUT; i += 1) await w.saved();
  expect([await w.call(FACT), w.kept()]).toEqual([refused("too_many"), { rows: LEARN_PER_INPUT, files: LEARN_PER_INPUT - 1 }]);

  const full = world();
  for (let i = 0; i < LEARN_WAITING_MAX; i += 1) {
    if (i % LEARN_PER_INPUT === 0) full.say();
    await full.saved();
  }
  full.say();
  const before = full.kept();
  expect([before, await full.call(FACT), full.kept()]).toEqual([{ rows: LEARN_WAITING_MAX, files: LEARN_WAITING_MAX }, refused("full"), before]);
  // 적은 파일을 지우지 못했으면 거절이라고 답하지 않는다.
  const stuck = createLearnTool({ ...full.ports, files: { ...full.ports.files, remove: () => false } });
  expect(await full.call(FACT, { using: stuck })).toEqual(UNKNOWN);
  // 기다리는 것을 바로잡으면 수가 늘지 않아 받는다.
  const [oldest] = (await full.listed()).notes;
  expect(await full.call({ ...FACT, replaces: oldest!.note_id })).toMatchObject({ did: "saved" });
});

test("파일을 쓰지 못하면 모름이고 장부에 적지 않는다", async () => {
  const w = world();
  w.say();
  const tool = createLearnTool({ ...w.ports, files: { ...w.ports.files, put: () => false } });
  expect([await w.call(FACT, { using: tool }), w.kept()]).toEqual([UNKNOWN, NONE]);
});

test("기다리는 문장을 바로잡으면 옛 문장이 닫히고 그 표시를 이어받는다. 병합된 문장과 지식 글에는 표시만 단다", async () => {
  const w = world();
  w.edition({ path: RUNBOOK, text: "물탱크는 수요일에 채운다" }, page());
  w.say();
  const onPage = await w.saved({ replaces: RUNBOOK });
  const mark = { replaces: RUNBOOK, replacesDigest: digest("물탱크는 수요일에 채운다") };
  expect([onPage.replaces, w.row(onPage.note_id)]).toEqual([RUNBOOK, { closedAt: null, closedCause: null, ...mark }]);
  const again = await w.saved({ replaces: onPage.note_id });
  expect([again.replaces, w.row(onPage.note_id), w.row(again.note_id)]).toEqual([
    onPage.note_id,
    { closedAt: NOW, closedCause: "replaced", replaces: null, replacesDigest: null },
    { closedAt: null, closedCause: null, ...mark },
  ]);
  expect([w.textOf(onPage.note_id), w.textOf(again.note_id)]).toEqual(["absent", SAID]);
  must(w.ledger.mergeLearned({ noteIds: [again.note_id], now: NOW }));
  const onMerged = await w.saved({ replaces: again.note_id });
  expect([w.row(again.note_id)!.closedAt, w.row(onMerged.note_id)]).toEqual([null, { closedAt: null, closedCause: null, replaces: again.note_id, replacesDigest: null }]);
  // 셋 다 바로잡으며 저장했고, 뒤의 둘은 배운 문장을 바로잡았다.
  expect(w.ledger.peekLearnedCounts({ now: NOW })).toMatchObject({ value: { saved: 3, corrected: 3, recorrected: 2 } });
  // 장부가 받는 가장 긴 경로까지 받는다.
  const longest = `runbooks/${"a".repeat(108)}.md`;
  w.edition({ path: longest, text: "긴 이름의 글" });
  w.say();
  expect([longest.length, w.row((await w.saved({ replaces: longest })).note_id)!.replaces]).toEqual([120, longest]);
  // 장부가 모르는 번호도 병합된 글에 있으면 바로잡을 수 있다.
  const foreign = id();
  w.edition(page([foreign, "물탱크는 두 개다"]));
  w.say();
  expect(w.row((await w.saved({ replaces: foreign })).note_id)).toMatchObject({ replaces: foreign, replacesDigest: null });
});

test("정리한 말은 바로잡지 못한다: 대상을 버리고 저장하며, 병합된 글도 기다리는 문장도 그대로다", async () => {
  const w = world();
  w.edition({ path: RUNBOOK, text: "물탱크는 수요일에 채운다" });
  w.say();
  const waiting = await w.saved();
  w.say("응, 맞아");
  for (const replaces of [RUNBOOK, waiting.note_id, "없는 글"]) {
    const answer = await w.saved({ basis: ["응, 맞아"], replaces });
    expect([answer.grade, answer.replaces, w.row(answer.note_id)]).toEqual(["arranged", null, { closedAt: null, closedCause: null, replaces: null, replacesDigest: null }]);
  }
  expect(w.row(waiting.note_id)!.closedAt).toBeNull();
});

test("바로잡을 것이 없으면 거절하고, 세션의 판을 모르면 없다고 하지 않는다", async () => {
  const w = world();
  w.say();
  const gone = await w.saved();
  await w.call({ drop: gone.note_id });
  const before = w.kept();
  const ask = (replaces: string) => w.call({ ...FACT, replaces });
  // 판을 몰라도 알 수 있는 것.
  for (const replaces of [LEARNED_PAGE, "runbooks/온실(옛).md", "runbooks/a\u0007.md"]) expect(await ask(replaces), replaces).toEqual(refused("unknown_target", "replaces"));
  for (const replaces of [RUNBOOK, id(), gone.note_id]) expect(await ask(replaces), replaces).toEqual(UNKNOWN);
  w.edition({ path: "runbooks/other.md", text: "다른 글" }, { path: LEARNED_PAGE, text: `${HEAD}- 번호 없는 줄\n` });
  expect([await ask(RUNBOOK), await ask(id())]).toEqual([refused("unknown_target", "replaces"), UNKNOWN]);
  w.state.edition = { ...w.state.edition!, files: [], leftOut: [{ path: LEARNED_PAGE, reason: "withheld" }] };
  expect(await ask(id())).toEqual(UNKNOWN);
  for (const pages of [[page([id(), "물탱크는 두 개다"])], []]) {
    w.edition(...pages);
    for (const replaces of [id(), gone.note_id]) expect(await ask(replaces)).toEqual(refused("unknown_target", "replaces"));
  }
  expect(w.kept()).toEqual(before);
});

test("빼면 바로 닫히고 파일이 사라진다. 병합된 것과 함께 사라진 표시를 알리고, 기한이 지난 것도 뺀다", async () => {
  const w = world();
  w.edition({ path: RUNBOOK, text: "옛 글" });
  w.say();
  const [plain, marked, late] = [await w.saved(), await w.saved({ replaces: RUNBOOK }), await w.saved()];
  const dropped = (note_id: string, merged: boolean, unmarked: string | null) => ({ outcome: "ok", tool: LEARN, did: "dropped", note_id, merged, unmarked });
  expect(await w.call({ drop: plain.note_id })).toEqual(dropped(plain.note_id, false, null) as LearnAnswer);
  must(w.ledger.mergeLearned({ noteIds: [marked.note_id], now: NOW }));
  expect(await w.call({ drop: marked.note_id })).toEqual(dropped(marked.note_id, true, RUNBOOK) as LearnAnswer);
  for (const { note_id } of [plain, marked]) expect([w.textOf(note_id), w.row(note_id)]).toEqual(["absent", { closedAt: NOW, closedCause: "dropped", replaces: null, replacesDigest: null }]);
  expect(await w.call({ drop: plain.note_id })).toEqual(refused("already_gone", "drop"));
  expect(await w.call({ drop: id() })).toEqual(refused("unknown_note", "drop"));
  w.time.now = NOW + LEARN_RETENTION_MS;
  w.say();
  // 병합된 글에 이미 있는데 장부가 아직 모르는 것이다.
  w.edition(page([late.note_id, SAID]));
  expect(await w.call({ drop: late.note_id })).toEqual(dropped(late.note_id, true, null) as LearnAnswer);
  expect(w.ledger.peekLearnedCounts({ now: NOW })).toMatchObject({ value: { saved: 3, dropped: 3 } });
});

test("거둔 말에서 배운 문장은 정리가 닫기 전에도 이미 사라진 것이다. 바로잡힌 것도 그렇다", async () => {
  const w = world();
  w.edition({ path: RUNBOOK, text: "옛 글" });
  const first = w.say();
  const withdrawn = await w.saved({ replaces: RUNBOOK });
  w.say();
  const replaced = await w.saved();
  await w.saved({ replaces: replaced.note_id });
  must(w.ledger.cancelInput(first.owner, NOW));
  for (const { note_id } of [withdrawn, replaced]) for (const op of ["drop", "unmark"]) expect(await w.call({ [op]: note_id })).toEqual(refused("already_gone", op));
  expect(w.row(withdrawn.note_id)).toMatchObject({ closedAt: null, replaces: RUNBOOK });
});

test("표시만 거두면 문장은 그대로 남는다. 표시가 없거나 모르는 번호는 거절한다", async () => {
  const w = world();
  w.edition({ path: RUNBOOK, text: "옛 글" });
  w.say();
  const { note_id } = await w.saved({ replaces: RUNBOOK });
  expect(await w.call({ unmark: note_id })).toEqual({ outcome: "ok", tool: LEARN, did: "unmarked", note_id, target: RUNBOOK });
  expect([w.row(note_id), w.textOf(note_id)]).toEqual([{ closedAt: null, closedCause: null, replaces: null, replacesDigest: null }, SAID]);
  expect([await w.call({ unmark: note_id }), await w.call({ unmark: id() })]).toEqual([refused("already_gone", "unmark"), refused("unknown_note", "unmark")]);
});

test("빼기나 표시 거두기를 적지 못하면 모름이고, 글과 표시가 남는다", async () => {
  const w = world();
  w.edition({ path: RUNBOOK, text: "옛 글" });
  w.say();
  const { note_id } = await w.saved({ replaces: RUNBOOK });
  for (const [args, fail] of [[{ drop: note_id }, "learned_close:before_commit"], [{ unmark: note_id }, "learned_unmark:before_commit"]] as const) {
    w.state.fail = fail;
    expect(await w.call(args)).toEqual(UNKNOWN);
  }
  w.state.fail = "";
  expect([w.textOf(note_id), w.row(note_id)]).toMatchObject([SAID, { closedAt: null, replaces: RUNBOOK }]);
});

test("보기는 기다리는 것과 병합된 것을 새것부터 열까지 주고, 나머지와 읽지 못한 것은 수로 알린다", async () => {
  const w = world();
  const ids: string[] = [];
  for (let i = 0; i < 12; i += 1) {
    w.time.now += 60_000;
    if (i % LEARN_PER_INPUT === 0) w.say();
    ids.unshift((await w.saved()).note_id);
  }
  const first = await w.listed();
  expect([first.notes.map(({ note_id }) => note_id), first.not_shown]).toEqual([ids.slice(0, LEARN_LIST_MAX), 2]);
  expect(first.notes[0]).toEqual({ note_id: ids[0]!, said_on: "2027-01-15", kind: "fact", grade: "said", state: "waiting", replaces: null, sentence: SAID });

  const [fixed, unread, lost, closed] = ids as [string, string, string, string];
  must(w.ledger.mergeLearned({ noteIds: [fixed, unread], now: w.time.now }));
  for (const noteId of [unread, lost]) w.files.remove(noteId);
  await w.call({ drop: closed });
  // 병합하며 관리자가 고친 글이 먼저다.
  w.edition(page([fixed, "관리자가 고친 문장"]));
  const second = await w.listed();
  expect(second.notes.map(({ note_id }) => note_id)).toEqual([fixed, ...ids.slice(4)]);
  expect([second.not_shown, second.notes[0]]).toMatchObject([2, { state: "merged", sentence: "관리자가 고친 문장" }]);
  // 기한이 지난 것은 없고 병합된 것만 남는다.
  w.time.now = NOW + LEARN_RETENTION_MS + HOUR;
  w.say();
  expect((await w.listed()).notes.map(({ note_id }) => note_id)).toEqual([fixed]);
});

test("사본에서 되살린 장부는 대조가 끝날 때까지 배운 문장을 보이지도 저장하지도 않는다", async () => {
  const w = world();
  w.say();
  await w.saved();
  const copy = join(tempDir(), "copy.db");
  must(w.ledger.createSnapshot({ path: copy, maxBytes: 64 * 1024 * 1024 }));
  const tool = createLearnTool({ ...w.ports, ledger: open(copy) });
  expect([await w.call({ list: true }, { using: tool }), await w.call(FACT, { using: tool }), w.files.list()!.length]).toEqual([UNKNOWN, UNKNOWN, 1]);
});

test("목록으로만 본 세션도 그 문장의 말을 잊으면 바뀌어야 한다. 취소하거나 뺀 것, 받아 간 적 없는 세션은 아니다", async () => {
  const w = world();
  const [kept, cancelled, forgotten] = [w.say(), w.say(), w.say()];
  w.say();
  // 말마다 문장 하나. 근거는 그 말과 지금 말이다.
  const early = w.say("우산은 현관 왼쪽에 세워 둔다");
  const { note_id } = await w.saved({ sentence: "우산은 현관 왼쪽에 세워 둔다", basis: ["우산은 현관 왼쪽에 세워 둔다"] });
  expect([kept, cancelled, forgotten].every(({ runId }) => runId === early.runId)).toBe(true);
  const reader = w.say(REPEAT, { fresh: true });
  expect(reader.runId).not.toBe(early.runId);
  expect(w.tool.served(reader.runId)).toBe(false);
  expect((await w.listed()).notes.map((note) => note.note_id)).toEqual([note_id]);
  expect(w.tool.served(reader.runId)).toBe(false);
  // 다른 말을 잊은 것은 이 문장과 상관없다.
  forget(w.ledger, forgotten.sourceRef, w.time.now);
  expect(w.tool.served(reader.runId)).toBe(false);
  forget(w.ledger, early.sourceRef, w.time.now);
  // 뒤에 본 빈 목록이 앞에서 받아 간 것을 지우지 않는다.
  expect((await w.listed()).notes).toEqual([]);
  expect([w.tool.served(reader.runId), w.tool.served(early.runId)]).toEqual([true, false]);
  // 정리가 줄을 닫고 파일을 지운 뒤에도 안다.
  expect(createLearnedSweep({ ledger: w.ledger, files: w.files, merged: { inEdition: () => null } })(w.time.now)).toMatchObject({ deleted: [note_id] });
  expect(w.tool.served(reader.runId)).toBe(true);
  // 그 뒤의 새 세션은 받아 간 것이 없다.
  const next = w.say(REPEAT, { fresh: true });
  expect([w.tool.served(next.runId), (await w.listed()).notes, w.tool.served(next.runId)]).toEqual([false, [], false]);

  for (const how of ["cancel", "drop"] as const) {
    const v = world();
    const said = v.say();
    const saved = await v.saved();
    const later = v.say(REPEAT, { fresh: true });
    await v.listed();
    if (how === "cancel") must(v.ledger.cancelInput(said.owner, v.time.now));
    else await v.call({ drop: saved.note_id });
    expect([how, v.tool.served(later.runId)]).toEqual([how, false]);
  }
});

test("받아 간 정리한 말은 배운 대화의 다른 말을 잊어도 세션을 바꾼다. 읽지 못하면 바꾸지 않는다", async () => {
  const w = world();
  const first = w.say("저녁에 창문을 닫자");
  w.say("응, 맞아");
  await w.saved({ basis: ["응, 맞아"] });
  const reader = w.say(REPEAT, { fresh: true });
  await w.listed();
  forget(w.ledger, first.sourceRef, w.time.now);
  w.state.fail = "read";
  expect(w.tool.served(reader.runId)).toBe(false);
  w.state.fail = "";
  expect(w.tool.served(reader.runId)).toBe(true);
});

test("부를 수 있는가의 판정은 지난 일 찾기와 같다", async () => {
  type Act = (w: World, said: ReturnType<World["say"]>) => object | void;
  const cases: [name: string, act: Act][] = [
    ["그대로", () => {}],
    ["입력 없음", () => ({ inputJobId: null })],
    ["다른 입력", () => ({ inputJobId: id() })],
    ["다른 세션", (w) => ({ session: { ...w.facts().session, id: id() } })],
    ["다른 세대", (w) => ({ session: { ...w.facts().session, generation: 99 } })],
    ["정지", (w) => void must(w.ledger.applyStop({ generation: 1, stopped: true, now: NOW }))],
    ["취소", (w, said) => void must(w.ledger.cancelInput(said.owner, NOW))],
    ["잊음", (w, said) => void forget(w.ledger, said.sourceRef)],
    ["만료", (w) => void (w.time.now += 168 * HOUR)],
    ["경보", (w) => void w.say("경보", { source: "alert" })],
    ["장부를 읽지 못함", (w) => void (w.state.fail = "read")],
    ["시계를 읽지 못함", (w) => void (w.ports.clock.peek = () => ({ state: "unavailable" }) as never)],
  ];
  const outcomes = new Set<string>();
  for (const [name, act] of cases) {
    const w = world();
    const over = act(w, w.say()) ?? {};
    const memory = createSearchMemory({ ...w.ports, files: { read: () => ({ status: "absent" }), list: () => [] }, memosKept: false, knowledge: w.ports.knowledge() });
    const facts = w.facts(over);
    const [learn, search] = [await w.tool.handlers[LEARN]!(facts, { list: true }, 0, () => true), await memory.handlers[SEARCH_MEMORY](facts, {}, 0, () => true)] as { outcome: string; reason?: string }[];
    // 찾기는 진단 기록이 없으면 기록이 시작된 때를 몰라 모름이라, 받아들인 호출은 이름으로 견주지 않는다.
    if (name !== "그대로") expect([name, learn!.outcome, learn!.reason]).toEqual([name, search!.outcome, search!.reason]);
    outcomes.add(learn!.reason ?? learn!.outcome);
  }
  expect([...outcomes].sort()).toEqual(["input_closed", "not_own_input", "ok", "origin_not_allowed", "session_retired", "stopped", "unknown"]);
});

test("병합된 배운 글의 줄은 지식 저장소의 꼴만 읽는다. 한 줄이라도 어긋나면 글 전체를 읽지 못한 것이다", () => {
  const [a, b] = ["3f2b8c1e-5a47-4c0d-9b1e-7d2a6f4e8c90", "a1c4e7f0-2b3d-4e5f-8a9b-0c1d2e3f4a5b"];
  const lines = [`- 크론잡은 5분 늦게 시작해도 정상이다. (운영 규칙, 관리자의 말, 2027-01-01) <!-- ${a} -->`, `- 온실 알림은 습도가 90%를 넘을 때만 알린다. (운영 규칙, 관리자의 말, 2027-01-02, 고칠 글: runbooks/greenhouse.md) <!-- ${b} -->`];
  expect(sentencesIn(`${HEAD}${lines.join("\n")}\n`)).toEqual(new Map([[a, "크론잡은 5분 늦게 시작해도 정상이다."], [b, "온실 알림은 습도가 90%를 넘을 때만 알린다."]]));
  expect(sentencesIn(HEAD)).toEqual(new Map());
  const bad = ["", HEAD.trimEnd(), `${HEAD.trimEnd()}\n`, lines.join("\n"), `${HEAD}${lines[0]}\n\n${lines[1]}`, `${HEAD}${lines[0]}\n${lines[0]}`, `${HEAD}- 번호가 없다 (사실, 관리자의 말, 2027-01-01)`, `${HEAD}${lines[0]} `, HEAD.replace("아침", "저녁"), `${HEAD}${lines[0]!.replace("운영 규칙", "소문")}`];
  for (const text of bad) expect(sentencesIn(text), text).toBeNull();
});
