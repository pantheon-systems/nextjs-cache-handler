// Surrogate-Key integration tests: a Pages Router ISR page, tagged _N_T_/skey-pages.
export async function getStaticProps() {
  return { props: { at: new Date().toISOString() }, revalidate: 60 };
}

export default function SkeyPagesPage({ at }: { at: string }) {
  return <p>pages {at}</p>;
}
