// Edge Function: enviar-codigo-verificacion
// -----------------------------------------------------------------------
// Punto 31 del roadmap: manda un código de 6 dígitos al correo real que la
// trabajadora/admin ya guardó en su perfil (columna perfiles.correo), para
// verificarlo una sola vez. Usa el sistema nativo de Supabase Auth
// (auth.signInWithOtp) para mandar el correo, así queda dentro del
// servicio gratis propio de Supabase, sin proveedor externo. No usa la
// sesión del que llama para nada de auth: solo dispara el envío.
//
// Además lleva su propio control del límite de 2 correos/hora del
// proyecto (tabla verificacion_correo_envios) para poder avisar cuánto
// falta para el próximo envío disponible, en vez de un error genérico.
//
// Body esperado: (vacío, no hace falta nada, lee el correo del propio
// perfil del que llama)
// Respuesta OK: { success: true }
// Respuesta con límite: { error: 'rate_limited', proximoEnvioEn: isoString }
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

// Límite propio: mismo límite real que Supabase (2 correos/hora,
// proyecto entero), calculado nosotros mismos para poder avisar el
// tiempo exacto que falta, ya que Supabase no lo devuelve.
const LIMITE_CORREOS_POR_HORA = 2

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

    const supabaseAdmin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY)

    const { data: perfil, error: perfilError } = await supabaseAdmin
      .from('perfiles')
      .select('id, correo, correo_verificado, estado')
      .eq('id', user.id)
      .single()
    if (perfilError || !perfil || perfil.estado !== 'activo') {
      return jsonResponse({ error: 'No se pudo verificar tu cuenta' }, 400)
    }
    if (!perfil.correo || !String(perfil.correo).trim()) {
      return jsonResponse({ error: 'Primero guarda tu correo en Datos Personales' }, 400)
    }
    if (perfil.correo_verificado) {
      return jsonResponse({ error: 'Tu correo ya está verificado' }, 400)
    }

    // Revisar el límite de 2/hora ANTES de intentar mandar, calculando
    // nosotros mismos cuándo se libera el próximo cupo.
    const haceUnaHora = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    const { data: enviosRecientes, error: enviosError } = await supabaseAdmin
      .from('verificacion_correo_envios')
      .select('enviado_en')
      .gte('enviado_en', haceUnaHora)
      .order('enviado_en', { ascending: true })
    if (enviosError) {
      console.error('Error revisando envíos recientes:', enviosError)
    }
    if (enviosRecientes && enviosRecientes.length >= LIMITE_CORREOS_POR_HORA) {
      const masAntiguo = new Date(enviosRecientes[0].enviado_en)
      const proximoEnvioEn = new Date(masAntiguo.getTime() + 60 * 60 * 1000)
      return jsonResponse({ error: 'rate_limited', proximoEnvioEn: proximoEnvioEn.toISOString() }, 429)
    }

    const { error: otpError } = await supabaseAdmin.auth.signInWithOtp({
      email: perfil.correo,
      options: { shouldCreateUser: true },
    })
    if (otpError) {
      console.error('Error mandando OTP de verificación:', otpError)
      // Si Supabase igual nos rechaza por su propio límite interno (por si
      // nuestro conteo y el suyo se desincronizan), devolver el mismo
      // formato de rate_limited con una estimación de 1 hora.
      if (String(otpError.message || '').toLowerCase().includes('rate limit')) {
        const proximoEnvioEn = new Date(Date.now() + 60 * 60 * 1000)
        return jsonResponse({ error: 'rate_limited', proximoEnvioEn: proximoEnvioEn.toISOString() }, 429)
      }
      return jsonResponse({ error: 'No se pudo enviar el código, intenta de nuevo' }, 500)
    }

    const { error: registroError } = await supabaseAdmin
      .from('verificacion_correo_envios')
      .insert({ usuario_id: perfil.id })
    if (registroError) console.error('Error registrando el envío:', registroError)

    return jsonResponse({ success: true }, 200)
  } catch (err) {
    console.error('Error inesperado en enviar-codigo-verificacion:', err)
    return jsonResponse({ error: 'Error inesperado en el servidor' }, 500)
  }
})
