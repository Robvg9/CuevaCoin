-- F-01: durable replay fence. Preserve all prior migrations and financial rows.
-- A link row is locked by cc_bc_employee_archive before changing operation ID.
-- AFTER trigger sees the actual INSERT/UPDATE, not a speculative UPSERT insert.
CREATE TABLE fortuna_private.bc_employee_archive_operation_ids (
 archivo_id uuid PRIMARY KEY,
 perfil_id uuid NOT NULL,
 bc_usuario_id uuid NOT NULL,
 registrado_en timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE fortuna_private.bc_employee_archive_operation_ids ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON fortuna_private.bc_employee_archive_operation_ids FROM PUBLIC,anon,authenticated,service_role;
-- Seed the operation IDs known to the existing registry. Deployment requires
-- independent reconciliation of any earlier cycles not represented here.
INSERT INTO fortuna_private.bc_employee_archive_operation_ids(archivo_id,perfil_id,bc_usuario_id)
 SELECT archivo_id,perfil_id,bc_usuario_id FROM fortuna_private.bc_employee_archive_link
 WHERE archivo_id IS NOT NULL;
CREATE FUNCTION fortuna_private.cc_block_f_register_archive_id() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog,pg_temp AS $f$
BEGIN
 IF NEW.archivo_id IS NULL THEN RETURN NEW; END IF;
 IF TG_OP='UPDATE' THEN
  IF OLD.archivo_id IS NOT DISTINCT FROM NEW.archivo_id THEN RETURN NEW; END IF;
 END IF;
 INSERT INTO fortuna_private.bc_employee_archive_operation_ids(archivo_id,perfil_id,bc_usuario_id)
 VALUES(NEW.archivo_id,NEW.perfil_id,NEW.bc_usuario_id)
 ON CONFLICT(archivo_id) DO NOTHING;
 IF NOT FOUND THEN
  RAISE EXCEPTION 'Operación de archivo antigua o incompatible.' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $f$;
REVOKE ALL ON FUNCTION fortuna_private.cc_block_f_register_archive_id() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER cc_block_f_archive_id_fence AFTER INSERT OR UPDATE OF archivo_id
 ON fortuna_private.bc_employee_archive_link FOR EACH ROW
 EXECUTE FUNCTION fortuna_private.cc_block_f_register_archive_id();
