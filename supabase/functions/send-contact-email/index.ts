import { serve } from "https://deno.land/std@0.190.0/http/server.ts";

// Retired: inquiry mail goes through send-transactional-email, which enforces
// the suppression list. This stub stays so a redeploy replaces the old sender
// with an endpoint that never sends mail.

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

const handler = (req: Request): Response => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  return new Response(
    JSON.stringify({
      error: "This endpoint has been retired. Use send-transactional-email.",
    }),
    {
      status: 410,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    },
  );
};

serve(handler);
