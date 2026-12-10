-- F-03: CC may only reactivate after BC has acknowledged the exact restore.
ALTER TABLE fortuna_private.bc_employee_archive_link ADD COLUMN bc_restore_confirmed boolean NOT NULL DEFAULT true;
UPDATE fortuna_private.bc_employee_archive_link SET bc_restore_confirmed=false WHERE archivo_id IS NOT NULL;
CREATE FUNCTION fortuna_private.cc_block_f_reset_restore_ack() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog,pg_temp AS $f$
BEGIN
 IF NEW.estado='ARCHIVADO' THEN NEW.bc_restore_confirmed:=false; END IF;
 RETURN NEW;
END $f$;
REVOKE ALL ON FUNCTION fortuna_private.cc_block_f_reset_restore_ack() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER cc_block_f_reset_restore_ack BEFORE INSERT OR UPDATE OF archivo_id,estado
 ON fortuna_private.bc_employee_archive_link FOR EACH ROW EXECUTE FUNCTION fortuna_private.cc_block_f_reset_restore_ack();
CREATE FUNCTION fortuna_private.cc_block_f_activation_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog,pg_temp AS $f$
BEGIN
 IF NEW.estado='activo' AND OLD.estado IS DISTINCT FROM NEW.estado AND EXISTS (
  SELECT 1 FROM fortuna_private.bc_employee_archive_link l WHERE l.perfil_id=NEW.id
    AND (l.estado<>'VINCULADO' OR NOT l.bc_restore_confirmed)
 ) THEN RAISE EXCEPTION 'BattleCruiser aún no confirmó la restauración; sincroniza antes de activar.' USING ERRCODE='23514';END IF;
 RETURN NEW;
END $f$;
REVOKE ALL ON FUNCTION fortuna_private.cc_block_f_activation_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER cc_block_f_activation_guard BEFORE UPDATE OF estado ON public.perfiles
 FOR EACH ROW EXECUTE FUNCTION fortuna_private.cc_block_f_activation_guard();
CREATE FUNCTION public.cc_block_f_confirm_bc_restore(p_perfil_id uuid,p_bc_usuario_id uuid,p_archivo_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog,pg_temp AS $f$
DECLARE u public.perfiles%ROWTYPE; j fortuna_private.bc_employee_archive_link%ROWTYPE;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'Solo el puente seguro.' USING ERRCODE='42501';END IF;
 SELECT * INTO u FROM public.perfiles WHERE id=p_perfil_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Perfil no encontrado.' USING ERRCODE='23514';END IF;
 SELECT * INTO j FROM fortuna_private.bc_employee_archive_link WHERE perfil_id=p_perfil_id FOR UPDATE;
 IF NOT FOUND OR p_archivo_id IS NULL OR j.archivo_id IS DISTINCT FROM p_archivo_id OR j.bc_usuario_id IS DISTINCT FROM p_bc_usuario_id OR j.estado<>'VINCULADO' THEN
  RAISE EXCEPTION 'Confirmación de restauración incompatible.' USING ERRCODE='23514';END IF;
 IF NOT j.bc_restore_confirmed THEN
  IF u.estado<>'inactivo' THEN RAISE EXCEPTION 'Perfil no restaurado como inactivo.' USING ERRCODE='23514';END IF;
  UPDATE fortuna_private.bc_employee_archive_link SET bc_restore_confirmed=true WHERE perfil_id=p_perfil_id;
 END IF;
 RETURN jsonb_build_object('ok',true,'perfil_id',p_perfil_id,'archivo_id',p_archivo_id,'estado',u.estado,'bc_restore_confirmed',true);
END $f$;
REVOKE ALL ON FUNCTION public.cc_block_f_confirm_bc_restore(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.cc_block_f_confirm_bc_restore(uuid,uuid,uuid) TO service_role;

-- Existing restrictive RLS and REST hook reuse this session fence. Old
-- access/refresh tokens cannot regain application access after activation.
CREATE TABLE fortuna_private.cc_archive_session_fence (perfil_id uuid PRIMARY KEY,fresh_after timestamptz NOT NULL);
ALTER TABLE fortuna_private.cc_archive_session_fence ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON fortuna_private.cc_archive_session_fence FROM PUBLIC,anon,authenticated,service_role;
INSERT INTO fortuna_private.cc_archive_session_fence(perfil_id,fresh_after)
 SELECT id,clock_timestamp() FROM public.perfiles WHERE estado IN ('archivado','inactivo');
CREATE FUNCTION fortuna_private.cc_block_f_session_fence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog,pg_temp AS $f$
BEGIN
 IF (OLD.estado IN ('archivado','inactivo')) IS DISTINCT FROM (NEW.estado IN ('archivado','inactivo')) THEN
  INSERT INTO fortuna_private.cc_archive_session_fence(perfil_id,fresh_after) VALUES(NEW.id,clock_timestamp())
   ON CONFLICT(perfil_id) DO UPDATE SET fresh_after=excluded.fresh_after;
 END IF;
 RETURN NEW;
END $f$;
REVOKE ALL ON FUNCTION fortuna_private.cc_block_f_session_fence() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER cc_block_f_session_fence AFTER UPDATE OF estado ON public.perfiles
 FOR EACH ROW EXECUTE FUNCTION fortuna_private.cc_block_f_session_fence();
CREATE OR REPLACE FUNCTION public.cc_archived_actor_allowed() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog,pg_temp AS $f$
 SELECT NOT EXISTS(SELECT 1 FROM public.perfiles WHERE id=auth.uid() AND estado IN ('archivado','inactivo'))
 AND NOT EXISTS (
  SELECT 1 FROM fortuna_private.cc_archive_session_fence f WHERE f.perfil_id=auth.uid()
  AND NOT EXISTS (
   SELECT 1 FROM auth.sessions s WHERE s.user_id=f.perfil_id AND s.id::text=auth.jwt()->>'session_id'
    AND s.created_at>f.fresh_after AND (s.not_after IS NULL OR s.not_after>now())
  )
 )
$f$;
NOTIFY pgrst,'reload schema';
