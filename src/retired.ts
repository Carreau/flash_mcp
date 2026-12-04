/**
 * Answer of a switched-off /mcp/<code> endpoint. A JSON-RPC error rather than a 404, so that Claude
 * reads it and tells the user what to do. Logged, to see who still uses these addresses.
 */
export async function retiredEndpoint(request: Request, path: string, userId: string, replacement: string) {
  const call = await request.json<{ id?: unknown; method?: string } | null>().catch(() => null);
  console.log(`retired endpoint: ${path} user=${userId} method=${call?.method ?? request.method}`);
  // Notifications, GET and DELETE have no request to answer.
  if (call?.id == null) return new Response(null, { status: request.method === "POST" ? 202 : 405 });
  const message =
    `This one-language flashcard connector (${path}) is switched off, and nothing was saved by this call. ` +
    `Tell the user to add the connector ${replacement} in their Claude connector settings (same login, decks and history) ` +
    "and to remove this one. Keep any unsaved lesson results in the conversation until then.";
  return Response.json({ jsonrpc: "2.0", id: call.id, error: { code: -32000, message } });
}
