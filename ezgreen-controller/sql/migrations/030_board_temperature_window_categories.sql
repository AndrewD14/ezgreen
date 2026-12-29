UPDATE alerts SET category = CASE
  WHEN parser_error_source->>'code' IN ('E022', 'E023') THEN 'temperature'
  WHEN parser_error_source->>'code' = 'W001' THEN 'windows'
END
WHERE category IS NULL AND parser_error_source->>'code' IN ('E022', 'E023', 'W001');
