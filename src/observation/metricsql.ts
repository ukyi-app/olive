// MetricsQL 질의가 물은 시각에서 얼마나 앞까지 읽는지 센다. VictoriaMetrics에는 창을 묶는 매개변수가 없어([d], offset, @가 start·end 밖을 읽는다) 글에서 직접 더해야 한다.
// 완전한 파서가 아니다. 토큰 규칙은 metricsql v0.87.6의 lexer.go, 되돌아보는 길이는 VictoriaMetrics v1.156.0의 app/vmselect/promql/eval.go를 따르고, 아는 꼴 밖은 모두 입증하지 못한 것이다.

export type Reach = { readonly ok: true; readonly seconds: number } | { readonly ok: false; readonly reason: "query_unproven" | "step_too_small" };

export const MIN_STEP_SECONDS = 60;
export const LONG_STEP_SECONDS = 300;
export const LONG_WINDOW_SECONDS = 6 * 3_600;
// 창을 적지 않아도 롤업 한 겹은 5분과 간격 둘까지 앞을 더 읽는다. 48시간에는 세지 않는 대신 여기까지만 둔다: 세면 48시간 범위의 어떤 질의도 통과하지 못하고, 두지 않으면 겹쳐서 얼마든지 앞으로 간다.
const MAX_IMPLICIT_SECONDS = 2 * 3_600;
const SILENCE_SECONDS = 5 * 60;

// 시간 창을 읽는 함수.
const ROLLUPS: ReadonlySet<string> = new Set([
  "absent_over_time", "ascent_over_time", "avg_over_time", "changes", "count_eq_over_time", "count_gt_over_time", "count_le_over_time", "count_ne_over_time", "count_over_time", "decreases_over_time", "default_rollup",
  "delta", "deriv", "deriv_fast", "descent_over_time", "distinct_over_time", "duration_over_time", "first_over_time", "geomean_over_time", "histogram_over_time", "holt_winters", "idelta", "ideriv", "increase", "increase_pure",
  "increases_over_time", "integrate", "irate", "lag", "last_over_time", "lifetime", "mad_over_time", "max_over_time", "median_over_time", "min_over_time", "mode_over_time", "predict_linear", "present_over_time", "quantile_over_time",
  "range_over_time", "rate", "rate_over_sum", "resets", "rollup", "rollup_candlestick", "rollup_delta", "rollup_deriv", "rollup_increase", "rollup_rate", "scrape_interval", "share_eq_over_time", "share_gt_over_time", "share_le_over_time",
  "stddev_over_time", "stdvar_over_time", "sum_over_time", "sum2_over_time", "tfirst_over_time", "timestamp", "tlast_change_over_time", "tlast_over_time", "tmax_over_time", "tmin_over_time", "zscore_over_time",
]);
// 모으는 함수와 값만 바꾸는 함수. label을 바꾸는 label_* 함수는 비밀의 꼴을 깨뜨려 비밀 검사를 지나가게 하므로 뺐다.
const FUNCTIONS: ReadonlySet<string> = new Set([
  "any", "avg", "bottomk", "bottomk_avg", "bottomk_last", "bottomk_max", "bottomk_median", "bottomk_min", "count", "count_values", "distinct", "geomean", "group", "histogram", "limitk", "mad", "max", "median", "min", "mode",
  "outliers_iqr", "outliers_mad", "outliersk", "quantile", "quantiles", "share", "stddev", "stdvar", "sum", "sum2", "topk", "topk_avg", "topk_last", "topk_max", "topk_median", "topk_min", "zscore",
  "abs", "absent", "ceil", "clamp", "clamp_max", "clamp_min", "day_of_month", "day_of_week", "day_of_year", "days_in_month", "drop_common_labels", "drop_empty_series", "end", "exp", "floor", "histogram_avg", "histogram_fraction",
  "histogram_quantile", "histogram_quantiles", "histogram_share", "hour", "interpolate", "keep_last_value", "keep_next_value", "ln", "log2", "log10", "minute", "month", "now", "range_avg", "range_first", "range_last", "range_max", "range_median",
  "range_min", "range_quantile", "range_stddev", "range_sum", "remove_resets", "round", "running_avg", "running_max", "running_min", "running_sum", "scalar", "sgn", "sort", "sort_by_label", "sort_by_label_desc", "sort_desc", "sqrt",
  "start", "step", "time", "union", "vector", "year",
]);
const KEYWORDS: ReadonlySet<string> = new Set(["by", "without", "on", "ignoring", "group_left", "group_right", "and", "or", "unless", "if", "ifnot", "default", "atan2"]);

const UNIT_SECONDS: Readonly<Record<string, number>> = { ms: 0.001, s: 1, m: 60, h: 3_600, d: 86_400, w: 604_800, y: 31_536_000 };
// 단위 없는 수는 초다. 간격에 딸린 길이(5i, $__interval)와 음수 조각(1h-5m)은 받지 않는다.
const DURATION = String.raw`(?:\d+(?:\.\d+)?(?:ms|[smhdwy]))+|\d+(?:\.\d+)?`;
export const STRING = /"(?:[^"\\]|\\[^])*"|'(?:[^'\\]|\\[^])*'|`(?:[^`\\]|\\[^])*`/y;
const IDENT = /[A-Za-z_:][A-Za-z0-9_:.]*/y;
const NUMBER = new RegExp(String.raw`(?:(?:\d+(?:\.\d+)?(?:ms|[smhdwy]))+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+|[kKMGT]i?[bB]?)?)(?![A-Za-z0-9_.])`, "y");
const WINDOW = new RegExp(String.raw`\[\s*(${DURATION})\s*(?:(:)\s*(${DURATION})?\s*)?\]`, "y");
const OFFSET = new RegExp(String.raw`\s+(${DURATION})(?![A-Za-z0-9_.:$-])`, "y");
const OTHER = /[\s+\-*\/%^<>=!~,{}]/y;
const CALL = /\s*\(/y;
// 식의 뒤에 붙는 말. 그 뒤의 창은 시계열이 아니라 앞의 식에 붙는다.
const SUFFIXES: ReadonlySet<string> = new Set([...KEYWORDS, "keep_metric_names", "bool", "limit"]);

function secondsOf(duration: string): number {
  if (/\d$/.test(duration)) return Number(duration);
  let total = 0;
  for (const [, amount, unit] of duration.matchAll(/([\d.]+)(ms|[smhdwy])/g)) total += Number(amount) * UNIT_SECONDS[unit!]!;
  return total;
}

export function metricsReach(query: string, stepSeconds: number): Reach {
  const unproven: Reach = { ok: false, reason: "query_unproven" };
  // 열린 괄호마다 그것을 연 함수의 종류.
  const open: ("rollup" | "function" | "none")[] = [];
  let opener: (typeof open)[number] = "none";
  let last: "series" | "closed" | "other" = "other";
  let at = 0;
  let seconds = 0;
  let nested = 0;
  let subqueries = 0;
  const take = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at;
    const match = pattern.exec(query);
    if (match !== null) at = pattern.lastIndex;
    return match;
  };
  const follows = (pattern: RegExp): boolean => {
    pattern.lastIndex = at;
    return pattern.test(query);
  };

  while (at < query.length) {
    const char = query[at]!;
    if (char === "(") {
      open.push(opener);
      opener = "none";
      nested = Math.max(nested, open.filter((kind) => kind === "rollup").length);
      last = "other";
      at += 1;
    } else if (char === ")") {
      if (open.pop() === undefined) return unproven;
      last = "closed";
      at += 1;
    } else if (char === "[") {
      const window = take(WINDOW);
      // 함수 밖의 창(m[5m])에는 VictoriaMetrics가 계산한 값이 아니라 원시 표본을 통째로 내준다.
      if (window === null || !open.some((kind) => kind !== "none")) return unproven;
      const length = secondsOf(window[1]!);
      seconds += length;
      // 계산한 값에 붙은 창은 콜론이 없어도 하위 질의다. 간격을 적지 않으면 요청의 간격으로 돈다.
      if (window[2] !== undefined || last === "closed") {
        const step = window[3] === undefined ? stepSeconds : secondsOf(window[3]);
        if (step < (length > LONG_WINDOW_SECONDS ? LONG_STEP_SECONDS : MIN_STEP_SECONDS)) return { ok: false, reason: "step_too_small" };
        seconds += window[3] === undefined ? 0 : step;
        subqueries += 1;
      }
      last = "other";
    } else if (/["'`]/.test(char)) {
      if (take(STRING) === null) return unproven;
      last = "other";
    } else if (/[A-Za-z_:]/.test(char)) {
      const name = take(IDENT)![0].toLowerCase();
      if (name === "offset") {
        // 겹친 offset은 서로 더해지므로 어디에 붙었든 모두 더한다.
        const offset = take(OFFSET);
        if (offset === null) return unproven;
        seconds += secondsOf(offset[1]!);
        last = "other";
      } else if (name === "prefix") {
        // group_left(pass) prefix "x"는 끌어온 label의 이름을 바꿔, 이름으로 찾는 가림을 지나가게 한다.
        return unproven;
      } else if (follows(CALL)) {
        if (ROLLUPS.has(name)) opener = "rollup";
        else if (FUNCTIONS.has(name)) opener = "function";
        else if (!KEYWORDS.has(name)) return unproven;
        last = "other";
      } else {
        last = SUFFIXES.has(name) ? "closed" : "series";
      }
    } else if (/[0-9.]/.test(char)) {
      if (take(NUMBER) === null) return unproven;
      last = "other";
    } else {
      // @와 #, 역슬래시, ASCII 밖의 글자는 모두 여기서 떨어진다.
      if (take(OTHER) === null) return unproven;
      if (char === "}") last = "series";
      else if (!/\s/.test(char)) last = "other";
    }
  }
  if ((Math.max(1, nested) + subqueries) * (2 * stepSeconds + SILENCE_SECONDS) > MAX_IMPLICIT_SECONDS) return unproven;
  return { ok: true, seconds };
}
