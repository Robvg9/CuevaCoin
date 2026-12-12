-- Only used by the disposable native PostgreSQL integration suite.
ALTER TABLE public.perfiles ADD COLUMN IF NOT EXISTS es_dependiente boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS saldo numeric NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS nombre text, ADD COLUMN IF NOT EXISTS usuario text;
CREATE TABLE public.solicitudes_retiro(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),usuario_id uuid,estado text,cantidad numeric NOT NULL DEFAULT 0);
CREATE TABLE public.auditoria(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),usuario_id uuid,usuario_nombre text,accion text);
CREATE ROLE authenticator NOLOGIN;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('request.jwt.claim.role',true),'')$$;
ALTER TABLE public.perfiles ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.perfiles TO authenticated;
CREATE POLICY bc533_test_profile_self ON public.perfiles FOR SELECT TO authenticated USING(id=auth.uid());

CREATE TABLE IF NOT EXISTS auth.sessions(id uuid PRIMARY KEY,user_id uuid NOT NULL,created_at timestamptz,not_after timestamptz);
DO $f$ BEGIN IF to_regprocedure('auth.jwt()') IS NULL THEN EXECUTE $q$CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$SELECT coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$$q$;END IF;END $f$;
