// Generate a throwaway self-signed pair so the probe test can run a local TLS server offline.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function runOpenssl(args) {
  const candidates = process.platform === "win32"
    ? [
        "openssl",
        join(process.env.ProgramFiles || "C:\\Program Files", "Git", "usr", "bin", "openssl.exe"),
        join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Git", "usr", "bin", "openssl.exe"),
      ]
    : ["openssl"];
  let lastError;
  for (const bin of candidates) {
    if (bin !== "openssl" && !existsSync(bin)) continue;
    try {
      execFileSync(bin, args, { stdio: "ignore" });
      return;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      lastError = error;
    }
  }
  throw lastError;
}

export function selfSigned() {
  const dir = mkdtempSync(join(tmpdir(), "agy-cert-"));
  const key = join(dir, "k.pem");
  const cert = join(dir, "c.pem");
  runOpenssl([
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
    "-days", "1", "-subj", "/CN=www.gstatic.com",
  ]);
  return { key: readFileSync(key), cert: readFileSync(cert) };
}
