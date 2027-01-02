// 배운 문장이 관리자가 직접 한 말에서 나왔는가. 저장하기 직전에 묻는 순수 함수다.
// 옮겨 온 것이 조금이라도 섞인 말은 통째로 근거가 되지 못한다(not_own_words). 말 속에서 직접 친 자리를 골라내지 않는다: 표식은 겹치거나 짝이 없을 수 있어, 골라내면 남의 글이 관리자의 말로 저장된다.
// 섞이지 않은 말이 문장의 낱말 셋 가운데 둘을 담았거나 지금 말이 맞장구뿐일 때만 받는다. 저장한 글은 병합 전에도 파일과 현관의 묶음에 남는다.
// said는 병합 전에도 쓰일 수 있는 등급이라 막는 쪽으로 기운다: 물은 말이거나 없는 이름을 더했으면 arranged로 낮춘다.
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

// 이보다 긴 말은 붙여 넣은 글이나 로그로 본다. 잰 값이 아니라 어림이고, 아래의 글자 수와 몫도 그렇다.
const WORD_CHARS = 600;
const WORD_LINES = 5;
// 맞장구를 뗀 근거가 빈칸을 빼고 이보다 짧으면 알려 준 내용이 없다고 본다.
const GROUND_CHARS = 6;
const HEAD_CHARS = 2;
const OWN_SHARE = 2 / 3;

// 앞 글자에 붙는 문자가 이보다 길게 이어지면 뒤를 버린다. 정규화가 이어진 문자의 차례를 바꾸는 시간이 길이의 제곱으로 는다. 30은 유니코드의 스트림 안전 꼴(UAX #15)이 정한 수다.
// 반각 탁점 둘은 \p{M}이 아니지만 풀면 붙는 문자가 된다.
const STACKED = /([\p{M}\uFF9E\uFF9F]{30})[\p{M}\uFF9E\uFF9F]+/gu;
// 보이지 않는 글자는 정규화보다 먼저 뺀다: 남으면 눈에는 같은 두 글이 어긋나고, 자모 사이에 끼면 한 글자로 합쳐지지 않는다.
export const plain = (text: string) => text.replace(/\p{DI}+/gu, "").replace(STACKED, "$1").normalize("NFKC").toLowerCase();

// 견주는 꼴. 모델은 굽은 따옴표를 곧게 펴고 굵게 적은 표시를 떼어 옮기곤 한다. 수 사이의 별표는 둔다: 떼면 "2*3"이 "23"의 근거가 된다.
const BOLD = /(?<![a-z0-9*])\*+|(?<!\*)\*+(?![a-z0-9*])/g;
const level = (typed: string) => typed.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(BOLD, "").replace(/\s+/g, " ").trim();
export const flat = (text: string) => level(plain(text));

const H = String.raw`[\p{Zs}\t]`;
const EOL = String.raw`\r\n\u2028\u2029`;
// 줄 첫머리의 목록 기호와 차례, 꾸밈, 사람을 부른 표기.
const HEAD = String.raw`^(?:[^\p{L}\p{N}${EOL}]|\d+[.)]|<@[!&]?\d+>)*`;
// 줄 첫머리의 >는 목록 기호나 사람을 부른 뒤의 것도 인용이고 비교식(>=)은 아니다. 영어 낱말 속의 작은따옴표(don't)도 아니다.
const MARKED = new RegExp(String.raw`${HEAD}(?:>(?!=)|~~~)|[\x60《》〈〉❛-❞\u{1F676}-\u{1F678}]|(?!['’])\p{QMark}|(?<![a-z])['’]|['’](?![a-z])`, "mu");
// 백틱 한 쌍으로 감싼 영문 이름 하나(cron-x). 옮겨 온 글이 아니라 이름을 적는 버릇이다.
const NAMED = /(?<!`)`[0-9._/:@-]*[a-z][a-z0-9._/:@-]*`(?!`)/g;

// 옮겨 온 대화나 로그의 줄. 날짜가 붙었거나, 초까지 적었거나, 대괄호로 감싼 시각은 줄 어디에 있어도 그렇게 본다. 그 밖의 시각은 줄 첫머리에 있고 괄호로 감쌌거나 뒤에 화자나 로그 등급이 올 때만이다: "22:00 이후에는 보내지 마"는 직접 한 말이다.
// 줄표 뒤의 시각으로 끝나는 줄은 메신저에서 복사한 대화의 머리줄이다.
const TIME = String.raw`(?:(?:오전|오후|[ap]m)${H}*)?\d{1,2}:\d{2}`;
const MONTH = "(?<![a-z])(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*";
// 날짜와 시각 사이에는 가르는 글자가 꼭 있다: 없어도 되면 주소와 포트("10.0.0.1:8080")가 날짜와 시각이 된다.
const DATE = String.raw`(?:(?:\d{2,4}${H}*[-./년]${H}*)?\d{1,2}${H}*[-./월]${H}*\d{1,2}(?:${H}*[.일])?|${MONTH}\.?${H}+\d{1,2}(?:,?${H}+\d{4})?|\d{8}|[iwef]\d{4})[\p{Zs}\t,(t-]+(?:[월화수목금토일](?:요일)?[\p{Zs}\t)]*)?`;
const LEVEL = "(?:trace|debug|info|notice|warn|warning|err|error|crit|critical|fatal|panic)(?![a-z0-9])";
const SIGNS = String.raw`[^\p{L}\p{N}${EOL}]*`;
const SPEAKER = String.raw`${H}+[^:${EOL}]{1,80}:(?![/\d])`;
const LOGGED = new RegExp(
  [
    DATE + TIME,
    String.raw`${TIME}:\d{2}`,
    String.raw`\[${H}*${TIME}(?:${H}?[ap]m)?${H}*\]`,
    String.raw`\u2014${H}*(?:(?:오늘|어제|today|yesterday)${H}+(?:at${H}+)?)?${TIME}(?:${H}?[ap]m)?${H}*$`,
    String.raw`${HEAD}(?:(?<=[\p{Ps}<]${H}*)${TIME}|${TIME}(?:z|[+-]\d{2}:?\d{2}|${H}?[ap]m)?[\p{Pe}>]*(?:${SIGNS}${LEVEL}|${SPEAKER}))`,
    String.raw`${HEAD}${LEVEL}${SIGNS}(?:(?<=[\]:|])|${TIME})`,
    "level=|msg=",
  ].join("|"),
  "mu",
);

// 물결표 묶음 하나는 늘인 말끝("네~~")이고, 둘부터는 취소선일 수 있다.
const isMixed = (whole: string) =>
  [...whole].length > WORD_CHARS || whole.split(/\r\n|[\r\n\u2028\u2029]/).length > WORD_LINES || MARKED.test(whole.replace(NAMED, "0")) || whole.split(/~~+/).length > 2 || LOGGED.test(whole);

const NAMES = /[a-z0-9]+(?:[._/:@-]+[a-z0-9]+)*/g;
const namesIn = (text: string): readonly string[] => text.match(NAMES) ?? [];

interface ReadWord {
  readonly requestId: string;
  // 견주는 꼴.
  readonly text: string;
  // 옮겨 온 것이 섞였다.
  readonly mixed: boolean;
  // 백틱으로 감싼 이름이 있다.
  readonly named: boolean;
}
function readWord({ requestId, request, quoted }: OriginWord): ReadWord {
  const whole = plain(request);
  return { requestId, text: level(whole), mixed: quoted || isMixed(whole), named: whole.includes("`") };
}

interface Cut {
  readonly word: ReadWord;
  readonly from: number;
  readonly to: number;
}
// 조각이 있는 자리. 수나 이름의 가운데를 자른 자리("15분까지"의 "5분까지")는 온전한 자리가 없을 때만 준다.
function placeOf(word: ReadWord, piece: string): Cut & { readonly broken: boolean } {
  const inName = new Set<number>();
  for (const { 0: name, index } of word.text.matchAll(NAMES)) for (let i = index + 1; i < index + name.length; i++) inName.add(i);
  const first = word.text.indexOf(piece);
  for (let from = first; from >= 0; from = word.text.indexOf(piece, from + 1)) {
    if (!inName.has(from) && !inName.has(from + piece.length)) return { word, from, to: from + piece.length, broken: false };
  }
  return { word, from: first, to: first + piece.length, broken: true };
}
const textOf = ({ word, from, to }: Cut) => word.text.slice(from, to);

// 겹친 자리를 한 번만 세게 합친 자리. 다른 조각에 든 조각은 뺀다: 같은 글을 잘라 되풀이하면 글자 수가 찬다.
function mergeCuts(cuts: readonly Cut[]): readonly Cut[] {
  const texts = cuts.map(textOf);
  const kept = cuts.filter((_, at) => texts[at] !== "" && !texts.some((other, i) => i !== at && other.includes(texts[at]!) && (other !== texts[at] || i < at)));
  const merged: Cut[] = [];
  for (const cut of kept.sort((a, b) => a.from - b.from)) {
    const at = merged.findLastIndex(({ word }) => word === cut.word);
    const last = merged[at];
    // 맞닿기만 한 자리는 잇지 않는다: 이으면 어느 조각에도 없는 낱말이 생긴다.
    if (last !== undefined && cut.from < last.to) merged[at] = { ...last, to: Math.max(last.to, cut.to) };
    else merged.push(cut);
  }
  return merged;
}

// NFKC는 ㅇ(U+3147)을 첫소리 자모(U+110B)로 바꾼다.
const YES = /^(?:(?:응|네|예|어|그래|맞아|맞습니다|좋아|알겠어|\u110B\u110B|ok|그렇게 해)(?:요)?(?=[\s,.!~]|$)[\s,.!~]*)+/u;
const withoutYes = (text: string) => text.replace(YES, "");

// 조각 뒤로 같은 문장이 물음으로 끝나는가. 쉼표는 문장의 끝이 아니다: "일요일에 쉬는 거지, 맞아?". 낱말 속의 점도 아니다: "v1.2로 도는 거야?". 물음표 바로 앞에 띄어 쓴 말줄임표도 아니다: "맞아… ?".
const ASKS_ON = /^(?:[^.!?❓❔‽]|[.!](?! |$))*(?:[.!] )?[?❓❔‽]/u;
const ASKS = /[?❓❔‽]/u;

// 조사와 말끝이 달라지므로 낱말의 앞 글자만 견준다.
const headOf = (word: string) => [...word].slice(0, HEAD_CHARS).join("");
// 그 자리에서 시작하는 낱말의 앞 글자. 자리 앞에서 시작한 낱말은 세지 않는다.
const headsIn = ({ word, from, to }: Cut) => [...word.text.matchAll(/[\p{L}\p{N}]+/gu)].filter(({ index }) => index >= from && index < to).map(({ 0: run, index }) => headOf(run.slice(0, to - index)));

export function judgeOrigin({ sentence, basis, words }: OriginInput): OriginVerdict {
  const read = words.map(readWord);
  const now = read[0]!;
  // 배운 턴의 말은 조각이 없어도 늘 든다: 그 말을 잊으면 거기서 배운 문장도 사라져야 한다.
  const used = new Set([now.requestId]);
  const cuts: Cut[] = [];
  let firm = true;
  let carried = false;
  for (const piece of new Set(basis.map(flat))) {
    const holders = read.filter(({ text }) => piece !== "" && text.includes(piece));
    if (holders.length === 0) return { refused: "basis_not_found" };
    const word = holders.find(({ mixed }) => !mixed);
    if (word === undefined) {
      carried = true;
      continue;
    }
    used.add(word.requestId);
    const { to, broken } = placeOf(word, piece);
    // 물은 말은 알려 준 말이 아니다: "백업은 언제 해?"의 낱말로 "백업은 언제나 매일이다"를 지을 수 있다.
    if (word.named || broken || ASKS.test(piece) || ASKS_ON.test(word.text.slice(to))) firm = false;
    cuts.push({ word, from: to - withoutYes(piece).length, to });
  }
  if (carried) return { refused: "not_own_words" };

  const merged = mergeCuts(cuts);
  const heads = new Set(merged.flatMap(headsIn));
  const shareOf = (told: readonly string[]) => told.filter((word) => heads.has(headOf(word))).length / told.length;
  const claim = flat(sentence);
  const told = claim.split(" ").map((word) => word.replace(/[^\p{L}\p{N}]/gu, "")).filter((word) => word !== "");
  // 맞장구는 조각이 아니라 지금 말 전체로 본다: "네 이거 봐 줘"에서 "네"만 떼어 내면 맞장구가 된다.
  const agreed = cuts.every(({ word }) => word === now) && !ASKS.test(now.text) && /[\p{L}\p{N}]/u.test(now.text) && !/[\p{L}\p{N}]/u.test(withoutYes(now.text));
  // 한 글자 낱말("이")은 어느 말에나 있어 세지 않는다. 절반이면 모자라다: "이거 봐 줘"의 "이거" 하나로 두 낱말 문장이 선다.
  const long = (claim.match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => [...word].length >= HEAD_CHARS);
  if (!agreed && (long.length === 0 || shareOf(long) < OWN_SHARE)) return { refused: "not_own_words" };

  const ground = merged.map(textOf).join(" ");
  const names = new Set(namesIn(ground));
  if (agreed || [...ground.replaceAll(" ", "")].length < GROUND_CHARS || namesIn(claim).some((name) => !names.has(name)) || shareOf(told) < 1 / 2) firm = false;

  const sources = words.filter((word) => used.has(word.requestId));
  return { grade: firm ? "said" : "arranged", sources: sources.map((word) => word.requestId), saidAt: Math.min(...sources.map((word) => word.receivedAt)) };
}
