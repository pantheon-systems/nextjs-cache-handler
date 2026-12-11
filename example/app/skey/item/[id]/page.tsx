// An on-demand ISR page for the Surrogate-Key integration tests, rendered on
// the page's first request.
export const revalidate = 60;

export function generateStaticParams() {
  return [];
}

export default async function SkeyItemPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // Long enough for concurrent requests to the same path to share one render.
  await new Promise((resolve) => setTimeout(resolve, 200));
  return <p>item {id} {new Date().toISOString()}</p>;
}
