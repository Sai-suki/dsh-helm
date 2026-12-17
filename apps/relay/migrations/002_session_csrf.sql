-- Store the current CSRF token so GET /api/me can return it. The hash remains
-- the authority used for verification; revocation behavior is unchanged.
ALTER TABLE device_sessions ADD COLUMN csrf_token TEXT;
