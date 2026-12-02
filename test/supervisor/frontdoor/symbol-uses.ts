// 정적 시험의 심벌 쓰임 세기. 타입·주석을 지운 실행 코드(Bun 변환)에서 심벌 이름이 나온 수와, 그 파일이 별칭으로 들인 이름(import·
// export·구조 분해의 `이름 as 별칭`, `이름: 별칭`)이 쓰인 수를 더한다. 정의·import·점 호출·문자열 키 모두 한 번씩 센다. 그래서 허용
// 위치마다 정확한 수를 단언하면 별칭 호출과 정의 파일 안의 두 번째 호출이 수를 바꾼다.
// 함정: 이름을 문자열로 조립해 부르는 것(`obj["make" + "X"]`)은 세지 못한다. 그런 코드는 리뷰가 막는다.
import { list, readText } from "../../files.ts";

// 운영 코드의 범위. 이미지가 싣는 코드는 src/ 하나이고(Dockerfile의 COPY src), 스크립트 확장자를 모두 본다.
export const SCRIPT_EXTENSIONS = "{ts,tsx,mts,cts,js,jsx,mjs,cjs}";
export const PRODUCTION_GLOB = `src/**/*.${SCRIPT_EXTENSIONS}`;

const transpiler = new Bun.Transpiler({ loader: "ts" });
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

// 심벌을 호출식 밖으로 꺼낸 자리(바인딩, 로컬 변수·인자로 넘김, 구조 분해, 별칭 import, 다시 내보냄). 쓰임 수는 이름이 나온 수라 꺼낸
// 참조를 여러 번 불러도 한 번으로 센다: 그래서 꺼내는 것 자체를 거절한다. 받는 꼴은 셋이다: 이름 바로 뒤가 여는 괄호(호출·정의,
// 선택 호출 ?.( 포함), 이름만 담은 문자열, 별칭 없는 import 지정자. 낸 값은 그 자리의 앞뒤 글자다(비면 꺼낸 곳이 없다).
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
    // 이름만 담은 문자열(장부 입력 검사의 이름표 등). 계산된 멤버 접근(o["이름"])은 꺼냄으로 본다.
    if ((before === '"' || before === "'" || before === "`") && after[0] === before && !/^.\s*\]/.test(after)) continue;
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

// 운영 코드의 파일마다 심벌의 실행 시 쓰임 수(0인 파일은 싣지 않는다).
export async function usesInSrc(symbol: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const path of (await list(PRODUCTION_GLOB)).sort()) {
    const n = symbolUses(await readText(path), symbol);
    if (n > 0) out[path] = n;
  }
  return out;
}
