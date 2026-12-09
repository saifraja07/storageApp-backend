import { describe, it, expect, vi } from "vitest";
import {
  MOVE_RESULT,
  isInsideFolder,
  moveDirectoryToDirectory,
  moveFileToDirectory,
} from "../../../services/moveService.js";
import { moveDirectorySize } from "../../../services/storageAccountingService.js";
import { FileMock, DirectoryMock } from "../../helpers/modelMocks.js";
import { query } from "../../helpers/query.js";
import { oid } from "../../helpers/fixtures.js";

vi.mock("../../../models/fileModel.js", async () => ({
  default: (await import("../../helpers/modelMocks.js")).FileMock,
}));
vi.mock("../../../models/directoryModel.js", async () => ({
  default: (await import("../../helpers/modelMocks.js")).DirectoryMock,
}));
vi.mock("../../../services/storageAccountingService.js", () => ({
  moveDirectorySize: vi.fn(),
}));

const user = { _id: oid(), rootDirId: oid() };

describe("isInsideFolder", () => {
  it("is true for the folder itself and anything below it", () => {
    const dir = { _id: oid() };
    expect(isInsideFolder({ _id: dir._id, path: [] }, dir)).toBe(true);
    expect(isInsideFolder({ _id: oid(), path: [oid(), dir._id] }, dir)).toBe(true);
  });
  it("is false for unrelated folders", () => {
    expect(isInsideFolder({ _id: oid(), path: [oid()] }, { _id: oid() })).toBe(false);
  });
});

describe("moveFileToDirectory", () => {
  const file = { _id: oid(), parentDirId: oid(), size: 10 };
  const destination = { _id: oid() };

  it("re-parents the file and adjusts folder sizes", async () => {
    FileMock.findOneAndUpdate.mockReturnValue(query(file));
    expect(await moveFileToDirectory(file, destination, user)).toBe(MOVE_RESULT.MOVED);
    expect(moveDirectorySize).toHaveBeenCalledWith(file.parentDirId, destination._id, 10, user.rootDirId);
  });

  it("reports a conflict without touching sizes when the parent changed meanwhile", async () => {
    FileMock.findOneAndUpdate.mockReturnValue(query(null));
    expect(await moveFileToDirectory(file, destination, user)).toBe(MOVE_RESULT.CONFLICT);
    expect(moveDirectorySize).not.toHaveBeenCalled();
  });
});

describe("moveDirectoryToDirectory", () => {
  const directory = { _id: oid(), parentDirId: oid(), size: 500, path: [oid()] };

  it("moves under the root with an empty path and rewrites descendant paths", async () => {
    const destination = { _id: user.rootDirId, path: [] };
    DirectoryMock.findOneAndUpdate.mockReturnValue(query(directory));
    DirectoryMock.updateMany.mockResolvedValue({});

    expect(await moveDirectoryToDirectory(directory, destination, user)).toBe(MOVE_RESULT.MOVED);

    expect(DirectoryMock.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: directory._id, userId: user._id, parentDirId: directory.parentDirId },
      { $set: { parentDirId: user.rootDirId, path: [] } },
      { timestamps: false },
    );
    const [filter, pipeline, options] = DirectoryMock.updateMany.mock.calls[0];
    expect(filter).toEqual({ userId: user._id, path: directory._id });
    expect(pipeline[0].$set.path.$concatArrays[0]).toEqual([]);
    expect(options).toEqual({ timestamps: false, updatePipeline: true });
    expect(moveDirectorySize).toHaveBeenCalledWith(directory.parentDirId, user.rootDirId, 500, user.rootDirId);
  });

  it("builds the new path from the destination's ancestors plus the destination", async () => {
    const ancestor = oid();
    const destination = { _id: oid(), path: [ancestor] };
    DirectoryMock.findOneAndUpdate.mockReturnValue(query(directory));
    DirectoryMock.updateMany.mockResolvedValue({});

    await moveDirectoryToDirectory(directory, destination, user);

    expect(DirectoryMock.findOneAndUpdate.mock.calls[0][1]).toEqual({
      $set: { parentDirId: destination._id, path: [ancestor, destination._id] },
    });
  });

  it("does nothing else when another request already moved the folder", async () => {
    DirectoryMock.findOneAndUpdate.mockReturnValue(query(null));
    expect(await moveDirectoryToDirectory(directory, { _id: oid(), path: [] }, user)).toBe(MOVE_RESULT.CONFLICT);
    expect(DirectoryMock.updateMany).not.toHaveBeenCalled();
    expect(moveDirectorySize).not.toHaveBeenCalled();
  });

  it("puts the folder and its descendants back when accounting fails", async () => {
    const destination = { _id: oid(), path: [] };
    vi.spyOn(console, "error").mockImplementation(() => {});
    DirectoryMock.findOneAndUpdate.mockReturnValue(query(directory));
    DirectoryMock.updateMany.mockResolvedValue({});
    DirectoryMock.updateOne.mockResolvedValue({});
    moveDirectorySize.mockRejectedValue(new Error("db down"));

    expect(await moveDirectoryToDirectory(directory, destination, user)).toBe(MOVE_RESULT.FAILED);

    expect(DirectoryMock.updateOne).toHaveBeenCalledWith(
      { _id: directory._id, userId: user._id, parentDirId: destination._id },
      { $set: { parentDirId: directory.parentDirId, path: directory.path } },
      { timestamps: false },
    );
    expect(DirectoryMock.updateMany).toHaveBeenCalledTimes(2);
    expect(DirectoryMock.updateMany.mock.calls[1][1][0].$set.path.$concatArrays[0]).toEqual(directory.path);
  });
});
