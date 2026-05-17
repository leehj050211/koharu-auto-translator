import AdmZip from 'adm-zip';
import path from 'path';
import fs from 'fs';
import sharp from 'sharp';

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp']);

export interface ExtractedCbz {
  images: { name: string; data: Buffer }[];
  comicInfo: Buffer | null;
}

export function extractCbz(cbzPath: string): ExtractedCbz {
  const zip = new AdmZip(cbzPath);
  const images: { name: string; data: Buffer }[] = [];
  let comicInfo: Buffer | null = null;

  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;
    const basename = path.basename(entry.entryName);
    const ext = path.extname(basename).toLowerCase();

    if (basename === 'ComicInfo.xml') {
      comicInfo = entry.getData();
    } else if (IMAGE_EXTENSIONS.has(ext)) {
      images.push({ name: basename, data: entry.getData() });
    }
  }

  images.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return { images, comicInfo };
}

export function buildCbz(
  translatedImages: { name: string; data: Buffer }[],
  comicInfo: Buffer | null,
  outputPath: string,
): void {
  const zip = new AdmZip();

  for (const img of translatedImages) {
    zip.addFile(img.name, img.data);
  }

  if (comicInfo) {
    zip.addFile('ComicInfo.xml', comicInfo);
  }

  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  zip.writeZip(outputPath);
}

export function extractImagesFromZip(buffer: Buffer): { name: string; data: Buffer }[] {
  const zip = new AdmZip(buffer);
  const images: { name: string; data: Buffer }[] = [];

  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;
    const basename = path.basename(entry.entryName);
    const ext = path.extname(basename).toLowerCase();
    if (IMAGE_EXTENSIONS.has(ext)) {
      images.push({ name: basename, data: entry.getData() });
    }
  }

  images.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return images;
}

export async function optimizeImages(
  images: { name: string; data: Buffer }[],
  webpQuality: number = 80,
): Promise<{ name: string; data: Buffer }[]> {
  const result: { name: string; data: Buffer }[] = [];

  for (const img of images) {
    const ext = path.extname(img.name).toLowerCase();

    if (ext === '.png' || ext === '.jpg' || ext === '.jpeg') {
      const webpBuffer = await sharp(img.data)
        .webp({ quality: webpQuality })
        .toBuffer();
      const baseName = path.basename(img.name, ext);
      result.push({ name: `${baseName}.webp`, data: webpBuffer });
    } else {
      result.push(img);
    }
  }

  return result;
}
