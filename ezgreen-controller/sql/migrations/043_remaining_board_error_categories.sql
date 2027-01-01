UPDATE alerts
SET category = CASE parser_error_source->>'code'
  WHEN 'P010' THEN 'plants'
  WHEN 'E022' THEN 'temperature'
  WHEN 'E023' THEN 'temperature'
  WHEN 'W001' THEN 'windows'
  ELSE 'reading_errors'
END
WHERE category IS NULL AND parser_error_source IS NOT NULL;
