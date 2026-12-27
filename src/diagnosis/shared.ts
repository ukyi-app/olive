// 프로그램과 연결기가 주고받는 세 파일. 연결기는 Claude Code가 띄운 손자라 표준 입출력으로 이을 수 없다.
// - state.json: 프로그램이 쓰고 연결기가 조회마다 읽는다. 토큰은 프로그램만 셀 수 있다(모델의 스트림이 프로그램에게 온다).
// - queries.jsonl: 연결기가 조회 하나마다 한 줄을 붙이고, 프로그램이 메모를 만들 때 읽는다.
// - causes.json: 모델이 도구로 넘긴 원인. 연결기가 받을 때마다 통째로 바꾸고, 프로그램이 메모를 만들 때 읽는다.
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GradeClaim } from "./grade.ts";
import type { Limits, Stop } from "./limits.ts";

export interface SharedState {
  // 지금까지 시작한 응답의 수.
  readonly message: number;
  // 스트림에서 본 도구 부름의 ID. 연결기는 자기가 받은 부름이 여기 들 때까지 답하지 않는다: 그때 그 부름을 낸 응답의 입력 토큰이 세어져 있다.
  readonly calls: readonly string[];
  readonly used: number;
  // 지금 응답의 입력. 다음 응답은 적어도 이만큼을 다시 읽는다.
  readonly context: number;
  readonly closed: Stop | null;
  // 조회를 닫는 시각(epoch 밀리초). closed가 비어 있어도 이 시각부터는 묻지 않는다.
  readonly closesAt: number;
  readonly limits: Pick<Limits, "tokens" | "memoOutputTokens" | "responseOutputTokens" | "queries" | "relayBytes" | "answerBytes">;
}

export type Family = "kube" | "logs" | "metrics";

export interface QueryRecord {
  // 모델에게 준 답에도 적은 번호(Q1). 기록을 쓰는 쪽이 붙인다: 읽는 쪽은 깨진 줄을 버리므로 줄 번호로 매기면 뒤의 번호가 다른 조회를 가리킨다.
  readonly id: string;
  readonly family: Family;
  // 물은 자리. 모델이 쓴 글이라 메모에 싣기 전에 비밀 검사를 지난다.
  readonly target: string;
  readonly window: { readonly start: string; readonly end: string } | null;
  // absent: 그 이름의 대상이 없다는 답을 받았다. refused: 상한에 닿아 중계에 묻지 않았다.
  readonly outcome: "ok" | "partial" | "absent" | "failed" | "refused";
  readonly code: string | null;
  // 이어 읽을 커서를 받았으면 그 값, 커서로 물었으면 그 값.
  readonly next: string | null;
  readonly cursor: string | null;
  // 답은 온전한데 자료가 0건이다. 이름을 잘못 쓴 조회도 이렇게 온다.
  readonly empty?: true;
  // 답의 일부만 왔고 온 것에는 항목이 하나도 없다. 본 것이 없어 근거가 되지 않지만, 나머지에 있을 수 있어 0건이라고 적지도 않는다.
  readonly blank?: true;
  // 잘린 로그 답이 새 줄부터 온 것이다. 어느 쪽인지 모르면 비운다.
  readonly newest?: true;
  // 줄인 모드의 답이다: 앱과 사람이 쓴 글을 빼고 왔다.
  readonly withheld?: true;
  // 맞는 로그 줄이 하나 이상이라고 답이 말해 준다. 없으면 몇 줄인지 모른다.
  readonly counted?: true;
}

const STATE = "state.json";
const QUERIES = "queries.jsonl";
const CAUSES = "causes.json";

function replace(path: string, value: object): void {
  writeFileSync(`${path}.next`, JSON.stringify(value), { mode: 0o600 });
  renameSync(`${path}.next`, path);
}

export const writeState = (dir: string, state: SharedState): void => replace(join(dir, STATE), state);
export const writeCauses = (dir: string, causes: GradeClaim): void => replace(join(dir, CAUSES), causes);

// 모델이 넘기지 않았거나 읽지 못하면 null. 꼴은 부르는 쪽이 본다.
export function readCauses(dir: string): unknown {
  try {
    return JSON.parse(readFileSync(join(dir, CAUSES), "utf8"));
  } catch {
    return null;
  }
}

// 읽지 못하면 null. 프로그램이 처음 쓴 뒤에 연결기가 뜨므로 없는 것도 이상이다.
export function readState(dir: string): SharedState | null {
  try {
    return JSON.parse(readFileSync(join(dir, STATE), "utf8")) as SharedState;
  } catch {
    return null;
  }
}

export function appendQuery(dir: string, record: QueryRecord): void {
  appendFileSync(join(dir, QUERIES), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

// 조회가 없었으면 파일도 없다. 끝이 잘린 줄은 버린다(연결기가 쓰는 도중에 죽었다).
export function readQueries(dir: string): QueryRecord[] {
  let text: string;
  try {
    text = readFileSync(join(dir, QUERIES), "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return [];
    throw error;
  }
  return text.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line) as QueryRecord];
    } catch {
      return [];
    }
  });
}
