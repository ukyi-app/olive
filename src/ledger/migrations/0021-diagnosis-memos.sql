-- 판 21: 진단 메모의 색인(D-10, D-27). 담은 메모마다 한 줄이고, 메모의 글은 결과 폴더의 파일에만 있다(src/supervisor/memos/). 장부의 사본은
-- 바깥 백업에 실리므로, 여기에 글을 두면 원문을 잊거나 30일이 지난 뒤에도 남는다.
-- 더하기만 한다. 올라간 장부의 새 표는 비어 있다.
--
-- - run_id: 메모를 낸 진단 실행. 파일의 이름도 이것이다.
-- - memo_digest, size: 파일의 SHA-256과 바이트 수. 읽는 쪽이 대조한다.
-- - asked_at: 부탁을 받은 때(inputs.received_at). expires_at은 늘 그때부터 30일이다: 메모를 만든 때부터 세면 늦게 끝난 진단이 더 오래 남는다.
-- - kept_at: 담은 때.
-- - closed_at: 지우기로 한 때. 이 칸이 찬 줄은 읽히지 않는다. 파일을 지운 뒤에만 줄을 지우므로, 그 사이에 죽어도 다음 정리가 이어서 지운다.
-- 함정: SQLite의 length()와 GLOB은 첫 NUL에서 멈춘다. 그래서 instr로 NUL을 따로 막는다.
CREATE TABLE diagnosis_memos (
  run_id TEXT PRIMARY KEY REFERENCES runs (run_id),
  memo_digest TEXT NOT NULL CHECK (length(memo_digest) = 64 AND memo_digest NOT GLOB '*[^0-9a-f]*' AND instr(memo_digest, char(0)) = 0),
  size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 16384),
  asked_at INTEGER NOT NULL CHECK (asked_at BETWEEN 1 AND 9007199254740991),
  kept_at INTEGER NOT NULL CHECK (kept_at BETWEEN 1 AND 9007199254740991),
  expires_at INTEGER NOT NULL CHECK (expires_at BETWEEN 1 AND 9007199254740991),
  closed_at INTEGER CHECK (closed_at IS NULL OR closed_at BETWEEN 1 AND 9007199254740991),
  CHECK (expires_at = asked_at + 2592000000),
  CHECK (kept_at < expires_at)
) STRICT, WITHOUT ROWID;

CREATE INDEX diagnosis_memos_expiry ON diagnosis_memos (expires_at);

-- 줄은 결과가 확정된 진단의 열린 줄로만 태어난다. 취소했거나 잊은 부탁의 줄은 태어나지 못한다: 잊은 뒤에 늦게 온 결과가 메모를 되살리지 못하게.
-- 같은 세션의 다른 말을 잊었는지는 코드가 같은 트랜잭션에서 본다(ledger.ts recordMemo). 이미 있는 줄을 함께 보는 것은 INSERT OR REPLACE가 지우는
-- 줄에는 DELETE 트리거가 돌지 않기 때문이다(recursive_triggers 꺼짐).
CREATE TRIGGER diagnosis_memos_born_open BEFORE INSERT ON diagnosis_memos
WHEN NEW.closed_at IS NOT NULL
  OR EXISTS (SELECT 1 FROM diagnosis_memos m WHERE m.run_id = NEW.run_id)
  OR NOT EXISTS (
    SELECT 1 FROM runs r JOIN inputs i ON i.request_id = r.input_request_id
    WHERE r.run_id = NEW.run_id AND r.kind = 'worker' AND r.role = 'diagnosis' AND r.result_digest IS NOT NULL
      AND r.state IN ('ready_result', 'cleanup_pending', 'finalized')
      AND i.received_at = NEW.asked_at AND i.cancelled_at IS NULL AND i.source_forgotten = 0
  )
BEGIN
  SELECT RAISE(ABORT, 'diagnosis_memo_unproven');
END;

-- 바뀌는 것은 닫힘 하나이고 한 번뿐이다. 다시 쓰거나 읽어도 기한이 늘지 않는다.
CREATE TRIGGER diagnosis_memos_fixed BEFORE UPDATE ON diagnosis_memos
WHEN OLD.closed_at IS NOT NULL OR NEW.closed_at IS NULL
  OR NEW.run_id IS NOT OLD.run_id OR NEW.memo_digest IS NOT OLD.memo_digest OR NEW.size IS NOT OLD.size
  OR NEW.asked_at IS NOT OLD.asked_at OR NEW.kept_at IS NOT OLD.kept_at OR NEW.expires_at IS NOT OLD.expires_at
BEGIN
  SELECT RAISE(ABORT, 'diagnosis_memo_fixed');
END;

CREATE TRIGGER diagnosis_memos_close_first BEFORE DELETE ON diagnosis_memos
WHEN OLD.closed_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'diagnosis_memo_fixed');
END;
