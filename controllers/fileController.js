import path from "node:path";
import File from "../models/fileModel.js";
import Directory from "../models/directoryModel.js";
import User from "../models/userModel.js";
import { moveDestinationSchema } from "../validators/moveSchema.js";
import { renameFileSchema, uploadInitiateSchema } from "../validators/fileSchema.js";
import { updateDirectorySize } from "../services/storageAccountingService.js";
import { MOVE_RESULT, moveFileToDirectory } from "../services/moveService.js";
import { deleteFiles } from "../services/deleteService.js";
import { deleteR2File, createGetSignedUrl, createUploadSignedUrl, getR2FileMetaData } from "../services/cloudflareR2Service.js";


export const getFile = async (req, res) => {
  const { fileId } = req.params;

  // Check if file exists & ownership verify
  const fileData = await File.findOne({
    _id: fileId,
    userId: req.user._id,
  }).lean();
  if (!fileData) {
    return res.status(404).json({ error: "File not found!" });
  }

  if (req.query.action === "download") {
    const fileUrl = await createGetSignedUrl({
      key: `${fileId}${fileData.extension}`,
      download: true,
      filename: fileData.name,
      userId: req.user._id
    });
    return res.redirect(fileUrl);
  }

  const fileUrl = await createGetSignedUrl({
    key: `${fileId}${fileData.extension}`,
    filename: fileData.name,
    userId: req.user._id
  });
  return res.redirect(fileUrl);
};

export const renameFile = async (req, res, next) => {
  const { fileId } = req.params;
  const { success, data, error } = renameFileSchema.safeParse(req.body)

  if (!success) {
    return res.status(400).json({ error: error.issues[0].message });
  }
  const { newFilename } = data;

  const fileData = await File.findOne({
    _id: fileId,
    userId: req.user._id,
  });
  if (!fileData) {
    return res.status(404).json({ error: "File does not exist!" });
  }
  fileData.name = newFilename;
  await fileData.save();
  return res.status(200).json({ message: "File Renamed." });
};

export const moveFile = async (req, res) => {
  const { fileId } = req.params;
  const { success, data, error } = moveDestinationSchema.safeParse(req.body ?? {});
  if (!success) {
    return res.status(400).json({ error: error.issues[0].message });
  }
  const destinationDirId = data.destinationDirId || req.user.rootDirId;

  const [file, destination] = await Promise.all([
    File.findOne({ _id: fileId, userId: req.user._id, isUploading: { $ne: true } })
      .select("parentDirId size")
      .lean(),
    Directory.findOne({ _id: destinationDirId, userId: req.user._id })
      .select("_id")
      .lean(),
  ]);
  if (!file) {
    return res.status(404).json({ error: "File not found!" });
  }
  if (!destination) {
    return res.status(404).json({ error: "Destination folder not found or access denied!" });
  }
  if (String(file.parentDirId) === String(destination._id)) {
    return res.status(400).json({ error: "File is already in this folder." });
  }

  const result = await moveFileToDirectory({ ...file, _id: fileId }, destination, req.user);
  if (result === MOVE_RESULT.CONFLICT) {
    return res.status(409).json({ error: "File was changed by another request. Please refresh and try again." });
  }
  if (result === MOVE_RESULT.FAILED) {
    return res.status(500).json({ error: "Couldn't move file!" });
  }
  return res.status(200).json({ message: "File Moved." });
};

export const deleteFile = async (req, res, next) => {
  const { fileId } = req.params;
  const fileData = await File.findOne({
    _id: fileId,
    userId: req.user._id,
  }).lean();
  if (!fileData) {
    return res.status(404).json({ error: "File not found!" });
  }

  await deleteFiles([fileData], req.user);
  return res.status(200).json({ message: "File Deleted Successfully" });
};

export const uploadInitiate = async (req, res) => {
  const parsed = uploadInitiateSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }
  const { name, size: filesize, parentDirId: bodyParentDirId, contentType } = parsed.data;
  const parentDirId = bodyParentDirId || req.user.rootDirId;

  const parentDir = await Directory.findOne({
    _id: parentDirId,
    userId: req.user._id,
  }).lean();

  if (!parentDir) {
    return res.status(404).json({
      error: "Parent directory not found or permission denied.",
    });
  }

  const filename = path.basename(name || "untitled") || "untitled";
  const extension = path.extname(filename);

  const user = await User.findOneAndUpdate(
    {
      _id: req.user._id,
      $expr: {
        $lte: [
          {
            $add: [
              "$usedStorageInBytes",
              "$reservedStorage",
              filesize,
            ],
          },
          "$maxStorageInBytes",
        ],
      },
    },
    {
      $inc: {
        reservedStorage: filesize,
      },
    },
    {
      returnDocument: "after"
    }
  ).lean();

  if (!user) {
    return res.status(507).json({
      error: "Not enough storage!",
    });
  }
  let file;
  try {
    file = await File.insertOne({
      name: filename,
      extension,
      size: filesize,
      userId: req.user._id,
      parentDirId: parentDir._id,
      isUploading: true
    });

    const signedUrl = await createUploadSignedUrl({
      key: `${file.id}${extension}`,
      size: filesize,
      contentType,
      userId: req.user._id
    })

    return res.json({ fileId: file.id, signedUrl })
  } catch (err) {

    if (file) {
      await File.deleteOne({ _id: file.id });
    }

    await User.updateOne(
      { _id: req.user._id },
      {
        $inc: {
          reservedStorage: -filesize,
        },
      }
    );
    return res.status(500).json({ error: "Couldn't generate url!" })
  }
}

export const uploadComplete = async (req, res) => {
  // The upload id is the pending File's _id (returned as `fileId` by uploadInitiate).
  const { uploadId: fileId } = req.params;
  const file = await File.findOne({
    _id: fileId,
    userId: req.user._id,
  });
  if (!file) {
    return res.status(404).json({ error: "File not found!" });
  } else if (!file.isUploading) {
    return res.status(400).json({
      error: "Upload already completed",
    });
  }

  // Removes a failed upload and releases its reservation. The atomic delete
  // (only while still uploading) guarantees that concurrent/duplicate calls
  // release the reservation at most once.
  const discardUpload = async () => {
    const removed = await File.findOneAndDelete({
      _id: fileId,
      userId: req.user._id,
      isUploading: true,
    });
    if (!removed) return;

    await Promise.all([
      User.updateOne(
        { _id: req.user._id },
        { $inc: { reservedStorage: -file.size } }
      ),
      deleteR2File({
        key: `${fileId}${file.extension}`,
        userId: req.user._id,
      }),
    ]);
  };

  let claimed = false;
  try {
    const fileMetaData = await getR2FileMetaData({ key: `${fileId}${file.extension}`, userId: req.user._id })

    if (file.size !== fileMetaData.ContentLength) {
      await discardUpload();
      return res.status(400).json({ error: "File size does not match!" })
    };

    // Atomically flip isUploading -> false. Only one concurrent request can win,
    // so the storage accounting below runs exactly once per upload.
    const won = await File.findOneAndUpdate(
      { _id: fileId, userId: req.user._id, isUploading: true },
      { $set: { isUploading: false } }
    );
    if (!won) {
      return res.status(400).json({ error: "Upload already completed" });
    }
    claimed = true;

    await Promise.all([
      User.updateOne(
        { _id: req.user._id },
        {
          $inc: {
            reservedStorage: -file.size,
          },
        }
      ),

      updateDirectorySize(
        file.parentDirId,
        file.size,
        req.user.rootDirId
      ),
    ]);
    return res.json({ message: "Upload completed" });
  } catch (err) {
    if (claimed) {
      // The file is already marked complete; discarding it now would risk
      // double-releasing the reservation. Surface the error for reconciliation.
      console.error("uploadComplete accounting failed after finalising", fileId, err);
      return res.status(500).json({ error: "Upload finalised but storage accounting failed" });
    }

    await discardUpload().catch((cleanupErr) =>
      console.error("uploadComplete cleanup failed", fileId, cleanupErr)
    );
    return res.status(400).json({ error: "File could not be uploaded properly" })
  }
}

export const uploadCancel = async (req, res) => {
  try {
    const file = await File.findOneAndDelete({
      _id: req.params.uploadId,
      userId: req.user._id,
      isUploading: true
    })
      .lean()
      .select("extension size");

    if (!file) {
      return res.status(404).json({
        error: "File not found!",
      });
    }

    await Promise.all([
      User.updateOne(
        { _id: req.user._id },
        {
          $inc: {
            reservedStorage: -file.size,
          },
        }
      ),

      deleteR2File({
        key: `${req.params.uploadId}${file.extension}`,
        userId: req.user._id,
      }),
    ]);

    return res.json({
      message: "Upload cancelled",
    });
  } catch (err) {
    return res.status(500).json({
      error: "Failed to cancel upload!",
    });
  }
};