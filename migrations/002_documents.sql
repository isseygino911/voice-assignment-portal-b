-- `content` is the document at `version`. document_steps is the full, ordered edit log behind it.
CREATE TABLE documents (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  title VARCHAR(200) NOT NULL,
  version INT UNSIGNED NOT NULL DEFAULT 0,
  content JSON NOT NULL,
  created_by INT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  FOREIGN KEY (created_by) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE document_steps (
  document_id INT UNSIGNED NOT NULL,
  version INT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  client_id VARCHAR(64) NOT NULL,
  step JSON NOT NULL,
  action JSON NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (document_id, version),
  FOREIGN KEY (document_id) REFERENCES documents (id),
  FOREIGN KEY (user_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Saved copies that old versions are rebuilt from. Rows with a name are the user's named versions.
CREATE TABLE document_versions (
  document_id INT UNSIGNED NOT NULL,
  version INT UNSIGNED NOT NULL,
  content JSON NOT NULL,
  name VARCHAR(100) NULL,
  PRIMARY KEY (document_id, version),
  FOREIGN KEY (document_id) REFERENCES documents (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Who made each suggestion, recorded when the server first sees it.
CREATE TABLE suggestions (
  document_id INT UNSIGNED NOT NULL,
  id VARCHAR(40) NOT NULL,
  author_id INT UNSIGNED NOT NULL,
  PRIMARY KEY (document_id, id),
  FOREIGN KEY (document_id) REFERENCES documents (id),
  FOREIGN KEY (author_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
