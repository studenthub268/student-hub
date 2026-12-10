"use server";

import { z } from "zod";
import { auth } from "@/lib/auth";
import { checkRateLimit } from "@/lib/actions/rate-limit";
import {
  isDriveLink,
  isEditableDocsLink,
  parseDriveLink,
  checkDriveLinkProblem,
  driveMetaFromResponse,
  driveDirectDownloadUrl,
  resolveDriveFileType,
  isDriveFolderLink,
  parseDriveFolderLink,
  checkDriveFolder,
  DRIVE_FOLDER_TYPE,
} from "@/lib/drive";
import {
  YOUTUBE_FILE_TYPE,
  YOUTUBE_PLAYLIST_FILE_TYPE,
  WEBSITE_FILE_TYPE,
  isHttpUrl,
  isYoutubeLink,
  isYoutubePlaylistLink,
  normalizeLinkInput,
  parseYoutubeLink,
  parseYoutubePlaylist,
} from "@/lib/links";
import { checkWebsiteLink } from "@/lib/links-server";

export type LinkKind = "drive-file" | "drive-folder" | "youtube" | "youtube-playlist" | "website";

export type LinkProbeResult =
  | {
      ok: true;
      kind: LinkKind;
      directUrl: string;
      fileName: string | null;
      fileSize: number | null;
      fileType: string | null;
    }
  | { ok: false; error: string };

/**
 * Validate one pasted Drive link and probe it live (no auth/rate limit — the
 * shared entry point below owns those).
 */
async function probeDriveLinkCore(url: string): Promise<LinkProbeResult> {
  /* ---- Folder links: a different shape with its own probe. ---- */
  if (isDriveFolderLink(url)) {
    const folder = parseDriveFolderLink(url);
    if (!folder) {
      return { ok: false, error: "Couldn't find a folder in that link — copy it from Drive's Share → Copy link." };
    }
    const { problem, folderName } = await checkDriveFolder(folder.fileId);
    if (problem) return { ok: false, error: problem };
    return {
      ok: true,
      kind: "drive-folder",
      directUrl: folder.url,
      fileName: folderName,
      fileSize: null,
      fileType: DRIVE_FOLDER_TYPE,
    };
  }

  if (isEditableDocsLink(url)) {
    return {
      ok: false,
      error:
        "Google Docs/Sheets/Slides links can't be downloaded. Use File → Download → PDF in Docs, then share the PDF file.",
    };
  }
  const parsed = parseDriveLink(url);
  if (!parsed) {
    return {
      ok: false,
      error:
        "Couldn't find a file in that link. In Drive use Share → Copy link, then paste it here.",
    };
  }

  const problem = await checkDriveLinkProblem(parsed.fileId);
  if (problem) return { ok: false, error: problem };

  // Second fetch for metadata: the probe used a 1-byte Range request and
  // returned nothing reusable; another tiny range yields the headers.
  try {
    const res = await fetch(driveDirectDownloadUrl(parsed.fileId), {
      method: "GET",
      redirect: "follow",
      headers: { Range: "bytes=0-0" },
    });
    const { fileName, fileSize, mimeType } = driveMetaFromResponse(res);
    return {
      ok: true,
      kind: "drive-file",
      directUrl: driveDirectDownloadUrl(parsed.fileId),
      fileName,
      fileSize,
      fileType: resolveDriveFileType(mimeType, fileName),
    };
  } catch {
    // Link verified fine above; metadata is optional — return without it.
    return {
      ok: true,
      kind: "drive-file",
      directUrl: driveDirectDownloadUrl(parsed.fileId),
      fileName: null,
      fileSize: null,
      fileType: null,
    };
  }
}

/**
 * Validate a pasted link and probe it live.
 *
 * Accepts any public link:
 *  - Google Drive file/folder → verified through Drive's own endpoints,
 *  - YouTube video → video id extracted (title harvested best-effort),
 *  - anything else → checked for reachability.
 *
 * Called from the upload form as the uploader types (debounced) so a private
 * or malformed link is flagged while they can still fix it — the resource
 * creation path re-verifies server-side, so this is UX, not the security
 * boundary.
 */
export async function probeResourceLink(rawUrl: string): Promise<LinkProbeResult> {
  const url = normalizeLinkInput(rawUrl);

  if (!url) {
    return { ok: false, error: "Paste a link first." };
  }
  if (!isHttpUrl(url)) {
    return { ok: false, error: "Paste a full link starting with http:// or https://." };
  }
  const parsedInput = z.string().url().max(2000).safeParse(url);
  if (!parsedInput.success) {
    return { ok: false, error: "That doesn't look like a valid link." };
  }
  const link = parsedInput.data;

  const session = await auth();
  // The upload page requires sign-in; key the throttle on the user, not IP,
  // so NAT'd classmates don't share (or exhaust) one bucket.
  if (session?.user?.id) {
    if (!(await checkRateLimit(`link-probe:${session.user.id}`, 20, 60))) {
      return { ok: false, error: "Too many checks — wait a minute and try again." };
    }
  } else {
    return { ok: false, error: "Sign in to upload resources." };
  }

  /* ---- Google Drive: file or folder. ---- */
  if (isDriveLink(link)) {
    return probeDriveLinkCore(link);
  }

  /* ---- YouTube playlist: checked before single videos, because a playlist
     URL has no video id. oEmbed has no playlist endpoint, so there is no
     title to harvest — the kind is what the form and the page need. ---- */
  if (isYoutubePlaylistLink(link)) {
    const playlist = parseYoutubePlaylist(link)!;
    return {
      ok: true,
      kind: "youtube-playlist",
      directUrl: playlist.url,
      fileName: null,
      fileSize: null,
      fileType: YOUTUBE_PLAYLIST_FILE_TYPE,
    };
  }

  /* ---- YouTube: extract the video id; harvest the title when oEmbed
     answers (it usually does and needs no key). ---- */
  if (isYoutubeLink(link)) {
    const youtube = parseYoutubeLink(link)!;
    let title: string | null = null;
    try {
      const res = await fetch(
        `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(youtube.watchUrl)}`,
        { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(5000) }
      );
      if (res.ok) {
        const data = (await res.json()) as { title?: unknown };
        if (typeof data.title === "string" && data.title.trim()) {
          title = data.title.trim().slice(0, 120);
        }
      }
    } catch {
      // Title is a convenience — the link itself is already valid.
    }
    return {
      ok: true,
      kind: "youtube",
      directUrl: youtube.watchUrl,
      fileName: title,
      fileSize: null,
      fileType: YOUTUBE_FILE_TYPE,
    };
  }

  /* ---- Any other website / web page. ---- */
  const problem = await checkWebsiteLink(link);
  if (problem) return { ok: false, error: problem };

  let host: string | null = null;
  try {
    host = new URL(link).hostname.replace(/^www\./, "");
  } catch {}
  return {
    ok: true,
    kind: "website",
    directUrl: link,
    fileName: host,
    fileSize: null,
    fileType: WEBSITE_FILE_TYPE,
  };
}
