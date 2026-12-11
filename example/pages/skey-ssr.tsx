import type { GetServerSideProps } from 'next';

// getServerSideProps that sets its own shared-cache lifetime. The page has
// no cache entry, so the page has no tags.
export const getServerSideProps: GetServerSideProps = async ({ res }) => {
  res.setHeader('Cache-Control', 'public, s-maxage=60');
  return { props: { at: new Date().toISOString() } };
};

export default function Page({ at }: { at: string }) {
  return <p>ssr {at}</p>;
}
