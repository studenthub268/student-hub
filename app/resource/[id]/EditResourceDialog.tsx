"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { CheckCircle2, File as FileIcon, Link2, Loader2, Upload, X, XCircle } from "lucide-react";
import { toast } from "react-hot-toast";
import { RESOURCE_TYPES, SUBJECTS, DEPARTMENTS } from "@/lib/constants";
import { MAX_FILE_SIZE, MAX_FILE_SIZE_MB } from "@/lib/uploads";
import { formatFileSize, getErrorMessage } from "@/lib/utils";
import { updateResource, replaceResourceSource } from "@/lib/actions/resources";
import { probeResourceLink } from "@/lib/actions/drive";
import { uploadFileWithProgress } from "@/lib/upload-file";

export interface EditableResource {
  title: string;
  description: string | null;
  type: string;
  subject: string;
  professor: string | null;
  author: string | null;
  department: string | null;
}

/**
 * Owner-only editor: change the details, and (optionally) replace the file or
 * link. A replacement runs the same checks as the upload form — R2 files pass
 * /api/upload's MIME and size gates, links are probed server-side.
 */
export default function EditResourceDialog({
  resourceId,
  initial,
  open,
  onClose,
}: {
  resourceId: string;
  initial: EditableResource;
  open: boolean;
  onClose: () => void;
}) {
  if (!open) return null;
  // Mounted only while open, so every open starts from the saved values and a
  // cancelled edit can't leak into the next one.
  return (
    <EditResourceForm resourceId={resourceId} initial={initial} onClose={onClose} />
  );
}

type LinkProbe =
  | { status: "idle" | "probing"; message?: never }
  | { status: "ok"; message?: never }
  | { status: "error"; message: string };

function EditResourceForm({
  resourceId,
  initial,
  onClose,
}: {
  resourceId: string;
  initial: EditableResource;
  onClose: () => void;
}) {
  const router = useRouter();
  const [title, setTitle] = useState(initial.title);
  const [description, setDescription] = useState(initial.description ?? "");
  const [type, setType] = useState(initial.type);
  const [subject, setSubject] = useState(initial.subject);
  const [professor, setProfessor] = useState(initial.professor ?? "");
  const [author, setAuthor] = useState(initial.author ?? "");
  const [department, setDepartment] = useState(initial.department ?? "");
  const [isSaving, setIsSaving] = useState(false);

  /* ---- Optional new source: same two modes as the upload form. ---- */
  const [source, setSource] = useState<"r2" | "link">("r2");
  const [file, setFile] = useState<File | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [linkUrl, setLinkUrl] = useState("");
  const [linkProbe, setLinkProbe] = useState<LinkProbe>({ status: "idle" });
  const linkProbeSeq = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Debounced server probe of the pasted link — the same action the upload
  // form calls, so a bad or private link is caught before saving.
  useEffect(() => {
    if (source !== "link") return;
    const trimmed = linkUrl.trim();
    const seq = ++linkProbeSeq.current;
    const timer = setTimeout(async () => {
      if (linkProbeSeq.current !== seq) return;
      if (!trimmed) {
        setLinkProbe({ status: "idle" });
        return;
      }
      setLinkProbe({ status: "probing" });
      try {
        const result = await probeResourceLink(trimmed);
        if (linkProbeSeq.current !== seq) return;
        setLinkProbe(
          result.ok ? { status: "ok" } : { status: "error", message: result.error }
        );
      } catch {
        if (linkProbeSeq.current !== seq) return;
        setLinkProbe({ status: "error", message: "Couldn't check that link — try again." });
      }
    }, 800);
    return () => clearTimeout(timer);
  }, [linkUrl, source]);

  // Esc closes; page scroll locks while open. Both mirror the site's other
  // dialogs.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isSaving) onClose();
    };
    document.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [isSaving, onClose]);

  const pickFile = (picked: File | null) => {
    if (!picked) {
      setFile(null);
      return;
    }
    if (picked.size > MAX_FILE_SIZE) {
      toast.error(`That file is over ${MAX_FILE_SIZE_MB}MB — please pick a smaller file.`);
      return;
    }
    setFile(picked);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSaving) return;
    if (title.trim().length < 3) {
      toast.error("The title must be at least 3 characters.");
      return;
    }
    if (subject.trim().length < 2) {
      toast.error("Please add a subject.");
      return;
    }
    if (!type) {
      toast.error("Please select a resource type.");
      return;
    }

    const wantsNewLink = source === "link" && linkUrl.trim().length > 0;
    const wantsNewFile = source === "r2" && file !== null;
    if (wantsNewLink && linkProbe.status !== "ok") {
      toast.error(
        linkProbe.status === "error"
          ? linkProbe.message
          : "Wait for the link to be checked before saving."
      );
      return;
    }

    setIsSaving(true);
    setUploadProgress(0);
    try {
      // Replace the source first: if it fails, nothing about the resource has
      // changed yet, so the details stay as they were.
      if (wantsNewLink) {
        await replaceResourceSource(resourceId, { source: "link", linkUrl: linkUrl.trim() });
      } else if (wantsNewFile && file) {
        const { key, publicUrl } = await uploadFileWithProgress(
          file,
          crypto.randomUUID(),
          setUploadProgress
        );
        await replaceResourceSource(resourceId, {
          source: "r2",
          fileUrl: publicUrl,
          fileKey: key,
          fileType: file.type,
          fileSize: file.size,
        });
      }

      await updateResource(resourceId, {
        title: title.trim(),
        description: description.trim() || undefined,
        type,
        subject: subject.trim(),
        professor: type === "book" ? undefined : professor.trim() || undefined,
        author: type === "book" ? author.trim() || undefined : undefined,
        department: department.trim() || undefined,
      });

      toast.success(wantsNewLink || wantsNewFile ? "Resource and file updated" : "Resource updated");
      onClose();
      router.refresh();
    } catch (error) {
      toast.error(getErrorMessage(error, "Couldn't save your changes"));
      router.refresh();
    } finally {
      setIsSaving(false);
    }
  };

  const fieldClass =
    "flex h-12 w-full rounded-xl border-2 border-ink bg-surface px-3 text-sm font-medium text-foreground shadow-hard-sm placeholder:text-foreground/60 focus:outline-none focus:shadow-hard transition-all";
  const labelClass = "mb-1.5 block text-xs font-bold uppercase tracking-wider text-foreground/70";

  /* .scrim / .panel-in are opacity 0 until data-shown flips to true. Without
     it the overlay is invisible but still blocks every click — which reads as
     a frozen page.

     Portalled to <body> at z-[100], the same layer as ConfirmDialog: the
     dialog lives inside the page's right rail, and the navbar (z-[60]) would
     otherwise paint over its title, close button and top fields. */
  if (typeof document === "undefined") return null;

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-3 sm:p-4">
      <div
        data-shown="true"
        className="scrim absolute inset-0 bg-foreground/50"
        onClick={() => {
          if (!isSaving) onClose();
        }}
      />
      <form
        onSubmit={handleSubmit}
        noValidate
        role="dialog"
        aria-modal="true"
        aria-label="Edit resource"
        data-shown="true"
        className="panel-in relative max-h-[calc(100dvh-1.5rem)] w-full max-w-lg overflow-y-auto rounded-[1.5rem] border-2 border-ink bg-surface p-5 shadow-hard-lg sm:rounded-[2rem] sm:p-8"
      >
        <div className="mb-5 flex items-start justify-between gap-4">
          <div>
            <h2 className="text-xl font-bold text-foreground">Edit resource</h2>
            <p className="mt-1 text-sm font-medium text-foreground/60">
              Change the details, or replace the file or link.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving}
            aria-label="Close editor"
            className="rounded-full border-2 border-ink p-1.5 hover:bg-surface-muted disabled:opacity-50"
          >
            <X size={16} strokeWidth={2.25} aria-hidden />
          </button>
        </div>

        <div className="space-y-4">
          <div>
            <label className={labelClass} htmlFor="edit-title">
              Title <span className="text-danger">*</span>
            </label>
            <input
              id="edit-title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={100}
              required
              className={fieldClass}
            />
          </div>

          <div>
            <label className={labelClass} htmlFor="edit-description">
              Description
            </label>
            <textarea
              id="edit-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={500}
              rows={3}
              className="flex w-full rounded-xl border-2 border-ink bg-surface px-3 py-2.5 text-sm font-medium text-foreground shadow-hard-sm placeholder:text-foreground/60 focus:outline-none focus:shadow-hard transition-all"
            />
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className={labelClass} htmlFor="edit-type">
                Resource type <span className="text-danger">*</span>
              </label>
              <select
                id="edit-type"
                value={type}
                onChange={(e) => setType(e.target.value)}
                required
                className={`${fieldClass} appearance-none`}
              >
                <option value="" disabled>
                  Select a type…
                </option>
                {RESOURCE_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
                {!RESOURCE_TYPES.some((t) => t.value === type) && type && (
                  <option value={type}>{type}</option>
                )}
              </select>
            </div>

            <div>
              <label className={labelClass} htmlFor="edit-subject">
                Subject <span className="text-danger">*</span>
              </label>
              <input
                id="edit-subject"
                type="text"
                list="edit-subject-list"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                maxLength={50}
                required
                className={fieldClass}
              />
              <datalist id="edit-subject-list">
                {SUBJECTS.map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
            </div>
          </div>

          <div>
            <label className={labelClass} htmlFor="edit-department">
              Department
            </label>
            <input
              id="edit-department"
              type="text"
              list="edit-department-list"
              value={department}
              onChange={(e) => setDepartment(e.target.value)}
              maxLength={50}
              className={fieldClass}
            />
            <datalist id="edit-department-list">
              {DEPARTMENTS.map((d) => (
                <option key={d} value={d} />
              ))}
            </datalist>
          </div>

          <div>
            <label className={labelClass} htmlFor="edit-contributor">
              {type === "book" ? "Author name" : "Professor name"}
            </label>
            <input
              id="edit-contributor"
              type="text"
              value={type === "book" ? author : professor}
              onChange={(e) => {
                if (type === "book") setAuthor(e.target.value);
                else setProfessor(e.target.value);
              }}
              maxLength={type === "book" ? 100 : 50}
              className={fieldClass}
            />
          </div>

          {/* Replace the file or link — optional. Leave it untouched to keep
              the current one. */}
          <div className="rounded-[1rem] border-2 border-dashed border-ink/40 p-4">
            <p className={labelClass}>Replace file or link</p>
            <p className="-mt-1 mb-3 text-xs font-medium text-foreground/60">
              Optional. Leave this alone to keep the current file or link.
            </p>

            <div className="mb-3 grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setSource("r2")}
                aria-pressed={source === "r2"}
                disabled={isSaving}
                className={`flex min-h-11 items-center justify-center gap-1.5 rounded-full border-2 px-3 py-2 text-xs font-bold transition-all ${
                  source === "r2"
                    ? "border-ink bg-accent text-accent-contrast shadow-hard-sm"
                    : "border-ink bg-surface text-foreground hover:bg-surface-muted"
                }`}
              >
                <Upload size={14} strokeWidth={2.25} aria-hidden />
                Upload file
              </button>
              <button
                type="button"
                onClick={() => setSource("link")}
                aria-pressed={source === "link"}
                disabled={isSaving}
                className={`flex min-h-11 items-center justify-center gap-1.5 rounded-full border-2 px-3 py-2 text-xs font-bold transition-all ${
                  source === "link"
                    ? "border-ink bg-accent text-accent-contrast shadow-hard-sm"
                    : "border-ink bg-surface text-foreground hover:bg-surface-muted"
                }`}
              >
                <Link2 size={14} strokeWidth={2.25} aria-hidden />
                Paste link
              </button>
            </div>

            {source === "link" ? (
              <>
                <input
                  type="url"
                  value={linkUrl}
                  onChange={(e) => setLinkUrl(e.target.value)}
                  disabled={isSaving}
                  placeholder="https://drive.google.com/… or any public link"
                  autoComplete="off"
                  spellCheck={false}
                  aria-label="New public link"
                  className={fieldClass}
                />
                <div className="mt-2">
                  {linkProbe.status === "probing" && (
                    <p className="flex items-center gap-2 text-xs font-bold text-foreground/60">
                      <Loader2 size={13} className="animate-spin" aria-hidden />
                      Checking the link…
                    </p>
                  )}
                  {linkProbe.status === "ok" && (
                    <p className="flex items-start gap-2 text-xs font-bold text-success">
                      <CheckCircle2 size={13} className="mt-0.5 shrink-0" aria-hidden />
                      Link verified — it will replace the current one.
                    </p>
                  )}
                  {linkProbe.status === "error" && (
                    <p className="flex items-start gap-2 text-xs font-bold text-danger">
                      <XCircle size={13} className="mt-0.5 shrink-0" aria-hidden />
                      {linkProbe.message}
                    </p>
                  )}
                </div>
              </>
            ) : file ? (
              <div className="flex items-center justify-between gap-3 rounded-xl border-2 border-ink bg-surface p-2.5">
                <div className="flex min-w-0 items-center gap-2">
                  <FileIcon size={18} strokeWidth={2} className="shrink-0" aria-hidden />
                  <div className="min-w-0">
                    <p className="truncate text-xs font-bold text-foreground">{file.name}</p>
                    <p className="text-xs font-medium text-foreground/60">
                      {formatFileSize(file.size)}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setFile(null)}
                  disabled={isSaving}
                  aria-label="Remove selected file"
                  className="shrink-0 rounded-full border-2 border-ink p-1.5 hover:bg-surface-muted disabled:opacity-50"
                >
                  <X size={14} strokeWidth={2.25} aria-hidden />
                </button>
              </div>
            ) : (
              <>
                <input
                  ref={fileInputRef}
                  id="edit-file"
                  type="file"
                  accept=".pdf,.png,.jpg,.jpeg,.docx"
                  disabled={isSaving}
                  onChange={(e) => pickFile(e.target.files?.[0] ?? null)}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isSaving}
                  className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border-2 border-ink bg-surface-muted px-3 py-2 text-xs font-bold text-foreground hover:bg-surface disabled:opacity-50"
                >
                  <Upload size={14} strokeWidth={2.25} aria-hidden />
                  Choose a new file (PDF, JPG, PNG, DOCX up to {MAX_FILE_SIZE_MB}MB)
                </button>
              </>
            )}

            {isSaving && source === "r2" && file && (
              <div className="mt-3">
                <div className="h-2 w-full overflow-hidden rounded-full border border-line bg-surface-muted">
                  <div
                    className="h-full rounded-full bg-accent transition-all duration-200"
                    style={{ width: `${uploadProgress}%` }}
                  />
                </div>
                <p className="mt-1 text-center text-xs font-bold text-foreground/60">
                  {uploadProgress < 100 ? `Uploading… ${uploadProgress}%` : "Finishing…"}
                </p>
              </div>
            )}
          </div>
        </div>

        <div className="mt-6 flex flex-col gap-3 sm:flex-row">
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving}
            className="h-12 flex-1 rounded-full border-2 border-ink bg-surface text-sm font-bold tracking-wider text-foreground hover:bg-surface-muted transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={isSaving}
            className="h-12 flex-1 rounded-full border-2 border-ink bg-ink on-ink text-sm font-bold tracking-wider hover:-translate-y-0.5 hover:shadow-hard-accent-sm transition-all disabled:opacity-50 disabled:hover:translate-y-0"
          >
            {isSaving ? "Saving…" : "Save changes"}
          </button>
        </div>
      </form>
    </div>,
    document.body
  );
}
