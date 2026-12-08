"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import { useRouter } from "next/navigation";
import { useDropzone } from "react-dropzone";
import { Upload, File, X, AlertTriangle, Link as LinkIcon, Link2, Loader2, CheckCircle2, XCircle } from "lucide-react";
import { toast } from "react-hot-toast";
import {
  notify,
  requestNotificationPermission,
} from "@/lib/notify";
import { SUBJECTS, RESOURCE_TYPES, DEPARTMENTS } from "@/lib/constants";
import { MAX_FILE_SIZE, MAX_FILE_SIZE_MB } from "@/lib/uploads";
import { DRIVE_FILE_TYPE } from "@/lib/drive";
import { formatFileSize, formatFileType, getErrorMessage } from "@/lib/utils";
import { uploadResource, checkDuplicateResources } from "@/lib/actions/resources";
import { probeResourceLink, type LinkKind } from "@/lib/actions/drive";
import { usePresence } from "@/components/ui/usePresence";
import Link from "next/link";

export default function UploadForm() {
  const router = useRouter();

  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [subject, setSubject] = useState("");
  const [type, setType] = useState("");
  const [professor, setProfessor] = useState("");
  const [author, setAuthor] = useState("");
  const [department, setDepartment] = useState("");
  const [isUploading, setIsUploading] = useState(false);
  const [duplicates, setDuplicates] = useState<{ id: string; title: string; subject: string; department: string | null; uploader: { name: string | null } | null }[]>([]);
  const [showDuplicateWarning, setShowDuplicateWarning] = useState(false);
  // Modal presence: scrim + card animate in AND out (see usePresence).
  const { mounted: dupMounted, shown: dupShown } = usePresence(showDuplicateWarning);

  // Escape closes the duplicate warning (unless an upload is mid-flight) —
  // every other dialog on the site offers Esc, this one used to trap the
  // keyboard behind it.
  useEffect(() => {
    if (!showDuplicateWarning) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isUploading) {
        setShowDuplicateWarning(false);
        setDuplicates([]);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [showDuplicateWarning, isUploading]);

  /* ---- Link mode: file source toggle + pasted-link state. ----
     Two ways to contribute: upload the file here (≤4 MB, stored in the
     platform's R2 bucket) or paste ANY public link — a Google Drive file or
     folder, a YouTube video, or any website — verified at save time. Link
     state is its own little machine: raw link text, probe status
     (idle/probing/ok/error), the probe-reported kind, and the metadata used
     to pre-fill type/size. */
  const [source, setSource] = useState<"r2" | "link">("r2");
  const [linkUrl, setLinkUrl] = useState("");
  const [linkProbe, setLinkProbe] = useState<
    | { status: "idle"; kind: null; fileName: null; fileSize: null; fileType: null }
    | { status: "probing"; kind: null; fileName: null; fileSize: null; fileType: null }
    | { status: "ok"; kind: LinkKind; fileName: string | null; fileSize: number | null; fileType: string | null }
    | { status: "error"; message: string; kind: null; fileName: null; fileSize: null; fileType: null }
  >({ status: "idle", kind: null, fileName: null, fileSize: null, fileType: null });
  const linkProbeSeq = useRef(0);

  const onDrop = useCallback((acceptedFiles: File[]) => {
    if (acceptedFiles && acceptedFiles.length > 0) {
      setFile(acceptedFiles[0]);
      // A newly picked file is a new logical upload — never reuse the key.
      uploadIdRef.current = crypto.randomUUID();
    }
  }, []);

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    // Reject oversized files at the drop, with the reason — the server would
    // reject them anyway, and a silent no-op on drop looks like a broken page.
    maxSize: MAX_FILE_SIZE,
    onDropRejected: (rejections) => {
      const tooLarge = rejections.some((r) => r.errors.some((e) => e.code === "file-too-large"));
      toast.error(
        tooLarge
          ? `That file is over ${MAX_FILE_SIZE_MB}MB — please upload a smaller file.`
          : "That file type isn't supported. Use PDF, PNG, JPG or DOCX."
      );
    },
    maxFiles: 1,
    accept: {
      'application/pdf': ['.pdf'],
      'image/*': ['.png', '.jpg', '.jpeg'],
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
    }
  });

  const [uploadProgress, setUploadProgress] = useState(0);

  /* Debounced live probe of the pasted link: 800ms after typing stops,
     validate server-side (Drive / YouTube / website) and (on success)
     harvest filename/size for the chips. All state changes happen inside the
     debounced callback (not synchronously in the effect body), and every run
     bumps a sequence counter so only the latest probe's result may land — a
     race from fast typing can't overwrite a newer probe. */
  useEffect(() => {
    if (source !== "link") return;
    const trimmed = linkUrl.trim();
    const seq = ++linkProbeSeq.current;
    const timer = setTimeout(async () => {
      if (linkProbeSeq.current !== seq) return; // superseded while waiting
      if (!trimmed) {
        setLinkProbe({ status: "idle", kind: null, fileName: null, fileSize: null, fileType: null });
        return;
      }
      setLinkProbe({ status: "probing", kind: null, fileName: null, fileSize: null, fileType: null });
      try {
        const result = await probeResourceLink(trimmed);
        if (linkProbeSeq.current !== seq) return; // stale — newer probe in flight
        if (result.ok) {
          setLinkProbe({
            status: "ok",
            kind: result.kind,
            fileName: result.fileName,
            fileSize: result.fileSize,
            fileType: result.fileType,
          });
        } else {
          setLinkProbe({ status: "error", message: result.error, kind: null, fileName: null, fileSize: null, fileType: null });
        }
      } catch {
        if (linkProbeSeq.current !== seq) return;
        setLinkProbe({ status: "error", message: "Couldn't check that link — try again.", kind: null, fileName: null, fileSize: null, fileType: null });
      }
    }, 800);
    return () => clearTimeout(timer);
  }, [linkUrl, source]);

  // Idempotency key: one stable UUID per logical upload, shared by the file
  // PUT and the resource insert. A retry after a lost response (flaky mobile
  // network, tab closed at "Saving resource…") dedupes server-side instead of
  // saving the resource twice. A newly picked file starts a new upload.
  const uploadIdRef = useRef<string>(crypto.randomUUID());
  const uploadInFlightRef = useRef(false);

  // XHR (not fetch) so we get real upload progress events for the bar.
  const uploadFileWithProgress = (formData: FormData) =>
    new Promise<{ key: string; publicUrl: string; uploadId?: string }>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/upload");
      // Bounded wait: without this a stalled connection leaves the button on
      // "Uploading…" forever with no way for the user to know it died.
      xhr.timeout = 120000;
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          setUploadProgress(Math.min(99, Math.round((e.loaded / e.total) * 100)));
        }
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(JSON.parse(xhr.responseText) as { key: string; publicUrl: string; uploadId?: string });
          } catch {
            reject(new Error("The server returned an unreadable response. Please try again."));
          }
          return;
        }
        // 413 comes from the hosting platform's body limit, not from the
        // handler — its body is plain text, so parsing it would throw and the
        // user would only see a generic "Upload failed".
        if (xhr.status === 413) {
          reject(new Error(`That file is too large to upload. Maximum size is ${MAX_FILE_SIZE_MB}MB.`));
          return;
        }
        try {
          const data = JSON.parse(xhr.responseText) as { error?: string };
          reject(new Error(data.error || "Failed to upload file"));
        } catch {
          reject(new Error(`Upload failed (server said ${xhr.status}). Please try again.`));
        }
      };
      xhr.onerror = () => reject(new Error("Upload failed — check your connection and try again."));
      xhr.ontimeout = () => reject(new Error("The upload timed out. Please try again on a stronger connection."));
      xhr.send(formData);
    });

  const doUpload = async () => {
    if (uploadInFlightRef.current) return;
    if (source === "r2" && !file) return;
    if (source === "link" && linkProbe.status !== "ok") return;
    // Re-entry guard: the duplicate-warning modal's "Upload anyway" used to
    // fire this twice (click handler + implicit form submit) — and a rapid
    // double-click here can still race React's disabled state.
    uploadInFlightRef.current = true;
    setIsUploading(true);
    setShowDuplicateWarning(false);
    setUploadProgress(0);

    // Ask for OS notification permission inside this tap (iOS requires a
    // user gesture; desktop shows the browser prompt). Denied/unsupported is
    // fine — notify() falls back to the in-page toast.
    void requestNotificationPermission();

    try {
      let result;
      if (source === "link") {
        /* Link mode: no file transfer at all — save the resource row pointing
           at the verified public link. For Drive, file_key carries the file
           id; for a YouTube video the id; for a website the host marker.
           The server normalizes all of it. The probe already verified the
           link; the action re-verifies as the authoritative gate. */
        const trimmed = linkUrl.trim();
        result = await uploadResource({
          title,
          description,
          type,
          subject,
          professor: type === "book" ? undefined : professor.trim() || undefined,
          author: type === "book" ? author.trim() || undefined : undefined,
          department: department.trim() || undefined,
          file_url: trimmed,
          file_key: trimmed, // replaced by the canonical id/marker server-side
          // Real MIME when the probe harvested one (Drive PDF/ZIP/video… —
          // powers the type chip on cards); synthetic markers render as
          // "DRIVE" / "VIDEO" / "LINK" otherwise. Either way it disables
          // byte proxying for the resource page.
          file_type: linkProbe.fileType ?? DRIVE_FILE_TYPE,
          file_size: linkProbe.fileSize ?? undefined,
          uploadId: uploadIdRef.current,
          source: "link",
        });
      } else {
        // Non-null here is guaranteed by handleSubmit's file check (the only
        // caller besides the duplicate-modal's "Upload anyway", which only
        // renders when validation already passed).
        const picked = file!;
        const formData = new FormData();
        formData.append("file", picked);
        formData.append("uploadId", uploadIdRef.current);

        const { key, publicUrl } = await uploadFileWithProgress(formData);
        setUploadProgress(100);

        result = await uploadResource({
          title,
          description,
          type,
          subject,
          professor: type === "book" ? undefined : professor.trim() || undefined,
          author: type === "book" ? author.trim() || undefined : undefined,
          department: department.trim() || undefined,
          file_url: publicUrl,
          file_key: key,
          file_type: picked.type,
          file_size: picked.size,
          uploadId: uploadIdRef.current,
          source: "r2",
        });
      }

      // Native OS notification when permitted (survives leaving the tab —
      // important for big files on slow networks); branded toast otherwise.
      void notify(
        "success",
        result?.alreadyExisted ? "Upload already saved" : "Resource published",
        result?.alreadyExisted ? `“${title}” was already saved — no duplicate created.` : `“${title}” is now live for other students.`,
      );
      router.push("/browse");
      router.refresh();
    } catch (error) {
      void notify("error", "Upload failed", getErrorMessage(error, "Failed to publish resource"));
      setIsUploading(false);
    } finally {
      uploadInFlightRef.current = false;
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (source === "r2") {
      if (!file) {
        toast.error("Please select a file to upload");
        return;
      }

      // Check size here too, not only in the dropzone: a file picked before its
      // limit changed (or restored from a saved form) still reaches this path.
      if (file.size > MAX_FILE_SIZE) {
        toast.error(`That file is over ${MAX_FILE_SIZE_MB}MB — please upload a smaller file.`);
        return;
      }
    } else {
      if (linkProbe.status !== "ok") {
        toast.error(
          linkProbe.status === "error"
            ? linkProbe.message
            : "Paste a link and wait for it to be verified first."
        );
        return;
      }
    }

    if (!subject || !type) {
      toast.error("Please select a subject and resource type");
      return;
    }

    // Check for duplicates before uploading — same title only counts when
    // the department matches too (a different department = a new resource).
    if (title.trim().length >= 3 && subject.trim().length >= 2) {
      const found = await checkDuplicateResources(title.trim(), subject.trim(), department.trim() || undefined);
      if (found.length > 0) {
        setDuplicates(found);
        setShowDuplicateWarning(true);
        return;
      }
    }

    await doUpload();
  };

  return (
    <form onSubmit={handleSubmit} noValidate className="space-y-6 sm:space-y-8">
      <div>
        <label className="mb-2 block text-sm font-bold text-foreground tracking-wider">Title <span className="text-danger">*</span></label>
        <input
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="e.g., Midterm Past Paper 2023"
          required
          className="w-full h-14 px-4 rounded-xl border-2 border-ink bg-surface text-base font-medium text-foreground shadow-hard-sm focus:outline-none focus:shadow-hard transition-all placeholder:text-foreground/60"
        />
      </div>

      <div>
        <label className="mb-2 block text-sm font-bold text-foreground tracking-wider">Description</label>
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Briefly describe what this resource contains..."
          className="flex min-h-[120px] w-full rounded-xl border-2 border-ink bg-surface px-4 py-3 text-base font-medium shadow-hard-sm placeholder:text-foreground/60 focus:outline-none focus:shadow-hard transition-all"
        />
      </div>

      <div>
        <label className="mb-2 block text-sm font-bold text-foreground tracking-wider">Department</label>
        <input
          type="text"
          list="department-list"
          value={department}
          onChange={(e) => setDepartment(e.target.value)}
          placeholder="Select or type a department..."
          className="flex h-14 w-full rounded-xl border-2 border-ink bg-surface px-4 py-2 text-base font-medium shadow-hard-sm focus:outline-none focus:shadow-hard transition-all placeholder:text-foreground/60"
        />
        <datalist id="department-list">
          {DEPARTMENTS.map((d) => (
            <option key={d} value={d} />
          ))}
        </datalist>
        <p className="mt-1.5 text-xs font-medium text-foreground/60">Optional — helps categorize your resource</p>
      </div>

      <div className="grid grid-cols-1 gap-8 sm:grid-cols-2">
        <div>
          <label className="mb-2 block text-sm font-bold text-foreground tracking-wider">Resource Type <span className="text-danger">*</span></label>
          <select
            value={type}
            onChange={(e) => setType(e.target.value)}
            required
            className="flex h-14 w-full rounded-xl border-2 border-ink bg-surface px-4 py-2 text-base font-medium shadow-hard-sm focus:outline-none focus:shadow-hard transition-all appearance-none"
          >
            <option value="" disabled>Select a type...</option>
            {RESOURCE_TYPES.map((t) => (
              <option key={t.value} value={t.value}>{t.label}</option>
            ))}
          </select>
        </div>

        <div>
          <label className="mb-2 block text-sm font-bold text-foreground tracking-wider">Subject <span className="text-danger">*</span></label>
          <input
            type="text"
            list="subject-list"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            placeholder="Select or type a subject..."
            required
            className="flex h-14 w-full rounded-xl border-2 border-ink bg-surface px-4 py-2 text-base font-medium shadow-hard-sm focus:outline-none focus:shadow-hard transition-all placeholder:text-foreground/60"
          />
          <datalist id="subject-list">
            {SUBJECTS.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
          <p className="mt-1.5 text-xs font-medium text-foreground/60">Pick from the list or type your own subject</p>
        </div>
      </div>

      {/* Contributor field: label changes per resource type. Books show
          "Author", everything else shows "Professor". The value is stored in
          the matching column (author / professor) on the server. */}
      <div>
        <label className="mb-2 block text-sm font-bold text-foreground tracking-wider">
          {type === "book" ? "Author Name" : "Professor Name"}
          <span className="text-danger">*</span>
        </label>
        <input
          type="text"
          value={type === "book" ? author : professor}
          onChange={(e) => {
            if (type === "book") setAuthor(e.target.value);
            else setProfessor(e.target.value);
          }}
          placeholder={type === "book" ? "e.g., Jane Austen" : "e.g., Dr. Ahmed Khan"}
          className="w-full h-14 px-4 rounded-xl border-2 border-ink bg-surface text-base font-medium text-foreground shadow-hard-sm focus:outline-none focus:shadow-hard transition-all placeholder:text-foreground/60"
        />
        <p className="mt-1.5 text-xs font-medium text-foreground/60">
          {type === "book"
            ? "The book&apos;s author — helps other students find the right materials"
            : "Optional — helps other students find the right materials"}
        </p>
      </div>

      <div>
        <label className="mb-2 block text-sm font-bold text-foreground tracking-wider">File <span className="text-danger">*</span></label>

        {/* Source toggle: upload to the platform's storage, or paste any
            public link — Google Drive (file or folder), a YouTube video, or
            any website (no 4MB cap). Mobile: full-height tap targets
            (min-h-12 ≈ 48px, Apple/Google's minimum), evenly split so neither
            pill wraps at 320px. */}
        <div className="mb-4 grid grid-cols-2 gap-2.5 sm:gap-3">
          <button
            type="button"
            onClick={() => setSource("r2")}
            aria-pressed={source === "r2"}
            className={`flex min-h-12 items-center justify-center gap-1.5 sm:gap-2 rounded-full border-2 px-3 sm:px-4 py-2.5 text-sm font-bold transition-all ${
              source === "r2"
                ? "border-ink bg-accent text-accent-contrast shadow-hard-sm"
                : "border-ink bg-surface text-foreground hover:bg-surface-muted"
            }`}
          >
            <Upload size={16} strokeWidth={2.25} className="shrink-0" aria-hidden />
            <span className="whitespace-nowrap">Upload file</span>
          </button>
          <button
            type="button"
            onClick={() => setSource("link")}
            aria-pressed={source === "link"}
            className={`flex min-h-12 items-center justify-center gap-1.5 sm:gap-2 rounded-full border-2 px-3 sm:px-4 py-2.5 text-sm font-bold transition-all ${
              source === "link"
                ? "border-ink bg-accent text-accent-contrast shadow-hard-sm"
                : "border-ink bg-surface text-foreground hover:bg-surface-muted"
            }`}
          >
            <Link2 size={16} strokeWidth={2.25} className="shrink-0" aria-hidden />
            <span className="whitespace-nowrap">Paste link</span>
          </button>
        </div>

        {source === "link" ? (
          <div className="rounded-[1rem] border-2 border-ink bg-surface p-4 shadow-hard-sm">
            <label className="mb-2 block text-xs font-bold uppercase tracking-wider text-foreground/70" htmlFor="resource-link">
              Public link
            </label>
            <input
              id="resource-link"
              type="url"
              value={linkUrl}
              onChange={(e) => setLinkUrl(e.target.value)}
              placeholder="https://youtube.com/watch?v=… or https://drive.google.com/… or any website"
              autoComplete="off"
              spellCheck={false}
              className="flex h-14 w-full rounded-xl border-2 border-ink bg-surface px-4 text-base font-medium shadow-hard-sm placeholder:text-foreground/60 focus:outline-none focus:shadow-hard transition-all"
            />
            <p className="mt-2 text-xs font-medium text-foreground/60">
              Paste any public link — a <strong>YouTube video</strong>, a
              <strong> Google Drive</strong> file or folder, or any
              <strong> website</strong>. For Drive, right-click the file or
              folder → <strong>Share</strong> → set “General access” to
              <strong> Anyone with the link</strong> → Copy link. No upload
              size limit — nothing is stored on the site.
            </p>

            {/* Probe status: live feedback while the uploader can still fix
                a private or malformed link. */}
            <div className="mt-3" aria-live="polite">
              {linkProbe.status === "probing" && (
                <p className="flex items-center gap-2 text-sm font-bold text-foreground/60">
                  <Loader2 size={15} className="animate-spin" aria-hidden />
                  Checking the link…
                </p>
              )}
              {linkProbe.status === "ok" && (
                <p className="flex items-start gap-2 text-sm font-bold text-success">
                  <CheckCircle2 size={15} className="mt-0.5 shrink-0" aria-hidden />
                  {linkProbe.kind === "drive-folder"
                    ? `Drive folder verified${linkProbe.fileName ? ` · ${linkProbe.fileName}` : ""}`
                    : linkProbe.kind === "youtube"
                      ? `YouTube video verified${linkProbe.fileName ? ` · ${linkProbe.fileName}` : ""}`
                      : linkProbe.kind === "website"
                        ? `Website link verified${linkProbe.fileName ? ` · ${linkProbe.fileName}` : ""}`
                        : `Drive file verified${
                            linkProbe.fileType ? ` · ${formatFileType(linkProbe.fileType)}` : ""
                          }${linkProbe.fileSize ? ` · ${formatFileSize(linkProbe.fileSize)}` : ""}`}
                </p>
              )}
              {linkProbe.status === "error" && (
                <p className="flex items-start gap-2 text-sm font-bold text-danger">
                  <XCircle size={15} className="mt-0.5 shrink-0" aria-hidden />
                  {linkProbe.message}
                </p>
              )}
            </div>
          </div>
        ) : !file ? (
          <div
            {...getRootProps()}
            // Drag state is an accent TINT, not a fill: the copy inside is
            // dark, and a solid accent would leave it unreadable mid-drag.
            // Mobile: py-10 keeps the tall tap target without pushing the
            // submit button off-screen on short viewports.
            className={`mt-2 flex cursor-pointer flex-col items-center justify-center rounded-[1rem] border-2 border-dashed border-ink px-4 py-10 sm:px-6 sm:py-12 transition-all ${
              isDragActive ? "bg-accent/15 scale-[1.02]" : "bg-surface-muted hover:bg-surface-muted"
            }`}
          >
            <input {...getInputProps()} />
            <div className="h-14 w-14 sm:h-16 sm:w-16 rounded-full border-2 border-ink bg-surface flex items-center justify-center mb-4 sm:mb-6">
              <Upload className="h-7 w-7 sm:h-8 sm:w-8 text-foreground" strokeWidth={1.5} />
            </div>
            <div className="text-center">
              <p className="text-base sm:text-lg font-bold text-foreground">
                Click to upload or drag and drop
              </p>
              <p className="mt-2 text-sm font-medium text-foreground/60 tracking-wider">PDF, JPG, PNG, DOCX (up to {MAX_FILE_SIZE_MB}MB)
              </p>
            </div>
          </div>
        ) : (
          <div className="mt-2 flex items-center justify-between gap-3 rounded-[1rem] border-2 border-ink bg-surface p-3 shadow-hard-sm sm:p-4">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex h-11 w-11 sm:h-14 sm:w-14 flex-shrink-0 items-center justify-center rounded-[0.5rem] bg-accent border-2 border-ink text-accent-contrast">
                <File size={22} className="sm:hidden" strokeWidth={1.5} />
                <File size={24} className="hidden sm:block" strokeWidth={1.5} />
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm sm:text-base font-bold text-foreground">{file.name}</p>
                <p className="text-xs sm:text-sm font-medium text-foreground/60 tracking-wider">{formatFileSize(file.size)}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setFile(null)}
              aria-label="Remove selected file"
              className="flex-shrink-0 rounded-full border-2 border-ink p-2.5 bg-surface hover:bg-danger hover:text-background transition-colors"
            >
              <X size={18} strokeWidth={2} />
            </button>
          </div>
        )}
      </div>

      <div className="pt-8">
        <button
          type="submit"
          className="w-full text-lg h-16 rounded-full border-2 border-ink bg-ink on-ink font-bold tracking-wider hover:-translate-y-1 hover:bg-ink hover:shadow-hard-accent transition-all disabled:opacity-50 disabled:hover:translate-y-0 disabled:hover:shadow-none"
          disabled={isUploading || (source === "r2" ? !file : linkProbe.status !== "ok")}
        >
          {isUploading
            ? source === "link" || uploadProgress >= 100
              ? "Saving resource..."
              : `Uploading ${uploadProgress}%`
            : "Publish Resource"}
        </button>

        {isUploading && source === "r2" && (
          <div className="mt-4">
            <div className="h-2.5 w-full rounded-full border border-line bg-surface-muted overflow-hidden">
              <div
                className="h-full rounded-full bg-accent transition-all duration-200"
                style={{ width: `${uploadProgress}%` }}
              />
            </div>
            <p className="mt-1.5 text-xs font-bold tracking-wider text-foreground/60 text-center">
              {uploadProgress < 100 ? `Uploading your file… ${uploadProgress}%` : "Finishing up…"}
            </p>
          </div>
        )}      </div>

      {/* Duplicate Warning Modal — scrim + card animate both ways; Esc and
          tap-outside dismiss (unless an upload is running) */}
      {dupMounted && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4">
          <div
            data-shown={dupShown}
            className="scrim absolute inset-0 bg-foreground/50"
            onClick={() => {
              if (!isUploading) {
                setShowDuplicateWarning(false);
                setDuplicates([]);
              }
            }}
          />
          <div data-shown={dupShown} role="alertdialog" aria-modal="true" aria-label="Similar resource found" className="panel-in relative bg-surface rounded-[1.5rem] sm:rounded-[2rem] border-2 border-ink shadow-hard-lg max-w-lg w-full max-h-[calc(100dvh-1.5rem)] overflow-y-auto p-5 sm:p-8 space-y-5 sm:space-y-6">
            <div className="flex items-start gap-4">
              <div className="flex-shrink-0 w-12 h-12 rounded-full bg-amber-100 border-2 border-amber-400 flex items-center justify-center">
                <AlertTriangle className="w-6 h-6 text-amber-600" />
              </div>
              <div>
                <h3 className="text-xl font-bold text-foreground">Similar resource found</h3>
                <p className="text-sm text-foreground/60 font-medium mt-1">
                  We found {duplicates.length} similar resource{duplicates.length > 1 ? 's' : ''} already on the platform. Please check if your resource is a duplicate before uploading.
                </p>
              </div>
            </div>

            <div className="space-y-3 max-h-60 overflow-y-auto">
              {duplicates.map((dup) => (
                <Link
                  key={dup.id}
                  href={`/resource/${dup.id}`}
                  target="_blank"
                  className="flex items-start gap-3 p-4 rounded-xl border-2 border-line bg-surface-muted hover:bg-surface-muted transition-colors group"
                >
                  <LinkIcon className="w-4 h-4 mt-0.5 flex-shrink-0 text-foreground/60 group-hover:text-accent" />
                  <div className="min-w-0">
                    <p className="font-bold text-foreground truncate">{dup.title}</p>
                    <p className="text-xs font-medium text-foreground/60 mt-0.5">
                      {dup.subject}{dup.department ? ` · ${dup.department}` : ""} · Uploaded by {dup.uploader?.name || 'Anonymous'}
                    </p>
                  </div>
                </Link>
              ))}
            </div>

            <div className="flex flex-col sm:flex-row gap-3 pt-2">
              <button
                type="button"
                onClick={() => {
                  setShowDuplicateWarning(false);
                  setDuplicates([]);
                }}
                className="flex-1 h-12 rounded-full border-2 border-ink bg-surface text-foreground font-bold text-sm tracking-wider hover:bg-surface-muted transition-colors"
              >
                Go back & edit
              </button>
              <button
                type="button"
                onClick={doUpload}
                disabled={isUploading}
                className="flex-1 h-12 rounded-full border-2 border-ink bg-ink on-ink font-bold text-sm tracking-wider hover:-translate-y-0.5 hover:shadow-hard-accent-sm transition-all disabled:opacity-50"
              >
                {isUploading ? "Uploading..." : "Upload anyway"}
              </button>
            </div>
          </div>
        </div>
      )}
    </form>
  );
}
