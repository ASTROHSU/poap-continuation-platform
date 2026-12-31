-- One owner transaction can now create several events (contract V5 `createEvents`), so several
-- issuance rows may share a transaction hash. SQLite cannot drop a UNIQUE column constraint in
-- place; nothing references this table, so rebuild it with the same rows.
CREATE TABLE live_event_issuances_rebuilt (
  event_id TEXT PRIMARY KEY REFERENCES live_events(event_id),
  transaction_hash TEXT NOT NULL,
  block_number INTEGER NOT NULL CHECK (block_number >= 0),
  claim_code_ciphertext TEXT NOT NULL,
  claim_code_iv TEXT NOT NULL,
  access_code_hash TEXT NOT NULL CHECK (length(access_code_hash) = 64),
  verified_by_address TEXT NOT NULL,
  verified_at TEXT NOT NULL
) WITHOUT ROWID;
INSERT INTO live_event_issuances_rebuilt
  (event_id, transaction_hash, block_number, claim_code_ciphertext, claim_code_iv,
   access_code_hash, verified_by_address, verified_at)
SELECT event_id, transaction_hash, block_number, claim_code_ciphertext, claim_code_iv,
  access_code_hash, verified_by_address, verified_at
FROM live_event_issuances;
DROP TABLE live_event_issuances;
ALTER TABLE live_event_issuances_rebuilt RENAME TO live_event_issuances;
