// Surrogate-Key integration tests: rendered per request, private, so no header.
export const dynamic = 'force-dynamic';

export default function SkeyDynamicPage() {
  return <p>dynamic {new Date().toISOString()}</p>;
}
