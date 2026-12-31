/* Shrinking a photograph before it is uploaded. jsdom has no image decoder and no canvas, so the
 * two browser calls are stubbed here and the DECISIONS are what is tested; the real decode, under
 * the real Content-Security-Policy, is in e2e/smoke.spec.ts. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { preparePhoto } from "./photo";

const MB = 1024 * 1024;
const file = (bytes: number, name = "slip.png", type = "image/png") => new File([new Uint8Array(bytes)], name, { type });

let drawn: { width: number; height: number } | null;
let encodedBytes: number;

beforeEach(() => {
  drawn = null;
  encodedBytes = 400_000;
  vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 4032, height: 3024, close: () => {} })));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    fillRect: () => {},
    drawImage: (_image: unknown, _x: number, _y: number, width: number, height: number) => {
      drawn = { width, height };
    },
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(new Blob([new Uint8Array(encodedBytes)], { type: "image/jpeg" })));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("preparePhoto", () => {
  it("leaves a small photo byte for byte alone", async () => {
    const original = file(22_000);
    expect(await preparePhoto(original)).toBe(original);
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  it("turns a large photo into a smaller JPEG, keeping its proportions", async () => {
    const result = await preparePhoto(file(9 * MB));
    expect(result.size).toBe(400_000);
    expect(result.type).toBe("image/jpeg");
    expect(result.name).toBe("slip.jpg");
    expect(drawn).toEqual({ width: 2400, height: 1800 });
  });

  it("never enlarges a photo that is heavy but not wide", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 1200, height: 900, close: () => {} })));
    await preparePhoto(file(2 * MB));
    expect(drawn).toEqual({ width: 1200, height: 900 });
  });

  it("keeps the original when re-encoding would not make it smaller", async () => {
    encodedBytes = 3 * MB;
    const original = file(2 * MB);
    expect(await preparePhoto(original)).toBe(original);
  });

  it("hands over the original when the browser cannot read it, so the server can say why (§7.2)", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => Promise.reject(new Error("unsupported"))));
    const heic = file(2 * MB, "IMG_1.heic", "image/heic");
    expect(await preparePhoto(heic)).toBe(heic);
  });
});
