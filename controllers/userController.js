import { randomUUID } from "crypto";
import User from "../models/userModel.js";
import File from "../models/fileModel.js";
import Directory from "../models/directoryModel.js";
import {
  deleteR2Files,
  uploadProfilePicture,
  deleteProfilePicture,
  getProfilePictureURL,
  getProfilePictureKeyFromURL,
  isOwnedProfilePictureURL,
} from "../services/cloudflareR2Service.js";
import { updateProfileSchema } from "../validators/authSchema.js";
import { deleteFiles, deleteDirectoryTree } from "../services/deleteService.js";
import { MOVE_MESSAGES, moveItemsToDirectory } from "../services/moveService.js";
import { bulkMoveSchema } from "../validators/moveSchema.js";
import { cancelUserSubscriptions } from "../services/subscriptionCleanup.js";
import { deleteUserSessions } from "../utils/sessionUtils.js";
import { processProfileImage } from "../utils/processProfileImage.js";

export const currentLoggedUser = async (req, res) => {
  return res.status(200).json({
    id: req.user._id,
    name: req.user.name,
    email: req.user.email,
    picture: req.user.picture,
    role: req.user.role,
    hasPassword: !!req.user.password,
    createdAt: req.user.createdAt,
    maxStorageInBytes: req.user.maxStorageInBytes,
    usedStorageInBytes: req.user.usedStorageInBytes,
  });
};

export const updateProfile = async (req, res) => {
  const parsed = updateProfileSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: parsed.error.issues[0].message,
    });
  }
  const { name } = parsed.data;
  const pictureFile = req.file;

  if (!name && !pictureFile) {
    return res.status(400).json({
      error: "Provide a name or a profile image to update.",
    });
  }

  const user = await User.findById(req.user._id);
  if (!user) {
    return res.status(404).json({ error: "User not found." });
  }

  let newImageKey = null;

  if (pictureFile) {
    let processedBuffer;
    try {
      processedBuffer = await processProfileImage(pictureFile.buffer);
    } catch {
      return res.status(400).json({ error: "Invalid or unsupported image." });
    }

    newImageKey = `profile-pictures/${user._id}/${randomUUID()}.webp`;

    try {
      // New image goes up BEFORE Mongo changes — never point the DB at
      // something that hasn't actually landed in the bucket.
      await uploadProfilePicture({ key: newImageKey, body: processedBuffer });
    } catch (err) {
      console.error("Profile image upload failed:", err);
      return res.status(502).json({
        error: "Unable to update profile picture. Please try again.",
      });
    }
  }

  const oldPicture = user.picture;

  if (name) user.name = name;
  if (newImageKey) user.picture = getProfilePictureURL(newImageKey);

  try {
    await user.save();
  } catch (err) {
    // Couldn't persist — clean up the object we just uploaded so it doesn't
    // become an orphan, then report a clean error.
    if (newImageKey) {
      deleteProfilePicture({ key: newImageKey }).catch((cleanupErr) => {
        console.error("Failed to clean up orphaned profile image:", cleanupErr);
      });
    }
    return res.status(400).json({
      error: "Unable to update profile. Please check your details and try again.",
    });
  }

  // Only now that Mongo points at the NEW image do we try to remove the OLD
  // one — and only if it's actually this user's own profile-bucket object
  // (never the default avatar, a Google avatar, or anything else).
  if (newImageKey && isOwnedProfilePictureURL(oldPicture, user._id.toString())) {
    const oldKey = getProfilePictureKeyFromURL(oldPicture);
    deleteProfilePicture({ key: oldKey }).catch((err) => {
      // A failed cleanup must never roll back the DB update or fail the
      // request — the new picture is already live and correct.
      console.error("Failed to delete old profile image:", oldKey, err);
    });
  }

  return res.status(200).json({
    message: "Profile updated successfully.",
    user: {
      id: user._id,
      name: user.name,
      email: user.email,
      picture: user.picture,
      role: user.role,
      hasPassword: !!user.password,
      createdAt: user.createdAt,
      maxStorageInBytes: user.maxStorageInBytes,
      usedStorageInBytes: user.usedStorageInBytes,
    },
  });
};

export const selfSoftDelete = async (req, res) => {

  const user = await User.findById(req.user._id)
  user.isDeleted = true;
  await user.save();

  await deleteUserSessions(user.id);
  return res.json({ message: "Account disabled successfully" })
};

export const selfHardDelete = async (req, res) => {
  const userId = req.user._id;

  // Stop billing FIRST. If Razorpay refuses we keep the account, otherwise the
  // customer would keep being charged for something that no longer exists.
  try {
    await cancelUserSubscriptions(userId);
  } catch (err) {
    console.error(`[user] could not cancel subscriptions of ${userId} before self-deletion:`, err);
    return res.status(502).json({
      error: "We couldn't cancel your subscription, so your account was NOT deleted. Please try again in a moment or contact support.",
    });
  }

  const allFiles = await File.find({ userId })
    .select("_id extension")
    .lean();

  const keys = allFiles.map(({ _id, extension }) => ({
    Key: `${_id}${extension}`,
  }));

  if (keys.length) {
    await deleteR2Files(keys, userId);
  }

  // Only remove a CUSTOM uploaded profile image — never the default avatar
  // or a Google-hosted picture, since those don't live in our profile bucket.
  if (isOwnedProfilePictureURL(req.user.picture, userId.toString())) {
    const key = getProfilePictureKeyFromURL(req.user.picture);
    await deleteProfilePicture({ key }).catch((err) => {
      console.error("Failed to delete profile image during self hard-delete:", key, err);
    });
  }

  await Promise.all([
    File.deleteMany({ userId }),
    deleteUserSessions(userId),
    Directory.deleteMany({ userId }),
    User.findByIdAndDelete(userId),
  ]);

  return res.json({ message: "Account deleted successfully" })
};

export const bulkDeleteItems = async (req, res) => {
  const { fileIds = [], directoryIds = [] } = req.body;
  const user = req.user;

  if (!Array.isArray(fileIds) || !Array.isArray(directoryIds)) {
    return res.status(400).json({ error: "fileIds and directoryIds must be arrays." });
  }

  const directories = directoryIds.length
    ? await Directory.find({ _id: { $in: directoryIds }, userId: user._id })
      .select("_id size parentDirId")
      .lean()
    : [];
  if (directories.some(({ _id }) => String(_id) === String(user.rootDirId))) {
    return res.status(403).json({ error: "The root folder cannot be deleted." });
  }

  let deletedCount = 0;

  // ---------- FILES ----------
  const files = await File.find({
    _id: { $in: fileIds },
    userId: user._id,
  }).lean();

  deletedCount += await deleteFiles(files, user);

  // ---------- DIRECTORIES ----------
  for (const directoryData of directories) {
    if (await deleteDirectoryTree(directoryData, user)) {
      deletedCount++;
    }
  }

  return res.json({
    message: `${deletedCount} item(s) deleted`,
  });
};

export const bulkMoveItems = async (req, res) => {
  const user = req.user;
  const { success, data, error } = bulkMoveSchema.safeParse(req.body ?? {});
  if (!success) {
    return res.status(400).json({ error: error.issues[0].message });
  }
  const { fileIds, directoryIds } = data;
  const destinationDirId = data.destinationDirId || user.rootDirId;

  if (directoryIds.some((id) => String(id) === String(user.rootDirId))) {
    return res.status(403).json({ error: "The root folder cannot be moved." });
  }

  const [destination, files, directories] = await Promise.all([
    Directory.findOne({ _id: destinationDirId, userId: user._id })
      .select("_id path")
      .lean(),
    fileIds.length
      ? File.find({ _id: { $in: fileIds }, userId: user._id, isUploading: { $ne: true } })
        .select("_id parentDirId size")
        .lean()
      : [],
    directoryIds.length
      ? Directory.find({ _id: { $in: directoryIds }, userId: user._id })
        .select("_id parentDirId size path")
        .lean()
      : [],
  ]);
  if (!destination) {
    return res.status(404).json({ error: "Destination folder not found or access denied!" });
  }

  const requestedCount = fileIds.length + directoryIds.length;
  const { movedCount, skipReasons } = await moveItemsToDirectory({
    files,
    directories,
    destination,
    user,
  });

  if (movedCount === 0) {
    const notFound = requestedCount > files.length + directories.length;
    const reason = skipReasons[0] ?? (notFound ? MOVE_MESSAGES.notFound : "Nothing to move.");
    return res.status(400).json({ error: reason });
  }
  return res.json({
    message: `${movedCount} item(s) moved`,
    moved: movedCount,
    skipped: requestedCount - movedCount,
  });
};
