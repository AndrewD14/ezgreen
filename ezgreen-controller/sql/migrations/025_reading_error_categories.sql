UPDATE alerts SET category = 'reading_errors'
WHERE category IS NULL AND (
  parser_disconnection_board IS NOT NULL OR parser_inactive_board IS NOT NULL
  OR parser_error_source->>'code' IN ('P006', 'P007', 'P008', 'P009', 'E024', 'E025')
);
