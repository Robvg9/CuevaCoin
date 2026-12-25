DO $test$
DECLARE
  v_constraint text;
  v_adjust text;
  v_payroll text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO v_constraint
  FROM pg_constraint
  WHERE conrelid='public.admin_ajustes_saldo_idempotencia'::regclass
    AND conname='admin_ajustes_saldo_idempotencia_tipo_check';
  IF v_constraint IS NULL
     OR v_constraint NOT LIKE '%deposito%'
     OR v_constraint NOT LIKE '%retiro%'
     OR v_constraint LIKE '%prestamo%' THEN
    RAISE EXCEPTION 'rollback did not restore original idempotency constraint';
  END IF;

  v_adjust:=pg_get_functiondef('public.admin_ajustar_saldo_atomico(uuid,text,numeric,text,uuid)'::regprocedure);
  IF v_adjust NOT LIKE '%p_tipo NOT IN (''deposito'', ''retiro'')%'
     OR v_adjust NOT LIKE '%IF v_saldo_despues < 0 THEN%' THEN
    RAISE EXCEPTION 'rollback did not restore original admin adjustment function';
  END IF;

  v_payroll:=pg_get_functiondef('public.admin_operar_nomina_integrado(uuid,uuid,text,numeric,text,uuid,text)'::regprocedure);
  IF v_payroll NOT LIKE '%IF v_after<0 THEN%' THEN
    RAISE EXCEPTION 'rollback did not restore original payroll overdraft guard';
  END IF;
  RAISE NOTICE 'PASS rollback restored original financial functions and constraint';
END
$test$;
