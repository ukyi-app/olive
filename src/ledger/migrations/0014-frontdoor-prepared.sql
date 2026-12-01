-- 판 14: 현관의 준비 칸. 계약은 감독의 준비 칸(generations.stop.prepared)을 하나로 보고 정지 준비와 풀기 준비가 함께 쓴다(v2.md
-- "준비 칸 하나를 정지와 풀기가 함께 쓴다"). 정지 준비의 prepared는 "준비를 지속 기록했고 새 일을 닫았다"라서 재시작 뒤에도 남아야 하고,
-- 판 11의 받은 효과 줄에는 본문의 정지 세대가 없어 거기서 되살릴 수 없다. 그래서 칸을 장부에 둔다.
-- 더하기만 한다: 앞 판의 표·트리거는 다시 만들지 않는다. 올라간 장부의 칸은 비어 있다(줄 없음 = 준비를 받은 적 없음).
--
-- 꼴: 줄 하나(id = 1)다. 확정이 칸을 비우면 줄을 지우지 않고 cleared_at을 적는다. 그래서 마지막 준비의 정지 세대가 남아 "낮아지지 않음"을
-- 비운 뒤에도 트리거가 본다. 준비마다 줄을 쌓지 않는 까닭: 계약의 칸은 하나이고, 쌓으면 "지금의 준비"를 고르는 규칙이 하나 더 생긴다.
-- - kind: stop(정지 준비, 세대가 지금보다 큼) 또는 release(풀기 준비, 세대가 지금과 같음. 적는 연산은 풀기 조각이 더한다).
-- - stop_generation: 준비의 정지 세대. execution_generation: 풀기 준비가 확정되면 적을 실행 세대(풀기에만, 2 이상).
-- - sender·job_id: 이 칸을 연 받은 효과 줄. 그 줄의 동작이 kind의 준비여야 한다(트리거).
-- - prepared_at: 연 시각. cleared_at: 확정이 비운 시각(NULL이면 열린 칸). 두 시각의 차례는 보지 않는다: 시계가 뒤로 가도 확정을 막지 않는다.
-- 낡은 칸(정지 기록이 다른 길로 준비 세대에 닿음)은 여기서 가르지 않는다. 읽는 쪽(ledger.ts)이 지금의 정지 기록과 대조해 없음으로 읽는다.
CREATE TABLE frontdoor_prepared (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  kind TEXT NOT NULL CHECK (kind IN ('stop', 'release')),
  stop_generation INTEGER NOT NULL CHECK (stop_generation BETWEEN 0 AND 9007199254740991),
  execution_generation INTEGER CHECK (execution_generation IS NULL OR execution_generation BETWEEN 2 AND 9007199254740991),
  sender TEXT NOT NULL CHECK (sender IN ('front-door')),
  job_id TEXT NOT NULL CHECK (length(job_id) = 36 AND job_id NOT GLOB '*[^0-9a-f-]*'),
  prepared_at INTEGER NOT NULL CHECK (prepared_at BETWEEN 1 AND 9007199254740991),
  cleared_at INTEGER CHECK (cleared_at IS NULL OR cleared_at BETWEEN 1 AND 9007199254740991),
  CHECK ((kind = 'release') = (execution_generation IS NOT NULL))
) STRICT;

-- 줄은 하나이고 지우지 않는다. INSERT OR REPLACE는 기존 줄을 지우고 넣는데 recursive_triggers가 꺼져 있으면 DELETE 트리거가 돌지 않으므로
-- INSERT에서 따로 막는다(판 11과 같은 까닭). 칸을 바꾸는 쓰기는 UPDATE뿐이다.
CREATE TRIGGER frontdoor_prepared_no_replace BEFORE INSERT ON frontdoor_prepared
WHEN EXISTS (SELECT 1 FROM frontdoor_prepared p WHERE p.id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_prepared_fixed');
END;

CREATE TRIGGER frontdoor_prepared_permanent BEFORE DELETE ON frontdoor_prepared
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_prepared_fixed');
END;

-- 첫 줄은 열린 칸이고, 그 칸을 연 받은 효과 줄이 kind의 준비 동작이어야 한다.
CREATE TRIGGER frontdoor_prepared_born_open BEFORE INSERT ON frontdoor_prepared
WHEN NEW.cleared_at IS NOT NULL
  OR NOT EXISTS (SELECT 1 FROM frontdoor_received_jobs j WHERE j.sender = NEW.sender AND j.job_id = NEW.job_id AND j.action = NEW.kind || '_prepare')
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_prepared_born_open');
END;

-- 준비의 정지 세대는 낮아지지 않는다(비운 뒤에도). 더 높은 정지 준비 뒤에 온 늦은 낮은 준비, 정지 준비를 덮는 풀기 준비(지금 세대)가 여기서 멈춘다.
CREATE TRIGGER frontdoor_prepared_lower BEFORE UPDATE ON frontdoor_prepared
WHEN NEW.stop_generation < OLD.stop_generation
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_prepared_lower');
END;

-- 같은 작업의 칸에 할 수 있는 것은 열린 칸을 한 번 비우는 것뿐이다. 비운 칸을 다시 열거나 다시 비우거나 다른 칸을 고치지 않는다.
-- 함정: 같은 쓰기에 트리거 여럿이 걸리면 어느 문구가 나올지 SQLite가 정하지 않는다. 그래서 낮추는 쓰기는 이 트리거와 아래 트리거의
-- 조건에서 빼 lower 하나만 걸리게 한다.
CREATE TRIGGER frontdoor_prepared_fixed BEFORE UPDATE ON frontdoor_prepared
WHEN NEW.stop_generation >= OLD.stop_generation AND NEW.sender IS OLD.sender AND NEW.job_id IS OLD.job_id AND (
  OLD.cleared_at IS NOT NULL OR NEW.cleared_at IS NULL OR NEW.kind IS NOT OLD.kind OR NEW.stop_generation IS NOT OLD.stop_generation
  OR NEW.execution_generation IS NOT OLD.execution_generation OR NEW.prepared_at IS NOT OLD.prepared_at
)
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_prepared_fixed');
END;

-- 다른 작업의 준비로 바꾸는 쓰기는 열린 칸이고, 그 작업의 받은 효과 줄이 kind의 준비 동작이어야 한다.
CREATE TRIGGER frontdoor_prepared_proven BEFORE UPDATE ON frontdoor_prepared
WHEN NEW.stop_generation >= OLD.stop_generation AND (NEW.sender IS NOT OLD.sender OR NEW.job_id IS NOT OLD.job_id) AND (
  NEW.cleared_at IS NOT NULL
  OR NOT EXISTS (SELECT 1 FROM frontdoor_received_jobs j WHERE j.sender = NEW.sender AND j.job_id = NEW.job_id AND j.action = NEW.kind || '_prepare')
)
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_prepared_proven');
END;
