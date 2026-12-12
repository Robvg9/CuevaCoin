// Edge Function: verificar-codigo-correo
// -----------------------------------------------------------------------
// Punto 31 del roadmap: confirma el código de 6 dígitos que se mandó con
// enviar-codigo-verificacion, usando auth.verifyOtp() del lado del
// servidor (con un cliente propio, service_role, que se descarta al
// terminar la función) para NO tocar la sesión real de quien llama. Si el
// código es correcto, rec1én ahí marca perfiles.correo_verificado = true
// para la cuenta de quien llamó (identificada por su propio JWT, nunca
// por lo que mande el body). Esta es la Única vía para poner esa columna
// en true: el cliente ya no puede tocarla directo (ver migración
// verificacion_correo_31, REVOKE UPDATE).
//
// Body esperado: { codigo: string }
// Respuesta OK: { success: true }
// Respuesta error: { error: string }

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const authHeader = req.headers.get('Authorization')
    if (!authHeader) {
      return jsonResponse({ error: 'No autenticado' }, 401)
    }
    const supabaseAuth = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    })
    const { data: { user }, error: userError } = await supabaseAuth.auth.getUser()
    if (userError || !user) {
      return jsonResponse({ error: 'No autenticado' }, 401)
    }
    const {data:sessionAllowed,error:sessionError}=await supabaseAuth.rpc('cc_archived_actor_allowed')
    if(sessionError||sessionAllowed!==true)return jsonResponse({error:'Sesión revocada o cuenta inactiva'},403)

    const { codigo } = await req.json()
    if (!codigo || typeof codigo !== 'string' || !codigo.trim()) {
      return jsonResponse({ error: 'Escribe el código que te llegue por correo' }, 400)
    }

    const supabaseAdmin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY)

    const { data: perfil, error: perfilError } = await supabaseAdmin
      .from('perfiles')
      .select('id, correo, correo_verificado, estado')
      .eq('id', user.id)
      .single()
    if (perfilError || !perfil || perfil.estado !== 'activo') {
      return jsonResponse({ error: 'No se pudo verificar tu cuenta' }, 400)
    }
    if (!perfil.correo) {
      return jsonResponse({ error: 'No tienes un correo guardado para verificar' }, 400)
    }
    if (perfil.correo_verificado) {
      return jsonResponse({ error: 'Tu correo ya está verificado' }, 400)
    }

    // Cliente PROPIO y aparte (service_role) solo para validar el código.
    // La sesión que devuelve esta llamada vive nada más en esta función y
    // se descarta al terminar: nunca llega al navegador de quien llamó, así
    // que su sesión real (logueada como usuario@cuevacoin.local) no se toca
    // para nada.
    const clienteVerificacion = createClient(SUPABASE_URL, SERVICE_ROLE_KEY)
    const { error: verifyError } = await clienteVerificacion.auth.verifyOtp({
      email: perfil.correo,
      token: codigo.trim(),
      type: 'email',
    })
    if (verifyError) {
      console.error('Código de verificación inválido:', verifyError)
      return jsonResponse({ error: 'Código incorrecto o vencido, pide uno nuevo' }, 400)
    }

    const { error: updateError } = await supabaseAdmin
      .from('perfiles')
      .update({ correo_verificado: true })
      .eq('id', perfil.id)
    if (updateError) {
      console.error('Error marcando correo_verificado:', updateError)
      return jsonResponse({ error: 'El código era correcto pero no se pudo guardar, intenta de nuevo' }, 500)
    }

    return jsonResponse({ success: true }, 200)
  } catch (err) {
    console.error('Error inesperado en verificar-codigo-correo:', err)
    return jsonResponse({ error: 'Error inesperado en el servidor' }, 500)
  }
})
