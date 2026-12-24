// LogsQL 질의가 요청의 시간 창 안에서만 읽는지 본다. 완전한 파서가 아니다: 아는 꼴만 통과시키고 나머지는 입증하지 못한 것으로 돌려준다.
// VictoriaLogs(v1.53.0)는 start·end를 질의와 모든 하위 질의의 필터에 AND로 더한다(lib/logstorage/parser.go의 AddTimeFilter와 visitSubqueries). 그래서 질의 속 _time은 창을 좁힐 뿐이다.
// 그 창을 벗어나는 길은 둘이다: options(...)의 ignore_global_time_filter·time_offset과, 앞뒤 줄을 창 밖에서 다시 찾는 stream_context 파이프.

// 줄을 고르고 세는 파이프만 받는다. extract·replace·format·rename처럼 값이나 이름을 바꾸는 파이프는 비밀의 꼴을 깨뜨려 비밀 검사를 지나가게 한다. join·union은 다른 질의를 더 돌린다.
const PIPES: ReadonlySet<string> = new Set([
  "fields", "keep", "delete", "del", "rm", "drop", "sort", "order", "limit", "head", "offset", "skip", "first", "last", "top", "uniq", "filter", "where", "stats", "field_names", "field_values", "sample",
]);

// Go의 strconv가 푸는 꼴만 글로 본다. 다른 이스케이프가 있으면 VictoriaLogs는 따옴표를 한 글자로 읽어, 어디까지가 글인지가 달라진다.
const STRING = /"(?:[^"\\\n]|\\(?:[abfnrtv\\"]|x[0-9A-Fa-f]{2}|u(?![dD][89A-Fa-f])[0-9A-Fa-f]{4}))*"|'(?:[^'\\\n]|\\(?:[abfnrtv\\']|x[0-9A-Fa-f]{2}|u(?![dD][89A-Fa-f])[0-9A-Fa-f]{4}))*'|`[^`]*`/y;
const PIPE = /\|\s*([a-z_]+)(?=[\s|()]|$)/y;

export function isBoundedLogsQl(query: string): boolean {
  let bare = "";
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
      i = PIPE.lastIndex;
    } else if (char === "#") {
      return false;
    } else {
      bare += char;
      i += 1;
    }
  }
  // Go의 소문자 변환은 İ를 i로 바꾼다. 낱말의 경계는 보지 않는다: 넘치게 거절하는 쪽이다.
  return !/options\s*\(/i.test(bare.replaceAll("\u0130", "i"));
}
