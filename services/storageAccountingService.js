import Directory from "../models/directoryModel.js";
import User from "../models/userModel.js";

export async function updateDirectorySize(parentId, deltaSize, rootDirId) {
  const dir = await Directory.findById(parentId).select("path").lean();

  if (!dir) {
    // The parent folder is gone (legacy dangling data). The user's quota must
    // still be released/charged, otherwise it drifts away from reality.
    await User.updateOne(
      { rootDirId },
      { $inc: { usedStorageInBytes: deltaSize } }
    );
    return;
  }

  await Promise.all([
    Directory.updateMany(
      {
        _id: {
          $in: [rootDirId, ...dir.path, parentId],
        },
      },
      {
        $inc: { size: deltaSize },
      }
    ),
    User.updateOne(
      { rootDirId },
      {
        $inc: {
          usedStorageInBytes: deltaSize,
        },
      }
    ),
  ]);
}


// Folder sizes roll up through every ancestor, so moving a file only changes
// the folders that are on one side of the move. The user's total usage is the
// same before and after, so it is deliberately left alone.
export async function moveDirectorySize(fromDirId, toDirId, size, rootDirId) {
  if (!size) return;

  const dirs = await Directory.find({ _id: { $in: [fromDirId, toDirId] } })
    .select("path")
    .lean();

  const chainOf = (dirId) => {
    const dir = dirs.find((d) => String(d._id) === String(dirId));
    return dir ? [rootDirId, ...dir.path, dir._id] : [];
  };
  const fromChain = chainOf(fromDirId);
  const toChain = chainOf(toDirId);
  const fromIds = new Set(fromChain.map(String));
  const toIds = new Set(toChain.map(String));

  const leaving = fromChain.filter((id) => !toIds.has(String(id)));
  const entering = toChain.filter((id) => !fromIds.has(String(id)));

  const ops = [];
  if (leaving.length) {
    ops.push({ updateMany: { filter: { _id: { $in: leaving } }, update: { $inc: { size: -size } } } });
  }
  if (entering.length) {
    ops.push({ updateMany: { filter: { _id: { $in: entering } }, update: { $inc: { size } } } });
  }
  if (ops.length) await Directory.bulkWrite(ops);
}


/**
 * Unfinished uploads (isUploading) only ever held a *reservation*: they were
 * never added to directory sizes or usedStorageInBytes. When such files are
 * deleted, release the reservation instead of touching used storage.
 * Shared by single, folder and bulk delete so they cannot drift apart.
 */
export async function releaseReservedStorage(userId, files) {
  const reserved = files
    .filter(({ isUploading }) => isUploading)
    .reduce((sum, { size }) => sum + (size || 0), 0);
  if (reserved > 0) {
    await User.updateOne({ _id: userId }, { $inc: { reservedStorage: -reserved } });
  }
  return reserved;
}
