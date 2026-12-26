-- 판 20: 계정 상태. 실패의 판정(src/supervisor/accounts/)이 계정에 남긴 상태를 감독이 다시 떠도 잃지 않게 한다.
-- 자격 값, 이메일, 조직 ID, 오류 원문, 잔액을 담을 칸은 없다. 까닭과 출처는 닫힌 이름뿐이다.
-- 더하기만 한다. 올라간 장부의 새 표는 비어 있다: 앞 판은 실패의 까닭을 적지 않아 거슬러 만들 근거가 없다.
--
-- 관리자가 푼 줄은 지우지 않고 푼 때를 적는다. 줄을 지우면 해제 뒤에 되풀이해 온 같은 실패가 새 실패로 보여 다시 막는다.
-- 그래서 상태와 거절의 줄은 지울 수 없고, 기한으로 지우는 길도 없다.
-- 함정: SQLite의 length()와 GLOB은 첫 NUL에서 멈춘다. 그래서 instr로 NUL을 따로 막는다.
-- 함정: CHECK는 결과가 NULL이면 통과한다. 비어도 되는 칸이 든 조건은 NULL이 나오지 않게 적는다.

-- 계정·방식마다 한 줄. state가 NULL이면 막는 상태가 없다.
-- - cause: 실패의 까닭(judge.ts의 이름). exhausted는 아직 까닭의 이름이 없어 비운다.
-- - run_id: 그 상태를 남긴 실패를 낸 실행. recheck_at: 다시 확인할 때. locked에는 없다.
-- - failed_at: 실패를 본 때. 시각이 있는 상태가 겹치면 state·cause·run_id·recheck_at은 더 늦게까지 막는 실패의 것이고 failed_at은 가장 늦은
--   실패의 때다. 그보다 이른 성공이 뒤의 실패까지 지우지 못하게 한다.
-- - last_success_at: 실제 일이 마지막으로 성공한 때. released_at: 관리자가 잠금을 푼 때. 뒤에 시각이 있는 상태가 와도 남긴다: 잃으면
--   되풀이해 온 풀린 잠금이 다시 잠근다.
CREATE TABLE account_states (
  account TEXT NOT NULL CHECK (length(account) BETWEEN 1 AND 32 AND account GLOB '[a-z0-9]*' AND account NOT GLOB '*[^a-z0-9-]*' AND instr(account, char(0)) = 0),
  method TEXT NOT NULL CHECK (method IN ('subscription', 'api_key')),
  state TEXT,
  cause TEXT CHECK (cause IS NULL OR cause <> ''),
  run_id TEXT REFERENCES runs (run_id),
  failed_at INTEGER CHECK (failed_at IS NULL OR failed_at BETWEEN 1 AND 9007199254740991),
  recheck_at INTEGER CHECK (recheck_at IS NULL OR recheck_at BETWEEN 1 AND 9007199254740991),
  last_success_at INTEGER CHECK (last_success_at IS NULL OR last_success_at BETWEEN 1 AND 9007199254740991),
  released_at INTEGER CHECK (released_at IS NULL OR released_at BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (account, method),
  CHECK (CASE WHEN state IS NULL
    THEN cause IS NULL AND run_id IS NULL AND failed_at IS NULL AND recheck_at IS NULL
    ELSE run_id IS NOT NULL AND failed_at IS NOT NULL AND (state <> 'locked' OR released_at IS NULL) AND (state = 'locked') = (recheck_at IS NULL) AND (recheck_at IS NULL OR recheck_at > failed_at)
  END),
  -- 방식:상태:까닭. 한 방식의 실패가 같은 계정의 다른 방식을 막지 못한다.
  CHECK (state IS NULL OR method || ':' || state || ':' || COALESCE(cause, '') IN (
    'subscription:limited:rate_limit',
    'subscription:limited:usage_limit_reached',
    'subscription:locked:subscription_auth_failed',
    'api_key:locked:api_auth_failed',
    'api_key:spend_limited:workspace_spend_limit',
    'api_key:held:api_billing_unclear',
    'api_key:exhausted:'
  ))
) STRICT, WITHOUT ROWID;

-- 잠금은 관리자가 푼 때를 적는 쓰기로만 풀리고, 푼 때는 그 잠금을 본 때보다 이르지 않다. INSERT 쪽은 INSERT OR REPLACE도 막는다: 그것이
-- 지우는 줄에는 DELETE 트리거가 돌지 않는다(recursive_triggers 꺼짐).
CREATE TRIGGER account_states_lock_kept_insert BEFORE INSERT ON account_states
WHEN NEW.state IS NOT 'locked'
  AND EXISTS (SELECT 1 FROM account_states s WHERE s.account = NEW.account AND s.method = NEW.method AND s.state = 'locked' AND COALESCE(NEW.released_at, 0) < s.failed_at)
BEGIN
  SELECT RAISE(ABORT, 'account_lock_kept');
END;

CREATE TRIGGER account_states_lock_kept_update BEFORE UPDATE ON account_states
WHEN NEW.account IS NOT OLD.account OR NEW.method IS NOT OLD.method
  OR (OLD.state = 'locked' AND NEW.state IS NOT 'locked' AND COALESCE(NEW.released_at, 0) < OLD.failed_at)
BEGIN
  SELECT RAISE(ABORT, 'account_lock_kept');
END;

CREATE TRIGGER account_states_permanent BEFORE DELETE ON account_states
BEGIN
  SELECT RAISE(ABORT, 'account_state_permanent');
END;

-- 접근 정책이나 구독 결제로 거절당한 역할. 계정·방식·역할마다 한 줄이고, released_at이 NULL이면 그 역할이 기다린다.
CREATE TABLE account_refusals (
  account TEXT NOT NULL CHECK (length(account) BETWEEN 1 AND 32 AND account GLOB '[a-z0-9]*' AND account NOT GLOB '*[^a-z0-9-]*' AND instr(account, char(0)) = 0),
  method TEXT NOT NULL,
  seat TEXT NOT NULL CHECK (seat IN ('orchestrator', 'diagnosis', 'isolated_reader', 'code_author', 'pr_review', 'memory_curator')),
  cause TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs (run_id),
  refused_at INTEGER NOT NULL CHECK (refused_at BETWEEN 1 AND 9007199254740991),
  released_at INTEGER CHECK (released_at IS NULL OR released_at BETWEEN refused_at AND 9007199254740991),
  PRIMARY KEY (account, method, seat),
  CHECK (method || ':waiting:' || cause IN ('subscription:waiting:access_policy', 'subscription:waiting:subscription_billing'))
) STRICT, WITHOUT ROWID;

CREATE TRIGGER account_refusals_fixed BEFORE UPDATE OF account, method, seat ON account_refusals
BEGIN
  SELECT RAISE(ABORT, 'account_refusal_permanent');
END;

-- 기다리는 거절의 때는 앞으로만 간다. 뒤로 돌리면 그 거절 전의 해제나 수동 선택이 거절을 넘는다. 푼 줄은 막지 않는다: 앞날로 적힌 해제
-- 뒤의 새 거절은 그 줄의 때보다 이를 수 있다.
CREATE TRIGGER account_refusals_wait_kept_insert BEFORE INSERT ON account_refusals
WHEN EXISTS (SELECT 1 FROM account_refusals r WHERE r.account = NEW.account AND r.method = NEW.method AND r.seat = NEW.seat AND r.released_at IS NULL AND NEW.refused_at < r.refused_at)
BEGIN
  SELECT RAISE(ABORT, 'account_refusal_kept');
END;

CREATE TRIGGER account_refusals_wait_kept_update BEFORE UPDATE ON account_refusals
WHEN OLD.released_at IS NULL AND NEW.refused_at < OLD.refused_at
BEGIN
  SELECT RAISE(ABORT, 'account_refusal_kept');
END;

CREATE TRIGGER account_refusals_permanent BEFORE DELETE ON account_refusals
BEGIN
  SELECT RAISE(ABORT, 'account_refusal_permanent');
END;

-- 역할마다 관리자의 수동 선택 하나. 끝이 없는 선택은 담지 못한다.
-- picked_at은 관리자가 고른 때다. 적용된 때를 넣으면 거절 전에 고른 선택이 그 거절의 예외가 된다.
CREATE TABLE account_picks (
  seat TEXT NOT NULL PRIMARY KEY CHECK (seat IN ('orchestrator', 'diagnosis', 'isolated_reader', 'code_author', 'pr_review', 'memory_curator')),
  account TEXT NOT NULL CHECK (length(account) BETWEEN 1 AND 32 AND account GLOB '[a-z0-9]*' AND account NOT GLOB '*[^a-z0-9-]*' AND instr(account, char(0)) = 0),
  method TEXT NOT NULL CHECK (method IN ('subscription', 'api_key')),
  picked_at INTEGER NOT NULL CHECK (picked_at BETWEEN 1 AND 9007199254740991),
  until_at INTEGER NOT NULL CHECK (until_at BETWEEN 1 AND 9007199254740991),
  CHECK (until_at > picked_at)
) STRICT, WITHOUT ROWID;

-- 계정마다 다음 크레딧의 지급 예정. 지급을 보증하지 않는다.
-- - due_at: precision이 date면 그날의 00:00 UTC다. 달력의 1일로 바꿔 적지 않는다.
-- - source: console_expiry는 Console에 보인 지금 크레딧의 만료일, admin_input은 관리자가 다른 곳에서 확인한 날.
-- - confirmed_at: 그 값을 확인한 때.
CREATE TABLE account_grants (
  account TEXT NOT NULL PRIMARY KEY CHECK (length(account) BETWEEN 1 AND 32 AND account GLOB '[a-z0-9]*' AND account NOT GLOB '*[^a-z0-9-]*' AND instr(account, char(0)) = 0),
  due_at INTEGER NOT NULL CHECK (due_at BETWEEN 1 AND 9007199254740991),
  precision TEXT NOT NULL CHECK (precision IN ('date', 'time')),
  source TEXT NOT NULL CHECK (source IN ('console_expiry', 'admin_input')),
  confirmed_at INTEGER NOT NULL CHECK (confirmed_at BETWEEN 1 AND 9007199254740991),
  CHECK (precision <> 'date' OR due_at % 86400000 = 0)
) STRICT, WITHOUT ROWID;
