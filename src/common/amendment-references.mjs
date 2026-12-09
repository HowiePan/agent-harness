export const rebindAmendmentReferences = (value, documents, reverse = false) => {
  if (typeof value === 'string') {
    for (const doc of documents) {
      const from = reverse ? doc.outputPath : doc.source.path;
      const to = reverse ? doc.source.path : doc.outputPath;
      if (value.startsWith(`${from}#/`)) return to + value.slice(from.length);
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(item => rebindAmendmentReferences(item, documents, reverse));
  if (!value || typeof value !== 'object') return value;
  const doc = documents.find(item => value.path === (reverse ? item.outputPath : item.source.path)
    && value.sha256 === (reverse ? item.resultSha256 : item.source.sha256));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    doc && key === 'path' ? reverse ? doc.source.path : doc.outputPath
      : doc && key === 'sha256' ? reverse ? doc.source.sha256 : doc.resultSha256
        : rebindAmendmentReferences(item, documents, reverse)]));
};
