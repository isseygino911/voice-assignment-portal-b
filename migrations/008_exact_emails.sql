-- The default collation ignores accents, so "boss@schóol.org" found the account of "boss@school.org".
ALTER TABLE users MODIFY email VARCHAR(254) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL;
