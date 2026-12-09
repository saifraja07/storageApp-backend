import { describe, it, expect } from "vitest";
import { bulkMoveSchema, moveDestinationSchema } from "../../../validators/moveSchema.js";

const ID = "507f1f77bcf86cd799439011";

describe("moveDestinationSchema", () => {
  it("accepts an ObjectId, null, empty string or no destination (root)", () => {
    expect(moveDestinationSchema.safeParse({ destinationDirId: ID }).success).toBe(true);
    expect(moveDestinationSchema.safeParse({ destinationDirId: null }).success).toBe(true);
    expect(moveDestinationSchema.safeParse({ destinationDirId: "" }).success).toBe(true);
    expect(moveDestinationSchema.safeParse({}).success).toBe(true);
  });
  it("rejects anything that is not an ObjectId", () => {
    expect(moveDestinationSchema.safeParse({ destinationDirId: "nope" }).success).toBe(false);
    expect(moveDestinationSchema.safeParse({ destinationDirId: { $ne: null } }).success).toBe(false);
  });
});

describe("bulkMoveSchema", () => {
  it("defaults both id lists to empty arrays", () => {
    expect(bulkMoveSchema.parse({})).toMatchObject({ fileIds: [], directoryIds: [] });
  });
  it("rejects non-array and non-ObjectId entries", () => {
    expect(bulkMoveSchema.safeParse({ fileIds: "abc" }).success).toBe(false);
    expect(bulkMoveSchema.safeParse({ directoryIds: [{ $ne: null }] }).success).toBe(false);
    expect(bulkMoveSchema.safeParse({ fileIds: ["x"] }).success).toBe(false);
  });
  it("caps the number of items per request", () => {
    expect(bulkMoveSchema.safeParse({ fileIds: Array(501).fill(ID) }).success).toBe(false);
  });
});
