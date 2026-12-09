import { NextRequest, NextResponse } from 'next/server';
import { revalidatePath, revalidateTag } from 'next/cache';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { tag } = body;

    if (!tag) {
      return NextResponse.json(
        { error: 'Cache tag is required' },
        { status: 400 }
      );
    }

    console.log(`[API] /api/revalidate - Revalidating cache tag: ${tag}`);

    // Revalidate the specified cache tag
    revalidateTag(tag, 'max');

    return NextResponse.json({
      message: `Cache tag '${tag}' has been revalidated`,
      revalidated_at: new Date().toISOString(),
      tag
    });

  } catch (error) {
    console.error('[API] /api/revalidate - Error:', error);

    return NextResponse.json(
      { error: 'Failed to revalidate cache' },
      { status: 500 }
    );
  }
}

// Also support GET method for easier testing:
// ?tag=<tag> runs revalidateTag(tag, 'max'); ?path=<path>[&type=layout|page] runs revalidatePath.
export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const tag = url.searchParams.get('tag');
  const path = url.searchParams.get('path');
  const type = url.searchParams.get('type');

  if (!tag && !path) {
    return NextResponse.json(
      {
        error: 'A cache tag or path is required. Use ?tag=your-tag-name or ?path=/a/page[&type=layout]',
        available_tags: ['api-posts', 'external-data']
      },
      { status: 400 }
    );
  }

  console.log(`[API] /api/revalidate - Revalidating ${tag ? `cache tag: ${tag}` : `path: ${path}`}`);

  try {
    if (tag) {
      revalidateTag(tag, 'max');
    }
    if (path) {
      revalidatePath(path, type === 'layout' || type === 'page' ? type : undefined);
    }

    return NextResponse.json({
      message: tag ? `Cache tag '${tag}' has been revalidated` : `Path '${path}' has been revalidated`,
      revalidated_at: new Date().toISOString(),
      tag,
      path
    });

  } catch (error) {
    console.error('[API] /api/revalidate - Error:', error);

    return NextResponse.json(
      { error: 'Failed to revalidate cache' },
      { status: 500 }
    );
  }
}