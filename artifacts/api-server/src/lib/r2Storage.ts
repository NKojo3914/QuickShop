import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { randomUUID } from "crypto";

let cachedClient: S3Client | null = null;

function readConfig() {
  const accountId = process.env.R2_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  const bucket = process.env.R2_BUCKET;
  const publicBase = process.env.R2_PUBLIC_URL_BASE;
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket || !publicBase) {
    return null;
  }
  return { accountId, accessKeyId, secretAccessKey, bucket, publicBase };
}

export function isR2Configured(): boolean {
  return readConfig() !== null;
}

function getClient(accountId: string, accessKeyId: string, secretAccessKey: string): S3Client {
  if (cachedClient) return cachedClient;
  cachedClient = new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });
  return cachedClient;
}

export async function createR2UploadUrl(contentType: string): Promise<{
  uploadURL: string;
  objectPath: string;
}> {
  const cfg = readConfig();
  if (!cfg) throw new Error("R2 not configured");
  const client = getClient(cfg.accountId, cfg.accessKeyId, cfg.secretAccessKey);
  const key = `uploads/${randomUUID()}`;
  const cmd = new PutObjectCommand({
    Bucket: cfg.bucket,
    Key: key,
    ContentType: contentType,
  });
  const uploadURL = await getSignedUrl(client, cmd, { expiresIn: 900 });
  const publicBase = cfg.publicBase.replace(/\/+$/, "");
  return { uploadURL, objectPath: `${publicBase}/${key}` };
}
