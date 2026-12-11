// getStaticProps returns notFound, and Next stores the entry as null.
export async function getStaticPaths() {
  return { paths: [], fallback: 'blocking' };
}

export async function getStaticProps() {
  return { notFound: true, revalidate: 60 };
}

export default function Page() {
  return <p>never rendered</p>;
}
