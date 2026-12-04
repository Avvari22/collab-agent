import path from "node:path";
import mammoth from "mammoth";
import { extractText, getDocumentProxy } from "unpdf";

export const MAX_DOCS = 5;
export const MAX_DOC_CHARS = 60_000; // per document
export const MAX_TOTAL_CHARS = 120_000; // across all documents in a session
export const SUPPORTED = [".pdf", ".docx", ".txt", ".md", ".markdown", ".csv", ".json", ".log"];

export interface ProjectDocument {
  name: string;
  text: string;
  truncated: boolean;
}

/** Turn an uploaded file into clean plain text. Throws a user-readable error if unsupported or empty. */
export async function extractDocumentText(name: string, data: Buffer): Promise<string> {
  const ext = path.extname(name).toLowerCase();
  let raw: string;

  if (ext === ".pdf") {
    const pdf = await getDocumentProxy(new Uint8Array(data));
    const { text } = await extractText(pdf, { mergePages: true });
    raw = text;
  } else if (ext === ".docx") {
    raw = (await mammoth.extractRawText({ buffer: data })).value;
  } else if (SUPPORTED.includes(ext)) {
    raw = data.toString("utf8");
  } else {
    throw new Error(`Unsupported file type "${ext || "none"}". Use: ${SUPPORTED.join(", ")}`);
  }

  const text = raw.replace(/\r/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!text) {
    throw new Error("No readable text found. Scanned or image-only files are not supported; export a text version.");
  }
  return text;
}
