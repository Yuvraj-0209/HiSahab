/* What a form is told while a receipt is on its way. Saving mid-upload used to send the row
 * without its photograph: an expense was refused for a receipt the person had just taken, and a
 * bank deposit was stored for good without its slip. */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ReceiptUpload } from "./ReceiptUpload";

const uploadReceipt = vi.hoisted(() => vi.fn());
const reportFailure = vi.hoisted(() => vi.fn());
const notifyError = vi.hoisted(() => vi.fn());
vi.mock("../api/client", () => ({ uploadReceipt }));
vi.mock("./feedback", () => ({ reportFailure }));
vi.mock("./toast", () => ({ notify: { error: notifyError } }));
vi.mock("../app/session", () => ({ useSession: () => ({ config: { max_upload_bytes: 5_000_000 } }) }));

const photo = (bytes = 1000) => new File([new Uint8Array(bytes)], "slip.jpg", { type: "image/jpeg" });

function setUp() {
  const onUploading = vi.fn();
  const onUploaded = vi.fn();
  render(<ReceiptUpload shiftId="s1" attachmentId={null} onUploaded={onUploaded} onUploading={onUploading} />);
  return { onUploading, onUploaded, input: screen.getByLabelText<HTMLInputElement>(/Take or choose a photo/) };
}

beforeEach(() => vi.clearAllMocks());

describe("ReceiptUpload", () => {
  it("says it is uploading until the server has the photo", async () => {
    let finish!: (value: { attachment_id: string }) => void;
    uploadReceipt.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const { onUploading, onUploaded, input } = setUp();

    fireEvent.change(input, { target: { files: [photo()] } });
    await waitFor(() => expect(uploadReceipt).toHaveBeenCalled());
    expect(onUploading.mock.calls).toEqual([[true]]);

    await act(async () => finish({ attachment_id: "a1" }));
    expect(onUploaded).toHaveBeenCalledWith("a1");
    expect(onUploading.mock.calls).toEqual([[true], [false]]);
  });

  it("lets go of the form when the upload fails", async () => {
    uploadReceipt.mockRejectedValue(new Error("network"));
    const { onUploading, onUploaded, input } = setUp();
    fireEvent.change(input, { target: { files: [photo()] } });
    await waitFor(() => expect(onUploading.mock.calls).toEqual([[true], [false]]));
    expect(reportFailure).toHaveBeenCalled();
    expect(onUploaded).not.toHaveBeenCalled();
  });

  it("refuses a file that is still over the limit without sending it", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => Promise.reject(new Error("unreadable"))));
    const { onUploading, input } = setUp();
    fireEvent.change(input, { target: { files: [photo(5_000_001)] } });
    await waitFor(() => expect(notifyError).toHaveBeenCalled());
    expect(uploadReceipt).not.toHaveBeenCalled();
    expect(onUploading.mock.calls).toEqual([[true], [false]]);
    vi.unstubAllGlobals();
  });
});
