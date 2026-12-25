BEGIN;
DO $test$
DECLARE
  admin_id uuid := gen_random_uuid();
  dependent_id uuid := gen_random_uuid();
  partial_id uuid := gen_random_uuid();
  ordinary_id uuid := gen_random_uuid();
  loan_key_1 uuid := gen_random_uuid();
  loan_key_2 uuid := gen_random_uuid();
  partial_loan_key uuid := gen_random_uuid();
  salary_key_1 uuid := gen_random_uuid();
  salary_key_2 uuid := gen_random_uuid();
  failed boolean;
  loan_result record;
  salary_result jsonb;
BEGIN
  INSERT INTO public.perfiles(id,es_admin,es_dependiente,estado,saldo,nombre,usuario)
  VALUES
    (admin_id,true,false,'activo',0,'QA Owner','qa-owner'),
    (dependent_id,false,true,'activo',0,'QA Dependent','qa-dependent'),
    (partial_id,false,true,'activo',0,'QA Partial','qa-partial'),
    (ordinary_id,false,false,'activo',0,'QA Ordinary','qa-ordinary');

  PERFORM set_config('request.jwt.claim.sub',admin_id::text,true);
  PERFORM set_config('request.jwt.claim.role','authenticated',true);

  SELECT * INTO loan_result
    FROM public.admin_ajustar_saldo_atomico(dependent_id,'prestamo',400,'Deuda anterior QA',loan_key_1);
  IF loan_result.transaccion_id IS NULL OR loan_result.saldo_despues<>-400
     OR loan_result.tipo<>'prestamo' OR loan_result.replayed THEN
    RAISE EXCEPTION 'initial dependent loan was not recorded';
  END IF;

  SELECT * INTO loan_result
    FROM public.admin_ajustar_saldo_atomico(dependent_id,'prestamo',10000,'Préstamo adicional QA',loan_key_2);
  IF loan_result.transaccion_id IS NULL OR loan_result.saldo_despues<>-10400
     OR loan_result.tipo<>'prestamo' OR loan_result.replayed THEN
    RAISE EXCEPTION 'cumulative dependent debt is not -10400';
  END IF;

  SELECT * INTO loan_result
    FROM public.admin_ajustar_saldo_atomico(dependent_id,'prestamo',10000,'Préstamo adicional QA',loan_key_2);
  IF loan_result.saldo_despues<>-10400 OR NOT loan_result.replayed
     OR (SELECT count(*) FROM public.transacciones WHERE usuario_id=dependent_id AND tipo='prestamo_admin')<>2 THEN
    RAISE EXCEPTION 'loan replay duplicated the debt';
  END IF;

  failed:=false;
  BEGIN
    PERFORM * FROM public.admin_ajustar_saldo_atomico(ordinary_id,'prestamo',100,'No dependent',gen_random_uuid());
  EXCEPTION WHEN insufficient_privilege THEN failed:=true;
  END;
  IF NOT failed OR (SELECT saldo FROM public.perfiles WHERE id=ordinary_id)<>0 THEN
    RAISE EXCEPTION 'loan was allowed for a non-dependent profile';
  END IF;

  failed:=false;
  BEGIN
    PERFORM * FROM public.admin_ajustar_saldo_atomico(ordinary_id,'retiro',1,'Regular debit',gen_random_uuid());
  EXCEPTION WHEN check_violation THEN failed:=true;
  END;
  IF NOT failed OR (SELECT saldo FROM public.perfiles WHERE id=ordinary_id)<>0 THEN
    RAISE EXCEPTION 'regular adjustment created a negative balance';
  END IF;

  PERFORM set_config('request.jwt.claim.role','service_role',true);
  salary_result:=public.admin_operar_nomina_integrado(
    admin_id,dependent_id,'DEPOSITO',14000,'Salario QA',salary_key_1,'qa-salary-offset-14000'
  );
  IF (salary_result->>'saldo_despues')::numeric<>3600
     OR (SELECT saldo FROM public.perfiles WHERE id=dependent_id)<>3600 THEN
    RAISE EXCEPTION 'salary did not amortize 10400 and leave 3600';
  END IF;

  failed:=false;
  BEGIN
    PERFORM public.admin_operar_nomina_integrado(
      admin_id,dependent_id,'RETIRO',4000,'Retiro excesivo QA',salary_key_2,'qa-salary-overdraft'
    );
  EXCEPTION WHEN check_violation THEN failed:=true;
  END;
  IF NOT failed OR (SELECT saldo FROM public.perfiles WHERE id=dependent_id)<>3600 THEN
    RAISE EXCEPTION 'salary withdrawal overdrew the dependent wallet';
  END IF;

  PERFORM set_config('request.jwt.claim.role','authenticated',true);
  SELECT * INTO loan_result
    FROM public.admin_ajustar_saldo_atomico(partial_id,'prestamo',10400,'Préstamo parcial QA',partial_loan_key);
  IF loan_result.saldo_despues<>-10400 THEN
    RAISE EXCEPTION 'partial salary scenario loan setup failed';
  END IF;

  PERFORM set_config('request.jwt.claim.role','service_role',true);
  salary_result:=public.admin_operar_nomina_integrado(
    admin_id,partial_id,'DEPOSITO',5000,'Salario parcial QA',gen_random_uuid(),'qa-partial-salary-5000'
  );
  IF (salary_result->>'saldo_despues')::numeric<>-5400
     OR (SELECT saldo FROM public.perfiles WHERE id=partial_id)<>-5400 THEN
    RAISE EXCEPTION 'partial salary failed to reduce outstanding debt';
  END IF;

  RAISE NOTICE 'PASS dependent loans, idempotent replay, role isolation, salary netting, partial amortization, and guarded withdrawals';
END $test$;
ROLLBACK;
