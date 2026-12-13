// 정적 시험의 심벌 쓰임 세기. 타입·주석을 지운 실행 코드(Bun 변환)에서 심벌 이름이 나온 수와, 그 파일이 별칭으로 들인 이름(import·
// export·구조 분해의 `이름 as 별칭`, `이름: 별칭`)이 쓰인 수를 더한다. 정의·import·점 호출·문자열 키 모두 한 번씩 센다. 그래서 허용
// 위치마다 정확한 수를 단언하면 별칭 호출과 정의 파일 안의 두 번째 호출이 수를 바꾼다.
// 함정: 이름을 문자열로 조립해 부르는 것(`obj["make" + "X"]`)은 세지 못한다. 그 길은 모듈째 들이는 파일 열거(importersInSrc)로 막는다.
import { posix } from "node:path";
import { list, readText } from "../../files.ts";

// 운영 코드의 범위. 이미지가 싣는 코드는 src/ 하나이고(Dockerfile의 COPY src), 스크립트 확장자를 모두 본다.
export const SCRIPT_EXTENSIONS = "{ts,tsx,mts,cts,js,jsx,mjs,cjs}";
export const PRODUCTION_GLOB = `src/**/*.${SCRIPT_EXTENSIONS}`;

const transpiler = new Bun.Transpiler({ loader: "ts" });

// 타입·주석을 지운 실행 코드. 감독을 실행하는 Bun의 변환기로 읽으므로 원문의 주석·줄 배치는 결과에 남지 않는다.
export function executableCode(source: string): string {
  return transpiler.transformSync(source);
}

const escape = (name: string) => name.replace(/[$]/g, "\\$");

export function symbolUses(source: string, symbol: string): number {
  const code = transpiler.transformSync(source);
  const token = (name: string) => new RegExp(`(?<![\\w$])${escape(name)}(?![\\w$])`, "g");
  let count = (code.match(token(symbol)) ?? []).length;
  const aliases = new Set<string>();
  for (const m of code.matchAll(new RegExp(`(?<![\\w$])${escape(symbol)}\\s*(?:as\\s+|:\\s*)([A-Za-z_$][\\w$]*)`, "g"))) aliases.add(m[1] as string);
  // 별칭이 나온 수에서 별칭을 선언한 한 번은 뺀다(그 줄의 심벌 이름은 위에서 이미 셌다).
  for (const alias of aliases) count += Math.max(0, (code.match(token(alias)) ?? []).length - 1);
  return count;
}

// 장부 입력 검사의 이름표 자리: 문자열이 `exact(...)` 호출의 마지막 인자다. 문자열을 연 따옴표의 위치(quote)에서 닫는 따옴표 뒤가 바로
// 닫는 괄호이고, 거슬러 올라가 짝이 되는 여는 괄호 앞의 이름이 exact일 때만 참이다. 함정: 이름만 담은 문자열을 모두 받으면 문자열
// 상수로 메서드를 꺼내(o[key]) 여러 번 불러도 쓰임 수가 그대로다.
function isLedgerLabel(code: string, quote: number, symbol: string): boolean {
  if (!/^\s*\)/.test(code.slice(quote + symbol.length + 2))) return false;
  let depth = 0;
  for (let i = quote - 1; i >= 0; i -= 1) {
    const c = code[i] as string;
    if (c === ")" || c === "]" || c === "}") depth += 1;
    else if (c === "(" || c === "[" || c === "{") {
      if (depth > 0) {
        depth -= 1;
        continue;
      }
      return c === "(" && /(?<![\w$.])exact\s*$/.test(code.slice(Math.max(0, i - 16), i));
    }
  }
  return false;
}

// 심벌을 호출식 밖으로 꺼낸 자리(바인딩, 로컬 변수·인자로 넘김, 구조 분해, 별칭 import, 다시 내보냄, 문자열 키로 꺼냄). 쓰임 수는 이름이
// 나온 수라 꺼낸 참조를 여러 번 불러도 한 번으로 센다: 그래서 꺼내는 것 자체를 거절한다. 받는 꼴은 셋이다: 이름 바로 뒤가 여는 괄호
// (호출·정의, 선택 호출 ?.( 포함), 장부 입력 검사의 이름표(exact의 마지막 인자인 문자열), 별칭 없는 import 지정자. 낸 값은 그 자리의
// 앞뒤 글자다(비면 꺼낸 곳이 없다).
export function extractedUses(source: string, symbol: string): string[] {
  const found: string[] = [];
  const name = new RegExp(`(?<![\\w$])${escape(symbol)}(?![\\w$])`);
  const code = transpiler.transformSync(source).replace(/import\s*\{([^}]*)\}\s*from\s*(["'])[^"']*\2;?/g, (_whole, specifiers: string) => {
    for (const part of specifiers.split(",")) {
      const specifier = part.trim();
      if (specifier !== symbol && name.test(specifier)) found.push(`import { ${specifier} }`);
    }
    return "";
  });
  for (const m of code.matchAll(new RegExp(name.source, "g"))) {
    const at = m.index;
    const before = code[at - 1] ?? "";
    const after = code.slice(at + symbol.length);
    if (/^\s*(?:\?\.)?\(/.test(after)) continue;
    // 장부 입력 검사의 이름표만 받는다. 다른 자리의 문자열(상수, 계산된 멤버 접근 o["이름"])은 꺼냄으로 본다.
    if ((before === '"' || before === "'" || before === "`") && after[0] === before && isLedgerLabel(code, at - 1, symbol)) continue;
    found.push(code.slice(Math.max(0, at - 24), at + symbol.length + 24));
  }
  return found;
}

// 운영 코드의 파일마다 심벌을 꺼낸 자리(없는 파일은 싣지 않는다).
export async function extractionsInSrc(symbol: string): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const path of await list(PRODUCTION_GLOB)) {
    const found = extractedUses(await readText(path), symbol);
    if (found.length > 0) out[path] = found;
  }
  return out;
}

// 모듈 지정 문자열의 확장자를 뗀 경로. "./x"·"./x.ts"·"./x.js"를 같은 파일로 본다.
const moduleKey = (path: string) => path.replace(/\.(?:[cm]?[jt]s|[jt]sx)$/, "");

// from(저장소 기준 경로) 파일이 실행 시 들이는 모듈의 저장소 기준 경로(확장자 뗌). 정적 import, export … from, 동적 import()를 모두
// 지정 문자열로 읽고(Bun의 scan), 타입만 들인 것은 싣지 않는다. 이름을 거치지 않고 모듈째 들이는 길(import * as T 뒤의
// T["make" + "X"], Object.values(await import("./x.ts")))도 여기서는 들인 파일로 나온다. 상수끼리 이어 붙인 지정 문자열도 읽는다.
// 함정: 실행 중에 만든 지정 문자열(변수·함수 결과를 이어 붙인 import(dir + "x.ts"))은 읽지 못한다. 그런 코드는 리뷰가 막는다.
export function importedModules(source: string, from: string): string[] {
  const specifiers = transpiler.scan(source).imports.map((entry) => entry.path);
  // scan은 ES 모듈 안의 require()·import.meta.require()를 내지 않는다. 문자열 하나를 받는 호출은 변환한 코드에서 따로 읽는다.
  for (const m of transpiler.transformSync(source).matchAll(/(?<![\w$])require\s*\(\s*(["'`])([^"'`$]+)\1\s*\)/g)) specifiers.push(m[2] as string);
  const out = new Set<string>();
  for (const specifier of specifiers) {
    const path = specifier.startsWith(".") ? posix.normalize(posix.join(posix.dirname(from), specifier)) : specifier;
    out.add(moduleKey(path));
  }
  return [...out].sort();
}

// 운영 코드에서 target(저장소 기준 경로)을 실행 시 들이는 파일 목록(정렬).
export async function importersInSrc(target: string): Promise<string[]> {
  const key = moduleKey(target);
  const out: string[] = [];
  for (const path of (await list(PRODUCTION_GLOB)).sort()) {
    if (path !== target && importedModules(await readText(path), path).includes(key)) out.push(path);
  }
  return out;
}

// 운영 코드의 파일마다 심벌의 실행 시 쓰임 수(0인 파일은 싣지 않는다).
export async function usesInSrc(symbol: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const path of (await list(PRODUCTION_GLOB)).sort()) {
    const n = symbolUses(await readText(path), symbol);
    if (n > 0) out[path] = n;
  }
  return out;
}
