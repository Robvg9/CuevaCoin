BEGIN;
DO $test$
DECLARE adm uuid:=gen_random_uuid();worker uuid:=gen_random_uuid();other uuid:=gen_random_uuid();
 bc uuid:=gen_random_uuid(); job uuid:=gen_random_uuid(); job2 uuid:=gen_random_uuid(); job3 uuid:=gen_random_uuid(); denied boolean; r jsonb;
BEGIN
 INSERT INTO public.perfiles(id,es_admin,es_dependiente,estado,saldo,nombre,usuario) VALUES
 (adm,true,false,'activo',0,'QA owner','qaowner'),
 (worker,false,true,'activo',0,'QA employee','qaworker'),
 (other,false,true,'activo',50,'QA balance','qaother');
 PERFORM set_config('request.jwt.claim.role','service_role',true);
 denied:=false;BEGIN PERFORM public.cc_bc_employee_archive(adm,other,gen_random_uuid(),'CONSULTAR',NULL);EXCEPTION WHEN check_violation THEN denied:=true;END;
 IF NOT denied OR (SELECT saldo FROM public.perfiles WHERE id=other)<>50 THEN RAISE EXCEPTION 'Nonzero balance archive not blocked';END IF;
 PERFORM public.cc_bc_employee_archive(adm,worker,bc,'VINCULAR',NULL);
 PERFORM set_config('request.jwt.claim.role','authenticated',true);
 PERFORM set_config('request.jwt.claim.sub',adm::text,true);
 denied:=false;BEGIN UPDATE public.perfiles SET estado='archivado' WHERE id=worker;EXCEPTION WHEN check_violation THEN denied:=true;END;
 IF NOT denied THEN RAISE EXCEPTION 'Direct linked archive bypass';END IF;
 denied:=false;BEGIN PERFORM public.cc_bc_employee_archive(adm,worker,bc,'ARCHIVAR',job);EXCEPTION WHEN insufficient_privilege THEN denied:=true;END;
 IF NOT denied THEN RAISE EXCEPTION 'Non-service caller accessed bridge';END IF;
 PERFORM set_config('request.jwt.claim.role','service_role',true);
 PERFORM set_config('request.jwt.claim.sub','',true);
 INSERT INTO public.solicitudes_retiro(usuario_id,estado) VALUES(worker,'pendiente');
 denied:=false;BEGIN PERFORM public.cc_bc_employee_archive(adm,worker,bc,'ARCHIVAR',job);EXCEPTION WHEN check_violation THEN denied:=true;END;
 IF NOT denied THEN RAISE EXCEPTION 'Pending withdrawal not blocked';END IF;
 UPDATE public.solicitudes_retiro SET estado='rechazado' WHERE usuario_id=worker;
 r:=public.cc_bc_employee_archive(adm,worker,bc,'ARCHIVAR',job);
 IF r->>'estado'<>'archivado' THEN RAISE EXCEPTION 'Wrong archive state';END IF;
 PERFORM public.cc_bc_employee_archive(adm,worker,bc,'ARCHIVAR',job);
 IF (SELECT count(*) FROM public.auditoria WHERE accion LIKE 'Archivó mediante BattleCruiser:%')<>1 THEN RAISE EXCEPTION 'Retry duplicated audit';END IF;
 PERFORM set_config('request.jwt.claim.sub',worker::text,true);
 IF public.cc_archived_actor_allowed() THEN RAISE EXCEPTION 'Archived actor still permitted';END IF;
 PERFORM set_config('request.jwt.claim.sub','',true);
 PERFORM public.cc_bc_employee_archive(adm,worker,bc,'RESTAURAR',job);
 PERFORM set_config('request.jwt.claim.role','authenticated',true);
 PERFORM set_config('request.jwt.claim.sub',adm::text,true);
 denied:=false;BEGIN UPDATE public.perfiles SET estado='activo' WHERE id=worker;EXCEPTION WHEN check_violation THEN denied:=true;END;
 IF NOT denied THEN RAISE EXCEPTION 'Partial restore allowed activation';END IF;
 PERFORM set_config('request.jwt.claim.role','service_role',true);
 PERFORM set_config('request.jwt.claim.sub','',true);
 PERFORM public.cc_bc_employee_archive(adm,worker,bc,'FINALIZAR_RESTAURACION',job);
 denied:=false;BEGIN PERFORM public.cc_bc_employee_archive(adm,worker,bc,'ARCHIVAR',job);EXCEPTION WHEN check_violation THEN denied:=true;END;
 IF NOT denied THEN RAISE EXCEPTION 'Stale archive replay succeeded';END IF;
 -- A -> restore -> B -> restore -> delayed A; current retry remains idempotent.
 PERFORM public.cc_bc_employee_archive(adm,worker,bc,'ARCHIVAR',job2);
 PERFORM public.cc_bc_employee_archive(adm,worker,bc,'ARCHIVAR',job2);
 PERFORM public.cc_bc_employee_archive(adm,worker,bc,'RESTAURAR',job2);
 PERFORM public.cc_bc_employee_archive(adm,worker,bc,'FINALIZAR_RESTAURACION',job2);
 denied:=false;BEGIN PERFORM public.cc_bc_employee_archive(adm,worker,bc,'ARCHIVAR',job);EXCEPTION WHEN check_violation THEN denied:=true;END;
 IF NOT denied THEN RAISE EXCEPTION 'F-01 delayed archive from first cycle accepted';END IF;
 IF (SELECT archivo_id FROM fortuna_private.bc_employee_archive_link WHERE perfil_id=worker) IS DISTINCT FROM job2 THEN RAISE EXCEPTION 'F-01 replay changed current operation';END IF;
 PERFORM public.cc_bc_employee_archive(adm,worker,bc,'ARCHIVAR',job3);
 PERFORM public.cc_bc_employee_archive(adm,worker,bc,'RESTAURAR',job3);
 PERFORM public.cc_bc_employee_archive(adm,worker,bc,'FINALIZAR_RESTAURACION',job3);
 IF (SELECT count(*) FROM fortuna_private.bc_employee_archive_operation_ids WHERE perfil_id=worker)<>3 THEN RAISE EXCEPTION 'F-01 durable history missing';END IF;
 IF has_table_privilege('authenticated','fortuna_private.bc_employee_archive_operation_ids','INSERT') OR has_table_privilege('anon','fortuna_private.bc_employee_archive_operation_ids','SELECT') THEN RAISE EXCEPTION 'F-01 private fence exposed';END IF;
 RAISE NOTICE 'F01_MULTICYCLE_REPLAY_PASS';
 IF (SELECT estado FROM public.perfiles WHERE id=worker)<>'inactivo' OR (SELECT saldo FROM public.perfiles WHERE id=worker)<>0 THEN RAISE EXCEPTION 'Restoration changed balance or reactivated account';END IF;
 PERFORM set_config('request.jwt.claim.sub',worker::text,true);
 PERFORM set_config('request.jwt.claim.role','authenticated',true);
 IF has_function_privilege('authenticated','public.cc_bc_employee_archive(uuid,uuid,uuid,text,uuid)','execute') OR has_function_privilege('anon','public.cc_bc_employee_archive(uuid,uuid,uuid,text,uuid)','execute') THEN RAISE EXCEPTION 'Bridge exposed';END IF;
 RAISE NOTICE 'CC533_ARCHIVE_STATE_PASS';
END $test$;
SET LOCAL ROLE authenticated;
DO $test$ DECLARE denied boolean:=false;BEGIN
 BEGIN PERFORM public.cc_archive_request_guard();EXCEPTION WHEN insufficient_privilege THEN denied:=true;END;
 IF NOT denied OR EXISTS(SELECT 1 FROM public.perfiles WHERE id=auth.uid()) THEN RAISE EXCEPTION 'Inactive REST/RLS actor exposed';END IF;
 RAISE NOTICE 'CC533_ARCHIVE_REQUEST_PASS';
END $test$;
RESET ROLE;
ROLLBACK;
