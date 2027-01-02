// 배운 문장이 관리자가 직접 한 말에서 나왔는가. 저장하기 직전에 묻는 순수 함수다.
// said는 병합 전에도 쓰일 수 있는 등급이라 막는 쪽으로 기운다: 인용이 섞였거나 물은 말이면 arranged로 낮춘다.
// 근거에서 직접 친 글이 문장의 낱말 절반을 담았거나 맞장구뿐일 때만 받고, 아니면 arranged로도 받지 않는다(not_own_words): 저장한 글은 병합 전에도 파일과 현관의 묶음에 남는다.
// 표본과 막지 못하는 것(let_through)은 test/fixtures/learn-origin.json에 있다.
import type { LearnGrade } from "./types.ts";

export interface OriginWord {
  readonly requestId: string;
  readonly receivedAt: number;
  // 입력 자료의 request 칸이다. quoted와 record에는 남의 글과 올리브의 답이 있어 넘기지 않는다.
  readonly request: string;
  // 봇이 >로 인용한 줄을 떼어 quoted에 옮긴 말이다. request에는 인용의 흔적이 없다.
  readonly quoted: boolean;
}

export interface OriginInput {
  readonly sentence: string;
  readonly basis: readonly string[];
  // 새것부터 하나에서 셋이고 첫째가 지금 말이다.
  readonly words: readonly OriginWord[];
}

export type OriginVerdict =
  | { readonly grade: LearnGrade; readonly sources: readonly string[]; readonly saidAt: number }
  | { readonly refused: "basis_not_found" | "not_own_words" };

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
export const plain = (text: string) => text.replace(/\p{DI}+/gu, "").replace(STACKED, "$1").normalize("NFKC").toLowerCase();

// 견주는 꼴. 모델은 굽은 따옴표를 곧게 펴고 굵게 적은 표시를 떼어 옮기곤 한다. 수 사이의 별표는 둔다: 떼면 "2*3"이 "23"의 근거가 된다.
const BOLD = /(?<![a-z0-9*])\*+|(?<!\*)\*+(?![a-z0-9*])/g;
const straight = (typed: string) => typed.replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
const level = (typed: string) => straight(typed).replace(BOLD, "").replace(/\s+/g, " ").trim();
const flat = (text: string) => level(plain(text));

// 인용이 섞인 말인가. 등급은 이것만 보고 어디까지가 인용인지(carriedIn)는 보지 않는다: 표식이 겹치거나 짝이 없으면 정할 수 없고, 틀리면 남의 글이 said가 된다.
// 줄 첫머리의 >는 사람을 부른 뒤의 것도 인용이고 비교식(>=)은 아니다. 영어 낱말 속의 작은따옴표(don't)도 아니다.
const QUOTED_LINE = String.raw`^[ \t]*(?:<@[!&]?\d+>[ \t]*)*>(?!=)`;
const MARK = String.raw`[《》〈〉❛-❞]|(?!['’])\p{QMark}|(?<![a-z])['’]|['’](?![a-z])`;
const QUOTES = new RegExp(`${QUOTED_LINE}|\`|${MARK}`, "mu");
// 물결표 묶음 하나는 늘인 말끝("네~~")이고, 둘부터는 취소선일 수 있다.
const quotes = (text: string) => QUOTES.test(text) || text.split(/~~+/).length > 2;

// 시각과 화자, 시각과 로그 등급으로 시작하는 줄. 옮겨 온 대화나 로그다.
const STAMPED =
  String.raw`^[ \t]*\[?(?:\d{4}[-./]\d{1,2}[-./]\d{1,2}[ t])?\d{1,2}:\d{2}(?::\d{2}(?:[.,]\d{1,9})?)?(?:z|[+-]\d{2}:?\d{2})?\]?[ \t]+` +
  String.raw`(?:\[?(?:trace|debug|info|warn|warning|error|fatal)\]?(?![a-z0-9])|[^\s:\[\]]{1,20}:(?![/\d]))`;

// 코드, 인용 줄, 옮겨 온 줄. 앞에서부터 읽는다: 코드 속의 >는 인용이 아니고, 인용 줄 속의 백틱은 코드를 열지 않는다. 백틱은 같은 길이의 묶음에서 닫힌다.
const BLOCK = new RegExp(String.raw`(?<!\x60)(\x60+)(?!\x60)(?:[^]*?(?<!\x60)\1(?!\x60)|[^]*)|${QUOTED_LINE}(?:>>[^]*|.*)|${STAMPED}.*`, "gmu");
const MARKS = new RegExp(MARK, "gu");
// 여는 표식과 닫는 표식이 다른 것. 여기 없는 표식은 같은 글자가 닫는다.
const CLOSES: Readonly<Record<string, string>> = { "“": "”", "„": "“", "‘": "’", "‹": "›", "«": "»", "《": "》", "〈": "〉", "「": "」", "『": "』", "❝": "❞", "❛": "❜" };
// 옮겨 온 자리가 1이다. 짝 없는 표식은 그 뒤가 모두 안이고, 물결표 묶음은 늘인 말끝과 취소선이 갈리지 않아 처음부터 마지막까지 안이다.
// 함정: 이것으로 등급을 올리지 않는다. 거절과 arranged를 가르기만 한다.
function carriedIn(whole: string): Uint8Array {
  const carried = new Uint8Array(whole.length);
  const rest = whole.replace(BLOCK, (block: string, _ticks: unknown, at: number) => {
    carried.fill(1, at, at + block.length);
    return " ".repeat(block.length);
  });
  let open: { readonly at: number; readonly close: string } | undefined;
  for (const { 0: mark, index } of rest.matchAll(MARKS)) {
    if (open === undefined) open = { at: index, close: CLOSES[mark] ?? mark };
    else if (mark === open.close) {
      carried.fill(1, open.at, index + mark.length);
      open = undefined;
    }
  }
  if (open !== undefined) carried.fill(1, open.at);
  const waves = [...rest.matchAll(/~~+/g)];
  if (waves.length > 1) carried.fill(1, waves[0]!.index, waves.at(-1)!.index + waves.at(-1)![0].length);
  return carried;
}

const NAMES = /[a-z0-9]+(?:[._/:@-]+[a-z0-9]+)*/g;
const namesIn = (text: string): readonly string[] => text.match(NAMES) ?? [];

interface ReadWord {
  readonly word: OriginWord;
  // 견주는 꼴.
  readonly text: string;
  readonly quoting: boolean;
  readonly pasted: boolean;
  // 수나 이름의 가운데인 자리.
  readonly inName: ReadonlySet<number>;
  // 자리마다 그 앞에 있는 옮겨 온 글자와 직접 친 글자의 수(빈칸은 세지 않는다). 두 자리의 값이 다르면 그 사이에 그런 글자가 있다.
  readonly carried: readonly number[];
  readonly typed: readonly number[];
}
function readWord(word: OriginWord): ReadWord {
  const whole = plain(word.request);
  const text = level(whole);
  const inName = new Set<number>();
  for (const { 0: name, index } of text.matchAll(NAMES)) for (let i = index + 1; i < index + name.length; i++) inName.add(i);
  // text는 whole에서 별표와 빈칸만 빠진 것이라, 앞에서부터 같은 글자를 짚으면 자리가 맞는다.
  const [carried, typed, source, inside] = [[0], [0], straight(whole), carriedIn(whole)];
  for (let i = 0, from = 0; i < text.length; i++) {
    let [theirs, mine] = [carried[i]!, typed[i]!];
    if (text[i] !== " ") {
      while (from < source.length && source[from] !== text[i]) from++;
      if (inside[from++] === 1) theirs++;
      else mine++;
    }
    carried.push(theirs);
    typed.push(mine);
  }
  return { word, text, quoting: word.quoted || quotes(whole), pasted: [...whole].length > WORD_CHARS || whole.split("\n").length > WORD_LINES, inName, carried, typed };
}

interface Place {
  readonly at: number;
  readonly end: number;
  readonly broken: boolean;
  // 직접 친 글자가 하나라도 있다.
  readonly own: boolean;
}
// 말에서 조각이 있는 자리. 잘린 수나 옮겨 온 자리에서 먼저 맞아도 뒤에 직접 한 말이 있으면 그 자리를 쓴다.
function placeOf({ text, inName, carried, typed }: ReadWord, piece: string): Place | undefined {
  let best: Place | undefined;
  for (let at = text.indexOf(piece); at >= 0; at = text.indexOf(piece, at + 1)) {
    const end = at + piece.length;
    const place = { at, end, broken: inName.has(at) || inName.has(end) || carried[end] !== carried[at], own: typed[end] !== typed[at] };
    if (!place.broken) return place;
    if (best === undefined || (place.own && !best.own)) best = place;
  }
  return best;
}
// 말의 그 자리에서 직접 친 글자만 남긴 것.
function ownText({ text, typed }: ReadWord, { at, end } = { at: 0, end: text.length }): string {
  let own = "";
  for (let i = at; i < end; i++) if (text[i] === " " || typed[i + 1] !== typed[i]) own += text[i];
  return own.replace(/^[^\p{L}\p{N}]+/u, "");
}

// NFKC는 ㅇ(U+3147)을 첫소리 자모(U+110B)로 바꾼다.
const YES = /^(?:(?:응|네|예|어|그래|맞아|맞습니다|좋아|알겠어|\u110B\u110B|ok|그렇게 해)(?:요)?(?=[\s,.!~]|$)[\s,.!~]*)+/u;
const withoutYes = (text: string) => text.replace(YES, "");

// 조각 뒤로 같은 문장이 물음으로 끝나는가. 쉼표는 문장의 끝이 아니다: "일요일에 쉬는 거지, 맞아?". 낱말 속의 점도 아니다: "v1.2로 도는 거야?". 물음표 바로 앞에 띄어 쓴 말줄임표도 아니다: "맞아… ?".
const ASKS_ON = /^(?:[^.!?❓❔‽]|[.!](?! |$))*(?:[.!] )?[?❓❔‽]/u;
const ASKS = /[?❓❔‽]/u;

const wordsIn = (text: string) => text.split(" ").map((word) => word.replace(/[^\p{L}\p{N}]/gu, "")).filter((word) => word !== "");

export function judgeOrigin({ sentence, basis, words }: OriginInput): OriginVerdict {
  const read = words.map(readWord);
  // 인용이 섞이지 않은 말에서 먼저 찾는다: 섞인 말은 조각이 거기에만 있을 때의 근거다.
  const said = [...read.filter((one) => !one.quoting), ...read.filter((one) => one.quoting)];
  // 배운 턴의 말은 조각이 없어도 늘 든다: 그 말을 잊으면 거기서 배운 문장도 사라져야 한다.
  const used = new Set([words[0]!.requestId]);
  const grounds: string[] = [];
  let firm = true;
  const claim = flat(sentence);
  // 조사와 말끝이 달라지므로 낱말의 앞 글자만 견준다.
  const heads = wordsIn(claim).map((word) => [...word].slice(0, HEAD_CHARS).join(""));
  const halfIn = (text: string) => heads.filter((head) => text.includes(head)).length * 2 >= heads.length;
  const own: string[] = [];
  const hits = new Set<ReadWord>();
  for (const piece of new Set(basis.map(flat))) {
    if (piece === "") return { refused: "basis_not_found" };
    let hit: ReadWord | undefined;
    let place: Place | undefined;
    for (const one of said) {
      const found = placeOf(one, piece);
      if (found === undefined) continue;
      if (place === undefined || found.own) [hit, place] = [one, found];
      if (found.own) break;
      firm = false;
    }
    if (hit === undefined || place === undefined) return { refused: "basis_not_found" };
    used.add(hit.word.requestId);
    own.push(ownText(hit, place));
    hits.add(hit);
    if (hit.quoting || hit.pasted) {
      firm = false;
      continue;
    }
    // 수나 이름의 가운데를 자른 조각("15분까지"에서 옮긴 "5분까지")이거나 옮겨 온 대화나 로그의 줄이다.
    if (place.broken) firm = false;
    // 물은 말은 알려 준 말이 아니다: "백업은 언제 해?"의 낱말로 "백업은 언제나 매일이다"를 지을 수 있다.
    if (ASKS.test(piece) || ASKS_ON.test(hit.text.slice(place.end))) firm = false;
    grounds.push(withoutYes(piece));
  }
  // 맞장구는 조각이 아니라 그 말 전체로 본다: 인용 뒤의 "네 이거 봐 줘"는 그 글이 맞다는 말이 아닌데, "네"만 떼어 내면 맞장구가 된다.
  // 절반은 맞장구를 떼지 않은 글로 센다: 떼면 아래에서 said가 될 말이 거절될 수 있다.
  const typed = own.join(" ");
  const agreed = wordsIn(typed).length > 0 && [...hits].every((one) => wordsIn(withoutYes(ownText(one))).length === 0);
  if (!agreed && !halfIn(typed)) return { refused: "not_own_words" };
  // 다른 조각에 든 조각은 세지 않는다. 같은 글을 잘라 되풀이하면 글자 수가 찬다.
  const ground = grounds.filter((one, at) => one !== "" && !grounds.some((other, i) => i !== at && other.includes(one) && (other !== one || i < at))).join(" ");
  if ([...ground.replaceAll(" ", "")].length < GROUND_CHARS) firm = false;

  const names = new Set(namesIn(ground));
  if (namesIn(claim).some((name) => !names.has(name))) firm = false;
  if (!halfIn(ground)) firm = false;

  const sources = words.filter((word) => used.has(word.requestId));
  return { grade: firm ? "said" : "arranged", sources: sources.map((word) => word.requestId), saidAt: Math.min(...sources.map((word) => word.receivedAt)) };
}