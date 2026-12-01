-- 판 15: 감독이 현관에 낸 출력의 내용 칸과 게시의 PR 번호. 판 11의 낸 효과 표(frontdoor_sent_jobs)는 원 요청 digest만 있어,
-- 승인의 유효(D-219: 카드를 낸 순간의 정지 세대 = 승인 사실의 정지 세대)와 승인의 후보 대조, 후보 내용 조회의 "이 현관에 낸 것만"을
-- 판정할 칸이 없다. 본문에 세대가 들어 있어 나중에 다시 계산할 수 없으므로 낼 때 적는다.
-- 낸 효과 줄은 이 판부터 내용 줄(frontdoor_sent_outputs)과 (게시면) 게시 연결(publications) 줄이 먼저 있어야 들어간다. 장부는 셋을
-- 한 트랜잭션에서 적는다(ledger.ts recordFrontDoorOutput). 게시 연결 없이 낸 게시는 현관의 posted가 확정할 연결이 없어 pending에 남는다.
-- 더하기만 한다: 앞 판의 표·트리거는 다시 만들지 않는다. 올라간 장부의 새 표는 비어 있고, 이 판 전에 적힌 낸 효과 줄에는 내용 줄이 없다
-- (그 카드의 승인은 유효로 읽지 않는다). 줄은 지우거나 고치지 않는다(트리거).

-- 낸 출력마다 한 줄. 키와 동작은 같은 작업의 낸 효과 줄과 같다.
-- - candidate_digest: 답·카드·게시의 후보 digest(진행 표시는 내용이 없어 NULL).
-- - run_id: 게시 후보가 붙는 게시 연결의 실행(실행 없는 게시와 게시가 아닌 출력은 NULL). 낸 효과 줄의 트리거가 게시 연결과 대조한다.
-- - stop_generation·execution_generation: 본문의 두 세대. 넣는 순간 장부의 지금 정지 기록(정지 아님)과 실행 세대와 같아야 한다(트리거).
-- - recorded_at: 적은 시각. 같은 작업의 낸 효과 줄과 같은 값이다(같은 쓰기의 표식).
CREATE TABLE frontdoor_sent_outputs (
  recipient TEXT NOT NULL CHECK (recipient IN ('front-door')),
  job_id TEXT NOT NULL CHECK (length(job_id) = 36 AND job_id NOT GLOB '*[^0-9a-f-]*'),
  action TEXT NOT NULL CHECK (action IN ('reply_candidate', 'approval_card_request', 'publication_candidate', 'progress_update')),
  candidate_digest TEXT CHECK (candidate_digest IS NULL OR (length(candidate_digest) = 64 AND candidate_digest NOT GLOB '*[^0-9a-f]*')),
  run_id TEXT,
  stop_generation INTEGER NOT NULL CHECK (stop_generation BETWEEN 0 AND 9007199254740991),
  execution_generation INTEGER NOT NULL CHECK (execution_generation BETWEEN 1 AND 9007199254740991),
  recorded_at INTEGER NOT NULL CHECK (recorded_at BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (recipient, job_id),
  CHECK ((action = 'progress_update') = (candidate_digest IS NULL)),
  CHECK (action = 'publication_candidate' OR run_id IS NULL)
) STRICT, WITHOUT ROWID;

-- 후보 내용 조회는 digest로 "이 현관에 낸 후보인가"를 묻는다.
CREATE INDEX frontdoor_sent_outputs_candidate ON frontdoor_sent_outputs (recipient, candidate_digest) WHERE candidate_digest IS NOT NULL;

-- 내용 줄은 낸 효과 줄보다 먼저 들어간다: 이미 낸 효과(이 판 전의 줄 포함)에 뒤늦게 세대를 지어 붙이지 못한다.
-- 두 세대는 넣는 순간 장부의 값과 같아야 한다. 정지 중(정지 기록이 없거나 stopped)에는 낼 수 없다. 그래서 카드의 정지 세대는 늘
-- 낸 순간의 지금 세대이고, 그보다 큰 세대의 승인 사실도 카드 세대와의 대조로 닫힌다. 열린 정지 준비 칸(판 14, 지금보다 큰 세대)이
-- 있어도 낼 수 없다: 정지 준비는 새 일을 닫았다는 약속이다(장부 쓰기 모드 start의 stop_preparing과 같은 조건).
CREATE TRIGGER frontdoor_sent_outputs_proven BEFORE INSERT ON frontdoor_sent_outputs
WHEN EXISTS (SELECT 1 FROM frontdoor_sent_jobs s WHERE s.recipient = NEW.recipient AND s.job_id = NEW.job_id)
  OR NOT EXISTS (SELECT 1 FROM stop_state t WHERE t.id = 1 AND t.stopped = 0 AND t.generation = NEW.stop_generation)
  OR NOT EXISTS (SELECT 1 FROM run_epoch e WHERE e.id = 1 AND e.generation = NEW.execution_generation)
  OR EXISTS (SELECT 1 FROM frontdoor_prepared f WHERE f.id = 1 AND f.cleared_at IS NULL AND f.kind = 'stop' AND f.stop_generation > NEW.stop_generation)
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_output_unproven');
END;

-- 같은 (받는 쪽, job_id)는 한 줄이다. INSERT OR REPLACE는 기존 줄을 지우고 넣는데 recursive_triggers가 꺼져 있으면 DELETE 트리거가
-- 돌지 않으므로 INSERT에서 따로 막는다(판 11과 같은 까닭).
CREATE TRIGGER frontdoor_sent_outputs_no_replace BEFORE INSERT ON frontdoor_sent_outputs
WHEN EXISTS (SELECT 1 FROM frontdoor_sent_outputs o WHERE o.recipient = NEW.recipient AND o.job_id = NEW.job_id)
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_output_fixed');
END;

CREATE TRIGGER frontdoor_sent_outputs_fixed BEFORE UPDATE ON frontdoor_sent_outputs
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_output_fixed');
END;

CREATE TRIGGER frontdoor_sent_outputs_permanent BEFORE DELETE ON frontdoor_sent_outputs
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_output_fixed');
END;

-- 이 판부터 낸 효과 줄은 같은 키·동작·적은 시각의 내용 줄이 있어야 들어가고, 게시는 같은 작업 ID·같은 후보 digest·같은 실행의 아직
-- 확정되지 않은 게시 연결 줄도 있어야 한다(확정된 게시에 새로 낸 게시를 붙이지 않는다). run_id는 NULL일 수 있어 IS로 견준다.
-- 원 요청만 적은 낸 효과(판 11의 쓰기)는 더는 들어가지 않는다.
CREATE TRIGGER frontdoor_sent_jobs_detailed BEFORE INSERT ON frontdoor_sent_jobs
WHEN NOT EXISTS (
  SELECT 1 FROM frontdoor_sent_outputs o
  WHERE o.recipient = NEW.recipient AND o.job_id = NEW.job_id AND o.action = NEW.action AND o.recorded_at = NEW.recorded_at
    AND (NEW.action <> 'publication_candidate'
      OR EXISTS (
        SELECT 1 FROM publications p
        WHERE p.front_job_id = NEW.job_id AND p.candidate_digest = o.candidate_digest AND p.run_id IS o.run_id AND p.state <> 'confirmed'
      ))
)
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_output_unproven');
END;

-- 게시됨의 PR 번호(계약: posted는 pr_number를 싣고, 감독이 따로 지속 기록한다). 낸 게시마다 하나이고, 그 게시 연결이 posted로 확정된
-- 뒤에만 들어간다. 번호는 바뀌지 않는다.
CREATE TABLE frontdoor_publication_numbers (
  recipient TEXT NOT NULL CHECK (recipient IN ('front-door')),
  job_id TEXT NOT NULL CHECK (length(job_id) = 36 AND job_id NOT GLOB '*[^0-9a-f-]*'),
  pr_number INTEGER NOT NULL CHECK (pr_number BETWEEN 1 AND 9007199254740991),
  recorded_at INTEGER NOT NULL CHECK (recorded_at BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (recipient, job_id),
  FOREIGN KEY (recipient, job_id) REFERENCES frontdoor_sent_jobs (recipient, job_id)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER frontdoor_publication_numbers_proven BEFORE INSERT ON frontdoor_publication_numbers
WHEN NOT EXISTS (
  SELECT 1 FROM frontdoor_sent_jobs s JOIN publications p ON p.front_job_id = s.job_id
  WHERE s.recipient = NEW.recipient AND s.job_id = NEW.job_id AND s.action = 'publication_candidate' AND p.state = 'confirmed' AND p.outcome = 'posted'
)
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_number_unproven');
END;

CREATE TRIGGER frontdoor_publication_numbers_no_replace BEFORE INSERT ON frontdoor_publication_numbers
WHEN EXISTS (SELECT 1 FROM frontdoor_publication_numbers n WHERE n.recipient = NEW.recipient AND n.job_id = NEW.job_id)
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_number_fixed');
END;

CREATE TRIGGER frontdoor_publication_numbers_fixed BEFORE UPDATE ON frontdoor_publication_numbers
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_number_fixed');
END;

CREATE TRIGGER frontdoor_publication_numbers_permanent BEFORE DELETE ON frontdoor_publication_numbers
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_number_fixed');
END;
