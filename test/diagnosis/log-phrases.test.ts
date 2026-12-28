// 정한 오류 구절의 표: 중계가 모든 질의를 받는지, 구절이 그 줄에만 맞는지, 감독의 구절이 감독이 실제로 찍는 줄과 같은지.
// 감독의 줄은 조립을 실제로 실패시켜 얻는다. 봇의 줄은 저장소가 달라 봇의 jsonLog와 같은 꼴로 여기서 짓는다: 봇이 이름을 바꾸는 것은 이 시험이 잡지 못한다.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { LIMITS, PHRASE_CALL, tokensOfBytes } from "../../src/diagnosis/limits.ts";
import { type Counted, linesQuery, LOG_APPS, LOG_SOURCES, type LogApp, phraseQuery, phraseReport, phrasesOf } from "../../src/diagnosis/log-phrases.ts";
import { SYSTEM_PROMPT } from "../../src/diagnosis/prompt.ts";
import { countUrl, meaningOf, PHRASE_TOOL, phraseAdvice, readPhraseArgs, TOOLS } from "../../src/diagnosis/relay-routes.ts";
import { logLine } from "../../src/main/supervisor.ts";
import { parseSignalRequest } from "../../src/observation/signals-request.ts";
import { root } from "../files.ts";
import { FILES, world } from "../supervisor/runtime/boot-world.ts";

const NOW = Date.parse("2026-01-04T12:00:00Z");
const AUTHORITY = "127.0.0.1:8080";
const hit = (app: LogApp, line: string) => phrasesOf(app).filter(({ pattern }) => new RegExp(pattern).test(line)).map(({ name }) => name);

test("표의 모든 질의를 중계가 두 모드에서 받고, 저장소에 글자 그대로 넘긴다", () => {
  const queries = LOG_APPS.flatMap((app) => [linesQuery(app), ...phrasesOf(app).map((phrase) => phraseQuery(app, phrase))]);
  for (const query of queries) for (const freeText of [false, true]) {
    const target = countUrl(query, { start: "2026-01-04T11:00:00Z", end: "2026-01-04T12:00:00Z" });
    const parsed = parseSignalRequest({ method: "GET", target, rawHeaders: ["Host", AUTHORITY, "Accept", "application/json"] }, AUTHORITY, true, freeText, NOW);
    const upstream = parsed?.ok ? new URLSearchParams(parsed.request.upstreamPath.split("?")[1]).get("query") : JSON.stringify(parsed);
    expect([freeText, upstream]).toEqual([freeText, query]);
  }
  expect(queries.length - LOG_APPS.length).toBeLessThanOrEqual(20);
});

// 봇의 src/log.ts jsonLog가 찍는 꼴.
const botLine = (event: string, detail: object = {}) => JSON.stringify({ time: "2026-01-04T11:30:00.000Z", event, ...detail });

test("봇의 구절: 그 사건의 줄에만 맞고, 같은 글이 다른 사건의 값에 실린 줄은 세지 않는다", () => {
  const cases: readonly (readonly [LogApp, string, object, readonly string[]])[] = [
    ["homelab-bot", "config_invalid", { problems: ["DISCORD_TOKEN(missing)"] }, ["config_invalid"]],
    ["homelab-bot", "schema_not_migrated", { missing: [12] }, ["schema_not_migrated"]],
    ["homelab-bot", "database_unavailable", { error: "Error", code: "ECONNREFUSED" }, ["database_unavailable"]],
    ["homelab-bot", "publisher_start_failed", { error: "Error" }, ["publisher_start_failed"]],
    ["homelab-bot", "gateway_open_failed", { error: "Error", reason: "discord_unauthorized" }, ["gateway_open_failed"]],
    ["homelab-bot", "gateway_closed", { code: 4004 }, ["gateway_closed"]],
    ["homelab-bot", "gateway_halted", { code: 4004 }, ["gateway_halted", "gateway_halted_token"]],
    ["homelab-bot", "gateway_halted", { code: 4014 }, ["gateway_halted", "gateway_halted_intents"]],
    ["homelab-bot", "gateway_halted", { code: 4010 }, ["gateway_halted"]],
    ["homelab-bot", "gateway_retry", { reason: "gateway_closed" }, []],
    ["homelab-bot-migrate", "config_invalid", { problems: ["DATABASE_URL(missing)"] }, ["config_invalid"]],
    ["homelab-bot-migrate", "migrations_failed", { error: "error", code: "55P03" }, ["migrations_failed", "migrations_failed_lock"]],
    ["homelab-bot-migrate", "migrations_failed", { error: "error", reason: "x", code: "28P01" }, ["migrations_failed", "migrations_failed_auth"]],
    ["homelab-bot-migrate", "migrations_failed", { error: "error" }, ["migrations_failed"]],
    ["homelab-bot-migrate", "migrations_applied", { versions: [] }, []],
  ];
  for (const [app, event, detail, names] of cases) {
    const line = botLine(event, detail);
    expect([line, hit(app, line)]).toEqual([line, [...names]]);
    // 경보나 답의 글에 그 줄이 통째로 실린 때.
    expect([line, hit(app, botLine("alert_received", { text: line })), hit(app, `경보: ${line}`)]).toEqual([line, [], []]);
  }
  const quoted = botLine("migrations_failed", { note: ',"code":"55P03",' });
  expect(hit("homelab-bot-migrate", quoted)).toEqual(["migrations_failed"]);
  // 표에 있는 구절은 모두 위에서 한 번은 맞았다.
  const covered = new Set(cases.flatMap(([app, , , names]) => names.map((name) => `${app} ${name}`)));
  for (const app of ["homelab-bot", "homelab-bot-migrate"] as const) for (const { name } of phrasesOf(app)) expect([app, name, covered.has(`${app} ${name}`)]).toEqual([app, name, true]);
});

test("감독의 구절: 조립을 단계마다 실패시켜 나온 줄에 그 구절만 맞는다", async () => {
  type World = ReturnType<typeof world>;
  const said = (w: World) => w.events.map(({ event, fields }) => logLine(event, fields)).flatMap((line) => hit("olive-supervisor", line));
  const broken: readonly (readonly [string, (w: World) => void])[] = [
    ["boot_config", (w) => void (w.settings = { ...w.settings, timing: { ...w.settings.timing, beatEveryMs: 0 } })],
    ["boot_material", (w) => void w.files.delete(FILES.certificate)],
    ["boot_registry", (w) => void w.files.delete(FILES.registry)],
    ["boot_ledger", (w) => void (w.settings = { ...w.settings, ledgerPath: `${w.ledgerPath}.없음` })],
    ["boot_server", (w) => void (w.deps = { ...w.deps, startServer: () => Promise.reject(new Error("시험")) })],
  ];
  for (const [name, breakIt] of broken) {
    const w = world();
    breakIt(w);
    expect([name, (await w.boot()).ok, said(w)]).toEqual([name, false, [name]]);
  }
  // 배포하며 끝낸 기동은 고장이 아니다.
  const stopped = world();
  const early = new AbortController();
  early.abort();
  expect([(await stopped.boot(early.signal)).ok, stopped.names().includes("boot_failed"), said(stopped)]).toEqual([false, true, []]);
});

test("감독의 구절: 도는 중에 장부를 쓰지 못하게 되면 fatal 둘이 맞고, 다른 까닭의 fatal에는 하나만 맞는다", async () => {
  const w = world();
  const open = w.deps.openLedger;
  let writable = true;
  w.deps = {
    ...w.deps,
    openLedger: (path, options) => {
      const result = open(path, options);
      if (!result.ok) return result;
      const ledger = new Proxy(result.ledger, {
        get(target, key) {
          if (key === "health" && !writable) return () => ({ writable: false, reason: "io" });
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      return { ...result, ledger };
    },
  };
  const booted = await w.boot();
  if (!booted.ok) throw new Error(booted.reason);
  await w.time.advance(100);
  writable = false;
  await w.time.advance(100);
  expect(await booted.running.done).toBe(96);
  const fatal = w.events.filter(({ event }) => event === "fatal");
  expect(fatal.map(({ event, fields }) => hit("olive-supervisor", logLine(event, fields)))).toEqual([["fatal", "fatal_ledger"]]);
  expect(hit("olive-supervisor", logLine("fatal", { reason: "ledger_unwritable", later: "beat_lapsed" }))).toEqual(["fatal", "fatal_ledger"]);
  expect(hit("olive-supervisor", logLine("fatal", { reason: "result_dir_unwritable" }))).toEqual(["fatal"]);
  expect(hit("olive-supervisor", logLine("shutdown_called", { reason: "ledger_unwritable" }))).toEqual([]);
});

test("감독의 구절: 환경이 빈 진입점이 찍는 줄은 boot_config다", async () => {
  const child = Bun.spawn([process.execPath, join(root, "src/main/supervisor.ts")], { env: {}, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  expect([code, stderr.trim().split("\n").flatMap((line) => hit("olive-supervisor", line))]).toEqual([91, ["boot_config"]]);
});

const tool = TOOLS.find(({ name }) => name === PHRASE_TOOL)!;

test("앱의 이름은 표의 것과 글자까지 같을 때만 받고, 틀린 값은 까닭에 싣지 않는다", () => {
  for (const app of LOG_APPS) expect(readPhraseArgs({ app })).toEqual({ ok: true, args: { app, window: {} } });
  for (const app of ['homelab-bot"} or {namespace="web', "homelab-bot ", "Homelab-Bot", "toString", "__proto__", "", null, ["homelab-bot"], undefined]) {
    const read = readPhraseArgs({ app });
    expect([app, read.ok, JSON.stringify(read).includes("web")]).toEqual([app, false, false]);
  }
  for (const input of [null, [], "homelab-bot", { app: "homelab-bot", query: "*" }, { app: "homelab-bot", step: "1h" }, { app: "homelab-bot", start: 1 }]) expect([input, readPhraseArgs(input).ok]).toEqual([input, false]);
});

test("늘 실리는 글에는 앱의 이름만 있고, 응답 열 번에 토큰 상한의 4%를 넘지 않는다", () => {
  for (const app of LOG_APPS) {
    expect([app, tool.description.includes(`${app}: ${LOG_SOURCES[app].about}`)]).toEqual([app, true]);
    for (const { name, means } of phrasesOf(app)) expect([name, [name, means].some((text) => `${JSON.stringify(tool)}${SYSTEM_PROMPT}`.includes(text))]).toEqual([name, false]);
  }
  const line = SYSTEM_PROMPT.split("\n").filter((one) => one.includes(PHRASE_TOOL));
  expect(line).toHaveLength(1);
  const bytes = Buffer.byteLength(JSON.stringify(tool)) + Buffer.byteLength(`${line[0]}\n`);
  expect(tokensOfBytes(bytes) * 10).toBeLessThanOrEqual(LIMITS.tokens * 0.04);
});

test("답은 있음, 0건, 세지 못함을 다른 글로 적고, 가장 긴 답도 비워 둔 자리에 든다", () => {
  const window = { start: "2026-01-04T11:00:00.000Z", end: "2026-01-04T12:00:00.000Z" };
  const all = (app: LogApp, count: Counted) => new Map(phrasesOf(app).map(({ name }) => [name, count] as const));
  const at = "2026-01-04T11:30:00Z";
  const counts = all("homelab-bot-migrate", { lines: 0, first: null, last: null });
  counts.set("migrations_failed", { lines: 3, first: at, last: at }).set("migrations_failed_auth", { why: "뒤쪽 서버가 제때 답하지 않음(upstream_timeout)" });
  const [head, found, zero, unseen, ...rest] = phraseReport("homelab-bot-migrate", window, 40, counts).split("\n");
  expect(rest).toEqual([]);
  expect(head).toContain("모두 40줄");
  expect(found).toStartWith("있음 migrations_failed 3줄");
  expect(found).toContain("다음에 볼 것: kubectl");
  expect([zero!.startsWith("0건 "), zero!.includes("migrations_failed_lock("), zero!.includes("migrations_failed_auth("), zero!.includes("근거가 아니다")]).toEqual([true, true, false, true]);
  expect([unseen!.startsWith("세지 못함 "), unseen!.includes("upstream_timeout"), unseen!.includes("0건이 아니다")]).toEqual([true, true, true]);
  const longest = ["counts_disagree", "no_lines", "not_asked", "window_moved", "query_unproven", "network"].map((key) => `${meaningOf(key)}(${key})`).sort((a, b) => Buffer.byteLength(b) - Buffer.byteLength(a))[0]!;
  for (const app of LOG_APPS) for (const count of [{ lines: 1_000_000, first: window.start, last: window.end }, { lines: 0, first: null, last: null }, { why: longest }]) {
    // 뒤에 붙는 창을 옮기라는 글과 남은 몫의 글까지.
    const tail = Buffer.byteLength(phraseAdvice(window, "window_moved", Date.parse(window.start) + 48 * 3_600_000)) + 100;
    expect([app, tail > 200, Buffer.byteLength(phraseReport(app, window, 1_000_000, all(app, count))) + tail <= PHRASE_CALL.answerBytes]).toEqual([app, true, true]);
  }
});
