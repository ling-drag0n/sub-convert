import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

export function createJobRepository({ outputRoot } = {}) {
  if (!outputRoot) throw new TypeError("createJobRepository({ outputRoot }) requires outputRoot");

  const root = path.resolve(outputRoot);
  const jobDirectory = (jobId) => {
    const target = path.resolve(root, String(jobId));
    const relative = path.relative(root, target);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new TypeError("Invalid job directory");
    return target;
  };

  return {
    root,

    async ensureRoot() {
      await fs.mkdir(root, { recursive: true });
    },

    jobDirectory,

    async ensureJobDirectory(jobId) {
      const directory = jobDirectory(jobId);
      await fs.mkdir(directory, { recursive: true });
      return directory;
    },

    async removeJobDirectory(jobId) {
      await fs.rm(jobDirectory(jobId), { recursive: true, force: true });
    },

    async readJson(filePath, fallback = null) {
      try {
        return JSON.parse(await fs.readFile(filePath, "utf8"));
      } catch (error) {
        if (error?.code === "ENOENT") return fallback;
        throw error;
      }
    },

    async removeFile(filePath) {
      await fs.rm(filePath, { force: true });
    },

    async writeJsonAtomic(filePath, value, options = {}) {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
      try {
        await fs.writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, {
          mode: options.mode || 0o600,
        });
        await fs.rename(tempPath, filePath);
      } finally {
        await fs.rm(tempPath, { force: true }).catch(() => {});
      }
    },

  };
}
