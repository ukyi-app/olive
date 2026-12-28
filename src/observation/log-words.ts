// 줄인 모드에서 줄 수를 세는 질의를 읽는다. 로그의 글은 온전한 낱말과 구절로만 찾게 한다: 글을 보여 주지 않아도 건수가 답이라, 낱말의 일부로 셀 수 있으면 숨긴 글이 드러난다.
// 거절할 것을 찾지 않고 아는 꼴만 읽는다. 읽은 것은 따옴표와 괄호를 붙여 새로 적어 보내므로, 여기와 VictoriaLogs(v1.53.0)가 같은 글을 다르게 읽는 자리가 없다.
import { LOG_APPS, phraseQuery, phrasesOf } from "../diagnosis/log-phrases.ts";
import { STRING } from "./logsql.ts";
import { QUERY_MAX_BYTES } from "./request.ts";

// log_text_filter: 글을 온전한 낱말이나 구절이 아닌 것으로 찾는다. log_count_pipe: 파이프가 있다(건수는 파이프를 보지 않고 센다). log_count_form: 그 밖의 모르는 꼴.
export type CountRefusal = "log_text_filter" | "log_count_pipe" | "log_count_form" | "query_too_long";
export type CountQuery = { readonly ok: true; readonly query: string } | { readonly ok: false; readonly reason: CountRefusal };

// 쿠버네티스의 이름과 출력의 갈래(stdout, stderr)가 드는 칸. 수집기가 채우고(homelab의 platform/observability/stack/vector/vector.yaml) 값은 다른 조회에서도 보인다.
// 앱이 쓴 글이 드는 칸을 넣지 않는다: 이 칸들은 접두사와 정규식으로도 찾을 수 있다.
const NAME_FIELDS: ReadonlySet<string> = new Set(["namespace", "pod", "container", "stream"]);

// 진단의 도구가 정한 표에서만 짓는 정규식 질의. 표의 글자 그대로일 때만 받는다. 표를 바꾼 진단은 중계를 먼저 올려야 센다.
const PHRASES: ReadonlySet<string> = new Set(LOG_APPS.flatMap((app) => phrasesOf(app).map((phrase) => phraseQuery(app, phrase))));

const MAX_DEPTH = 32;
// 저장소가 받는 질의의 길이(-search.maxQueryLen의 기본값). 새로 적으면 따옴표와 괄호와 and가 붙어 받은 것보다 길어지므로 받는 상한과 따로 잰다.
const SENT_MAX_BYTES = 16_384;
const WORD = /[\p{L}\p{Nd}_][\p{L}\p{Nd}_.\/-]*/uy;
const KEYWORD = /^(?:and|or|not)$/i;
// 별표가 붙은 예약어(not*)는 잇는 말도 접두사도 아니다: 잇는 말로 읽으면 이름을 찾는 질의가 소리 없이 부정으로 바뀐다.
const AND = /\s*and(?![\p{L}\p{Nd}_.\/:*-])/iuy;
const OR = /\s*or(?![\p{L}\p{Nd}_.\/:*-])/iuy;
const NOT = /\s*(?:[!-]|not(?![\p{L}\p{Nd}_.\/:*-]))/iuy;
const KEYWORD_PREFIX = /(?:and|or|not)\*/iy;
const COLON = /\s*:/y;
const SPACE = /\s*/y;
const END = /(?=[\s)|]|$)/y;
const SINCE = /\s*(?:\d{1,6}[smhdw]){1,4}(?=[\s)|]|$)/y;
const VALUE_LIST = /(?:in|contains_any|contains_all)\s*\(/iy;
const VALUE_CALL = /(?:i|exact|re)\s*\(/iy;
const LABEL_LIST = /\s*(?:not_)?in\s*\(/iy;
const LABEL_MATCH = /\s*(?:=~|!~|!=|=)\s*/y;

// 저장소는 낱말로 보는 글자로 시작하고 끝난 구절에서만 양 끝의 경계를 본다.
const WHOLE = /^[\p{L}\p{Nd}_](?:[^*\p{Cc}\uFFFD]*[\p{L}\p{Nd}_])?$/u;

// 따옴표 속의 글. 따옴표와 역슬래시 말고 다른 이스케이프는 받지 않는다: 바이트로 적으면 글자의 일부가 된다.
function unquote(literal: string): string | null {
  const inner = literal.slice(1, -1);
  if (literal.startsWith("`")) return inner;
  return /\\[^\\"']/.test(inner.replaceAll("\\\\", "")) ? null : inner.replace(/\\(.)/g, "$1");
}
const quote = (text: string): string => `"${text.replace(/[\\"]/g, "\\$&")}"`;

export function countQuery(query: string): CountQuery {
  if (PHRASES.has(query)) return { ok: true, query };
  let at = 0;
  let reason: CountRefusal = "log_count_form";
  const partial = (): null => {
    reason = "log_text_filter";
    return null;
  };
  const take = (pattern: RegExp): string | null => {
    pattern.lastIndex = at;
    const match = pattern.exec(query);
    if (match === null) return null;
    at = pattern.lastIndex;
    return match[0];
  };
  const ahead = (pattern: RegExp): boolean => {
    pattern.lastIndex = at;
    return pattern.test(query);
  };
  const eat = (char: string): boolean => {
    take(SPACE);
    if (query[at] !== char) return false;
    at += 1;
    return true;
  };
  const star = (): string => {
    if (query[at] !== "*") return "";
    at += 1;
    return "*";
  };

  // 이름의 값. 정규식도 여기를 지나므로 별표와 역슬래시는 글자로 남는다.
  const operand = (): string | null => {
    const literal = take(STRING);
    const text = literal === null ? take(WORD) : unquote(literal);
    return text === null ? null : quote(text);
  };
  // 여는 괄호 다음부터. 하위 질의는 값이 아니라서 여기서 떨어진다.
  const operands = (): string | null => {
    const values: string[] = [];
    do {
      take(SPACE);
      const value = operand();
      if (value === null) return null;
      values.push(value);
    } while (eat(","));
    return eat(")") ? values.join(",") : null;
  };
  const fieldName = (): string | null => {
    take(SPACE);
    const literal = take(STRING);
    if (literal === null) return take(WORD);
    const name = unquote(literal);
    return name !== null && /^[\p{L}\p{Nd}_][\p{L}\p{Nd}_.\/-]*$/u.test(name) ? name : null;
  };

  const selector = (): string | null => {
    let text = "{";
    for (;;) {
      const name = fieldName();
      if (name === null || !NAME_FIELDS.has(name)) return null;
      const list = take(LABEL_LIST);
      const match = list ?? take(LABEL_MATCH);
      const value = match === null ? null : list === null ? operand() : operands();
      if (value === null) return null;
      text += list === null ? name + match!.trim() + value : `${name} ${/not_/i.test(list) ? "not_in" : "in"} (${value})`;
      if (eat("}")) return text + "}";
      if (take(OR) !== null) text += " or ";
      else if (eat(",")) text += ",";
      else return null;
    }
  };

  const nameValue = (field: string): string | null => {
    const list = take(VALUE_LIST);
    if (list !== null) {
      const values = operands();
      return values === null ? null : `${field}:${list.slice(0, -1).trim().toLowerCase()}(${values})`;
    }
    const call = take(VALUE_CALL);
    if (call !== null) {
      take(SPACE);
      const value = operand();
      if (value === null) return null;
      const text = value + star();
      return eat(")") ? `${field}:${call.slice(0, -1).trim().toLowerCase()}(${text})` : null;
    }
    if (ahead(KEYWORD_PREFIX)) return null;
    const operator = query[at] === "~" || query[at] === "=" ? query[at++]! : star();
    if (operator === "*" && ahead(END)) return field + ":*";
    if (operator !== "*") take(SPACE);
    const value = operand();
    if (value === null) return null;
    const tail = operator === "~" ? "" : star();
    return (operator === "*" && tail === "") || !ahead(END) ? null : field + ":" + operator + value + tail;
  };

  const textValue = (field: string | null): string | null => {
    const literal = take(STRING);
    const word = literal === null ? take(WORD) : null;
    if (literal === null && word === null) {
      if (field === null && star() !== "" && ahead(END)) return "*";
      return /[*~=<>]/.test(query[at] ?? "") || query[at - 1] === "*" ? partial() : null;
    }
    if (word !== null && KEYWORD.test(word)) return null;
    // 낱말 뒤의 괄호는 함수의 인자다. 이름을 가르지 않는다: 새 판이 더한 함수도 여기서 떨어진다.
    if (query[at] === "*" || (word !== null && ahead(/\s*\(/y))) return partial();
    if (!ahead(END)) return null;
    const text = literal === null ? word : unquote(literal);
    if (text === null || !WHOLE.test(text)) return partial();
    return (field === null || field === "_msg" ? "" : quote(field) + ":") + quote(text);
  };

  const inField = (name: string, depth: number): string | null => {
    if (name === "_time") {
      const since = take(SINCE);
      // offset은 창을 옮기는 말이라 찾는 낱말로 읽으면 뜻이 달라진다.
      return since === null || ahead(/\s*offset(?![\p{L}\p{Nd}_.\/:-])/iuy) ? null : "_time:" + since.trim();
    }
    if (name === "_stream") return eat("{") ? selector() : null;
    // 밑줄로 시작하는 나머지는 저장소가 뜻을 정한 칸이다.
    return name.startsWith("_") && name !== "_msg" ? null : negated(name, depth);
  };

  const atom = (field: string | null, depth: number): string | null => {
    if (depth > MAX_DEPTH) return null;
    if (eat("(")) {
      const inner = either(field, depth + 1);
      return inner !== null && eat(")") ? inner : null;
    }
    if (field === null) {
      if (eat("{")) return selector();
      const from = at;
      const name = fieldName();
      if (name !== null && take(COLON) !== null) return inField(name, depth + 1);
      at = from;
    }
    return field !== null && NAME_FIELDS.has(field) ? nameValue(field) : textValue(field);
  };
  // 겹친 부정(!!error)은 받지 않는다: 뜻이 없고, 하나마다 괄호가 붙어 길어진다.
  const negated = (field: string | null, depth: number): string | null => {
    if (take(NOT) === null) return atom(field, depth);
    const inner = ahead(NOT) ? null : atom(field, depth + 1);
    return inner === null ? null : `!(${inner})`;
  };
  const joined = (parts: readonly string[], word: string): string => (parts.length === 1 ? parts[0]! : `(${parts.join(` ${word} `)})`);
  const all = (field: string | null, depth: number): string | null => {
    const parts: string[] = [];
    for (;;) {
      const part = negated(field, depth);
      if (part === null) return null;
      parts.push(part);
      if (take(AND) !== null) continue;
      if (ahead(OR) || ahead(/\s*(?:[)|]|$)/y)) return joined(parts, "and");
      // 저장소는 닫는 괄호에 바로 붙은 글을 오류로 본다. 여기서 and를 넣으면 묻지 않은 조건이 된다.
      if (!ahead(END)) return null;
    }
  };
  const either = (field: string | null, depth: number): string | null => {
    const parts: string[] = [];
    do {
      const part = all(field, depth);
      if (part === null) return null;
      parts.push(part);
    } while (take(OR) !== null);
    return joined(parts, "or");
  };

  const text = either(null, 0);
  if (text === null) return { ok: false, reason };
  take(SPACE);
  if (at < query.length) return { ok: false, reason: query[at] === "|" ? "log_count_pipe" : "log_count_form" };
  return Buffer.byteLength(text) > SENT_MAX_BYTES ? { ok: false, reason: "query_too_long" } : { ok: true, query: text };
}
