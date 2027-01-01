UPDATE alerts SET category = 'reading_errors'
WHERE category IS NULL AND parser_error_source->>'code' = 'E026';
