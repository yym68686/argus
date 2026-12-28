import { randomUUID } from "node:crypto";

// Each fs/writeFile is a single base64 JSON frame. Leave headroom below
// the gateway's 16 MiB frame limit, and download only one file at a time.
const fileLimit = 10 * 1024 ** 2;
const batchLimit = 40 * 1024 ** 2;
export const limits = "每组最多 10 个附件，单个不超过 10 MiB，合计不超过 40 MiB。";

export class AttachmentError extends Error {}

function checkSize(size, remaining) {
  if (size != null && (!Number.isSafeInteger(size) || size < 0 || size > Math.min(fileLimit, remaining)))
    throw new AttachmentError(limits);
}

export function telegramDownload(api, token) {
  return async (item, remaining, signal) => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(60000)]);
    const file = await api("getFile", { file_id: item.file_id }, deadline);
    checkSize(file?.file_size, remaining);
    const path = file?.file_path;
    if (!path || !path.split("/").every((s) => /^[a-zA-Z0-9_.-]+$/.test(s) && s !== "." && s !== ".."))
      throw new Error("file unavailable");
    const response = await fetch("https://api.telegram.org/file/bot" + token + "/" + path, {
      redirect: "error", signal: deadline,
    });
    if (!response.ok || !response.body) throw new Error("download failed");
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      checkSize(size, remaining);
      chunks.push(chunk);
    }
    if (!size || [file.file_size, item.file_size].some((n) => n != null && n !== size))
      throw new Error("incomplete download");
    return Buffer.concat(chunks, size);
  };
}

// Telegram splits an album across updates and sometimes across getUpdates
// calls. A short quiet interval gathers captions and files into one turn.
export function collectAlbum(first, signal) {
  const messages = new Map();
  let timer;
  const { promise, resolve } = Promise.withResolvers();
  function flush() {
    clearTimeout(timer);
    signal.removeEventListener("abort", flush);
    resolve([...messages.values()].sort((a, b) => a.message_id - b.message_id));
  }
  function add(message) {
    if (messages.has(message.message_id) || messages.size > 10) return;
    messages.set(message.message_id, message);
    clearTimeout(timer);
    timer = setTimeout(flush, 1200);
  }
  signal.addEventListener("abort", flush, { once: true });
  add(first);
  return { add, promise };
}

function imageExtension(bytes) {
  if (bytes.subarray(0, 3).toString("hex") === "ffd8ff") return "jpg";
  if (bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "png";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "webp";
  return null;
}

function attachment(message) {
  const photo = message.photo?.reduce((a, b) => a && a.width * a.height >= b.width * b.height ? a : b, null);
  const item = photo || message.document;
  if (!item?.file_id) throw new AttachmentError("请发送图片或文件。其他类型的消息暂不支持。");
  const name = item.file_name?.normalize().replace(/[^\p{L}\p{N}_. -]/gu, "_").trim();
  return { item, name: name && [...name].slice(-60).join(""), photo: !!photo };
}

export async function uploadAttachments({ messages, download, signal, workspace, rpc, verify }) {
  if (messages.length > 10) throw new AttachmentError(limits);
  const files = messages.map(attachment);
  let remaining = batchLimit;
  for (const { item } of files) {
    checkSize(item.file_size, remaining);
    remaining -= item.file_size ?? 0;
  }
  const dir = workspace + "/telegram-" + randomUUID();
  const paths = [], images = [];
  let created = false;
  remaining = batchLimit;
  try {
    for (const [i, { item, name, photo }] of files.entries()) {
      signal.throwIfAborted();
      const bytes = await download(item, remaining, signal);
      checkSize(bytes.length, remaining);
      remaining -= bytes.length;
      const ext = imageExtension(bytes);
      if (photo && !ext) throw new AttachmentError("图片格式无法识别，请改发 JPEG、PNG 或 WebP。");
      const path = dir + "/" + (i + 1) + "-" + (name || (ext ? "photo." + ext : "file"));
      signal.throwIfAborted();
      if (!(await verify())) throw Object.assign(new Error("Selection changed"), { status: 409 });
      signal.throwIfAborted();
      if (!created) {
        await rpc("fs/createDirectory", { path: dir, recursive: false });
        created = true;
      }
      signal.throwIfAborted();
      await rpc("fs/writeFile", { path, dataBase64: bytes.toString("base64") });
      paths.push(path);
      if (ext) images.push({ type: "localImage", path });
    }
    if (!(await verify())) throw Object.assign(new Error("Selection changed"), { status: 409 });
    signal.throwIfAborted();
    return [{ type: "text", text: "Telegram 附件（工作区路径）\n" + paths.join("\n") }, ...images];
  } catch (err) {
    // Only clean an unfinished upload in a directory created by this request.
    if (created) await rpc("fs/remove", { path: dir, recursive: true }).catch(() => {});
    if (err instanceof AttachmentError || (!err.telegram && [403, 409].includes(err.status))) throw err;
    throw new AttachmentError("附件传输失败，本次消息未提交给 Codex。请检查文件大小和工作区空间后重试。");
  }
}
