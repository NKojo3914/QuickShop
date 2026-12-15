import { Router, type IRouter, type Request, type Response } from "express";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "stream";
import {
  RequestUploadUrlBody,
  RequestUploadUrlResponse,
} from "@workspace/api-zod";
import { ObjectStorageService, ObjectNotFoundError } from "../lib/objectStorage";
import { ObjectPermission } from "../lib/objectAcl";
import { isR2Configured, createR2UploadUrl } from "../lib/r2Storage";
import { requireAuth } from "../middlewares/requireAuth";

const router: IRouter = Router();
const objectStorageService = new ObjectStorageService();

// Only images may be uploaded, up to 10 MB.
const ALLOWED_UPLOAD_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

// The local-filesystem fallback is for laptops only. In production (R2) it is
// never registered, so its routes can't be used to touch the server's disk.
const LOCAL_FALLBACK_ENABLED = process.env.NODE_ENV !== "production";

// Local upload IDs are always server-generated UUIDs. Anything else (e.g.
// "../../etc") is rejected before it reaches the filesystem.
const UPLOAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function safeLocalUploadPath(id: string): string | null {
  if (!UPLOAD_ID_RE.test(id)) return null;
  const resolved = path.resolve(LOCAL_UPLOADS_DIR, id);
  if (!resolved.startsWith(LOCAL_UPLOADS_DIR + path.sep)) return null;
  return resolved;
}

const LOCAL_UPLOADS_DIR = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "local-uploads",
);

async function ensureLocalUploadsDir(): Promise<void> {
  await fs.mkdir(LOCAL_UPLOADS_DIR, { recursive: true });
}

function getLocalObjectPath(objectId: string): string {
  // Keep the existing public shape the frontend expects:
  // - stored in DB as a path we can later GET via /api/storage/objects/*
  return `/objects/uploads/${objectId}`;
}

function getLocalUploadUrl(req: Request, objectId: string): string {
  // Relative URL so the frontend can PUT to same-origin.
  return `${req.baseUrl}/storage/uploads/${objectId}`;
}

/**
 * POST /storage/uploads/request-url
 *
 * Request a presigned URL for file upload.
 * The client sends JSON metadata (name, size, contentType) — NOT the file.
 * Then uploads the file directly to the returned presigned URL.
 */
router.post("/storage/uploads/request-url", requireAuth, async (req: Request, res: Response) => {
  const parsed = RequestUploadUrlBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Missing or invalid required fields" });
    return;
  }

  const { name, size, contentType } = parsed.data;
  if (!ALLOWED_UPLOAD_TYPES.has(contentType)) {
    res.status(400).json({ error: "Only JPEG, PNG, WebP or GIF images can be uploaded" });
    return;
  }
  if (!Number.isFinite(size) || size <= 0 || size > MAX_UPLOAD_BYTES) {
    res.status(400).json({ error: "Images must be 10 MB or smaller" });
    return;
  }

  try {

    let uploadURL: string | null = null;
    let objectPath: string | null = null;

    // Prefer Cloudflare R2 when configured (production).
    if (isR2Configured()) {
      const r2 = await createR2UploadUrl(contentType);
      uploadURL = r2.uploadURL;
      objectPath = r2.objectPath;
    } else if (!LOCAL_FALLBACK_ENABLED) {
      res.status(503).json({ error: "File storage is not configured" });
      return;
    } else {
      // Then try Replit Object Storage.
      try {
        uploadURL = await objectStorageService.getObjectEntityUploadURL();
        objectPath = objectStorageService.normalizeObjectEntityPath(uploadURL);
      } catch {
        // Local fallback (useful for running on a laptop).
        const objectId = crypto.randomUUID();
        await ensureLocalUploadsDir();
        uploadURL = getLocalUploadUrl(req, objectId);
        objectPath = getLocalObjectPath(objectId);
      }
    }

    res.json(
      RequestUploadUrlResponse.parse({
        uploadURL,
        objectPath,
        metadata: { name, size, contentType },
      }),
    );
  } catch (error) {
    req.log.error({ err: error }, "Error generating upload URL");
    res.status(500).json({ error: "Failed to generate upload URL" });
  }
});

/**
 * PUT /storage/uploads/:id
 *
 * Local upload fallback (non-Replit).
 * The client uploads raw bytes with a Content-Type header.
 */
if (LOCAL_FALLBACK_ENABLED) router.put("/storage/uploads/:id", async (req: Request, res: Response) => {
  try {
    const rawId = req.params.id;
    const id = Array.isArray(rawId) ? rawId[0] : rawId;
    const filePath = id ? safeLocalUploadPath(id) : null;
    if (!id || !filePath) {
      res.status(400).json({ error: "Invalid upload id" });
      return;
    }

    await ensureLocalUploadsDir();

    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_UPLOAD_BYTES) {
        res.status(413).json({ error: "Upload too large" });
        return;
      }
      chunks.push(buf);
    }
    const buffer = Buffer.concat(chunks);

    await fs.writeFile(filePath, buffer);

    res.status(200).json({
      ok: true,
      objectPath: getLocalObjectPath(id),
    });
  } catch (error) {
    req.log.error({ err: error }, "Error saving local upload");
    res.status(500).json({ error: "Failed to upload" });
  }
});

/**
 * GET /storage/public-objects/*
 *
 * Serve public assets from PUBLIC_OBJECT_SEARCH_PATHS.
 * These are unconditionally public — no authentication or ACL checks.
 * IMPORTANT: Always provide this endpoint when object storage is set up.
 */
router.get("/storage/public-objects/*filePath", async (req: Request, res: Response) => {
  try {
    const raw = req.params.filePath;
    const filePath = Array.isArray(raw) ? raw.join("/") : raw;
    const file = await objectStorageService.searchPublicObject(filePath);
    if (!file) {
      res.status(404).json({ error: "File not found" });
      return;
    }

    const response = await objectStorageService.downloadObject(file);

    res.status(response.status);
    response.headers.forEach((value, key) => res.setHeader(key, value));

    if (response.body) {
      const nodeStream = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
      nodeStream.pipe(res);
    } else {
      res.end();
    }
  } catch (error) {
    req.log.error({ err: error }, "Error serving public object");
    res.status(500).json({ error: "Failed to serve public object" });
  }
});

/**
 * GET /storage/objects/*
 *
 * Serve object entities from PRIVATE_OBJECT_DIR.
 * These are served from a separate path from /public-objects and can optionally
 * be protected with authentication or ACL checks based on the use case.
 */
router.get("/storage/objects/*path", async (req: Request, res: Response) => {
  try {
    const raw = req.params.path;
    const wildcardPath = Array.isArray(raw) ? raw.join("/") : raw;
    const objectPath = `/objects/${wildcardPath}`;

    // Local fallback: /objects/uploads/<id>
    if (wildcardPath.startsWith("uploads/")) {
      const filePath = LOCAL_FALLBACK_ENABLED
        ? safeLocalUploadPath(wildcardPath.slice("uploads/".length))
        : null;
      if (!filePath) {
        res.status(404).json({ error: "Object not found" });
        return;
      }
      try {
        const data = await fs.readFile(filePath);
        // Best-effort content type; the client supplies Content-Type on upload,
        // but we don't persist it for local mode.
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Cache-Control", "public, max-age=3600");
        res.status(200).send(data);
        return;
      } catch {
        res.status(404).json({ error: "Object not found" });
        return;
      }
    }

    const objectFile = await objectStorageService.getObjectEntityFile(objectPath);

    // --- Protected route example (uncomment when using replit-auth) ---
    // if (!req.isAuthenticated()) {
    //   res.status(401).json({ error: "Unauthorized" });
    //   return;
    // }
    // const canAccess = await objectStorageService.canAccessObjectEntity({
    //   userId: req.user.id,
    //   objectFile,
    //   requestedPermission: ObjectPermission.READ,
    // });
    // if (!canAccess) {
    //   res.status(403).json({ error: "Forbidden" });
    //   return;
    // }

    const response = await objectStorageService.downloadObject(objectFile);

    res.status(response.status);
    response.headers.forEach((value, key) => res.setHeader(key, value));

    if (response.body) {
      const nodeStream = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
      nodeStream.pipe(res);
    } else {
      res.end();
    }
  } catch (error) {
    if (error instanceof ObjectNotFoundError) {
      req.log.warn({ err: error }, "Object not found");
      res.status(404).json({ error: "Object not found" });
      return;
    }
    req.log.error({ err: error }, "Error serving object");
    res.status(500).json({ error: "Failed to serve object" });
  }
});

export default router;
