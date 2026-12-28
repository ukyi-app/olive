// 줄인 모드에서 줄 수를 세는 질의의 계약: 로그의 글은 온전한 낱말과 구절로만 세고, 이름의 칸과 정한 오류 구절은 그대로 센다.
import { expect, test } from "bun:test";
import { LOG_APPS, phraseQuery, phrasesOf } from "../../src/diagnosis/log-phrases.ts";
import { QUERY_MAX_BYTES } from "../../src/observation/request.ts";
import { parseSignalRequest } from "../../src/observation/signals-request.ts";

const AUTHORITY = "relay.test:8080";
const NOW = Date.parse("2026-01-02T12:00:00Z");
// 받으면 저장소로 가는 질의, 거절하면 까닭.
function counted(query: string, freeText = false): string {
  const parsed = parseSignalRequest({ method: "GET", target: "/logs/hits?" + new URLSearchParams({ query }), rawHeaders: ["Host", AUTHORITY] }, AUTHORITY, true, freeText, NOW)!;
  return parsed.ok ? new URLSearchParams(parsed.request.upstreamPath.split("?")[1]).get("query")! : "거절: " + parsed.reason;
}

const WEB = '{namespace="web"}';

test("온전한 낱말과 구절, 그 둘의 그리고·또는·아니다는 따옴표와 괄호를 붙인 같은 뜻의 질의로 간다", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["*", "*"],
    ["error", '"error"'],
    ["  error  ", '"error"'],
    ["오류", '"오류"'],
    ["connection-refused", '"connection-refused"'],
    ["10.0.0.7", '"10.0.0.7"'],
    ['"connection refused"', '"connection refused"'],
    ["'say \"hi\" now'", '"say \\"hi\\" now"'],
    ['`C:\\temp dir`', '"C:\\\\temp dir"'],
    ['"level\\":\\"error"', '"level\\":\\"error"'],
    ["_msg:error", '"error"'],
    ['"_msg" : "disk full"', '"disk full"'],
    ["level:error", '"level":"error"'],
    ["error timeout", '("error" and "timeout")'],
    ["error AND timeout", '("error" and "timeout")'],
    ["error or timeout", '("error" or "timeout")'],
    ["a b or c not d", '(("a" and "b") or ("c" and !("d")))'],
    ["error !debug -trace", '("error" and !("debug") and !("trace"))'],
    ["!(error or timeout)", '!(("error" or "timeout"))'],
    ["_msg:(error or !timeout)", '("error" or !("timeout"))'],
    ["level:(error warn)", '("level":"error" and "level":"warn")'],
    ["order nothing android", '("order" and "nothing" and "android")'],
    [WEB, WEB],
    [WEB + " error", "(" + WEB + ' and "error")'],
    [WEB + " (error or panic)", "(" + WEB + ' and ("error" or "panic"))'],
    ["_stream:" + WEB + " error", "(" + WEB + ' and "error")'],
    ["_time:5m error", '(_time:5m and "error")'],
  ];
  for (const [query, sent] of cases) expect([query, counted(query)]).toEqual([query, sent]);
});

test("이름의 칸은 접두사, 부분 글자, 정규식, 목록으로도 찾는다", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["pod:web-0", 'pod:"web-0"'],
    ["pod:web-*", 'pod:"web-"*'],
    ['pod:"web-"*', 'pod:"web-"*'],
    ["pod:*eb-0*", 'pod:*"eb-0"*'],
    ["pod:*", "pod:*"],
    ["pod:=web-0", 'pod:="web-0"'],
    ['pod:="web-"*', 'pod:="web-"*'],
    ['pod:!="web-0"', '!(pod:="web-0")'],
    ['"pod":~"web-[01]"', 'pod:~"web-[01]"'],
    ['container:!~"^side"', '!(container:~"^side")'],
    ['namespace:in(web, "api")', 'namespace:in("web","api")'],
    ["pod:i(WEB*)", 'pod:i("WEB"*)'],
    ["pod:(web-0 or web-1*) stream:stderr", '((pod:"web-0" or pod:"web-1"*) and stream:"stderr")'],
    ['{namespace="web",pod=~"web-.*"}', '{namespace="web",pod=~"web-.*"}'],
    ['{ namespace != web or container in ("app", "side") }', '{namespace!="web" or container in ("app","side")}'],
    ['{pod not_in ("web-0")}', '{pod not_in ("web-0")}'],
    // 정규식의 역슬래시는 따옴표 안에서 한 번 더 적는다. 어느 따옴표로 써도 같은 글로 간다.
    ['pod:~"a\\\\.b"', 'pod:~"a\\\\.b"'],
    ["pod:~`a\\.b`", 'pod:~"a\\\\.b"'],
    ["{pod=~'web-.*'}", '{pod=~"web-.*"}'],
    ["pod:in('web-0', `api`)", 'pod:in("web-0","api")'],
    ['pod:"a\\"b"', 'pod:"a\\"b"'],
    ['{pod=""}', '{pod=""}'],
    // 예약어와 같은 이름은 뜻이 갈리지 않는 자리에서만 그대로 받는다.
    ['pod:"not"*', 'pod:"not"*'],
    ["pod:not-api*", 'pod:"not-api"*'],
    ["pod:nothing*", 'pod:"nothing"*'],
    ["pod:*or*", 'pod:*"or"*'],
    ["pod:in(and, or)", 'pod:in("and","or")'],
    ["!pod:*", "!(pod:*)"],
  ];
  for (const [query, sent] of cases) expect([query, counted(query)]).toEqual([query, sent]);
});

test("받는 상한을 채운 이름 정규식은 새로 적으면서 길어져도 보내고, 저장소가 받는 길이를 넘는 것만 거절한다", () => {
  const pods = (count: number, width: number, tail: string) => Array.from({ length: count }, (_, i) => "api-" + String(i).padStart(width, "0") + tail).join("|");
  const values = [
    "pod:~`^(" + pods(600, 3, "\\.web") + ")$`",
    "pod:~'^(" + pods(817, 5, "") + "|side-[^\"`]+)$'",
    "pod:~`" + "\\".repeat(QUERY_MAX_BYTES - 7) + "`",
    "pod:'" + '"'.repeat(QUERY_MAX_BYTES - 6) + "'",
    "!pod:!'" + '"'.repeat(QUERY_MAX_BYTES - 8) + "'",
    "!(!(pod:!='" + '"'.repeat(QUERY_MAX_BYTES - 14) + "'))",
  ];
  for (const query of values) {
    expect(Buffer.byteLength(query)).toBeLessThanOrEqual(QUERY_MAX_BYTES);
    const sent = counted(query);
    expect([query.slice(0, 20), sent.startsWith("거절"), Buffer.byteLength(sent) <= 16_384]).toEqual([query.slice(0, 20), false, true]);
  }
  for (const query of ["a ".repeat(QUERY_MAX_BYTES / 2 - 1), "l".repeat(4000) + ":(" + "a ".repeat(2000) + ")"]) expect([query.slice(0, 20), counted(query)]).toEqual([query.slice(0, 20), "거절: query_too_long"]);
});

test("이름의 값도 글과 같은 규칙으로 푼다: 따옴표와 역슬래시가 아닌 이스케이프는 어느 자리에서도 저장소로 가지 않는다", () => {
  for (const escape of ["\\x2d", "\\u002d", "\\t"]) for (const query of [
    `pod:"web${escape}0"`, `pod:'web${escape}0'`, `pod:"web${escape}"*`, `pod:*"${escape}0"*`, `pod:="web${escape}0"`, `pod:~"web${escape}.*"`, `pod:!~"web${escape}.*"`, `pod:(web-1 or "web${escape}0")`,
    `pod:in(web-1, "web${escape}0")`, `pod:contains_any("web${escape}0")`, `pod:i("web${escape}0")`, `pod:exact("web${escape}0")`, `pod:re("web${escape}.*")`,
    `{pod="web${escape}0"}`, `{pod!~"web${escape}.*"}`, `{pod in ("web${escape}0")}`, `{pod not_in (web-1, "web${escape}0")}`, `_stream:{pod=~"web${escape}.*"}`,
  ]) expect([query, counted(query)]).toEqual([query, "거절: log_count_form"]);
});

test("닫는 괄호 뒤에는 빈칸이나 and, or가 있어야 한다", () => {
  for (const query of ["pod:in(web)error", "pod:exact(web)timeout", "pod:(web-0)error", "(error)timeout", "(error)(timeout)", "(error)!timeout", '(error)"timeout"', "(error)-timeout", "(error)android", '{namespace="web"}error', '{namespace="web"}(error)', "pod:in(web)pod:web-0", "((error)timeout)"]) expect([query, counted(query)]).toEqual([query, "거절: log_count_form"]);
  const cases: readonly (readonly [string, string])[] = [
    ["pod:in(web) error", '(pod:in("web") and "error")'],
    ["pod:exact(web)and timeout", '(pod:exact("web") and "timeout")'],
    ["(error)or(timeout)", '("error" or "timeout")'],
    ["((error) (timeout))", '("error" and "timeout")'],
    ["error and (timeout or panic)", '("error" and ("timeout" or "panic"))'],
    ["a or b and c", '("a" or ("b" and "c"))'],
    ["(a or b) and (c)", '(("a" or "b") and "c")'],
  ];
  for (const [query, sent] of cases) expect([query, counted(query)]).toEqual([query, sent]);
});

const PARTIAL = [
  "error (timeout or panic)",
  "err*", '"err"*', "'err'*", '`err`*', "*rro*", '*"rro"*', "err *rro*", "_msg:*", '~"err.*"', '_msg:~"err.*"', '_msg:!~"err.*"', '_msg:="err"', '_msg:="err"*', '_msg:!="err"', '_msg:>"e"', '_msg:<="e"',
  "(err*)", "!(err*)", "not err*", "_msg:(error or err*)", '_msg:(error or ~"e")', '"_msg":err*', "'_msg':err*", "level:err*", 'level:~"e.*"', '"level":="e"*', "error and (timeout or (disk and ful*))", WEB + " err*", "pod:web-0 err*",
  "i(err*)", "i(error)", "_msg:i(err*)", "_msg:I (err*)", 're("e.*")', '_msg:re("e")', "exact(err*)", '_msg:string_range("a","f")', "_msg:len_range(5,9)", "len_range (5, 9)", "_msg:range(1,9)", "level:range(1,9)", 'seq("a","b")', "_msg:in(error)", "_msg:contains_any(err*)",
  "_msg:contains_common_case(error)", "_msg:value_type(uint8)", "_msg:eq_field(pod)", '_msg:pattern_match("a<N>")', "_msg:json_array_contains_any(a)", "ipv4_range(10.0.0.0/8)", "새함수(error)", "options(concurrency=1) error", "po*:web", '"po"*:web', "*:error",
  '"err*"', '"er*or"', '"token="', '"=abc"', '"a b "', '" a"', '""', "error-", '"\\x65rror"', '"오\\xeb"', '"\\u0065rror"', '"a\\tb"', '"\uFFFD"', '"a \uFFFD"', '"+"', '"😀"',
];

test("글을 낱말의 일부로 세는 꼴은 괄호, 아니다, 칸의 이름, 따옴표, 함수로 감싸도 거절한다", () => {
  for (const query of PARTIAL) expect([query, counted(query)]).toEqual([query, "거절: log_text_filter"]);
});

test("파이프와 모르는 꼴은 이름을 나눠 거절한다: 이름의 칸에 넣은 하위 질의와 다른 칸, 칸 이름의 별표, 숫자와 시각의 범위", () => {
  for (const query of ["* | stats count() c", "error | uniq by (_msg)", "error | filter timeout", '* | filter _msg:~"e"', "* | extract \"a<b>\"", "* | rename _msg as pod", "* | copy _msg pod", "error | count()", "a or b | filter c"]) expect([query, counted(query)]).toEqual([query, "거절: log_count_pipe"]);
  for (const query of [
    'pod:in(_msg:~"e" | fields pod)', "pod:in(error | fields pod)", "pod:in(*)", "pod:in()", '_stream_id:in(_msg:~"e" | fields _stream_id)', "pod:eq_field(_msg)", "pod:lt_field(_msg)", "pod:len_range(1,5)", 'pod:string_range("a","b")', 'pod:>"a"', 'pod:(_msg:~"e")', "pod:web-0:x", "pod:web*b", "pod:*web",
    "pod:not", "pod:not*", "pod:NOT*", "pod:or*", "pod:and*", "pod:(web-0 or not*)", "not*", "error or*", "error and*", "error not*",
    '"_m*":error', '"":error', "_stream_id:0000", '_stream:"web"', "_time:[2026-01-02T00:00:00Z, 2026-01-02T01:00:00Z]", "_time:>5m", "_time:day_range[08:00, 18:00]", "_time:5m offset 1h", "_time:(5m)", "_time:5m*",
    '{_msg=~"e.*"}', '{level=~"e.*"}', '{app="web"}', '{"_msg"=~"e"}', '{namespace="web"', "{}", "{namespace}", '{namespace="web" pod="x"}', "(error", "error)", "()", "error and", "or error", "error or or timeout", "not", "and", "error & timeout", '"error"timeout', 'error"timeout"', "error, timeout", "😀", "a:b:c", "# error",
    "(".repeat(40) + "error" + ")".repeat(40), "!!error", "not !error", "!!pod:web-0", "pod:!!web-0", "!".repeat(40) + "error",
  ]) expect([query, counted(query)]).toEqual([query, "거절: log_count_form"]);
});

test("정한 오류 구절 스무 개는 글자 그대로 가고, 한 글자라도 다르면 정규식이라 거절한다", () => {
  const queries = LOG_APPS.flatMap((app) => phrasesOf(app).map((phrase) => phraseQuery(app, phrase)));
  expect(queries).toHaveLength(20);
  for (const query of queries) {
    expect([query, counted(query)]).toEqual([query, query]);
    for (const changed of [query + " ", query + " error", query.replace(":~`^", ":~`"), query.slice(0, -1) + ".*`"]) expect([changed, counted(changed)]).toEqual([changed, "거절: log_text_filter"]);
  }
});

test("글을 보는 모드의 줄 수 세기는 질의를 고치지 않고, 거절도 그대로다", () => {
  for (const query of ["err*", '_msg:~"e.*"', " error  timeout ", "* | stats by (pod) count() c", '{app="web"}', "i(error)", "_msg:len_range(5,9)", "(error", "error | filter timeout", "pod:not*", 'pod:"web\\x2d0"', "pod:in(web)error"]) expect([query, counted(query, true)]).toEqual([query, query]);
  expect(counted("error | count()", true)).toBe("거절: query_unproven");
});
