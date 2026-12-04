export interface HistoryExport {
  prepare(): Promise<boolean>;
  createArchive(): Promise<Blob>;
  saveArchive(archive: Blob): Promise<string>;
}

export async function exportHistory(operation: HistoryExport): Promise<string> {
  if (!(await operation.prepare()))
    throw new Error(
      'Не удалось сохранить текущую симуляцию. Экспорт не выполнен.',
    );
  return operation.saveArchive(await operation.createArchive());
}
