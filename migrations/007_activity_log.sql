-- Who did what. user_id is NULL for a change made directly in the database. about_id is whose account or work it concerns.
-- No foreign keys: a log entry must outlive whatever it describes.
CREATE TABLE activity_log (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NULL,
  action VARCHAR(40) NOT NULL,
  about_id INT UNSIGNED NULL,
  document_id INT UNSIGNED NULL,
  file_id INT UNSIGNED NULL,
  details JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY (about_id, id),
  KEY (user_id, id),
  KEY (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TRIGGER activity_log_no_update BEFORE UPDATE ON activity_log
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'The activity log cannot be changed';

CREATE TRIGGER activity_log_no_delete BEFORE DELETE ON activity_log
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'The activity log cannot be changed';

-- Roles are changed by hand in this table, so the database records it. The portal sets @actor_id when it makes the change.
-- A new role also ends the links to teachers or students, which only made sense for the old one.
CREATE TRIGGER users_log_access AFTER UPDATE ON users
FOR EACH ROW
BEGIN
  IF OLD.role <> NEW.role THEN
    INSERT INTO activity_log (user_id, action, about_id, details)
    VALUES (@actor_id, 'account.role', NEW.id, JSON_OBJECT('from', OLD.role, 'to', NEW.role));
    DELETE FROM teacher_students WHERE teacher_id = NEW.id OR student_id = NEW.id;
  END IF;
  IF OLD.status <> NEW.status THEN
    INSERT INTO activity_log (user_id, action, about_id, details)
    VALUES (@actor_id, 'account.status', NEW.id, JSON_OBJECT('from', OLD.status, 'to', NEW.status));
  END IF;
END;
