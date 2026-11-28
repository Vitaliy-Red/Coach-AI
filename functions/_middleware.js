// Не отдаём наружу служебные файлы (исходники функций, документацию, README),
// даже если папка сайта совпадает с корнем репозитория.
const BLOCKED = [/^\/(functions|docs|tests)(\/|$)/i, /^\/readme\.md$/i, /^\/\.git/i];

export async function onRequest({ request, next }) {
  const { hostname, pathname } = new URL(request.url);
  if (BLOCKED.some((re) => re.test(pathname))) {
    return new Response('Not found', { status: 404 });
  }
  if (hostname === 'superjob-coach.pages.dev' && pathname.startsWith('/api/') && pathname !== '/api/config') {
    return new Response(JSON.stringify({ error: { code: 'moved', message: 'Тренажёр переехал на red-coach.pages.dev. Обновите страницу.' } }), {
      status: 410,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
  return next();
}
