import { describe, expect, it, vi } from "vitest";

vi.mock("./native", () => ({ pathExists: vi.fn(), runOk: vi.fn(), storeDir: vi.fn(), findClone: vi.fn() }));
const { diffLines, isGenerated, parseDiff } = await import("./diff");

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 111..222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -10,4 +10,5 @@ export function x() {
 const a = 1;
-const b = 2;
+const b = 3;
+const c = 4;
 return a;
\\ No newline at end of file
diff --git a/old.ts b/new.ts
similarity index 90%
rename from old.ts
rename to new.ts
--- a/old.ts
+++ b/new.ts
@@ -1 +1 @@
-x
+y
diff --git a/added.md b/added.md
new file mode 100644
--- /dev/null
+++ b/added.md
@@ -0,0 +1,2 @@
+# Title
+text
diff --git a/gone.ts b/gone.ts
deleted file mode 100644
--- a/gone.ts
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/logo.png b/logo.png
Binary files a/logo.png and b/logo.png differ
`;

describe("parseDiff", () => {
  const files = parseDiff(DIFF);

  it("reads files, statuses and renames", () => {
    expect(files.map((f) => [f.path, f.status, f.oldPath, f.binary])).toEqual([
      ["src/a.ts", "modified", null, false],
      ["new.ts", "renamed", "old.ts", false],
      ["added.md", "added", null, false],
      ["gone.ts", "deleted", null, false],
      ["logo.png", "modified", null, true],
    ]);
  });

  it("numbers lines on both sides", () => {
    const lines = files[0].hunks[0].lines;
    expect(lines.map((l) => [l.type, l.old, l.new])).toEqual([
      ["ctx", 10, 10],
      ["del", 11, null],
      ["add", null, 11],
      ["add", null, 12],
      ["ctx", 12, 13],
    ]);
    expect([files[0].additions, files[0].deletions]).toEqual([2, 1]);
    expect([...diffLines(files[0])]).toEqual([10, 11, 12, 13]);
  });
});

describe("isGenerated", () => {
  it("spots lockfiles and build output", () => {
    expect(isGenerated("package-lock.json")).toBe(true);
    expect(isGenerated("apps/web/yarn.lock")).toBe(true);
    expect(isGenerated("dist/index.js")).toBe(true);
    expect(isGenerated("src/api.pb.go")).toBe(true);
    expect(isGenerated("src/index.ts")).toBe(false);
  });
});
