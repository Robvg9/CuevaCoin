// Edge Function: enviar-push
// -----------------------------------------------------------------------
// Manda una notificación push de verdad a todos los dispositivos suscritos
// de un usuario (tabla push_suscripciones), usando el protocolo Web Push
// (RFC 8291/8292) vía la librería jsr:@negrel/webpush.
//
// Body esperado (JSON): { usuario_id: string, titulo?: string, mensaje: string, url?: string, tipo_evento?: string }
// tipo_evento (punto 23, preferencias de notificaciones): uno de
// 'ajuste_saldo' | 'retiro_aprobado' | 'retiro_rechazado' |
// 'retiro_tiempo_avisado' | 'transferencia_recibida' | 'mensaje_chat' |
// 'solicitud_retiro' | 'sugerencia' | 'cambio_correo_aprobado' |
// 'cambio_correo_rechazado' | 'pago_admin' | 'solicitud_cambio_correo' |
// 'anuncio'.
// v7 (fix E9/A2 - 2026-08-07): la lista original (v1-v6) solo tenía los
// primeros 6 valores. El cliente (index.html) ya mandaba los otros 6 desde
// hace varias tandas (retiro-form, dar-bono/pagar-salario, sugerencias,
// solicitudes de cambio de correo), y el servidor los rechazaba con 400
// "tipo_evento inválido" - eso rompía en silencio el push de solicitudes
// de retiro (A2) y de pago de salario/bono (A1), entre otros, porque el
// catch() del cliente solo loguea en consola, no avisa al usuario. Se
// amplía la lista para incluir TODOS los tipo_evento que el cliente ya usa
// hoy (confirmado por grep directo en index.html, no adivinado).
// v8 (2026-08-09, fix bug crítico #1 "notificaciones rotas"): se sumó
// 'anuncio' a la lista - el cliente empezó a mandarlo recién ahora (antes
// enviar-anuncio-form ni siquiera llamaba a esta función), pero como
// tipo_evento no estaba en la lista el servidor lo hubiera rechazado con
// 400 igual que pasó con los otros 6 en v7. También se agregó una nueva
// forma de autorización: un trabajador (no admin) puede mandarle push a
// OTRO trabajador para tipo_evento='mensaje_chat' si puede probarse que
// acaba de mandar un mensaje al chat GRUPAL (mismo criterio de "últimos
// 30 segundos" que la policy RLS "notificar mensaje chat grupal" de la
// tabla notificaciones) - antes de esto, sendGrupalMessage() en el
// cliente ni siquiera intentaba notificar a nadie, así que este caso es
// nuevo, no una regla que estuviera fallando en silencio.
// Si se mandó tipo_evento, se revisa perfiles.preferencias_notificaciones
// del usuario_id destino antes de mandar el push; si ese usuario desactivó
// ese tipo de evento, la función NO manda el push (mensaje.leida en la
// tabla notificaciones no se ve afectado, eso lo maneja quien llama a esta
// función por separado). Si no se manda tipo_evento (compatibilidad con
// llamadas viejas), se manda el push igual, sin filtrar.
// Respuesta OK: { enviados: number, total: number, errores: string[] }
// Respuesta error: { error: string }  (siempre con status != 200)
//
// Quién puede llamarla:
// - El admin puede mandarle push a CUALQUIER usuario.
// - Un trabajador puede mandarse push a sí mismo.
// - v5 (fix bug B2 — 2026-08-02): un trabajador TAMBIÉN puede mandarle
//   push al administrador (ej: "me escribió por el chat").
// - NUEVO en v6 (punto 38b, 2026-08-03): un trabajador TAMBIÉN puede
//   mandarle push a OTRO trabajador, pero SOLO si ya existe una
//   transferencia de saldo entre ambos (mismo criterio exacto que la
//   policy RLS "chat_privado_insertar" de la tabla chat: se busca en
//   transacciones una fila con usuario_id = quien llama Y
//   contraparte_id = el destino Y tipo = 'transferencia'). Como
//   transferir-saldo siempre inserta una fila para CADA lado con el otro
//   como contraparte_id, con revisar un solo sentido alcanza para cubrir
//   la relación completa. Esto habilita el push real del chat PRIVADO
//   punto 38b (antes de v6, solo se podía insertar el mensaje en la
//   tabla "chat" — el push llegaba con 403 igual que pasaba con el chat
//   de soporte antes del fix B2).
// - NUEVO en v8 (2026-08-09): un trabajador TAMBIÉN puede mandarle push a
//   OTRO trabajador si tipo_evento='mensaje_chat' Y mandó un mensaje al
//   chat grupal en los últimos 30 segundos (chat grupal es visible para
//   todos, no hay nada nuevo que se esté exponiendo).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import * as webpush from 'jsr:@negrel/webpush@0.5.0'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

// Llaves VAPID en formato JWK, que es lo que pide @negrel/webpush.
// SON LAS MISMAS llaves cuya parte pública está en cuevacoin.html como
// VAPID_PUBLIC_KEY (ahí en formato "raw" base64url porque así lo pide la
// PushManager.subscribe() del navegador) — deben ser el mismo par o el
// navegador y el servidor no se van a entender. Generadas una sola vez el
// 2026-08-02 (ver punto 13a del TXT maestro), NUNCA regenerar sin también
// cambiar VAPID_PUBLIC_KEY en el frontend y limpiar las suscripciones
// viejas (quedarían firmadas con la llave equivocada).
// La PRIVADA solo vive aquí, del lado servidor. Nunca va al frontend.
const VAPID_KEYS_JSON = {
  publicKey: {
    kty: 'EC',
    crv: 'P-256',
    x: 'tzv7BV87t5JS38HOFS0v6aejuIo4JCoUtWomvI5m7Y0',
    y: '0kJ1XvoGzafQC2y3YLGBR5fIkbrZiekb1yhHl-AoHuo',
    ext: true,
  },
  privateKey: {
    kty: 'EC',
    crv: 'P-256',
    x: 'tzv7BV87t5JS38HOFS0v6aejuIo4JCoUtWomvI5m7Y0',
    y: '0kJ1XvoGzafQC2y3YLGBR5fIkbrZiekb1yhHl-AoHuo',
    d: 'jLhpTfQ-igIxgQHyqw_LyG6lfJyTTKzUUJhVtjPbreA',
    ext: true,
  },
}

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

// El ApplicationServer se arma una sola vez por instancia "caliente" de la
// función (no en cada request) porque importar las llaves es trabajo
// criptográfico real, no hace falta repetirlo en cada notificación.
let appServerPromise: Promise<webpush.ApplicationServer> | null = null
function getAppServer() {
  if (!appServerPromise) {
    appServerPromise = webpush.importVapidKeys(VAPID_KEYS_JSON).then((vapidKeys) =>
      webpush.ApplicationServer.new({
        contactInformation: 'mailto:cuevacoin.soporte@example.com',
        vapidKeys,
      })
    )
  }
  return appServerPromise
}

// v8: se sumó 'anuncio' a la lista completa de tipo_evento realmente
// usados por el cliente hoy (confirmado con grep de "tipo_evento:" en
// index.html).
const TIPOS_EVENTO_VALIDOS = new Set([
  'ajuste_saldo',
  'retiro_aprobado',
  'retiro_rechazado',
  'retiro_tiempo_avisado',
  'transferencia_recibida',
  'mensaje_chat',
  'solicitud_retiro',
  'sugerencia',
  'cambio_correo_aprobado',
  'cambio_correo_rechazado',
  'pago_admin',
  'solicitud_cambio_correo',
  'anuncio',
])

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
    const { usuario_id, titulo, mensaje, url, tipo_evento } = body
    if (!usuario_id || typeof usuario_id !== 'string') {
      return jsonResponse({ error: 'Falta usuario_id' }, 400)
    }
    if (!mensaje || typeof mensaje !== 'string' || !mensaje.trim()) {
      return jsonResponse({ error: 'Falta el mensaje' }, 400)
    }
    if (tipo_evento !== undefined && !TIPOS_EVENTO_VALIDOS.has(tipo_evento)) {
      return jsonResponse({ error: 'tipo_evento inválido' }, 400)
    }

    // 3. A partir de aquí, service_role (ignora RLS a propósito, la
    //    autorización real ya se validó/se valida abajo con código).
    const supabaseAdmin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY)

    const { data: llamante, error: llamanteError } = await supabaseAdmin
      .from('perfiles')
      .select('es_admin, estado')
      .eq('id', user.id)
      .single()
    if (llamanteError || !llamante || llamante.estado !== 'activo') {
      return jsonResponse({ error: 'No se pudo verificar tu cuenta' }, 400)
    }
    const {data:destinoActivo,error:destinoActivoError}=await supabaseAdmin.from('perfiles').select('estado').eq('id',usuario_id).maybeSingle()
    if(destinoActivoError||destinoActivo?.estado!=='activo')return jsonResponse({error:'Destinatario no activo'},403)
    const esAdmin = llamante.es_admin === true

    if (!esAdmin && usuario_id !== user.id) {
      // v5 — un trabajador puede mandarle push al administrador (soporte).
      const { data: destinoRol, error: destinoRolError } = await supabaseAdmin
        .from('perfiles')
        .select('es_admin')
        .eq('id', usuario_id)
        .single()
      const destinoEsAdmin = !destinoRolError && destinoRol?.es_admin === true

      if (!destinoEsAdmin) {
        // v6 (punto 38b) — no es el admin: se autoriza si el llamante y el
        // destino ya se transfirieron saldo entre sí en cualquier sentido
        // (misma condición que la RLS de chat privado)...
        const { data: transferenciaPrevia, error: transferenciaError } = await supabaseAdmin
          .from('transacciones')
          .select('id')
          .eq('usuario_id', user.id)
          .eq('contraparte_id', usuario_id)
          .eq('tipo', 'transferencia')
          .limit(1)
          .maybeSingle()

        const hayTransferenciaPrevia = !transferenciaError && !!transferenciaPrevia

        // ...O (v8, 2026-08-09) si es un aviso de chat GRUPAL: se autoriza
        // con el mismo criterio que la policy RLS "notificar mensaje chat
        // grupal" de la tabla notificaciones - el llamante mandó un
        // mensaje al chat grupal en los últimos 30 segundos. El chat
        // grupal ya es visible para todos los usuarios, así que esto no
        // expone nada nuevo.
        let esAvisoGrupalReciente = false
        if (!hayTransferenciaPrevia && tipo_evento === 'mensaje_chat') {
          const { data: mensajeGrupalReciente, error: chatGrupalError } = await supabaseAdmin
            .from('chat')
            .select('id')
            .eq('remitente_id', user.id)
            .eq('tipo', 'grupal')
            .gte('creado_en', new Date(Date.now() - 30_000).toISOString())
            .limit(1)
            .maybeSingle()
          esAvisoGrupalReciente = !chatGrupalError && !!mensajeGrupalReciente
        }

        if (!hayTransferenciaPrevia && !esAvisoGrupalReciente) {
          return jsonResponse({ error: 'No autorizado para mandar notificaciones a otro usuario' }, 403)
        }
      }
    }

    // 3b. Preferencias de notificaciones (punto 23): si el llamante mandó
    //     tipo_evento, revisamos si el usuario destino desactivó ese tipo
    //     de evento antes de gastar el envío del push.
    if (tipo_evento) {
      const { data: destino, error: destinoError } = await supabaseAdmin
        .from('perfiles')
        .select('preferencias_notificaciones')
        .eq('id', usuario_id)
        .single()
      if (!destinoError && destino) {
        const prefs = destino.preferencias_notificaciones || {}
        if (prefs[tipo_evento] === false) {
          return jsonResponse({
            enviados: 0,
            total: 0,
            errores: [],
            mensaje: 'El usuario desactivó las notificaciones push para este tipo de evento',
          }, 200)
        }
      }
    }

    // 4. Buscar los dispositivos suscritos de ese usuario
    const { data: subs, error: subsError } = await supabaseAdmin
      .from('push_suscripciones')
      .select('id, endpoint, p256dh, auth')
      .eq('usuario_id', usuario_id)
    if (subsError) {
      console.error('Error leyendo push_suscripciones:', subsError)
      return jsonResponse({ error: 'No se pudieron leer las suscripciones' }, 500)
    }
    if (!subs || subs.length === 0) {
      return jsonResponse({ enviados: 0, total: 0, errores: [], mensaje: 'Ese usuario no tiene notificaciones push activadas en ningún dispositivo' }, 200)
    }

    // 5. Mandar el push a cada dispositivo suscrito
    const appServer = await getAppServer()
    const payload = JSON.stringify({
      title: (titulo && String(titulo).trim()) || 'CuevaCoin',
      body: mensaje.trim(),
      url: (url && String(url).trim()) || '/',
    })

    let enviados = 0
    const errores: string[] = []

    for (const sub of subs) {
      try {
        const subscriber = appServer.subscribe({
          endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth },
        })
        await subscriber.pushTextMessage(payload, {
          ttl: 60 * 60 * 24,
          urgency: webpush.Urgency.High,
        })
        enviados++
      } catch (err) {
        // Si el navegador ya no reconoce esta suscripción (el usuario borró
        // datos, desinstaló, etc.), el push service devuelve 404/410 —
        // aprovechamos para borrarla y no volver a intentarle en el futuro.
        if (err instanceof webpush.PushMessageError && err.isGone()) {
          await supabaseAdmin.from('push_suscripciones').delete().eq('id', sub.id)
        } else {
          console.error('Error mandando push a suscripción', sub.id, err)
          errores.push(String(err))
        }
      }
    }

    return jsonResponse({ enviados, total: subs.length, errores }, 200)
  } catch (err) {
    console.error('Error inesperado en enviar-push:', err)
    return jsonResponse({ error: 'Error inesperado en el servidor' }, 500)
  }
})
