-- 판 17: 감독이 스스로 만든 답 글 후보의 등록(D-233). 판 15의 낸 출력 표는 후보 digest만 있어, 후보 내용 조회는 같은 digest의
-- 작업자 결과 보고(report_result)의 보관 자리로만 내용을 찾는다. 감독이 만든 답 글은 작업자 보고가 없어 결과 보관소에 파일만 두면
-- 조회가 unavailable이다. 이 표는 그 답 글을 낸 출력 하나에 묶어, 어느 입력의 답인지·보관 자리·기한·누가 왜 만들었는지(생산자와
-- 호출 키)를 적는다. 본문·인용·목적지 칸은 없다(내용은 결과 보관소에만 있다).
-- 장부는 낸 출력의 묶음 쓰기(ledger.ts recordFrontDoorOutput) 한 트랜잭션에서 내용 줄 → 이 표의 줄 → 낸 효과 줄 차례로 적는다.
-- 더하기만 한다: 앞 판의 표·트리거는 다시 만들지 않는다. 올라간 장부의 새 표는 비어 있다. 줄은 지우거나 고치지 않는다(트리거).

-- 등록마다 한 줄. 키는 같은 낸 출력의 키다.
-- - input_job_id: 이 답 글이 답하는 입력(그 현관 input_submit의 job_id = inputs.request_id).
-- - stored_ref: 결과 보관소의 자리(results/<UUID>). 자리는 출력 job_id에서 유도하므로 등록마다 다르다.
-- - expires_at: 등록 기한. 내용을 줄 수 있는 실제 마지막은 min(이 값, 입력의 지금 원문 만료)이고 정각부터 닫힌다.
-- - producer_kind·dedupe_key: 호출 키. test_reply는 시험 고정 답(입력마다 하나), tool은 대화 도구(도구 호출마다 하나)이고 키는 UUID다.
--   원문에서 온 자유 문자열을 받지 않으려고 꼴을 좁혔다.
-- - recorded_at: 같은 쓰기의 내용 줄과 같은 값이다.
-- 함정: SQLite TEXT는 NUL을 보관하지만 length()와 GLOB은 첫 NUL에서 멈춘다. 그래서 instr로 NUL을 따로 막는다.
CREATE TABLE frontdoor_reply_candidates (
  recipient TEXT NOT NULL CHECK (recipient IN ('front-door')),
  job_id TEXT NOT NULL CHECK (length(job_id) = 36 AND job_id NOT GLOB '*[^0-9a-f-]*' AND instr(job_id, char(0)) = 0),
  input_job_id TEXT NOT NULL CHECK (length(input_job_id) = 36 AND input_job_id NOT GLOB '*[^0-9a-f-]*' AND instr(input_job_id, char(0)) = 0),
  candidate_digest TEXT NOT NULL CHECK (length(candidate_digest) = 64 AND candidate_digest NOT GLOB '*[^0-9a-f]*' AND instr(candidate_digest, char(0)) = 0),
  stored_ref TEXT NOT NULL CHECK (length(stored_ref) = 44 AND substr(stored_ref, 1, 8) = 'results/' AND substr(stored_ref, 9) NOT GLOB '*[^0-9a-f-]*' AND instr(stored_ref, char(0)) = 0),
  expires_at INTEGER NOT NULL CHECK (expires_at BETWEEN 1 AND 9007199254740991),
  producer_kind TEXT NOT NULL CHECK (producer_kind IN ('test_reply', 'tool')),
  dedupe_key TEXT NOT NULL CHECK (length(dedupe_key) = 36 AND dedupe_key NOT GLOB '*[^0-9a-f-]*' AND instr(dedupe_key, char(0)) = 0),
  recorded_at INTEGER NOT NULL CHECK (recorded_at BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (recipient, job_id),
  UNIQUE (stored_ref),
  UNIQUE (producer_kind, dedupe_key),
  CHECK (expires_at > recorded_at),
  FOREIGN KEY (recipient, job_id) REFERENCES frontdoor_sent_outputs (recipient, job_id),
  FOREIGN KEY (input_job_id) REFERENCES inputs (request_id)
) STRICT, WITHOUT ROWID;

-- 후보 내용 조회는 (받는 쪽, digest)로 자체 등록을 찾는다.
CREATE INDEX frontdoor_reply_candidates_digest ON frontdoor_reply_candidates (recipient, candidate_digest);

-- 등록은 같은 쓰기의 답 글 내용 줄(같은 키·같은 후보 digest·같은 적은 시각)이 있고 그 낸 효과 줄은 아직 없을 때만 들어간다: 이미 낸
-- 출력(작업자 후보 포함)에 뒤늦게 자체 등록을 붙여 다른 갈래로 읽히게 하지 못한다.
-- 입력은 같은 현관이 queued로 확정했고, 취소·잊음이 없고, 원문 만료가 적은 시각보다 뒤여야 한다. 등록 기한은 그 원문 만료를 넘지 않는다.
CREATE TRIGGER frontdoor_reply_candidates_proven BEFORE INSERT ON frontdoor_reply_candidates
WHEN NOT EXISTS (
    SELECT 1 FROM frontdoor_sent_outputs o
    WHERE o.recipient = NEW.recipient AND o.job_id = NEW.job_id AND o.action = 'reply_candidate'
      AND o.candidate_digest = NEW.candidate_digest AND o.recorded_at = NEW.recorded_at
  )
  OR EXISTS (SELECT 1 FROM frontdoor_sent_jobs s WHERE s.recipient = NEW.recipient AND s.job_id = NEW.job_id)
  OR NOT EXISTS (
    SELECT 1 FROM frontdoor_received_jobs r JOIN inputs i ON i.request_id = r.job_id
    WHERE r.sender = NEW.recipient AND r.job_id = NEW.input_job_id AND r.action = 'input_submit' AND r.state = 'confirmed' AND r.outcome = 'queued'
      AND i.cancelled_at IS NULL AND i.source_forgotten = 0 AND i.source_expires_at > NEW.recorded_at AND NEW.expires_at <= i.source_expires_at
  )
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_reply_unproven');
END;

-- 같은 키는 한 줄이다. INSERT OR REPLACE는 기존 줄을 지우고 넣는데 recursive_triggers가 꺼져 있으면 DELETE 트리거가 돌지 않으므로
-- INSERT에서 따로 막는다(판 11과 같은 까닭). 같은 호출 키·같은 자리도 UNIQUE가 막는다.
CREATE TRIGGER frontdoor_reply_candidates_no_replace BEFORE INSERT ON frontdoor_reply_candidates
WHEN EXISTS (SELECT 1 FROM frontdoor_reply_candidates c WHERE c.recipient = NEW.recipient AND c.job_id = NEW.job_id)
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_reply_fixed');
END;

CREATE TRIGGER frontdoor_reply_candidates_fixed BEFORE UPDATE ON frontdoor_reply_candidates
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_reply_fixed');
END;

CREATE TRIGGER frontdoor_reply_candidates_permanent BEFORE DELETE ON frontdoor_reply_candidates
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_reply_fixed');
END;
