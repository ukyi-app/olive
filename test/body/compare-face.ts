// 두 커밋의 본체가 같은 인자로 모델에게 주는 것(지시, 도구 목록, 나머지 argv)과 이 도구가 거치지 않는 진입점 코드를 줄 단위로 견준다.
// 시험이 아니다: 본체 이미지를 올리기 전에 손으로 돌린다.
//   bun test/body/compare-face.ts <앞 판의 커밋> <새 판의 커밋> [본체 init의 다섯째부터의 인자...]
// 인자를 읽는 곳과 결과를 읽는 법은 README "본체를 올리기 전에 견주기"에 있다.
// 종료 코드: 0 같음, 3 다름(바뀐 줄을 모두 낸다), 2 견주지 못함(인자를 받지 않는 판, 불러오지 못한 판, 틀린 사용법).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { root } from "../files.ts";

export const SAME = 0;
export const UNCOMPARED = 2;
export const DIFFERENT = 3;

// 판 하나. dir은 그 판의 소스를 푼 폴더다.
export interface Version {
  readonly name: string;
  readonly dir: string;
}

const PARTS = { instruction: "본체의 지시", tools: "도구", argv: "지시를 뺀 claude argv" } as const;
type Face = Readonly<Record<keyof typeof PARTS, readonly string[]>>;

// 이미지가 본체와 연결기로 짓는 진입점(images/body/Containerfile). 시험이 그 파일과 대조한다.
export const ENTRIES = ["src/main/body-init.ts", "src/main/body-mcp.ts"];
// 이 도구가 불러와 직접 부르는 둘.
const CONFIG = "src/body/config.ts";
const MCP = "src/body/mcp.ts";

// 앞의 고정 인자 넷. 견주는 글에는 나오지 않고 해석기의 꼴만 맞춘다.
const FIXED = ["/run/olive/relay", "/b", "/opt/claude/claude", "10001"];
const INSTRUCTION_FLAG = "--append-system-prompt";

// 값 하나를 "자리 = 값" 줄로 편다. 바뀐 줄만 보고도 어느 도구의 어느 칸인지 알 수 있다.
// 점이 든 칸 이름은 따옴표로 감싼다: 그대로 쓰면 겹친 칸과 같은 줄이 된다.
function flatten(path: string, value: unknown): string[] {
  const entries = typeof value === "object" && value !== null ? Object.entries(value) : [];
  if (entries.length === 0) return [`${path} = ${JSON.stringify(value)}`];
  return entries.flatMap(([key, child]) => flatten(Array.isArray(value) ? `${path}[${key}]` : `${path}.${/^\w+$/.test(key) ? key : JSON.stringify(key)}`, child));
}

// starts에서 import로 닿는 그 판의 파일(판의 뿌리 기준 경로). 타입만 가져오는 import는 실행되지 않아 따라가지 않는다.
function reach(dir: string, starts: readonly string[]): Set<string> {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const seen = new Set<string>();
  const queue = [...starts];
  for (const file of queue) {
    if (seen.has(file) || !existsSync(join(dir, file))) continue;
    seen.add(file);
    if (!file.endsWith(".ts")) continue;
    for (const { path } of transpiler.scanImports(readFileSync(join(dir, file), "utf8"))) if (path.startsWith(".")) queue.push(join(dirname(file), path));
  }
  return seen;
}

// 이미지는 실행하지만 이 도구는 거치지 않는 파일. 여기서 인자를 바꾸면 아래에서 지은 글에는 나오지 않는다.
export function bypassed(dir: string): string[] {
  const loaded = reach(dir, [CONFIG, MCP]);
  return [...reach(dir, ENTRIES)].filter((file) => !loaded.has(file));
}

const linesOf = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n") : []);

async function load(dir: string) {
  const config = (await import(join(dir, CONFIG))) as typeof import("../../src/body/config.ts");
  const mcp = (await import(join(dir, MCP))) as typeof import("../../src/body/mcp.ts");
  return { config, mcp };
}
type Loaded = Awaited<ReturnType<typeof load>>;

// 그 판의 해석기가 거절한 인자. problem은 해석기가 댄 이름이다.
// 함정: 해석기는 모르는 낱말을 앞에서 떼지 못해 다른 칸의 이름을 댈 수 있다. 그래서 앞에서부터 하나씩 늘려 처음 거절된 낱말도 찾는다.
function refusal({ config }: Loaded, words: readonly string[]): string | null {
  const parse = (count: number) => config.bodySettingsFromArgv([...FIXED, ...words.slice(0, count)]);
  const all = parse(words.length);
  if (all.ok) return null;
  const at = words.findIndex((_, index) => !parse(index + 1).ok);
  return `${JSON.stringify(words[at])}에서 거절했다(해석기가 댄 이름: ${all.problem})`;
}

// 본체가 부르는 것과 같은 함수로 짓는다: 지시와 argv는 본체 init의 해석, 도구는 연결기가 cmdline에서 읽은 값과 tools/list의 답이다.
async function faceOf({ config, mcp }: Loaded, words: readonly string[]): Promise<Face> {
  const given = [...FIXED, ...words];
  const parsed = config.bodySettingsFromArgv(given);
  if (!parsed.ok) throw new Error(`인자를 거절했다(${parsed.problem})`);
  const argv: string[] = [...config.claudeArgvFor(parsed.settings)];
  const at = argv.indexOf(INSTRUCTION_FLAG) + 1;
  const instruction = argv[at];
  if (at === 0 || instruction === undefined) throw new Error(`claude argv에 ${INSTRUCTION_FLAG}가 없다`);

  const written: string[] = [];
  const unused = async () => ({ kind: "error", code: "control_unavailable" }) as const;
  const switches = config.switchesFromCmdline(["/opt/olive/olive-body-init", ...given, ""].join("\0"));
  const server = mcp.createMcpServer({ ...switches, call: unused, report: unused, write: (line) => written.push(line), log: () => undefined });
  await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  const tools = JSON.parse(written.join("\n"))?.result?.tools;
  if (!Array.isArray(tools) || tools.length === 0) throw new Error("연결기가 도구 목록을 내지 않았다");

  return {
    instruction: instruction.split("\n"),
    tools: tools.flatMap((tool) => flatten(tool.name, tool)),
    argv: argv.map((arg, index) => (index === at ? "<지시>" : JSON.stringify(arg))),
  };
}

// 가장 긴 공통 줄을 남기고 바뀐 줄만 "- "(앞 판)와 "+ "(새 판)로 낸다. 차례만 바뀐 줄과 되풀이된 줄의 수도 다름이다.
export function changedLines(before: readonly string[], after: readonly string[]): string[] {
  const common = Array.from({ length: before.length + 1 }, () => new Array<number>(after.length + 1).fill(0));
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      common[i]![j] = before[i] === after[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
    }
  }
  const lines: string[] = [];
  let [i, j] = [0, 0];
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) [i, j] = [i + 1, j + 1];
    else if (j === after.length || (i < before.length && common[i + 1]![j]! >= common[i]![j + 1]!)) lines.push(`- ${before[i++]}`);
    else lines.push(`+ ${after[j++]}`);
  }
  return lines;
}

// 한쪽이라도 인자를 받지 않으면 아무것도 견주지 않는다: 아는 인자만으로 견준 결과는 올릴 본체의 것이 아니다.
export async function compare(before: Version, after: Version, words: readonly string[], say: (line: string) => void): Promise<number> {
  const loaded: Loaded[] = [];
  let refused = false;
  for (const [label, version] of [["앞 판", before], ["새 판", after]] as const) {
    try {
      const modules = await load(version.dir);
      const problem = refusal(modules, words);
      if (problem !== null) {
        refused = true;
        say(`${label} ${version.name}: 이 인자를 받지 않는다. ${problem}`);
      }
      loaded.push(modules);
    } catch (error) {
      say(`${label} ${version.name}: 불러오지 못했다. ${error instanceof Error ? error.message : String(error)}`);
      return UNCOMPARED;
    }
  }
  if (refused) {
    say("견주지 않았다.");
    return UNCOMPARED;
  }
  let faces: Face[];
  let skipped: string[];
  try {
    skipped = [...new Set([...bypassed(before.dir), ...bypassed(after.dir)])].sort();
    faces = [await faceOf(loaded[0]!, words), await faceOf(loaded[1]!, words)];
  } catch (error) {
    say(`본체의 글을 짓지 못했다. ${error instanceof Error ? error.message : String(error)}`);
    return UNCOMPARED;
  }
  say(`앞 판 ${before.name}, 새 판 ${after.name}, 인자: ${words.length === 0 ? "(없음)" : words.join(" ")}`);
  let different = false;
  for (const part of Object.keys(PARTS) as (keyof Face)[]) {
    const lines = changedLines(faces[0]![part], faces[1]![part]);
    say(`## ${PARTS[part]}: ${lines.length === 0 ? "같음" : "다름"} (${faces[0]![part].length}줄, ${faces[1]![part].length}줄)`);
    for (const line of lines) say(line);
    different ||= lines.length > 0;
  }
  const changed = skipped
    .map((file) => ({ file, was: linesOf(join(before.dir, file)), now: linesOf(join(after.dir, file)) }))
    .map((found) => ({ ...found, lines: changedLines(found.was, found.now) }))
    .filter(({ lines }) => lines.length > 0);
  say(`## 거치지 않는 진입점 코드: ${changed.length === 0 ? "같음" : "다름"} (파일 ${skipped.length}개 가운데 ${changed.length}개)`);
  if (changed.length > 0) say("이 도구는 이 파일을 거치지 않고 위의 글을 짓는다. 줄을 읽어 켜지는 기능이 바뀌는지 직접 본다.");
  for (const { file, was, now, lines } of changed) {
    say(`## ${file}: 다름 (${was.length}줄, ${now.length}줄)`);
    for (const line of lines) say(line);
  }
  return different || changed.length > 0 ? DIFFERENT : SAME;
}

function command(...argv: string[]): string {
  const result = Bun.spawnSync(argv, { cwd: root, stdin: "ignore" });
  if (result.exitCode !== 0) throw new Error(`${argv.slice(0, 2).join(" ")} 실패: ${result.stderr.toString().trim()}`);
  return result.stdout.toString().trim();
}

// 커밋 하나의 소스를 dir에 푼다. 작업 트리는 건드리지 않는다. 패키지는 이 저장소에 설치된 것을 쓴다.
function unpack(commit: string, dir: string): Version {
  const sha = command("git", "rev-parse", "--verify", "--end-of-options", `${commit}^{commit}`);
  mkdirSync(dir);
  command("git", "archive", "--format=tar", `--output=${dir}.tar`, sha);
  command("tar", "-xf", `${dir}.tar`, "-C", dir);
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  return { name: sha.slice(0, 8), dir };
}

async function main([before, after, ...words]: readonly string[]): Promise<number> {
  if (before === undefined || after === undefined) {
    console.error("사용: bun test/body/compare-face.ts <앞 판의 커밋> <새 판의 커밋> [본체 init의 다섯째부터의 인자...]");
    return UNCOMPARED;
  }
  try {
    const scratch = mkdtempSync(join(tmpdir(), "olive-compare-face-"));
    try {
      return await compare(unpack(before, join(scratch, "before")), unpack(after, join(scratch, "after")), words, (line) => console.log(line));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return UNCOMPARED;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
