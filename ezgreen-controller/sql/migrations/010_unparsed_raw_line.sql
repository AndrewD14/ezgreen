ALTER TABLE unparsed_messages ADD COLUMN raw_line BYTEA;
UPDATE unparsed_messages SET raw_line = convert_to(line, 'UTF8');
ALTER TABLE unparsed_messages ALTER COLUMN raw_line SET NOT NULL;
