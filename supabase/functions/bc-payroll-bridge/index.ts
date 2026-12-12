const BC_URL = "https://papxnkkjtkxsitcsvcme.supabase.co";
const BC_ANON_KEY = "sb_publishable_pczHaS1JDPGrEA31vdbOLg_1l2qFhbm";
const ALLOWED_ORIGINS = new Set(["https://battlecruiser.robvg9.workers.dev","https://bc-pr-224-battlecruiser.robvg9.workers.dev","https://ux-jornada-status-colors-transfer-modern-picker-battlecruiser.robvg9.workers.dev"]);
function corsHeaders(origin: string | null): HeadersInit {
  return { "Access-Control-Allow-Origin": origin && ALLOWED_ORIGINS.has(origin) ? origin : "null", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Max-Age": "600", "Vary": "Origin", "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
}
function response(status: number, body: Record<string, unknown>, origin: string | null): Response { return new Response(JSON.stringify(body), { status, headers: corsHeaders(origin) }); }
function fail(message: string, status = 400, origin: string | null = null): Response { return response(status, { ok: false, error: message }, origin); }
function requiredEnv(name: string): string { const value = Deno.env.get(name); if (!value) throw new Error("Falta configurar el servicio interno de CuevaCoin."); return value; }
async function fetchJson(url: string, init: RequestInit): Promise<any> {
  const result = await fetch(url, init); const raw = await result.text(); let data: any = null;
  try { data = raw ? JSON.parse(raw) : null; } catch (_) { data = { message: raw.slice(0, 500) }; }
  if (!result.ok) { const error = new Error(String(data?.message || data?.error_description || data?.error || "No se pudo completar la operación.")); (error as any).status = result.status; throw error; }
  return data;
}
async function bcRequest(path: string, token: string, body?: unknown): Promise<any> {
  return fetchJson(BC_URL + path, { method: body === undefined ? "GET" : "POST", headers: { "apikey": BC_ANON_KEY, "Authorization": "Bearer " + token, ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function ccRequest(path: string, body?: unknown): Promise<any> {
  const url = requiredEnv("SUPABASE_URL"); const service = requiredEnv("SUPABASE_SERVICE_ROLE_KEY");
  return fetchJson(url + path, { method: body === undefined ? "GET" : "POST", headers: { "apikey": service, "Authorization": "Bearer " + service, ...(body === undefined ? {} : { "Content-Type": "application/json" }), "Prefer": "return=representation" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function verifyOwner(token: string): Promise<{ id: string }> {
  const user = await bcRequest("/auth/v1/user", token); if (!user?.id) throw new Error("La sesión de BattleCruiser no es válida.");
  await bcRequest("/rest/v1/rpc/bc7_payroll_assert_admin", token, {}); return { id: String(user.id) };
}
async function getCcAdminId(): Promise<string> {
  const rows = await ccRequest("/rest/v1/perfiles?select=id&es_admin=eq.true&estado=eq.activo&limit=2");
  if (!Array.isArray(rows) || rows.length !== 1 || !rows[0]?.id) throw new Error("CuevaCoin debe tener exactamente un administrador activo para registrar nómina.");
  return String(rows[0].id);
}
async function getActiveDependent(profileId: string): Promise<any> {
  const rows = await ccRequest("/rest/v1/perfiles?select=id,nombre,usuario,es_dependiente,es_admin,estado&id=eq." + encodeURIComponent(profileId) + "&es_dependiente=eq.true&es_admin=eq.false&estado=eq.activo&limit=1");
  if (!Array.isArray(rows) || rows.length !== 1) throw new Error("La cuenta elegida no es una dependiente activa de CuevaCoin."); return rows[0];
}
// The exact CC profile comes only from an owner-authorized BattleCruiser
// context, never from an arbitrary profile UUID supplied by the browser.
async function archiveContext(token: string, bcId: string): Promise<any> {
  return bcRequest("/rest/v1/rpc/bc7_employee_archive_context", token, { p_usuario_id: bcId });
}
async function ccArchive(bcId: string, ccId: string, action: string, archiveId: string | null = null): Promise<any> {
  return ccRequest("/rest/v1/rpc/cc_bc_employee_archive", {
    p_admin_id: await getCcAdminId(), p_perfil_id: ccId, p_bc_usuario_id: bcId,
    p_accion: action, p_archivo_id: archiveId
  });
}
// Dedicated receipt key; never reuse or transmit a Supabase service-role key.
function archiveReceiptKey(): Uint8Array {
  const hex=requiredEnv("BC_ARCHIVE_RECEIPT_KEY");
  if(!/^[0-9a-f]{64}$/.test(hex))throw new Error("Puente de confirmación no configurado.");
  return Uint8Array.from(hex.match(/../g)!,part=>parseInt(part,16));
}
async function confirmCcResult(token:string,bcId:string,ccId:string,archiveId:string,action:"ARCHIVAR"|"FINALIZAR_RESTAURACION"|"LIBERAR_RESTAURACION",result:any):Promise<any>{
  const expected=action==="ARCHIVAR"?"archivado":"inactivo";
  if(result?.ok!==true||String(result?.perfil_id||"").toLowerCase()!==ccId.toLowerCase())throw new Error("CuevaCoin no confirmó el vínculo esperado.");
  if(action==="LIBERAR_RESTAURACION"){
    if(result.bc_restore_confirmed!==true||String(result.archivo_id||"").toLowerCase()!==archiveId.toLowerCase()||!["inactivo","activo"].includes(result.estado))throw new Error("CuevaCoin no confirmó la liberación exacta.");
  }else if(result.estado!==expected)throw new Error("CuevaCoin no confirmó el estado esperado.");
  const key=await crypto.subtle.importKey("raw",archiveReceiptKey(),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const message=["bc-cc-archive-v1",action,bcId.toLowerCase(),ccId.toLowerCase(),archiveId.toLowerCase()].join("|");
  const signature=await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(message));
  const proof=Array.from(new Uint8Array(signature),b=>b.toString(16).padStart(2,"0")).join("");
  const confirmed=await bcRequest("/rest/v1/rpc/bc_block_f_archive_receipt",token,{p_usuario_id:bcId,p_cc_perfil_id:ccId,p_archivo_id:archiveId,p_accion:action,p_receipt:proof});
  if(confirmed?.ok!==true)throw new Error("BattleCruiser no confirmó la recepción.");
  return confirmed;
}
async function coordinateArchive(token: string, bcId: string, reason: string | null, retryOnly = false): Promise<any> {
  let ctx = await archiveContext(token, bcId);
  if(ctx.cc_perfil_id)archiveReceiptKey();
  if (!ctx.archivado) {
    if (retryOnly) throw new Error("No hay archivado pendiente para esta cuenta.");
    if (ctx.estado_sync === "RESTAURANDO") throw new Error("Completa primero la restauración pendiente.");
    if (ctx.cc_perfil_id) await ccArchive(bcId, String(ctx.cc_perfil_id), "CONSULTAR");
    await bcRequest("/rest/v1/rpc/archivar_usuario", token, { p_usuario_id: bcId, p_motivo: reason });
    ctx = await archiveContext(token, bcId);
  }
  if (!ctx.archivado) throw new Error("BattleCruiser no confirmó el archivado.");
  if (!ctx.cc_perfil_id) return { ok: true, archivado: true, vinculado: false };
  if (!ctx.archivo_id || !["PENDIENTE","CONFIRMADO"].includes(ctx.estado_sync)) throw new Error("Falta el identificador del archivo coordinado.");
  const ccId = String(ctx.cc_perfil_id), archiveId = String(ctx.archivo_id);
  try {
    const result = await ccArchive(bcId, ccId, "ARCHIVAR", archiveId);
    await confirmCcResult(token,bcId,ccId,archiveId,"ARCHIVAR",result);
    return {ok:true,archivado:true,vinculado:true};
  } catch (error) {
    throw new Error("BattleCruiser archivado; sincronización CuevaCoin pendiente. Reintenta desde Archivados. " + String((error as any)?.message || error));
  }
}
async function releaseRestore(token:string,bcId:string,ccId:string,archiveId:string):Promise<void>{
  // Called only after BC accepted its restore receipt or returned RESTAURADO
  // in its owner-authorized exact context. Service-only CC acknowledgement.
  const acknowledged=await ccRequest("/rest/v1/rpc/cc_block_f_confirm_bc_restore",{p_perfil_id:ccId,p_bc_usuario_id:bcId,p_archivo_id:archiveId});
  await confirmCcResult(token,bcId,ccId,archiveId,"LIBERAR_RESTAURACION",acknowledged);
}
async function coordinateRestore(token: string, bcId: string): Promise<any> {
  const ctx=await archiveContext(token,bcId);
  if (!ctx.cc_perfil_id) {
    if (ctx.archivado) await bcRequest("/rest/v1/rpc/restaurar_usuario",token,{p_usuario_id:bcId});
    return {ok:true,restaurado:true,vinculado:false};
  }
  archiveReceiptKey();
  if (ctx.estado_sync==="RESTAURADO" && !ctx.archivado) {
    if(!ctx.archivo_id)throw new Error("Falta la operación de restauración.");
    await releaseRestore(token,bcId,String(ctx.cc_perfil_id),String(ctx.archivo_id));
    return {ok:true,restaurado:true,vinculado:true};
  }
  if (!ctx.archivo_id || !["CONFIRMADO","RESTAURANDO"].includes(ctx.estado_sync)) throw new Error("Completa primero el archivado coordinado.");
  const ccId=String(ctx.cc_perfil_id),archiveId=String(ctx.archivo_id);
  const params={p_usuario_id:bcId,p_cc_perfil_id:ccId,p_archivo_id:archiveId};
  await bcRequest("/rest/v1/rpc/bc7_employee_restore_transition",token,{...params,p_accion:"INICIAR"});
  try {
    const result=await ccArchive(bcId,ccId,"RESTAURAR",archiveId);
    if(result?.estado!=="inactivo")throw new Error("CuevaCoin no confirmó estado inactivo.");
    const finalized=await ccArchive(bcId,ccId,"FINALIZAR_RESTAURACION",archiveId);
    await confirmCcResult(token,bcId,ccId,archiveId,"FINALIZAR_RESTAURACION",finalized);
    await releaseRestore(token,bcId,ccId,archiveId);
    return {ok:true,restaurado:true,vinculado:true};
  } catch(error) {
    throw new Error("BattleCruiser restaurado como inactivo; sincronización pendiente. Reintenta sin activar. "+String((error as any)?.message||error));
  }
}
type PayrollPayload = { usuarioId: string; tipo: "DEPOSITO" | "RETIRO"; cantidad: number; motivo: string; key: string; reference: string };
function payrollReceiptKey(): Uint8Array {
  const hex=requiredEnv("BC_PAYROLL_RECEIPT_KEY");
  if(!/^[0-9a-f]{64}$/.test(hex))throw new Error("Confirmación segura de nómina no configurada.");
  return Uint8Array.from(hex.match(/../g)!,part=>parseInt(part,16));
}
function uuid(value:unknown):string {
  const id=String(value||"");
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))throw new Error("CuevaCoin devolvió un identificador inválido.");
  return id.toLowerCase();
}
function amountCents(value:unknown):number {
  const n=Number(value),cents=Math.round(n*100);
  if(!Number.isFinite(n)||!Number.isSafeInteger(cents)||n<=0||Math.abs(n-cents/100)>1e-7)throw new Error("CuevaCoin devolvió un importe inválido.");
  return cents;
}
async function callCcPayroll(payload: PayrollPayload): Promise<{result:any;adminId:string}> {
  const adminId = await getCcAdminId();
  const result=await ccRequest("/rest/v1/rpc/admin_operar_nomina_integrado", { p_admin_id: adminId, p_usuario_id: payload.usuarioId, p_tipo: payload.tipo, p_cantidad: payload.cantidad, p_motivo: payload.motivo, p_idempotency_key: payload.key, p_referencia_externa: payload.reference });
  return {result,adminId};
}
async function signPayrollReceipt(ownerId:string,operationId:string,payload:PayrollPayload,adminId:string,result:any):Promise<string> {
  const ccId=uuid(payload.usuarioId),opId=uuid(operationId),owner=uuid(ownerId),key=uuid(payload.key);
  const tx=uuid(result?.transaccion_id),cents=amountCents(payload.cantidad);
  if(result?.ok!==true||uuid(result.usuario_id)!==ccId||result.tipo!==payload.tipo
     ||amountCents(result.cantidad)!==cents||String(result.referencia_externa)!==payload.reference){
    throw new Error("CuevaCoin no confirmó la operación salarial esperada.");
  }
  const rows=await ccRequest("/rest/v1/admin_operaciones_nomina_idempotencia?select=idempotency_key,admin_id,usuario_id,tipo,cantidad,referencia_externa,transaccion_id,completada&idempotency_key=eq."+encodeURIComponent(key)+"&limit=2");
  if(!Array.isArray(rows)||rows.length!==1)throw new Error("Falta el registro durable de la operación salarial en CuevaCoin.");
  const row=rows[0];
  if(uuid(row.idempotency_key)!==key||uuid(row.admin_id)!==uuid(adminId)||uuid(row.usuario_id)!==ccId
     ||row.tipo!==payload.tipo||amountCents(row.cantidad)!==cents
     ||String(row.referencia_externa)!==payload.reference||uuid(row.transaccion_id)!==tx||row.completada!==true){
    throw new Error("El registro durable de CuevaCoin no coincide con la solicitud salarial.");
  }
  const action=payload.tipo==="DEPOSITO"?"CREDIT":"WITHDRAWAL";
  const message=["bc-cc-payroll-v1",action,opId,owner,ccId,payload.tipo,String(cents),key,String(payload.reference),tx].join("|");
  const hmacKey=await crypto.subtle.importKey("raw",payrollReceiptKey(),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const signature=await crypto.subtle.sign("HMAC",hmacKey,new TextEncoder().encode(message));
  return Array.from(new Uint8Array(signature),b=>b.toString(16).padStart(2,"0")).join("");
}
async function setBcRetry(token: string, kind: "credit" | "withdrawal", id: string, message: string): Promise<void> {
  const name = kind === "credit" ? "bc7_payroll_retry_credit" : "bc7_payroll_retry_withdrawal";
  const args = kind === "credit" ? { p_salary_id: id, p_error: message.slice(0, 500) } : { p_gasto_id: id, p_error: message.slice(0, 500) };
  try { await bcRequest("/rest/v1/rpc/" + name, token, args); } catch (_) { /* operation remains reconcilable with its original idempotency key */ }
}
async function creditSalary(token: string, salaryId: string, ownerId:string): Promise<any> {
  const prepared = await bcRequest("/rest/v1/rpc/bc7_payroll_begin_credit", token, { p_salary_id: salaryId });
  if (prepared?.ya_pagado) return { ok: true, ya_pagado: true, id: salaryId, transaccion_id: prepared.transaccion_id };
  try {
    payrollReceiptKey(); // Fail closed before CuevaCoin changes a balance.
    const payload:PayrollPayload={ usuarioId: String(prepared.cc_perfil_id), tipo: "DEPOSITO", cantidad: Number(prepared.monto), motivo: String(prepared.motivo), key: String(prepared.idempotency_key), reference: String(prepared.referencia_externa) };
    const {result,adminId}=await callCcPayroll(payload);
    const receipt=await signPayrollReceipt(ownerId,salaryId,payload,adminId,result);
    const finalized = await bcRequest("/rest/v1/rpc/bc7_payroll_finish_credit", token, { p_salary_id: salaryId, p_cc_transaccion_id: result.transaccion_id,p_receipt:receipt });
    return { ok: true, ...result, battlecruiser: finalized };
  } catch (error) { await setBcRetry(token, "credit", salaryId, String((error as any)?.message || error)); throw error; }
}
async function withdrawSalary(token: string, expenseId: string, ownerId:string): Promise<any> {
  const prepared = await bcRequest("/rest/v1/rpc/bc7_payroll_begin_withdrawal", token, { p_gasto_id: expenseId });
  if (prepared?.ya_aplicado) return { ok: true, ya_aplicado: true, id: expenseId, transaccion_id: prepared.transaccion_id };
  try {
    payrollReceiptKey(); // Fail closed before CuevaCoin changes a balance.
    const payload:PayrollPayload={ usuarioId: String(prepared.cc_perfil_id), tipo: "RETIRO", cantidad: Number(prepared.monto), motivo: String(prepared.motivo), key: String(prepared.idempotency_key), reference: String(prepared.referencia_externa) };
    const {result,adminId}=await callCcPayroll(payload);
    const receipt=await signPayrollReceipt(ownerId,expenseId,payload,adminId,result);
    const finalized = await bcRequest("/rest/v1/rpc/bc7_payroll_finish_withdrawal", token, { p_gasto_id: expenseId, p_cc_transaccion_id: result.transaccion_id,p_receipt:receipt });
    return { ok: true, ...result, battlecruiser: finalized };
  } catch (error) { await setBcRetry(token, "withdrawal", expenseId, String((error as any)?.message || error)); throw error; }
}
Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (req.method !== "POST") return fail("Método no permitido.", 405, origin);
  if (!origin || !ALLOWED_ORIGINS.has(origin)) return fail("Origen no autorizado.", 403, origin);
  const match = (req.headers.get("authorization") || "").match(/^Bearer\s+(\S+)$/i);
  if (!match) return fail("Se requiere la sesión de BattleCruiser.", 401, origin);
  let body: any; try { body = await req.json(); } catch (_) { return fail("Solicitud JSON inválida.", 400, origin); }
  if (!body || typeof body.action !== "string") return fail("Acción inválida.", 400, origin);
  try {
    const owner=await verifyOwner(match[1]);
    switch (body.action) {
      case "archive_employee": {
        const id=String(body.bc_usuario_id||"");if(!id)return fail("Falta seleccionar el usuario.",400,origin);
        return response(200,await coordinateArchive(match[1],id,typeof body.motivo==="string"?body.motivo.slice(0,500):null),origin);
      }
      case "restore_employee": {
        const id=String(body.bc_usuario_id||"");if(!id)return fail("Falta seleccionar el usuario.",400,origin);
        return response(200,await coordinateRestore(match[1],id),origin);
      }
      case "retry_employee_sync": {
        const id=String(body.bc_usuario_id||"");if(!id)return fail("Falta seleccionar el usuario.",400,origin);
        const ctx=await archiveContext(match[1],id);
        if(ctx.estado_sync==="RESTAURANDO"||(ctx.estado_sync==="RESTAURADO"&&ctx.cc_perfil_id&&ctx.archivo_id))return response(200,await coordinateRestore(match[1],id),origin);
        if(ctx.archivado)return response(200,await coordinateArchive(match[1],id,null,true),origin);
        return response(200,{ok:true,sin_pendientes:true},origin);
      }
      case "list_dependents": {
        const rows = await ccRequest("/rest/v1/perfiles?select=id,nombre,usuario,es_dependiente,estado&es_dependiente=eq.true&es_admin=eq.false&estado=eq.activo&order=nombre.asc");
        return response(200, { ok: true, dependents: rows }, origin);
      }
      case "save_mapping": {
        const bcId = String(body.bc_usuario_id || ""); const ccId = String(body.cc_perfil_id || "");
        if (!bcId || !ccId) return fail("Selecciona ambas cuentas antes de guardar el vínculo.", 400, origin);
        const ctx=await archiveContext(match[1],bcId);
        if(ctx.archivado||ctx.estado_sync==="RESTAURANDO")throw new Error("La cuenta no está disponible para vincular.");
        if(ctx.cc_perfil_id&&ctx.cc_perfil_id!==ccId)throw new Error("El vínculo confirmado requiere una corrección coordinada con CuevaCoin; no puede sustituirse directamente.");
        await getActiveDependent(ccId);
        const saved = await bcRequest("/rest/v1/rpc/bc7_payroll_set_mapping", match[1], { p_bc_usuario_id: bcId, p_cc_perfil_id: ccId });
        // Register the confirmed pair on CC. If this second operation fails,
        // the exact mapping remains visible in BC and the owner can retry.
        await ccArchive(bcId,ccId,"VINCULAR");
        return response(200, { ok: true, mapping: saved }, origin);
      }
      case "credit_salary": { const id = String(body.salary_id || ""); if (!id) return fail("Falta el identificador del salario.", 400, origin); return response(200, await creditSalary(match[1], id,owner.id), origin); }
      case "withdraw_salary": { const id = String(body.expense_id || ""); if (!id) return fail("Falta el identificador del gasto salarial.", 400, origin); return response(200, await withdrawSalary(match[1], id,owner.id), origin); }
      case "set_mode": {
        if (!["MANUAL", "AUTOMATICO"].includes(body.mode)) return fail("Modo inválido.", 400, origin);
        const saved = await bcRequest("/rest/v1/rpc/bc7_payroll_set_mode", match[1], { p_modo: body.mode });
        return response(200, { ok: true, settings: saved }, origin);
      }
      case "process_automatic": {
        const settings = await bcRequest("/rest/v1/rpc/bc7_payroll_get_settings", match[1], {});
        if (settings?.modo_pago !== "AUTOMATICO") return response(200, { ok: true, skipped: true, reason: "MANUAL" }, origin);
        const salaries = await bcRequest("/rest/v1/rpc/bc7_payroll_list_salaries", match[1], {});
        const ready = (Array.isArray(salaries) ? salaries : []).filter((x: any) => x.estado === "LISTO_PARA_PAGO" && x.cc_vinculado);
        const results: any[] = [];
        for (const salary of ready) { try { results.push(await creditSalary(match[1], String(salary.id),owner.id)); } catch (error) { results.push({ ok: false, id: salary.id, error: String((error as any)?.message || error) }); } }
        return response(200, { ok: results.every((x: any) => x.ok), processed: results.length, results }, origin);
      }
      default: return fail("Acción no reconocida.", 400, origin);
    }
  } catch (error) {
    const status = Number((error as any)?.status || 400); const safeStatus = status === 401 ? 401 : status === 403 ? 403 : status >= 500 ? 502 : 400;
    return fail(String((error as any)?.message || "No se pudo completar la operación."), safeStatus, origin);
  }
});
