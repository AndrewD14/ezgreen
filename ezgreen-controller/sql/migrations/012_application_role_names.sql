DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM roles old_role
    JOIN roles new_role ON new_role.code = CASE old_role.code
      WHEN 'developer' THEN 'ADMIN' WHEN 'regular' THEN 'USER' END
    WHERE old_role.deleted_at IS NULL AND new_role.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Cannot rename legacy roles: corresponding ADMIN or USER role already exists';
  END IF;

  UPDATE roles
  SET code = CASE code WHEN 'developer' THEN 'ADMIN' WHEN 'regular' THEN 'USER' END
  WHERE deleted_at IS NULL AND code IN ('developer', 'regular');
END $$;
