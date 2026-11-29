// Shared by the desktop renderer's clipboard:save-pasted-image IPC handler
// and the web driver's POST /session/:id/paste-image route — both turn a
// pasted image into a file the local `claude` process can read via an
// @"path" reference, typed into the session exactly like a hand-typed path.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const PASTED_IMAGES_DIR = path.join(os.tmpdir(), 'terminalapp-pasted-images');

export function savePastedImage(data: Buffer, ext: string): string {
  const safeExt = /^[a-z0-9]+$/i.test(ext) ? ext : 'png';
  fs.mkdirSync(PASTED_IMAGES_DIR, { recursive: true });
  const filePath = path.join(PASTED_IMAGES_DIR, `clipboard-${Date.now()}.${safeExt}`);
  fs.writeFileSync(filePath, data);
  return filePath;
}

export interface PastedImageInfo {
  name: string;
  path: string;
  sizeBytes: number;
  mtimeMs: number;
}

// Backs the Settings > Uploaded files list -- surfaces images pasted in from
// the web driver page or the Android app (both land here via the same
// POST /session/:id/paste-image route) so the desktop user can find, open, or
// copy the path of something sent from a phone. Returns newest first.
export function listPastedImages(): PastedImageInfo[] {
  let names: string[];
  try {
    names = fs.readdirSync(PASTED_IMAGES_DIR);
  } catch {
    return [];
  }
  const infos: PastedImageInfo[] = [];
  for (const name of names) {
    const filePath = path.join(PASTED_IMAGES_DIR, name);
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) continue;
      infos.push({ name, path: filePath, sizeBytes: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      // file may have been removed between readdir and stat -- skip it
    }
  }
  return infos.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function deletePastedImage(filePath: string): boolean {
  if (path.dirname(filePath) !== PASTED_IMAGES_DIR) return false;
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}
