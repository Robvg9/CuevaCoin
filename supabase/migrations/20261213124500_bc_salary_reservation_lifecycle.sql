-- The withdrawal is reserved by debiting the available balance once. The
-- same exact transaction is finalized on approval, or compensated on rejection.
-- Only the authenticated server bridge may operate this state machine.
CREATE TABLE public.cc_bc_salary_reservations(
  expense_id uuid PRIMARY KEY,
  idempotency_key uuid NOT NULL UNIQUE,
  admin_id uuid NOT NULL REFERENCES public.perfiles(id),
  profile_id uuid NOT NULL REFERENCES public.perfiles(id),
  amount numeric(14,2) NOT NULL CHECK(amount>0),
  reason text NOT NULL,
  state text NOT NULL DEFAULT 'PENDIENTE' CHECK(state IN ('PENDIENTE','RESERVADO','APROBADO','RECHAZADO')),
  debit_tx uuid REFERENCES public.transacciones(id),
  refund_key uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  refund_tx uuid REFERENCES public.transacciones(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.cc_bc_salary_reservations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.cc_bc_salary_reservations FROM PUBLIC,anon,authenticated;
CREATE INDEX cc_bc_salary_reservations_profile_idx ON public.cc_bc_salary_reservations(profile_id);
CREATE INDEX cc_bc_salary_reservations_admin_idx ON public.cc_bc_salary_reservations(admin_id);
CREATE INDEX cc_bc_salary_reservations_debit_idx ON public.cc_bc_salary_reservations(debit_tx);
CREATE INDEX cc_bc_salary_reservations_refund_idx ON public.cc_bc_salary_reservations(refund_tx);

CREATE FUNCTION public.cc_bc_salary_withdrawal_transition(
  p_admin_id uuid,p_usuario_id uuid,p_cantidad numeric,p_motivo text,
  p_idempotency_key uuid,p_expense_id uuid,p_action text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE r public.cc_bc_salary_reservations%ROWTYPE;
        prior public.admin_operaciones_nomina_idempotencia%ROWTYPE;
        result jsonb; v_reason text:=nullif(btrim(p_motivo),'');
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Solo el servicio seguro de nómina.' USING ERRCODE='42501';
  END IF;
  IF p_expense_id IS NULL OR p_idempotency_key IS NULL OR p_admin_id IS NULL OR p_usuario_id IS NULL
    OR p_cantidad IS NULL OR p_cantidad<=0 OR p_cantidad<>round(p_cantidad,2)
    OR v_reason IS NULL OR length(v_reason)>500
    OR p_action IS NULL OR p_action NOT IN ('RESERVAR','APROBAR','RECHAZAR') THEN
    RAISE EXCEPTION 'Datos de retiro inválidos.' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('cc-bc-salary:'||p_expense_id::text,0));
  INSERT INTO public.cc_bc_salary_reservations(expense_id,idempotency_key,admin_id,profile_id,amount,reason)
    VALUES(p_expense_id,p_idempotency_key,p_admin_id,p_usuario_id,p_cantidad,v_reason)
    ON CONFLICT(expense_id) DO NOTHING;
  SELECT * INTO STRICT r FROM public.cc_bc_salary_reservations WHERE expense_id=p_expense_id FOR UPDATE;
  IF ROW(r.idempotency_key,r.admin_id,r.profile_id,r.amount,r.reason)
     IS DISTINCT FROM ROW(p_idempotency_key,p_admin_id,p_usuario_id,p_cantidad,v_reason) THEN
    RAISE EXCEPTION 'El expediente pertenece a otros datos.' USING ERRCODE='23505';
  END IF;
  IF r.state='RECHAZADO' THEN
    IF p_action<>'RECHAZAR' THEN RAISE EXCEPTION 'El retiro fue rechazado.' USING ERRCODE='23514'; END IF;
    RETURN jsonb_build_object('ok',true,'estado',r.state,'id',r.expense_id,'transaccion_id',r.debit_tx,'refund_tx',r.refund_tx);
  END IF;
  IF r.state='APROBADO' THEN
    IF p_action='RECHAZAR' THEN RAISE EXCEPTION 'El retiro ya fue aprobado.' USING ERRCODE='23514'; END IF;
    RETURN jsonb_build_object('ok',true,'estado',r.state,'id',r.expense_id,'transaccion_id',r.debit_tx);
  END IF;
  IF p_action='RECHAZAR' THEN
    -- Legacy compatibility: a debit may exist from the previous bridge after
    -- a lost response. Never refund without finding that exact committed debit.
    SELECT * INTO prior FROM public.admin_operaciones_nomina_idempotencia
      WHERE idempotency_key=r.idempotency_key FOR UPDATE;
    IF FOUND THEN
      IF ROW(prior.admin_id,prior.usuario_id,prior.tipo,prior.cantidad,prior.motivo,prior.referencia_externa)
        IS DISTINCT FROM ROW(r.admin_id,r.profile_id,'RETIRO'::text,r.amount,r.reason,r.expense_id::text)
        OR NOT prior.completada OR prior.transaccion_id IS NULL
        OR (r.debit_tx IS NOT NULL AND r.debit_tx<>prior.transaccion_id) THEN
        RAISE EXCEPTION 'El débito previo requiere conciliación.' USING ERRCODE='23514';
      END IF;
      r.debit_tx:=prior.transaccion_id;
      result:=public.admin_operar_nomina_integrado(r.admin_id,r.profile_id,'DEPOSITO',r.amount,
        'Reembolso de retiro salarial rechazado · '||r.expense_id::text,r.refund_key,'reversal:'||r.expense_id::text);
      r.refund_tx:=(result->>'transaccion_id')::uuid;
      IF r.refund_tx IS NULL THEN RAISE EXCEPTION 'No se confirmó el reembolso.'; END IF;
    ELSIF r.debit_tx IS NOT NULL THEN
      RAISE EXCEPTION 'Falta verificar el débito antes de devolverlo.' USING ERRCODE='23514';
    END IF;
    UPDATE public.cc_bc_salary_reservations SET state='RECHAZADO',debit_tx=r.debit_tx,refund_tx=r.refund_tx,updated_at=now()
      WHERE expense_id=r.expense_id RETURNING * INTO r;
  ELSE
    -- Exact replay of the original debit; no second charge on approval or retry.
    result:=public.admin_operar_nomina_integrado(r.admin_id,r.profile_id,'RETIRO',r.amount,r.reason,
      r.idempotency_key,r.expense_id::text);
    IF result->>'transaccion_id' IS NULL THEN RAISE EXCEPTION 'No se confirmó el débito.'; END IF;
    IF r.debit_tx IS NOT NULL AND r.debit_tx<>(result->>'transaccion_id')::uuid THEN
      RAISE EXCEPTION 'El débito cambió.' USING ERRCODE='23514';
    END IF;
    UPDATE public.cc_bc_salary_reservations SET state=CASE WHEN p_action='APROBAR' THEN 'APROBADO' ELSE 'RESERVADO' END,
      debit_tx=(result->>'transaccion_id')::uuid,updated_at=now()
      WHERE expense_id=r.expense_id RETURNING * INTO r;
  END IF;
  RETURN jsonb_build_object('ok',true,'estado',r.state,'id',r.expense_id,'transaccion_id',r.debit_tx,'refund_tx',r.refund_tx);
END $$;
REVOKE ALL ON FUNCTION public.cc_bc_salary_withdrawal_transition(uuid,uuid,numeric,text,uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.cc_bc_salary_withdrawal_transition(uuid,uuid,numeric,text,uuid,uuid,text) TO service_role;
