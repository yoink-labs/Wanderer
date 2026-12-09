// `wanderer documents parse` and the local `documents_read` tool.
import { candidatesFor } from './candidates.mjs';
import { extract } from './extract.mjs';
import { checkLocalPath } from '../files.mjs';

const TEXT_LIMIT = 60_000;

/**
 * {file, kind, text, candidates, needs_reader?} for one local file.
 * `trusted`: a person typed the path (see checkLocalPath in ../files.mjs).
 */
export async function readDocument(path, { trusted = false } = {}) {
  const file = await checkLocalPath(path, { trusted });
  const extracted = await extract(file);
  if (extracted.needs_reader) {
    return {
      file, kind: extracted.kind, text: '', candidates: [], needs_reader: true,
      hint: 'Images are not read locally (no OCR). Look at the image yourself, then call reservations_import or expenses_add with the fields and file {"path": ...}.',
    };
  }
  const text = extracted.text.length > TEXT_LIMIT ? extracted.text.slice(0, TEXT_LIMIT) + '\n[truncated]' : extracted.text;
  return { file, kind: extracted.kind, text, candidates: candidatesFor(extracted) };
}

/** Candidate -> reservations_import item (tool argument names). */
export function toImportItem(candidate) {
  const item = {
    type: candidate.type, title: candidate.title, provider: candidate.provider, confirmation: candidate.confirmation_code,
    start: candidate.start_at, end: candidate.end_at, from: candidate.start_location, to: candidate.end_location,
    cost: candidate.cost, currency: candidate.currency, notes: candidate.notes,
    metadata: candidate.metadata ? { ...candidate.metadata, source: 'cli-import' } : { source: 'cli-import' },
  };
  return Object.fromEntries(Object.entries(item).filter(([, v]) => v !== undefined && v !== null && v !== ''));
}
