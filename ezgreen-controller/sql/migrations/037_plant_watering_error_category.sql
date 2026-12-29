UPDATE alerts SET category = 'plants'
WHERE category IS NULL AND parser_error_source->>'code' = 'P010';
