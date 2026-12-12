import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// BUGFIX (2026-08-08): cada vez que alguien pasa por "Crear cuenta con
// Google" o "Iniciar sesión con Google" con una cuenta nueva de Google,
// Supabase Auth crea automáticamente un auth.users + identidad de Google
// de una vez (antes de que exista fila en `perfiles`). Si esa persona
// abandona el registro (botón Cancelar, o cierra la app antes de
// completar el formulario), ese auth.users quedaba huérfano para
// siempre - y como una identidad de Google no puede estar vinculada a 2
// perfiles a la vez, esa cuenta de Google quedaba "trabada": nunca más
// se podía usar para vincular ni crear una cuenta real de CuevaCoin (el
// caso real: belkisss790@gmail.com, detectado y limpiado a mano el
// 2026-08-08). Esta función se llama desde cancelarRegistroGoogle() y
// desde la rama de "login con Google sin perfil" para autolimpiarse en
// vez de dejar el huérfano.
//
// Seguridad: SOLO borra al usuario identificado por su PROPIO JWT (nunca
// un id que venga en el body), y solo si (a) tiene una identidad de
// Google y (b) NO existe ninguna fila en `perfiles` para ese id todavía
// - si ya tiene perfil, se niega a borrar nada (devuelve 400) para que
// jamás pueda usarse para borrar una cuenta real por error.
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get("Authorization") ?? "";

    const supabaseUsuario = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } }
    );

    const { data: { user }, error: userError } = await supabaseUsuario.auth.getUser();
    if (userError || !user) {
      return new Response(JSON.stringify({ error: "Sesión inválida" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const {data:sessionAllowed,error:sessionError}=await supabaseUsuario.rpc("cc_archived_actor_allowed");
    if(sessionError||sessionAllowed!==true)return new Response(JSON.stringify({error:"Sesión revocada o cuenta inactiva"}),{status:403,headers:{...corsHeaders,"Content-Type":"application/json"}});

    const tieneIdentidadGoogle = user.identities?.some((i: { provider: string }) => i.provider === "google");
    if (!tieneIdentidadGoogle) {
      return new Response(JSON.stringify({ error: "Esta cuenta no tiene una identidad de Google - no aplica la limpieza" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // Guardia de seguridad: si YA existe un perfil real para este id, no
    // se toca absolutamente nada.
    const { data: perfilExistente, error: perfilError } = await supabaseAdmin
      .from("perfiles")
      .select("id")
      .eq("id", user.id)
      .maybeSingle();
    if (perfilError) return new Response(JSON.stringify({error:"No se pudo verificar que la cuenta carece de perfil"}),{status:503,headers:{...corsHeaders,"Content-Type":"application/json"}});
    if (perfilExistente) {
      return new Response(JSON.stringify({ error: "Esta cuenta ya tiene un perfil - no se borra nada" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { error: deleteError } = await supabaseAdmin.auth.admin.deleteUser(user.id);
    if (deleteError) {
      return new Response(JSON.stringify({ error: deleteError.message || "No se pudo limpiar la cuenta abandonada" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ ok: true }), {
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
