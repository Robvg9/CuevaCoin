BEGIN;

-- Dependent-only loans stay in the ordinary CuevaCoin wallet.
-- Fortuna's private ledger and obligations are intentionally untouched.
ALTER TABLE public.admin_ajustes_saldo_idempotencia
  DROP CONSTRAINT IF EXISTS admin_ajustes_saldo_idempotencia_tipo_check;

ALTER TABLE public.admin_ajustes_saldo_idempotencia
  ADD CONSTRAINT admin_ajustes_saldo_idempotencia_tipo_check
  CHECK (tipo = ANY (ARRAY['deposito'::text, 'retiro'::text, 'prestamo'::text]));

CREATE OR REPLACE FUNCTION public.admin_ajustar_saldo_atomico(
    p_usuario_id uuid,
    p_tipo text,
    p_cantidad numeric,
    p_motivo text,
    p_idempotency_key uuid
)
RETURNS TABLE(
    usuario_id uuid,
    saldo_antes numeric,
    saldo_despues numeric,
    cantidad numeric,
    tipo text,
    mensaje text,
    transaccion_id uuid,
    replayed boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
    v_admin_id uuid := auth.uid();
    v_admin public.perfiles%ROWTYPE;
    v_target public.perfiles%ROWTYPE;
    v_op public.admin_ajustes_saldo_idempotencia%ROWTYPE;
    v_motivo text := COALESCE(NULLIF(pg_catalog.btrim(p_motivo), ''), 'Ajuste por admin');
    v_delta numeric;
    v_saldo_despues numeric;
    v_mensaje text;
    v_transaccion_id uuid;
BEGIN
    IF v_admin_id IS NULL THEN
        RAISE EXCEPTION 'No autenticado';
    END IF;

    SELECT p.* INTO v_admin
      FROM public.perfiles AS p
     WHERE p.id = v_admin_id;

    IF NOT FOUND OR v_admin.es_admin IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'No autorizado: se requiere administrador';
    END IF;

    IF p_usuario_id IS NULL THEN
        RAISE EXCEPTION 'Usuario destino inválido';
    END IF;
    IF p_tipo IS NULL OR p_tipo NOT IN ('deposito', 'retiro', 'prestamo') THEN
        RAISE EXCEPTION 'Tipo de ajuste inválido';
    END IF;
    IF p_cantidad IS NULL OR p_cantidad <= 0 OR p_cantidad <> pg_catalog.trunc(p_cantidad) THEN
        RAISE EXCEPTION 'La cantidad debe ser un entero mayor que cero';
    END IF;
    IF p_idempotency_key IS NULL THEN
        RAISE EXCEPTION 'Se requiere idempotency_key';
    END IF;
    IF pg_catalog.char_length(COALESCE(p_motivo, '')) > 500 THEN
        RAISE EXCEPTION 'Motivo demasiado largo (máximo 500 caracteres)';
    END IF;

    INSERT INTO public.admin_ajustes_saldo_idempotencia (
        idempotency_key, admin_id, usuario_id, tipo, cantidad, motivo
    )
    VALUES (p_idempotency_key, v_admin_id, p_usuario_id, p_tipo, p_cantidad, v_motivo)
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING * INTO v_op;

    IF NOT FOUND THEN
        SELECT o.* INTO v_op
          FROM public.admin_ajustes_saldo_idempotencia AS o
         WHERE o.idempotency_key = p_idempotency_key
         FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'No se pudo resolver la clave; reintenta con los mismos datos';
        END IF;
        IF v_op.admin_id IS DISTINCT FROM v_admin_id THEN
            RAISE EXCEPTION 'idempotency_key_conflict';
        END IF;
        IF v_op.usuario_id IS DISTINCT FROM p_usuario_id
           OR v_op.tipo IS DISTINCT FROM p_tipo
           OR v_op.cantidad IS DISTINCT FROM p_cantidad
           OR v_op.motivo IS DISTINCT FROM v_motivo THEN
            RAISE EXCEPTION 'idempotency_key_payload_mismatch';
        END IF;
        IF NOT v_op.completada OR v_op.saldo_antes IS NULL
           OR v_op.saldo_despues IS NULL OR v_op.transaccion_id IS NULL THEN
            RAISE EXCEPTION 'El ajuste previo no tiene evidencia completa; requiere revisión';
        END IF;

        RETURN QUERY
        SELECT v_op.usuario_id,
               v_op.saldo_antes,
               v_op.saldo_despues,
               CASE WHEN v_op.tipo = 'deposito' THEN v_op.cantidad ELSE -v_op.cantidad END,
               v_op.tipo,
               v_op.mensaje,
               v_op.transaccion_id,
               true;
        RETURN;
    END IF;

    SELECT p.* INTO v_target
      FROM public.perfiles AS p
     WHERE p.id = p_usuario_id
     FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Usuario destino no encontrado';
    END IF;
    IF v_target.estado IS DISTINCT FROM 'activo' THEN
        RAISE EXCEPTION 'Cuenta destino no activa';
    END IF;

    -- Only an explicit owner-issued loan can create a negative balance,
    -- and only for an active dependent profile (never an admin/ordinary user).
    IF p_tipo = 'prestamo'
       AND (v_target.es_dependiente IS DISTINCT FROM true
            OR v_target.es_admin IS DISTINCT FROM false) THEN
        RAISE EXCEPTION 'Los préstamos solo se permiten a dependientes activos de CuevaCoin.'
            USING ERRCODE='42501';
    END IF;

    v_delta := CASE WHEN p_tipo = 'deposito' THEN p_cantidad ELSE -p_cantidad END;
    v_saldo_despues := v_target.saldo + v_delta;

    -- Ordinary deductions remain protected. The separate PRESTAMO type
    -- above is the only manual adjustment allowed to create a debt.
    IF p_tipo = 'retiro' AND v_saldo_despues < 0 THEN
        RAISE EXCEPTION 'Saldo insuficiente: usa Préstamo para registrar una deuda de dependienta.'
            USING ERRCODE='23514';
    END IF;

    PERFORM set_config('cuevacoin.trusted_balance_write', '1', true);

    UPDATE public.perfiles AS p
       SET saldo = v_saldo_despues
     WHERE p.id = p_usuario_id
     RETURNING p.saldo INTO v_saldo_despues;

    INSERT INTO public.transacciones (
        usuario_id, admin_id, tipo, cantidad, saldo_antes, saldo_despues, motivo
    )
    VALUES (
        p_usuario_id,
        v_admin_id,
        CASE
            WHEN p_tipo = 'deposito' THEN 'deposito_admin'
            WHEN p_tipo = 'prestamo' THEN 'prestamo_admin'
            ELSE 'retiro_admin'
        END,
        v_delta,
        v_target.saldo,
        v_saldo_despues,
        v_motivo
    )
    RETURNING id INTO v_transaccion_id;

    IF p_tipo = 'prestamo' THEN
        v_mensaje := 'Préstamo de $'
            || pg_catalog.to_char(p_cantidad, 'FM999999990.00')
            || ' CUP registrado. Deuda actual con el propietario: $'
            || pg_catalog.to_char(pg_catalog.abs(LEAST(v_saldo_despues, 0)), 'FM999999990.00')
            || ' CUP. Los próximos pagos reducirán esta deuda. Motivo: ' || v_motivo;
    ELSIF p_tipo = 'deposito' AND v_saldo_despues < 0 THEN
        v_mensaje := 'Se registró un abono de $'
            || pg_catalog.to_char(p_cantidad, 'FM999999990.00')
            || ' CUP. Deuda pendiente con el propietario: $'
            || pg_catalog.to_char(pg_catalog.abs(v_saldo_despues), 'FM999999990.00')
            || ' CUP. Motivo: ' || v_motivo;
    ELSE
        v_mensaje := 'El admin ajustó tu saldo: '
            || CASE WHEN v_delta > 0 THEN '+' ELSE '' END
            || '$' || pg_catalog.to_char(pg_catalog.abs(v_delta), 'FM999999990.00')
            || '. Motivo: ' || v_motivo;
    END IF;

    INSERT INTO public.notificaciones (usuario_id, mensaje, leida, tipo_evento)
    VALUES (p_usuario_id, v_mensaje, false, 'ajuste_saldo');

    INSERT INTO public.auditoria (usuario_id, usuario_nombre, accion)
    VALUES (
        v_admin_id,
        COALESCE(NULLIF(pg_catalog.btrim(v_admin.nombre), ''), v_admin.usuario),
        CASE WHEN p_tipo = 'prestamo'
            THEN 'Registró préstamo para '
            ELSE 'Ajustó saldo de '
        END
        || COALESCE(NULLIF(pg_catalog.btrim(v_target.nombre), ''), v_target.usuario)
        || ': ' || CASE WHEN v_delta > 0 THEN '+' ELSE '' END
        || '$' || pg_catalog.to_char(pg_catalog.abs(v_delta), 'FM999999990.00')
        || CASE WHEN p_tipo = 'prestamo'
            THEN ' CUP. Deuda neta: $' || pg_catalog.to_char(pg_catalog.abs(LEAST(v_saldo_despues, 0)), 'FM999999990.00')
            ELSE ' (Motivo: ' || v_motivo || ')'
           END
    );

    UPDATE public.admin_ajustes_saldo_idempotencia AS o
       SET saldo_antes = v_target.saldo,
           saldo_despues = v_saldo_despues,
           transaccion_id = v_transaccion_id,
           mensaje = v_mensaje,
           completada = true
     WHERE o.idempotency_key = p_idempotency_key;

    RETURN QUERY
    SELECT p_usuario_id,
           v_target.saldo,
           v_saldo_despues,
           v_delta,
           p_tipo,
           v_mensaje,
           v_transaccion_id,
           false;
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_operar_nomina_integrado(
    p_admin_id uuid,
    p_usuario_id uuid,
    p_tipo text,
    p_cantidad numeric,
    p_motivo text,
    p_idempotency_key uuid,
    p_referencia_externa text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_admin public.perfiles%ROWTYPE;
  v_target public.perfiles%ROWTYPE;
  v_op public.admin_operaciones_nomina_idempotencia%ROWTYPE;
  v_delta numeric(14,2);
  v_after numeric(14,2);
  v_tx uuid;
  v_reason text := NULLIF(btrim(coalesce(p_motivo,'')),'');
  v_ref text := NULLIF(btrim(coalesce(p_referencia_externa,'')),'');
  v_message text;
  v_name text;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Solo el servicio seguro de nómina puede ejecutar esta operación.' USING ERRCODE='42501';
  END IF;
  IF p_admin_id IS NULL OR p_usuario_id IS NULL OR p_idempotency_key IS NULL
     OR p_tipo NOT IN ('DEPOSITO','RETIRO') OR p_cantidad IS NULL
     OR p_cantidad<=0 OR p_cantidad<>round(p_cantidad,2)
     OR v_reason IS NULL OR length(v_reason)>500
     OR v_ref IS NULL OR length(v_ref)>180 THEN
    RAISE EXCEPTION 'Parámetros de operación salarial inválidos.' USING ERRCODE='22023';
  END IF;

  SELECT * INTO v_admin FROM public.perfiles
  WHERE id=p_admin_id AND es_admin=true AND estado='activo' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'El administrador de CuevaCoin no está activo.' USING ERRCODE='42501';
  END IF;

  INSERT INTO public.admin_operaciones_nomina_idempotencia
    (idempotency_key,admin_id,usuario_id,tipo,cantidad,motivo,referencia_externa)
  VALUES (p_idempotency_key,p_admin_id,p_usuario_id,p_tipo,p_cantidad,v_reason,v_ref)
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING * INTO v_op;

  IF NOT FOUND THEN
    SELECT * INTO v_op FROM public.admin_operaciones_nomina_idempotencia
    WHERE idempotency_key=p_idempotency_key FOR UPDATE;
    IF NOT FOUND
       OR v_op.admin_id IS DISTINCT FROM p_admin_id
       OR v_op.usuario_id IS DISTINCT FROM p_usuario_id
       OR v_op.tipo IS DISTINCT FROM p_tipo
       OR v_op.cantidad IS DISTINCT FROM p_cantidad
       OR v_op.motivo IS DISTINCT FROM v_reason
       OR v_op.referencia_externa IS DISTINCT FROM v_ref THEN
      RAISE EXCEPTION 'La clave de idempotencia ya pertenece a otra operación.' USING ERRCODE='23505';
    END IF;
    IF NOT v_op.completada OR v_op.transaccion_id IS NULL
       OR v_op.saldo_antes IS NULL OR v_op.saldo_despues IS NULL THEN
      RAISE EXCEPTION 'La operación previa quedó incompleta; requiere revisión manual.' USING ERRCODE='55000';
    END IF;
    RETURN jsonb_build_object('ok',true,'repetida',true,
      'usuario_id',v_op.usuario_id,'tipo',v_op.tipo,'cantidad',v_op.cantidad,
      'saldo_antes',v_op.saldo_antes,'saldo_despues',v_op.saldo_despues,
      'transaccion_id',v_op.transaccion_id,'referencia_externa',v_op.referencia_externa);
  END IF;

  IF EXISTS (SELECT 1 FROM public.admin_operaciones_nomina_idempotencia x
    WHERE x.tipo=p_tipo AND x.referencia_externa=v_ref
      AND x.idempotency_key<>p_idempotency_key) THEN
    RAISE EXCEPTION 'La referencia externa ya fue procesada con otra clave.' USING ERRCODE='23505';
  END IF;

  SELECT * INTO v_target FROM public.perfiles WHERE id=p_usuario_id FOR UPDATE;
  IF NOT FOUND OR v_target.es_dependiente IS DISTINCT FROM true
     OR v_target.es_admin IS DISTINCT FROM false OR v_target.estado IS DISTINCT FROM 'activo' THEN
    RAISE EXCEPTION 'La cuenta destino no es una dependiente activa de CuevaCoin.' USING ERRCODE='42501';
  END IF;

  v_delta:=CASE WHEN p_tipo='DEPOSITO' THEN p_cantidad ELSE -p_cantidad END;
  v_after:=round(v_target.saldo+v_delta,2);
  IF p_tipo='RETIRO' AND v_after<0 THEN
    RAISE EXCEPTION 'Saldo insuficiente: la operación no puede dejar saldo negativo.' USING ERRCODE='23514';
  END IF;

  PERFORM set_config('cuevacoin.trusted_balance_write','1',true);
  UPDATE public.perfiles SET saldo=v_after WHERE id=p_usuario_id;
  INSERT INTO public.transacciones(usuario_id,admin_id,tipo,cantidad,saldo_antes,saldo_despues,motivo)
  VALUES(p_usuario_id,p_admin_id,
    CASE WHEN p_tipo='DEPOSITO' THEN 'deposito_admin' ELSE 'retiro_admin' END,
    v_delta,v_target.saldo,v_after,v_reason)
  RETURNING id INTO v_tx;

  v_name:=coalesce(nullif(btrim(v_target.nombre),''),v_target.usuario);
  IF p_tipo='DEPOSITO' AND v_target.saldo<0 AND v_after<0 THEN
    v_message:='Has recibido un salario de $'||to_char(p_cantidad,'FM999999990.00')
      ||' CUP. Se aplicó a tu deuda; todavía debes $'||to_char(abs(v_after),'FM999999990.00')
      ||' CUP. '||v_reason||'.';
  ELSIF p_tipo='DEPOSITO' AND v_target.saldo<0 AND v_after>=0 THEN
    v_message:='Tu salario de $'||to_char(p_cantidad,'FM999999990.00')
      ||' CUP cubrió tu deuda pendiente y dejó $'||to_char(v_after,'FM999999990.00')
      ||' CUP disponibles. '||v_reason||'.';
  ELSIF p_tipo='DEPOSITO' THEN
    v_message:='Has recibido un salario de $'||to_char(p_cantidad,'FM999999990.00')||' CUP. '||v_reason||'.';
  ELSE
    v_message:='Se registró la entrega de $'||to_char(p_cantidad,'FM999999990.00')||' CUP de tu salario acumulado. '||v_reason||'.';
  END IF;
  INSERT INTO public.notificaciones(usuario_id,mensaje,leida,tipo_evento)
  VALUES(p_usuario_id,v_message,false,CASE WHEN p_tipo='DEPOSITO' THEN 'pago_admin' ELSE 'ajuste_saldo' END);
  INSERT INTO public.auditoria(usuario_id,usuario_nombre,accion)
  VALUES(p_admin_id,coalesce(nullif(btrim(v_admin.nombre),''),v_admin.usuario),
    CASE WHEN p_tipo='DEPOSITO' THEN 'Acreditó salario a ' ELSE 'Registró retiro de salario para ' END
    ||v_name||': $'||to_char(p_cantidad,'FM999999990.00')||' CUP. Referencia BattleCruiser: '||v_ref);

  UPDATE public.admin_operaciones_nomina_idempotencia
  SET saldo_antes=v_target.saldo,saldo_despues=v_after,transaccion_id=v_tx,
      completada=true,completado_en=now()
  WHERE idempotency_key=p_idempotency_key;
  RETURN jsonb_build_object('ok',true,'repetida',false,'usuario_id',p_usuario_id,
    'tipo',p_tipo,'cantidad',p_cantidad,'saldo_antes',v_target.saldo,
    'saldo_despues',v_after,'transaccion_id',v_tx,'referencia_externa',v_ref);
END;
$function$;

COMMIT;
