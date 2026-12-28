import { tokenize } from './text.js';

export interface Bm25Document {
  id: string;
  /** Identifier-like text, weighted above the description. */
  name: string;
  text: string;
  /**
   * More words to find it by, that do not make it longer. BM25 ranks a long
   * document lower for the same match, and only some documents have these.
   */
  extra?: string;
}

export interface Bm25Hit {
  id: string;
  score: number;
}

/** A document read into tokens: by far the most work of indexing. */
interface IndexedDocument extends Bm25Document {
  frequencies: Map<string, number>;
  length: number;
}

/** Orders like localeCompare, which looks its rules up on every call. */
export const alphabetical = new Intl.Collator().compare;

const K1 = 1.2;
const B = 0.75;
/** A name token counts this many times: a tool called list_directory is about listing directories more surely than one that mentions them. */
const NAME_WEIGHT = 3;

function indexDocument(document: Bm25Document): IndexedDocument {
  const frequencies = new Map<string, number>();
  let length = 0;
  const add = (text: string, weight: number, lengthens = true) => {
    for (const token of tokenize(text)) {
      frequencies.set(token, (frequencies.get(token) ?? 0) + weight);
      if (lengthens) length += weight;
    }
  };
  add(document.name, NAME_WEIGHT);
  add(document.text, 1);
  add(document.extra ?? '', 1, false);
  return { ...document, frequencies, length };
}

/**
 * Okapi BM25 over tool names and descriptions.
 *
 * An index is never changed, only replaced: `update` answers with itself when
 * nothing differs, and otherwise reads only the documents that do.
 */
export class Bm25Index {
  private readonly documents: IndexedDocument[];
  private readonly documentFrequency = new Map<string, number>();
  private readonly averageLength: number;

  constructor(documents: Bm25Document[], previous?: Bm25Index) {
    const known = new Map(previous?.documents.map((document) => [document.id, document]));
    this.documents = documents.map((document) => {
      const last = known.get(document.id);
      return last && sameDocument(last, document) ? last : indexDocument(document);
    });

    let total = 0;
    for (const { frequencies, length } of this.documents) {
      total += length;
      for (const token of frequencies.keys()) {
        this.documentFrequency.set(token, (this.documentFrequency.get(token) ?? 0) + 1);
      }
    }
    // Of no documents this is not a number, and nothing asks for it.
    this.averageLength = total / documents.length;
  }

  get size(): number {
    return this.documents.length;
  }

  /** The index of these documents. */
  update(documents: Bm25Document[]): Bm25Index {
    const unchanged =
      documents.length === this.documents.length &&
      documents.every((document, index) => sameDocument(document, this.documents[index]));
    return unchanged ? this : new Bm25Index(documents, this);
  }

  /** Only called for tokens some document contains, so the count exists. */
  private idf(token: string): number {
    const df = this.documentFrequency.get(token) as number;
    return Math.log(1 + (this.documents.length - df + 0.5) / (df + 0.5));
  }

  /** Documents with a positive score, best first. */
  search(query: string): Bm25Hit[] {
    const terms = [...new Set(tokenize(query))]
      .filter((token) => this.documentFrequency.has(token))
      .map((token) => ({ token, idf: this.idf(token) }));
    if (terms.length === 0) return [];

    const hits: Bm25Hit[] = [];
    for (const { id, frequencies, length } of this.documents) {
      const lengthNorm = 1 - B + (B * length) / this.averageLength;
      let score = 0;
      for (const { token, idf } of terms) {
        const tf = frequencies.get(token);
        if (!tf) continue;
        score += idf * ((tf * (K1 + 1)) / (tf + K1 * lengthNorm));
      }
      if (score > 0) {
        hits.push({ id, score });
      }
    }

    return hits.sort((a, b) => b.score - a.score || alphabetical(a.id, b.id));
  }
}

function sameDocument(a: Bm25Document, b: Bm25Document): boolean {
  return a.id === b.id && a.name === b.name && a.text === b.text && a.extra === b.extra;
}
