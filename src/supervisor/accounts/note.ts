// 구독 계정의 안내 줄(account_note). 바깥의 하루 글이 이 줄을 지표로 읽어 수동 선택과 토큰의 만료 임박을 알린다. 줄의 꼴은 바깥의 변환이 글자로 읽으므로
// 칸의 이름·차례·값의 꼴을 바꾸려면 그 변환과 함께 바꾼다(boot-account-note.test.ts가 줄 전체를 고정한다). 칸의 뜻은 account-judge.md의 "하루 글이 읽는 안내 줄"이다.
// 계정의 상태 줄(watch.ts)에 칸을 더하지 않고 따로 낸다: 그 줄의 변환은 줄 전체를 맞춰 보므로 칸이 하나 늘면 계정 경보가 모두 끊긴다.
// 줄에 싣는 것은 0·1뿐이다. 발급 기록의 자리에 토큰이 잘못 들어 있을 수 있어, 읽은 글과 오류는 줄에도 예외에도 옮기지 않는다.
// 같은 읽기에서 얻은 만료 시각은 메모리에 두고 계정 관리 명령의 답(admin/accounts.ts)에 내준다. 그 처리기는 파일을 기다릴 수 없다.
import type { Ledger } from "../../ledger/index.ts";
import type { AccountRow } from "../admin/protocol.ts";
import type { PeekableClock } from "../runtime/shared-clock.ts";
import { SEATS } from "./choose.ts";
import type { CredentialFiles } from "./credential-ref.ts";
import { isTime } from "./judge.ts";
import type { AccountRegistry } from "./registry.ts";
import { nextAccount, switchesAccount } from "./select.ts";

export const ACCOUNT_NOTE_EVERY_MS = 60_000;
// 토큰과 같은 계정 폴더에 있는 발급 기록. homelab의 토큰 발급 명령이 적는다.
export const TOKEN_ISSUE_KEY = "TOKEN_ISSUE";
const DAY_MS = 24 * 60 * 60_000;
// 구독 토큰은 발급하고 1년 뒤에 끊긴다.
export const TOKEN_LIFE_MS = 365 * DAY_MS;
// 끊기기 30일 앞부터 알린다.
export const EXPIRING_AFTER_MS = TOKEN_LIFE_MS - 30 * DAY_MS;

const UTC = String.raw`(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)`;
const STORED = new RegExp(`^stored issued=${UTC} stored=${UTC}$`);
export const TOKEN_ISSUE_MAX_BYTES = "stored issued=YYYY-MM-DDThh:mm:ssZ stored=YYYY-MM-DDThh:mm:ssZ".length;

type Flag = 0 | 1;
const flag = (on: boolean): Flag => (on ? 1 : 0);

export interface AccountNotePorts {
  readonly ledger: Pick<Ledger, "peekAccounts">;
  readonly registry: AccountRegistry;
  // 고른 계정이 실제로 쓰이는 감독인가(OLIVE_ACCOUNT_SWITCHING).
  readonly switching: boolean;
  readonly files: CredentialFiles;
  // 계정 폴더(CredentialRefPolicy의 dir).
  readonly dir: string;
  // 이미 확정된 하한만 본다. 까닭은 watch.ts의 같은 칸과 같다.
  readonly clock: Pick<PeekableClock, "floor">;
  readonly log: (event: "account_note", fields: { readonly picked: Flag; readonly expiring: Flag; readonly unknown: Flag }) => void;
}

// 없는 날짜를 다음 달로 넘겨 읽는 일이 없게, 되돌려 적은 글과 견준다.
function timeOf(text: string | undefined): number | null {
  const at = Date.parse(text ?? "");
  return isTime(at) && new Date(at).toISOString() === text?.replace("Z", ".000Z") ? at : null;
}

// 발급 기록의 두 시각. 끝까지 적힌 기록이 아니거나 읽지 못하면 null이고 까닭은 가르지 않는다. 던지지 않는다.
async function readIssue(files: CredentialFiles, dir: string, account: string): Promise<{ readonly issued: number; readonly stored: number } | null> {
  try {
    const read = await files.read({ dir, account, key: TOKEN_ISSUE_KEY }, TOKEN_ISSUE_MAX_BYTES);
    if (read.kind !== "bytes") return null;
    try {
      const found = STORED.exec(String.fromCharCode(...read.bytes));
      const issued = timeOf(found?.[1]);
      const stored = timeOf(found?.[2]);
      return issued === null || stored === null ? null : { issued, stored };
    } finally {
      read.bytes.fill(0);
    }
  } catch {
    return null;
  }
}

// tick은 주기마다 불러도 된다. 앞에 읽은 때부터 ACCOUNT_NOTE_EVERY_MS가 지났을 때만 읽고, 파일을 기다리지 않고 돌아온다. 던지지 않는다.
// mono는 부르는 쪽이 그 주기에 이미 읽은 단조 시각이다. 여기서 시계를 더 읽으면 관측 하나가 뒤따르는 송신의 시각을 옮긴다(test/e2e/wire-parity.test.ts).
export function createAccountNote({ ledger, registry, switching, files, dir, clock, log }: AccountNotePorts): { tick(mono: number): void; readonly expiryOf: (row: Pick<AccountRow, "account" | "method">) => AccountRow["tokenExpiry"] } {
  const accounts = registry.registered.filter(({ method, enabled }) => method === "subscription" && enabled).map(({ account }) => account);
  // 마지막 읽기에서 맞았던 기록의 발급 시각. 없는 계정은 모름이다.
  const issuedAt = new Map<string, number>();
  let last: number | null = null;
  let reading = false;
  // 끈 감독은 고른 것을 쓰지 않으므로 장부를 읽지 않는다. 읽지 못했으면 null이다.
  const pickedAt = (now: number): Flag | null => {
    if (!switching) return 0;
    const read = ledger.peekAccounts();
    return read.known ? flag(SEATS.some((seat) => switchesAccount(seat) && ["used", "blocked"].includes(nextAccount(registry, read.value, seat, now).choice.manual))) : null;
  };
  const round = async (): Promise<void> => {
    const issues = await Promise.all(accounts.map((account) => readIssue(files, dir, account)));
    // 시계나 장부 때문에 줄을 내지 못하는 1분에도 사라진 기록의 옛 시각을 남기지 않는다.
    issuedAt.clear();
    // 파일을 기다린 뒤에 본다: 앞에서 보면 그사이 끝난 선택이 실린다.
    const now = clock.floor();
    if (!isTime(now)) return;
    issues.forEach((issue, i) => {
      if (issue !== null && issue.issued <= issue.stored && issue.stored <= now) issuedAt.set(accounts[i]!, issue.issued);
    });
    const picked = pickedAt(now);
    if (picked === null) return;
    log("account_note", { picked, expiring: flag([...issuedAt.values()].some((issued) => now - issued >= EXPIRING_AFTER_MS)), unknown: flag(issuedAt.size < accounts.length) });
  };
  return {
    tick(mono) {
      // 앞의 읽기가 끝나지 않았으면 겹쳐 읽지 않는다: 멈춘 파일 시스템에 읽기가 쌓인다.
      if (reading || (last !== null && mono - last < ACCOUNT_NOTE_EVERY_MS)) return;
      last = mono;
      reading = true;
      void round()
        .catch(() => undefined)
        .finally(() => (reading = false));
    },
    // null은 만료를 셀 대상이 아닌 줄이다(등록 밖, 꺼 둔 계정, 구독이 아닌 방식). 파일을 읽지 않는다.
    expiryOf({ account, method }) {
      if (method !== "subscription" || !accounts.includes(account)) return null;
      const issued = issuedAt.get(account);
      return issued === undefined ? { kind: "unknown" } : { kind: "known", at: issued + TOKEN_LIFE_MS };
    },
  };
}
