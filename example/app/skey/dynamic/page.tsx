// A page for the Surrogate-Key integration tests. The page renders per request
// and is private, so the page sends no header.
export const dynamic = 'force-dynamic';

export default function SkeyDynamicPage() {
  return <p>dynamic {new Date().toISOString()}</p>;
}
