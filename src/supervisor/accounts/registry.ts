// 계정 등록 설정. 어느 계정이 어떤 방식으로 등록됐고 역할마다 어떤 차례로 쓰는지를 배포가 준 파일의 바이트에서 읽는다.
// 이름뿐이다. 자격 값, 지문, 이메일, 조직 ID를 담을 칸이 없고, 모르는 칸이 하나라도 있으면 전체를 거절한다.
// 파일은 부르는 쪽이 읽는다. 거절에는 닫힌 이름만 싣는다: 잘못 붙여 넣은 비밀이 까닭에 실려 로그로 나가지 않게.
import { decodeJson, fieldsOf, listOf, matching, oneOf, settle, type ShapeReason } from "../../reader/strict.ts";
import { AUTH_METHODS, type AuthMethod } from "../roles/policy.ts";
import { HIDDEN_NAME, looksSecret } from "./alias.ts";
import { type AccountOrder, methodsOf, type Seat, SEATS } from "./choose.ts";
import { ACCOUNT_NAME, type AccountRef } from "./fixed.ts";

export const ACCOUNT_REGISTRY_SCHEMA = "olive-account-registry/v1";
export const ACCOUNT_REGISTRY_LIMITS = { maxBytes: 16 * 1024, maxAccounts: 8 } as const;

export interface RegisteredAccount extends AccountRef {
  readonly enabled: boolean;
}

export interface AccountRegistry {
  // fixed: 설정 파일이 없어 배포가 주입한 계정 하나로 만든 것이다.
  readonly source: "fixed" | "file";
  // 등록된 계정·방식 전부. 꺼진 계정은 enabled가 false다. 장부의 accountCandidates에 그대로 넘긴다.
  readonly registered: readonly RegisteredAccount[];
  readonly creditsEnabled: boolean;
  // 차례가 없는 역할에는 후보가 없다.
  readonly orders: Readonly<Partial<Record<Seat, AccountOrder>>>;
}

export type AccountRegistryRefusal =
  | ShapeReason
  | "secret_like_name"
  | "duplicate_account"
  | "duplicate_in_order"
  | "empty_order"
  | "not_registered"
  | "method_not_registered"
  | "method_not_allowed"
  | "fixed_not_registered";

// 방식마다 차례를 적는 칸.
const ORDER_FIELDS = { api_key: "credits", subscription: "subscriptions" } as const satisfies Record<AuthMethod, keyof AccountOrder>;

// 설정 파일이 없는 감독의 등록. 모든 역할의 차례가 그 계정 하나이고, 역할이 쓸 수 없는 방식은 후보를 셀 때(candidatesFor) 빠진다.
// 주입된 계정이 없으면 등록도 차례도 비어 있다.
export function fixedRegistry(fixed: AccountRef | null): AccountRegistry {
  const line = (method: AuthMethod) => (fixed?.method === method ? [fixed.account] : []);
  const order: AccountOrder = { credits: line("api_key"), subscriptions: line("subscription"), creditsEnabled: fixed?.method === "api_key" };
  return {
    source: "fixed",
    registered: fixed === null ? [] : [{ account: fixed.account, method: fixed.method, enabled: true }],
    creditsEnabled: order.creditsEnabled === true,
    orders: Object.fromEntries(SEATS.map((seat) => [seat, order])),
  };
}

// content가 null이면 설정이 없는 것이다. fixed는 배포가 주입한 고정 계정이고, 설정이 있을 때도 함께 넘긴다: 실제로 도는 계정이 등록에서
// 빠지거나 꺼져 있으면 관리자가 보는 목록이 거짓이 되므로 거절한다.
export function accountRegistry(content: Uint8Array | null, fixed: AccountRef | null): { readonly ok: true; readonly registry: AccountRegistry } | { readonly ok: false; readonly reason: AccountRegistryRefusal } {
  if (content === null) return { ok: true, registry: fixedRegistry(fixed) };
  return settle<AccountRegistryRefusal, { registry: AccountRegistry }>((refuse) => {
    const doc = fieldsOf(decodeJson(content, ACCOUNT_REGISTRY_LIMITS.maxBytes), ["schema", "creditsEnabled", "accounts", "orders"]);
    oneOf(doc.schema, [ACCOUNT_REGISTRY_SCHEMA]);
    const creditsEnabled = flag(doc.creditsEnabled, refuse);
    const registered: RegisteredAccount[] = [];
    const accounts = listOf(doc.accounts);
    if (accounts.length === 0 || accounts.length > ACCOUNT_REGISTRY_LIMITS.maxAccounts) refuse("shape");
    for (const entry of accounts) {
      const row = fieldsOf(entry, ["name", "enabled", "methods"]);
      const account = matching(row.name, ACCOUNT_NAME);
      if (account === HIDDEN_NAME || looksSecret(account)) refuse("secret_like_name");
      const enabled = flag(row.enabled, refuse);
      const methods = listOf(row.methods).map((method) => oneOf(method, AUTH_METHODS));
      if (methods.length === 0 || new Set(methods).size !== methods.length) refuse("shape");
      if (registered.some((known) => known.account === account)) refuse("duplicate_account");
      registered.push(...methods.map((method) => ({ account, method, enabled })));
    }
    const given = doc.orders;
    if (typeof given !== "object" || given === null || Array.isArray(given) || !Object.hasOwn(given, "orchestrator")) return refuse("shape");
    const orders: Partial<Record<Seat, AccountOrder>> = {};
    for (const [name, value] of Object.entries(given)) {
      const seat = SEATS.find((known) => known === name) ?? refuse("unknown_field");
      const methods = methodsOf(seat);
      const barred = AUTH_METHODS.filter((method) => !methods.includes(method)).map((method) => ORDER_FIELDS[method]);
      if (typeof value === "object" && value !== null && barred.some((field) => Object.hasOwn(value, field))) refuse("method_not_allowed");
      const fields = fieldsOf(value, methods.map((method) => ORDER_FIELDS[method]));
      const line = (method: AuthMethod): string[] => {
        if (!methods.includes(method)) return [];
        const names = listOf(fields[ORDER_FIELDS[method]]).map((account) => matching(account, ACCOUNT_NAME));
        if (new Set(names).size !== names.length) refuse("duplicate_in_order");
        for (const account of names) {
          if (!registered.some((known) => known.account === account)) refuse("not_registered");
          if (!registered.some((known) => known.account === account && known.method === method)) refuse("method_not_registered");
        }
        return names;
      };
      const order = { credits: line("api_key"), subscriptions: line("subscription"), creditsEnabled };
      if (order.credits.length + order.subscriptions.length === 0) refuse("empty_order");
      orders[seat] = order;
    }
    if (fixed !== null && !registered.some((known) => known.account === fixed.account && known.method === fixed.method && known.enabled)) refuse("fixed_not_registered");
    return { registry: { source: "file", registered, creditsEnabled, orders } };
  });
}

const flag = (value: unknown, refuse: (reason: "shape") => never): boolean => (typeof value === "boolean" ? value : refuse("shape"));
