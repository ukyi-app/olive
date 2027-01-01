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

// 앞 글자에 붙는 문자가 이보다 길게 이어지면 뒤를 버린다. 정규화가 이어진 문자의 차례를 바꾸는 시간이 길이의 제곱으로 는다. 30은 유니코드의 스트림 안전 꼴(UAX #15)이 정한 수다.
// 반각 탁점 둘은 \p{M}이 아니지만 풀면 붙는 문자가 된다.
const STACKED = /([\p{M}\uFF9E\uFF9F]{30})[\p{M}\uFF9E\uFF9F]+/gu;
// 보이지 않는 글자는 정규화보다 먼저 뺀다: 남으면 눈에는 같은 두 글이 어긋나고, 자모 사이에 끼면 한 글자로 합쳐지지 않는다.
const plain = (text: string) => text.replace(/\p{DI}+/gu, "").replace(STACKED, "$1").normalize("NFKC").toLowerCase();
// 뺀 글의 둘째 글자부터를 채운다. 길이를 그대로 두어야 뺀 글과 원문의 자리가 같다. plain이 이런 글자를 지우므로 말에는 나오지 않는다.
const REST = "\u200b";
const hide = (quoted: string) => CUT + REST.repeat(quoted.length - 1);

// 견주는 꼴. 모델은 굽은 따옴표를 곧게 펴고 굵게 적은 표시를 떼어 옮기곤 한다. 수 사이의 별표는 둔다: 떼면 "2*3"이 "23"의 근거가 된다.
// from은 글자마다 받은 글에서의 자리다.
const BOLD = /(?<![a-z0-9*])\*+|(?<!\*)\*+(?![a-z0-9*])/g;
function level(typed: string): { readonly text: string; readonly from: readonly number[] } {
  const even = typed.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(BOLD, (stars) => REST.repeat(stars.length)).replace(/\s/g, " ");
  const from: number[] = [];
  let last = " ";
  for (let i = 0; i < even.length; i++) {
    const char = even[i]!;
    if (char === REST || (char === " " && last === " ")) continue;
    from.push(i);
    last = char;
  }
  if (last === " ") from.pop();
  return { text: from.map((i) => even[i]).join(""), from };
}
const flat = (text: string) => level(plain(text)).text;

// 디스코드의 인용 줄과 닫힌 코드 블록. >>> 는 그 뒤의 모든 글을 인용한다. 사람을 부른 뒤에 붙여 넣은 >도 인용으로 보고, 비교식(>=)은 아니다.
// 셋을 한 번에 찾아 먼저 열린 것이 이긴다: 코드 속의 >>> 는 프롬프트이고, 인용 줄 속의 코드 표식은 블록을 열지 않는다.
const LEAD = String.raw`^[ \t]*(?:<@[!&]?\d+>[ \t]*)*`;
const LIFTED = new RegExp(String.raw`${LEAD}>>>[^]*|${LEAD}>(?!=).*$|(?<!\x60)(\x60{3,})(?!\x60)[^]*?(?<!\x60)\1(?!\x60)`, "gm");
const lift = (text: string, block: (code: string) => string) => text.replace(LIFTED, (cut: string, fence?: string) => (fence === undefined ? CUT : block(cut)));

// 겹화살괄호와 홑화살괄호와 따옴표와 코드 속, 취소선을 뺀 글. 길이는 그대로다. 어디까지가 인용인지 모르면 null이다.
// 닫는 괄호가 없으면 글 끝까지 한 번에 읽는다: 여는 괄호마다 끝까지 다시 찾으면 여는 괄호만 가득한 글에서 시간이 길이의 제곱으로 는다.
// 빈칸만 사이에 둔 ~~ 둘은 짝이 아니다: 늘인 말끝("확인했어~~")과 다음 줄의 취소선이 짝이 되면 거둔 말이 남는다.
function unquoted(text: string): string | null {
  const rest = text.replaceAll("〈", "《").replaceAll("〉", "》").replaceAll("❝", "“").replaceAll("❞", "”")
    .replace(/《[^》]*》?|«[^»]*»?|~~(?!\s*~~)[^]*?~~/g, (cut) => (cut[0] === "~" || cut.endsWith(cut[0] === "《" ? "》" : "»") ? hide(cut) : cut));
  return /[《》«»]/.test(rest) ? null : outside(rest, hide);
}

// 시각과 화자, 시각과 로그 등급으로 시작하는 줄. 옮겨 온 대화나 로그다.
const STAMPED = new RegExp(
  String.raw`^[ \t]*\[?(?:\d{4}[-./]\d{1,2}[-./]\d{1,2}[ t])?\d{1,2}:\d{2}(?::\d{2}(?:[.,]\d{1,9})?)?(?:z|[+-]\d{2}:?\d{2})?\]?[ \t]+` +
    String.raw`(?:\[?(?:trace|debug|info|warn|warning|error|fatal)\]?(?![a-z0-9])|[^\s:\[\]]{1,20}:(?![/\d])).*$`,
  "gm",
);

const NAMES = /[a-z0-9]+(?:[._/:@-]+[a-z0-9]+)*/g;
const namesIn = (text: string): readonly string[] => text.match(NAMES) ?? [];

// text와 own은 견주는 꼴이고 자리가 같다. own은 인용을 뺀 글이다.
interface ReadWord {
  readonly word: OriginWord;
  readonly text: string;
  readonly own: string | null;
  readonly pasted: boolean;
  // 수나 이름의 가운데인 자리.
  readonly inName: ReadonlySet<number>;
  // 자리마다 그 앞에 있는 옮겨 온 줄의 글자 수. 두 자리의 값이 다르면 그 사이에 옮겨 온 줄이 있다.
  readonly stamped: readonly number[];
}
function readWord(word: OriginWord): ReadWord {
  const whole = plain(word.request);
  const typed = lift(whole, (code) => code);
  const { text, from } = level(typed);
  const masked = unquoted(lift(whole, hide));
  const own = masked === null ? null : from.map((i, at) => (masked[i] === typed[i] ? text[at] : masked[i])).join("");
  const inName = new Set<number>();
  for (const { 0: name, index } of text.matchAll(NAMES)) for (let i = index + 1; i < index + name.length; i++) inName.add(i);
  const inStamped = new Set<number>();
  for (const { 0: line, index } of typed.matchAll(STAMPED)) for (let i = index; i < index + line.length; i++) inStamped.add(i);
  const stamped = [0];
  for (const i of from) stamped.push(stamped.at(-1)! + (inStamped.has(i) ? 1 : 0));
  return { word, text, own, pasted: [...whole].length > WORD_CHARS || whole.split("\n").length > WORD_LINES, inName, stamped };
}

interface Place {
  readonly end: number;
  // 조각 자리의 인용을 뺀 글. 어디까지가 인용인지 모르면 null이다.
  readonly own: string | null;
  readonly broken: boolean;
}
// 말에서 조각이 있는 자리. 인용을 조각에서 따로 읽지 않고 말의 것을 쓴다: 모델이 따옴표를 펴서 옮기면 조각만으로는 여닫는 방향을 모른다.
// 잘린 수나 옮겨 온 줄에서 먼저 맞아도 뒤에 직접 한 말이 있으면 그 자리를 쓴다.
function placeOf(one: ReadWord, piece: string): Place | undefined {
  let first: Place | undefined;
  for (let at = one.text.indexOf(piece); at >= 0; at = one.text.indexOf(piece, at + 1)) {
    const end = at + piece.length;
    if (one.own === null) return { end, own: null, broken: true };
    // 인용의 가운데에서 시작하거나 끝난다.
    if (one.own[at] === REST || one.own[end] === REST) continue;
    const broken = one.inName.has(at) || one.inName.has(end) || one.stamped[end] !== one.stamped[at];
    if (broken && first !== undefined) continue;
    const own = one.own.slice(at, end).replaceAll(REST, "");
    // 인용뿐인 조각은 근거가 아니다.
    if (own.replaceAll(CUT, "").trim() === "") continue;
    if (!broken) return { end, own, broken };
    first = { end, own, broken };
  }
  return first;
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

// 조각 뒤로 같은 문장이 물음으로 끝나는가. 쉼표는 문장의 끝이 아니다: "일요일에 쉬는 거지, 맞아?". 낱말 속의 점도 아니다: "v1.2로 도는 거야?". 물음표 바로 앞에 띄어 쓴 말줄임표도 아니다: "맞아… ?".
const ASKS_ON = /^(?:[^.!?❓❔‽]|[.!](?! |$))*(?:[.!] )?[?❓❔‽]/u;
const ASKS = /[?❓❔‽]/u;

const wordsIn = (text: string) => text.split(" ").map((word) => word.replace(/[^\p{L}\p{N}]/gu, "")).filter((word) => word !== "");

export function judgeOrigin({ sentence, basis, words }: OriginInput): OriginVerdict {
  const said = words.map(readWord);
  // 배운 턴의 말은 조각이 없어도 늘 든다: 그 말을 잊으면 거기서 배운 문장도 사라져야 한다.
  const used = new Set([said[0]!.word.requestId]);
  const grounds: string[] = [];
  let firm = true;
  for (const piece of new Set(basis.map(flat))) {
    if (piece === "" || piece.includes(CUT)) return { refused: "basis_not_found" };
    let hit: ReadWord | undefined;
    let place: Place | undefined;
    for (hit of said) if ((place = placeOf(hit, piece)) !== undefined) break;
    if (hit === undefined || place === undefined) return { refused: "basis_not_found" };
    used.add(hit.word.requestId);
    if (hit.own === null || place.own === null || hit.pasted) {
      firm = false;
      continue;
    }
    // 수나 이름의 가운데를 자른 조각("15분까지"에서 옮긴 "5분까지")이거나 옮겨 온 대화나 로그의 줄이다.
    if (place.broken) firm = false;
    // 물은 말은 알려 준 말이 아니다: "백업은 언제 해?"의 낱말로 "백업은 언제나 매일이다"를 지을 수 있다.
    if (ASKS.test(place.own) || ASKS_ON.test(hit.own.slice(place.end))) firm = false;
    grounds.push(withoutYes(place.own.replaceAll(CUT, " ").replace(/\s+/g, " ").trim()));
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
