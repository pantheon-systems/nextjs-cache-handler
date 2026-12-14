// Surrogate-Key integration tests (integration/surrogate-keys.test.ts): an ISR page.
export const revalidate = 60;

export default function SkeyIsrPage() {
  return <p>isr {new Date().toISOString()}</p>;
}
