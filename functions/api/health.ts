export const onRequestGet: PagesFunction = async () => {
  return Response.json({ ok: true, service: 'poke-voice-web' });
};
