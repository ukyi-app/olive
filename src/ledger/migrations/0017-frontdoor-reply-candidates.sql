-- 판 17: 감독이 스스로 만든 답 글 후보의 등록(D-233). 판 15의 낸 출력 표는 후보 digest만 있어, 후보 내용 조회는 같은 digest의
-- 작업자 결과 보고(report_result)의 보관 자리로만 내용을 찾는다. 감독이 만든 답 글은 작업자 보고가 없어 결과 보관소에 파일만 두면
-- 조회가 unavailable이다. 이 표는 그 답 글을 낸 출력 하나에 묶어, 어느 입력의 답인지·보관 자리·기한·누가 왜 만들었는지(생산자와
-- 호출 키)를 적는다. 본문·인용·목적지 칸은 없다(내용은 결과 보관소에만 있다).
-- 장부는 낸 출력의 묶음 쓰기(ledger.ts recordFrontDoorOutput) 한 트랜잭션에서 내용 줄 → 이 표의 줄 → 낸 효과 줄 차례로 적는다.
-- 닫힘 관측 표는 기한이 지난 등록을 장부 시각으로 본 사실을 남긴다. 공유 시계의 하한은 메모리에만 있어, 감독이 다시 떠 시계가 기한
-- 전으로 물러나도 한 번 닫힌 등록이 다시 열리지 않게 하는 근거가 이 줄이다.
-- 더하기만 한다: 앞 판의 표·트리거는 다시 만들지 않는다. 올라간 장부의 새 표는 비어 있다. 줄은 지우거나 고치지 않는다(트리거).

-- 등록마다 한 줄. 키는 같은 낸 출력의 키다.
-- - input_job_id: 이 답 글이 답하는 입력(그 현관 input_submit의 job_id = inputs.request_id).
-- - stored_ref: 결과 보관소의 자리(results/<UUID>). 자리는 출력 job_id에서 유도하므로 등록마다 다르다.
-- - expires_at: 등록 기한. 내용을 줄 수 있는 실제 마지막은 min(이 값, 입력의 지금 원문 만료)이고 정각부터 닫힌다.
-- - producer_kind·dedupe_key: 호출 키. test_reply는 시험 고정 답이고 키가 그 입력 job_id라 (종류, 입력)마다 하나다. tool은 대화 도구
--   (도구 호출마다 하나)이고 키는 도구 호출의 UUID다. 원문에서 온 자유 문자열을 받지 않으려고 꼴을 좁혔다.
-- - recorded_at: 같은 쓰기의 내용 줄과 같은 값이다.
-- UUID 칸은 장부 포트의 문법(소문자 16진 8-4-4-4-12)과 같은 GLOB이다. 하이픈 자리가 다른 36자는 포트로 조회할 수 없다.
-- 함정: SQLite TEXT는 NUL을 보관하지만 length()와 GLOB은 첫 NUL에서 멈춘다. 그래서 instr로 NUL을 따로 막는다.
CREATE TABLE frontdoor_reply_candidates (
  recipient TEXT NOT NULL CHECK (recipient IN ('front-door')),
  job_id TEXT NOT NULL CHECK (length(job_id) = 36 AND job_id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]' AND instr(job_id, char(0)) = 0),
  input_job_id TEXT NOT NULL CHECK (length(input_job_id) = 36 AND input_job_id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]' AND instr(input_job_id, char(0)) = 0),
  candidate_digest TEXT NOT NULL CHECK (length(candidate_digest) = 64 AND candidate_digest NOT GLOB '*[^0-9a-f]*' AND instr(candidate_digest, char(0)) = 0),
  stored_ref TEXT NOT NULL CHECK (length(stored_ref) = 44 AND substr(stored_ref, 1, 8) = 'results/' AND substr(stored_ref, 9) GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]' AND instr(stored_ref, char(0)) = 0),
  expires_at INTEGER NOT NULL CHECK (expires_at BETWEEN 1 AND 9007199254740991),
  producer_kind TEXT NOT NULL CHECK (producer_kind IN ('test_reply', 'tool')),
  dedupe_key TEXT NOT NULL CHECK (length(dedupe_key) = 36 AND dedupe_key GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]' AND instr(dedupe_key, char(0)) = 0),
  recorded_at INTEGER NOT NULL CHECK (recorded_at BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (recipient, job_id),
  UNIQUE (stored_ref),
  UNIQUE (producer_kind, dedupe_key),
  CHECK (expires_at > recorded_at),
  CHECK (producer_kind <> 'test_reply' OR dedupe_key = input_job_id),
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

-- 유일 키 셋(출력 키, 자리, 호출 키) 어느 것이든 이미 쓰였으면 넣지 않는다. INSERT OR REPLACE는 충돌한 기존 줄을 지우고 넣는데
-- recursive_triggers가 꺼져 있으면(SQLite 기본) DELETE 트리거가 돌지 않으므로 INSERT에서 따로 막는다(판 11과 같은 까닭). 출력 키만 보면
-- 다른 출력이 같은 자리·호출 키를 써서 기존 등록을 지울 수 있다. UPDATE OR REPLACE는 아래 _fixed가 먼저 막는다.
CREATE TRIGGER frontdoor_reply_candidates_no_replace BEFORE INSERT ON frontdoor_reply_candidates
WHEN EXISTS (
    SELECT 1 FROM frontdoor_reply_candidates c
    WHERE (c.recipient = NEW.recipient AND c.job_id = NEW.job_id) OR c.stored_ref = NEW.stored_ref
      OR (c.producer_kind = NEW.producer_kind AND c.dedupe_key = NEW.dedupe_key)
  )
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

-- 닫힘 관측. 등록마다 한 줄이고, 그 등록이 장부 시각 closed_at에 min(등록 기한, 입력의 원문 만료)를 지났다고 본 사실이다. 후보 조회가
-- 트랜잭션 안의 장부 시각으로 닫힌 등록을 보면 적는다. 이 줄이 있는 등록은 시계와 상관없이 닫혀 있다.
CREATE TABLE frontdoor_reply_closures (
  recipient TEXT NOT NULL,
  job_id TEXT NOT NULL,
  closed_at INTEGER NOT NULL CHECK (closed_at BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (recipient, job_id),
  FOREIGN KEY (recipient, job_id) REFERENCES frontdoor_reply_candidates (recipient, job_id)
) STRICT, WITHOUT ROWID;

-- 관측 시각이 실제로 그 등록의 닫힘 시각 이후일 때만 들어간다(이른 시각으로 열린 등록을 닫았다고 적지 못한다). 같은 등록은 한 줄이다.
CREATE TRIGGER frontdoor_reply_closures_proven BEFORE INSERT ON frontdoor_reply_closures
WHEN EXISTS (SELECT 1 FROM frontdoor_reply_closures k WHERE k.recipient = NEW.recipient AND k.job_id = NEW.job_id)
  OR NOT EXISTS (
    SELECT 1 FROM frontdoor_reply_candidates c JOIN inputs i ON i.request_id = c.input_job_id
    WHERE c.recipient = NEW.recipient AND c.job_id = NEW.job_id AND MIN(c.expires_at, i.source_expires_at) <= NEW.closed_at
  )
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_reply_closure_unproven');
END;

CREATE TRIGGER frontdoor_reply_closures_fixed BEFORE UPDATE ON frontdoor_reply_closures
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_reply_fixed');
END;

CREATE TRIGGER frontdoor_reply_closures_permanent BEFORE DELETE ON frontdoor_reply_closures
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_reply_fixed');
END;
