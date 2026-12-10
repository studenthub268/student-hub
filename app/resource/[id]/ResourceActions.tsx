"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Calendar, Download, ExternalLink, Heart, Pencil, Share2, Trash2, User } from "lucide-react";
import { toast } from "react-hot-toast";
import { toggleLike } from "@/lib/actions/likes";
import { deleteResource } from "@/lib/actions/resources";
import { getErrorMessage, formatFileType, formatFileSize } from "@/lib/utils";
import { isDriveHosted } from "@/lib/drive";
import { isLinkOnlyResource } from "@/lib/links";
import { FileGlyph, withExtension } from "./ResourcePreview";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import EditResourceDialog, { type EditableResource } from "./EditResourceDialog";

interface ResourceActionsProps {
  resourceId: string;
  title: string;
  fileUrl: string;
  fileType: string | null;
  fileSize: number | null;
  initialLikes: number;
  hasLikedInitially: boolean;
  uploadedAt: string; // ISO string
  uploader: string;
  contributorValue: string | null;
  contributorLabel: string;
  contributorIcon: React.ReactNode;
  isOwner: boolean;
  isSignedIn: boolean;
  /** Current details for the owner-only editor. */
  editable: EditableResource;
}

/**
 * The rail's interactive card: file summary, meta, primary actions, and the
 * utilities — all in the site's bold ink-bordered language.
 */
export default function ResourceActions({
  resourceId,
  title,
  fileUrl,
  fileType,
  fileSize,
  initialLikes,
  hasLikedInitially,
  uploadedAt,
  uploader,
  contributorValue,
  contributorLabel,
  contributorIcon,
  isOwner,
  isSignedIn,
  editable,
}: ResourceActionsProps) {
  const router = useRouter();
  const [likes, setLikes] = useState(initialLikes);
  const [hasLiked, setHasLiked] = useState(hasLikedInitially);
  const [isLiking, setIsLiking] = useState(false);
  const likingRef = useRef(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [editOpen, setEditOpen] = useState(false);

  /* ---------------- Like (optimistic toggle + server action) ---------------- */

  const handleLike = async () => {
    // A guest used to fire the action anyway, so the server rejected it and
    // the client surfaced React's minified "error #441" toast. Send them to
    // sign in with a path back instead — matches the proxy's redirect shape.
    if (!isSignedIn) {
      router.push(`/login?redirectedFrom=${encodeURIComponent(`/resource/${resourceId}`)}`);
      return;
    }

    // Ref, not the `isLiking` state: state lands a render later, so a fast
    // double-tap used to pass the guard twice and fire two toggles.
    if (likingRef.current) return;
    likingRef.current = true;
    setIsLiking(true);
    try {
      const result = await toggleLike(resourceId, hasLiked);
      setHasLiked(!hasLiked);
      // Only move the counter when the server actually flipped the row.
      // `changed: false` means the database was already in the target state
      // (stale tab, repeated call), and counting it would drift the number
      // away from the real one. Floor at 0 to match SQL's greatest(x-1, 0).
      if (result?.changed) {
        setLikes((prev) => (hasLiked ? Math.max(0, prev - 1) : prev + 1));
      }
    } catch (error) {
      toast.error(getErrorMessage(error, "Failed to update like status"));
    } finally {
      likingRef.current = false;
      setIsLiking(false);
    }
  };

  /* Drive-hosted files open in Drive instead of downloading through the
     proxy — the proxy fetch of Drive bytes is what produced the 403/429/502
     download errors (interstitials, rate limits, huge files). Drive has its
     own viewer; hand off with a plain link instead of proxying bytes. */
  const driveHosted = isDriveHosted(fileType, fileUrl);
  /* YouTube/website resources have no bytes to download — same hand-off. */
  const openExternally = driveHosted || isLinkOnlyResource(fileType);

  /* ------------- Download (same-origin proxy, friendly filename) -------------

     The old implementation fired a synthetic <a> click and immediately
     toasted "Download started!" — but the click only ASKS the browser to
     download; if the server answered 404/429/502, storage was down, or a
     content-blocker ate the navigation, the browser showed nothing and the
     user was left staring at a lie. Now the download runs through fetch:
     we know the real status before any toast, hold a loading toast while
     the bytes stream in, then hand the browser a real blob. (The proxy
     sets Content-Disposition: attachment, so blob URLs still save with the
     friendly filename.) Drive-hosted files still bounce through the same
     /api/download redirect — fetch follows it transparently. */
  const [isDownloading, setIsDownloading] = useState(false);
  const downloadingRef = useRef(false);

  const handleDownload = async () => {
    if (downloadingRef.current) return; // double-tap guard
    downloadingRef.current = true;
    setIsDownloading(true);
    const toastId = "download";
    toast.loading("Starting download…", { id: toastId });
    try {
      const res = await fetch(`/api/download/${resourceId}`);
      if (!res.ok) {
        // Surface the proxy's actual failure instead of a fake success.
        const messages: Record<number, string> = {
          403: "This file isn't publicly shared anymore.",
          404: "This file no longer exists.",
          429: "Too many downloads — wait a minute and try again.",
          502: "File storage is temporarily unavailable.",
        };
        toast.error(messages[res.status] ?? `Download failed (error ${res.status}).`, {
          id: toastId,
        });
        return;
      }
      if (!res.body) {
        toast.error("Download failed — empty response from storage.", { id: toastId });
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = withExtension(title, fileUrl);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      // Revoke on the next tick — revoking synchronously can cancel the
      // save in some browsers.
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      toast.success("Download ready!", { id: toastId });
    } catch {
      // fetch() rejects on network failure — genuinely unreachable.
      toast.error("Download failed — check your connection and try again.", {
        id: toastId,
      });
    } finally {
      downloadingRef.current = false;
      setIsDownloading(false);
    }
  };

  /* ---------------- Share (native sheet, clipboard fallback) ---------------- */

  const handleShare = async () => {
    const url = window.location.href;
    if (typeof navigator.share === "function") {
      try {
        await navigator.share({ title, url });
        return;
      } catch (error) {
        // AbortError = the user dismissed OUR sheet. Don't then copy the link
        // and report success for something they just cancelled.
        if (error instanceof DOMException && error.name === "AbortError") return;
        /* otherwise fall through to copy */
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      toast.success("Link copied to clipboard!");
    } catch {
      toast.error("Couldn't copy the link");
    }
  };

  const handleDelete = async () => {
    setIsDeleting(true);
    try {
      await deleteResource(resourceId);
      toast.success("Resource deleted successfully");
      router.push("/browse");
      router.refresh();
    } catch (error) {
      toast.error(getErrorMessage(error, "Failed to delete resource"));
      setIsDeleting(false);
      setConfirmDelete(false);
    }
  };

  const dateLabel = new Date(uploadedAt).toLocaleDateString("en-US", {
    month: "short", day: "numeric", year: "numeric",
  });

  /* Meta row label: bold small-caps style label with a leading icon. */
  const metaLabel = (icon: React.ReactNode, text: string) => (
    <span className="flex shrink-0 items-center gap-2.5 text-xs font-bold uppercase tracking-wider text-foreground/70">
      {icon}
      {text}
    </span>
  );

  return (
    <>
      <div className="rounded-[2rem] border-2 border-ink bg-surface shadow-hard">
        {/* File summary — bold row; the glyph column matches the meta icons
            below so every left edge in the card lines up. */}
        <div className="flex items-center justify-between gap-3 border-b-2 border-ink px-5 py-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <FileGlyph fileType={fileType} size={18} className="shrink-0 text-foreground" strokeWidth={2} />
            <p className="min-w-0 truncate text-sm font-bold uppercase tracking-wider text-foreground">
              {formatFileType(fileType)} file
            </p>
          </div>
          <span className="shrink-0 text-xs font-bold tabular-nums text-foreground/70">
            {fileSize ? formatFileSize(fileSize) : "—"}
          </span>
        </div>

        {/* Uploader & course meta — labels share one left edge (18px icon +
            gap-2.5); values right-align in bold. */}
        <div className="space-y-3 border-b-2 border-ink px-5 py-4">
          <div className="flex items-center justify-between gap-3">
            {metaLabel(
              <User size={18} strokeWidth={2} className="shrink-0 text-foreground" aria-hidden />,
              "Uploaded by",
            )}
            <span className="min-w-0 truncate text-sm font-bold text-foreground">{uploader}</span>
          </div>
          {contributorValue && (
            <div className="flex items-center justify-between gap-3">
              {metaLabel(contributorIcon, contributorLabel)}
              <span className="min-w-0 truncate text-sm font-bold text-foreground">{contributorValue}</span>
            </div>
          )}
          <div className="flex items-center justify-between gap-3">
            {metaLabel(
              <Calendar size={18} strokeWidth={2} className="shrink-0 text-foreground" aria-hidden />,
              "Uploaded",
            )}
            <span className="text-sm font-bold text-foreground">{dateLabel}</span>
          </div>
        </div>

        {/* Actions — external resources (Drive, YouTube, website) get an
            Open hand-off link (new tab, no proxy fetch → no download error);
            everything else keeps the same-origin download. Both share the
            primary-pill style. */}
        <div className="space-y-3 px-5 py-4">
          {openExternally ? (
            <a
              href={fileUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex w-full items-center justify-center gap-2 rounded-full border-2 border-ink bg-accent px-6 py-3.5 text-sm font-bold uppercase tracking-wider text-accent-contrast shadow-hard-sm transition-all hover:-translate-y-0.5 hover:shadow-hard active:translate-y-0 active:shadow-hard-sm"
            >
              <ExternalLink size={17} strokeWidth={2.5} aria-hidden />
              Open
            </a>
          ) : (
            <button
              onClick={handleDownload}
              disabled={isDownloading}
              className="flex w-full items-center justify-center gap-2 rounded-full border-2 border-ink bg-accent px-6 py-3.5 text-sm font-bold uppercase tracking-wider text-accent-contrast shadow-hard-sm transition-all hover:-translate-y-0.5 hover:shadow-hard active:translate-y-0 active:shadow-hard-sm disabled:opacity-60 disabled:hover:translate-y-0"
            >
              <Download size={17} strokeWidth={2.5} aria-hidden className={isDownloading ? "animate-bounce" : ""} />
              {isDownloading ? "Downloading…" : "Download"}
            </button>
          )}
          <div className="grid grid-cols-2 gap-3">
            <button
              onClick={handleLike}
              disabled={isLiking}
              aria-pressed={hasLiked}
              className={`flex items-center justify-center gap-1.5 rounded-full border-2 border-ink px-4 py-2.5 text-sm font-bold transition-all hover:-translate-y-0.5 hover:shadow-hard-sm disabled:opacity-50 ${
                hasLiked
                  ? "bg-danger/10 text-danger"
                  : "bg-surface text-foreground hover:bg-surface-muted"
              }`}
            >
              <Heart
                size={15}
                strokeWidth={2.25}
                className={hasLiked ? "fill-danger" : ""}
                aria-hidden
              />
              {hasLiked ? "Liked" : "Like"}
              <span
                className={`min-w-4 tabular-nums ${
                  hasLiked ? "text-danger/80" : "text-foreground/60"
                }`}
              >
                {likes}
              </span>
              {/* Accessible name is content + sr-only state so the visible
                  label is always contained (WCAG 2.5.3 Label in Name). */}
              <span className="sr-only">
                {hasLiked ? " — active, select to remove your like" : " — select to like this resource"}
              </span>
            </button>
            <button
              onClick={handleShare}
              className="flex items-center justify-center gap-1.5 rounded-full border-2 border-ink bg-surface px-4 py-2.5 text-sm font-bold text-foreground transition-all hover:-translate-y-0.5 hover:bg-surface-muted hover:shadow-hard-sm"
            >
              <Share2 size={15} strokeWidth={2.25} aria-hidden />
              Share
            </button>
          </div>
        </div>

        {/* Utilities */}
        <div className="flex items-center justify-between gap-3 border-t-2 border-ink px-5 py-3.5">
          <button
            onClick={() => router.push("/report?resourceId=" + resourceId)}
            className="text-xs font-bold uppercase tracking-wider text-foreground/60 transition-colors hover:text-foreground"
          >
            Report issue
          </button>
          {isOwner && (
            <div className="flex items-center gap-4">
              <button
                onClick={() => setEditOpen(true)}
                disabled={isDeleting}
                className="inline-flex items-center gap-1 text-xs font-bold uppercase tracking-wider text-foreground transition-opacity hover:opacity-70 disabled:opacity-50"
              >
                <Pencil size={13} strokeWidth={2.25} aria-hidden />
                Edit
              </button>
              <button
                onClick={() => setConfirmDelete(true)}
                disabled={isDeleting}
                className="inline-flex items-center gap-1 text-xs font-bold uppercase tracking-wider text-danger transition-opacity hover:opacity-70 disabled:opacity-50"
              >
                <Trash2 size={13} strokeWidth={2.25} aria-hidden />
                {isDeleting ? "Deleting…" : "Delete"}
              </button>
            </div>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={confirmDelete}
        title="Delete this resource?"
        message="This will permanently remove the resource and its file. This action cannot be undone."
        busy={isDeleting}
        busyLabel="Deleting…"
        onConfirm={handleDelete}
        onCancel={() => setConfirmDelete(false)}
      />

      {isOwner && (
        <EditResourceDialog
          resourceId={resourceId}
          initial={editable}
          open={editOpen}
          onClose={() => setEditOpen(false)}
        />
      )}
    </>
  );
}
