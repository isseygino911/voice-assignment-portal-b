-- How each suggestion ended. `summary` is what its card showed at that moment.
ALTER TABLE suggestions
  ADD COLUMN accepted BOOL NULL,
  ADD COLUMN resolved_by INT UNSIGNED NULL,
  ADD COLUMN resolved_at DATETIME(3) NULL,
  ADD COLUMN summary JSON NULL,
  ADD FOREIGN KEY (resolved_by) REFERENCES users (id);
