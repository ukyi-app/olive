-- 판 19: 장애 색인(D-27). 시작한 진단 실행마다 한 줄을 남긴다: 경보 이름, 시작·끝 시각, 실행 ID, PR 번호, 결과.
-- 모델이나 사람이 쓴 글을 담을 칸은 없다. 기한이 없는 표라, 원문이 섞이면 원문을 잊은 뒤에도 남기 때문이다.
--
-- 줄을 여닫는 것은 실행 줄(runs)의 상태에 건 트리거다. 관리자 닫기(판 7)와 결과 포기(판 9)는 SQL 트리거가 실행을 옮기므로,
-- 코드에서 적으면 그 두 길이 빠진다. 상태를 옮기는 문장 안에서 적으니 실행이 되돌려지면 줄도 함께 되돌려진다.
--
-- - run_id: 진단 실행. 실행마다 한 줄이다.
-- - alert_name: 진단을 부른 경보의 이름. NULL은 "적힌 이름이 없다"이다: 사람이 부탁했거나, 이름이 장부까지 오지 않았다.
-- - started_at: 자리를 잡고 시작 지시를 적은 시각(queued → preparing). 실행기가 띄운 시각이 아니다.
-- - ended_at: 결과가 정해졌거나 실행이 닫힌 시각. NULL이면 아직이다. 두 시각의 차례는 보지 않는다: 시계가 뒤로 갔을 때 이 표의
--   제약이 종료 영수증을 거절하면 자리가 풀리지 않는다.
-- - pr_number: 이 진단으로 올린 PR. NULL이면 없다.
-- - outcome: 결과. 끝난 줄의 NULL은 "정해지지 않았다"이고 "원인을 못 찾았다"가 아니다.
-- 함정: SQLite의 length()와 GLOB은 첫 NUL에서 멈춘다. 그래서 instr로 NUL을 따로 막는다.
CREATE TABLE incident_diagnoses (
  run_id TEXT PRIMARY KEY REFERENCES runs (run_id),
  alert_name TEXT CHECK (alert_name IS NULL OR (length(alert_name) BETWEEN 1 AND 64 AND alert_name GLOB '[A-Za-z]*' AND alert_name NOT GLOB '*[^A-Za-z0-9_]*' AND instr(alert_name, char(0)) = 0)),
  started_at INTEGER NOT NULL CHECK (started_at BETWEEN 1 AND 9007199254740991),
  ended_at INTEGER CHECK (ended_at IS NULL OR ended_at BETWEEN 1 AND 9007199254740991),
  pr_number INTEGER CHECK (pr_number IS NULL OR pr_number BETWEEN 1 AND 9007199254740991),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('cause_found', 'cause_not_found', 'pr_opened', 'pr_merged', 'human_action')),
  CHECK (outcome IS NULL OR ended_at IS NOT NULL),
  CHECK (outcome IS NULL OR outcome NOT IN ('pr_opened', 'pr_merged') OR pr_number IS NOT NULL)
) STRICT, WITHOUT ROWID;

CREATE INDEX incident_diagnoses_alert ON incident_diagnoses (alert_name, started_at) WHERE alert_name IS NOT NULL;

-- 줄은 끝나지 않은 진단 실행의 열린 줄로만 태어난다. 이미 있는 줄을 함께 보는 것은 INSERT OR REPLACE가 지우는 줄에는 DELETE 트리거가
-- 돌지 않기 때문이다(recursive_triggers 꺼짐).
CREATE TRIGGER incident_diagnoses_born_open BEFORE INSERT ON incident_diagnoses
WHEN NEW.ended_at IS NOT NULL OR NEW.pr_number IS NOT NULL OR NEW.outcome IS NOT NULL
  OR EXISTS (SELECT 1 FROM incident_diagnoses d WHERE d.run_id = NEW.run_id)
  OR NOT EXISTS (
    SELECT 1 FROM runs r WHERE r.run_id = NEW.run_id AND r.kind = 'worker' AND r.role = 'diagnosis'
      AND r.state IN ('preparing', 'running', 'stopping', 'unknown_running', 'checking')
  )
BEGIN
  SELECT RAISE(ABORT, 'incident_diagnosis_unproven');
END;

-- 실행 ID와 시작 시각은 바뀌지 않고, 이름·끝 시각·PR 번호는 비어 있을 때 한 번만 채운다. 결과는 PR이 올라가고 병합되며 바뀔 수 있어
-- 비우는 것만 막는다.
CREATE TRIGGER incident_diagnoses_fixed BEFORE UPDATE ON incident_diagnoses
WHEN NEW.run_id IS NOT OLD.run_id OR NEW.started_at IS NOT OLD.started_at
  OR (OLD.alert_name IS NOT NULL AND NEW.alert_name IS NOT OLD.alert_name)
  OR (OLD.ended_at IS NOT NULL AND NEW.ended_at IS NOT OLD.ended_at)
  OR (OLD.pr_number IS NOT NULL AND NEW.pr_number IS NOT OLD.pr_number)
  OR (OLD.outcome IS NOT NULL AND NEW.outcome IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'incident_diagnosis_fixed');
END;

CREATE TRIGGER incident_diagnoses_permanent BEFORE DELETE ON incident_diagnoses
BEGIN
  SELECT RAISE(ABORT, 'incident_diagnosis_fixed');
END;

-- 대기에서 취소된 실행(queued → not_started)은 시작하지 않았으므로 줄이 없다.
CREATE TRIGGER incident_diagnoses_open AFTER UPDATE OF state ON runs
WHEN OLD.state = 'queued' AND NEW.state = 'preparing' AND NEW.kind = 'worker' AND NEW.role = 'diagnosis'
BEGIN
  INSERT INTO incident_diagnoses (run_id, started_at) VALUES (NEW.run_id, NEW.updated_at);
END;

-- 처음 닫힌 시각만 남는다: 결과가 정해진 실행은 그 뒤에도 정리(finalized)나 저장소 비움 닫기(not_started)로 옮겨 간다.
CREATE TRIGGER incident_diagnoses_close AFTER UPDATE OF state ON runs
WHEN NEW.state NOT IN ('queued', 'preparing', 'running', 'stopping', 'unknown_running', 'checking')
BEGIN
  UPDATE incident_diagnoses SET ended_at = NEW.updated_at WHERE run_id = NEW.run_id AND ended_at IS NULL;
END;

-- 이 판을 적용할 때 끝나지 않은 진단은 여기서 줄을 연다. 없으면 그 진단은 끝나도 닫을 줄이 없다. 이미 끝난 진단은 끝 시각을 적어 둔
-- 칸이 상태마다 달라 거슬러 적지 않는다.
INSERT INTO incident_diagnoses (run_id, started_at)
SELECT r.run_id, MIN(i.issued_at) FROM runs r JOIN instructions i ON i.run_id = r.run_id AND i.action = 'task_start'
WHERE r.kind = 'worker' AND r.role = 'diagnosis' AND r.state IN ('preparing', 'running', 'stopping', 'unknown_running', 'checking')
GROUP BY r.run_id;
