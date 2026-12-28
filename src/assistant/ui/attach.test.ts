import { describe, expect, test } from "vitest";

import { admit, imageTypeOf, MAX_ATTACHMENTS, MAX_IMAGES, nameOf } from "./attach";

const images = (n: number) => Array.from({ length: n }, () => ({ image: true }));
const files = (n: number) => Array.from({ length: n }, () => ({ image: false }));

describe("attachments in the composer", () => {
  test("images are known by their names; HEIC and TIFF too, to be converted", () => {
    expect(imageTypeOf("/a/Screenshot 2026-12-21 at 10.00.png")).toBe("image/png");
    expect(imageTypeOf("/a/IMG_1.JPG")).toBe("image/jpeg");
    expect(imageTypeOf("/a/IMG_2.heic")).toBe("image/heic");
    expect(imageTypeOf("/a/scan.tiff")).toBe("image/tiff");
    expect(imageTypeOf("/a/report.pdf")).toBeNull();
    expect(imageTypeOf("/a/png")).toBeNull();
  });

  test("a name is the path's last part, a folder's too", () => {
    expect(nameOf("/Users/me/notes/plan.md")).toBe("plan.md");
    expect(nameOf("/Users/me/notes/")).toBe("notes");
  });

  test(`up to ${MAX_IMAGES} images and ${MAX_ATTACHMENTS} attachments a message`, () => {
    expect(admit(images(8), images(3))).toEqual({
      take: [true, true, false],
      refused: `Up to ${MAX_IMAGES} images a message.`,
    });
    // Files still fit beside a full set of images.
    expect(admit(images(MAX_IMAGES), [...images(1), ...files(2)])).toEqual({
      take: [false, true, true],
      refused: `Up to ${MAX_IMAGES} images a message.`,
    });
    expect(admit(files(MAX_ATTACHMENTS - 1), files(2))).toEqual({
      take: [true, false],
      refused: `Up to ${MAX_ATTACHMENTS} attachments a message.`,
    });
    expect(admit([], files(3))).toEqual({ take: [true, true, true], refused: null });
  });
});
