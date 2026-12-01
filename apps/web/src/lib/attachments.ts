/**
 * Decoded attachment bytes a send may carry, summed across its files. Mirrors
 * core's MAX_ATTACHMENT_BYTES (packages/core/src/accept-email.ts), which
 * client code can't import; test/inboxes-router.test.ts pins the two equal.
 */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** A file's bytes as plain base64, without the data: URL prefix. */
export function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** Picked files as a send's attachments: name, base64 bytes and the type the browser knows, if any. */
export function filesToAttachments(files: readonly File[]) {
  return Promise.all(
    files.map(async (file) => ({
      filename: file.name,
      content: await fileToBase64(file),
      ...(file.type ? { contentType: file.type } : {}),
    })),
  );
}

export const totalFileBytes = (files: readonly Blob[]) =>
  files.reduce((sum, file) => sum + file.size, 0);
