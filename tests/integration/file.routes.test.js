import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { loadApp, loginAs, request } from "../helpers/app.js";
import { UserMock, FileMock, DirectoryMock } from "../helpers/modelMocks.js";
import { query } from "../helpers/query.js";
import { oid } from "../helpers/fixtures.js";
import {
  createGetSignedUrl,
  createUploadSignedUrl,
  deleteR2File,
  deleteR2Files,
  getR2FileMetaData,
} from "../../services/cloudflareR2Service.js";

let app;
beforeAll(async () => {
  app = await loadApp();
});

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const VALID_ID = "507f1f77bcf86cd799439011";

describe("GET /files/:fileId", () => {
  it("rejects invalid ids", async () => {
    const { cookie } = loginAs();
    await request(app).get("/files/nope").set("Cookie", cookie).expect(400);
  });

  it("returns 404 when the file is not the caller's", async () => {
    const { cookie, user } = loginAs();
    FileMock.findOne.mockReturnValue(query(null));
    await request(app).get(`/files/${VALID_ID}`).set("Cookie", cookie).expect(404);
    expect(FileMock.findOne).toHaveBeenCalledWith({ _id: VALID_ID, userId: user._id });
    expect(createGetSignedUrl).not.toHaveBeenCalled();
  });

  it("redirects to a signed inline URL", async () => {
    const { cookie, user } = loginAs();
    FileMock.findOne.mockReturnValue(query({ extension: ".pdf", name: "report.pdf" }));
    createGetSignedUrl.mockResolvedValue("https://signed.example/report");

    const res = await request(app).get(`/files/${VALID_ID}`).set("Cookie", cookie).expect(302);

    expect(res.headers.location).toBe("https://signed.example/report");
    expect(createGetSignedUrl).toHaveBeenCalledWith({
      key: `${VALID_ID}.pdf`,
      filename: "report.pdf",
      userId: user._id,
    });
  });

  it("asks for an attachment when ?action=download", async () => {
    const { cookie } = loginAs();
    FileMock.findOne.mockReturnValue(query({ extension: ".pdf", name: "report.pdf" }));
    createGetSignedUrl.mockResolvedValue("https://signed.example/dl");

    await request(app).get(`/files/${VALID_ID}?action=download`).set("Cookie", cookie).expect(302);

    expect(createGetSignedUrl).toHaveBeenCalledWith(expect.objectContaining({ download: true }));
  });
});

describe("PATCH /files/:fileId (rename)", () => {
  it("validates the new name", async () => {
    const { cookie } = loginAs();
    const res = await request(app).patch(`/files/${VALID_ID}`).set("Cookie", cookie).send({}).expect(400);
    expect(res.body.error).toBeTruthy();
  });

  it("returns 404 for a file that is not the caller's", async () => {
    const { cookie } = loginAs();
    FileMock.findOne.mockResolvedValue(null);
    await request(app).patch(`/files/${VALID_ID}`).set("Cookie", cookie).send({ newFilename: "x.txt" }).expect(404);
  });

  it("renames the file with a sanitised name", async () => {
    const { cookie } = loginAs();
    const file = { name: "old.txt", save: vi.fn().mockResolvedValue(undefined) };
    FileMock.findOne.mockResolvedValue(file);
    await request(app)
      .patch(`/files/${VALID_ID}`)
      .set("Cookie", cookie)
      .send({ newFilename: "<script>x</script>new.txt" })
      .expect(200);
    expect(file.name).toBe("new.txt");
    expect(file.save).toHaveBeenCalledTimes(1);
  });

  it("renames the file with a trimmed name", async () => {
    const { cookie } = loginAs();
    const file = { name: "old.txt", save: vi.fn().mockResolvedValue(undefined) };
    FileMock.findOne.mockResolvedValue(file);
    await request(app)
      .patch(`/files/${VALID_ID}`)
      .set("Cookie", cookie)
      .send({ newFilename: "  new.txt  " })
      .expect(200);
    expect(file.name).toBe("new.txt");
    expect(file.save).toHaveBeenCalledTimes(1);
  });
});

describe("PATCH /files/:fileId/move", () => {
  const sourceDirId = oid();
  const destDirId = oid();

  function setup({ file, destination, updated } = {}) {
    const session = loginAs();
    const doc = file === undefined ? { _id: VALID_ID, parentDirId: sourceDirId, size: 1000 } : file;
    FileMock.findOne.mockReturnValue(query(doc));
    DirectoryMock.findOne.mockReturnValue(
      query(destination === undefined ? { _id: destDirId } : destination),
    );
    FileMock.findOneAndUpdate.mockReturnValue(query(updated === undefined ? doc : updated));
    DirectoryMock.find.mockReturnValue(
      query([
        { _id: sourceDirId, path: [] },
        { _id: destDirId, path: [] },
      ]),
    );
    DirectoryMock.bulkWrite.mockResolvedValue({});
    return session;
  }

  it("rejects invalid file ids", async () => {
    const { cookie } = setup();
    await request(app).patch("/files/nope/move").set("Cookie", cookie).send({}).expect(400);
  });

  it("rejects an invalid destination id", async () => {
    const { cookie } = setup();
    await request(app)
      .patch(`/files/${VALID_ID}/move`)
      .set("Cookie", cookie)
      .send({ destinationDirId: "not-an-id" })
      .expect(400);
    expect(FileMock.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("only updates the parent and the affected folder sizes, never storage usage or R2", async () => {
    const { cookie, user } = setup();

    const res = await request(app)
      .patch(`/files/${VALID_ID}/move`)
      .set("Cookie", cookie)
      .send({ destinationDirId: String(destDirId) })
      .expect(200);

    expect(res.body.message).toBeDefined();
    expect(FileMock.findOne).toHaveBeenCalledWith({
      _id: VALID_ID,
      userId: user._id,
      isUploading: { $ne: true },
    });
    expect(DirectoryMock.findOne).toHaveBeenCalledWith({ _id: String(destDirId), userId: user._id });
    expect(FileMock.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: VALID_ID, userId: user._id, parentDirId: sourceDirId, isUploading: { $ne: true } },
      { $set: { parentDirId: destDirId } },
      { timestamps: false },
    );
    expect(DirectoryMock.bulkWrite).toHaveBeenCalledWith([
      { updateMany: { filter: { _id: { $in: [sourceDirId] } }, update: { $inc: { size: -1000 } } } },
      { updateMany: { filter: { _id: { $in: [destDirId] } }, update: { $inc: { size: 1000 } } } },
    ]);
    expect(UserMock.updateOne).not.toHaveBeenCalled();
    expect(deleteR2File).not.toHaveBeenCalled();
    expect(deleteR2Files).not.toHaveBeenCalled();
  });

  it("moves to the root directory when no destination is given", async () => {
    const { cookie, user } = setup({ destination: { _id: undefined } });
    DirectoryMock.findOne.mockReturnValue(query({ _id: oid() }));

    await request(app).patch(`/files/${VALID_ID}/move`).set("Cookie", cookie).send({}).expect(200);

    expect(DirectoryMock.findOne).toHaveBeenCalledWith({ _id: user.rootDirId, userId: user._id });
  });

  it("returns 400 when the file is already in the destination folder", async () => {
    const { cookie } = setup({ destination: { _id: sourceDirId } });
    await request(app)
      .patch(`/files/${VALID_ID}/move`)
      .set("Cookie", cookie)
      .send({ destinationDirId: String(sourceDirId) })
      .expect(400);
    expect(FileMock.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("returns 404 for a source file that is not the caller's or is still uploading", async () => {
    const { cookie } = setup({ file: null });
    await request(app)
      .patch(`/files/${VALID_ID}/move`)
      .set("Cookie", cookie)
      .send({ destinationDirId: String(destDirId) })
      .expect(404);
    expect(FileMock.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("returns 404 for a destination folder that is not the caller's", async () => {
    const { cookie } = setup({ destination: null });
    await request(app)
      .patch(`/files/${VALID_ID}/move`)
      .set("Cookie", cookie)
      .send({ destinationDirId: String(destDirId) })
      .expect(404);
    expect(FileMock.findOneAndUpdate).not.toHaveBeenCalled();
    expect(DirectoryMock.bulkWrite).not.toHaveBeenCalled();
  });

  it("returns 409 when another request moved the file first", async () => {
    const { cookie } = setup({ updated: null });
    await request(app)
      .patch(`/files/${VALID_ID}/move`)
      .set("Cookie", cookie)
      .send({ destinationDirId: String(destDirId) })
      .expect(409);
    expect(DirectoryMock.bulkWrite).not.toHaveBeenCalled();
  });

  it("puts the file back and returns 500 when the folder sizes can't be updated", async () => {
    const { cookie, user } = setup();
    DirectoryMock.bulkWrite.mockRejectedValue(new Error("db down"));
    FileMock.updateOne.mockResolvedValue({});

    await request(app)
      .patch(`/files/${VALID_ID}/move`)
      .set("Cookie", cookie)
      .send({ destinationDirId: String(destDirId) })
      .expect(500);

    expect(FileMock.updateOne).toHaveBeenCalledWith(
      { _id: VALID_ID, userId: user._id, parentDirId: destDirId },
      { $set: { parentDirId: sourceDirId } },
      { timestamps: false },
    );
  });
});

describe("DELETE /files/:fileId", () => {
  it("returns 404 for a file that is not the caller's", async () => {
    const { cookie } = loginAs();
    FileMock.findOne.mockReturnValue(query(null));
    await request(app).delete(`/files/${VALID_ID}`).set("Cookie", cookie).expect(404);
    expect(deleteR2Files).not.toHaveBeenCalled();
  });

  it("removes the record and R2 object and frees the storage", async () => {
    const { cookie, user } = loginAs();
    const parentDirId = oid();
    const doc = { _id: VALID_ID, extension: ".png", size: 4096, parentDirId, isUploading: false };
    FileMock.findOne.mockReturnValue(query(doc));
    FileMock.findOneAndDelete.mockResolvedValue(doc);
    DirectoryMock.findById.mockReturnValue(query({ path: [] }));

    await request(app).delete(`/files/${VALID_ID}`).set("Cookie", cookie).expect(200);

    expect(deleteR2Files).toHaveBeenCalledWith([{ Key: `${VALID_ID}.png` }], user._id);
    expect(FileMock.findOneAndDelete).toHaveBeenCalledWith({ _id: VALID_ID, userId: user._id });
    expect(DirectoryMock.updateMany).toHaveBeenCalledWith(
      { _id: { $in: [user.rootDirId, parentDirId] } },
      { $inc: { size: -4096 } },
    );
    expect(UserMock.updateOne).toHaveBeenCalledWith(
      { rootDirId: user.rootDirId },
      { $inc: { usedStorageInBytes: -4096 } },
    );
  });

  it("does not release storage twice when another request already removed the file", async () => {
    const { cookie } = loginAs();
    FileMock.findOne.mockReturnValue(query({ _id: VALID_ID, extension: ".png", size: 4096, parentDirId: oid() }));
    FileMock.findOneAndDelete.mockResolvedValue(null); // lost the race

    await request(app).delete(`/files/${VALID_ID}`).set("Cookie", cookie).expect(200);

    expect(UserMock.updateOne).not.toHaveBeenCalled();
    expect(DirectoryMock.updateMany).not.toHaveBeenCalled();
  });

  it("keeps the record and the quota when R2 deletion fails", async () => {
    const { cookie } = loginAs();
    FileMock.findOne.mockReturnValue(query({ _id: VALID_ID, extension: ".png", size: 5, parentDirId: oid() }));
    deleteR2Files.mockRejectedValue(new Error("R2 down"));

    await request(app).delete(`/files/${VALID_ID}`).set("Cookie", cookie).expect(500);

    expect(FileMock.findOneAndDelete).not.toHaveBeenCalled();
    expect(UserMock.updateOne).not.toHaveBeenCalled();
  });
});

describe("DELETE /files/:fileId (unfinished upload)", () => {
  it("releases the reservation instead of touching directory/used-storage totals", async () => {
    const { cookie, user } = loginAs();
    const doc = { _id: VALID_ID, extension: ".mp4", size: 2048, parentDirId: oid(), isUploading: true };
    FileMock.findOne.mockReturnValue(query(doc));
    FileMock.findOneAndDelete.mockResolvedValue(doc);

    await request(app).delete(`/files/${VALID_ID}`).set("Cookie", cookie).expect(200);

    expect(UserMock.updateOne).toHaveBeenCalledWith(
      { _id: user._id },
      { $inc: { reservedStorage: -2048 } },
    );
    expect(DirectoryMock.updateMany).not.toHaveBeenCalled();
    expect(UserMock.updateOne).not.toHaveBeenCalledWith(
      { rootDirId: user.rootDirId },
      expect.anything(),
    );
  });

  it("uses the state at the moment of deletion: an upload that finished a second ago counts as used storage", async () => {
    const { cookie, user } = loginAs();
    const parentDirId = oid();
    // the first read still says "uploading", but by the time we claim it the upload completed
    FileMock.findOne.mockReturnValue(query({ _id: VALID_ID, extension: ".mp4", size: 100, parentDirId, isUploading: true }));
    FileMock.findOneAndDelete.mockResolvedValue({ _id: VALID_ID, extension: ".mp4", size: 100, parentDirId, isUploading: false });
    DirectoryMock.findById.mockReturnValue(query({ path: [] }));

    await request(app).delete(`/files/${VALID_ID}`).set("Cookie", cookie).expect(200);

    expect(UserMock.updateOne).not.toHaveBeenCalledWith({ _id: user._id }, expect.anything());
    expect(UserMock.updateOne).toHaveBeenCalledWith(
      { rootDirId: user.rootDirId },
      { $inc: { usedStorageInBytes: -100 } },
    );
  });
});

describe("POST /files/uploads/initiate", () => {
  const parentId = oid();
  const initiate = (cookie, body) =>
    request(app).post("/files/uploads/initiate").set("Cookie", cookie).send(body);

  it("returns 404 when the target folder is not the caller's", async () => {
    const { cookie } = loginAs();
    DirectoryMock.findOne.mockReturnValue(query(null));
    await initiate(cookie, { parentDirId: String(parentId), name: "a.txt", size: 10 }).expect(404);
    expect(UserMock.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it.each([["abc"], [-1], [undefined]])("rejects an invalid file size (%s)", async (size) => {
    const { cookie, user } = loginAs();
    DirectoryMock.findOne.mockReturnValue(query({ _id: user.rootDirId }));
    const res = await initiate(cookie, { name: "a.txt", size }).expect(400);
    expect(res.body.error).toBe("Invalid filesize!");
  });

  it("returns 507 when the upload would exceed the user's quota", async () => {
    const { cookie, user } = loginAs();
    DirectoryMock.findOne.mockReturnValue(query({ _id: user.rootDirId }));
    UserMock.findOneAndUpdate.mockReturnValue(query(null));
    const res = await initiate(cookie, { name: "huge.bin", size: 10 ** 12 }).expect(507);
    expect(res.body.error).toBe("Not enough storage!");
    expect(FileMock.insertOne).not.toHaveBeenCalled();
  });

  it("reserves storage atomically, creates the file record and returns a signed upload URL", async () => {
    const { cookie, user } = loginAs();
    DirectoryMock.findOne.mockReturnValue(query({ _id: user.rootDirId }));
    UserMock.findOneAndUpdate.mockReturnValue(query(user));
    FileMock.insertOne.mockResolvedValue({ id: "file-123" });
    createUploadSignedUrl.mockResolvedValue("https://signed.example/upload");

    const res = await initiate(cookie, { name: "photo.JPG", size: 2048, contentType: "image/jpeg" }).expect(200);

    expect(res.body).toEqual({ fileId: "file-123", signedUrl: "https://signed.example/upload" });

    const [filter, update] = UserMock.findOneAndUpdate.mock.calls[0];
    expect(filter._id).toBe(user._id);
    expect(filter.$expr).toBeDefined(); // used + reserved + size <= max, checked in the DB
    expect(update).toEqual({ $inc: { reservedStorage: 2048 } });

    expect(FileMock.insertOne).toHaveBeenCalledWith({
      name: "photo.JPG",
      extension: ".JPG",
      size: 2048,
      userId: user._id,
      parentDirId: user.rootDirId,
      isUploading: true,
    });
    expect(createUploadSignedUrl).toHaveBeenCalledWith({
      key: "file-123.JPG",
      contentType: "image/jpeg",
      size: 2048, // pinned into the signature (M7)
      userId: user._id,
    });
  });

  it("accepts a file name containing a literal % (B1)", async () => {
    const { cookie, user } = loginAs();
    DirectoryMock.findOne.mockReturnValue(query({ _id: user.rootDirId }));
    UserMock.findOneAndUpdate.mockReturnValue(query(user));
    FileMock.insertOne.mockResolvedValue({ id: "f" });
    createUploadSignedUrl.mockResolvedValue("https://signed.example/u");

    await initiate(cookie, { name: "100%.pdf", size: 1 }).expect(200);
    expect(FileMock.insertOne.mock.calls[0][0]).toMatchObject({ name: "100%.pdf", extension: ".pdf" });
  });

  it("does not URI-decode the name: a%20b.txt stays a%20b.txt (B1)", async () => {
    const { cookie, user } = loginAs();
    DirectoryMock.findOne.mockReturnValue(query({ _id: user.rootDirId }));
    UserMock.findOneAndUpdate.mockReturnValue(query(user));
    FileMock.insertOne.mockResolvedValue({ id: "f" });
    createUploadSignedUrl.mockResolvedValue("https://signed.example/u");

    await initiate(cookie, { name: "a%20b.txt", size: 1 }).expect(200);
    expect(FileMock.insertOne.mock.calls[0][0]).toMatchObject({ name: "a%20b.txt" });
  });

  it("stores the name exactly as sent (no HTML-escaping, no URL-decoding)", async () => {
    const { cookie, user } = loginAs();
    DirectoryMock.findOne.mockReturnValue(query({ _id: user.rootDirId }));
    UserMock.findOneAndUpdate.mockReturnValue(query(user));
    FileMock.insertOne.mockResolvedValue({ id: "f" });
    createUploadSignedUrl.mockResolvedValue("https://signed.example/u");

    await initiate(cookie, { name: "R&D <plan>.pdf", size: 1 }).expect(200);
    expect(FileMock.insertOne.mock.calls[0][0]).toMatchObject({ name: "R&D <plan>.pdf" });
  });

  it("validates the body with a schema: bad parentDirId / size / name → 400 (B1)", async () => {
    const { cookie } = loginAs();
    await initiate(cookie, { name: "a.txt", size: 1, parentDirId: "nope" }).expect(400);
    await initiate(cookie, { name: "a.txt", size: -5 }).expect(400);
    await initiate(cookie, { name: "a.txt", size: "abc" }).expect(400);
    await initiate(cookie, { name: "x".repeat(300), size: 1 }).expect(400);
    expect(DirectoryMock.findOne).not.toHaveBeenCalled();
  });

  it("strips directory components from file names (path traversal)", async () => {
    const { cookie, user } = loginAs();
    DirectoryMock.findOne.mockReturnValue(query({ _id: user.rootDirId }));
    UserMock.findOneAndUpdate.mockReturnValue(query(user));
    FileMock.insertOne.mockResolvedValue({ id: "f" });
    createUploadSignedUrl.mockResolvedValue("https://signed.example/u");

    await initiate(cookie, { name: "../../etc/passwd.txt", size: 1 }).expect(200);

    expect(FileMock.insertOne.mock.calls[0][0]).toMatchObject({ name: "passwd.txt", extension: ".txt" });
  });

  it("rolls the reservation and file record back if the signed URL cannot be created", async () => {
    const { cookie, user } = loginAs();
    DirectoryMock.findOne.mockReturnValue(query({ _id: user.rootDirId }));
    UserMock.findOneAndUpdate.mockReturnValue(query(user));
    FileMock.insertOne.mockResolvedValue({ id: "file-9" });
    createUploadSignedUrl.mockRejectedValue(new Error("R2 down"));

    const res = await initiate(cookie, { name: "a.txt", size: 500 }).expect(500);

    expect(res.body.error).toBe("Couldn't generate url!");
    expect(FileMock.deleteOne).toHaveBeenCalledWith({ _id: "file-9" });
    expect(UserMock.updateOne).toHaveBeenCalledWith(
      { _id: user._id },
      { $inc: { reservedStorage: -500 } },
    );
  });
});

describe("POST /files/uploads/:uploadId/complete", () => {
  const complete = (cookie, uploadId = VALID_ID) =>
    request(app).post(`/files/uploads/${uploadId}/complete`).set("Cookie", cookie);

  const pendingFile = (overrides = {}) => ({
    size: 100,
    extension: ".txt",
    parentDirId: oid(),
    isUploading: true,
    save: vi.fn().mockResolvedValue(undefined),
    deleteOne: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  });

  it("rejects an invalid upload id", async () => {
    const { cookie } = loginAs();
    await complete(cookie, "nope").expect(400);
    expect(FileMock.findOne).not.toHaveBeenCalled();
  });

  it("returns 404 for an unknown file", async () => {
    const { cookie } = loginAs();
    FileMock.findOne.mockResolvedValue(null);
    await complete(cookie).expect(404);
  });

  it("returns 400 when the upload was already completed", async () => {
    const { cookie } = loginAs();
    FileMock.findOne.mockResolvedValue(pendingFile({ isUploading: false }));
    const res = await complete(cookie).expect(400);
    expect(res.body.error).toBe("Upload already completed");
  });

  it("finalises the upload when the stored size matches the declared size", async () => {
    const { cookie, user } = loginAs();
    const file = pendingFile();
    FileMock.findOne.mockResolvedValue(file);
    FileMock.findOneAndUpdate.mockResolvedValue(file);
    getR2FileMetaData.mockResolvedValue({ ContentLength: 100 });
    DirectoryMock.findById.mockReturnValue(query({ path: [] }));

    await complete(cookie).expect(200);

    // Atomic claim: only a still-uploading file can be flipped to complete.
    expect(FileMock.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: VALID_ID, userId: user._id, isUploading: true },
      { $set: { isUploading: false } },
    );
    expect(UserMock.updateOne).toHaveBeenCalledWith(
      { _id: user._id },
      { $inc: { reservedStorage: -100 } },
    );
    expect(DirectoryMock.updateMany).toHaveBeenCalledWith(
      expect.anything(),
      { $inc: { size: 100 } },
    );
  });

  it("does not count the file twice when a concurrent request already finalised it", async () => {
    const { cookie } = loginAs();
    FileMock.findOne.mockResolvedValue(pendingFile());
    FileMock.findOneAndUpdate.mockResolvedValue(null); // lost the race
    getR2FileMetaData.mockResolvedValue({ ContentLength: 100 });

    const res = await complete(cookie).expect(400);

    expect(res.body.error).toBe("Upload already completed");
    expect(UserMock.updateOne).not.toHaveBeenCalled();
    expect(DirectoryMock.updateMany).not.toHaveBeenCalled();
    expect(FileMock.findOneAndDelete).not.toHaveBeenCalled();
  });

  it("rejects and cleans up when the uploaded size differs from the reservation", async () => {
    const { cookie, user } = loginAs();
    const file = pendingFile();
    FileMock.findOne.mockResolvedValue(file);
    FileMock.findOneAndDelete.mockResolvedValue(file);
    getR2FileMetaData.mockResolvedValue({ ContentLength: 999 });
    deleteR2File.mockResolvedValue({});

    const res = await complete(cookie).expect(400);

    expect(res.body.error).toBe("File size does not match!");
    expect(FileMock.findOneAndDelete).toHaveBeenCalledWith({
      _id: VALID_ID,
      userId: user._id,
      isUploading: true,
    });
    expect(deleteR2File).toHaveBeenCalledWith({ key: `${VALID_ID}.txt`, userId: user._id });
    expect(UserMock.updateOne).toHaveBeenCalledWith(
      { _id: user._id },
      { $inc: { reservedStorage: -100 } },
    );
    expect(FileMock.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("releases the reservation only once when a concurrent request already removed the upload", async () => {
    const { cookie } = loginAs();
    FileMock.findOne.mockResolvedValue(pendingFile());
    FileMock.findOneAndDelete.mockResolvedValue(null); // someone else cleaned it up
    getR2FileMetaData.mockResolvedValue({ ContentLength: 999 });

    await complete(cookie).expect(400);

    expect(UserMock.updateOne).not.toHaveBeenCalled();
    expect(deleteR2File).not.toHaveBeenCalled();
  });

  it("cleans up when the object is missing in R2", async () => {
    const { cookie, user } = loginAs();
    const file = pendingFile();
    FileMock.findOne.mockResolvedValue(file);
    FileMock.findOneAndDelete.mockResolvedValue(file);
    getR2FileMetaData.mockRejectedValue(new Error("NotFound"));
    deleteR2File.mockResolvedValue({});

    const res = await complete(cookie).expect(400);

    expect(res.body.error).toBe("File could not be uploaded properly");
    expect(FileMock.findOneAndDelete).toHaveBeenCalledTimes(1);
    expect(UserMock.updateOne).toHaveBeenCalledWith(
      { _id: user._id },
      { $inc: { reservedStorage: -100 } },
    );
  });

  it("does not discard an already-finalised file if storage accounting fails", async () => {
    const { cookie } = loginAs();
    const file = pendingFile();
    FileMock.findOne.mockResolvedValue(file);
    FileMock.findOneAndUpdate.mockResolvedValue(file);
    getR2FileMetaData.mockResolvedValue({ ContentLength: 100 });
    UserMock.updateOne.mockRejectedValue(new Error("db blip"));
    DirectoryMock.findById.mockReturnValue(query({ path: [] }));

    await complete(cookie).expect(500);

    expect(FileMock.findOneAndDelete).not.toHaveBeenCalled();
    expect(deleteR2File).not.toHaveBeenCalled();
  });
});

describe("POST /files/uploads/:uploadId/cancel", () => {
  const cancel = (cookie, uploadId = VALID_ID) =>
    request(app).post(`/files/uploads/${uploadId}/cancel`).set("Cookie", cookie);

  it("rejects an invalid upload id", async () => {
    const { cookie } = loginAs();
    await cancel(cookie, "nope").expect(400);
    expect(FileMock.findOneAndDelete).not.toHaveBeenCalled();
  });

  it("returns 404 when there is no matching unfinished upload", async () => {
    const { cookie, user } = loginAs();
    FileMock.findOneAndDelete.mockReturnValue(query(null));
    await cancel(cookie).expect(404);
    expect(FileMock.findOneAndDelete).toHaveBeenCalledWith({
      _id: VALID_ID,
      userId: user._id,
      isUploading: true,
    });
  });

  it("deletes the pending file, releases the reservation and removes the R2 object", async () => {
    const { cookie, user } = loginAs();
    FileMock.findOneAndDelete.mockReturnValue(query({ extension: ".mp4", size: 777 }));
    deleteR2File.mockResolvedValue({});

    const res = await cancel(cookie).expect(200);

    expect(res.body.message).toBe("Upload cancelled");
    expect(UserMock.updateOne).toHaveBeenCalledWith(
      { _id: user._id },
      { $inc: { reservedStorage: -777 } },
    );
    expect(deleteR2File).toHaveBeenCalledWith({ key: `${VALID_ID}.mp4`, userId: user._id });
  });

  it("returns 500 when cleanup fails", async () => {
    const { cookie } = loginAs();
    FileMock.findOneAndDelete.mockReturnValue(query({ extension: ".mp4", size: 1 }));
    deleteR2File.mockRejectedValue(new Error("R2 down"));
    await cancel(cookie).expect(500);
  });
});
