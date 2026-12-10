/** A file's frontmatter is missing or invalid. The message names the file and the problem. */
export class DocumentFormatError extends Error {
  constructor(sourcePath: string, problem: string) {
    super(`${sourcePath}: ${problem}`);
    this.name = 'DocumentFormatError';
  }
}

/**
 * Stored vectors came from a different embedding (provider and model, `<provider>:<model>`) than the one configured now. Comparing them
 * would return plausible-looking but meaningless results, so retrieval refuses instead.
 */
export class EmbeddingModelMismatchError extends Error {
  constructor(
    readonly storedModels: string[],
    readonly configuredModel: string,
  ) {
    super(
      `Documents were embedded with ${storedModels.map((m) => `"${m}"`).join(', ')} but the configured embedding is ` +
        `"${configuredModel}". Their vectors cannot be compared. Re-ingest with: pnpm rag:ingest <dir>`,
    );
    this.name = 'EmbeddingModelMismatchError';
  }
}

/** The embedding model returned vectors that do not fit the `vector(768)` column. */
export class EmbeddingShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmbeddingShapeError';
  }
}
