-- BC533: preserve profiles, balances, transactions and history. The existing
-- trusted payroll bridge, not a browser-supplied CC profile ID, coordinates.
CREATE TABLE fortuna_private.bc_employee_archive_link (
 perfil_id uuid PRIMARY KEY REFERENCES public.perfiles(id),
 bc_usuario_id uuid NOT NULL UNIQUE,
 archivo_id uuid,
 estado text NOT NULL DEFAULT 'VINCULADO' CHECK(estado IN ('VINCULADO','ARCHIVADO','RESTAURANDO')),
 actualizado_en timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE fortuna_private.bc_employee_archive_link ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON fortuna_private.bc_employee_archive_link FROM PUBLIC,anon,authenticated;

CREATE FUNCTION public.cc_bc_employee_archive(p_admin_id uuid,p_perfil_id uuid,p_bc_usuario_id uuid,p_accion text,p_archivo_id uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $f$
DECLARE u public.perfiles%ROWTYPE; v_admin public.perfiles%ROWTYPE; j fortuna_private.bc_employee_archive_link%ROWTYPE;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'Solo el puente seguro puede coordinar empleados.' USING ERRCODE='42501';END IF;
 IF p_bc_usuario_id IS NULL OR p_perfil_id IS NULL OR p_accion IS NULL OR p_accion NOT IN ('VINCULAR','CONSULTAR','ARCHIVAR','RESTAURAR','FINALIZAR_RESTAURACION') THEN
  RAISE EXCEPTION 'Solicitud inválida.' USING ERRCODE='22023';END IF;
 SELECT * INTO v_admin FROM public.perfiles WHERE id=p_admin_id AND es_admin AND estado='activo' FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Administrador no activo.' USING ERRCODE='42501';END IF;
 SELECT * INTO u FROM public.perfiles WHERE id=p_perfil_id AND es_admin IS FALSE AND es_dependiente IS TRUE FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Perfil dependiente no encontrado.' USING ERRCODE='23514';END IF;
 SELECT * INTO j FROM fortuna_private.bc_employee_archive_link WHERE perfil_id=u.id FOR UPDATE;
 IF FOUND AND j.bc_usuario_id IS DISTINCT FROM p_bc_usuario_id THEN RAISE EXCEPTION 'Vínculo incompatible.' USING ERRCODE='23514';END IF;
 IF p_accion='VINCULAR' THEN
  IF u.estado<>'activo' OR (j.perfil_id IS NOT NULL AND j.estado<>'VINCULADO') THEN RAISE EXCEPTION 'La cuenta no está disponible para vincular.' USING ERRCODE='23514';END IF;
  INSERT INTO fortuna_private.bc_employee_archive_link(perfil_id,bc_usuario_id) VALUES(u.id,p_bc_usuario_id) ON CONFLICT(perfil_id) DO NOTHING;
 ELSIF p_accion IN ('CONSULTAR','ARCHIVAR') THEN
  IF coalesce(u.saldo,0)<>0 THEN RAISE EXCEPTION 'La dependienta conserva saldo en CuevaCoin. Liquídalo antes de archivar.' USING ERRCODE='23514';END IF;
  IF EXISTS(SELECT 1 FROM public.solicitudes_retiro WHERE usuario_id=u.id AND estado='pendiente') THEN RAISE EXCEPTION 'Hay retiros pendientes de resolver.' USING ERRCODE='23514';END IF;
  IF p_accion='ARCHIVAR' THEN
   IF p_archivo_id IS NULL OR (j.estado='RESTAURANDO') OR (j.estado='VINCULADO' AND j.archivo_id=p_archivo_id) OR (j.estado='ARCHIVADO' AND j.archivo_id IS DISTINCT FROM p_archivo_id) THEN RAISE EXCEPTION 'Operación de archivo caducada o incompatible.' USING ERRCODE='23514';END IF;
   INSERT INTO fortuna_private.bc_employee_archive_link(perfil_id,bc_usuario_id,estado,archivo_id)
    VALUES(u.id,p_bc_usuario_id,'ARCHIVADO',p_archivo_id) ON CONFLICT(perfil_id) DO UPDATE SET estado='ARCHIVADO',archivo_id=excluded.archivo_id,actualizado_en=now();
   IF u.estado<>'archivado' THEN
    UPDATE public.perfiles SET estado='archivado' WHERE id=u.id;
    INSERT INTO public.auditoria(usuario_id,usuario_nombre,accion) VALUES(v_admin.id,coalesce(v_admin.nombre,v_admin.usuario),'Archivó mediante BattleCruiser: '||u.id::text||'. Historial conservado.');
   END IF;
  END IF;
 ELSIF p_accion='RESTAURAR' THEN
  IF j.perfil_id IS NULL OR j.archivo_id IS DISTINCT FROM p_archivo_id OR j.estado NOT IN ('ARCHIVADO','RESTAURANDO','VINCULADO') THEN RAISE EXCEPTION 'No existe archivo coordinado.' USING ERRCODE='23514';END IF;
  IF j.estado='VINCULADO' THEN
   IF u.estado='inactivo' THEN RETURN jsonb_build_object('ok',true,'perfil_id',u.id,'estado',u.estado,'saldo',u.saldo); END IF;
   RAISE EXCEPTION 'Restauración anterior ya finalizada.' USING ERRCODE='23514';
  END IF;
  UPDATE fortuna_private.bc_employee_archive_link SET estado='RESTAURANDO',actualizado_en=now() WHERE perfil_id=u.id;
  IF u.estado='archivado' THEN
   UPDATE public.perfiles SET estado='inactivo' WHERE id=u.id;
   INSERT INTO public.auditoria(usuario_id,usuario_nombre,accion) VALUES(v_admin.id,coalesce(v_admin.nombre,v_admin.usuario),'Restauró como inactivo mediante BattleCruiser: '||u.id::text);
  ELSIF u.estado<>'inactivo' THEN RAISE EXCEPTION 'Estado de restauración incompatible.' USING ERRCODE='23514';END IF;
 ELSE
  IF j.perfil_id IS NULL OR j.archivo_id IS DISTINCT FROM p_archivo_id OR j.estado NOT IN ('RESTAURANDO','VINCULADO') OR u.estado<>'inactivo' THEN RAISE EXCEPTION 'Restauración no confirmada.' USING ERRCODE='23514';END IF;
  UPDATE fortuna_private.bc_employee_archive_link SET estado='VINCULADO',actualizado_en=now() WHERE perfil_id=u.id;
 END IF;
 RETURN jsonb_build_object('ok',true,'perfil_id',u.id,'estado',(SELECT estado FROM public.perfiles WHERE id=u.id),'saldo',u.saldo);
END $f$;
REVOKE ALL ON FUNCTION public.cc_bc_employee_archive(uuid,uuid,uuid,text,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.cc_bc_employee_archive(uuid,uuid,uuid,text,uuid) TO service_role;

-- Linked profiles must be archived/restored via BattleCruiser. Ordinary
-- CuevaCoin profiles remain manageable locally. Preserve financial claims.
CREATE FUNCTION fortuna_private.cc_archive_profile_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $f$
DECLARE v_state text;
BEGIN
 IF OLD.estado IS NOT DISTINCT FROM NEW.estado THEN RETURN NEW; END IF;
 SELECT estado INTO v_state FROM fortuna_private.bc_employee_archive_link WHERE perfil_id=OLD.id;
 IF v_state IS NOT NULL AND auth.role() IS DISTINCT FROM 'service_role'
  AND (NEW.estado='archivado' OR OLD.estado='archivado' OR v_state='RESTAURANDO') THEN
  RAISE EXCEPTION 'Cuenta vinculada: gestiona su archivo o restauración desde BattleCruiser.' USING ERRCODE='23514';END IF;
 IF NEW.estado='archivado' THEN
  IF OLD.es_admin OR OLD.id=auth.uid() THEN RAISE EXCEPTION 'No se puede archivar la cuenta administradora o propia.' USING ERRCODE='23514';END IF;
  IF coalesce(OLD.saldo,0)<>0 OR EXISTS(SELECT 1 FROM public.solicitudes_retiro WHERE usuario_id=OLD.id AND estado='pendiente') THEN
   RAISE EXCEPTION 'Liquida el saldo y los retiros pendientes antes de archivar.' USING ERRCODE='23514';END IF;
 ELSIF OLD.estado='archivado' AND NEW.estado<>'inactivo' THEN
  RAISE EXCEPTION 'Restaura primero como inactivo.' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $f$;
REVOKE ALL ON FUNCTION fortuna_private.cc_archive_profile_guard() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER cc_bc533_archive_profile_guard BEFORE UPDATE OF estado ON public.perfiles FOR EACH ROW EXECUTE FUNCTION fortuna_private.cc_archive_profile_guard();

CREATE FUNCTION public.cc_archived_actor_allowed() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $f$
 SELECT NOT EXISTS(SELECT 1 FROM public.perfiles WHERE id=auth.uid() AND estado IN ('archivado','inactivo'))
$f$;
REVOKE ALL ON FUNCTION public.cc_archived_actor_allowed() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.cc_archived_actor_allowed() TO authenticated,service_role;
CREATE FUNCTION public.cc_archive_request_guard() RETURNS void
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path TO public,pg_temp AS $f$
BEGIN
 IF current_user='authenticated' THEN
  IF NOT public.cc_archived_actor_allowed() THEN
   RAISE EXCEPTION 'Cuenta inactiva o archivada.' USING ERRCODE='42501';
  END IF;
 END IF;
END $f$;
REVOKE ALL ON FUNCTION public.cc_archive_request_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cc_archive_request_guard() TO anon,authenticated,service_role;
DO $rls$
DECLARE r record;
BEGIN
 FOR r IN SELECT n.nspname,c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE c.relrowsecurity AND c.relkind IN ('r','p') AND (n.nspname IN ('public','fortuna_private') OR (n.nspname='storage' AND c.relname='objects'))
 LOOP EXECUTE format('CREATE POLICY cc533_archived_actor_guard ON %I.%I AS RESTRICTIVE FOR ALL TO authenticated USING ((SELECT public.cc_archived_actor_allowed())) WITH CHECK ((SELECT public.cc_archived_actor_allowed()))',r.nspname,r.relname);END LOOP;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticator') THEN
  IF EXISTS(SELECT 1 FROM pg_db_role_setting s JOIN pg_roles pr ON pr.oid=s.setrole WHERE pr.rolname='authenticator' AND array_to_string(s.setconfig,',') LIKE '%pgrst.db_pre_request=%') THEN
   RAISE EXCEPTION 'Existing PostgREST pre-request hook must be composed, not replaced';END IF;
  EXECUTE 'ALTER ROLE authenticator SET pgrst.db_pre_request = ''public.cc_archive_request_guard''';
  PERFORM pg_notify('pgrst','reload config');
 END IF;
END $rls$;
