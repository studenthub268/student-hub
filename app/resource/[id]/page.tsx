import { notFound } from "next/navigation";
import Link from "next/link";
import { db } from "@/lib/db";
import { resources, users, likes } from "@/lib/db/schema";
import { eq, and, ne, desc } from "drizzle-orm";
import { auth } from "@/lib/auth";
import { unstable_cache } from "next/cache";
import { ArrowLeft, ArrowUpRight } from "lucide-react";
import { isDriveHosted, DRIVE_ID_RE } from "@/lib/drive";
import { WEBSITE_FILE_TYPE, YOUTUBE_FILE_TYPE, YOUTUBE_PLAYLIST_FILE_TYPE } from "@/lib/links";
import { getTypeConfig } from "@/lib/actions/type-config";
import { BookOpen, GraduationCap, FileText, ClipboardList, File } from "lucide-react";

function contributorIcon(iconName: string) {
  // Returns an ELEMENT, not a component: a component created during render
  // resets its state every render (react-hooks/static-components).
  const Icon =
    iconName === "BookOpen"
      ? BookOpen
      : iconName === "GraduationCap"
        ? GraduationCap
        : iconName === "FileText"
          ? FileText
          : iconName === "ClipboardList"
            ? ClipboardList
            : File;
  return <Icon size={18} strokeWidth={2} className="shrink-0 text-foreground" aria-hidden />;
}
import { ResourceCard } from "@/components/resources/ResourceCard";
import ResourcePreview from "./ResourcePreview";
import ResourceActions from "./ResourceActions";

// The page still runs per request (auth() reads cookies for the like state),
// but the resource payload is cached across requests and invalidated by the
// revalidatePath(`/resource/${id}`) calls in like/edit/delete actions.
const queryResourceCached = (id: string) =>
  unstable_cache(
    async () =>
      db
        .select({
          id: resources.id, title: resources.title, description: resources.description,
          type: resources.type, subject: resources.subject, fileUrl: resources.fileUrl,
          fileKey: resources.fileKey, fileType: resources.fileType, fileSize: resources.fileSize,
          uploaderId: resources.uploaderId, professor: resources.professor,
          author: resources.author, thumbnail: resources.thumbnail,
          department: resources.department,
          downloads: resources.downloads, likes: resources.likes, createdAt: resources.createdAt,
          uploader: { name: users.name },
        })
        .from(resources)
        .leftJoin(users, eq(resources.uploaderId, users.id))
        .where(eq(resources.id, id))
        .limit(1),
    [`resource-${id}`],
    { revalidate: 300 }
  );

async function queryResource(id: string) {
  return queryResourceCached(id)();
}

/**
 * "More like this" — same subject, newest first, current item excluded.
 * Cached on its own key (and invalidated by the same revalidatePath calls as
 * the main payload), so the extra section costs one cached query.
 */
const queryRelatedCached = (id: string, subject: string) =>
  unstable_cache(
    async () =>
      db
        .select({
          id: resources.id, title: resources.title, type: resources.type,
          subject: resources.subject, fileUrl: resources.fileUrl,
          fileType: resources.fileType, fileSize: resources.fileSize,
          department: resources.department, likes: resources.likes,
        })
        .from(resources)
        .where(and(eq(resources.subject, subject), ne(resources.id, id)))
        .orderBy(desc(resources.createdAt))
        .limit(3),
    [`related-${id}`],
    { revalidate: 300 }
  );

async function queryRelated(id: string, subject: string) {
  try {
    return await queryRelatedCached(id, subject)();
  } catch {
    // Decoration, not content: a failed related query must never take the
    // whole page down with it.
    return [];
  }
}

// 404s must be decided before the response streams: the loading.tsx boundary
// flushes a 200 shell as soon as the page awaits, so a notFound() after the
// DB query can only render a soft-404 page with status 200. generateMetadata
// resolves before that first flush, so its notFound() sets a real 404.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();
  const rows = await queryResource(id);
  if (!rows[0]) notFound();
  const r = rows[0];
  const desc =
    r.description?.slice(0, 155) ||
    `${r.subject} ${String(r.type).toLowerCase()} shared by students on Student Hub — download instantly, no account needed.`;
  return {
    title: r.title,
    description: desc,
    alternates: { canonical: `/resource/${id}` },
    openGraph: {
      title: r.title,
      description: desc,
      url: `/resource/${id}`,
      images: [{ url: "/og-image.png", width: 1200, height: 630, alt: r.title }],
    },
  };
}

export default async function ResourceDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;

  // Reject malformed ids before hitting Postgres (a non-uuid comparison
  // throws, which used to land in the catch below as log noise).
  if (!UUID_RE.test(id)) notFound();

  let resource: Awaited<ReturnType<typeof queryResource>>[number] | null = null;

  try {
    const rows = await queryResource(id);
    resource = rows[0] ?? null;
  } catch (e) {
    console.error("Failed to load resource:", e);
    notFound();
  }

  if (!resource) notFound();

  const session = await auth();
  let hasLikedInitially = false;
  if (session?.user) {
    try {
      const [like] = await db
        .select({ id: likes.id })
        .from(likes)
        .where(and(eq(likes.resourceId, id), eq(likes.userId, session.user.id)))
        .limit(1);
      if (like) hasLikedInitially = true;
    } catch (e) {
      console.error("Failed to check like status:", e);
    }
  }

  const typeConfig = await getTypeConfig(resource.type);
  // Which contributor field to show: books show author, everything else shows
  // professor. The type's fieldLabel + icon come from the merged config (DB
  // override or constants fallback).
  const contributorValue = typeConfig.fieldLabel === "Author" ? resource.author : resource.professor;
  // Cached first-page thumbnail (base64 PNG data URL) for Drive-hosted PDFs.
  // Shown instantly before pdf.js loads — saves a Drive round-trip on first view.
  const thumbnail = resource.thumbnail ?? null;
  const contributorIconNode = contributorIcon(typeConfig.icon);
  const related = await queryRelated(id, resource.subject);

  // Drive-hosted resources render without the preview stage unless the
  // file itself is previewable (PDF renders through the Drive-aware proxy,
  // images directly) — see the workspace comment below.
  const isDriveResource = isDriveHosted(resource.fileType, resource.fileUrl);
  // Generic external links: YouTube embeds a player inline; any other
  // website has no trustworthy inline renderer.
  const isYoutubeResource = resource.fileType === YOUTUBE_FILE_TYPE;
  const isPlaylistResource = resource.fileType === YOUTUBE_PLAYLIST_FILE_TYPE;
  const isWebsiteResource = resource.fileType === WEBSITE_FILE_TYPE;
  const isLinkResource = isYoutubeResource || isPlaylistResource || isWebsiteResource;
  // Folders embed Drive's listing; videos stream through <video>; PDFs go
  // through the proxy; images render directly; YouTube embeds its player.
  // A YouTube video or playlist embeds a player; a website gets a hand-off
  // card that names the host — both belong in the preview stage, so the page
  // tells the visitor what the resource is before they open it.
  const externalPreviewable =
    isYoutubeResource ||
    isPlaylistResource ||
    isWebsiteResource ||
    (isDriveResource &&
      Boolean(
        resource.fileType === "external/drive-folder" ||
          resource.fileType?.match(/^(application\/pdf|image\/|video\/)/)
      ));
  const showPreview = !(isDriveResource || isLinkResource) || externalPreviewable;
  // Drive-hosted files fetch bytes from drive.usercontent.google.com.
  // A preconnect hint opens the TCP+TLS connection early (during HTML parse)
  // so the viewer's first range request doesn't pay the connection-setup
  // latency on top of the Drive round-trip.
  const drivePreconnect =
    isDriveResource &&
    DRIVE_ID_RE.test(resource.fileKey ?? "") &&
    resource.fileType?.includes("pdf");

  const uploaderName = resource.uploader?.name || "Unknown";
  const isOwner = Boolean(session?.user?.id) && session!.user!.id === resource.uploaderId;

  return (
    <>
      {drivePreconnect && (
        <link
          rel="preconnect"
          href="https://drive.usercontent.google.com"
          crossOrigin="anonymous"
        />
      )}
      <div className="mx-auto w-full max-w-[1400px] px-3 pt-4 pb-14 sm:px-6 sm:pt-6 lg:px-8 lg:pb-12">
      {/* Breadcrumb — hidden on phones: the navbar already shows a back
          button there, and two back affordances stacked read as clutter
          (and disagree on destination). Desktop keeps it since the navbar
          hides its back button at md+. */}
      <nav aria-label="Breadcrumb" className="hidden md:flex items-center gap-2 text-sm font-bold uppercase tracking-wider">
        <Link
          href="/browse"
          className="inline-flex items-center gap-1.5 text-foreground/70 transition-colors hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" strokeWidth={2.5} aria-hidden />
          Back to Browse
        </Link>
        <span className="text-foreground/40" aria-hidden>/</span>
        <span className="truncate text-foreground/70">{typeConfig.label}</span>
      </nav>

      {/* Bold header: heavy title and ink-bordered chips match the site's
          brutalist identity. */}
      <header className="mt-5 sm:mt-6">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center rounded-full border-2 border-ink bg-accent px-3.5 py-1 text-xs font-bold tracking-wider text-accent-contrast shadow-hard-sm">
            {typeConfig.label}
          </span>
          <span className="rounded-full border-2 border-ink bg-surface px-3.5 py-1 text-xs font-bold tracking-wider">
            {resource.subject}
          </span>
          {resource.department && (
            <span className="rounded-full border-2 border-ink bg-surface px-3.5 py-1 text-xs font-bold tracking-wider">
              {resource.department}
            </span>
          )}
        </div>

        <h1 className="mt-3.5 max-w-4xl text-[1.65rem] leading-tight font-bold tracking-tight text-foreground sm:text-4xl lg:text-5xl">
          {resource.title}
        </h1>

        {resource.description && (
          <p className="mt-3.5 max-w-3xl text-base leading-relaxed text-foreground/70 sm:text-lg">
            {resource.description}
          </p>
        )}
      </header>

      {/* Workspace: large preview left, details-and-actions rail right.
          On mobile the DOM order is header → preview → rail, so the document
          leads and the actions follow it.
          Drive-hosted resources skip the preview stage EXCEPT previewable
          types (PDF/image) — those render inline like stored files (PDF via
          the Drive-aware /api/pdf proxy, images directly). Non-previewable
          Drive files (ZIP, video, docs) show rail-only, centered: a big
          empty hand-off card would just push the actions below the fold. */}
      <div
        className={`mt-4 grid grid-cols-1 gap-4 sm:mt-6 sm:gap-6 lg:mt-7 lg:gap-7 ${
          !showPreview ? "mx-auto max-w-xl" : "lg:grid-cols-12"
        }`}
      >
        {showPreview && (
          <div className="min-w-0 lg:col-span-8">
            <ResourcePreview
              resourceId={resource.id}
              title={resource.title}
              fileUrl={resource.fileUrl}
              fileType={resource.fileType}
              fileSize={resource.fileSize}
              thumbnail={thumbnail}
            />
          </div>
        )}

        <aside className={!showPreview ? "" : "lg:col-span-4"}>
          <div className={!showPreview ? "" : "lg:sticky lg:top-24"}>
            <ResourceActions
              resourceId={resource.id}
              title={resource.title}
              fileUrl={resource.fileUrl}
              fileType={resource.fileType}
              fileSize={resource.fileSize}
              initialLikes={resource.likes || 0}
              hasLikedInitially={hasLikedInitially}
              uploadedAt={new Date(resource.createdAt).toISOString()}
              uploader={uploaderName}
              contributorValue={contributorValue}
              contributorLabel={typeConfig.fieldLabel}
              contributorIcon={contributorIconNode}
              isOwner={isOwner}
              isSignedIn={Boolean(session?.user)}
              editable={{
                title: resource.title,
                description: resource.description,
                type: resource.type,
                subject: resource.subject,
                professor: resource.professor,
                author: resource.author,
                department: resource.department,
              }}
            />
          </div>
        </aside>
      </div>

      {related.length > 0 && (
        <section className="mt-14 border-t-2 border-ink pt-10">
          <div className="mb-7 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
            <div>
              <h2 className="text-2xl font-bold tracking-tight sm:text-3xl">
                More {resource.subject} resources
              </h2>
              <p className="mt-2 text-base font-medium text-foreground/60">
                Other materials shared for this subject.
              </p>
            </div>
            <Link
              href={`/browse?q=${encodeURIComponent(resource.subject)}`}
              className="inline-flex items-center gap-1.5 text-sm font-bold text-foreground transition-colors hover:text-accent"
            >
              Browse all <ArrowUpRight className="h-4 w-4" strokeWidth={2.5} aria-hidden />
            </Link>
          </div>

          <div
            className={
              related.length === 1
                ? "mx-auto w-full max-w-md"
                : "grid grid-cols-1 gap-4 sm:gap-5 md:grid-cols-2 xl:grid-cols-3"
            }
          >
            {related.map((item) => (
              <div key={item.id} className="h-full">
                <ResourceCard resource={item} />
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
    </>
  );
}
