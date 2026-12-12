import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// MENSAJE-BIENVENIDA (2026-08-09): a pedido del usuario, toda cuenta nueva
// (creada por el admin acá, o auto-registrada con Google en
// crear-perfil-google) recibe un primer mensaje automático del admin en
// el chat de Soporte, para que sepa que puede escribir cualquier duda
// desde el primer momento. Es "mejor esfuerzo": si falla, NO se cae la
// creación del trabajador (ya se creó Auth + perfil, lo importante).
const MENSAJE_BIENVENIDA = "Hola, puede comentarme sobre cualquier inquietud que tenga sobre la app";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const authHeader = req.headers.get("Authorization")!;
    const supabaseUser = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } }
    );

    const { data: { user } } = await supabaseUser.auth.getUser();
    if (!user) {
      return new Response(JSON.stringify({ error: "No autenticado" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const {data:sessionAllowed,error:sessionError}=await supabaseUser.rpc("cc_archived_actor_allowed");
    if(sessionError||sessionAllowed!==true)return new Response(JSON.stringify({error:"Sesión revocada o cuenta inactiva"}),{status:403,headers:{...corsHeaders,"Content-Type":"application/json"}});
    const { data: perfilSolicitante, error: perfilSolicitanteError } = await supabaseAdmin
      .from("perfiles")
      .select("es_admin,estado")
      .eq("id", user.id)
      .single();

    if (perfilSolicitanteError || !perfilSolicitante?.es_admin || perfilSolicitante.estado !== 'activo') {
      return new Response(JSON.stringify({ error: "Solo un admin puede crear trabajadoras" }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { nombre, usuario, contrasena, saldoInicial } = await req.json();

    if (!nombre || !usuario || !contrasena) {
      return new Response(JSON.stringify({ error: "Faltan datos" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const email = `${usuario.trim().toLowerCase()}@cuevacoin.local`;

    const { data: nuevoAuth, error: authError } = await supabaseAdmin.auth.admin.createUser({
      email,
      password: contrasena,
      email_confirm: true,
    });
    if (authError) throw authError;

    const { data: perfil, error: perfilError } = await supabaseAdmin
      .from("perfiles")
      .insert({
        id: nuevoAuth.user.id,
        nombre,
        usuario: usuario.trim().toLowerCase(),
        es_admin: false,
        saldo: saldoInicial || 0,
        estado: "activo",
      })
      .select()
      .single();

    if (perfilError) {
      await supabaseAdmin.auth.admin.deleteUser(nuevoAuth.user.id);
      throw perfilError;
    }

    // MENSAJE-BIENVENIDA: el admin que crea la trabajadora (user.id, ya
    // confirmado admin arriba) le manda el primer mensaje al chat de
    // Soporte. Mejor esfuerzo: nunca rompe la respuesta de éxito de arriba.
    try {
      await supabaseAdmin.from("chat").insert({
        remitente_id: user.id,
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
      // Push real (best-effort): mismo patrón que usa el cliente al
      // invocar 'enviar-push', pero desde el servidor - se reusa el JWT
      // del admin que ya llegó en esta misma request (es admin, así que
      // puede mandarle push a cualquier usuario, incluida la trabajadora
      // recién creada).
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
