/* Making a receipt photograph small enough to send from a forecourt.
 *
 * A phone photo runs to 10 MB, and the server refuses anything over MAX_UPLOAD_BYTES (§7.2) --
 * but only after the whole file has crossed a patchy rural connection. In December 2026 three
 * uploads were abandoned after two to four and a half minutes, one of them 9.6 MB in. So a large photo
 * is redrawn as a JPEG on the phone first. 2400 px on the long edge keeps a slip readable.
 *
 * `createImageBitmap`, not an <img>: an <img> needs a `blob:` address, which the Content-
 * Security-Policy's `img-src` refuses (§13.19). It also applies the photo's own rotation.
 *
 * The server still sniffs what arrives (§7.2). Nothing here is a check it relies on.
 */

/** Below this a photo is sent untouched: it uploads quickly as it is. */
const SHRINK_ABOVE_BYTES = 1024 * 1024;
const LONG_EDGE_PX = 2400;
const JPEG_QUALITY = 0.82;

export async function preparePhoto(file: File): Promise<File> {
  if (file.size <= SHRINK_ABOVE_BYTES) return file;

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    // Not something this browser can read: a HEIC, or not a photo at all. The server already has
    // the right sentence for each, so it gets the file as it is.
    return file;
  }

  try {
    const scale = Math.min(1, LONG_EDGE_PX / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const context = canvas.getContext("2d");
    if (!context) return file;
    // JPEG has no transparency; without this a transparent PNG turns black.
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], `${file.name.replace(/\.[^.]*$/, "")}.jpg`, { type: "image/jpeg" });
  } finally {
    bitmap.close();
  }
}
