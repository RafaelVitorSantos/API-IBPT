import AdmZip from 'adm-zip';

export function extractZipFile(zipPath: string, destDir: string): string[] {
  const zip = new AdmZip(zipPath);
  const entries = zip.getEntries().filter((entry) => !entry.isDirectory);
  zip.extractAllTo(destDir, true);
  return entries.map((entry) => entry.entryName);
}
