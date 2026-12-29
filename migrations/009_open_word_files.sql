-- The document a Word file was opened as, and what of the file that document does not show: [{ what, count }].
ALTER TABLE files
  ADD COLUMN document_id INT UNSIGNED NULL,
  ADD COLUMN left_out JSON NULL,
  ADD FOREIGN KEY (document_id) REFERENCES documents (id);
