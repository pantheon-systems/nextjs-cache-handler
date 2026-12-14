import type { GetServerSideProps } from 'next';

// getServerSideProps with its own shared-cache lifetime: no cache entry, so no tags.
export const getServerSideProps: GetServerSideProps = async ({ res }) => {
  res.setHeader('Cache-Control', 'public, s-maxage=60');
  return { props: { at: new Date().toISOString() } };
};

export default function Page({ at }: { at: string }) {
  return <p>ssr {at}</p>;
}
