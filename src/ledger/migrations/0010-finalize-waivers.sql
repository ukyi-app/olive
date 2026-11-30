-- 판 10(D-188): 관리자가 파드 교체로 닫은 실행에 감독이 내는 버림 확정(D-159의 C-2)을 다시 내지 않는 근거(D-173 출구).
-- 실행기가 그 확정의 정리 영수증을 낼 기록이 없어(저장소를 비움) 재전송이 끝나지 않는 실행의 출구다. 실행 줄·점유 관측은 바꾸지 않는다.
-- 더하기만 한다: runs 표와 판 9까지의 트리거는 다시 만들지 않는다(다시 만들면 표 재작성이고 이름 없는 CHECK는 빼거나 넓히지 못한다,
-- 이관 0006 머리의 주석). 올라간 장부의 새 표는 비어 있고 기존 줄은 바뀌지 않는다.
-- 줄은 고치거나 지울 수 없다. 장부는 사람이 넘긴 사실(파드를 바꿨는지와 그 시각, 저장소를 비웠는지)을 확인하지 못한다(D-93과 같다).
-- 값의 검사는 판 7·9와 같은 꼴이다: 정수 칸은 ANY로 받아 트리거가 typeof를 먼저 보고, 값의 검사는 "(조건) IS NOT 1"·"IS NOT 0", 다른
-- 표와의 대조는 "=로 맞는 줄의 NOT EXISTS"로 써서 NULL이 섞이면 막는 쪽으로 간다(까닭은 이관 0007 머리).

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
