import z from "zod";

const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, "Invalid id");

// Empty / null / omitted means the user's root folder.
const destinationDirId = z
    .union([objectId, z.literal("")])
    .nullish();

const MAX_BULK_MOVE_ITEMS = 500;

export const moveDestinationSchema = z.object({ destinationDirId });

export const bulkMoveSchema = z.object({
    fileIds: z.array(objectId).max(MAX_BULK_MOVE_ITEMS).default([]),
    directoryIds: z.array(objectId).max(MAX_BULK_MOVE_ITEMS).default([]),
    destinationDirId,
});
