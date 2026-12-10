// Surrogate-Key integration tests. This page renders per request and is
// private, so it sends no header.
export const dynamic = 'force-dynamic';

export default function SkeyDynamicPage() {
  return <p>dynamic {new Date().toISOString()}</p>;
}
