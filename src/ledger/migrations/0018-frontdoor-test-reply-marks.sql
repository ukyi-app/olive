-- 판 18: 시험 클러스터 고정 답 도구의 대기 표식(D-233). 시험 허용(OLIVE_TEST_REPLY=on)인 감독이 실제 현관에서 새로 queued로 확정한
-- admin 입력 하나마다, 그 입력을 적용한 트랜잭션(ledger.ts applyFrontDoorInput)에서 한 줄을 함께 적는다. 수신 처리는 답 글을 기다리지
-- 않고 바로 답하므로, 재시작해도 "이 입력에 고정 답을 낼 것"을 잃지 않게 하는 근거가 이 줄이다. 처리 루프(frontdoor/test-reply.ts)가
-- 이 줄로 답 글 내부 연산(frontdoor/reply-candidates.ts)을 부른다.
-- 줄은 그때의 두 세대와 한 번 배정한 출력 job_id를 고정한다: 중단 뒤 다시 낼 때 새 job_id를 뽑지 않고, 세대가 바뀌면(정지·풀기) 내지 않는다.
-- 본문·문구·목적지 칸은 없다(문구는 코드의 상수 하나다).
-- 더하기만 한다: 앞 판의 표·트리거는 다시 만들지 않는다. 올라간 장부의 새 표는 비어 있다(허용 전에 받은 입력은 대상이 아니다).
-- 줄은 지우거나 고치지 않는다(트리거). 허용을 끈 감독은 이 표를 읽지 않을 뿐이다: 입력 원문 만료 전에 같은 세대로 다시 켜면 그 감독이
-- 남은 열린 표식을 이어 낸다(끈 구간을 가르는 칸이 없다).
--
-- - sender: 입력을 보낸 현관. input_job_id: 그 input_submit의 job_id(= inputs.request_id). 입력마다 한 줄이다.
-- - stop_generation·execution_generation: 입력을 적용한 순간 장부의 지금 정지 세대·실행 세대.
-- - producer_kind·dedupe_key: 답 글 등록(판 17)의 호출 키. 시험 고정 답이라 종류는 test_reply 하나이고 키는 입력 job_id다.
-- - reply_job_id: 한 번 배정한 답 글 출력의 job_id. 판 17 등록·낸 출력의 키가 된다.
-- - marked_at: 같은 트랜잭션의 입력 줄·받은 효과 줄의 시각과 같다.
-- 함정: SQLite TEXT는 NUL을 보관하지만 length()와 GLOB은 첫 NUL에서 멈춘다. 그래서 instr로 NUL을 따로 막는다.
CREATE TABLE frontdoor_test_reply_marks (
  sender TEXT NOT NULL CHECK (sender IN ('front-door')),
  input_job_id TEXT NOT NULL CHECK (length(input_job_id) = 36 AND input_job_id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]' AND instr(input_job_id, char(0)) = 0),
  stop_generation INTEGER NOT NULL CHECK (stop_generation BETWEEN 0 AND 9007199254740991),
  execution_generation INTEGER NOT NULL CHECK (execution_generation BETWEEN 1 AND 9007199254740991),
  producer_kind TEXT NOT NULL CHECK (producer_kind IN ('test_reply')),
  dedupe_key TEXT NOT NULL,
  reply_job_id TEXT NOT NULL CHECK (length(reply_job_id) = 36 AND reply_job_id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]' AND instr(reply_job_id, char(0)) = 0),
  marked_at INTEGER NOT NULL CHECK (marked_at BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (input_job_id),
  UNIQUE (reply_job_id),
  CHECK (dedupe_key = input_job_id),
  CHECK (reply_job_id <> input_job_id),
  FOREIGN KEY (sender, input_job_id) REFERENCES frontdoor_received_jobs (sender, job_id),
  FOREIGN KEY (input_job_id) REFERENCES inputs (request_id)
) STRICT, WITHOUT ROWID;

-- 표식은 지금 가장 최근에 넣은 입력(inputs.seq 최대)에만 붙는다: 그 현관의 input_submit이 queued로 확정됐고, 받은 효과 줄과 입력 줄이
-- 이 표식과 같은 시각에 처음 적혔고, 출처가 admin이고 취소되지 않았다. 세대는 장부의 지금 값이어야 하고, 출력 job_id는 아직 어떤 낸
-- 효과에도 쓰이지 않았어야 한다. 코드(ledger.ts applyFrontDoorInput)는 입력 줄을 넣은 바로 그 트랜잭션에서 표식을 적으므로 이 조건을
-- 늘 만족한다(같은 밀리초의 여러 입력도 각자 자기 차례에 최대다). 그래서 뒤에 다른 입력이 들어온 과거 입력에는 원 SQL로도 붙지 않는다.
-- 함정: "같은 쓰기"를 증명하지는 못한다. 가장 최근 입력이 같은 시각에 다른 길(일반 접수 뒤의 현관 확정, 허용 꺼짐 때의 접수)로
-- 들어왔다면, 그 뒤 다른 입력이 오기 전까지는 원 SQL 표식을 받는다. 코드는 표식을 그 입력 줄을 넣은 트랜잭션에서만 적어 이 길을 쓰지 않는다.
CREATE TRIGGER frontdoor_test_reply_marks_proven BEFORE INSERT ON frontdoor_test_reply_marks
WHEN NOT EXISTS (
    SELECT 1 FROM frontdoor_received_jobs r JOIN inputs i ON i.request_id = r.job_id
    WHERE r.sender = NEW.sender AND r.job_id = NEW.input_job_id AND r.action = 'input_submit' AND r.state = 'confirmed' AND r.outcome = 'queued'
      AND r.received_at = NEW.marked_at AND r.updated_at = NEW.marked_at AND i.received_at = NEW.marked_at
      AND i.source = 'admin' AND i.cancelled_at IS NULL AND i.seq = (SELECT MAX(seq) FROM inputs)
  )
  OR NOT EXISTS (SELECT 1 FROM stop_state s WHERE s.id = 1 AND s.generation = NEW.stop_generation)
  OR NOT EXISTS (SELECT 1 FROM run_epoch e WHERE e.id = 1 AND e.generation = NEW.execution_generation)
  OR EXISTS (SELECT 1 FROM frontdoor_sent_jobs s WHERE s.job_id = NEW.reply_job_id)
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_test_reply_unproven');
END;

-- 유일 키 둘(입력, 출력 job_id) 어느 것이든 이미 쓰였으면 넣지 않는다. INSERT OR REPLACE는 충돌한 기존 줄을 지우고 넣는데
-- recursive_triggers가 꺼져 있으면(SQLite 기본) DELETE 트리거가 돌지 않으므로 INSERT에서 따로 막는다(판 17과 같은 까닭).
CREATE TRIGGER frontdoor_test_reply_marks_no_replace BEFORE INSERT ON frontdoor_test_reply_marks
WHEN EXISTS (SELECT 1 FROM frontdoor_test_reply_marks m WHERE m.input_job_id = NEW.input_job_id OR m.reply_job_id = NEW.reply_job_id)
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_test_reply_fixed');
END;

CREATE TRIGGER frontdoor_test_reply_marks_fixed BEFORE UPDATE ON frontdoor_test_reply_marks
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_test_reply_fixed');
END;

CREATE TRIGGER frontdoor_test_reply_marks_permanent BEFORE DELETE ON frontdoor_test_reply_marks
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_test_reply_fixed');
END;
