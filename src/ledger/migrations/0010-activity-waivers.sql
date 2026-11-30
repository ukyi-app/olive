-- 판 10(D-185): 관리자 닫기가 그 실행의 나중 활동 보고를 보는 근거와, 관리자가 닫은 실행의 버림 확정을 멈추는 근거(D-173 출구).
-- 더하기만 한다: runs 표와 판 9까지의 트리거는 다시 만들지 않는다(다시 만들면 표 재작성이고 이름 없는 CHECK는 빼거나 넓히지 못한다,
-- 이관 0006 머리의 주석). 올라간 장부의 새 표는 비어 있고 기존 줄은 바뀌지 않는다: 이관 전에 받은 보고는 적히지 않으므로 그 실행은
-- 다음 활동 보고까지 판 9와 같게 닫힌다.
-- (가) run_activity: 실행마다 그 실행의 지정 실행기가 같은 세대로 "그 실행 기록을 아직 쥐고 있다"고 알린 마지막 시각(감독이 받은 시각).
--     알림은 장부에서 진행 중(preparing·running·stopping·unknown_running)인 실행에 온 인사·조회 답(finalized·not_started·not_known 밖의
--     상태, 복원이 점유로 세는 것과 같다)과 접수·시작 영수증이다(ledger.ts의 #sight·applyReceipt). 그 상태 조건은 아래 트리거가 보지 않는다:
--     더 적힌 시각은 닫기를 더 거절하는 쪽으로만 바꾼다(ledger.md "마지막 활동 보고").
--     관리자 닫기(pod_replaced·store_reset)는 그 시각 뒤에 뜬 파드만 근거로 받는다: 그 시각 전에 뜬 파드면 알린 것이 바로 그 파드의 실행기다.
-- (나) finalize_waivers: 관리자가 파드 교체로 닫은 실행에 감독이 내는 버림 확정(D-159의 C-2)을 다시 내지 않는 근거. 실행기가 그
--     확정의 정리 영수증을 낼 기록이 없어(저장소를 비움) 재전송이 끝나지 않는 실행의 출구다. 실행 줄·점유 관측은 바꾸지 않는다.
-- 두 표 모두 줄은 지울 수 없다. run_activity는 시각을 같거나 크게만 고치고, finalize_waivers는 고칠 수 없다. 장부는 사람이 넘긴 사실
-- (파드를 바꿨는지와 그 시각, 저장소를 비웠는지)을 확인하지 못한다(D-93과 같다).
-- 값의 검사는 판 7·9와 같은 꼴이다: 정수 칸은 ANY로 받아 트리거가 typeof를 먼저 보고, 값의 검사는 "(조건) IS NOT 1"·"IS NOT 0", 다른
-- 표와의 대조는 "=로 맞는 줄의 NOT EXISTS"로 써서 NULL이 섞이면 막는 쪽으로 간다(까닭은 이관 0007 머리).

-- ---- (가) 마지막 활동 보고 ----

-- - executor_id·run_generation: 그 실행의 지정 실행기와 실행 세대. 실행 줄과 같아야 들어가고 바뀌지 않는다.
-- - last_reported_at: 마지막 활동 보고를 받은 감독 시각(Unix epoch 밀리초). 실행기 봉투의 시각이 아니다: 받은 시각은 만든 시각보다
--   늦어 "파드 뒤의 보고"를 놓치지 않는 쪽이다. 감독 시계가 뒤로 가도 낮아지지 않는다(앞의 큰 값에 묻혀 더 거절하는 쪽이다).
CREATE TABLE run_activity (
  run_id TEXT NOT NULL PRIMARY KEY REFERENCES runs (run_id),
  executor_id TEXT NOT NULL,
  run_generation ANY NOT NULL CHECK (typeof(run_generation) = 'integer' AND run_generation BETWEEN 1 AND 9007199254740991),
  last_reported_at ANY NOT NULL CHECK (typeof(last_reported_at) = 'integer' AND last_reported_at BETWEEN 1 AND 9007199254740991)
) STRICT, WITHOUT ROWID;

-- 행으로 다시 보는 확인: 정수 칸 둘 가운데 정수가 아닌 것(NULL 포함), 그 실행의 줄이 이미 있음(INSERT OR REPLACE 포함: REPLACE의
-- 지우기는 DELETE 트리거를 부르지 않아 낮은 값으로 갈아 끼울 수 있다), 실행 줄의 지정 실행기·세대와 다름.
-- 함정: 이 트리거는 UPSERT(ON CONFLICT DO UPDATE)의 INSERT에도 먼저 돈다. 그래서 장부는 줄이 있으면 UPDATE로 올린다(ledger.ts의 #noteActivity).
CREATE TRIGGER run_activity_designated BEFORE INSERT ON run_activity
WHEN (typeof(NEW.run_generation) = 'integer' AND typeof(NEW.last_reported_at) = 'integer') IS NOT 1
  OR EXISTS (SELECT 1 FROM run_activity a WHERE a.run_id = NEW.run_id)
  OR NOT EXISTS (SELECT 1 FROM runs r WHERE r.run_id = NEW.run_id AND r.executor_id = NEW.executor_id AND r.run_generation = NEW.run_generation)
BEGIN
  SELECT RAISE(ABORT, 'run_activity_fixed');
END;

-- 고침은 시각 칸만, 같거나 큰 정수로만.
CREATE TRIGGER run_activity_forward BEFORE UPDATE ON run_activity
WHEN NEW.run_id IS NOT OLD.run_id OR NEW.executor_id IS NOT OLD.executor_id OR NEW.run_generation IS NOT OLD.run_generation
  OR (typeof(NEW.last_reported_at) = 'integer' AND NEW.last_reported_at >= OLD.last_reported_at) IS NOT 1
BEGIN
  SELECT RAISE(ABORT, 'run_activity_fixed');
END;

CREATE TRIGGER run_activity_permanent BEFORE DELETE ON run_activity
BEGIN
  SELECT RAISE(ABORT, 'run_activity_fixed');
END;

-- 관리자 닫기의 근거 줄은 방법(pod_replaced·store_reset)과 무관하게 파드가 마지막 활동 보고 뒤에 떠야 들어간다(같은 밀리초는 거절).
-- 저장소 비움도 본다: 종료 확인 전에 받은 보고보다 먼저 뜬 파드는 그 보고를 낸 실행기의 저장소를 비운 뒤에 띄운 파드라는 근거가 못 된다.
-- 종료 확인 뒤의 보고는 장부가 활동으로 적지 않으므로(ledger.ts의 ACTIVITY_STATES) 종료 뒤에 띄운 파드는 막지 않는다.
-- 방법 이름(NULL 포함)은 판 9의 operator_closures_proven이 본다. 판 9의 트리거는 다시 만들지 않고 BEFORE INSERT를 하나 더한다. 두 트리거의
-- 순서와 무관하게 하나라도 맞으면 문장 전체가 되돌아간다. 활동 줄이 없는 실행(보고를 받은 적 없음, 판 10 전에 받음)은 판 9 그대로다.
CREATE TRIGGER operator_closures_after_activity BEFORE INSERT ON operator_closures
WHEN EXISTS (SELECT 1 FROM run_activity a WHERE a.run_id = NEW.run_id AND (a.last_reported_at < NEW.pod_started_at) IS NOT 1)
BEGIN
  SELECT RAISE(ABORT, 'operator_closure_unproven');
END;

-- ---- (나) 닫힌 실행의 확정 멈춤(D-173 출구) ----

-- 실행마다 한 줄. 자유 메모 칸과 "누가" 칸은 없다(판 7과 같은 까닭).
-- - executor_id·run_generation: 그 실행의 지정 실행기와 실행 세대(실행 줄과 같아야 들어간다).
-- - checked_by: 관리자가 확인한 방법. store_reset(그 실행기 저장소를 비우고 새 저장소 ID로 작업자 파드를 새로 띄웠다, D-158·D-170과 같은
--   근거) 하나다. 목록은 트리거에 있어 뒤의 판이 더할 수 있다.
-- - pod_name·pod_started_at: 새로 띄운 작업자 파드의 이름(Kubernetes 이름 규칙)과 뜬 시각(Unix epoch 밀리초, 클러스터의 시계).
--   닫은 시각(operator_closures.closed_at) 이후에 떠야 한다: 닫은 뒤에 저장소를 비웠다는 근거다.
-- - stop_generation: 멈춘 때의 정지 세대(stop_state.generation). waived_at: 멈춘 시각(감독의 시계).
CREATE TABLE finalize_waivers (
  run_id TEXT NOT NULL PRIMARY KEY REFERENCES runs (run_id),
  executor_id TEXT NOT NULL,
  run_generation ANY NOT NULL CHECK (typeof(run_generation) = 'integer' AND run_generation BETWEEN 1 AND 9007199254740991),
  checked_by TEXT NOT NULL,
  pod_name TEXT NOT NULL,
  pod_started_at ANY NOT NULL CHECK (typeof(pod_started_at) = 'integer' AND pod_started_at BETWEEN 1 AND 9007199254740991),
  stop_generation ANY NOT NULL CHECK (typeof(stop_generation) = 'integer' AND stop_generation BETWEEN 0 AND 9007199254740991),
  waived_at ANY NOT NULL CHECK (typeof(waived_at) = 'integer' AND waived_at BETWEEN 1 AND 9007199254740991)
) STRICT, WITHOUT ROWID;

-- 행으로 다시 보는 확인. 하나라도 맞으면 근거 줄은 들어가지 않는다: 정수 칸 넷 가운데 정수가 아닌 것(NULL 포함), 이미 근거가 있음
-- (INSERT OR REPLACE 포함), 방법이 목록 밖, 파드 이름이 규칙 밖(판 7과 같은 검사), 그 실행이 ledger.ts의 closedRunFinalizes 대상이 아님
-- (작업자, not_started, 관리자 닫기 근거의 방법이 pod_replaced, 그 실행의 영수증·보고를 하나라도 받음, 정리 영수증을 받지 않음),
-- 지정 실행기·세대가 실행 줄과 다름, 파드가 닫은 시각 전에 뜸, 정지 기록이 없거나 정지 세대가 그 기록과 다름, 파드가 뜬 시각이 멈춘 시각 뒤.
-- 이 트리거가 막지 못하는 것: 저장소를 정말 비웠는지, 실행기 쪽에 그 실행의 비확정 기록이 남았는지(남았으면 실행기가 새 시작을 거절할
-- 수 있다, life-loop.md "닫힌 실행의 버림 확정").
CREATE TRIGGER finalize_waivers_proven BEFORE INSERT ON finalize_waivers
WHEN (typeof(NEW.run_generation) = 'integer' AND typeof(NEW.pod_started_at) = 'integer' AND typeof(NEW.stop_generation) = 'integer'
    AND typeof(NEW.waived_at) = 'integer') IS NOT 1
  OR EXISTS (SELECT 1 FROM finalize_waivers w WHERE w.run_id = NEW.run_id)
  OR (NEW.checked_by IN ('store_reset')) IS NOT 1
  OR (length(NEW.pod_name) BETWEEN 1 AND 253) IS NOT 1
  OR (NEW.pod_name GLOB '[a-z0-9]' OR NEW.pod_name GLOB '[a-z0-9]*[a-z0-9]') IS NOT 1
  OR (NEW.pod_name GLOB '*[^a-z0-9.-]*') IS NOT 0
  OR (instr(NEW.pod_name, '..') + instr(NEW.pod_name, '.-') + instr(NEW.pod_name, '-.') + instr(NEW.pod_name, char(0))) IS NOT 0
  OR NOT EXISTS (SELECT 1 FROM runs r JOIN operator_closures c ON c.run_id = r.run_id
    WHERE r.run_id = NEW.run_id AND r.kind = 'worker' AND r.state = 'not_started' AND c.checked_by = 'pod_replaced'
      AND r.executor_id = NEW.executor_id AND r.run_generation = NEW.run_generation AND c.closed_at <= NEW.pod_started_at)
  OR NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.run_id = NEW.run_id)
  OR EXISTS (SELECT 1 FROM deliveries d WHERE d.run_id = NEW.run_id AND d.action = 'receipt_cleaned')
  OR NOT EXISTS (SELECT 1 FROM stop_state s WHERE s.id = 1 AND s.generation = NEW.stop_generation)
  OR (NEW.pod_started_at <= NEW.waived_at) IS NOT 1
BEGIN
  SELECT RAISE(ABORT, 'finalize_waiver_unproven');
END;

CREATE TRIGGER finalize_waivers_fixed BEFORE UPDATE ON finalize_waivers
BEGIN
  SELECT RAISE(ABORT, 'finalize_waiver_unproven');
END;

CREATE TRIGGER finalize_waivers_permanent BEFORE DELETE ON finalize_waivers
BEGIN
  SELECT RAISE(ABORT, 'finalize_waiver_unproven');
END;
