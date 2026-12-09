import File from "../models/fileModel.js";
import Directory from "../models/directoryModel.js";
import { moveDirectorySize } from "./storageAccountingService.js";

// Moving never touches R2: object keys don't include the folder, so a move is
// only a database change (new parent + folder sizes).

export const MOVE_RESULT = {
  MOVED: "moved",
  CONFLICT: "conflict", // someone else changed the item while we were moving it
  FAILED: "failed",
};

export const MOVE_MESSAGES = {
  alreadyThere: "Already in this folder.",
  intoItself: "A folder can't be moved into itself or one of its subfolders.",
  notFound: "Some items were not found.",
  conflict: "Some items were changed by another request.",
  failed: "Couldn't move some items.",
};

// A move should not change the "modified" date shown to the user.
const KEEP_MODIFIED_DATE = { timestamps: false };

const isSameId = (a, b) => String(a) === String(b);

// A folder can't be moved into itself or into anything inside it.
export const isInsideFolder = (destination, folder) =>
  isSameId(destination._id, folder._id) ||
  destination.path.some((ancestorId) => isSameId(ancestorId, folder._id));

// `path` holds a folder's ancestors without the root, so children of the root
// get an empty path.
const getChildPath = (parent, user) =>
  isSameId(parent._id, user.rootDirId) ? [] : [...parent.path, parent._id];

/**
 * Moves one finished file into `destination`.
 * The update only applies if the file still has the parent we read, so two
 * requests can't both adjust the folder sizes for the same move.
 */
export async function moveFileToDirectory(file, destination, user) {
  const updatedFile = await File.findOneAndUpdate(
    {
      _id: file._id,
      userId: user._id,
      parentDirId: file.parentDirId,
      isUploading: { $ne: true },
    },
    { $set: { parentDirId: destination._id } },
    KEEP_MODIFIED_DATE,
  ).lean();
  if (!updatedFile) return MOVE_RESULT.CONFLICT;

  try {
    await moveDirectorySize(file.parentDirId, destination._id, file.size, user.rootDirId);
    return MOVE_RESULT.MOVED;
  } catch (err) {
    console.error("[move] file size update failed", file._id, err);
    await File.updateOne(
      { _id: file._id, userId: user._id, parentDirId: destination._id },
      { $set: { parentDirId: file.parentDirId } },
      KEEP_MODIFIED_DATE,
    ).catch((revertErr) => console.error("[move] file revert failed", file._id, revertErr));
    return MOVE_RESULT.FAILED;
  }
}

// Every folder inside `folderId` stores its own ancestors list, so they all
// have to follow when that folder gets a new parent. `newAncestors` are the
// moved folder's new ancestors; the part of each path from the moved folder
// downwards is kept as it is.
function rewriteSubfolderPaths(userId, folderId, newAncestors) {
  return Directory.updateMany(
    { userId, path: folderId },
    [
      {
        $set: {
          path: {
            $concatArrays: [
              newAncestors,
              {
                $slice: [
                  "$path",
                  { $indexOfArray: ["$path", folderId] },
                  { $size: "$path" },
                ],
              },
            ],
          },
        },
      },
    ],
    // Mongoose only accepts an array update when asked explicitly.
    { ...KEEP_MODIFIED_DATE, updatePipeline: true },
  );
}

/**
 * Moves a folder (with everything inside it) into `destination`.
 * The caller must already have rejected the root folder and moves into the
 * folder itself or one of its subfolders (see isInsideFolder).
 */
export async function moveDirectoryToDirectory(directory, destination, user) {
  const newPath = getChildPath(destination, user);

  const updatedDirectory = await Directory.findOneAndUpdate(
    { _id: directory._id, userId: user._id, parentDirId: directory.parentDirId },
    { $set: { parentDirId: destination._id, path: newPath } },
    KEEP_MODIFIED_DATE,
  ).lean();
  if (!updatedDirectory) return MOVE_RESULT.CONFLICT;

  try {
    await rewriteSubfolderPaths(user._id, directory._id, newPath);
    await moveDirectorySize(directory.parentDirId, destination._id, directory.size, user.rootDirId);
    return MOVE_RESULT.MOVED;
  } catch (err) {
    console.error("[move] folder move failed", directory._id, err);
    try {
      await Directory.updateOne(
        { _id: directory._id, userId: user._id, parentDirId: destination._id },
        { $set: { parentDirId: directory.parentDirId, path: directory.path } },
        KEEP_MODIFIED_DATE,
      );
      await rewriteSubfolderPaths(user._id, directory._id, directory.path);
    } catch (revertErr) {
      console.error("[move] folder revert failed", directory._id, revertErr);
    }
    return MOVE_RESULT.FAILED;
  }
}

/**
 * Moves many files and folders into `destination`, one by one.
 * Items that can't be moved are skipped; the reasons are returned so the
 * caller can explain why nothing moved.
 */
export async function moveItemsToDirectory({ files, directories, destination, user }) {
  let movedCount = 0;
  const skipReasons = [];

  const handleResult = (result) => {
    if (result === MOVE_RESULT.MOVED) movedCount++;
    else skipReasons.push(result === MOVE_RESULT.CONFLICT ? MOVE_MESSAGES.conflict : MOVE_MESSAGES.failed);
  };

  for (const file of files) {
    if (isSameId(file.parentDirId, destination._id)) {
      skipReasons.push(MOVE_MESSAGES.alreadyThere);
      continue;
    }
    handleResult(await moveFileToDirectory(file, destination, user));
  }

  for (const directory of directories) {
    if (isInsideFolder(destination, directory)) {
      skipReasons.push(MOVE_MESSAGES.intoItself);
      continue;
    }
    if (isSameId(directory.parentDirId, destination._id)) {
      skipReasons.push(MOVE_MESSAGES.alreadyThere);
      continue;
    }
    handleResult(await moveDirectoryToDirectory(directory, destination, user));
  }

  return { movedCount, skipReasons };
}
