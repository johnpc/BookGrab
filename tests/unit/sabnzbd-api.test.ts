import { describe, expect, it } from "vitest";
import { interpretSabAdd, interpretSabStatus } from "@/lib/sabnzbd-api";

describe("interpretSabAdd", () => {
  it("returns the first nzo id", () => {
    expect(interpretSabAdd({ status: true, nzo_ids: ["SABnzbd_nzo_abc"] })).toEqual({ nzoId: "SABnzbd_nzo_abc" });
  });
  it("throws when SABnzbd declined", () => {
    expect(() => interpretSabAdd({ status: false, nzo_ids: [], error: "no nzb" })).toThrow(/no nzb/);
    expect(() => interpretSabAdd({})).toThrow(/did not accept/);
  });
});

describe("interpretSabStatus", () => {
  const queue = [{ nzo_id: "q1", filename: "Still downloading", status: "Downloading" }];
  const history = [
    { nzo_id: "h1", name: "Done", status: "Completed", storage: "/downloads/complete/books/Done" },
    { nzo_id: "h2", name: "Broken", status: "Failed", fail_message: "Unpacking failed, archive requires a password" },
    { nzo_id: "h3", name: "Unpacking", status: "Extracting" },
  ];
  it("classifies queued, completed, failed, post-processing and missing jobs", () => {
    expect(interpretSabStatus(["q1", "h1", "h2", "h3", "nope"], queue, history)).toEqual([
      { nzoId: "q1", state: "queued", name: "Still downloading" },
      { nzoId: "h1", state: "completed", name: "Done", storage: "/downloads/complete/books/Done" },
      { nzoId: "h2", state: "failed", name: "Broken", failMessage: "Unpacking failed, archive requires a password" },
      { nzoId: "h3", state: "queued", name: "Unpacking" },
      { nzoId: "nope", state: "missing", name: "" },
    ]);
  });
});
