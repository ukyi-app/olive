// 배운 문장이 관리자가 직접 한 말에서 나왔는가. 저장하기 직전에 묻는 순수 함수다.
// said는 병합 전에도 쓰일 수 있는 등급이라 막는 쪽으로 기운다: 인용이나 물은 말인지 모르면 arranged로 낮춘다.
// 표본과 막지 못하는 것(let_through)은 test/fixtures/learn-origin.json에 있다.
import { CUT, outside } from "../frontdoor/asked-publication.ts";

export type LearnGrade = "said" | "arranged";

export interface OriginWord {
  readonly requestId: string;
  readonly receivedAt: number;
  // 입력 자료의 request 칸이다. quoted와 record에는 남의 글과 올리브의 답이 있어 넘기지 않는다.
  readonly request: string;
}

export interface OriginInput {
  readonly sentence: string;
  readonly basis: readonly string[];
  // 새것부터 하나에서 셋이고 첫째가 지금 말이다.
  readonly words: readonly OriginWord[];
}

export type OriginVerdict =
  | { readonly grade: LearnGrade; readonly sources: readonly string[]; readonly saidAt: number }
  | { readonly refused: "basis_not_found" };

// 이보다 긴 말은 붙여 넣은 글이나 로그로 본다. 잰 값이 아니라 어림이고, 아래의 글자 수와 절반도 그렇다.
const WORD_CHARS = 600;
const WORD_LINES = 5;
// 맞장구를 뗀 근거가 빈칸을 빼고 이보다 짧으면 알려 준 내용이 없다고 본다.
const GROUND_CHARS = 6;
const HEAD_CHARS = 2;

// 보이지 않는 글자는 정규화보다 먼저 뺀다: 남으면 눈에는 같은 두 글이 어긋나고, 자모 사이에 끼면 한 글자로 합쳐지지 않는다.
const plain = (text: string) => text.replace(/\p{DI}+/gu, "").normalize("NFKC").toLowerCase();
// 견주는 꼴. 모델은 굽은 따옴표를 곧게 펴고 굵게 적은 표시를 떼어 옮기곤 한다. 수 사이의 별표는 둔다: 떼면 "2*3"이 "23"의 근거가 된다.
const BOLD = /(?<![a-z0-9*])\*+|(?<!\*)\*+(?![a-z0-9*])/g;
const flat = (text: string) => plain(text).replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(BOLD, "").replace(/\s+/g, " ").trim();

// 디스코드의 인용 줄. >>> 는 그 뒤의 모든 글을 인용한다. 사람을 부른 뒤에 붙여 넣은 >도 인용으로 본다.
const LEAD = String.raw`^[ \t]*(?:<@[!&]?\d+>[ \t]*)*`;
const QUOTED_REST = new RegExp(`${LEAD}>>>.*`, "ms");
const QUOTED_LINE = new RegExp(`${LEAD}>.*$`, "gm");
const typed = (request: string) => plain(request).replace(QUOTED_REST, CUT).replace(QUOTED_LINE, CUT);

// 겹화살괄호와 따옴표와 코드 속, 취소선을 뺀 글. 어디까지가 인용인지 모르면 null이다.
// 닫는 괄호가 없으면 글 끝까지 한 번에 읽는다: 여는 괄호마다 끝까지 다시 찾으면 여는 괄호만 가득한 글에서 시간이 길이의 제곱으로 는다.
function unquoted(text: string): string | null {
  const rest = text.replace(/《[^》]*》?|«[^»]*»?|~~[^]*?~~/g, (cut) => (cut[0] === "~" || cut.endsWith(cut[0] === "《" ? "》" : "»") ? CUT : cut[0]!));
  const kept = /[《》«»]/.test(rest) ? null : outside(rest);
  return kept === null ? null : flat(kept);
}

// NFKC는 ㅇ(U+3147)을 첫소리 자모(U+110B)로 바꾼다.
const YES = /^(?:응|네|예|어|그래|맞아|맞습니다|좋아|알겠어|\u110B\u110B|ok|그렇게 해)(?:요)?(?=[\s,.!~]|$)[\s,.!~]*/u;
function withoutYes(piece: string): string {
  for (let text = piece; ; ) {
    const next = text.replace(YES, "");
    if (next === text) return text;
    text = next;
  }
}

// 조각 뒤로 같은 문장이 물음으로 끝나는가. 쉼표는 문장의 끝이 아니다: "일요일에 쉬는 거지, 맞아?". 낱말 속의 점도 아니다: "v1.2로 도는 거야?".
const ASKS_ON = /^(?:[^.!?❓❔]|[.!](?! |$))*[?❓❔]/u;
const ASKS = /[?❓❔]/u;

const NAMES = /[a-z0-9]+(?:[._/:@-]+[a-z0-9]+)*/g;
const namesIn = (text: string): readonly string[] => text.match(NAMES) ?? [];
const wordsIn = (text: string) => text.split(" ").map((word) => word.replace(/[^\p{L}\p{N}]/gu, "")).filter((word) => word !== "");

export function judgeOrigin({ sentence, basis, words }: OriginInput): OriginVerdict {
  const said = words.map((word) => {
    const raw = typed(word.request);
    const own = unquoted(raw);
    const whole = plain(word.request);
    const pasted = [...whole].length > WORD_CHARS || whole.split("\n").length > WORD_LINES;
    return { word, raw: flat(raw), own, pasted };
  });
  // 배운 턴의 말은 조각이 없어도 늘 든다: 그 말을 잊으면 거기서 배운 문장도 사라져야 한다.
  const used = new Set([said[0]!.word.requestId]);
  const grounds: string[] = [];
  let firm = true;
  for (const piece of new Set(basis.map(flat))) {
    if (piece === "" || piece.includes(CUT)) return { refused: "basis_not_found" };
    // 조각도 말과 같은 규칙으로 인용을 뺀다. 관리자가 낱말 하나를 따옴표로 감싼 말을 통째로 옮긴 조각은 근거이고, 인용뿐인 조각은 아니다.
    const own = unquoted(piece);
    const inOwn = own !== null && own.replaceAll(CUT, "").trim() !== "" ? own : null;
    const hit = said.find((one) => one.raw.includes(piece) && (one.own === null || (inOwn !== null && one.own.includes(inOwn))));
    if (hit === undefined) return { refused: "basis_not_found" };
    used.add(hit.word.requestId);
    if (hit.own === null || inOwn === null || hit.pasted) {
      firm = false;
      continue;
    }
    // 물은 말은 알려 준 말이 아니다: "백업은 언제 해?"의 낱말로 "백업은 언제나 매일이다"를 지을 수 있다.
    if (ASKS.test(inOwn) || ASKS_ON.test(hit.own.slice(hit.own.indexOf(inOwn) + inOwn.length))) firm = false;
    // 수나 이름의 가운데를 자른 조각이다: "15분까지"에서 옮긴 "5분까지".
    const names = new Set(namesIn(hit.own));
    if (namesIn(inOwn).some((name) => !names.has(name))) firm = false;
    grounds.push(withoutYes(inOwn.replaceAll(CUT, " ").replace(/\s+/g, " ").trim()));
  }
  // 다른 조각에 든 조각은 세지 않는다. 같은 글을 잘라 되풀이하면 글자 수가 찬다.
  const ground = grounds.filter((one, at) => one !== "" && !grounds.some((other, i) => i !== at && other.includes(one) && (other !== one || i < at))).join(" ");
  if ([...ground.replaceAll(" ", "")].length < GROUND_CHARS) firm = false;

  const claim = flat(sentence);
  const names = new Set(namesIn(ground));
  if (namesIn(claim).some((name) => !names.has(name))) firm = false;
  // 조사와 말끝이 달라지므로 낱말의 앞 글자만 견준다.
  const needed = wordsIn(claim);
  const found = needed.filter((word) => ground.includes([...word].slice(0, HEAD_CHARS).join("")));
  if (found.length * 2 < needed.length) firm = false;

  const sources = words.filter((word) => used.has(word.requestId));
  return { grade: firm ? "said" : "arranged", sources: sources.map((word) => word.requestId), saidAt: Math.min(...sources.map((word) => word.receivedAt)) };
}
