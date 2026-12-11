import { NextRequest, NextResponse } from 'next/server';
import { revalidatePath, revalidateTag } from 'next/cache';

// Next.js 15 signature is revalidateTag(tag), with no cacheLife profile.
// ?tag=<tag> runs revalidateTag(tag).
// ?path=<path>[&type=layout|page] runs revalidatePath.
export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const tag = url.searchParams.get('tag');
  const path = url.searchParams.get('path');
  const type = url.searchParams.get('type');
  if (!tag && !path) {
    return NextResponse.json(
      { error: 'A cache tag or path is required. Use ?tag=your-tag-name or ?path=/a/page[&type=layout]' },
      { status: 400 }
    );
  }

  if (tag) {
    revalidateTag(tag);
  }
  if (path) {
    revalidatePath(path, type === 'layout' || type === 'page' ? type : undefined);
  }

  return NextResponse.json({
    message: tag ? `Cache tag '${tag}' has been revalidated` : `Path '${path}' has been revalidated`,
    revalidated_at: new Date().toISOString(),
    tag,
    path,
  });
}
