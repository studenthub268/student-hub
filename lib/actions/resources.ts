"use server";

import { db } from "@/lib/db";
import { resources, users } from "@/lib/db/schema";

import { auth } from "@/lib/auth";
import { z } from "zod";
import { revalidatePath, revalidateTag } from "next/cache";
import { eq, desc, ilike, and, isNull, sql } from "drizzle-orm";
import { deleteR2Object } from "@/lib/r2";
import { escapeLike } from "@/lib/utils";
import { ALLOWED_FILE_TYPES, MAX_FILE_SIZE } from "@/lib/uploads";
import {
  isDriveLink,
  isEditableDocsLink,
  parseDriveLink,
  checkDriveLinkProblem,
  driveDirectDownloadUrl,
  driveMetaFromResponse,
  resolveDriveFileType,
  DRIVE_FILE_TYPE,
  DRIVE_FOLDER_TYPE,
  isDriveFolderLink,
  parseDriveFolderLink,
  checkDriveFolder,
} from "@/lib/drive";
import {
  WEBSITE_FILE_TYPE,
  YOUTUBE_FILE_TYPE,
  YOUTUBE_PLAYLIST_FILE_TYPE,
  isExternalResource,
  isHttpUrl,
  isYoutubeLink,
  isYoutubePlaylistLink,
  normalizeLinkInput,
  parseYoutubeLink,
  parseYoutubePlaylist,
} from "@/lib/links";
import { checkWebsiteLink } from "@/lib/links-server";
import { checkRateLimit } from "./rate-limit";
import { runAsUser } from "@/lib/db/scoped";

// True once the database has the upload_key column (drizzle/0008). Checked
// lazily and cached per server process: one information_schema probe per
// cold start, then free. Lets a code deploy ship before the migration runs
// without 42703-ing every upload — the action degrades to the legacy insert.
let uploadKeyColumnKnown: boolean | null = null;
async function uploadKeyColumnAvailable(): Promise<boolean> {
  if (uploadKeyColumnKnown !== null) return uploadKeyColumnKnown;
  try {
    const result = await db.execute(sql`
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = 'resources'
        and column_name = 'upload_key'
      limit 1
    `);
    uploadKeyColumnKnown = result.rows.length > 0;
  } catch (error) {
    console.error("upload_key column probe failed; assuming not migrated:", error);
    uploadKeyColumnKnown = false;
  }
  return uploadKeyColumnKnown;
}

type ResolvedLinkSource = {
  fileUrl: string;
  fileKey: string;
  fileType: string;
  fileSize: number | undefined;
};

/**
 * Turn a pasted public link into the row shape a resource stores: the
 * canonical URL, the key marker (Drive id / YouTube id / website host) and the
 * file type. Every probe the form runs live happens here too, server-side, so
 * neither the upload path nor the replace path can be bypassed by a tampered
 * client.
 */
async function resolveLinkSource(
  rawLink: string,
  clientFileType?: string,
  clientFileSize?: number
): Promise<ResolvedLinkSource> {
  const link = normalizeLinkInput(rawLink);
  let fileUrl = link;
  let fileKey = "";
  let fileType = clientFileType ?? DRIVE_FILE_TYPE;
  let fileSize = clientFileSize;

  /* ---- Non-Drive link: a YouTube video or any other website. No file
     transfer happens — the row keeps the public URL and a synthetic
     external file_type, which tells the UI to embed (YouTube) or hand
     off (website) instead of proxying bytes. */
  if (!isDriveLink(link)) {
    if (!isHttpUrl(link)) {
      throw new Error("Paste a full link starting with http:// or https://.");
    }

    // Playlist before video: a playlist link carries no video id.
    if (isYoutubePlaylistLink(link)) {
      const playlist = parseYoutubePlaylist(link)!;
      return {
        fileUrl: playlist.url,
        fileKey: ("youtube:playlist:" + playlist.playlistId).slice(0, 500),
        fileType: YOUTUBE_PLAYLIST_FILE_TYPE,
        fileSize: undefined,
      };
    }

    if (isYoutubeLink(link)) {
      const youtube = parseYoutubeLink(link);
      if (!youtube) {
        throw new Error("That doesn't look like a YouTube video link.");
      }
      return {
        fileUrl: youtube.watchUrl,
        fileKey: "youtube:" + youtube.videoId,
        fileType: YOUTUBE_FILE_TYPE,
        fileSize: undefined,
      };
    }

    // Authoritative reachability gate (the form's live probe is UX).
    const problem = await checkWebsiteLink(link);
    if (problem) throw new Error(problem);
    let host = "external";
    try {
      host = new URL(link).hostname.replace(/^www\./, "");
    } catch {}
    return {
      fileUrl: link,
      fileKey: ("website:" + host).slice(0, 500),
      fileType: WEBSITE_FILE_TYPE,
      fileSize: undefined,
    };
  }

  /* ---- Drive folder: verify it is readable by anyone with the link. */
  if (isDriveFolderLink(link)) {
    const folder = parseDriveFolderLink(link);
    if (!folder) {
      throw new Error("Couldn't find a folder id in that link — copy it from Drive's “Share → Copy link”.");
    }
    const { problem } = await checkDriveFolder(folder.fileId);
    if (problem) throw new Error(problem);
    // Keep the human-readable share URL (not the embed view).
    return {
      fileUrl: folder.url,
      fileKey: folder.fileId,
      fileType: DRIVE_FOLDER_TYPE,
      fileSize: undefined,
    };
  }

  /* ---- Drive file: a link that downloads for the owner but breaks for
     every student is the failure mode this gate exists for. */
  if (isEditableDocsLink(link)) {
    throw new Error(
      "Google Docs/Sheets/Slides links can't be downloaded. In Docs, use File → Download → PDF and share the PDF file instead."
    );
  }
  const parsed = parseDriveLink(link);
  if (!parsed) {
    throw new Error(
      "Couldn't find a file id in that link — copy the share link from Drive's “Share → Copy link”."
    );
  }
  const problem = await checkDriveLinkProblem(parsed.fileId);
  if (problem) throw new Error(problem);
  // Trust the probed id over the raw URL (handles open?id= variants etc.).
  fileUrl = driveDirectDownloadUrl(parsed.fileId);
  fileKey = parsed.fileId;

  // Harvest metadata from a second 1-byte probe (the check above validates;
  // this reads the headers). The MIME/extension decides the stored file_type.
  let harvested: { mimeType: string | null; fileName: string | null } | null = null;
  try {
    const metaRes = await fetch(driveDirectDownloadUrl(parsed.fileId), {
      method: "GET",
      redirect: "follow",
      headers: { Range: "bytes=0-0" },
    });
    const meta = driveMetaFromResponse(metaRes);
    harvested = { mimeType: meta.mimeType, fileName: meta.fileName };
    if ((!fileSize || fileSize <= 0) && meta.fileSize) {
      fileSize = meta.fileSize;
    }
  } catch {
    // Metadata is optional — validation already passed above.
  }
  fileType =
    resolveDriveFileType(harvested?.mimeType ?? null, harvested?.fileName ?? null) ??
    (fileType === DRIVE_FILE_TYPE || ALLOWED_FILE_TYPES.has(fileType)
      ? fileType // probe-agreed client claim
      : DRIVE_FILE_TYPE); // unknown — generic label
  if (!fileSize || fileSize <= 0) {
    fileSize = undefined;
  }
  // The integer column tops out at 2^31-1 bytes; a bigger file stores its
  // size as unknown instead of failing the write.
  if ((fileSize ?? 0) > 2_147_483_647) {
    fileSize = undefined;
  }
  return { fileUrl, fileKey, fileType, fileSize };
}

const resourceSchema = z.object({
  title: z.string().min(3).max(100),
  description: z.string().max(500).optional(),
  type: z.enum(["assignment", "quiz", "past-paper", "notes", "book", "other"]),
  subject: z.string().min(2).max(50),
  professor: z.string().max(50).optional(),
  author: z.string().max(100).optional(), // book-type resources: author name
  department: z.string().max(50).optional(),
  // R2-hosted resources carry the public URL + object key. Drive-hosted
  // resources ("source: drive") carry the share URL in file_url and the
  // Drive file id in file_key — the download route branches on that shape.
  file_url: z.string().url(),
  file_key: z.string().min(1).max(500),
  // R2 uploads must be one of the allowed MIME types. Drive resources carry
  // the synthetic DRIVE_FILE_TYPE marker instead — validated by branch below.
  file_type: z.string().min(3).max(120),
  // Drive resources have no 4 MB platform cap (bytes never cross the
  // server), so the size check is source-dependent — see uploadResource.
  // The ceiling here is the DB column, not the platform: file_size is a
  // 4-byte integer (~2.147 GB max), and a Drive-hosted 5 GB lecture
  // recording must still save — its size is just stored as unknown (see
  // the clamp in uploadResource). The 4 MB R2 cap is enforced per-branch
  // below, where it actually applies.
  file_size: z.number().min(1).max(2_147_483_647).optional(),
  // Idempotency: one stable UUID per logical upload, generated by the client
  // before the file PUT and reused for the resource insert. A retry after a
  // lost response (flaky network, function timeout) then dedupes instead of
  // creating a second copy of the resource.
  uploadId: z.string().uuid().optional(),
  // "r2" (default — plain file upload) or "link" (any pasted public link:
  // Google Drive, YouTube, or a website). "drive" is kept for older clients.
  source: z.enum(["r2", "drive", "link"]).optional(),
});

export async function uploadResource(formData: {
  title: string;
  description?: string;
  type: string;
  subject: string;
  professor?: string;
  author?: string;
  department?: string;
  file_url: string;
  file_key: string;
  file_type: string;
  file_size?: number;
  uploadId?: string;
  source?: "r2" | "drive" | "link";
}) {
  const session = await auth();
  const uploaderEmail = session?.user?.email;
  if (!session?.user || !uploaderEmail) {
    throw new Error("Authentication required");
  }

  // Verified email required to upload: unverified users can sign in and
  // browse (nagged by the banner), but can't contribute content until they
  // prove ownership of their address.
  const [uploader] = await db
    .select({ emailVerified: users.emailVerified })
    .from(users)
    .where(eq(users.email, uploaderEmail));
  if (!uploader?.emailVerified) {
    throw new Error(
      "Verify your email address before uploading — check your inbox for the verification link, or use 'Resend verification email' at the top of the page."
    );
  }

  // Rate limit uploads per user (10/hour) — storage is the expensive,
  // abusable resource here.
  if (!(await checkRateLimit(`upload:${session.user.id}`, 10, 3600))) {
    throw new Error("Upload limit reached for this hour. Please try again later.");
  }

  // Link resources store a URL, and people type links without a scheme
  // ("youtube.com/watch?v=…"). Normalize before validation so the schema's
  // url() check sees a real https URL. file_key is a placeholder here —
  // every link branch below replaces it with the canonical id/marker, and a
  // raw URL could otherwise blow past the column-shaped 500-char cap.
  const isLinkSource = formData.source === "drive" || formData.source === "link";
  const validatedData = resourceSchema.parse(
    isLinkSource
      ? {
          ...formData,
          file_url: normalizeLinkInput(formData.file_url),
          file_key: "link:pending",
        }
      : formData
  );
  const uploadKey = validatedData.uploadId ?? null;

  /* ---- Drive-hosted resources: verify the link before saving it. ----
     A share link that isn't actually "Anyone with the link" downloads
     fine for the owner and breaks for every student forever. The probe
     runs here (server-side) as the authoritative gate — the form's live
     check is UX, this is the guarantee. fileKey stores the Drive file id
     (the download route rebuilds the direct-download URL from it) and
     fileUrl keeps the human-meaningful share link the uploader pasted. */
  if (validatedData.source === "drive" || validatedData.source === "link") {
    // Same probes the form shows, run server-side: Drive / YouTube / website
    // links are verified here, so a tampered client cannot skip them.
    const linkSource = await resolveLinkSource(validatedData.file_url, validatedData.file_type);
    validatedData.file_url = linkSource.fileUrl;
    validatedData.file_key = linkSource.fileKey;
    validatedData.file_type = linkSource.fileType;
    validatedData.file_size = linkSource.fileSize;
  } else {
    // R2 path: the original allow-list gate (marker type must never ride
    // the upload path, and upload MIME types must be real).
    if (!ALLOWED_FILE_TYPES.has(validatedData.file_type)) {
      throw new Error("File type not allowed");
    }
    if (!validatedData.file_size || validatedData.file_size <= 0) {
      throw new Error("File size is required for uploaded files");
    }
    if (validatedData.file_size > MAX_FILE_SIZE) {
      throw new Error("File too large — R2 uploads are capped at 4 MB; host big files on Google Drive instead.");
    }
  }

  // Legacy deploy fallback: if the upload_key migration hasn't been applied
  // yet (code deploys can land before `npm run db:migrate` does), the keyed
  // SQL would 42703 on the missing column. Probe once, remember the answer
  // for the process lifetime, then behave exactly as before the fix — a
  // plain insert — instead of failing every upload.
  const hasUploadKeyColumn = await uploadKeyColumnAvailable();

  // Idempotent insert: retries with the same uploadId find the row the first
  // attempt already wrote and reuse it instead of creating a duplicate. The
  // pre-check is best-effort (races fall through to the unique index); both
  // lookups are scoped to this user, so a key can never adopt someone
  // else's resource or leak its id.
  if (uploadKey && hasUploadKeyColumn) {
    const existing = await db.query.resources.findFirst({
      where: and(eq(resources.uploadKey, uploadKey), eq(resources.uploaderId, session.user.id)),
    });
    if (existing) {
      return { id: existing.id, alreadyExisted: true };
    }
  }

  // RLS-scoped insert: the database itself rejects a row whose uploader_id
  // isn't the verified session user, even if the code path regresses.
  // ON CONFLICT DO NOTHING (not DO UPDATE) keeps this INSERT-only — app_rls
  // has no UPDATE policy by design. When a concurrent first attempt wins the
  // unique-key race, the empty RETURNING is resolved by the select below.
  const results = await runAsUser(
    session.user.id,
    hasUploadKeyColumn
      ? (sql) => [
          sql`insert into resources (title, description, type, subject, professor, author, department, file_url, file_key, file_type, file_size, uploader_id, upload_key)
              values (${validatedData.title}, ${validatedData.description ?? null}, ${validatedData.type}, ${validatedData.subject},
                      ${validatedData.professor ?? null}, ${validatedData.author ?? null}, ${validatedData.department ?? null}, ${validatedData.file_url},
                      ${validatedData.file_key}, ${validatedData.file_type}, ${validatedData.file_size ?? null}, ${session.user.id}, ${uploadKey})
              on conflict (upload_key) do nothing
              returning id`,
        ]
      : // Column not migrated yet — plain insert (no idempotency, no dupes created).
        (sql) => [
          sql`insert into resources (title, description, type, subject, professor, author, department, file_url, file_key, file_type, file_size, uploader_id)
              values (${validatedData.title}, ${validatedData.description ?? null}, ${validatedData.type}, ${validatedData.subject},
                      ${validatedData.professor ?? null}, ${validatedData.author ?? null}, ${validatedData.department ?? null}, ${validatedData.file_url},
                      ${validatedData.file_key}, ${validatedData.file_type}, ${validatedData.file_size ?? null}, ${session.user.id})
              returning id`,
        ]
  );
  // Batch results: [role-switch rows, identity rows, insert rows].
  // Empty insert rows = a concurrent attempt with the same uploadId already
  // committed this user's upload — return that row instead of failing.
  const insertRows = results[2] as { id: string }[] | undefined;
  let created = insertRows?.[0];
  let alreadyExisted = false;
  if (!created && uploadKey && hasUploadKeyColumn) {
    const existing = await db.query.resources.findFirst({
      where: and(eq(resources.uploadKey, uploadKey), eq(resources.uploaderId, session.user.id)),
    });
    if (existing) {
      created = existing;
      alreadyExisted = true;
    }
  }

  revalidatePath("/");
  revalidatePath("/browse");
  revalidateTag("recent-resources", "default");
  return { id: created?.id, alreadyExisted };
}

// Fields an uploader can change after publishing. The file itself (URL, key,
// type, size) is NOT editable — replacing the file is a new upload, and
// accepting a new file_url here would bypass the link/Drive verification the
// upload path enforces.
const resourceEditSchema = z.object({
  title: z.string().trim().min(3).max(100),
  description: z.string().trim().max(500).optional(),
  type: z.enum(["assignment", "quiz", "past-paper", "notes", "book", "other"]),
  subject: z.string().trim().min(2).max(50),
  professor: z.string().trim().max(50).optional(),
  author: z.string().trim().max(100).optional(),
  department: z.string().trim().max(50).optional(),
});

/**
 * Edit a resource's details. Only the uploader may edit their own resource;
 * the file stays exactly as uploaded (bytes, link and type are untouched).
 */
export async function updateResource(
  resourceId: string,
  data: {
    title: string;
    description?: string;
    type: string;
    subject: string;
    professor?: string;
    author?: string;
    department?: string;
  }
) {
  const parsedId = z.string().uuid().safeParse(resourceId);
  if (!parsedId.success) throw new Error("Invalid resource id");

  const session = await auth();
  if (!session?.user) {
    throw new Error("Authentication required");
  }

  if (!(await checkRateLimit(`edit:${session.user.id}`, 30, 3600))) {
    throw new Error("Too many edits this hour. Please try again later.");
  }

  const parsed = resourceEditSchema.safeParse(data);
  if (!parsed.success) {
    throw new Error("Check the title, subject and type — some values are too short or too long.");
  }

  const resource = await db.query.resources.findFirst({
    where: eq(resources.id, parsedId.data),
  });
  if (!resource) throw new Error("Resource not found");
  if (resource.uploaderId !== session.user.id) {
    throw new Error("You can only edit resources you uploaded");
  }

  const v = parsed.data;
  // Empty strings mean "clear this field", not "leave it" — the editor shows
  // every field, so clearing one must actually empty the column.
  await db
    .update(resources)
    .set({
      title: v.title,
      description: v.description || null,
      type: v.type,
      subject: v.subject,
      professor: v.professor || null,
      author: v.author || null,
      department: v.department || null,
    })
    .where(eq(resources.id, parsedId.data));

  revalidatePath("/");
  revalidatePath("/browse");
  revalidatePath(`/resource/${parsedId.data}`);
  revalidateTag("recent-resources", "default");
  return { success: true };
}

const replacementSchema = z.union([
  // A link: verified here with the same probes the upload form runs.
  z.object({ source: z.literal("link"), linkUrl: z.string().min(1).max(2000) }),
  // A file already pushed through /api/upload (same MIME/size gates).
  z.object({
    source: z.literal("r2"),
    fileUrl: z.string().url().max(1000),
    fileKey: z.string().min(1).max(500),
    fileType: z.string().min(3).max(120),
    fileSize: z.number().min(1).max(MAX_FILE_SIZE),
  }),
]);

/**
 * Replace the file or link of a resource the caller uploaded. The new source
 * goes through the exact checks of the upload path: R2 files must be an
 * allowed type under this user's own key, and links are probed server-side
 * (Drive reachability, YouTube id, website safety) before anything is saved.
 * The old R2 object is deleted only after the row points at the new one.
 */
export async function replaceResourceSource(
  resourceId: string,
  input:
    | { source: "link"; linkUrl: string }
    | { source: "r2"; fileUrl: string; fileKey: string; fileType: string; fileSize: number }
) {
  const parsedId = z.string().uuid().safeParse(resourceId);
  if (!parsedId.success) throw new Error("Invalid resource id");

  const session = await auth();
  const email = session?.user?.email;
  if (!session?.user || !email) {
    throw new Error("Authentication required");
  }

  // Same verified-email and rate-limit gates as publishing a resource: a
  // replacement writes to storage or the link table, so it is an upload.
  const [uploader] = await db
    .select({ emailVerified: users.emailVerified })
    .from(users)
    .where(eq(users.email, email));
  if (!uploader?.emailVerified) {
    throw new Error(
      "Verify your email address before uploading — check your inbox for the verification link, or use 'Resend verification email' at the top of the page."
    );
  }
  if (!(await checkRateLimit(`upload:${session.user.id}`, 10, 3600))) {
    throw new Error("Upload limit reached for this hour. Please try again later.");
  }

  const parsed = replacementSchema.safeParse(input);
  if (!parsed.success) throw new Error("That file or link is not valid.");

  const resource = await db.query.resources.findFirst({
    where: eq(resources.id, parsedId.data),
  });
  if (!resource) throw new Error("Resource not found");
  if (resource.uploaderId !== session.user.id) {
    throw new Error("You can only change resources you uploaded");
  }

  let next: { fileUrl: string; fileKey: string; fileType: string; fileSize: number | undefined };

  if (parsed.data.source === "link") {
    next = await resolveLinkSource(parsed.data.linkUrl);
  } else {
    const { fileUrl, fileKey, fileType, fileSize } = parsed.data;
    if (!ALLOWED_FILE_TYPES.has(fileType)) {
      throw new Error("File type not allowed. Upload PDF, PNG, JPG, or DOCX only.");
    }
    // The object must belong to this user and be the one /api/upload just
    // wrote — never an arbitrary key, and never someone else's prefix.
    if (!fileKey.startsWith(`${session.user.id}/`)) {
      throw new Error("That upload does not belong to you.");
    }
    if (fileSize > MAX_FILE_SIZE) {
      throw new Error("File too large — R2 uploads are capped at 4 MB; host big files on Google Drive instead.");
    }
    const expectedUrl = `${process.env.R2_PUBLIC_URL}/${fileKey}`;
    if (fileUrl !== expectedUrl) {
      throw new Error("That upload does not match the stored file.");
    }
    next = { fileUrl, fileKey, fileType, fileSize };
  }

  const oldIsExternal = isExternalResource(resource.fileType, resource.fileUrl);

  // Clear the cached thumbnail: it shows page 1 of the OLD file.
  await db
    .update(resources)
    .set({
      fileUrl: next.fileUrl,
      fileKey: next.fileKey,
      fileType: next.fileType,
      fileSize: next.fileSize ?? null,
      thumbnail: null,
    })
    .where(eq(resources.id, parsedId.data));

  // Only after the row points at the new file is the old object safe to drop.
  if (!oldIsExternal && resource.fileKey && resource.fileKey !== next.fileKey) {
    try {
      await deleteR2Object(resource.fileKey);
    } catch (error) {
      console.error("Failed to delete replaced R2 object:", error);
    }
  }

  revalidatePath("/");
  revalidatePath("/browse");
  revalidatePath(`/resource/${parsedId.data}`);
  revalidateTag("recent-resources", "default");
  return { success: true };
}

export async function deleteResource(resourceId: string) {
  const parsed = z.string().uuid().safeParse(resourceId);
  if (!parsed.success) throw new Error("Invalid resource id");

  const session = await auth();
  if (!session?.user) {
    throw new Error("Authentication required");
  }

  const resource = await db.query.resources.findFirst({
    where: eq(resources.id, parsed.data),
  });

  if (!resource) {
    throw new Error("Resource not found");
  }

  if (resource.uploaderId !== session.user.id) {
    throw new Error("Unauthorized to delete this resource");
  }

  // Delete from R2 — external resources (Drive, YouTube, website) have no
  // stored object; their fileKey is an id/marker and R2 must not try to
  // delete a key that never existed. isExternalResource covers legacy Drive
  // rows too (real MIME type + drive.google.com URL).
  if (resource.fileKey && !isExternalResource(resource.fileType, resource.fileUrl)) {
    await deleteR2Object(resource.fileKey);
  }

  // Delete from DB
  await db.delete(resources).where(eq(resources.id, parsed.data));

  revalidatePath("/");
  revalidatePath("/browse");
  revalidateTag("recent-resources", "default");
}

/**
 * Get a resource by ID (used by thumbnail generation and other helpers).
 * Returns the full resource row or null.
 */
export async function getResourceById(id: string) {
  const parsed = z.string().uuid().safeParse(id);
  if (!parsed.success) return null;
  const [row] = await db
    .select()
    .from(resources)
    .where(eq(resources.id, parsed.data))
    .limit(1);
  return row ?? null;
}

/**
 * Save a generated thumbnail for a resource.
 * Only the resource owner (uploader) can set the thumbnail.
 * The thumbnail is a data URL (base64-encoded image).
 */
export async function saveResourceThumbnail(
  resourceId: string,
  thumbnailDataUrl: string
) {
  const session = await auth();
  if (!session?.user) {
    throw new Error("Authentication required");
  }

  const parsed = z.string().uuid().safeParse(resourceId);
  if (!parsed.success) throw new Error("Invalid resource id");

  // Verify ownership
  const resource = await db.query.resources.findFirst({
    where: eq(resources.id, parsed.data),
  });
  if (!resource) throw new Error("Resource not found");
  if (resource.uploaderId !== session.user.id) {
    throw new Error("Unauthorized to update this resource");
  }

  // Validate it's a data URL
  if (!thumbnailDataUrl.startsWith("data:image/")) {
    throw new Error("Invalid thumbnail format");
  }

  // Update the thumbnail column
  await db
    .update(resources)
    .set({ thumbnail: thumbnailDataUrl })
    .where(eq(resources.id, parsed.data));

  revalidatePath(`/resource/${resourceId}`);
  return { success: true };
}

export async function checkDuplicateResources(
  title: string,
  subject: string,
  department?: string
) {
  try {
    // Guest-reachable and fired on every title keystroke debounce — rate
    // limit per user (or IP for the pre-login flow) to blunt scraping.
    const session = await auth();
    const key = session?.user?.id ?? "guest";
    if (!(await checkRateLimit(`dupcheck:${key}`, 30, 60))) return [];

    // A same-title resource only counts as a duplicate when it belongs to the
    // SAME department (compared case-insensitively). A different department
    // means it is that department's own material — a genuinely new resource.
    // Both sides missing a department counts as the same; a department on one
    // side only counts as different.
    const normalizedDepartment = department?.trim().toLowerCase() || null;
    const departmentFilter = normalizedDepartment
      ? sql`lower(${resources.department}) = ${normalizedDepartment}`
      : isNull(resources.department);

    const duplicates = await db
      .select({
        id: resources.id,
        title: resources.title,
        subject: resources.subject,
        type: resources.type,
        department: resources.department,
        createdAt: resources.createdAt,
        uploader: { name: users.name },
      })
      .from(resources)
      .leftJoin(users, eq(resources.uploaderId, users.id))
      .where(
        and(
          ilike(resources.title, `%${escapeLike(title)}%`),
          eq(resources.subject, subject),
          departmentFilter
        )
      )
      .orderBy(desc(resources.createdAt))
      .limit(5);

    return duplicates;
  } catch (error) {
    console.error("Failed to check duplicates:", error);
    return [];
  }
}
