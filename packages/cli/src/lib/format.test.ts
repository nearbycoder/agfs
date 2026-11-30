import { describe, expect, it } from "vitest";
import { formatStorageBytes, renderAccountSummary, renderEntries, renderTree } from "./format";

describe("formatStorageBytes", () => {
  it("renders gigabytes with one decimal place", () => { expect(formatStorageBytes(1024 ** 3)).toBe("1.0 GB"); });
});

describe("renderEntries", () => {
  it("renders a tabular listing", () => {
    const now = new Date().toISOString();
    expect(renderEntries([{
      id: "1", ownerId: "user_1", parentPath: "/", path: "/shots", name: "shots", kind: "folder",
      size: null, contentType: null, etag: null, createdAt: now, updatedAt: now,
    }])).toContain("/shots\tfolder\tfolder");
  });
});

describe("renderTree", () => {
  it("renders nested branches", () => {
    expect(renderTree([{
      id: "folder_1", path: "/shots", name: "shots", kind: "folder", size: null,
      children: [{ id: "file_1", path: "/shots/a.png", name: "a.png", kind: "file", size: 128 }],
    }])).toContain("shots/");
  });
});

describe("renderAccountSummary", () => {
  it("renders a boxed storage summary with remaining space", () => {
    const rendered = renderAccountSummary({
      planId: "free", planName: "Free", storageUsedBytes: 256 * 1024 * 1024, storageLimitBytes: 1024 ** 3,
      storageRemainingBytes: 768 * 1024 * 1024, isOverLimit: false, paidPlanComingSoon: true,
    });
    expect(rendered).toContain("AGFS storage");
    expect(rendered).toContain("Left      768.0 MB");
  });

  it("renders an over-limit status when usage is above quota", () => {
    expect(renderAccountSummary({
      planId: "paid", planName: "Paid", storageUsedBytes: 22 * 1024 ** 3, storageLimitBytes: 20 * 1024 ** 3,
      storageRemainingBytes: 0, isOverLimit: true, paidPlanComingSoon: true,
    })).toContain("Over by 2.0 GB");
  });
});
