// getStaticProps returns a redirect, and Next stores the entry as kind
// REDIRECT.
export async function getStaticPaths() {
  return { paths: [], fallback: 'blocking' };
}

export async function getStaticProps() {
  return { redirect: { destination: '/skey-pages', permanent: false }, revalidate: 60 };
}

export default function Page() {
  return <p>never rendered</p>;
}
