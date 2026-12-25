-- Disposable PostgreSQL only: minimal production-compatible payroll tables.
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
CREATE SCHEMA auth;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('request.jwt.claim.role',true),'')$$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
CREATE TABLE public.perfiles(id uuid PRIMARY KEY,es_admin boolean NOT NULL,es_dependiente boolean NOT NULL,estado text NOT NULL,saldo numeric(14,2) NOT NULL,nombre text,usuario text);
CREATE TABLE public.transacciones(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),usuario_id uuid REFERENCES public.perfiles(id),admin_id uuid REFERENCES public.perfiles(id),tipo text,cantidad numeric,saldo_antes numeric,saldo_despues numeric,motivo text);
CREATE TABLE public.notificaciones(usuario_id uuid,mensaje text,leida boolean,tipo_evento text);
CREATE TABLE public.auditoria(usuario_id uuid,usuario_nombre text,accion text);
CREATE TABLE public.admin_ajustes_saldo_idempotencia(
  idempotency_key uuid PRIMARY KEY,
  admin_id uuid NOT NULL REFERENCES public.perfiles(id),
  usuario_id uuid NOT NULL REFERENCES public.perfiles(id),
  tipo text NOT NULL CHECK (tipo = ANY (ARRAY['deposito'::text, 'retiro'::text])),
  cantidad numeric NOT NULL CHECK (cantidad > 0),
  motivo text NOT NULL,
  saldo_antes numeric,
  saldo_despues numeric,
  transaccion_id uuid,
  mensaje text,
  completada boolean NOT NULL DEFAULT false,
  creado_en timestamptz NOT NULL DEFAULT now()
);
