-- Remove only the two verified, redundant withdrawal indexes. Keep the names
-- used by the original migrations so the idempotency and pending guards remain.
-- This migration is intentionally fail-closed if either live definition differs.
-- Its pending, not-applied provenance is recorded in the revision-6 ledger manifest.
BEGIN;
-- Avoid waiting behind long-running work for the exclusive relation lock used
-- by DROP INDEX. If the table is busy, fail and let the migration be retried.
SET LOCAL lock_timeout = '3s';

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
    RAISE EXCEPTION 'withdrawal table is missing; refusing duplicate-index cleanup'
      USING ERRCODE = '55000';
  END IF;

  -- Freeze the table's index catalog while validating both pairs so a concurrent
  -- index replacement cannot slip between verification and the DROP statements.
  LOCK TABLE public.solicitudes_retiro IN ACCESS EXCLUSIVE MODE;

  FOR pair IN
    SELECT * FROM (VALUES
      (
        'ux_solicitudes_retiro_idempotency_key',
        'solicitudes_retiro_idempotency_key_uidx',
        'CREATE UNIQUE INDEX <normalized> ON public.solicitudes_retiro USING btree (idempotency_key) WHERE (idempotency_key IS NOT NULL)'
      ),
      (
        'ux_solicitudes_retiro_un_pendiente_por_usuario',
        'solicitudes_retiro_un_pendiente_usuario_uidx',
        'CREATE UNIQUE INDEX <normalized> ON public.solicitudes_retiro USING btree (usuario_id) WHERE (estado = ''pendiente''::text)'
      )
    ) AS expected(keep_name, duplicate_name, expected_definition)
  LOOP
    keep_index := to_regclass(format('public.%I', pair.keep_name));
    duplicate_index := to_regclass(format('public.%I', pair.duplicate_name));

    IF keep_index IS NULL THEN
      RAISE EXCEPTION 'required keeper index % is missing', pair.keep_name
        USING ERRCODE = '55000';
    END IF;

    SELECT
      idx.indislive AND idx.indisunique AND idx.indisvalid AND idx.indisready
        AND idx.indrelid = 'public.solicitudes_retiro'::regclass,
      regexp_replace(pg_get_indexdef(idx.indexrelid), '^CREATE UNIQUE INDEX [^ ]+ ', 'CREATE UNIQUE INDEX <normalized> ')
    INTO keep_is_usable, keep_definition
    FROM pg_index AS idx
    WHERE idx.indexrelid = keep_index;

    IF NOT COALESCE(keep_is_usable, false) OR keep_definition <> pair.expected_definition THEN
      RAISE EXCEPTION 'required keeper index % is unusable or has an unexpected definition', pair.keep_name
        USING ERRCODE = '55000';
    END IF;

    IF duplicate_index IS NULL THEN
      CONTINUE;
    END IF;

    SELECT
      idx.indislive AND idx.indisunique AND idx.indisvalid AND idx.indisready
        AND idx.indrelid = 'public.solicitudes_retiro'::regclass,
      regexp_replace(pg_get_indexdef(idx.indexrelid), '^CREATE UNIQUE INDEX [^ ]+ ', 'CREATE UNIQUE INDEX <normalized> ')
    INTO duplicate_is_usable, duplicate_definition
    FROM pg_index AS idx
    WHERE idx.indexrelid = duplicate_index;

    IF NOT COALESCE(duplicate_is_usable, false) OR duplicate_definition <> pair.expected_definition THEN
      RAISE EXCEPTION 'duplicate index % is unusable or differs from the verified duplicate definition', pair.duplicate_name
        USING ERRCODE = '55000';
    END IF;

    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conindid = duplicate_index) THEN
      RAISE EXCEPTION 'duplicate index % backs a constraint; refusing cleanup', pair.duplicate_name
        USING ERRCODE = '55000';
    END IF;
  END LOOP;
END;
$cleanup$;

DROP INDEX IF EXISTS public.solicitudes_retiro_idempotency_key_uidx;
DROP INDEX IF EXISTS public.solicitudes_retiro_un_pendiente_usuario_uidx;

COMMIT;

