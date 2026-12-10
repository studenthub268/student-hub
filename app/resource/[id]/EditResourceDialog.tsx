"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { X } from "lucide-react";
import { toast } from "react-hot-toast";
import { RESOURCE_TYPES, SUBJECTS, DEPARTMENTS } from "@/lib/constants";
import { updateResource } from "@/lib/actions/resources";
import { getErrorMessage } from "@/lib/utils";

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
 * Owner-only editor for a resource's details. The file (URL, key, type, size)
 * is deliberately not editable here: replacing a file is a new upload, which
 * runs the same verification as the first time.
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
  // cancelled edit can't leak into the next one. (Resetting state from an
  // effect would make React render twice for no reason.)
  return (
    <EditResourceForm resourceId={resourceId} initial={initial} onClose={onClose} />
  );
}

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

    setIsSaving(true);
    try {
      await updateResource(resourceId, {
        title: title.trim(),
        description: description.trim() || undefined,
        type,
        subject: subject.trim(),
        professor: type === "book" ? undefined : professor.trim() || undefined,
        author: type === "book" ? author.trim() || undefined : undefined,
        department: department.trim() || undefined,
      });
      toast.success("Resource updated");
      onClose();
      router.refresh();
    } catch (error) {
      toast.error(getErrorMessage(error, "Couldn't save your changes"));
    } finally {
      setIsSaving(false);
    }
  };

  const fieldClass =
    "flex h-12 w-full rounded-xl border-2 border-ink bg-surface px-3 text-sm font-medium text-foreground shadow-hard-sm placeholder:text-foreground/60 focus:outline-none focus:shadow-hard transition-all";
  const labelClass = "mb-1.5 block text-xs font-bold uppercase tracking-wider text-foreground/70";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4">
      <div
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
        className="panel-in relative max-h-[calc(100dvh-1.5rem)] w-full max-w-lg overflow-y-auto rounded-[1.5rem] border-2 border-ink bg-surface p-5 shadow-hard-lg sm:rounded-[2rem] sm:p-8"
      >
        <div className="mb-5 flex items-start justify-between gap-4">
          <div>
            <h2 className="text-xl font-bold text-foreground">Edit resource</h2>
            <p className="mt-1 text-sm font-medium text-foreground/60">
              Change the details. The file or link stays the same.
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
    </div>
  );
}
