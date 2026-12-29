import { open } from "node:fs/promises";
import { Readable } from "node:stream";
import type { FirmwareRelease } from "../../shared/types.js";

type Artifact = Pick<FirmwareRelease, "artifact_path" | "size_bytes" | "sha256" | "signature" | "version">;

// Imports publish complete blobs atomically. Kiosks check the signed digest
// before installing, so downloads can start without reading the whole file.
export async function kioskFirmwareResponse(release: Artifact, route: "public" | "kiosk") {
  const headers = new Headers({
    "content-type": "application/octet-stream",
    "content-length": String(release.size_bytes),
    "x-bf-sha256": release.sha256,
    "x-bf-signature": release.signature,
  });
  if (route === "kiosk") headers.set("x-bf-version", release.version);

  const file = await open(release.artifact_path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== Number(release.size_bytes) || stat.size === 0) {
      throw new Error("Firmware artifact size mismatch");
    }
    // Read the same descriptor we checked. Auto-close on EOF, error or cancellation.
    const stream = file.createReadStream({ end: stat.size - 1, highWaterMark: 512 * 1024 });
    const body = Readable.toWeb(stream, { strategy: { highWaterMark: 1 } });
    return new Response(body as ReadableStream<Uint8Array>, { headers });
  } catch (error) {
    await file.close();
    throw error;
  }
}
