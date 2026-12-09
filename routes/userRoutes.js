import express from "express";
import { changePassword } from "../controllers/authController.js";
import { rateLimiter } from "../middleWares/limiterMiddleware.js";
import { profileUpload } from "../middleWares/profileUploadMiddleware.js";
import {
    bulkDeleteItems,
    bulkMoveItems,
    currentLoggedUser,
    selfHardDelete,
    selfSoftDelete,
    updateProfile
} from "../controllers/userController.js";


const router = express.Router();

router.get("/me", currentLoggedUser);

router.patch("/me/profile", rateLimiter(15 * 60 * 1000, 10, "users-profile"),
    profileUpload, updateProfile);

router.patch("/me/password", rateLimiter(15 * 60 * 1000, 5, "users-password"),
    changePassword);

router.patch("/me/deactivation", selfSoftDelete);

router.delete("/me", selfHardDelete);

router.post("/me/bulk-delete", bulkDeleteItems);

router.post("/me/bulk-move", rateLimiter(60 * 1000, 60, "users-bulk-move"), bulkMoveItems);


export default router;
