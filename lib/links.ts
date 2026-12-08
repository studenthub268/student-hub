/**
 * Generic external-link support for resources.
 *
 * The upload form accepts any public link, not just Google Drive:
 *  - a YouTube video  → embedded inline on the resource page,
 *  - a plain website  → hand-off card + "Open" action,
 *  - a Google Drive file/folder → handled by lib/drive.ts (same markers,
 *    same proxy/download behaviour as before).
 *
 * Everything here is pure/edge-safe: URL parsing plus one small reachability
 * check that both the live probe (server action) and the authoritative
 * upload gate (uploadResource) share.
 */

import { DRIVE_FILE_TYPE, DRIVE_FOLDER_TYPE, isDriveLink } from "@/lib/drive";

// NOTE: anything that fetches a user-supplied URL lives in lib/links-server.ts
// (it needs node:dns/node:net for the SSRF guard, which can't ship to the
// browser). This module stays pure so client components can import it.

/** file_type marker for a YouTube video resource. */
export const YOUTUBE_FILE_TYPE = "external/youtube";

/** file_type marker for a plain website / web page resource. */
export const WEBSITE_FILE_TYPE = "external/website";

/** Is this file_type one of our external (non-stored) markers? */
export function isExternalFileType(fileType: string | null | undefined): boolean {
  return Boolean(fileType && fileType.startsWith("external/"));
}

/**
 * A resource whose content lives somewhere else on the web. True for every
 * external marker AND for legacy Drive rows (which carry a real MIME type but
 * a drive.google.com URL). Used to skip R2 deletion and to show "Open"
 * instead of "Download".
 */
export function isExternalResource(
  fileType: string | null | undefined,
  fileUrl: string
): boolean {
  return isExternalFileType(fileType) || isDriveLink(fileUrl);
}

/** A resource whose content is only reachable at its URL (YouTube/website). */
export function isLinkOnlyResource(fileType: string | null | undefined): boolean {
  return fileType === WEBSITE_FILE_TYPE || fileType === YOUTUBE_FILE_TYPE;
}

/** Typed-in links often omit the scheme ("youtube.com/watch?v=…"). */
export function normalizeLinkInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  // Reject dangerous schemes up front instead of "https://"-prefixing them.
  if (/^(javascript|data|vbscript|file|blob):/i.test(trimmed)) return trimmed;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

/** Only http(s) links are storable/redirectable. */
export function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export interface ParsedYoutubeLink {
  videoId: string;
  /** Canonical watch URL, stored as the resource's file_url. */
  watchUrl: string;
  /** Privacy-enhanced embed URL used by the resource page iframe. */
  embedUrl: string;
  url: string;
}

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/**
 * Extract the video id from any common YouTube URL shape:
 * youtu.be/<id>, /watch?v=<id>, /shorts/<id>, /embed/<id>, /live/<id>,
 * /v/<id>. Returns null when the URL isn't a YouTube video link.
 */
export function parseYoutubeLink(url: string): ParsedYoutubeLink | null {
  if (!isHttpUrl(url)) return null;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const isYouTube =
    host === "youtu.be" ||
    host === "youtube.com" ||
    host.endsWith(".youtube.com") ||
    host === "youtube-nocookie.com" ||
    host.endsWith(".youtube-nocookie.com");
  if (!isYouTube) return null;

  let id: string | null = null;
  if (host === "youtu.be" || host.endsWith(".youtu.be")) {
    id = parsed.pathname.split("/").filter(Boolean)[0] ?? null;
  } else {
    id = parsed.searchParams.get("v");
    if (!id) {
      const segments = parsed.pathname.split("/").filter(Boolean);
      if (["shorts", "embed", "live", "v"].includes(segments[0] ?? "")) {
        id = segments[1] ?? null;
      }
    }
  }

  if (!id || !YOUTUBE_ID_RE.test(id)) return null;

  return {
    videoId: id,
    watchUrl: `https://www.youtube.com/watch?v=${id}`,
    embedUrl: youtubeEmbedUrl(id),
    url,
  };
}

export function isYoutubeLink(url: string): boolean {
  return parseYoutubeLink(url) !== null;
}

/** youtube-nocookie keeps the embed free of tracking cookies. */
export function youtubeEmbedUrl(videoId: string): string {
  return `https://www.youtube-nocookie.com/embed/${videoId}?rel=0`;
}

/** Is this resource a YouTube video (marker or recognizable URL)? */
export function isYoutubeResource(
  fileType: string | null | undefined,
  fileUrl: string
): boolean {
  return fileType === YOUTUBE_FILE_TYPE || isYoutubeLink(fileUrl);
}

export function isDriveFileType(fileType: string | null | undefined): boolean {
  return fileType === DRIVE_FILE_TYPE || fileType === DRIVE_FOLDER_TYPE;
}
