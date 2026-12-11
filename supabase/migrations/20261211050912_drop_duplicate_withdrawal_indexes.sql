BEGIN;

-- CuevaCoin LIVE contains these two pairs of identical partial unique indexes.
-- Verify the exact definitions on the expected table before dropping either
-- redundant name. If the retained index or predicate has drifted, abort safely.
DO $cleanup$
DECLARE
  pair record;
  keep_index regclass;
  duplicate_index regclass;
  keep_definition text;
  duplicate_definition text;
  keep_is_usable boolean;
  duplicate_is_usable boolean;
BEGIN
  IF to_regclass('public.solicitudes_retiro') IS NULL THEN
    RAISE EXCEPTION 'Expected public.solicitudes_retiro table is missing'
      USING ERRCODE = '55000';
  END IF;

  FOR pair IN
    SELECT *
    FROM (VALUES
      (
        'ux_solicitudes_retiro_idempotency_key',
        'solicitudes_retiro_idempotency_key_uidx',
        $expected$CREATE UNIQUE INDEX <normalized> ON public.solicitudes_retiro USING btree (idempotency_key) WHERE (idempotency_key IS NOT NULL)$expected$
      ),
      (
        'ux_solicitudes_retiro_un_pendiente_por_usuario',
        'solicitudes_retiro_un_pendiente_usuario_uidx',
        $expected$CREATE UNIQUE INDEX <normalized> ON public.solicitudes_retiro USING btree (usuario_id) WHERE (estado = 'pendiente'::text)$expected$
      )
    ) AS expected(keep_name, duplicate_name, expected_definition)
  LOOP
    keep_index := to_regclass(format('public.%I', pair.keep_name));
    duplicate_index := to_regclass(format('public.%I', pair.duplicate_name));

    IF keep_index IS NULL THEN
      RAISE EXCEPTION 'Refusing duplicate-index cleanup: retained index % is missing',
        pair.keep_name USING ERRCODE = '55000';
    END IF;

    SELECT
      i.indrelid = 'public.solicitudes_retiro'::regclass
        AND i.indisunique AND i.indisvalid AND i.indisready,
      regexp_replace(
        pg_get_indexdef(i.indexrelid),
        '^CREATE UNIQUE INDEX [^ ]+ ',
        'CREATE UNIQUE INDEX <normalized> '
      )
    INTO keep_is_usable, keep_definition
    FROM pg_index AS i
    WHERE i.indexrelid = keep_index::oid;

    IF keep_is_usable IS DISTINCT FROM true
       OR keep_definition IS DISTINCT FROM pair.expected_definition THEN
      RAISE EXCEPTION 'Refusing duplicate-index cleanup: retained index % is not the expected valid unique index',
        pair.keep_name USING ERRCODE = '55000';
    END IF;

    -- A rerun after successful cleanup is a no-op after verifying the retained
    -- index. If the redundant name still exists, compare the full canonical
    -- index definitions and reject constraint-backed indexes before any drop.
    IF duplicate_index IS NULL THEN
      CONTINUE;
    END IF;

    SELECT
      i.indrelid = 'public.solicitudes_retiro'::regclass
        AND i.indisunique AND i.indisvalid AND i.indisready,
      regexp_replace(
        pg_get_indexdef(i.indexrelid),
        '^CREATE UNIQUE INDEX [^ ]+ ',
        'CREATE UNIQUE INDEX <normalized> '
      )
    INTO duplicate_is_usable, duplicate_definition
    FROM pg_index AS i
    WHERE i.indexrelid = duplicate_index::oid;

    IF duplicate_is_usable IS DISTINCT FROM true
       OR duplicate_definition IS DISTINCT FROM pair.expected_definition THEN
      RAISE EXCEPTION 'Refusing duplicate-index cleanup: index % differs from the verified definition',
        pair.duplicate_name USING ERRCODE = '55000';
    END IF;

    IF EXISTS (
      SELECT 1 FROM pg_constraint AS constraint_row
      WHERE constraint_row.conindid = duplicate_index::oid
    ) THEN
      RAISE EXCEPTION 'Refusing duplicate-index cleanup: index % backs a constraint',
        pair.duplicate_name USING ERRCODE = '55000';
    END IF;
  END LOOP;
END;
$cleanup$;

DROP INDEX IF EXISTS public.solicitudes_retiro_idempotency_key_uidx;
DROP INDEX IF EXISTS public.solicitudes_retiro_un_pendiente_usuario_uidx;

COMMIT;
