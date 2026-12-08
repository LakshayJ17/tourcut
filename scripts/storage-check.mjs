// Checks the cloud storage settings in .env: uploads a tiny test file, reads it
// back and deletes it.   npm run storage:check
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(path.join(root, ".env"))) process.loadEnvFile(path.join(root, ".env"));
const storage = await import("../src/storage.js");
const env = process.env;

const missing = ["STORAGE_BUCKET", "STORAGE_ENDPOINT", "STORAGE_ACCESS_KEY_ID", "STORAGE_SECRET_ACCESS_KEY"].filter((k) => !env[k]);
if (missing.length) {
  console.log(`FAIL  Cloud storage isn't set up. Missing in .env: ${missing.join(", ")}`);
  console.log("      See the storage section of .env.example (Backblaze B2, Cloudflare R2 or Oracle Cloud).");
  process.exit(1);
}
console.log(`Bucket:      ${env.STORAGE_BUCKET}`);
console.log(`Service:     ${storage.cloudHost() || "(the endpoint isn't a valid web address)"}`);
console.log(`Region:      ${env.STORAGE_REGION || "auto"}`);
console.log(`Path style:  ${env.STORAGE_PATH_STYLE === "1" ? "on" : "off"}`);
console.log("Keys:        set (not shown)\n");

function hint(e) {
  const name = e?.name || "";
  const msg = String(e?.message || e);
  const status = e?.$metadata?.httpStatusCode;
  const code = e?.code || e?.cause?.code || "";
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/.test(code + msg))
    return env.STORAGE_PATH_STYLE === "1" ? "The endpoint address can't be found. Check STORAGE_ENDPOINT for typos." : "The endpoint address can't be found. Check STORAGE_ENDPOINT, or set STORAGE_PATH_STYLE=1 (needed for Oracle and some others).";
  if (/ECONNREFUSED|ETIMEDOUT|ECONNRESET|timeout|aborted/i.test(code + msg + name)) return "Couldn't connect to the endpoint. Check STORAGE_ENDPOINT and your internet connection.";
  if (/CERT|certificate|altname/i.test(code + msg)) return "The secure connection failed. Usually the bucket name ended up in the address: set STORAGE_PATH_STYLE=1.";
  if (name === "NoSuchBucket" || /bucket.*(not exist|not found)/i.test(msg)) return `The bucket "${env.STORAGE_BUCKET}" doesn't exist. Create it, or fix STORAGE_BUCKET (names are case-sensitive).`;
  if (/InvalidAccessKeyId|InvalidAccessKey|Unauthorized/i.test(name + msg)) return "The access key isn't recognised. Check STORAGE_ACCESS_KEY_ID (for B2 use the keyID of an application key, not the master account ID).";
  if (/SignatureDoesNotMatch/i.test(name + msg)) return "The secret key doesn't match the access key. Check STORAGE_SECRET_ACCESS_KEY (copy it again, without spaces).";
  if (/AuthorizationHeaderMalformed|region|InvalidRegionName/i.test(name + msg)) return "The region looks wrong. Set STORAGE_REGION to the bucket's region (B2: e.g. us-west-004 from the endpoint; R2: auto; Oracle: e.g. ap-mumbai-1).";
  if (status === 301 || /PermanentRedirect|Moved/i.test(name + msg)) return "The service says the bucket lives elsewhere. Check STORAGE_REGION and STORAGE_ENDPOINT match the bucket's region.";
  if (status === 403 || /AccessDenied|Forbidden/i.test(name + msg)) return "Access denied. The key may not have read and write access to this bucket (B2: the application key must allow this bucket, read and write).";
  if (status === 404) return "Not found. Check STORAGE_BUCKET and STORAGE_ENDPOINT; for Oracle also set STORAGE_PATH_STYLE=1.";
  if (status === 400) return "The service rejected the request. Check STORAGE_REGION and STORAGE_PATH_STYLE for your provider (see .env.example).";
  return "Check the storage settings in .env against .env.example.";
}

const step = async (label, fn) => {
  process.stdout.write(`${label.padEnd(34, ".")} `);
  try {
    const r = await fn();
    console.log("ok");
    return r;
  } catch (e) {
    console.log("failed");
    console.log(`\nFAIL  ${hint(e)}`);
    console.log(`      (details: ${e?.name || "Error"}${e?.$metadata?.httpStatusCode ? ` ${e.$metadata.httpStatusCode}` : ""}: ${String(e?.message || e).split("\n")[0].slice(0, 200)})`);
    process.exit(1);
  }
};

const { PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectsV2Command } = await import("@aws-sdk/client-s3");
const c = await storage.cloudClient();
const Bucket = env.STORAGE_BUCKET;
const Key = `_storage-check/test-${Date.now()}.txt`;
const body = `Tourcut storage check ${new Date().toISOString()}`;
const opts = () => ({ abortSignal: AbortSignal.timeout(20000) });

await step("Reaching the bucket", () => c.send(new ListObjectsV2Command({ Bucket, MaxKeys: 1 }), opts()));
await step("Uploading a test file", () => c.send(new PutObjectCommand({ Bucket, Key, Body: body, ContentLength: Buffer.byteLength(body), ContentType: "text/plain" }), opts()));
await step("Reading it back", async () => {
  const r = await c.send(new GetObjectCommand({ Bucket, Key }), opts());
  const got = await r.Body.transformToString();
  if (got !== body) throw new Error("The file read back isn't the same as the one uploaded");
});
await step("Reading part of it (for video seeking)", async () => {
  const r = await c.send(new GetObjectCommand({ Bucket, Key, Range: "bytes=0-6" }), opts());
  const got = await r.Body.transformToString();
  if (got !== body.slice(0, 7)) throw new Error("Byte-range read returned the wrong part");
});
await step("Deleting the test file", () => c.send(new DeleteObjectCommand({ Bucket, Key }), opts()));
console.log("\nPASS  Cloud storage works. Finished videos will be copied to this bucket.");
