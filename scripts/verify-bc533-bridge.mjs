// Execute the actual Edge entrypoint against deterministic isolated HTTP
// doubles. No network, production credentials, or production accounts.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import vm from 'node:vm';
import {webcrypto,createHmac} from 'node:crypto';
const receiptKey='42'.repeat(32);
const code=stripTypeScriptTypes(readFileSync('supabase/functions/bc-payroll-bridge/index.ts','utf8'),{mode:'strip'});
const owner='owner-token',worker='worker-token',bc='11111111-1111-4111-8111-111111111111',cc='22222222-2222-4222-8222-222222222222',job='33333333-3333-4333-8333-333333333333';
const origin='https://battlecruiser.robvg9.workers.dev';
function fixture(configured=true){
 let handler,archived=false,sync=null,ccState='activo',failArchive=false,failRestore=false,wrongProfile=false,failAck=false,released=false;
 const calls=[];
 const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json'}});
 const fetch=async(url,init)=>{
  const u=new URL(url),body=init.body?JSON.parse(init.body):null,token=init.headers.Authorization,fn=u.pathname.split('/').pop();
  calls.push({fn,body,token});
  if(fn==='user')return json({id:'qa-actor'});
  if(fn==='bc7_payroll_assert_admin')return token==='Bearer '+owner?json(null):json({message:'denied'},403);
  if(fn==='bc7_employee_archive_context')return json({usuario_id:bc,archivado:archived,cc_perfil_id:cc,estado_sync:sync,archivo_id:sync?job:null});
  if(fn==='archivar_usuario'){assert.equal(body.p_usuario_id,bc);archived=true;sync='PENDIENTE';return json(null);}
  if(fn==='bc_block_f_archive_receipt'){assert.equal(body.p_usuario_id,bc);assert.equal(body.p_cc_perfil_id,cc);assert.equal(body.p_archivo_id,job);assert.equal(token,'Bearer '+owner);const action=body.p_accion;assert.ok(['ARCHIVAR','FINALIZAR_RESTAURACION','LIBERAR_RESTAURACION'].includes(action));assert.equal(body.p_receipt,createHmac('sha256',Buffer.from(receiptKey,'hex')).update(['bc-cc-archive-v1',action,bc,cc,job].join('|')).digest('hex'));if(action==='LIBERAR_RESTAURACION'){assert.equal(sync,'RESTAURADO');released=true;}else sync=action==='ARCHIVAR'?'CONFIRMADO':'RESTAURADO';return json({ok:true});}
  if(fn==='bc7_employee_restore_transition'){assert.equal(body.p_archivo_id,job);assert.equal(body.p_accion,'INICIAR');archived=false;sync='RESTAURANDO';return json({ok:true});}
  if(fn==='perfiles'){assert.equal(token,'Bearer fake-service');return json([{id:'qa-cc-admin'}]);}
  if(fn==='cc_block_f_confirm_bc_restore'){
   assert.equal(token,'Bearer fake-service');assert.equal(sync,'RESTAURADO');assert.deepEqual(body,{p_perfil_id:cc,p_bc_usuario_id:bc,p_archivo_id:job});
   if(failAck){failAck=false;return json({message:'QA acknowledgement offline'},503);}
   return json({ok:true,perfil_id:cc,archivo_id:job,estado:ccState,bc_restore_confirmed:true});
  }
  if(fn==='cc_bc_employee_archive'){
   assert.equal(token,'Bearer fake-service');assert.equal(body.p_perfil_id,cc);assert.equal(body.p_bc_usuario_id,bc);
   if(body.p_accion==='CONSULTAR')return json({ok:true,estado:ccState});
   assert.equal(body.p_archivo_id,job);
   if(body.p_accion==='ARCHIVAR'){if(failArchive){failArchive=false;return json({message:'QA offline'},503);}ccState='archivado';}
   if(body.p_accion==='RESTAURAR'){if(failRestore){failRestore=false;return json({message:'QA offline'},503);}ccState='inactivo';}
   return json({ok:true,estado:ccState,perfil_id:wrongProfile?'wrong-profile':cc});
  }
  throw Error('Unexpected HTTP operation: '+fn);
 };
 vm.runInNewContext(code,{Deno:{serve:fn=>{handler=fn;},env:{get:key=>key==='BC_ARCHIVE_RECEIPT_KEY'?(configured?receiptKey:undefined):key==='SUPABASE_URL'?'https://cc.invalid':'fake-service'}},fetch,Request,Response,Headers,URL,console,crypto:webcrypto,TextEncoder,Uint8Array});
 async function call(action,extra={},token=owner,source=origin){
  const r=await handler(new Request('https://cc.invalid/bridge',{method:'POST',headers:{origin:source,authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({action,bc_usuario_id:bc,...extra})}));
  return {status:r.status,body:await r.json()};
 }
 return {call,calls,get state(){return {archived,sync,ccState};},failArchive(){failArchive=true;},failRestore(){failRestore=true;},wrongProfile(){wrongProfile=true;},failAck(){failAck=true;},get released(){return released;}};
}
{
 const x=fixture();const denied=await x.call('archive_employee',{},worker);
 assert.equal(denied.status,403);assert.deepEqual(x.calls.map(c=>c.fn),['user','bc7_payroll_assert_admin']);
 const badOrigin=await x.call('archive_employee',{},owner,'https://untrusted.invalid');assert.equal(badOrigin.status,403);
}
{
 const x=fixture();x.failArchive();
 const first=await x.call('archive_employee',{cc_perfil_id:'forged-profile'});
 assert.equal(first.body.ok,false);assert.match(first.body.error,/sincronización CuevaCoin pendiente/);
 assert.deepEqual(x.state,{archived:true,sync:'PENDIENTE',ccState:'activo'});
 const retry=await x.call('retry_employee_sync');assert.equal(retry.body.ok,true);
 assert.deepEqual(x.state,{archived:true,sync:'CONFIRMADO',ccState:'archivado'});
 assert.equal(x.calls.filter(c=>c.fn==='archivar_usuario').length,1);
 x.failRestore();
 const partial=await x.call('restore_employee');assert.equal(partial.body.ok,false);
 assert.deepEqual(x.state,{archived:false,sync:'RESTAURANDO',ccState:'archivado'});
 const restored=await x.call('retry_employee_sync');assert.equal(restored.body.ok,true);
 assert.deepEqual(x.state,{archived:false,sync:'RESTAURADO',ccState:'inactivo'});
}
{
 const x=fixture();const r=await x.call('save_mapping',{cc_perfil_id:'forged-profile'});
 assert.equal(r.body.ok,false);assert.match(r.body.error,/corrección coordinada/);
 assert.ok(!x.calls.some(c=>c.fn==='bc7_payroll_set_mapping'||c.fn==='cc_bc_employee_archive'));
}
{
 const x=fixture(false);const r=await x.call('archive_employee');assert.equal(r.body.ok,false);
 assert.ok(!x.calls.some(c=>c.fn==='archivar_usuario'||c.fn==='cc_bc_employee_archive'));
}
{
 const x=fixture();x.wrongProfile();const r=await x.call('archive_employee');assert.equal(r.body.ok,false);
 assert.ok(!x.calls.some(c=>c.fn==='bc_block_f_archive_receipt'));
}
{
 const x=fixture();assert.equal((await x.call('archive_employee')).body.ok,true);x.failAck();
 const partial=await x.call('restore_employee');assert.equal(partial.body.ok,false);assert.equal(x.state.sync,'RESTAURADO');assert.equal(x.released,false);
 const retry=await x.call('retry_employee_sync');assert.equal(retry.body.ok,true);assert.equal(x.released,true);
 assert.equal(x.calls.filter(c=>c.fn==='cc_bc_employee_archive'&&c.body.p_accion==='FINALIZAR_RESTAURACION').length,1);
 console.log('F03_EDGE_RECIPROCAL_ACK_RETRY_PASS');
}
console.log('F02_EDGE_RECEIPT_PASS: exact response binding, HMAC, missing key fails closed, wrong profile rejected');
console.log('BC533_EDGE_BRIDGE_PASS: owner gate, exact mapping, forged ID rejected, archive and restore retry, remap blocked');
