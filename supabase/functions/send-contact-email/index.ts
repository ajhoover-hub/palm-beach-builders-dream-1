import { serve } from "https://deno.land/std@0.190.0/http/server.ts";

// Retired: the Contact and Style Book forms send through
// send-transactional-email. This endpoint is reachable with the public anon
// key, so it must never send mail; it stays deployed only to replace the old
// version that did.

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
    JSON.stringify({ error: "This endpoint has been retired" }),
    {
      status: 410,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    }
  );
};

serve(handler);
