import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// MENSAJE-BIENVENIDA (2026-08-09): mismo mensaje automático del admin que
// se agregó en crear-trabajador, acá para el otro camino de alta de
// cuenta (auto-registro con Google). Mejor esfuerzo: si falla, no rompe
// la creación del perfil.
const MENSAJE_BIENVENIDA = "Hola, puede comentarme sobre cualquier inquietud que tenga sobre la app";

// F-GMAIL-SIGNUP (2026-08-07): completa el registro de "Crear cuenta con
// Google" (crearCuentaConGoogle() en el frontend). A diferencia de
// crear-cuenta-propia (verify_jwt:false, crea Auth + perfil desde cero con
// usuario/contraseña), esta función SÍ exige JWT (verify_jwt:true) porque
// el usuario ya se autenticó de verdad contra Google vía signInWithOAuth -
// solo falta crear su fila en `perfiles`. Se identifica al usuario por su
// propio JWT (auth.getUser(), nunca por un id que mande el body) para que
// nadie pueda crear un perfil a nombre de otra cuenta.
//
// FIX-CORREO-PRINCIPAL (2026-08-07): antes solo se guardaba google_email
// (metadato de la vinculación), pero perfiles.correo (el que cuenta para
// perfilCompleto, se muestra en el listado de Usuarios, se usa para
// transferencias por correo, etc.) se quedaba vacío hasta que la persona
// lo cargara a mano en su perfil. A pedido del usuario, el correo con el
// que se crea la cuenta de Google ahora se guarda de una vez como
// perfiles.correo también, para que sea el correo principal real de la
// cuenta desde el primer momento (no solo un dato de vinculación aparte).
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get("Authorization") ?? "";

    // Cliente "de usuario": con este se valida el JWT y se lee quién es
    // (auth.uid()), nunca para escribir en la tabla.
    const supabaseUsuario = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } }
    );

    const { data: { user }, error: userError } = await supabaseUsuario.auth.getUser();
    if (userError || !user) {
      return new Response(JSON.stringify({ error: "Sesión inválida, vuelve a intentar con Google" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const {data:sessionAllowed,error:sessionError}=await supabaseUsuario.rpc("cc_archived_actor_allowed");
    if(sessionError||sessionAllowed!==true)return new Response(JSON.stringify({error:"Sesión revocada o cuenta inactiva"}),{status:403,headers:{...corsHeaders,"Content-Type":"application/json"}});

    const identidadGoogle = user.identities?.find((i: { provider: string }) => i.provider === "google");
    if (!identidadGoogle) {
      return new Response(JSON.stringify({ error: "Esta cuenta no tiene una identidad de Google vinculada" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const correoGoogle = identidadGoogle.identity_data?.email || user.email || null;

    const { nombre, apellido, usuario } = await req.json();

    if (!nombre || !String(nombre).trim()) {
      return new Response(JSON.stringify({ error: "Falta el nombre" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (!apellido || !String(apellido).trim()) {
      return new Response(JSON.stringify({ error: "Falta el apellido" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (!usuario || !String(usuario).trim()) {
      return new Response(JSON.stringify({ error: "Falta el nombre de usuario" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (/[@\s]/.test(String(usuario))) {
      return new Response(JSON.stringify({ error: "El nombre de usuario no puede contener espacios ni el símbolo @" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const usuarioLimpio = String(usuario).trim().toLowerCase();
    if (usuarioLimpio === "admin") {
      return new Response(JSON.stringify({ error: "Ese usuario no está disponible" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // A partir de acá sí se necesita el cliente admin (service role): el
    // insert en `perfiles` normalmente lo hace una Edge Function con
    // privilegios de admin (igual que crear-cuenta-propia / crear-trabajador),
    // no directo desde el cliente.
    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // Si por lo que sea ya existe un perfil para este id (ej. doble click,
    // reintento tras un timeout), no fallar - devolverlo tal cual. No se
    // manda el mensaje de bienvenida acá (ya se habrá mandado la primera
    // vez que se creó de verdad el perfil).
    const { data: perfilExistente } = await supabaseAdmin
      .from("perfiles")
      .select()
      .eq("id", user.id)
      .maybeSingle();
    if (perfilExistente && perfilExistente.estado !== 'activo') {
      return new Response(JSON.stringify({error:'Cuenta no activa'}),{status:403,headers:{...corsHeaders,'Content-Type':'application/json'}});
    }
    if (perfilExistente) {
      return new Response(JSON.stringify({ perfil: perfilExistente }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { data: perfil, error: perfilError } = await supabaseAdmin
      .from("perfiles")
      .insert({
        id: user.id,
        nombre: String(nombre).trim(),
        apellido: String(apellido).trim(),
        usuario: usuarioLimpio,
        es_admin: false,
        saldo: 0,
        estado: "activo",
        // Ya vino de un login real con Google, así que se marca vinculado
        // de una vez - no tiene sentido pedirle vincular Google después,
        // si ya entró con Google.
        google_vinculado: true,
        google_email: correoGoogle,
        // FIX-CORREO-PRINCIPAL: el correo de Google queda como correo
        // principal de la cuenta desde el día 1 (ver comentario arriba).
        correo: correoGoogle,
      })
      .select()
      .single();

    if (perfilError) {
      const msg = /duplicate key|unique/i.test(perfilError.message || "")
        ? "Ese nombre de usuario ya existe, elige otro"
        : (perfilError.message || "No se pudo crear el perfil");
      return new Response(JSON.stringify({ error: msg }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // MENSAJE-BIENVENIDA: acá SÍ se creó un perfil nuevo de verdad (no el
    // caso perfilExistente de arriba). Se busca el id del admin (no hay
    // contexto de admin en este flujo, el que llama es el usuario nuevo)
    // y se le manda el primer mensaje en su nombre. Mejor esfuerzo: nunca
    // rompe la respuesta de éxito de arriba.
    try {
      const { data: adminPerfil } = await supabaseAdmin
        .from("perfiles")
        .select("id")
        .eq("es_admin", true)
        .limit(1)
        .maybeSingle();
      if (adminPerfil) {
        await supabaseAdmin.from("chat").insert({
          remitente_id: adminPerfil.id,
          destinatario_id: perfil.id,
          mensaje: MENSAJE_BIENVENIDA,
          tipo: "soporte",
        });
        await supabaseAdmin.from("notificaciones").insert({
          usuario_id: perfil.id,
          mensaje: MENSAJE_BIENVENIDA,
          leida: false,
          tipo_evento: "mensaje_chat",
        });
        // Push real (best-effort): acá el que llama es el usuario NUEVO
        // (su propio JWT, authHeader), pusheándose a sí mismo (usuario_id
        // === su propio id) - enviar-push siempre autoriza el auto-push.
        await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/enviar-push`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": authHeader,
            "apikey": Deno.env.get("SUPABASE_ANON_KEY")!,
          },
          body: JSON.stringify({
            usuario_id: perfil.id,
            mensaje: MENSAJE_BIENVENIDA,
            tipo_evento: "mensaje_chat",
          }),
        });
      }
    } catch (errBienvenida) {
      console.error("No se pudo mandar el mensaje de bienvenida automático:", errBienvenida);
    }

    return new Response(JSON.stringify({ perfil }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message || String(err) }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
