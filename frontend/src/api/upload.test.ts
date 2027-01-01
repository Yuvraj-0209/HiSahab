/* A stalled receipt upload has to end. The form waits for it, so an upload that never answers
 * would hold the form with it; three in one week hung for two to four and a half minutes. */

import { afterEach, expect, it, vi } from "vitest";
import { NetworkError, uploadReceipt } from "./client";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("gives up on a stalled receipt upload and reports it as a network failure", async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))),
    ),
  );
  const outcome = vi.fn();
  uploadReceipt(new File(["x"], "slip.jpg"), { shift_id: "s1" }).catch(outcome);

  await vi.advanceTimersByTimeAsync(59_000);
  expect(outcome).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(outcome).toHaveBeenCalledWith(expect.any(NetworkError));
});
