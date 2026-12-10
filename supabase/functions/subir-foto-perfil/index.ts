// Edge Function: subir-foto-perfil
// -----------------------------------------------------------------------
// Sube la foto de perfil de la trabajadora/admin que llama y actualiza
// perfiles.foto_url. Existe porque la subida DIRECTA desde el navegador
// (supabaseClient.storage.from('fotos-perfil').upload(...)) venía fallando
// de forma persistente con "new row violates row-level security policy"
// (status 403) a pesar de que la policy y el path están bien armados
// (verificado línea por línea con SQL, incluso simulando el JWT exacto
// contra la policy: el chequeo da TRUE). La causa real de por qué el
// navegador no lograba autenticarse como 'authenticated' en esa llamada
// puntual de Storage nunca se pudo confirmar del todo (posible bug/
// particularidad de supabase-js en este entorno) — en vez de seguir
// perdiendo sesiones enteras adivinando esa causa, se decidió sacar la
// subida del camino de RLS por completo: esta función valida el JWT de
// quien llama (igual que enviar-push y transferir-saldo) y usa
// service_role para subir el archivo y actualizar el perfil, sin
// depender de que el navegador logre autenticarse correctamente ante
// Storage.
//
// Body esperado (JSON): { archivo_base64: string, contentType?: string }
// archivo_base64: el JPEG recortado (600x600, calidad 0.85 del frontend),
// codificado en base64 SIN el prefijo "data:image/jpeg;base64,".
// Respuesta OK: { success: true, publicUrl: string }
// Respuesta error: { error: string }  (siempre con status != 200)
//
// Quién puede llamarla: cualquier usuario autenticado, SOLO para su
// propia foto (no hay caso de uso para que un admin suba la foto de
// otro, a diferencia de enviar-push).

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

// Límite generoso pero real: el frontend recorta a 600x600 JPEG q0.85, que
// pesa normalmente unos cientos de KB. 8MB en base64 de sobra para eso,
// muy por debajo del límite del bucket (5MB en bytes reales, ~6.7MB en
// base64) para dar margen de error sin dejar la puerta abierta a subir
// archivos gigantes disfrazados.
const MAX_BASE64_CHARS = 8 * 1024 * 1024

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    // 1. Identificar quién llama con su propio JWT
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

    // 2. Validar el body
    const body = await req.json().catch(() => ({}))
    const { archivo_base64, contentType } = body
    if (!archivo_base64 || typeof archivo_base64 !== 'string') {
      return jsonResponse({ error: 'Falta archivo_base64' }, 400)
    }
    if (archivo_base64.length > MAX_BASE64_CHARS) {
      return jsonResponse({ error: 'La foto es demasiado pesada' }, 400)
    }
    const mimeType = (typeof contentType === 'string' && contentType.startsWith('image/')) ? contentType : 'image/jpeg'

    let bytes: Uint8Array
    try {
      const binario = atob(archivo_base64)
      bytes = new Uint8Array(binario.length)
      for (let i = 0; i < binario.length; i++) bytes[i] = binario.charCodeAt(i)
    } catch (err) {
      console.error('Error decodificando base64:', err)
      return jsonResponse({ error: 'La foto no llegó en un formato válido' }, 400)
    }
    if (bytes.length === 0) {
      return jsonResponse({ error: 'La foto llegó vacía' }, 400)
    }

    // 3. Subir con service_role (ignora RLS a propósito — la autorización
    //    real ya se validó arriba: solo puede subir SU PROPIA foto, la
    //    ruta se arma con user.id, nunca con un id que venga del body).
    const supabaseAdmin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY)
    const {data:caller,error:callerError}=await supabaseAdmin.from('perfiles').select('estado').eq('id',user.id).maybeSingle()
    if(callerError||caller?.estado!=='activo')return jsonResponse({error:'Cuenta no activa'},403)
    const rutaArchivo = `${user.id}/perfil.jpg`

    const { error: errorSubida } = await supabaseAdmin
      .storage
      .from('fotos-perfil')
      .upload(rutaArchivo, bytes, { upsert: true, contentType: mimeType })
    if (errorSubida) {
      console.error('Error subiendo foto (service_role):', errorSubida)
      return jsonResponse({ error: 'No se pudo subir la foto al almacenamiento' }, 500)
    }

    const { data: { publicUrl } } = supabaseAdmin
      .storage
      .from('fotos-perfil')
      .getPublicUrl(rutaArchivo)

    const { error: errorUpdate } = await supabaseAdmin
      .from('perfiles')
      .update({ foto_url: publicUrl })
      .eq('id', user.id)
    if (errorUpdate) {
      console.error('Error actualizando foto_url:', errorUpdate)
      return jsonResponse({ error: 'La foto se subió pero no se pudo guardar en tu perfil' }, 500)
    }

    return jsonResponse({ success: true, publicUrl }, 200)
  } catch (err) {
    console.error('Error inesperado en subir-foto-perfil:', err)
    return jsonResponse({ error: 'Error inesperado en el servidor' }, 500)
  }
})
