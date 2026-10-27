/** GET /api/health: liveness check used after deploys. Reveals nothing about stored data. */
export default {
  fetch(request: Request): Response {
    if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
    return Response.json({ ok: true, service: "machlume-studio", time: new Date().toISOString() }, { headers: { "Cache-Control": "no-store" } });
  },
};
