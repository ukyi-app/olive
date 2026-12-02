// 정적 시험의 심벌 쓰임 세기. 타입·주석을 지운 실행 코드(Bun 변환)에서 심벌 이름이 나온 수와, 그 파일이 별칭으로 들인 이름(import·
// export·구조 분해의 `이름 as 별칭`, `이름: 별칭`)이 쓰인 수를 더한다. 정의·import·점 호출·문자열 키 모두 한 번씩 센다. 그래서 허용
// 위치마다 정확한 수를 단언하면 별칭 호출과 정의 파일 안의 두 번째 호출이 수를 바꾼다.
// 함정: 이름을 문자열로 조립해 부르는 것(`obj["make" + "X"]`)은 세지 못한다. 그런 코드는 리뷰가 막는다.
import { list, readText } from "../../files.ts";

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

// src/의 파일마다 심벌의 실행 시 쓰임 수(0인 파일은 싣지 않는다).
export async function usesInSrc(symbol: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const path of (await list("src/**/*.ts")).sort()) {
    const n = symbolUses(await readText(path), symbol);
    if (n > 0) out[path] = n;
  }
  return out;
}
