"use client";

import { MAX_FILE_SIZE_MB } from "@/lib/uploads";

/**
 * PUT one file through /api/upload with real progress events. XHR (not fetch)
 * because only XHR reports upload progress. Shared by the upload form and the
 * "replace file" editor so both paths behave the same on failure.
 */
export function uploadFileWithProgress(
  file: File,
  uploadId: string,
  onProgress?: (percent: number) => void
): Promise<{ key: string; publicUrl: string; uploadId?: string }> {
  return new Promise((resolve, reject) => {
    const formData = new FormData();
    formData.append("file", file);
    formData.append("uploadId", uploadId);

    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/upload");
    // Bounded wait: without this a stalled connection leaves the button on
    // "Uploading…" forever with no way for the user to know it died.
    xhr.timeout = 120000;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) {
        onProgress(Math.min(99, Math.round((e.loaded / e.total) * 100)));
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
      // handler — its body is plain text, so parsing it would throw.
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
}
