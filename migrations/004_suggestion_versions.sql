-- Suggestions shared together are one version, numbered per document. Until now each was shared on its own.
ALTER TABLE suggestions
  ADD COLUMN version INT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN shared_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3);

UPDATE suggestions
JOIN (
  SELECT document_id, id, first_at, ROW_NUMBER() OVER (PARTITION BY document_id ORDER BY first_at, id) AS number
  FROM (
    SELECT s.document_id, s.id, COALESCE(MIN(l.created_at), MIN(d.created_at)) AS first_at
    FROM suggestions s
    JOIN documents d ON d.id = s.document_id
    LEFT JOIN document_steps l ON l.document_id = s.document_id AND CAST(l.step AS CHAR) COLLATE utf8mb4_bin LIKE CONCAT('%"', s.id, '"%') COLLATE utf8mb4_bin
    GROUP BY s.document_id, s.id
  ) AS found
) AS numbered USING (document_id, id)
SET version = number, shared_at = first_at;
