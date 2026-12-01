-- 판 12: 현관이 알린 사실 둘(승인 변화 approval_changed, 게시 변화 publication_changed)의 기록. 계약은 두 사실을 대상(확인 카드,
-- 게시)마다 1부터 오르는 순번으로 보내고, 감독은 그 대상에 적용한 것보다 크지 않은 순번을 버린다(v2.md "이벤트").
-- 사실 하나는 받은 효과 한 줄(판 11의 frontdoor_received_jobs)과 같은 (보낸 쪽, job_id)로 한 줄이고, 그 받은 효과를 적용하는
-- 트랜잭션 안에서만 들어간다(받은 줄이 아직 pending일 때. 확정한 뒤에는 새 사실 줄을 붙일 수 없다).
-- disposition은 그 사실을 어디에 적용했는가다. 결과(recorded)는 넷 모두 같고, 적용 여부만 다르다(D-214):
-- - applied: 감독이 낸 대상이고 그 대상에 적용한 가장 큰 순번보다 크다. 대상의 지금 상태는 applied 줄 가운데 가장 큰 순번의 줄이다.
-- - stale: 감독이 낸 대상이지만 순번이 적용한 것보다 크지 않다. 적고 버린다.
-- - unknown_target: 감독이 그 동작으로 낸 적 없는 대상(낸 효과 frontdoor_sent_jobs에 없음). 적고 아무것에도 적용하지 않는다.
-- - candidate_mismatch(게시만): 감독이 낸 게시지만 게시 연결(publications)의 후보 digest와 사실의 후보 digest가 다르다. 적용하지 않는다.
-- disposition은 적는 때의 장부로 정해지고 트리거가 같은 판정을 다시 한다(아래 _proven). 판정이 다르면 그 줄은 들어가지 않는다.
-- 승인의 유효(D-81)는 칸이 아니라 읽기의 판정이다: 그 카드의 지금 상태가 approved이고, 사실의 정지 세대가 장부의 지금 정지 세대와
-- 같고, 지금 정지가 아닐 때만 유효다. 그래서 정지 세대가 바뀌면 지우지 않고도 받아 둔 승인이 무효로 읽힌다.
-- 더하기만 한다: 앞 판의 표·트리거는 다시 만들지 않는다. 올라간 장부의 새 표는 비어 있고 기존 줄은 바뀌지 않는다.
-- 줄은 지우거나 고치지 않는다(트리거). 고칠 수 있으면 적용한 순번이 내려가 늦은 사실이 다시 적용된다.

CREATE TABLE frontdoor_approval_facts (
  sender TEXT NOT NULL CHECK (sender IN ('front-door')),
  job_id TEXT NOT NULL CHECK (length(job_id) = 36 AND job_id NOT GLOB '*[^0-9a-f-]*'),
  card_job_id TEXT NOT NULL CHECK (length(card_job_id) = 36 AND card_job_id NOT GLOB '*[^0-9a-f-]*'),
  seq INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 9007199254740991),
  state TEXT NOT NULL CHECK (state IN ('approved', 'declined', 'expired', 'invalidated')),
  candidate_digest TEXT NOT NULL CHECK (length(candidate_digest) = 64 AND candidate_digest NOT GLOB '*[^0-9a-f]*'),
  -- 본문의 정지 세대(계약 current: 받는 순간 감독의 지금 세대와 같았다).
  stop_generation INTEGER NOT NULL CHECK (stop_generation BETWEEN 0 AND 9007199254740991),
  disposition TEXT NOT NULL CHECK (disposition IN ('applied', 'stale', 'unknown_target')),
  received_at INTEGER NOT NULL CHECK (received_at BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (sender, job_id),
  FOREIGN KEY (sender, job_id) REFERENCES frontdoor_received_jobs (sender, job_id)
) STRICT, WITHOUT ROWID;

-- 대상마다 적용한 순번은 하나다. 지금 상태의 읽기(가장 큰 applied 순번)도 이 색인을 쓴다.
CREATE UNIQUE INDEX frontdoor_approval_facts_applied ON frontdoor_approval_facts (sender, card_job_id, seq) WHERE disposition = 'applied';

CREATE TRIGGER frontdoor_approval_facts_proven BEFORE INSERT ON frontdoor_approval_facts
WHEN NOT EXISTS (
    SELECT 1 FROM frontdoor_received_jobs j
    WHERE j.sender = NEW.sender AND j.job_id = NEW.job_id AND j.action = 'approval_changed' AND j.state = 'pending'
  )
  OR NEW.disposition IS NOT (CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM frontdoor_sent_jobs s WHERE s.recipient = NEW.sender AND s.job_id = NEW.card_job_id AND s.action = 'approval_card_request'
    ) THEN 'unknown_target'
    WHEN NEW.seq > COALESCE((
      SELECT MAX(f.seq) FROM frontdoor_approval_facts f WHERE f.sender = NEW.sender AND f.card_job_id = NEW.card_job_id AND f.disposition = 'applied'
    ), 0) THEN 'applied'
    ELSE 'stale'
  END)
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_fact_unproven');
END;

-- 같은 (보낸 쪽, job_id)는 한 줄이다. INSERT OR REPLACE는 기존 줄을 지우고 넣는데 recursive_triggers가 꺼져 있으면 DELETE 트리거가
-- 돌지 않으므로 INSERT에서 따로 막는다(판 11과 같은 까닭).
CREATE TRIGGER frontdoor_approval_facts_no_replace BEFORE INSERT ON frontdoor_approval_facts
WHEN EXISTS (SELECT 1 FROM frontdoor_approval_facts f WHERE f.sender = NEW.sender AND f.job_id = NEW.job_id)
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_fact_fixed');
END;

CREATE TRIGGER frontdoor_approval_facts_fixed BEFORE UPDATE ON frontdoor_approval_facts
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_fact_fixed');
END;

CREATE TRIGGER frontdoor_approval_facts_permanent BEFORE DELETE ON frontdoor_approval_facts
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_fact_fixed');
END;

CREATE TABLE frontdoor_publication_facts (
  sender TEXT NOT NULL CHECK (sender IN ('front-door')),
  job_id TEXT NOT NULL CHECK (length(job_id) = 36 AND job_id NOT GLOB '*[^0-9a-f-]*'),
  publication_job_id TEXT NOT NULL CHECK (length(publication_job_id) = 36 AND publication_job_id NOT GLOB '*[^0-9a-f-]*'),
  seq INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 9007199254740991),
  state TEXT NOT NULL CHECK (state IN ('posted', 'not_posted', 'closed')),
  candidate_digest TEXT NOT NULL CHECK (length(candidate_digest) = 64 AND candidate_digest NOT GLOB '*[^0-9a-f]*'),
  disposition TEXT NOT NULL CHECK (disposition IN ('applied', 'stale', 'unknown_target', 'candidate_mismatch')),
  received_at INTEGER NOT NULL CHECK (received_at BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (sender, job_id),
  FOREIGN KEY (sender, job_id) REFERENCES frontdoor_received_jobs (sender, job_id)
) STRICT, WITHOUT ROWID;

CREATE UNIQUE INDEX frontdoor_publication_facts_applied ON frontdoor_publication_facts (sender, publication_job_id, seq) WHERE disposition = 'applied';

-- 판정 차례: 낸 적 없는 대상 → 게시 연결의 후보 digest가 다름 → 순번. 게시 연결 줄이 없으면 후보는 대조하지 않는다(낸 효과의 원
-- 요청 digest만 있고 후보 digest는 게시 연결에만 있다).
CREATE TRIGGER frontdoor_publication_facts_proven BEFORE INSERT ON frontdoor_publication_facts
WHEN NOT EXISTS (
    SELECT 1 FROM frontdoor_received_jobs j
    WHERE j.sender = NEW.sender AND j.job_id = NEW.job_id AND j.action = 'publication_changed' AND j.state = 'pending'
  )
  OR NEW.disposition IS NOT (CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM frontdoor_sent_jobs s WHERE s.recipient = NEW.sender AND s.job_id = NEW.publication_job_id AND s.action = 'publication_candidate'
    ) THEN 'unknown_target'
    WHEN EXISTS (SELECT 1 FROM publications p WHERE p.front_job_id = NEW.publication_job_id AND p.candidate_digest IS NOT NEW.candidate_digest)
      THEN 'candidate_mismatch'
    WHEN NEW.seq > COALESCE((
      SELECT MAX(f.seq) FROM frontdoor_publication_facts f
      WHERE f.sender = NEW.sender AND f.publication_job_id = NEW.publication_job_id AND f.disposition = 'applied'
    ), 0) THEN 'applied'
    ELSE 'stale'
  END)
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_fact_unproven');
END;

-- 적용한 posted·not_posted는 사실 줄을 넣는 문장 안에서 아직 확정되지 않은(pending·unknown) 게시 연결을 그 결과로 확정한다.
-- 이미 확정된 게시 연결은 바뀌지 않는다(판 1의 publications_confirmed_final): closed나 뒤의 다른 결과는 사실 표에만 남는다.
CREATE TRIGGER frontdoor_publication_facts_settle AFTER INSERT ON frontdoor_publication_facts
WHEN NEW.disposition = 'applied' AND NEW.state IN ('posted', 'not_posted')
BEGIN
  UPDATE publications SET state = 'confirmed', outcome = NEW.state, updated_at = NEW.received_at
  WHERE front_job_id = NEW.publication_job_id AND state <> 'confirmed';
END;

CREATE TRIGGER frontdoor_publication_facts_no_replace BEFORE INSERT ON frontdoor_publication_facts
WHEN EXISTS (SELECT 1 FROM frontdoor_publication_facts f WHERE f.sender = NEW.sender AND f.job_id = NEW.job_id)
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_fact_fixed');
END;

CREATE TRIGGER frontdoor_publication_facts_fixed BEFORE UPDATE ON frontdoor_publication_facts
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_fact_fixed');
END;

CREATE TRIGGER frontdoor_publication_facts_permanent BEFORE DELETE ON frontdoor_publication_facts
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_fact_fixed');
END;
