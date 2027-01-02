/* Attaching a receipt photograph to a row being written (§7.2).
 *
 * The upload takes the shift id, and the server reads the business date, the outlet and §8's
 * ownership check off that shift -- never "today", because the day is typed in after the fact
 * and the receipt would file under a date the register never mentions. No Idempotency-Key: an
 * attachment is not a money record, and a retried upload leaves an unlinked row §7.4 sweeps.
 *
 * The server sniffs the content, refuses anything over 5 MB with 413, and answers an iPhone's
 * HEIC photo with a specific sentence telling the person which camera setting to change. That
 * sentence is shown verbatim: it is already the right one.
 *
 * The form must not save while a photo is on its way: the row would go without it. `onUploading`
 * is required, not optional, so a new form cannot forget to ask.
 */

import { useId, useState } from "react";
import { CameraIcon, CheckCircleIcon } from "@phosphor-icons/react";
import { uploadReceipt } from "../api/client";
import { useSession } from "../app/session";
import { preparePhoto } from "../lib/photo";
import { reportFailure } from "./feedback";
import { notify } from "./toast";

/** Why a form's Save is disabled while `onUploading` says true. */
export const UPLOADING_REASON = "Waiting for the photo to finish uploading.";

export interface ReceiptUploadProps {
  shiftId?: string | undefined;
  /** For a bill with no shift behind it (§7.2, Phase 33): the date printed on it. */
  businessDate?: string | undefined;
  attachmentId: string | null;
  onUploaded: (attachmentId: string) => void;
  /** True from the moment a photo is chosen until it is stored or has failed. Disable Save on it. */
  onUploading: (uploading: boolean) => void;
  /** Set when a receipt is already attached and may not be swapped (§5.2, 409 ATTACHMENT_ALREADY_SET). */
  locked?: boolean;
  label?: string;
}

export function ReceiptUpload({ shiftId, businessDate, attachmentId, onUploaded, onUploading, locked = false, label = "Receipt" }: ReceiptUploadProps) {
  const id = useId();
  const { config } = useSession();
  const [busy, setBusy] = useState(false);

  if (locked) {
    return (
      <div className="flex flex-col gap-1.5">
        <span className="text-footnote font-medium text-ink-muted">{label}</span>
        <p className="text-footnote text-ink-muted">
          A receipt is already attached and cannot be swapped. Correct the row with a reversal instead.
        </p>
      </div>
    );
  }

  const about = shiftId ? { shift_id: shiftId } : businessDate ? { business_date: businessDate } : null;

  async function upload(file: File | undefined) {
    if (!file || !about) return;
    setBusy(true);
    onUploading(true);
    try {
      const photo = await preparePhoto(file);
      // Null means the config did not load: then the server alone decides, as it always does.
      const limit = config?.max_upload_bytes ?? null;
      if (limit !== null && photo.size > limit) {
        notify.error("This photo is too large to upload. Take it again, or choose a smaller one.");
        return;
      }
      const result = await uploadReceipt(photo, about);
      onUploaded(result.attachment_id);
    } catch (error) {
      reportFailure(error);
    } finally {
      setBusy(false);
      onUploading(false);
    }
  }

  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-footnote font-medium text-ink-muted">{label}</span>
      <label
        htmlFor={id}
        className={`pressable flex cursor-pointer items-center gap-3 rounded-[var(--radius-control)] border border-dashed px-3.5 py-3 ${
          attachmentId ? "border-surplus bg-surplus-tint" : "border-hairline-strong bg-surface"
        }`}
      >
        {attachmentId ? (
          <CheckCircleIcon size={22} weight="fill" className="text-surplus" aria-hidden />
        ) : (
          <CameraIcon size={22} className="text-ink-muted" aria-hidden />
        )}
        <span className="text-body text-ink">
          {busy ? "Uploading…" : !about ? "Choose the date first" : attachmentId ? "Receipt uploaded. Tap to replace it." : "Take or choose a photo"}
        </span>
        <input
          id={id}
          type="file"
          accept="image/jpeg,image/png"
          className="sr-only-text"
          disabled={busy || !about}
          onChange={(event) => {
            const file = event.target.files?.[0];
            // Cleared so that choosing the SAME photo again after a failure is a change.
            event.target.value = "";
            void upload(file);
          }}
        />
      </label>
    </div>
  );
}
