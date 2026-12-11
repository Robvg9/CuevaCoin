-- Synthetic-only PostgreSQL fixture for the duplicate withdrawal-index migration.
-- This table exists only in the disposable CI database.
CREATE TABLE public.solicitudes_retiro (
  id uuid PRIMARY KEY,
  usuario_id uuid NOT NULL,
  cantidad numeric(14,2) NOT NULL,
  estado text NOT NULL,
  idempotency_key text
);

CREATE UNIQUE INDEX ux_solicitudes_retiro_idempotency_key
  ON public.solicitudes_retiro (idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX solicitudes_retiro_idempotency_key_uidx
  ON public.solicitudes_retiro (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX ux_solicitudes_retiro_un_pendiente_por_usuario
  ON public.solicitudes_retiro (usuario_id)
  WHERE estado = 'pendiente';
CREATE UNIQUE INDEX solicitudes_retiro_un_pendiente_usuario_uidx
  ON public.solicitudes_retiro (usuario_id)
  WHERE estado = 'pendiente';

INSERT INTO public.solicitudes_retiro (id, usuario_id, cantidad, estado, idempotency_key)
VALUES (
  '10000000-0000-4000-8000-000000000001',
  '20000000-0000-4000-8000-000000000001',
  1.25,
  'pendiente',
  'synthetic-withdrawal-key-001'
);
