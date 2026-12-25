// LogsQL 질의가 요청의 시간 창 안에서만 읽는지 본다. 완전한 파서가 아니다: 아는 꼴만 통과시키고 나머지는 입증하지 못한 것으로 돌려준다.
// VictoriaLogs(v1.53.0)는 start·end를 질의와 모든 하위 질의의 필터에 AND로 더한다(lib/logstorage/parser.go의 AddTimeFilter와 visitSubqueries). 그래서 질의 속 _time은 창을 좁힐 뿐이다.
// 그 창을 벗어나는 길은 둘이다: options(...)의 ignore_global_time_filter·time_offset과, 앞뒤 줄을 창 밖에서 다시 찾는 stream_context 파이프.

// 줄을 고르고 세는 파이프만 받는다. extract·replace·format·rename처럼 값이나 이름을 바꾸는 파이프는 비밀의 꼴을 깨뜨려 비밀 검사를 지나가게 한다. join·union은 다른 질의를 더 돌린다.
// 이 파이프들은 칸의 값을 그 칸의 이름으로만 낸다(top·uniq·stats의 by, field_values). 새로 이름을 받는 자리(hits as, rank as, field_names as)에는 수나 칸 이름만 든다.
const PIPES: ReadonlySet<string> = new Set([
  "fields", "keep", "delete", "del", "rm", "drop", "sort", "order", "limit", "head", "offset", "skip", "first", "last", "top", "uniq", "filter", "where", "stats", "field_names", "field_values", "sample",
]);

// stats에서 세거나 길이를 더하기만 하는 함수. 나머지는 원문을 JSON으로 감싸거나(values, uniq_values, row_any) 다른 이름으로 내주어(max, any, quantile) 꼴이나 이름으로 찾는 가림을 지나간다.
const STATS: ReadonlySet<string> = new Set(["count", "count_empty", "count_uniq", "count_uniq_hash", "sum_len", "rate"]);

// Go의 strconv가 푸는 꼴만 글로 본다. 다른 이스케이프가 있으면 VictoriaLogs는 따옴표를 한 글자로 읽어, 어디까지가 글인지가 달라진다.
export const STRING = /"(?:[^"\\\n]|\\(?:[abfnrtv\\"]|x[0-9A-Fa-f]{2}|u(?![dD][89A-Fa-f])[0-9A-Fa-f]{4}))*"|'(?:[^'\\\n]|\\(?:[abfnrtv\\']|x[0-9A-Fa-f]{2}|u(?![dD][89A-Fa-f])[0-9A-Fa-f]{4}))*'|`[^`]*`/y;
const PIPE = /\|\s*([a-z_]+)(?=[\s|()]|$)/y;
const STATS_BY = /\s*(?:by\s*)?(?=\()/iy;
const STATS_FUNCTION = /\s*([a-z_]+)\s*(?=\()/iy;

// 여는 괄호에서 짝이 되는 닫는 괄호의 다음 자리. 범위는 [1, 5)처럼 다른 모양으로 닫을 수 있어 괄호의 모양은 보지 않는다. 짝이 없으면 -1이다.
function pastParens(bare: string, from: number): number {
  let depth = 0;
  for (let i = from; i < bare.length; i += 1) {
    if ("([".includes(bare[i]!)) depth += 1;
    else if (")]".includes(bare[i]!) && --depth === 0) return i + 1;
  }
  return -1;
}

// stats 뒤의 글: [by] (칸) 다음에 "함수(칸) [if (필터)] [as] 이름"이 쉼표로 이어진다. 필터 속 하위 질의의 stats는 그 파이프의 차례에 따로 본다.
function onlyCounts(bare: string, from: number): boolean {
  STATS_BY.lastIndex = from;
  let at = STATS_BY.test(bare) ? pastParens(bare, STATS_BY.lastIndex) : from;
  while (at >= 0) {
    STATS_FUNCTION.lastIndex = at;
    const name = STATS_FUNCTION.exec(bare)?.[1];
    if (name === undefined || !STATS.has(name.toLowerCase())) return false;
    at = pastParens(bare, STATS_FUNCTION.lastIndex);
    while (at >= 0 && at < bare.length && !",|);".includes(bare[at]!)) at = "([".includes(bare[at]!) ? pastParens(bare, at) : at + 1;
    if (at >= 0 && bare[at] !== ",") return true;
    at += at < 0 ? 0 : 1;
  }
  return false;
}

// 파이프는 저마다 메모리를 들므로 하위 질의의 것까지 센다.
export function countPipes(query: string): number {
  return query.replace(new RegExp(STRING, "g"), '""').split("|").length - 1;
}

export function isBoundedLogsQl(query: string): boolean {
  let bare = "";
  const stats: number[] = [];
  for (let i = 0; i < query.length; ) {
    const char = query[i]!;
    if (char === '"' || char === "'" || char === "`") {
      STRING.lastIndex = i;
      const string = STRING.exec(query);
      if (string === null) return false;
      bare += '""';
      i = STRING.lastIndex;
    } else if (char === "|") {
      PIPE.lastIndex = i;
      const pipe = PIPE.exec(query);
      if (pipe === null || !PIPES.has(pipe[1]!)) return false;
      bare += pipe[0];
      if (pipe[1] === "stats") stats.push(bare.length);
      i = PIPE.lastIndex;
    } else if (char === "#") {
      return false;
    } else {
      bare += char;
      i += 1;
    }
  }
  if (!stats.every((from) => onlyCounts(bare, from))) return false;
  // Go의 소문자 변환은 İ를 i로 바꾼다. 낱말의 경계는 보지 않는다: 넘치게 거절하는 쪽이다.
  return !/options\s*\(/i.test(bare.replaceAll("\u0130", "i"));
}
